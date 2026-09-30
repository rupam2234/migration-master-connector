// Reads the most recent import jobs straight from the connector database so the
// real failure can be inspected. Read-only.
import "dotenv/config";
import { PrismaClient } from "@prisma/client";

// Neon requires channel binding / pgbouncer flags; Prisma needs them present on
// the URL, so they are appended when the env value omits them.
const params = new URLSearchParams();
for (const [key, value] of new URL(process.env.DATABASE_URL).searchParams) {
  params.set(key, value);
}
if (!params.has("sslmode")) params.set("sslmode", "require");
if (!params.has("channel_binding")) params.set("channel_binding", "require");
if (!params.has("pgbouncer")) params.set("pgbouncer", "true");
const url = `${process.env.DATABASE_URL.replace(/\?.*$/, "")}?${params}`;

const db = new PrismaClient({ datasources: { db: { url } } });

try {
  const jobs = await db.$queryRawUnsafe(
    `SELECT id, shop, status, "totalItems", "createdAt"
       FROM "shopify"."ImportJob"
      ORDER BY "createdAt" DESC
      LIMIT $1`,
    Number(process.env.LIMIT ?? 3),
  );

  for (const job of jobs) {
    console.log("=".repeat(70));
    console.log(`JOB ${job.id}`);
    console.log(
      `  shop=${job.shop} status=${job.status} total=${job.totalItems} created=${new Date(job.createdAt).toISOString()}`,
    );
    // The per-item stage/image columns are added by a migration that has not been
    // applied to the live database yet, so they are selected defensively.
    const items = await db.$queryRawUnsafe(
      `SELECT "externalId", status, "shopifyId", error, payload
         FROM "shopify"."ImportItem"
        WHERE "jobId" = $1::uuid
        ORDER BY "createdAt" ASC`,
      job.id,
    );
    for (const item of items) {
      const payloadImages = Array.isArray(item.payload?.images) ? item.payload.images : [];
      console.log(
        `  - externalId=${item.externalId} status=${item.status} ` +
          `payloadImages=${payloadImages.length} shopifyId=${item.shopifyId ?? "(none)"}`,
      );
      if (item.error) console.log(`      error: ${String(item.error).slice(0, 600)}`);

      // The payload is the exact object handed to productSet, so its keys and
      // the variant shape are what the mutation is actually validated against.
      if (process.env.SHOW_PAYLOAD) {
        // The metafield list is rebuilt in the order the connector pushes it, so
        // metafields.0 in a Shopify error can be matched to a field here.
        const payload = item.payload ?? {};
        const meta = Array.isArray(payload.meta) ? payload.meta : [];
        const ordered = [
          ["short_description", payload.shortDescription],
          ...meta.map((entry) => [entry?.key, entry?.value]),
          ["woo_source_id", payload.sourceId],
          ["woo_source_url", payload.sourceUrl],
          ["woo_tax_status", payload.taxStatus],
          ["woo_shipping_class", payload.shippingClass],
          ["woo_length", payload.dimensions?.length],
          ["woo_width", payload.dimensions?.width],
          ["woo_height", payload.dimensions?.height],
        ];
        ordered.forEach(([key, value], index) => {
          const str = String(value ?? "");
          if (!str) return;
          const numeric = /^-?\d+(\.\d+)?$/.test(str);
          const overflows = numeric && Math.abs(Number(str)) > 2_147_483_647;
          console.log(
            `      [${index}] ${key} = ${JSON.stringify(str).slice(0, 60)}` +
              `${numeric ? (overflows ? "  <-- OVERFLOWS number_decimal" : "  (numeric, fits)") : ""}`,
          );
        });
      }
    }
  }
} catch (error) {
  console.error("DB error:", error.message);
  process.exitCode = 1;
} finally {
  await db.$disconnect();
}
