import {
  createRedirect,
  handleOf,
  nodeExists,
  redirectSourcePath,
  shopifyGraphql,
  text,
} from "../writer-shared";
import type {
  ImportResolution,
  ImportWriteResult,
  ResourceWriter,
} from "../resource-writer";

/**
 * WordPress / WooCommerce products → Shopify products.
 *
 * Ported from the products-only pipeline in import-jobs.server.ts behind the
 * ResourceWriter contract. Behaviour is unchanged: productSet for creates,
 * productUpdate for media/variants/collections on existing products, staged
 * uploads for image bytes, and gallery read-back to confirm what Shopify
 * actually accepted.
 */

const PRODUCT_SET = `#graphql
  mutation ImportProduct($input: ProductSetInput!, $synchronous: Boolean!) {
    productSet(input: $input, synchronous: $synchronous) {
      product {
        id
        handle
        title
        variants(first: 100) {
          nodes {
            id
            selectedOptions {
              name
              value
            }
          }
        }
      }
      productSetOperation { id status }
      userErrors { field message }
    }
  }`;

const PRODUCT_BY_HANDLE = `#graphql
  query ExistingProductByHandle($handle: String!) {
    productByHandle(handle: $handle) { id }
  }`;

const PRODUCT_EXISTS = `#graphql
  query ExistingProduct($id: ID!) {
    node(id: $id) { id }
  }`;

const PRODUCT_HANDLE = `#graphql
  query ExistingProductHandle($id: ID!) {
    product(id: $id) { handle }
  }`;

const PRODUCT_UPDATE_MEDIA = `#graphql
  mutation AttachProductImages($productId: ID!, $media: [CreateMediaInput!]!) {
    productUpdate(product: { id: $productId }, media: $media) {
      product { id }
      userErrors { field message }
    }
  }`;

const PRODUCT_MEDIA = `#graphql
  query ImportedProductMedia($id: ID!) {
    product(id: $id) {
      media(first: 100) {
        nodes {
          id
          status
          alt
          mediaErrors { code details message }
          ... on MediaImage {
            fileStatus
            fileErrors { code details }
            image { url }
          }
        }
      }
    }
  }`;

const PRODUCT_VARIANT_MEDIA = `#graphql
  mutation AttachVariantImages($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkUpdate(productId: $productId, variants: $variants) {
      productVariants { id }
      userErrors { field message }
    }
  }`;

const PRODUCT_VARIANTS = `#graphql
  query ImportProductVariants($id: ID!) {
    product(id: $id) {
      variants(first: 100) {
        nodes {
          id
          selectedOptions {
            name
            value
          }
        }
      }
    }
  }`;

const STAGED_UPLOADS_CREATE = `#graphql
  mutation CreateStagedUploads($input: [StagedUploadInput!]!) {
    stagedUploadsCreate(input: $input) {
      stagedTargets { url resourceUrl parameters { name value } }
      userErrors { field message }
    }
  }`;

const COLLECTION_BY_HANDLE = `#graphql
  query ExistingCollection($handle: String!) {
    collectionByHandle(handle: $handle) { id }
  }`;

const COLLECTION_CREATE = `#graphql
  mutation CreateCollection($collection: CollectionCreateInput!) {
    collectionCreate(collection: $collection) { collection { id title handle } userErrors { field message } }
  }`;

const COLLECTION_UPDATE = `#graphql
  mutation UpdateCollection($collection: CollectionUpdateInput!) {
    collectionUpdate(collection: $collection) { collection { id handle } userErrors { field message } }
  }`;

const PUBLISHABLE_PUBLISH = `#graphql
  mutation PublishProduct($id: ID!, $input: [PublicationInput!]!) {
    publishablePublish(id: $id, input: $input) {
      publishable {
        ... on Product {
          id
        }
      }
      userErrors { field message }
    }
  }`;

const PUBLICATIONS_QUERY = `#graphql
  query Publications($first: Int!) {
    publications(first: $first) {
      nodes {
        id
        name
      }
    }
  }`;

/**
 * Reads the actual Shopify inventory state after a product is created or
 * updated, so Migration Master can independently confirm that inventory landed
 * at the merchant-selected location instead of assuming the mutation worked.
 *
 * `inventoryLevels` is read per variant and matched to the expected location.
 * `inventoryQuantity` on the variant is deliberately not relied on alone: it is
 * an aggregate that does not identify which location holds the stock.
 */
const PRODUCT_INVENTORY = `#graphql
  query VerifyProductInventory($id: ID!) {
    product(id: $id) {
      id
      variants(first: 100) {
        nodes {
          id
          sku
          inventoryItem {
            tracked
            inventoryLevels(first: 10) {
              nodes {
                location { id }
                quantities(names: ["available"]) { name quantity }
              }
            }
          }
        }
      }
    }
  }
`;

const IMAGE_MIME_TYPES: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  tif: "image/tiff",
  tiff: "image/tiff",
  ico: "image/x-icon",
};

const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const IMAGE_FETCH_TIMEOUT_MS = 15_000;
const UPLOAD_TIMEOUT_MS = 30_000;

const WEIGHT_UNITS: Record<string, string> = {
  mg: "MILLIGRAMS",
  milligram: "MILLIGRAMS",
  milligrams: "MILLIGRAMS",
  g: "GRAMS",
  gram: "GRAMS",
  grams: "GRAMS",
  kg: "KILOGRAMS",
  kilos: "KILOGRAMS",
  kilogram: "KILOGRAMS",
  kilograms: "KILOGRAMS",
  lb: "POUNDS",
  lbs: "POUNDS",
  pound: "POUNDS",
  pounds: "POUNDS",
  oz: "OUNCES",
  ounce: "OUNCES",
  ounces: "OUNCES",
};

const MEDIA_SETTLING = new Set(["UPLOADED", "PROCESSING"]);

function numberOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function weightUnit(value: unknown): string {
  return WEIGHT_UNITS[text(value).toLowerCase()] ?? "KILOGRAMS";
}

function weightMeasurement(
  weight: unknown,
  unit: unknown,
): Record<string, unknown> | undefined {
  const value = numberOrNull(weight);
  if (value === null || value <= 0) return undefined;
  return { weight: { value, unit: weightUnit(unit) } };
}

