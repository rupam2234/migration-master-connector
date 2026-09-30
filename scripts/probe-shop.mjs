// End-to-end probe against a real store, using the session token from the
// database. It runs the exact sequence the connector's import path uses, so the
// whole chain is proven against Shopify rather than inferred from the docs:
//
//   1. productSet            — create the product
//   2. stagedUploadsCreate   — reserve an upload target
//   3. POST to the target    — send the image bytes
//   4. productUpdate(media:) — attach the staged resourceUrl
//   5. read the gallery back — confirm the image really landed
//   6. productDelete         — clean up
//
// The probe creates a clearly named DRAFT product ("MM probe product") and
// removes it again, so the store is left as it was found.
//
//   node --env-file=.env.local scripts/probe-live-connector.mjs
//   PROBE_CLEANUP=1 ...   # only remove leftovers from earlier runs
//   KEEP_PROBE=1 ...      # keep the product for manual inspection
import "dotenv/config";
import { PrismaClient } from "@prisma/client";

const params = new URLSearchParams();
for (const [key, value] of new URL(process.env.DATABASE_URL).searchParams) {
  params.set(key, value);
}
if (!params.has("sslmode")) params.set("sslmode", "require");
if (!params.has("channel_binding")) params.set("channel_binding", "require");
if (!params.has("pgbouncer")) params.set("pgbouncer", "true");
const url = `${process.env.DATABASE_URL.replace(/\?.*$/, "")}?${params}`;

const db = new PrismaClient({ datasources: { db: { url } } });
const API_VERSION = "2026-07";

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

const PRODUCT_SET = `#graphql
  mutation ImportProduct($input: ProductSetInput!, $synchronous: Boolean!) {
    productSet(input: $input, synchronous: $synchronous) {
      product { id handle title }
      productSetOperation { id status }
      userErrors { field message }
    }
  }`;

const STAGED_UPLOADS_CREATE = `#graphql
  mutation CreateStagedUploads($input: [StagedUploadInput!]!) {
    stagedUploadsCreate(input: $input) {
      stagedTargets { url resourceUrl parameters { name value } }
      userErrors { field message }
    }
  }`;

const ATTACH_MEDIA = `#graphql
  mutation AttachProductImages($productId: ID!, $media: [CreateMediaInput!]!) {
    productUpdate(product: { id: $productId }, media: $media) {
      product { id }
      userErrors { field message }
    }
  }`;

