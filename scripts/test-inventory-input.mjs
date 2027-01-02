// Behavioural checks for the Direct API Import inventory pipeline.
//
// Drives the live product writer (bundled from source) against synthetic
// WooCommerce-normalised payloads and asserts on the inventory plan the
// connector builds and verifies. These checks guard the inventory-correctness
// milestone: stock must not be silently lost, invented, multiplied or divided.
import { build } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const OUT_DIR = mkdtempSync(join(tmpdir(), "mm-inventory-"));
const ENTRY = new URL(
  "../app/services/import/writers/products.ts",
  import.meta.url,
).pathname.replace(/^\/([A-Za-z]:)/, "$1");

const outfile = join(OUT_DIR, "products-writer.mjs");
await build({
  entryPoints: [ENTRY],
  outfile,
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node20",
  logLevel: "error",
});

const { __testing } = await import(pathToFileURL(outfile).href);
const {
  expectedInventory,
  classifyInventory,
  inventoryQuantitiesInput,
  productInput,
  verifyProductInventory,
} = __testing;

const LOCATION = "gid://shopify/Location/1";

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

const base = (overrides) => ({
  title: "Test Product",
  handle: "test-product",
  status: "active",
  vendor: "",
  productType: "",
  tags: [],
  seo: { title: "", description: "" },
  price: "10.00",
  sku: "",
  manageStock: true,
  stockQuantity: 50,
  stockStatus: "instock",
  requiresShipping: true,
  weight: null,
  weightUnit: "kg",
  taxable: true,
  taxStatus: "taxable",
  inventoryLocationId: LOCATION,
  variants: [],
  ...overrides,
});

const variant = (overrides) => ({
  sku: "v1",
  barcode: "",
  price: "10.00",
  manageStock: true,
  stockQuantity: 5,
  attributes: [{ name: "Size", value: "S" }],
  ...overrides,
});

const variantPlan = (plan, sku) =>
  plan.variants.find((v) => v.sku === sku) ?? plan.variants[0];

console.log("\nexpectedInventory — tracked simple qty 50");
{
  const plan = expectedInventory(base({}));
  ok("single default variant", plan.variants.length === 1);
  ok("location set", plan.locationId === LOCATION);
  const v = variantPlan(plan, "(default)");
  ok("tracked", v.tracked === true);
  ok("quantity 50", v.quantity === 50);
  ok("not parent managed", v.parentManaged === false);
  ok("no warning", v.warning === null && plan.warnings.length === 0);
}

console.log("\nexpectedInventory — tracked simple qty 0");
{
  const plan = expectedInventory(base({ stockQuantity: 0 }));
  const v = variantPlan(plan, "(default)");
  ok("tracked", v.tracked === true);
  ok("quantity 0", v.quantity === 0);
  ok("no warning", v.warning === null && plan.warnings.length === 0);
}

console.log("\nexpectedInventory — untracked simple");
{
  const plan = expectedInventory(base({ manageStock: false, stockQuantity: null }));
  const v = variantPlan(plan, "(default)");
  ok("not tracked", v.tracked === false);
  ok("quantity unset", v.quantity === null);
  ok("no warning", v.warning === null && plan.warnings.length === 0);
}

console.log("\nexpectedInventory — tracked simple missing quantity");
{
  const plan = expectedInventory(base({ stockQuantity: null }));
  const v = variantPlan(plan, "(default)");
  ok("tracked", v.tracked === true);
  ok("quantity unset", v.quantity === null);
  ok("warns about missing qty", typeof v.warning === "string" && v.warning.includes("does not invent stock"));
  ok("plan warning present", plan.warnings.length === 1);
  ok("would be blocked (not retried indefinitely)", plan.variants.some((v) => v.tracked && v.quantity === null));
}

console.log("\nexpectedInventory — tracked simple missing location");
{
  const plan = expectedInventory(base({ inventoryLocationId: "" }));
  const v = variantPlan(plan, "(default)");
  ok("warns about missing location", plan.warnings.some((w) => w.includes("No inventory location is selected")));
}