function inventoryItemInput(input: {
  sku: string;
  tracked: boolean;
  requiresShipping: boolean;
  weight: unknown;
  weightUnit: unknown;
}): Record<string, unknown> {
  const measurement = weightMeasurement(input.weight, input.weightUnit);
  return {
    sku: input.sku || undefined,
    tracked: input.tracked,
    requiresShipping: input.requiresShipping,
    ...(measurement ? { measurement } : {}),
  };
}

function inventoryQuantitiesInput(
  locationId: string,
  manageStock: boolean,
  stockQuantity: unknown,
): Record<string, unknown> {
  const quantity = numberOrNull(stockQuantity);
  if (!locationId || !manageStock || quantity === null) return {};
  return {
    inventoryQuantities: [
      { locationId, name: "available", quantity: Math.round(quantity) },
    ],
  };
}

/**
 * What a variant's inventory should look like in Shopify after import, derived
 * from the normalised WooCommerce payload. This is the single source of truth
 * for both building the productSet input and for verifying what actually landed.
 *
 * Safety rules (see MILESTONES-1 inventory requirements):
 *  * A variant is tracked only when WooCommerce explicitly manages its stock
 *    (`manage_stock === true`). "parent" / unspecified is never treated as true.
 *  * A tracked variant with a missing or non-numeric quantity is never assigned
 *    an invented quantity — it is left unset and reported so it is not marked
 *    fully migrated.
 *  * Parent-managed (shared-pool) inventory is never duplicated across variants
 *    and never divided between them. Variants are left untracked and the shared
 *    pool is reported as PARTIAL fidelity.
 */
type ExpectedVariantInventory = {
  sku: string;
  /** True only when WooCommerce explicitly manages this item's stock. */
  tracked: boolean;
  /** Numeric quantity when tracked and known; null when unknown. */
  quantity: number | null;
  /** True when this variant inherits shared parent-managed inventory. */
  parentManaged: boolean;
  /** Human-readable warning when this item's inventory cannot be safely set. */
  warning: string | null;
};

type InventoryPlan = {
  locationId: string;
  variants: ExpectedVariantInventory[];
  warnings: string[];
};

function inventoryEntry(variant: Record<string, unknown>): {
  manageStock: boolean;
  stockQuantity: unknown;
  manageStockSource: string;
  sku: string;
} {
  return {
    manageStock: variant.manageStock === true,
    stockQuantity: variant.stockQuantity,
    manageStockSource: text(variant.manageStockSource),
    sku: text(variant.sku),
  };
}

/**
 * Classifies one source variant into its intended Shopify inventory state.
 * Shared by `productInput` (to build the mutation) and the post-import
 * verification (to confirm what actually landed), so the two can never drift.
 */
function classifyInventory(
  entry: ReturnType<typeof inventoryEntry>,
): ExpectedVariantInventory {
  const { manageStock, stockQuantity, manageStockSource, sku } = entry;
  const tracked = manageStock === true;
  const quantity = numberOrNull(stockQuantity);
  const parentManaged =
    manageStockSource === "inherits-parent" || manageStockSource === "unspecified";
  const warning =
    tracked && quantity === null
      ? `Tracked item "${sku || "(default)"}" has no stock quantity. Shopify inventory is left unset (0 available) because Migration Master does not invent stock. Correct the stock in WooCommerce and retry.`
      : null;
  return { sku, tracked, quantity, parentManaged, warning };
}

/**
 * Computes the full inventory plan for a product payload: the merchant-selected
 * location, the expected per-variant inventory state, and any warnings about
 * inventory that cannot be represented safely in Shopify.
 */
function expectedInventory(payload: Record<string, unknown>): InventoryPlan {
  const variants = Array.isArray(payload.variants) ? payload.variants : [];
  const locationId = text(payload.inventoryLocationId);
  const warnings: string[] = [];
  const plan: ExpectedVariantInventory[] = [];

  // A simple product carries its stock on the parent record rather than on a
  // variant, so treat it as a single default variant for inventory purposes.
  const entries =
    variants.length === 0
      ? [
          {
            ...payload,
            manageStock: payload.manageStock,
            stockQuantity: payload.stockQuantity,
            manageStockSource: payload.manageStockSource,
            sku: payload.sku,
          },
        ]
      : variants;

  for (const variant of entries) {
    const entry = inventoryEntry(variant);
    const classified = classifyInventory(entry);

    if (!locationId && classified.tracked) {
      warnings.push(
        `No inventory location is selected for "${classified.sku || "(default)"}"; stock cannot be assigned to Shopify.`,
      );
    }
    if (classified.parentManaged) {
      warnings.push(
        `Variant "${classified.sku || "(default)"}" uses shared parent-managed WooCommerce inventory. Shopify variants cannot share a stock pool, so the variant is left untracked and the shared quantity is not duplicated or divided.`,
      );
    }
    if (classified.warning) warnings.push(classified.warning);

    plan.push(classified);
  }

  return { locationId, variants: plan, warnings };
}

type InventoryVerification = {
  ok: boolean;
  warning: string | null;
  matched: number;
  total: number;
};

/**
 * Compares the actual Shopify inventory state against the expected plan and
 * reports whether every tracked variant holds the expected quantity at the
 * merchant-selected location.
 *
 * A product is only considered fully migrated when the inventory that Shopify
 * actually exposes matches what the source required. A mismatch here is an
 * inventory assignment failure, so the caller must not mark the item complete.
 */
