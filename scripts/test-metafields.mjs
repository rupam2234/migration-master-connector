// Regression test for the metafield type coercion that rejected every product.
//
// WooCommerce product ids are 13-digit numbers. The connector classified any
// purely-numeric metafield value as `number_decimal`, which Shopify stores as a
// 32-bit float, so ids like 9544607564035 overflowed and the whole productSet
// was rejected with:
//
//   Variable $input of type ProductSetInput! was provided invalid value for
//   metafields.0.value (Could not coerce value 9544607564035 to String)
//
// That error is fatal for the product, not a warning, so one bad field stopped
// every product from being created at all.
//
// Run with:  node scripts/test-metafields.mjs
import { build } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const OUT_DIR = mkdtempSync(join(tmpdir(), "mm-meta-"));
const ENTRY = new URL(
  "../app/services/import/import-jobs.server.ts",
  import.meta.url,
).pathname.replace(/^\/([A-Za-z]:)/, "$1");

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
const { productMetafields, productInput, metafieldKey } = __testing;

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

// The real payload shape from the failing job.
const wooPayload = (sourceId) => ({
  sourceId,
  title: "Snowboard",
  shortDescription: "",
  taxStatus: "taxable",
  shippingClass: "",
  sourceUrl: `https://staging.orgoneenergy.org/product/p-${sourceId}`,
  dimensions: { length: null, width: null, height: null },
  meta: [],
  variants: [],
  images: [{ sourceUrl: "https://staging.orgoneenergy.org/a.jpg", alt: "", position: 0 }],
});

const byKey = (fields, key) => fields.find((field) => field.key === key);

console.log("woo_source_id must not be typed as a number");
{
  // The exact id from the reported failure.
  const id = "9544607564035";
  const source = byKey(productMetafields(wooPayload(id)), "woo_source_id");
  ok("woo_source_id is present", Boolean(source));
  ok("woo_source_id is text", source.type === "single_line_text_field", `got ${source.type}`);
  ok(
    "value stays a string",
    source.value === id,
    `got ${JSON.stringify(source.value)} (${typeof source.value})`,
  );
  // 9544607564035 exceeds 2^31-1, so number_decimal cannot represent it.
  ok("id is outside 32-bit range", Math.abs(Number(id)) > 2_147_483_647);
}

console.log("\nevery reported product id is handled");
{
  const ids = [
    "9544607564035",
    "9544607498499",
    "9544607432963",
    "9544607596803",
    "9544607367427",
    "9544607301891",
    "9544607334659",
    "9544607400195",
  ];
  const wrong = ids.filter((id) => {
    const source = byKey(productMetafields(wooPayload(id)), "woo_source_id");
    return source.type !== "single_line_text_field" || source.value !== id;
  });
  ok("all ids are stored as text", wrong.length === 0, wrong.join(", "));
}

console.log("\nin-range numbers still become numbers");
{
  // Genuine measurements should keep their numeric typing.
  const fields = productMetafields({
    ...wooPayload("1"),
    dimensions: { length: "30", width: "20", height: "5" },
  });
  ok("woo_length is a number", byKey(fields, "woo_length").type === "number_decimal");
  ok("woo_width is a number", byKey(fields, "woo_width").type === "number_decimal");
  ok("length value is numeric", byKey(fields, "woo_length").value === 30);
}

console.log("\nother value shapes are unaffected");
{
  const big = productMetafields({
    ...wooPayload("1"),
    meta: [{ id: 1, key: "big_number", value: "99999999999999" }],
  });
  ok(
    "long digit string stays text",
    byKey(big, "big_number").type === "single_line_text_field",
    `got ${byKey(big, "big_number").type}`,
  );
  const bool = productMetafields({
    ...wooPayload("1"),
    meta: [{ id: 1, key: "is_featured", value: "true" }],
  });
  ok("booleans still coerce", byKey(bool, "is_featured").type === "boolean");
  const long = productMetafields({
    ...wooPayload("1"),
    meta: [{ id: 1, key: "notes", value: "x".repeat(400) }],
  });
  ok("long text uses multi_line", byKey(long, "notes").type === "multi_line_text_field");
}

console.log("\nproductInput carries the corrected metafields");
{
  const input = productInput({
    sourceId: "9544607564035",
    payload: wooPayload("9544607564035"),
  });
  const source = (input.metafields ?? []).find((f) => f.key === "woo_source_id");
  ok("metafields present on input", Array.isArray(input.metafields));
  ok(
    "woo_source_id is text on the input",
    source?.type === "single_line_text_field",
    `got ${source?.type}`,
  );
  ok("value is the id string", source?.value === "9544607564035");
}

console.log("\nmetafieldKey");
{
  ok("slugifies", metafieldKey("Total Sales") === "total_sales");
  ok("trims underscores", metafieldKey("__lead") === "lead");
  ok("caps length", metafieldKey("x".repeat(100)).length === 64);
}

rmSync(OUT_DIR, { recursive: true, force: true });

console.log(
  failures === 0
    ? `\nAll ${checks} checks passed.`
    : `\n${failures} of ${checks} checks FAILED.`,
);
process.exit(failures === 0 ? 0 : 1);