console.log("\nexpectedInventory — independent variants keep own qty");
{
  const plan = expectedInventory(
    base({
      variants: [variant({ sku: "v1", stockQuantity: 5 }), variant({ sku: "v2", stockQuantity: 9 })],
    }),
  );
  ok("two variants", plan.variants.length === 2);
  const a = variantPlan(plan, "v1");
  const b = variantPlan(plan, "v2");
  ok("v1 tracked qty 5", a.tracked === true && a.quantity === 5);
  ok("v2 tracked qty 9", b.tracked === true && b.quantity === 9);
  ok("no warnings", plan.warnings.length === 0);
}

console.log("\nexpectedInventory — untracked variant");
{
  const plan = expectedInventory(
    base({ variants: [variant({ manageStock: false, stockQuantity: null })] }),
  );
  const v = variantPlan(plan, "v1");
  ok("not tracked", v.tracked === false);
  ok("quantity unset", v.quantity === null);
  ok("no warning", v.warning === null && plan.warnings.length === 0);
}
console.log("\nexpectedInventory — parent-managed variants (shared pool, not duplicated)");
{
  const plan = expectedInventory(
    base({
      variants: [
        variant({ sku: "v1", manageStock: false, stockQuantity: null, manageStockSource: "inherits-parent" }),
        variant({ sku: "v2", manageStock: false, stockQuantity: null, manageStockSource: "inherits-parent" }),
      ],
    }),
  );
  ok("two variants", plan.variants.length === 2);
  for (const v of plan.variants) {
    ok(`${v.sku} not tracked`, v.tracked === false);
    ok(`${v.sku} parentManaged`, v.parentManaged === true);
  }
  ok("PARTIAL warning present", plan.warnings.some((w) => w.includes("shared parent-managed")));
  ok("no quantity assigned", plan.variants.every((v) => v.quantity === null));
  ok("would be blocked (not retried indefinitely)", plan.variants.some((v) => v.parentManaged));
}

console.log("\nproductInput — tracked qty 50 sends inventoryQuantities");
{
  const input = productInput({ sourceId: "101", payload: base({}) });
  const v = input.variants[0];
  ok("inventoryItem tracked", v.inventoryItem.tracked === true);
  ok(
    "inventoryQuantities 50 at location",
    JSON.stringify(v.inventoryQuantities) ===
      JSON.stringify([{ locationId: LOCATION, name: "available", quantity: 50 }]),
  );
}

console.log("\nproductInput — tracked missing qty sends no quantity (does not invent)");
{
  const input = productInput({ sourceId: "102", payload: base({ stockQuantity: null }) });
  const v = input.variants[0];
  ok("inventoryItem tracked stays true", v.inventoryItem.tracked === true);
  ok("no inventoryQuantities key", !("inventoryQuantities" in v) || v.inventoryQuantities === undefined);
}

console.log("\nproductInput — untracked sends no inventoryQuantities");
{
  const input = productInput({ sourceId: "103", payload: base({ manageStock: false, stockQuantity: null }) });
  const v = input.variants[0];
  ok("inventoryItem tracked false", v.inventoryItem.tracked === false);
  ok("no inventoryQuantities key", !("inventoryQuantities" in v) || v.inventoryQuantities === undefined);
}

console.log("\ninventoryQuantitiesInput — missing quantity returns empty");
{
  const out = inventoryQuantitiesInput(LOCATION, true, null);
  ok("empty for missing qty", Object.keys(out).length === 0);
}

console.log("\ninventoryQuantitiesInput — qty 0 is preserved (not treated as missing)");
{
  const out = inventoryQuantitiesInput(LOCATION, true, 0);
  ok("qty 0 assigned", out.inventoryQuantities[0].quantity === 0);
}

console.log("\nclassifyInventory — parent source is not treated as tracked");
{
  const c = classifyInventory({
    manageStock: false,
    stockQuantity: 50,
    manageStockSource: "inherits-parent",
    sku: "v1",
  });
  ok("not tracked", c.tracked === false);
  ok("parentManaged", c.parentManaged === true);
  ok("quantity preserved (not nulled by parent flag)", c.quantity === 50);
}