async function verifyProductInventory(
  admin: { graphql: (query: string, options?: { variables?: Record<string, unknown> }) => Promise<Response> },
  productId: string,
  expectedVariants: ExpectedVariantInventory[],
  locationId: string,
): Promise<InventoryVerification> {
  const { json } = await shopifyGraphql(admin, PRODUCT_INVENTORY, { id: productId });
  const body = json as {
    data?: {
      product?: {
        id: string | null;
        variants?: {
          nodes?: Array<{
            id: string;
            sku: string | null;
            inventoryItem?: {
              tracked: boolean | null;
              inventoryLevels?: {
                nodes?: Array<{
                  location?: { id: string | null } | null;
                  quantities?: Array<{ name: string | null; quantity: number | null } | null> | null;
                } | null> | null;
              } | null;
            } | null;
          } | null> | null;
        } | null;
      } | null;
    };
    errors?: Array<{ message?: string }>;
  };

  if (body.errors?.length || !body.data?.product) {
    return {
      ok: false,
      warning: `Could not read Shopify inventory for product ${productId}: ${body.errors?.[0]?.message ?? "product not found"}`,
      matched: 0,
      total: expectedVariants.length,
    };
  }

  const actual = (body.data.product.variants?.nodes ?? [])
    .filter((node): node is Extract<typeof node, object> => node !== null)
    .map((node) => {
      const levels = node.inventoryItem?.inventoryLevels?.nodes ?? [];
      const atLocation = locationId
        ? levels.find((level) => level?.location?.id === locationId)
        : levels[0];
      const available =
        atLocation?.quantities?.find((q) => q?.name === "available")?.quantity ??
        null;
      return {
        id: node.id,
        sku: node.sku ?? null,
        tracked: node.inventoryItem?.tracked === true,
        available,
      };
    });

  const mismatches: string[] = [];
  let matched = 0;

  for (const expected of expectedVariants) {
    // Match by index where possible, falling back to SKU, so re-written products
    // are compared against the variant they were created from.
    const index = expectedVariants.indexOf(expected);
    const actualVariant = actual[index] ?? actual.find((a) => a.sku === expected.sku) ?? null;

    if (!actualVariant) {
      mismatches.push(
        `Variant "${expected.sku}" was not found in Shopify after import.`,
      );
      continue;
    }

    const trackingOk = actualVariant.tracked === expected.tracked;
    let quantityOk = true;

    if (expected.tracked && expected.quantity !== null) {
      quantityOk = actualVariant.available === expected.quantity;
    } else if (expected.tracked && expected.quantity === null) {
      // We deliberately did not assign a quantity (refusing to invent stock),
      // so we cannot confirm any stock exists. That is an inventory gap.
      quantityOk = false;
    }

    if (trackingOk && quantityOk) {
      matched += 1;
    } else {
      mismatches.push(
        `Variant "${expected.sku}": expected tracked=${expected.tracked}` +
          ` quantity=${expected.quantity ?? "(unset)"}, ` +
          `got tracked=${actualVariant.tracked} available=${actualVariant.available ?? "(unset)"}.`,
      );
    }
  }

  const ok = mismatches.length === 0;
  const warning = ok
    ? null
    : `Inventory assignment failed for product ${productId}: ${mismatches.join(" ")}. Correct the source stock and retry the import.`;

  return { ok, warning, matched, total: expectedVariants.length };
}

function metafieldKey(value: string): string {
  return text(value)
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);
}

function productMetafields(payload: Record<string, unknown>): Array<Record<string, unknown>> {
  const fields: Array<Record<string, unknown>> = [];
  const used = new Set<string>();
  const push = (key: string, value: string) => {
    const normalized = metafieldKey(key);
    if (!normalized || !value || used.has(normalized)) return;
    used.add(normalized);
    const looksNumeric = /^-?\d+(\.\d+)?$/.test(value);
    const withinRange =
      looksNumeric && Math.abs(Number(value)) <= 2_147_483_647;
    const type = withinRange
      ? "number_decimal"
      : /^(true|false)$/i.test(value)
        ? "boolean"
        : value.length > 255
          ? "multi_line_text_field"
          : "single_line_text_field";
    const payloadValue =
      type === "number_decimal"
        ? Number(value)
        : type === "boolean"
          ? value.toLowerCase() === "true"
          : value;
    fields.push({ namespace: "custom", key: normalized, type, value: payloadValue });
  };

  push("short_description", text(payload.shortDescription));
  const meta = Array.isArray(payload.meta) ? payload.meta as Array<Record<string, unknown>> : [];
  for (const entry of meta) push(text(entry.key), text(entry.value));

  push("woo_source_id", text(payload.sourceId));
  push("woo_source_url", text(payload.sourceUrl));
  push("woo_tax_status", text(payload.taxStatus));
  push("woo_shipping_class", text(payload.shippingClass));
  const dimensions = payload.dimensions && typeof payload.dimensions === "object"
    ? payload.dimensions as Record<string, unknown>
    : {};
  push("woo_length", text(dimensions.length));
  push("woo_width", text(dimensions.width));
  push("woo_height", text(dimensions.height));
  return fields;
}

function productInput(item: { sourceId: string; payload: Record<string, unknown> }, collectionIds?: string[]): Record<string, unknown> {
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

  const seo = payload.seo && typeof payload.seo === "object" ? payload.seo as Record<string, unknown> : {};
  const status = text(payload.status).toLowerCase();
  const requiresShipping = payload.requiresShipping === true;
  const locationId = text(payload.inventoryLocationId);
  const taxStatus = text(payload.taxStatus).toLowerCase();
  const taxable =
    payload.taxable === true
      ? true
      : taxStatus === "none" || taxStatus === "shipping"
        ? false
        : taxStatus === "taxable"
          ? true
          : undefined;
  const taxInput = taxable === undefined ? {} : { taxable };
  const input: Record<string, unknown> = {
    title: text(payload.title),
    handle: text(payload.handle),
    descriptionHtml: text(payload.description),
    status: status === "archived" ? "ARCHIVED" : status === "draft" ? "DRAFT" : "ACTIVE",
    vendor: text(payload.vendor) || undefined,
    productType: text(payload.productType) || undefined,
    tags: Array.isArray(payload.tags) ? payload.tags.map(String).filter(Boolean) : [],
    collections: collectionIds?.length ? collectionIds : undefined,
    seo: {
      title: text(seo.title) || undefined,
      description: text(seo.description) || undefined,
    },
    metafields: productMetafields(payload),
  };

  const hasOptionAttributes = variants.some((variant) =>
    Array.isArray(variant.attributes) && variant.attributes.some((attribute) => {
      const record = attribute as Record<string, unknown>;
      return Boolean(text(record.name) && text(record.value));
    }),
  );

  if (variants.length === 0 || !hasOptionAttributes) {
    input.productOptions = [{ name: "Title", position: 1, values: [{ name: "Default Title" }] }];
    input.variants = [{
      optionValues: [{ optionName: "Title", name: "Default Title" }],
      position: 1,
      price: Number(payload.price ?? 0),
      compareAtPrice: numberOrNull(payload.compareAtPrice) ?? undefined,
      sku: text(payload.sku) || undefined,
      barcode: text(payload.barcode) || undefined,
      ...taxInput,
      inventoryItem: inventoryItemInput({
        sku: text(payload.sku),
        tracked: payload.manageStock === true,
        requiresShipping,
        weight: payload.weight,
        weightUnit: payload.weightUnit,
      }),
      ...inventoryQuantitiesInput(locationId, payload.manageStock === true, payload.stockQuantity),
    }];
  } else {
    input.productOptions = productOptions.map((option, index) => ({ ...option, position: index + 1 }));
    input.variants = variants.map((variant, index) => {
      const attributes = (Array.isArray(variant.attributes) ? variant.attributes as Array<Record<string, unknown>> : [])
        .map((attribute) => ({ optionName: text(attribute.name), name: text(attribute.value) }))
        .filter((attribute) => attribute.optionName && attribute.name);
      return {
        optionValues: attributes,
        position: index + 1,
        price: numberOrNull(variant.price) ?? undefined,
        compareAtPrice: numberOrNull(variant.compareAtPrice) ?? undefined,
        sku: text(variant.sku) || undefined,
        barcode: text(variant.barcode) || undefined,
        ...taxInput,
        inventoryItem: inventoryItemInput({
          sku: text(variant.sku),
          tracked: variant.manageStock === true,
          requiresShipping,
          weight: numberOrNull(variant.weight) ?? payload.weight,
          weightUnit: payload.weightUnit,
        }),
        ...inventoryQuantitiesInput(locationId, variant.manageStock === true, variant.stockQuantity),
      };
    });
  }
  return input;
}