const READ_MEDIA = `#graphql
  query ImportedProductMedia($id: ID!) {
    product(id: $id) {
      media(first: 100) {
        nodes {
          id
          status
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

const DUMP = `#graphql
  query Dump($id: ID!) {
    product(id: $id) {
      id title handle status vendor productType tags
      descriptionHtml
      seo { title description }
      collections(first: 20) { nodes { id title handle } }
      metafields(first: 20, namespace: "custom") {
        nodes { key type value }
      }
      variants(first: 10) {
        nodes { id title price sku barcode taxable
          inventoryItem { tracked requiresShipping sku }
          selectedOptions { name value } }
      }
      media(first: 20) {
        nodes { id status alt
          ... on MediaImage { fileStatus image { url } } }
      }
    }
  }`;

// productDelete takes an `input` object in this API version, not a bare id — the
// earlier form failed validation and silently deleted nothing.
const CLEANUP = `#graphql
  mutation DeleteProbe($input: ProductDeleteInput!) {
    productDelete(input: $input) {
      deletedProductId
      userErrors { field message }
    }
  }`;

const LIST_PROBES = `#graphql
  query ProbeProducts($query: String!) {
    products(first: 20, query: $query) { nodes { id title handle status } }
  }`;

/** A tiny valid PNG, so the staged upload has real bytes to send. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

// A minimal input built the same way productInput() builds one: a default
// Title option plus a single variant.
const probeInput = {
  title: "MM probe product",
  handle: `mm-probe-${Date.now()}`,
  status: "DRAFT",
  productOptions: [
    { name: "Title", position: 1, values: [{ name: "Default Title" }] },
  ],
  variants: [
    {
      optionValues: [{ optionName: "Title", name: "Default Title" }],
      position: 1,
      price: "1.00",
    },
  ],
};

try {
  const shops = await withRetry("shops", () =>
    db.$queryRawUnsafe(
      `SELECT shop, length("accessToken") AS token_len
         FROM "shopify"."Session" ORDER BY shop`,
    ),
  );
  console.log("shops:", JSON.stringify(shops));
  if (!shops?.length) {
    console.error("no sessions at all");
    process.exit(1);
  }

  const wanted = (process.env.SHOP_HINT ?? "test-wkiupkdu").toLowerCase();
  const match =
    shops.find((row) => row.shop.toLowerCase().includes(wanted)) ?? shops[0];
  const session = await withRetry("token", () =>
    db.$queryRawUnsafe(
      `SELECT shop, "accessToken" FROM "shopify"."Session" WHERE shop = $1 LIMIT 1`,
      match.shop,
    ),
  );
  if (!session?.length) {
    console.error("could not read access token for", match.shop);
    process.exit(1);
  }
  const { shop, accessToken } = session[0];
  console.log(`shop=${shop}`);

  const gql = async (query, variables) => {
    const response = await fetch(
      `https://${shop}/admin/api/${API_VERSION}/graphql.json`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Shopify-Access-Token": accessToken,
        },
        body: JSON.stringify({ query, variables }),
      },
    );
    return response.json();
  };

  // PRODUCT_ID dumps an existing product instead of running the probe, so an
  // already-imported product can be checked field by field.
  if (process.env.PRODUCT_ID) {
    const dumped = await gql(DUMP, { id: process.env.PRODUCT_ID });
    if (dumped.errors?.length) {
      console.log(`dump errors: ${JSON.stringify(dumped.errors)}`);
    } else {
      console.log(JSON.stringify(dumped.data?.product, null, 2));
    }
    process.exit(0);
  }

  // Cleanup-only mode: remove every probe product left behind by earlier runs.
  // Both handle families are swept — the direct-API probe (mm-probe-*) and the
  // import-channel probe (mm-deployed-probe-*).
  if (process.env.PROBE_CLEANUP === "1") {
    for (const pattern of ["handle:mm-probe-*", "handle:mm-deployed-probe-*"]) {
      const found = await gql(LIST_PROBES, { query: pattern });
      const nodes = found.data?.products?.nodes ?? [];
      console.log(`${pattern}: ${nodes.length} found`);
      for (const node of nodes) {
        const removed = await gql(CLEANUP, { input: { id: node.id } });
        const result = removed.data?.productDelete ?? removed.errors;
        console.log(`  ${node.handle} -> ${JSON.stringify(result)}`);
      }
    }
    // Confirm the sweep actually emptied both queries.
    for (const pattern of ["handle:mm-probe-*", "handle:mm-deployed-probe-*"]) {
      const after = await gql(LIST_PROBES, { query: pattern });
      const left = after.data?.products?.nodes ?? [];
      console.log(
        `remaining ${pattern}: ${left.length} ${left.map((n) => `${n.handle}(${n.status})`).join(", ")}`,
      );
    }
    process.exit(0);
  }

  // 1. Create the product.
  const created = await gql(PRODUCT_SET, { input: probeInput, synchronous: true });
  if (created.errors?.length) {
    console.error("productSet errors:", JSON.stringify(created.errors, null, 2));
    process.exit(1);
  }
  const productId = created.data?.productSet?.product?.id;
  console.log(`1. created ${productId}`);
  console.log(`   userErrors: ${JSON.stringify(created.data?.productSet?.userErrors)}`);

  // 2. Stage an upload target for one image.
  const staged = await gql(STAGED_UPLOADS_CREATE, {
    input: [
      {
        filename: "probe.png",
        mimeType: "image/png",
        resource: "IMAGE",
        httpMethod: "POST",
        fileSize: String(PNG.length),
      },
    ],
  });
  if (staged.errors?.length) {
    console.error("   stagedUploadsCreate errors:", JSON.stringify(staged.errors, null, 2));
  }
  const target = staged.data?.stagedUploadsCreate?.stagedTargets?.[0];
  console.log(`2. stagedUploadsCreate userErrors: ${JSON.stringify(staged.data?.stagedUploadsCreate?.userErrors)}`);
  if (!target?.url) {
    console.error("   no staged target returned; stopping");
    process.exit(1);
  }
  console.log(`   resourceUrl: ${target.resourceUrl}`);

  // 3. POST the bytes to the staged target.
  const form = new FormData();
  for (const parameter of target.parameters ?? []) {
    form.append(parameter.name, parameter.value);
  }
  form.append("file", new Blob([PNG], { type: "image/png" }), "probe.png");
  const upload = await fetch(target.url, { method: "POST", body: form });
  console.log(`3. staged upload POST -> ${upload.status}`);

  // 4. Attach the staged resourceUrl to the product.
  const attached = await gql(ATTACH_MEDIA, {
    productId,
    media: [
      { originalSource: target.resourceUrl, mediaContentType: "IMAGE", alt: "probe" },
    ],
  });
  if (attached.errors?.length) {
    console.error("4. productUpdate(media) errors:", JSON.stringify(attached.errors, null, 2));
  }
  console.log(`4. productUpdate userErrors: ${JSON.stringify(attached.data?.productUpdate?.userErrors)}`);

  // 5. Read the gallery back after a short settle.
  await new Promise((resolve) => setTimeout(resolve, 3000));
  const media = await gql(READ_MEDIA, { id: productId });
  if (media.errors?.length) {
    console.error("5. media read errors:", JSON.stringify(media.errors, null, 2));
  }
  const nodes = media.data?.product?.media?.nodes ?? [];
  console.log(`5. media nodes: ${nodes.length}`);
  for (const node of nodes) {
    console.log(
      `   ${node.id} status=${node.status} fileStatus=${node.fileStatus} url=${node.image?.url ?? "(none)"}`,
    );
    if (node.mediaErrors?.length) console.log(`     mediaErrors ${JSON.stringify(node.mediaErrors)}`);
    if (node.fileErrors?.length) console.log(`     fileErrors ${JSON.stringify(node.fileErrors)}`);
  }

  // 5b. Dump the imported product so every field can be checked, not just media.
  if (process.env.DUMP_PRODUCT) {
    const dumped = await gql(
      `#graphql query Dump($id: ID!) {
         product(id: $id) {
           id title handle status vendor productType tags descriptionHtml
           seo { title description }
           variants(first: 10) {
             nodes {
               id title price compareAtPrice sku barcode taxable
               inventoryQuantity
               inventoryItem { tracked requiresShipping sku weight { value unit } }
               selectedOptions { name value }
               image { url }
             }
           }
           collections(first: 10) { nodes { id title handle } }
           media(first: 20) { nodes { id status fileStatus alt ... on MediaImage { image { url } } } }
         }
       }`,
      { id: productId },
    );
    if (dumped.errors?.length) {
      console.log(`5b. dump errors: ${JSON.stringify(dumped.errors)}`);
    } else {
      console.log(`5b. product dump:\n${JSON.stringify(dumped.data?.product, null, 2)}`);
    }
  }

  // 6. Clean up, unless KEEP_PROBE=1, so the store is left as it was found.
  if (process.env.KEEP_PROBE !== "1") {
    const removed = await gql(CLEANUP, { input: { id: productId } });
    console.log(`6. cleanup: ${JSON.stringify(removed.data?.productDelete ?? null)}`);
  }
} catch (error) {
  console.error("error:", error.message);
  process.exitCode = 1;
} finally {
  await db.$disconnect();
}


