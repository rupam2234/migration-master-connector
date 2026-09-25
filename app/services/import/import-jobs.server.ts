import crypto from "node:crypto";
import { unauthenticated } from "../../shopify.server";
import db from "../../db.server";
import { Prisma } from "@prisma/client";
import type { ChannelCredential } from "../connection/connection.server";

const PRODUCT_SET = `#graphql
mutation ImportProduct($input: ProductSetInput!, $synchronous: Boolean!) {
  productSet(input: $input, synchronous: $synchronous) {
    product { id handle title }
    productSetOperation { id status }
    userErrors { field message }
  }
}`;

const PRODUCT_BY_HANDLE = `#graphql
query ExistingProductByHandle($query: String!) {
  products(first: 1, query: $query) {
    nodes { id }
  }
}`;

type ProductInput = {
  sourceId: string;
  payload: Record<string, unknown>;
};

function text(value: unknown): string {
  return String(value ?? "").trim();
}

function productInput(item: ProductInput): Record<string, unknown> {
  const payload = item.payload;
  const variants = Array.isArray(payload.variants) ? payload.variants as Array<Record<string, unknown>> : [];
  const optionValues = new Map<string, string[]>();
  for (const variant of variants) {
    const attributes = Array.isArray(variant.attributes) ? variant.attributes as Array<Record<string, unknown>> : [];
    for (const attribute of attributes) {
      const name = text(attribute.name);
      const value = text(attribute.value);
      if (!name || !value) continue;
      optionValues.set(name, [...new Set([...(optionValues.get(name) ?? []), value])]);
    }
  }
  const productOptions = Array.from(optionValues.entries()).map(([name, values], index) => ({
    name,
    position: index + 1,
    values: values.map((value) => ({ name: value })),
  }));

  const input: Record<string, unknown> = {
    title: text(payload.title),
    handle: text(payload.handle),
    descriptionHtml: text(payload.description),
    status: payload.status === "active" ? "ACTIVE" : "DRAFT",
    vendor: text(payload.vendor) || undefined,
    productType: text(payload.productType) || undefined,
    tags: Array.isArray(payload.tags) ? payload.tags.map(String).filter(Boolean) : [],
  };

  if (variants.length === 0) {
    input.productOptions = [{ name: "Title", position: 1, values: [{ name: "Default Title" }] }];
    input.variants = [{
      optionValues: [{ optionName: "Title", name: "Default Title" }],
      price: Number(payload.price ?? 0),
      compareAtPrice: payload.compareAtPrice === null || payload.compareAtPrice === undefined ? undefined : Number(payload.compareAtPrice),
      inventoryItem: { sku: text(payload.sku) || undefined, tracked: payload.manageStock === true },
      ...(text(payload.inventoryLocationId) && payload.manageStock === true && payload.stockQuantity !== null && payload.stockQuantity !== undefined
        ? { inventoryQuantities: [{ locationId: text(payload.inventoryLocationId), name: "available", quantity: Number(payload.stockQuantity) }] }
        : {}),
    }];
  } else {
    input.productOptions = productOptions.map((option, index) => ({ ...option, position: index + 1 }));
    input.variants = variants.map((variant) => {
      const attributes = (Array.isArray(variant.attributes) ? variant.attributes as Array<Record<string, unknown>> : [])
        .map((attribute) => ({ optionName: text(attribute.name), name: text(attribute.value) }))
        .filter((attribute) => attribute.optionName && attribute.name);
      return {
        optionValues: attributes.length > 0
          ? attributes
          : [{ optionName: "Title", name: "Default Title" }],
        price: variant.price === null || variant.price === undefined ? undefined : Number(variant.price),
        compareAtPrice: variant.compareAtPrice === null || variant.compareAtPrice === undefined ? undefined : Number(variant.compareAtPrice),
        inventoryItem: { sku: text(variant.sku) || undefined, tracked: variant.manageStock === true },
        ...(text(payload.inventoryLocationId) && variant.manageStock === true && variant.stockQuantity !== null && variant.stockQuantity !== undefined
          ? { inventoryQuantities: [{ locationId: text(payload.inventoryLocationId), name: "available", quantity: Number(variant.stockQuantity) }] }
          : {}),
      };
    });
    if (productOptions.length === 0) {
      input.productOptions = [{ name: "Title", position: 1, values: [{ name: "Default Title" }] }];
    }
  }
  return input;
}