function imageMimeType(sourceUrl: string, contentType?: string | null): string {
  const extension = sourceUrl.split("?")[0].split("#")[0].split(".").pop()?.toLowerCase() ?? "";
  const known = IMAGE_MIME_TYPES[extension];
  if (known) return known;
  if (contentType && /^image\//i.test(contentType)) return contentType;
  return "image/jpeg";
}

function sourceFileName(sourceUrl: string, mimeType: string): string {
  let name = "image";
  try {
    name = decodeURIComponent(new URL(sourceUrl).pathname.split("/").pop() ?? "") || name;
  } catch {
    name = "image";
  }
  if (/\.[a-z0-9]{2,5}$/i.test(name)) return name;
  const extension = Object.entries(IMAGE_MIME_TYPES).find(([, value]) => value === mimeType)?.[0];
  return extension ? `${name}.${extension}` : name;
}

type FetchedImage = { bytes: ArrayBuffer; mimeType: string; contentLength: number };

async function fetchImageBytes(sourceUrl: string): Promise<FetchedImage | null> {
  try {
    const response = await fetch(sourceUrl, {
      redirect: "follow",
      signal: AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS),
      headers: { Accept: "image/*" },
    });
    if (!response.ok) return null;
    const declared = Number(response.headers.get("content-length") ?? "0");
    if (declared > MAX_IMAGE_BYTES) return null;
    const mimeType = imageMimeType(sourceUrl, response.headers.get("content-type"));
    if (!mimeType.startsWith("image/")) return null;
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_BYTES) return null;
    return { bytes, mimeType, contentLength: bytes.byteLength };
  } catch {
    return null;
  }
}

async function stageImageUploads(
  admin: { graphql: (query: string, options?: { variables?: Record<string, unknown> }) => Promise<Response> },
  images: Array<{ sourceUrl: string }>,
): Promise<{
  uploads: Array<{ sourceUrl: string; resourceUrl: string }>;
  errors: string[];
}> {
  const uploads: Array<{ sourceUrl: string; resourceUrl: string }> = [];
  const errors: string[] = [];
  if (images.length === 0) return { uploads, errors };

  const fetched: Array<{ sourceUrl: string; filename: string; image: FetchedImage }> = [];
  for (const entry of images) {
    const image = await fetchImageBytes(entry.sourceUrl);
    if (!image) {
      errors.push(`Could not download the image from ${entry.sourceUrl}`);
      continue;
    }
    fetched.push({
      sourceUrl: entry.sourceUrl,
      filename: sourceFileName(entry.sourceUrl, image.mimeType),
      image,
    });
  }
  if (fetched.length === 0) return { uploads, errors };

  const { json } = await shopifyGraphql(admin, STAGED_UPLOADS_CREATE, {
    input: fetched.map((entry) => ({
      filename: entry.filename,
      mimeType: entry.image.mimeType,
      resource: "IMAGE",
      httpMethod: "POST",
      fileSize: String(entry.image.contentLength),
    })),
  });
  const body = json as {
    data?: {
      stagedUploadsCreate?: {
        stagedTargets?: Array<StagedTarget>;
        userErrors?: Array<{ field?: string[]; message: string }>;
      };
    };
    errors?: Array<{ message?: string }>;
  };
  const payload = body.data?.stagedUploadsCreate;
  const targets = payload?.stagedTargets ?? [];
  const userErrors = payload?.userErrors ?? [];
  const requestErrors = (body.errors ?? []).map(
    (error) => error.message ?? "Shopify staged upload request failed",
  );
  if (requestErrors.length || userErrors.length) {
    return {
      uploads,
      errors: [
        ...requestErrors,
        ...userErrors.map(
          (error) =>
            `${error.field?.join(".") ? `${error.field.join(".")}: ` : ""}${error.message}`,
        ),
      ],
    };
  }

  for (const [index, entry] of fetched.entries()) {
    const target = targets[index];
    if (!target?.url || !target.resourceUrl) {
      errors.push(`Shopify did not return an upload target for ${entry.sourceUrl}`);
      continue;
    }

    const form = new FormData();
    for (const parameter of target.parameters ?? []) {
      if (!parameter) continue;
      form.append(parameter.name, parameter.value);
    }
    form.append(
      "file",
      new Blob([entry.image.bytes], { type: entry.image.mimeType }),
      entry.filename,
    );

    try {
      const upload = await fetch(target.url, {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
      });
      if (upload.ok || upload.status === 204) {
        uploads.push({ sourceUrl: entry.sourceUrl, resourceUrl: target.resourceUrl });
      } else {
        errors.push(`Image upload failed with status ${upload.status} for ${entry.sourceUrl}`);
      }
    } catch (error) {
      errors.push(
        `${entry.sourceUrl}: ${error instanceof Error ? error.message : "Image upload failed"}`,
      );
    }
  }
  return { uploads, errors };
}

type MediaNode = {
  id: string;
  status?: string | null;
  fileStatus?: string | null;
  mediaErrors?: Array<{ code?: string | null; details?: string | null; message?: string | null }> | null;
  fileErrors?: Array<{ code?: string | null; details?: string | null }> | null;
};

