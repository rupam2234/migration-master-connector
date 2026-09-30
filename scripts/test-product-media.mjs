// Behavioural checks for the product media pipeline.
//
// The bugs this guards against were invisible to the type system and to schema
// validation: the code compiled, every document was valid against Shopify's
// schema, and yet galleries came out empty. So this drives the real
// `ensureProductImages` against a fake Shopify client and a stubbed `fetch`, and
// asserts on what actually ends up attached.
//
// Run with:  node scripts/test-product-media.mjs
import { build } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const OUT_DIR = mkdtempSync(join(tmpdir(), "mm-media-"));
const ENTRY = new URL(
  "../app/services/import/import-jobs.server.ts",
  import.meta.url,
).pathname.replace(/^\/([A-Za-z]:)/, "$1");

// The module pulls in Prisma and the Shopify session layer at import time.
// Neither is reachable here, so both are replaced with inert stubs; the media
// code under test never touches them.
//
// The patterns match the specifier as written in the source (esbuild's onResolve
// reports that, not a resolved absolute path).
const STUBS = {
  "shopify\\.server$": `
    export const unauthenticated = { admin: async () => ({}) };
    export default {};
  `,
  "db\\.server$": `
    const noop = () => Promise.resolve(null);
    export default new Proxy({}, { get: () => noop });
  `,
  "^@prisma/client$": `
    export class PrismaClient {}
    export const Prisma = {};
    export default {};
  `,
};

const outfile = join(OUT_DIR, "import-jobs.mjs");
await build({
  entryPoints: [ENTRY],
  outfile,
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node20",
  logLevel: "error",
  plugins: [
    {
      name: "stub-infrastructure",
      setup(build) {
        build.onResolve({ filter: /.*/ }, (args) => {
          const key = Object.keys(STUBS).find((pattern) =>
            new RegExp(pattern).test(args.path),
          );
          if (!key) return null;
          return { path: key, namespace: "stub" };
        });
        build.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({
          contents: STUBS[args.path],
          loader: "js",
        }));
      },
    },
  ],
});

const { __testing } = await import(pathToFileURL(outfile).href);
const {
  ensureProductImages,
  verifyProductMedia,
  productImages,
  mediaFailure,
  nodeStatus,
  sourceFileName,
  imageMimeType,
} = __testing;

let failures = 0;
let checks = 0;
const ok = (label, condition, detail) => {
  checks += 1;
  if (condition) {
    console.log(`  ok    ${label}`);
    return;
  }
  failures += 1;
  console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
};

// A real 1x1 PNG, so byte-level work (size, mime sniffing) behaves as in prod.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const healthyNode = (id) => ({
  id,
  status: "READY",
  fileStatus: "READY",
  mediaErrors: [],
  fileErrors: [],
});

/**
 * Fake Shopify client. `media` is the product's live gallery; every successful
 * attach appends to it, exactly as the real productUpdate(media:) does.
 */
function fakeShopify(options = {}) {
  const state = {
    media: options.media ?? [],
    stagedCalls: 0,
    attachCalls: 0,
    attachSucceeds: options.attachSucceeds ?? true,
    forceStatus: options.forceStatus ?? null,
  };
  const graphql = async (query, opts) => {
    const vars = opts?.variables ?? {};
    if (query.includes("ImportedProductMedia")) {
      // `forceStatus` simulates Shopify accepting an image that never finishes
      // processing, so the "pending" path can be exercised.
      const nodes = state.forceStatus
        ? state.media.map((node) => ({ ...node, status: state.forceStatus, fileStatus: state.forceStatus }))
        : state.media;
      return jsonResponse({ data: { product: { media: { nodes } } } });
    }
    if (query.includes("AttachProductImages")) {
      state.attachCalls += 1;
      if (!state.attachSucceeds) {
        return jsonResponse({
          data: {
            productUpdate: {
              product: { id: "gid://shopify/Product/1" },
              userErrors: [{ field: ["media"], message: "Staged upload could not be read" }],
            },
          },
        });
      }
      for (const entry of vars.media ?? []) {
        state.media.push(
          healthyNode(`gid://shopify/MediaImage/${state.media.length + 1}`),
        );
      }
      return jsonResponse({
        data: {
          productUpdate: {
            product: { id: "gid://shopify/Product/1" },
            userErrors: [],
          },
        },
      });
    }
    if (query.includes("CreateStagedUploads")) {
      state.stagedCalls += 1;
      return jsonResponse({
        data: {
          stagedUploadsCreate: {
            stagedTargets: (vars.input ?? []).map((entry, index) => ({
              url: "https://s3.example.test/upload",
              resourceUrl: `https://s3.example.test/resource/${index}`,
              parameters: [
                { name: "key", value: `tmp/${index}` },
                { name: "Content-Type", value: entry.mimeType },
              ],
            })),
            userErrors: [],
          },
        },
      });
    }
    throw new Error(`unexpected query: ${query.slice(0, 60)}`);
  };
  return { state, graphql };
}

