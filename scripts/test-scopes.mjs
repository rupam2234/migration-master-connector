// Behavioural checks for the access-scope reasoning.
//
// The question this file answers is the one that is easy to get wrong: given
// the scopes a store has actually granted, which of the scopes the app needs
// are genuinely missing? Getting it wrong in one direction nags a merchant to
// re-authorise for permissions they already hold; getting it wrong in the
// other lets an import fail part way through with "Not authorized" and no
// explanation on the dashboard.
//
// The subtlety is Shopify's rule that "any scope that writes a resource also
// grants read access to it". Shopify drops the read handle from the granted
// list when the write handle is present, so a store holding `write_products`
// legitimately has no `read_products` in its scope string — and yet it can
// read products. A naive comparison reports that read scope as missing.
//
// The module under test is app/scopes.server.ts, bundled from source, so the
// test runs the code the connector actually runs. The script helper
// (scope-source.mjs) is checked against it too, because the probe and the
// dashboard have to agree.
//
// Run with:  node scripts/test-scopes.mjs
import { build } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  missingScopes as scriptMissingScopes,
  readCodeScopes,
  readTomlScopes,
  readWriteScopeReadAccess,
} from "./scope-source.mjs";

const OUT_DIR = mkdtempSync(join(tmpdir(), "mm-scopes-"));
const ENTRY = new URL("../app/scopes.server.ts", import.meta.url).pathname.replace(
  /^\/([A-Za-z]:)/,
  "$1",
);

const outfile = join(OUT_DIR, "scopes-server.mjs");
await build({
  entryPoints: [ENTRY],
  outfile,
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node20",
  logLevel: "error",
});

const { missingScopes, grantedScopes, REQUIRED_SCOPES } = await import(
  pathToFileURL(outfile).href
);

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

const same = (a, b) =>
  Array.isArray(a) &&
  Array.isArray(b) &&
  a.length === b.length &&
  a.every((entry, index) => entry === b[index]);

/**
 * Compares two "missing scopes" answers.
 *
 * `null` means the granted scopes are unknown, which is a different answer
 * from an empty list (nothing missing) and from a list (these are missing).
 * All three have to compare equal to themselves.
 */
const sameMissing = (a, b) =>
  a === null || b === null ? a === b : same(a, b);

const allRequired = [...REQUIRED_SCOPES];

// --- The unknown case -------------------------------------------------------
//
// A session with no recorded scope is not a session with no scopes. It is a
// session whose scopes we cannot read, and reporting a specific list of
// missing permissions for it would name permissions the store may well hold.
ok(
  "an empty scope string reports unknown, not a list of missing scopes",
  missingScopes("") === null && missingScopes(null) === null,
);
ok(
  "a whitespace-only scope string reports unknown",
  missingScopes("   ") === null,
);
ok(
  "an undefined scope string reports unknown",
  missingScopes(undefined) === null,
);

// --- The write-implies-read case --------------------------------------------
//
// This is the case that produced a false alarm: a store holding
// `write_content` but not `read_content` was reported as missing
// `read_content`, which sent it to the dashboard to re-authorise for a
// permission it already had.
const writeOnly = missingScopes(
  "write_products,write_content,write_customers,write_discounts",
);
ok(
  "a write scope covers the read scope of the same resource",
  writeOnly !== null &&
    !writeOnly.includes("read_products") &&
    !writeOnly.includes("read_content") &&
    !writeOnly.includes("read_customers") &&
    !writeOnly.includes("read_discounts"),
  writeOnly ? `reported: ${writeOnly.join(", ")}` : "",
);
ok(
  "a write scope does not cover an unrelated read scope",
  writeOnly !== null && writeOnly.includes("read_orders"),
  writeOnly ? `reported: ${writeOnly.join(", ")}` : "",
);
ok(
  "a write scope does not cover a resource with no write counterpart",
  writeOnly !== null &&
    writeOnly.includes("read_locations") &&
    writeOnly.includes("read_files") &&
    writeOnly.includes("read_product_reviews"),
  writeOnly ? `reported: ${writeOnly.join(", ")}` : "",
);

// --- The exceptions ---------------------------------------------------------
//
// Draft orders are not orders. `write_draft_orders` lets an app create and
// complete a draft order, but it grants no access to the store's real orders,
// so it must not stand in for `read_orders`.
ok(
  "write_draft_orders does not stand in for read_orders",
  (() => {
    const missing = missingScopes("write_draft_orders");
    return missing !== null && missing.includes("read_orders");
  })(),
);
ok(
  "write_online_store_navigation has no read counterpart to cover",
  (() => {
    const missing = missingScopes("write_online_store_navigation");
    return (
      missing !== null &&
      !missing.includes("write_online_store_navigation") &&
      missing.includes("read_locations")
    );
  })(),
);

// --- The complete and the empty cases ---------------------------------------
ok(
  "a store holding every required scope has nothing missing",
  same(missingScopes(allRequired.join(",")), []),
);
ok(
  "a store holding one unrelated scope is missing every required scope",
  same(missingScopes("read_themes"), allRequired),
);

// --- grantedScopes ----------------------------------------------------------
const held = grantedScopes(" read_products, write_content ,, ");
ok(
  "grantedScopes trims, drops blanks and de-duplicates",
  held.size === 2 && held.has("read_products") && held.has("write_content"),
);
ok(
  "grantedScopes of an unknown scope is empty, not a guess",
  grantedScopes(null).size === 0 && grantedScopes("").size === 0,
);

// --- The two implementations must agree -------------------------------------
//
// The dashboard asks the connector (TypeScript) and the probe asks the script
// helper (JavaScript). If they disagree, the merchant sees one answer in the
// dashboard and a different one in the probe.
const probeCases = [
  "",
  "read_files",
  "write_products",
  "write_content,write_customers,write_discounts,write_draft_orders,write_online_store_navigation",
  "read_products,read_content,read_files,read_orders,write_draft_orders,read_customers,read_product_reviews,read_discounts,read_locations,write_online_store_navigation",
  allRequired.join(","),
];
ok(
  "the script helper and the app module agree on every case",
  probeCases.every(
    (scope) =>
      sameMissing(scriptMissingScopes(scope, allRequired), missingScopes(scope)),
  ),
);

// --- The lists themselves ----------------------------------------------------
const codeScopes = readCodeScopes();
const tomlScopes = readTomlScopes();
ok(
  "the code and the toml list the same scopes",
  same([...codeScopes].sort(), [...tomlScopes].sort()),
);
ok(
  "the code list has no duplicates",
  new Set(codeScopes).size === codeScopes.length,
);

// Every write scope must say what read access it grants, so that adding a
// scope cannot silently change what "missing" means.
const implications = readWriteScopeReadAccess();
const writeScopes = codeScopes.filter((scope) => scope.startsWith("write_"));
ok(
  "every write scope declares the read access it grants",
  writeScopes.every((scope) => implications.has(scope)),
  writeScopes.filter((scope) => !implications.has(scope)).join(", "),
);
ok(
  "no implication names a scope the app does not request",
  [...implications.values()]
    .flat()
    .every((readScope) => codeScopes.includes(readScope)),
);

rmSync(OUT_DIR, { recursive: true, force: true });

if (failures > 0) {
  console.error(`\n${failures} of ${checks} scope checks failed.`);
  process.exit(1);
}
console.log(`\nAll ${checks} scope checks passed.`);