function nodeStatus(node: MediaNode): string {
  return String(node.fileStatus ?? node.status ?? "");
}

function mediaFailure(node: MediaNode): string | null {
  const mediaError = (node.mediaErrors ?? [])[0];
  if (mediaError)
    return (
      mediaError.details ||
      mediaError.message ||
      mediaError.code ||
      "Shopify could not process the image"
    );
  const fileError = (node.fileErrors ?? [])[0];
  if (fileError)
    return fileError.details || fileError.code || "Shopify could not process the image";
  return nodeStatus(node) === "FAILED"
    ? "Shopify reported the image as failed"
    : null;
}

async function readProductMedia(
  admin: { graphql: (query: string, options?: { variables?: Record<string, unknown> }) => Promise<Response> },
  productId: string,
): Promise<MediaNode[]> {
  const { json } = await shopifyGraphql(admin, PRODUCT_MEDIA, { id: productId });
  const body = json as {
    data?: { product?: { media?: { nodes?: MediaNode[] } | null } | null };
    errors?: Array<{ message?: string }>;
  };
  if (body.errors?.length) {
    throw new Error(body.errors[0]?.message ?? "Unable to verify Shopify product media");
  }
  return body.data?.product?.media?.nodes ?? [];
}

type AttachOutcome = {
  error: string | null;
  attachedSourceUrls: string[];
};

async function attachProductMedia(
  admin: { graphql: (query: string, options?: { variables?: Record<string, unknown> }) => Promise<Response> },
  productId: string,
  images: Array<{ sourceUrl: string; alt: string }>,
): Promise<AttachOutcome> {
  const { uploads, errors } = await stageImageUploads(admin, images);
  if (uploads.length === 0) {
    return { error: errors.join("; ") || null, attachedSourceUrls: [] };
  }

  const altBySourceUrl = new Map(images.map((i) => [i.sourceUrl, i.alt]));
  const media = uploads.map((upload) => {
    const alt = altBySourceUrl.get(upload.sourceUrl);
    return {
      originalSource: upload.resourceUrl,
      mediaContentType: "IMAGE",
      ...(alt ? { alt } : {}),
    };
  });

  const { json } = await shopifyGraphql(admin, PRODUCT_UPDATE_MEDIA, {
    productId,
    media,
  });
  const body = json as {
    data?: {
      productUpdate?: { userErrors?: Array<{ field?: string[]; message: string }> } | null;
    };
    errors?: Array<{ message?: string }>;
  };
  const describe = (error: { field?: string[]; message: string }) =>
    `${error.field?.join(".") ? `${error.field.join(".")}: ` : ""}${error.message}`;
  const requestErrors = [
    ...(body.errors ?? []).map(
      (error) => error.message ?? "Shopify media request failed",
    ),
    ...(body.data?.productUpdate?.userErrors ?? []).map(describe),
  ];
  if (requestErrors.length) {
    return {
      error: [...errors, ...requestErrors].join("; "),
      attachedSourceUrls: [],
    };
  }
  return {
    error: errors.length ? errors.join("; ") : null,
    attachedSourceUrls: uploads.map((upload) => upload.sourceUrl),
  };
}

type StagedTarget = {
  url: string | null;
  resourceUrl: string | null;
  parameters?: Array<{ name: string; value: string } | null>;
};

type ProductMediaResult = {
  error: string | null;
  mediaIdBySourceUrl: Map<string, string>;
  expected: number;
  attached: number;
  pending: number;
};

const MEDIA_POLL_ATTEMPTS = 1;
const MEDIA_POLL_DELAY_MS = 600;

async function verifyProductMedia(
  admin: { graphql: (query: string, options?: { variables?: Record<string, unknown> }) => Promise<Response> },
  productId: string,
  wanted: Array<{ sourceUrl: string; alt: string }>,
): Promise<{
  nodes: MediaNode[];
  failure: string | null;
  missedIndexes: number[];
  attached: number;
  settling: number;
  aligned: boolean;
}> {
  let nodes = await readProductMedia(admin, productId);
  for (let attempt = 1; attempt < MEDIA_POLL_ATTEMPTS; attempt += 1) {
    if (!nodes.some((node) => MEDIA_SETTLING.has(nodeStatus(node)))) break;
    await new Promise((resolve) => setTimeout(resolve, MEDIA_POLL_DELAY_MS));
    nodes = await readProductMedia(admin, productId);
  }

  const aligned = nodes.length === wanted.length;
  const missedIndexes: number[] = [];
  const failures: string[] = [];
  nodes.forEach((node, index) => {
    const failure = mediaFailure(node);
    if (!failure) return;
    failures.push(failure);
    if (aligned) missedIndexes.push(index);
  });

  const settling = nodes.filter((node) => MEDIA_SETTLING.has(nodeStatus(node))).length;
  const attached = nodes.length - failures.length - settling;
  const failure = failures.length
    ? failures.slice(0, 3).join("; ")
    : settling > 0
      ? `${settling} image${settling === 1 ? "" : "s"} still processing in Shopify`
      : null;
  return { nodes, failure, missedIndexes, attached, settling, aligned };
}