/** Stubs global fetch: serves image bytes and accepts the staged upload POST. */
function stubFetch(options = {}) {
  const original = globalThis.fetch;
  const calls = { images: 0, uploads: 0 };
  globalThis.fetch = async (url) => {
    const href = String(url);
    if (href.includes("s3.example.test")) {
      calls.uploads += 1;
      return new Response(null, { status: 204 });
    }
    calls.images += 1;
    if (options.imageFails) return new Response("nope", { status: 403 });
    return new Response(PNG, {
      status: 200,
      headers: {
        "content-type": "image/png",
        "content-length": String(PNG.length),
      },
    });
  };
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

const payloadWith = (urls) => ({
  images: urls.map((url, index) => ({
    sourceUrl: url,
    alt: `alt ${index}`,
    position: index,
  })),
  variants: [],
});

console.log("productImages");
{
  const images = productImages(payloadWith(["https://src.test/a.jpg", "https://src.test/b.jpg"]));
  ok("keeps gallery order", images[0].sourceUrl.endsWith("a.jpg"));
  ok(
    "dedupes repeated urls",
    productImages(payloadWith(["https://src.test/a.jpg", "https://src.test/a.jpg"])).length === 1,
  );
  ok(
    "drops non-http urls",
    productImages(payloadWith(["ftp://src.test/a.jpg", "data:image/png;base64,x"])).length === 0,
  );
}

console.log("\nmediaFailure / nodeStatus");
{
  ok("fileStatus FAILED is a failure", mediaFailure({ id: "1", fileStatus: "FAILED" }) !== null);
  ok("status FAILED is a failure", mediaFailure({ id: "1", status: "FAILED" }) !== null);
  ok("READY is not a failure", mediaFailure(healthyNode("1")) === null);
  ok(
    "mediaErrors surfaces a message",
    (mediaFailure({ id: "1", mediaErrors: [{ message: "IMAGE_DOWNLOAD_FAILURE" }] }) ?? "").includes("IMAGE_DOWNLOAD_FAILURE"),
  );
  ok(
    "fileErrors surfaces a code",
    (mediaFailure({ id: "1", fileErrors: [{ code: "FILE_READ_ERROR" }] }) ?? "").includes("FILE_READ_ERROR"),
  );
  ok("nodeStatus prefers fileStatus", nodeStatus({ fileStatus: "PROCESSING", status: "READY" }) === "PROCESSING");
  ok("nodeStatus falls back to status", nodeStatus({ status: "READY" }) === "READY");
  ok("nodeStatus is empty when neither is set", nodeStatus({}) === "");
}

console.log("\nimageMimeType / sourceFileName");
{
  ok("sniffs .png", imageMimeType("https://s.test/a.png") === "image/png");
  ok("ignores query string", imageMimeType("https://s.test/a.png?v=2") === "image/png");
  ok("uses content-type when unknown", imageMimeType("https://s.test/x", "image/webp") === "image/webp");
  ok("defaults to jpeg", imageMimeType("https://s.test/x") === "image/jpeg");
  ok("appends extension when missing", sourceFileName("https://s.test/photo", "image/png") === "photo.png");
  ok("keeps an existing extension", sourceFileName("https://s.test/photo.jpg", "image/png") === "photo.jpg");
}

console.log("\nensureProductImages — attaches a fresh gallery");
{
  const shopify = fakeShopify();
  const net = stubFetch();
  try {
    const result = await ensureProductImages(
      shopify,
      "gid://shopify/Product/1",
      payloadWith(["https://src.test/a.png", "https://src.test/b.png"]),
    );
    ok("expected counts both images", result.expected === 2, `got ${result.expected}`);
    ok("attached counts both images", result.attached === 2, `got ${result.attached}`);
    ok("no error reported", result.error === null, String(result.error));
    ok("product really holds 2 media", shopify.state.media.length === 2, `got ${shopify.state.media.length}`);
    ok("one stagedUploadsCreate for the gallery", shopify.state.stagedCalls === 1, `got ${shopify.state.stagedCalls}`);
    ok("variant image ids resolved", result.mediaIdBySourceUrl.size === 2, `got ${result.mediaIdBySourceUrl.size}`);
  } finally {
    net.restore();
  }
}

console.log("\nensureProductImages — the source store refuses the image");
{
  const shopify = fakeShopify();
  const net = stubFetch({ imageFails: true });
  try {
    const result = await ensureProductImages(
      shopify,
      "gid://shopify/Product/1",
      payloadWith(["https://src.test/a.png"]),
    );
    ok("expected still counts the image", result.expected === 1);
    ok("attached is zero", result.attached === 0, `got ${result.attached}`);
    ok("pending is zero", result.pending === 0, `got ${result.pending}`);
    ok("an error is reported", typeof result.error === "string" && result.error.length > 0);
    ok("the error names the url", String(result.error).includes("src.test"));
    ok("nothing was attached to the product", shopify.state.media.length === 0);
  } finally {
    net.restore();
  }
}

console.log("\nensureProductImages — Shopify rejects the attach");
{
  const shopify = fakeShopify({ attachSucceeds: false });
  const net = stubFetch();
  try {
    const result = await ensureProductImages(
      shopify,
      "gid://shopify/Product/1",
      payloadWith(["https://src.test/a.png"]),
    );
    ok("attached is zero", result.attached === 0, `got ${result.attached}`);
    ok("userErrors is surfaced", String(result.error).includes("Staged upload could not be read"), String(result.error));
  } finally {
    net.restore();
  }
}

console.log("\nensureProductImages — a still-processing image is pending, not missing");
{
  const shopify = fakeShopify({ forceStatus: "PROCESSING" });
  const net = stubFetch();
  try {
    const result = await ensureProductImages(
      shopify,
      "gid://shopify/Product/1",
      payloadWith(["https://src.test/a.png"]),
    );
    ok("the image is on the product", shopify.state.media.length === 1, `got ${shopify.state.media.length}`);
    ok("pending is reported", result.pending === 1, `got ${result.pending}`);
    ok("attached excludes pending", result.attached === 0, `got ${result.attached}`);
    ok("it was not re-uploaded", shopify.state.attachCalls === 1, `got ${shopify.state.attachCalls}`);
  } finally {
    net.restore();
  }
}

console.log("\nensureProductImages — repairs a product missing its tail");
{
  // One healthy image already present and the source wants two: the second was
  // never uploaded by an earlier broken run and must be attached now.
  const shopify = fakeShopify({ media: [healthyNode("gid://shopify/MediaImage/1")] });
  const net = stubFetch();
  try {
    const result = await ensureProductImages(
      shopify,
      "gid://shopify/Product/1",
      payloadWith(["https://src.test/a.png", "https://src.test/b.png"]),
    );
    ok("both images are now present", shopify.state.media.length === 2, `got ${shopify.state.media.length}`);
    ok("attached counts both", result.attached === 2, `got ${result.attached}`);
  } finally {
    net.restore();
  }
}

console.log("\nensureProductImages — a failed node does not block the images after it");
{
  // The classic misalignment: node 0 FAILED but still occupies gallery position
  // 0, so slicing by healthy count would skip image 1 entirely.
  const shopify = fakeShopify({
    media: [
      {
        id: "gid://shopify/MediaImage/1",
        status: "FAILED",
        fileStatus: "FAILED",
        mediaErrors: [{ code: "IMAGE_DOWNLOAD_FAILURE", message: "bad" }],
        fileErrors: [{ code: "IMAGE_DOWNLOAD_FAILURE", details: "bad" }],
      },
    ],
  });
  const net = stubFetch();
  try {
    const result = await ensureProductImages(
      shopify,
      "gid://shopify/Product/1",
      payloadWith(["https://src.test/a.png", "https://src.test/b.png"]),
    );
    ok("the missing tail was uploaded", shopify.state.media.length >= 2, `got ${shopify.state.media.length}`);
    ok("a healthy node now exists", shopify.state.media.some((node) => node.fileStatus === "READY"));
    ok("expected counts both", result.expected === 2, `got ${result.expected}`);
  } finally {
    net.restore();
  }
}

console.log("\nensureProductImages — an already-complete gallery is left alone");
{
  const shopify = fakeShopify({ media: [healthyNode("m1"), healthyNode("m2")] });
  const net = stubFetch();
  try {
    const result = await ensureProductImages(
      shopify,
      "gid://shopify/Product/1",
      payloadWith(["https://src.test/a.png", "https://src.test/b.png"]),
    );
    ok("nothing was re-uploaded", shopify.state.attachCalls === 0, `got ${shopify.state.attachCalls}`);
    ok("still 2 media", shopify.state.media.length === 2, `got ${shopify.state.media.length}`);
    ok("attached counts both", result.attached === 2, `got ${result.attached}`);
  } finally {
    net.restore();
  }
}

console.log("\nverifyProductMedia — an empty gallery is never a success");
{
  const shopify = fakeShopify();
  const result = await verifyProductMedia(shopify, "gid://shopify/Product/1", [
    { sourceUrl: "https://src.test/a.png", alt: "" },
  ]);
  ok("attached is zero", result.attached === 0, `got ${result.attached}`);
  ok("not aligned", result.aligned === false);
  ok("settling is zero", result.settling === 0, `got ${result.settling}`);
}

console.log("\nverifyProductMedia — a settled gallery is aligned");
{
  const shopify = fakeShopify({ media: [healthyNode("m1")] });
  const result = await verifyProductMedia(shopify, "gid://shopify/Product/1", [
    { sourceUrl: "https://src.test/a.png", alt: "" },
  ]);
  ok("aligned", result.aligned === true);
  ok("attached is one", result.attached === 1, `got ${result.attached}`);
  ok("no failure reported", result.failure === null, String(result.failure));
}

rmSync(OUT_DIR, { recursive: true, force: true });

console.log(
  failures === 0
    ? `\nAll ${checks} checks passed.`
    : `\n${failures} of ${checks} checks FAILED.`,
);
process.exit(failures === 0 ? 0 : 1);