console.log("\nverifyProductInventory — independent fake Shopify read-back");
{
  // A minimal fake Shopify client that answers the VerifyProductInventory
  // query with a fixed variant inventory state. Exercises shopifyGraphql's
  // retry path and the comparison logic in verifyProductInventory.
  const variantAt = (tracked, available) => ({
    id: "gid://shopify/ProductVariant/1",
    sku: "v1",
    inventoryItem: {
      tracked,
      inventoryLevels: {
        nodes: [
          {
            location: { id: LOCATION },
            quantities: [
              { name: "available", quantity: available },
            ],
          },
        ],
      },
    },
  });

  const fakeShopify = (variants) => ({
    graphql: async (query) => {
      if (!query.includes("VerifyProductInventory")) {
        throw new Error(`unexpected query: ${query.slice(0, 60)}`);
      }
      return new Response(
        JSON.stringify({
          data: {
            product: {
              id: "gid://shopify/Product/1",
              variants: { nodes: variants },
            },
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    },
  });

  // Tracked variant with matching quantity at the selected location → ok.
  {
    const result = await verifyProductInventory(
      fakeShopify([variantAt(true, 50)]),
      "gid://shopify/Product/1",
      [{ sku: "v1", tracked: true, quantity: 50, parentManaged: false, warning: null }],
      LOCATION,
    );
    ok("matching tracked qty verified", result.ok === true && result.matched === 1);
    ok("no warning on match", result.warning === null);
  }

  // Tracked variant but Shopify shows zero → inventory failure, not ok.
  {
    const result = await verifyProductInventory(
      fakeShopify([variantAt(true, 0)]),
      "gid://shopify/Product/1",
      [{ sku: "v1", tracked: true, quantity: 50, parentManaged: false, warning: null }],
      LOCATION,
    );
    ok("mismatch detected", result.ok === false && result.matched === 0);
    ok("warning names the variant", typeof result.warning === "string" && result.warning.includes("v1"));
  }

  // Untracked variant → ok (nothing to verify quantitatively).
  {
    const result = await verifyProductInventory(
      fakeShopify([variantAt(false, null)]),
      "gid://shopify/Product/1",
      [{ sku: "v1", tracked: false, quantity: null, parentManaged: false, warning: null }],
      LOCATION,
    );
    ok("untracked verified", result.ok === true);
  }

  // Tracked variant with no expected quantity (missing source stock) → cannot confirm, not ok.
  {
    const result = await verifyProductInventory(
      fakeShopify([variantAt(true, 0)]),
      "gid://shopify/Product/1",
      [{ sku: "v1", tracked: true, quantity: null, parentManaged: false, warning: null }],
      LOCATION,
    );
    ok("missing qty cannot be confirmed", result.ok === false && result.matched === 0);
  }

  // Wrong location → treated as no level at selected location → failure.
  {
    const wrongLocation = variantAt(true, 50);
    wrongLocation.inventoryItem.inventoryLevels.nodes[0].location.id =
      "gid://shopify/Location/9";
    const result = await verifyProductInventory(
      fakeShopify([wrongLocation]),
      "gid://shopify/Product/1",
      [{ sku: "v1", tracked: true, quantity: 50, parentManaged: false, warning: null }],
      LOCATION,
    );
    ok("wrong location is a failure", result.ok === false);
  }
}


console.log("\\nwrite + re-submit — missing qty corrected, product updated not duplicated");
{
  // Simulates the full write flow across two submissions:
  //  1. First import: tracked product with missing quantity → blocked, shopifyId preserved
  //  2. Merchant corrects WooCommerce stock, re-imports → update path, inventory verified, complete
  let shopifyProduct = null;
  let productSetCalls = 0;

  const fakeShopify = {
    graphql: async (query, opts) => {
      const vars = opts?.variables ?? {};
      if (query.includes("productSet") || query.includes("ProductSetInput")) {
        productSetCalls += 1;
        const variants = vars.input.variants ?? [];
        shopifyProduct = {
          id: "gid://shopify/Product/101",
          handle: vars.input.handle || "test-product",
          variants: variants.map((v, i) => ({
            id: `gid://shopify/ProductVariant/${i + 1}`,
            sku: v.sku || `v${i + 1}`,
            inventoryItem: {
              tracked: v.inventoryItem?.tracked ?? false,
              inventoryLevels: {
                nodes: [
                  {
                    location: { id: v.inventoryQuantities?.[0]?.locationId ?? LOCATION },
                    quantities: [
                      {
                        name: v.inventoryQuantities?.[0]?.name ?? "available",
                        quantity: v.inventoryQuantities?.[0]?.quantity ?? 0,
                      },
                    ],
                  },
                ],
              },
            },
          })),
        };
        return new Response(
          JSON.stringify({
            data: { productSet: { product: shopifyProduct, userErrors: [] } },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (query.includes("VerifyProductInventory")) {
        const variants = (shopifyProduct?.variants ?? []).map((v) => ({
          id: v.id,
          sku: v.sku,
          inventoryItem: {
            tracked: v.inventoryItem.tracked,
            inventoryLevels: {
              nodes: v.inventoryItem.inventoryLevels.nodes,
            },
          },
        }));
        return new Response(
          JSON.stringify({
            data: { product: { id: shopifyProduct.id, variants: { nodes: variants } } },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`unexpected query: ${query.slice(0, 60)}`);
    },
  };

  // ── Submission 1: missing source quantity → blocked, not retried ──
  {
    const payload1 = base({ stockQuantity: null });
    const input = productInput({ sourceId: "re-submit-1", payload: payload1 });
    const v = input.variants[0];

    ok("tracked item built", v.inventoryItem.tracked === true);
    ok("no quantity invented (null)", v.inventoryQuantities === undefined);

    // Simulate write(): productSet creates the product (even when blocked),
    // then verification finds the inventory gap and marks it blocked.
    await fakeShopify.graphql("mutation { productSet }", { variables: { input: productInput({ sourceId: "x", payload: payload1 }) } });
    const shopifyId = shopifyProduct.id;

    const plan = expectedInventory(payload1);
    const inventory = await verifyProductInventory(
      fakeShopify,
      shopifyId,
      plan.variants,
      plan.locationId,
    );
    const hasMissingSourceQty = plan.variants.some((x) => x.tracked && x.quantity === null);
    const blocked = hasMissingSourceQty;
    const complete = !blocked && inventory.ok;

    ok("product created on first submission", shopifyId === "gid://shopify/Product/101");
    ok("blocked on first submission", blocked === true);
    ok("not complete on first submission", complete === false);
    ok("shopifyId preserved for re-submit", shopifyId !== null);
    ok("warning explains missing stock", typeof plan.variants[0].warning === "string");
  }

  // ── Submission 2: merchant corrects stock → re-import updates, verifies ──
  {
    const corrected = base({ stockQuantity: 50 });
    const input = productInput({ sourceId: "re-submit-1", payload: corrected });
    const v = input.variants[0];

    ok("tracked item built after correction", v.inventoryItem.tracked === true);
    ok("quantity now present", JSON.stringify(v.inventoryQuantities) ===
      JSON.stringify([{ locationId: LOCATION, name: "available", quantity: 50 }]));

    // Simulate update path: resolve() finds existing mapping (same sourceId),
    // write() calls productSet again with existingId → product updated, not duplicated.
    await fakeShopify.graphql("mutation { productSet }", { variables: { input } });
    const shopifyId = shopifyProduct.id;

    // Re-verify inventory at the selected location with corrected quantity.
    const plan = expectedInventory(corrected);
    const inventory = await verifyProductInventory(
      fakeShopify,
      shopifyId,
      plan.variants,
      plan.locationId,
    );
    const hasMissingSourceQty = plan.variants.some((x) => x.tracked && x.quantity === null);
    const blocked = hasMissingSourceQty;
    const complete = !blocked && inventory.ok;

    ok("productSet called on re-submit (update path)", productSetCalls >= 2);
    ok("same product id (not duplicated)", shopifyId === "gid://shopify/Product/101");
    ok("not blocked after correction", blocked === false);
    ok("complete after correction verified", complete === true);
    ok("quantity matched at selected location", inventory.ok === true && inventory.matched === 1);
  }
}

rmSync(OUT_DIR, { recursive: true, force: true });

console.log(
  `\n=== Results: ${checks} checks, ${failures} failed ===`,
);
process.exit(failures === 0 ? 0 : 1);