async function ensureProductImages(
  admin: { graphql: (query: string, options?: { variables?: Record<string, unknown> }) => Promise<Response> },
  productId: string,
  payload: Record<string, unknown>,
): Promise<ProductMediaResult> {
  const wanted = productImages(payload);
  if (wanted.length === 0) {
    return { error: null, mediaIdBySourceUrl: new Map(), expected: 0, attached: 0, pending: 0 };
  }

  const errors: string[] = [];
  let verification = await verifyProductMedia(admin, productId, wanted);
  let settled: string[] = verification.aligned
    ? wanted.map((image) => image.sourceUrl)
    : [];

  for (let round = 0; round < 2; round += 1) {
    if (verification.missedIndexes.length === 0) break;

    const missing = verification.missedIndexes
      .map((index) => wanted[index])
      .filter((image): image is { sourceUrl: string; alt: string } => Boolean(image));
    if (missing.length === 0) break;

    const outcome = await attachProductMedia(admin, productId, missing);
    if (outcome.attachedSourceUrls.length > 0) {
      settled = [...settled, ...outcome.attachedSourceUrls];
    }
    if (outcome.error) {
      errors.push(outcome.error);
      break;
    }
    verification = await verifyProductMedia(admin, productId, wanted);
  }

  if (verification.nodes.length < wanted.length) {
    const tail = wanted.slice(verification.nodes.length);
    if (tail.length > 0) {
      const outcome = await attachProductMedia(admin, productId, tail);
      if (outcome.attachedSourceUrls.length > 0) {
        settled = [...settled, ...outcome.attachedSourceUrls];
      }
      if (outcome.error) errors.push(outcome.error);
      else verification = await verifyProductMedia(admin, productId, wanted);
    }
  }

  if (verification.failure && !errors.includes(verification.failure)) {
    errors.push(verification.failure);
  }

  const mediaIdBySourceUrl = new Map<string, string>();
  if (verification.aligned) {
    wanted.forEach((image, index) => {
      const node = verification.nodes[index];
      if (node?.id && !mediaFailure(node)) {
        mediaIdBySourceUrl.set(image.sourceUrl, node.id);
      }
    });
  } else if (settled.length > 0) {
    const offset = verification.nodes.length - settled.length;
    settled.forEach((sourceUrl, index) => {
      const node = verification.nodes[offset + index];
      if (node?.id && !mediaFailure(node)) {
        mediaIdBySourceUrl.set(sourceUrl, node.id);
      }
    });
  }

  return {
    error: errors.length ? errors.join(" | ") : null,
    mediaIdBySourceUrl,
    expected: wanted.length,
    attached: verification.attached,
    pending: verification.settling,
  };
}

