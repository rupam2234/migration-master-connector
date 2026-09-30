// Drives a real import through the DEPLOYED connector, end to end: submits a job
// over the signed MM channel, then ticks it until terminal, and reports what the
// connector recorded per product. This is the only check that proves the shipped
// build — not the local source — actually writes products and images.
//
//   node --env-file=.env.local scripts/probe-live-import.mjs
//   PROBE_IMAGE_URL=https://... node --env-file=.env.local scripts/probe-live-import.mjs
import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { createHmac } from "node:crypto";

const params = new URLSearchParams();
for (const [key, value] of new URL(process.env.DATABASE_URL).searchParams) {
  params.set(key, value);
}
if (!params.has("sslmode")) params.set("sslmode", "require");
if (!params.has("channel_binding")) params.set("channel_binding", "require");
if (!params.has("pgbouncer")) params.set("pgbouncer", "true");
const url = `${process.env.DATABASE_URL.replace(/\?.*$/, "")}?${params}`;

const db = new PrismaClient({ datasources: { db: { url } } });
const CONNECTOR =
  process.env.SHOPIFY_CONNECTOR_URL ?? "https://shopify.migrationmaster.online";

async function withRetry(label, fn) {
  let lastError;
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
    }
  }
  console.error(`${label} failed:`, lastError?.message?.split("\n")[0]);
  return null;
}

const signedFetch = async (connectionId, secret, path, init = {}) => {
  // The signature covers the exact bytes sent, so the body is serialised once and
  // that same string is both signed and transmitted.
  const rawBody = init.body === undefined ? "" : JSON.stringify(init.body);
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const signature = createHmac("sha256", secret)
    .update(`${rawBody}.${timestamp}.${connectionId}`)
    .digest("hex");
  const response = await fetch(`${CONNECTOR}${path}`, {
    method: init.method ?? (rawBody ? "POST" : "GET"),
    ...(rawBody ? { body: rawBody } : {}),
    headers: {
      Accept: "application/json",
      ...(rawBody ? { "Content-Type": "application/json" } : {}),
      "X-MM-Connection-Id": connectionId,
      "X-MM-Timestamp": timestamp,
      "X-MM-Signature": signature,
    },
  });
  const text = await response.text();
  try {
    return { status: response.status, json: JSON.parse(text) };
  } catch {
    return { status: response.status, json: { raw: text.slice(0, 300) } };
  }
};

// One throwaway product per PROBE_COUNT, so throughput can be measured on a
// realistic batch instead of guessed at.
const IMAGE = process.env.PROBE_IMAGE_URL;
// PROBE_SOURCE_ID lets a real WooCommerce id be replayed, which is how the
// metafield number_decimal overflow was reproduced against the deployed build.
const BASE_SOURCE_ID = process.env.PROBE_SOURCE_ID;
const COUNT = Number(process.env.PROBE_COUNT ?? 1);

const makePayload = (index) => ({
  sourceId: BASE_SOURCE_ID
    ? `${BASE_SOURCE_ID}${index === 0 ? "" : `-${index}`}`
    : `mm-probe-${Date.now()}-${index}`,
  title: `MM deployed import probe ${index}`,
  handle: `mm-deployed-probe-${Date.now()}-${index}`,
  description: "Probe created by the deployed connector import probe.",
  shortDescription: "",
  status: "draft",
  vendor: "",
  productType: "",
  tags: [],
  categories: [],
  price: "19.99",
  compareAtPrice: null,
  stockQuantity: 3,
  manageStock: true,
  barcode: "",
  weight: "1",
  weightUnit: "kg",
  requiresShipping: true,
  taxable: false,
  taxStatus: "none",
  shippingClass: "",
  dimensions: { length: null, width: null, height: null },
  meta: [],
  images: IMAGE ? [{ sourceUrl: IMAGE, alt: "probe", position: 0 }] : [],
  variants: [],
  seo: { title: "", description: "" },
});

try {
  const connection = await withRetry("connection", () =>
    db.$queryRawUnsafe(
      `SELECT id, project_name, destination_address,
              destination_credentials->>'channelSecret' AS secret,
              destination_credentials->>'inventoryLocationId' AS location
         FROM migration_connections
        WHERE destination_platform = 'Shopify'
          AND destination_status = 'CONNECTED'
          AND destination_credentials->>'channelSecret' IS NOT NULL
        ORDER BY updated_at DESC LIMIT 1`,
    ),
  );
  if (!connection?.length) {
    console.error("no connected channel");
    process.exit(1);
  }
  const row = connection[0];
  console.log(
    `project=${row.project_name} shop=${row.destination_address} location=${row.location ?? "(none)"}`,
  );
  console.log(`image under test: ${IMAGE ?? "(none - product only)"}`);
  console.log(`products in batch: ${COUNT}`);

  const startedAtAll = Date.now();
  const created = await signedFetch(row.id, row.secret, "/api/mm/v1/imports", {
    method: "POST",
    body: {
      connectionId: row.id,
      channelSecret: row.secret,
      resource: "products",
      items: Array.from({ length: COUNT }, (_, index) => {
        const payload = makePayload(index);
        return {
          externalId: payload.sourceId,
          payload: { ...payload, inventoryLocationId: row.location },
        };
      }),
    },
  });
  console.log(`1. create job -> ${created.status}`);
  if (created.status >= 400) {
    console.log(JSON.stringify(created.json, null, 2).slice(0, 800));
    process.exit(1);
  }
  const jobId = created.json?.job?.id;
  let job = created.json.job;
  console.log(`   jobId=${jobId} status=${job.status}`);

  for (let tick = 1; tick <= 25; tick += 1) {
    if (!["QUEUED", "RUNNING"].includes(job.status)) break;
    const startedAt = Date.now();
    const next = await signedFetch(
      row.id,
      row.secret,
      `/api/mm/v1/imports/${jobId}/start`,
      { method: "POST", body: {} },
    );
    if (next.status >= 400) {
      console.log(`   tick ${tick} -> ${next.status} ${JSON.stringify(next.json).slice(0, 300)}`);
      break;
    }
    job = next.json?.job ?? job;
    console.log(
      `   tick ${tick}: ${Date.now() - startedAt}ms processed=${job.processed}/${job.totalItems} ` +
        `status=${job.status} failed=${job.failed}`,
    );
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  const totalSeconds = ((Date.now() - startedAtAll) / 1000).toFixed(1);
  console.log(`   wall clock: ${totalSeconds}s`);

  console.log(
    `2. final status=${job.status} processed=${job.processed}/${job.totalItems} ` +
      `succeeded=${job.succeeded} failed=${job.failed} skipped=${job.skipped}`,
  );
  for (const item of job.items ?? []) {
    console.log(
      `   - ${item.externalId} status=${item.status} stage=${item.stage} ` +
        `images=${item.imagesAttached ?? 0}/${item.imagesExpected ?? 0} ` +
        `shopifyId=${item.shopifyId ?? "(none)"}`,
    );
    if (item.error) console.log(`       error: ${String(item.error).slice(0, 400)}`);
  }
  console.log(`\nprobeSourceIds: ${(job.items ?? []).map((i) => i.externalId).join(", ")}`);
} catch (error) {
  console.error("error:", error.message);
  process.exitCode = 1;
} finally {
  await db.$disconnect();
}