function checksum(value: Record<string, unknown>): string {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export async function createImportJob(input: {
  connection: ChannelCredential;
  resource: string;
  items: Array<{ externalId: string; payload: Record<string, unknown> }>;
}) {
  const externalIds = input.items.map((item) => item.externalId);
  if (new Set(externalIds).size !== externalIds.length) {
    throw new Error("Duplicate external IDs are not allowed in one import job");
  }

  return db.importJob.create({
    data: {
      connectionId: input.connection.connectionId,
      shop: input.connection.shopDomain,
      resource: input.resource,
      totalItems: input.items.length,
      items: {
        create: input.items.map((item) => ({
          externalId: item.externalId,
          payload: item.payload as Prisma.InputJsonValue,
        })),
      },
    },
    include: { items: { orderBy: { createdAt: "asc" } } },
  });
}

export async function getImportJob(jobId: string, connectionId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(jobId)) return null;
  const job = await db.importJob.findFirst({
    where: { id: jobId, connectionId },
    include: { items: { orderBy: { createdAt: "asc" } } },
  });
  if (!job) return null;
  return {
    id: job.id,
    resource: job.resource,
    status: job.status,
    cursor: job.cursor,
    totalItems: job.totalItems,
    processed: job.processed,
    succeeded: job.succeeded,
    failed: job.failed,
    skipped: job.skipped,
    error: job.error,
    items: job.items.map((item) => ({
      externalId: item.externalId,
      status: item.status,
      shopifyId: item.shopifyId,
      error: item.error,
      attempts: item.attempts,
    })),
  };
}

export async function processImportJob(input: {
  jobId: string;
  connection: ChannelCredential;
}) {
  const job = await db.importJob.findFirst({
    where: { id: input.jobId, connectionId: input.connection.connectionId },
    include: { items: { where: { status: "PENDING" }, orderBy: { createdAt: "asc" }, take: 25 } },
  });
  if (!job) throw new Error("Import job not found");
  await db.importJob.update({ where: { id: job.id }, data: { status: "RUNNING" } });

  const { admin } = await unauthenticated.admin(input.connection.shopDomain);
  let processed = job.processed;
  let succeeded = job.succeeded;
  let failed = job.failed;
  let skipped = job.skipped;

  for (const item of job.items) {
    try {
      const mapping = await db.resourceMapping.findUnique({
        where: { connectionId_resourceType_externalId: { connectionId: input.connection.connectionId, resourceType: job.resource, externalId: item.externalId } },
      });
      if (mapping) {
        await db.importItem.update({ where: { id: item.id }, data: { status: "SKIPPED", shopifyId: mapping.shopifyId, error: "Already imported by Migration Master", attempts: { increment: 1 } } });
        processed++; skipped++;
        continue;
      }

      const payload = item.payload as Record<string, unknown>;
      const handle = text(payload.handle);
      const existingResponse = handle
        ? await admin.graphql(PRODUCT_BY_HANDLE, { variables: { query: `handle:${handle}` } })
        : null;
      const existingJson = existingResponse ? await existingResponse.json() as { data?: { products?: { nodes?: Array<{ id: string }> } }; errors?: Array<{ message?: string }> } : null;
      const existingId = existingJson?.data?.products?.nodes?.[0]?.id;
      if (existingJson?.errors?.length) throw new Error(existingJson.errors[0]?.message ?? "Unable to check existing Shopify product");

      if (existingId) {
        await db.importItem.update({ where: { id: item.id }, data: { status: "SKIPPED", shopifyId: existingId, error: `Already available in Shopify (handle: ${handle})`, attempts: { increment: 1 } } });
        processed++; skipped++;
        continue;
      }

      const productInputValue = productInput({ sourceId: item.externalId, payload });
      const response = await admin.graphql(PRODUCT_SET, {
        variables: { input: productInputValue, synchronous: true },
      });
      const json = await response.json() as {
        data?: { productSet?: { product?: { id: string }; userErrors?: Array<{ message: string }> } };
        errors?: Array<{ message?: string }>;
      };
      const result = json?.data?.productSet;
      const userErrors = result?.userErrors ?? [];
      if (json.errors?.length || userErrors.length || !result?.product?.id) {
        const details = userErrors.map((error: { field?: string[]; message: string }) => `${error.field?.join(".") ? `${error.field.join(".")}: ` : ""}${error.message}`).join("; ");
        const message = details || json.errors?.[0]?.message || "Shopify did not return a product";
        console.error("Shopify productSet rejected product", { externalId: item.externalId, message, graphqlErrors: json.errors ?? [] });
        throw new Error(message);
      }

      await db.$transaction([
        db.resourceMapping.create({ data: { connectionId: input.connection.connectionId, resourceType: job.resource, externalId: item.externalId, shopifyId: result.product.id, checksum: checksum(item.payload as Record<string, unknown>) } }),
        db.importItem.update({ where: { id: item.id }, data: { status: "SUCCEEDED", shopifyId: result.product.id, attempts: { increment: 1 } } }),
      ]);
      processed++; succeeded++;
    } catch (error) {
      await db.importItem.update({ where: { id: item.id }, data: { status: "FAILED", error: error instanceof Error ? error.message : "Unknown product error", attempts: { increment: 1 } } });
      processed++; failed++;
    }
  }

  return db.importJob.update({
    where: { id: job.id },
    data: { cursor: { increment: job.items.length }, processed, succeeded, failed, skipped, status: processed >= job.totalItems ? (failed ? "PARTIALLY_COMPLETED" : "COMPLETED") : "QUEUED" },
  });
}