function productImages(payload: Record<string, unknown>): Array<{ sourceUrl: string; alt: string }> {
  const images = Array.isArray(payload.images)
    ? payload.images as Array<Record<string, unknown>>
    : [];
  const ordered = images
    .map((image, index) => ({
      sourceUrl: text(image.sourceUrl),
      alt: text(image.alt),
      position: numberOrNull(image.position) ?? index,
    }))
    .sort((a, b) => a.position - b.position);
  const unique: Array<{ sourceUrl: string; alt: string }> = [];
  const seen = new Set<string>();
  const add = (sourceUrl: string, alt: string) => {
    if (!/^https?:\/\//i.test(sourceUrl) || seen.has(sourceUrl) || unique.length >= 50) return;
    seen.add(sourceUrl);
    unique.push({ sourceUrl, alt });
  };
  for (const image of ordered) add(image.sourceUrl, image.alt);
  const variants = Array.isArray(payload.variants) ? payload.variants as Array<Record<string, unknown>> : [];
  for (const variant of variants) {
    const image = variant.image && typeof variant.image === "object"
      ? variant.image as Record<string, unknown>
      : null;
    if (image) add(text(image.sourceUrl), text(image.alt));
  }
  return unique;
}

function variantRecords(payload: Record<string, unknown>): Array<Record<string, unknown>> {
  return Array.isArray(payload.variants) ? payload.variants as Array<Record<string, unknown>> : [];
}

type CreatedVariant = {
  id: string;
  selectedOptions?: Array<{ name?: string | null; value?: string | null }> | null;
};

async function createdVariants(
  admin: { graphql: (query: string, options?: { variables?: Record<string, unknown> }) => Promise<Response> },
  productId: string,
): Promise<CreatedVariant[]> {
  try {
    const response = await admin.graphql(PRODUCT_VARIANTS, { variables: { id: productId } });
    const json = await response.json() as {
      data?: { product?: { variants?: { nodes?: CreatedVariant[] } | null } | null };
    };
    return json.data?.product?.variants?.nodes ?? [];
  } catch {
    return [];
  }
}

function optionKey(values: string[]): string {
  return values.filter(Boolean).map((value) => value.toLowerCase()).sort().join("\\u0000");
}

async function attachVariantImages(
  admin: { graphql: (query: string, options?: { variables?: Record<string, unknown> }) => Promise<Response> },
  productId: string,
  payload: Record<string, unknown>,
  mediaIdBySourceUrl: Map<string, string>,
  knownVariants: CreatedVariant[],
): Promise<string | null> {
  if (mediaIdBySourceUrl.size === 0) return null;

  const wanted: Array<{ key: string; mediaId: string }> = [];
  for (const variant of variantRecords(payload)) {
    const image = variant.image && typeof variant.image === "object"
      ? variant.image as Record<string, unknown>
      : null;
    const sourceUrl = text(image?.sourceUrl);
    if (!sourceUrl) continue;
    const mediaId = mediaIdBySourceUrl.get(sourceUrl);
    if (!mediaId) continue;
    const key = optionKey(
      (Array.isArray(variant.attributes) ? variant.attributes as Array<Record<string, unknown>> : [])
        .map((attribute) => text(attribute.value)),
    );
    if (!key) continue;
    wanted.push({ key, mediaId });
  }
  if (wanted.length === 0) return null;

  const variants = knownVariants.length > 0 ? knownVariants : await createdVariants(admin, productId);
  const variantIdByOptionKey = new Map<string, string>();
  for (const variant of variants) {
    const key = optionKey((variant.selectedOptions ?? []).map((option) => text(option.value)));
    if (key) variantIdByOptionKey.set(key, variant.id);
  }

  const updates: Array<Record<string, unknown>> = [];
  for (const entry of wanted) {
    const variantId = variantIdByOptionKey.get(entry.key);
    if (variantId) updates.push({ id: variantId, mediaId: entry.mediaId });
  }
  if (updates.length === 0)
    return "Variant images could not be matched to the created variants";

  const response = await admin.graphql(PRODUCT_VARIANT_MEDIA, {
    variables: { productId, variants: updates },
  });
  const json = await response.json() as {
    data?: { productVariantsBulkUpdate?: { userErrors?: Array<{ field?: string[]; message: string }> } };
    errors?: Array<{ message?: string }>;
  };
  const errors = [
    ...(json.errors ?? []).map((error) => error.message ?? "Shopify variant image update failed"),
    ...(json.data?.productVariantsBulkUpdate?.userErrors ?? []).map(
      (error) =>
        `${error.field?.join(".") ? `${error.field.join(".")}: ` : ""}${error.message}`,
    ),
  ];
  return errors.length ? errors.join("; ") : null;
}

function collectionHandle(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

async function attachProductCollections(
  admin: { graphql: (query: string, options?: { variables?: Record<string, unknown> }) => Promise<Response> },
  payload: Record<string, unknown>,
): Promise<{ collectionIds: string[]; error: string | null }> {
  const categories = Array.isArray(payload.categories)
    ? payload.categories.map(text).filter(Boolean).slice(0, 20)
    : [];
  if (categories.length === 0) return { collectionIds: [], error: null };
  const collectionIds: string[] = [];
  const failures: string[] = [];
  const handled = new Set<string>();
  const collectionCache = new Map<string, string | null>();
  for (const title of categories) {
    const handle = collectionHandle(title);
    if (!handle || handled.has(handle)) continue;
    handled.add(handle);

    const cached = collectionCache.get(handle);
    if (cached) {
      collectionIds.push(cached);
      continue;
    }

    const existingResponse = await admin.graphql(COLLECTION_BY_HANDLE, { variables: { handle } });
    const existingJson = await existingResponse.json() as { data?: { collectionByHandle?: { id: string } | null } };
    const existingId = existingJson.data?.collectionByHandle?.id;
    if (existingId) {
      collectionCache.set(handle, existingId);
      collectionIds.push(existingId);
      continue;
    }
    const response = await admin.graphql(COLLECTION_CREATE, {
      variables: { collection: { title, handle } },
    });
    const json = await response.json() as {
      data?: { collectionCreate?: { collection?: { id: string }; userErrors?: Array<{ field?: string[]; message: string }> } };
      errors?: Array<{ message?: string }>;
    };
    const id = json.data?.collectionCreate?.collection?.id;
    if (id) {
      collectionCache.set(handle, id);
      collectionIds.push(id);
    } else {
      failures.push(...(json.data?.collectionCreate?.userErrors ?? []).map((error) => error.message));
    }
  }
  if (collectionIds.length === 0)
    return {
      collectionIds: [],
      error: failures.length
        ? failures.join("; ")
        : "Product categories could not be created as Shopify collections",
    };
  return { collectionIds, error: failures.length ? failures.join("; ") : null };
}

async function publishProduct(
  admin: { graphql: (query: string, options?: { variables?: Record<string, unknown> }) => Promise<Response> },
  productId: string,
): Promise<string | null> {
  // Find the store's online store publication. `gid://shopify/Publication/0`
  // is not a valid ID — we must look up the real one first. Shopify returns
  // publications in an arbitrary order, so the first node is not guaranteed
  // to be the online store — match it by name instead, falling back to the
  // first publication only if the store has none named "Online Store".
  const { json: pubJson } = await shopifyGraphql(admin, PUBLICATIONS_QUERY, {
    first: 100,
  });
  const pubBody = pubJson as {
    data?: {
      publications?: {
        nodes?: Array<{ id: string; name?: string | null } | null> | null;
      } | null;
    };
    errors?: Array<{ message?: string }>;
  };
  const publications = pubBody.data?.publications?.nodes ?? [];
  const onlineStore = publications.find(
    (node) => node && String(node.name ?? "").trim().toLowerCase() === "online store",
  );
  const publicationId = onlineStore?.id ?? publications[0]?.id ?? null;
  if (!publicationId) {
    return "No publications found on this store — cannot publish product.";
  }

  const { json } = await shopifyGraphql(admin, PUBLISHABLE_PUBLISH, {
    id: productId,
    input: [{ publicationId }],
  });
  const body = json as {
    data?: {
      publishablePublish?: {
        publishable?: { id: string } | null;
        userErrors?: Array<{ field?: string[]; message: string }>;
      };
    };
    errors?: Array<{ message?: string }>;
  };
  const result = body?.data?.publishablePublish;
  const userErrors = result?.userErrors ?? [];
  if (body.errors?.length || userErrors.length || !result?.publishable?.id) {
    const details = userErrors
      .map(
        (error) =>
          `${error.field?.join(".") ? `${error.field.join(".")}: ` : ""}${error.message}`,
      )
      .join("; ");
    return details || body.errors?.[0]?.message || "Publish failed";
  }
  return null;
}

export const productWriter: ResourceWriter = {
  resource: "products",
  stages: ["PRODUCT", "MEDIA", "VARIANTS", "COLLECTIONS", "DONE"],

  async resolve({ admin, item, findMapping }): Promise<ImportResolution> {
    const payload = item.payload as Record<string, unknown>;

    const mapped = await findMapping();
    if (mapped && (await nodeExists(admin, mapped))) {
      return { action: "write", existingId: mapped, created: false };
    }

    const handle = text(payload.handle);
    if (handle) {
      const { json } = await shopifyGraphql(admin, PRODUCT_BY_HANDLE, {
        handle,
      });
      const body = json as {
        data?: { productByHandle?: { id: string } | null };
        errors?: Array<{ message?: string }>;
      };
      if (body.errors?.length) {
        throw new Error(body.errors[0]?.message ?? "Unable to check existing Shopify product");
      }
      const existingId = body.data?.productByHandle?.id ?? null;
      if (existingId) {
        return { action: "write", existingId, created: false };
      }
    }

    return { action: "write", existingId: null, created: true };
  },

  async write(context, existingId): Promise<ImportWriteResult> {
    const { admin, item, payload, recordMapping, setStage, setImages } = context;
    await setStage("PRODUCT");

    let productId = existingId;
    let created = false;
    // The handle the product ends up with, which is not necessarily the one that
    // was sent: Shopify changes it when the requested one is already taken.
    let productHandle = handleOf(payload);

    // Resolve collections first so they can be passed to productSet input
    const { collectionIds: resolvedCollections, error: collectionError } =
      await attachProductCollections(admin, payload);

    if (!productId) {
      const { json } = await shopifyGraphql(admin, PRODUCT_SET, {
        input: productInput({ sourceId: item.externalId, payload }, resolvedCollections),
        synchronous: true,
      });
      const body = json as {
        data?: {
          productSet?: {
            product?: { id: string; handle?: string | null } | null;
            userErrors?: Array<{ field?: string[]; message: string }>;
          };
        };
        errors?: Array<{ message?: string }>;
      };
      const result = body?.data?.productSet;
      const userErrors = result?.userErrors ?? [];
      if (body.errors?.length || userErrors.length || !result?.product?.id) {
        const details = userErrors
          .map(
            (error) =>
              `${error.field?.join(".") ? `${error.field.join(".")}: ` : ""}${error.message}`,
          )
          .join("; ");
        throw new Error(
          details || body.errors?.[0]?.message || "Shopify did not return a product",
        );
      }
      productId = result.product.id;
      productHandle = result.product.handle || productHandle;
      created = true;

      await recordMapping(item.externalId, productId, false);
    } else {
      // The product already exists, and its handle is whatever it ended up as
      // when it was first created — which is not necessarily the one this
      // payload asks for, because Shopify changes a handle that is already
      // taken. The redirect has to point at the handle that actually exists.
      const { json } = await shopifyGraphql(admin, PRODUCT_HANDLE, {
        id: productId,
      });
      const body = json as {
        data?: { product?: { handle?: string | null } | null };
        errors?: Array<{ message?: string }>;
      };
      if (body.errors?.length) {
        throw new Error(
          body.errors[0]?.message ?? "Unable to read the product's handle",
        );
      }
      productHandle = body.data?.product?.handle || productHandle;
    }

    // Independently verify the inventory Shopify actually exposed before the
    // product is treated as fully migrated. The productSet input may be valid
    // and yet leave zero stock (missing location, missing quantity, etc.).
    const plan = expectedInventory(payload);
    const inventory = await verifyProductInventory(
      admin,
      productId,
      plan.variants,
      plan.locationId,
    );

    // Source-data inventory problems are not transient Shopify failures:
    //  * a tracked variant whose source stock quantity is missing (we refuse to
    //    invent stock)
    //  * shared parent-managed inventory (intentionally not represented in
    //    Shopify's variant model)
    // Both make the item incomplete and blocked (terminal, not retried).
    const hasMissingSourceQty = plan.variants.some(
      (v) => v.tracked && v.quantity === null
    );
    const hasParentManaged = plan.variants.some((v) => v.parentManaged);
    const sourceDataProblem = hasMissingSourceQty || hasParentManaged;

    const inventoryOk = sourceDataProblem ? false : inventory.ok;
    const blocked = sourceDataProblem;

    const images = await ensureProductImages(admin, productId, payload);
    await setStage("MEDIA");
    await setImages(images.expected, images.attached);

    const variantImageError = await attachVariantImages(
      admin,
      productId,
      payload,
      images.mediaIdBySourceUrl,
      [],
    );
    await setStage("VARIANTS");

    await setStage("COLLECTIONS");

    const publishError = await publishProduct(admin, productId);

    // The SaaS authorises the redirect by putting the old path in the payload;
    // only the connector knows the handle the product ended up with, because a
    // handle that was already taken comes back changed.
    const redirectFrom = redirectSourcePath(payload);
    let redirectError: string | null = null;
    if (redirectFrom && productHandle) {
      const outcome = await createRedirect(admin, {
        from: redirectFrom,
        target: `/products/${productHandle}`,
      });
      if (!outcome.ok) {
        redirectError = `The product was imported, but the redirect from ${redirectFrom} was not created: ${outcome.error}`;
      }
    }

    const warning = [
      images.error,
      variantImageError,
      collectionError,
      publishError,
      redirectError,
      ...plan.warnings,
      inventory.warning,
    ]
      .filter(Boolean)
      .join(" | ") || null;

    const mediaMissing =
      images.expected > 0 && images.attached === 0 && images.pending === 0;
    const mediaIncomplete =
      images.attached + images.pending < images.expected;
    const awaitingMedia = !mediaMissing && images.pending > 0;

    // complete is false when media is outstanding OR inventory could not be
    // confirmed at the expected quantity/location. Source-data inventory
    // problems (missing quantity, shared parent inventory) are blocked:
    // terminal rather than retried indefinitely.
    const complete = !mediaMissing && !awaitingMedia && inventoryOk;

    await recordMapping(item.externalId, productId, complete);

    return {
      shopifyId: productId,
      created,
      complete,
      blocked,
      warning,
      images: {
        expected: images.expected,
        attached: images.attached,
        pending: images.pending,
      },
    };
  },

  async reconcile(context, shopifyId): Promise<ImportWriteResult> {
    const { admin, item, payload, recordMapping, setStage, setImages } = context;
    await setStage("MEDIA");

    const images = await ensureProductImages(admin, shopifyId, payload);
    await setImages(images.expected, images.attached);

    // Re-verify inventory on the settled product so an item left in VERIFYING
    // can complete once the underlying stock issue is resolved.
    const plan = expectedInventory(payload);
    const inventory = await verifyProductInventory(
      admin,
      shopifyId,
      plan.variants,
      plan.locationId,
    );

    // Source-data inventory problems are blocked even on reconcile: they are
    // not transient Shopify failures and must not be retried indefinitely.
    const hasMissingSourceQty = plan.variants.some(
      (v) => v.tracked && v.quantity === null
    );
    const hasParentManaged = plan.variants.some((v) => v.parentManaged);
    const sourceDataProblem = hasMissingSourceQty || hasParentManaged;

    const inventoryOk = sourceDataProblem ? false : inventory.ok;
    const blocked = sourceDataProblem;

    const mediaMissing =
      images.expected > 0 && images.attached === 0 && images.pending === 0;
    const mediaIncomplete =
      images.attached + images.pending < images.expected;
    const awaitingMedia = !mediaMissing && images.pending > 0;

    const complete = !mediaMissing && !awaitingMedia && inventoryOk;

    await recordMapping(item.externalId, shopifyId, complete);

    return {
      shopifyId,
      created: false,
      complete,
      blocked,
      warning: [
        images.error,
        ...plan.warnings,
        inventory.warning,
      ]
        .filter(Boolean)
        .join(" | ") || null,
      images: {
        expected: images.expected,
        attached: images.attached,
        pending: images.pending,
      },
    };
  },
};

export default productWriter;

/**
 * Exposed for `scripts/test-product-media.mjs` and `scripts/test-metafields.mjs`.
 *
 * Those scripts drive the real media and metafield logic against a fake Shopify
 * client and a stubbed `fetch`. The failures they guard against were invisible
 * to the type system and to schema validation: the code compiled, every document
 * was valid, and yet galleries came out empty and every product was rejected.
 *
 * They used to bundle `import-jobs.server.ts`, which held a copy of this logic
 * that the writer had already superseded — so they proved the dead copy worked
 * while the code that actually runs went untested. They now bundle this file.
 */
export const __testing = {
  ensureProductImages,
  verifyProductMedia,
  productImages,
  mediaFailure,
  nodeStatus,
  sourceFileName,
  imageMimeType,
  productMetafields,
  metafieldKey,
  productInput,
  expectedInventory,
  verifyProductInventory,
  inventoryQuantitiesInput,
  classifyInventory,
};

