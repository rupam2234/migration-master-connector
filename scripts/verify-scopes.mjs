// Checks that the OAuth scope request and the app configuration agree.
//
// WHY
//
// The scopes were once declared twice — in `app/scopes.server.ts` (via the
// `SCOPES` env var) and in the toml's `[access_scopes]` block — and nothing
// compared them. They drifted: the env var kept a read-only list from months
// earlier, so Shopify was asked for four read scopes while the toml listed the
// full write set. A store that authorised the app then held no write scopes
// at all, and the import pipeline failed with "Not authorized" for reasons
// nothing on the dashboard could explain.
//
// Now `REQUIRED_SCOPES` in app/scopes.server.ts is the source of truth and
// this script fails the build if the toml stops matching it.
//
//   node scripts/verify-scopes.mjs
import {
  readCodeScopes,
  readTomlScopes,
  readWriteScopeReadAccess,
} from "./scope-source.mjs";

const codeScopes = readCodeScopes();
const tomlScopes = readTomlScopes();

const codeSet = new Set(codeScopes);
const tomlSet = new Set(tomlScopes);

const missingFromToml = codeScopes.filter((scope) => !tomlSet.has(scope));
const missingFromCode = tomlScopes.filter((scope) => !codeSet.has(scope));

// Duplicates are reported separately: a duplicated scope is valid to Shopify
// but is a sign the list was edited by hand in two places.
const duplicateToml = tomlScopes.filter(
  (scope, index) => tomlScopes.indexOf(scope) !== index,
);

// Shopify grants read access alongside write access to the same resource, so a
// store holding `write_products` satisfies a `read_products` requirement. The
// mapping lives in app/scopes.server.ts and is checked here for two reasons:
// a write scope with no entry cannot be reasoned about when reporting missing
// scopes, and an entry naming a scope the app does not require is dead weight
// that hides a real drift.
const implications = readWriteScopeReadAccess();
const writeScopes = codeScopes.filter((scope) => scope.startsWith("write_"));
const writeScopesWithoutEntry = writeScopes.filter(
  (scope) => !implications.has(scope),
);
const implicationsForUnusedScopes = [...implications.entries()]
  .filter(([writeScope]) => !writeScopes.includes(writeScope))
  .map(([writeScope]) => writeScope);
const implicationsForUnrequestedReads = [...implications.entries()]
  .flatMap(([writeScope, readScopes]) =>
    readScopes
      .filter((readScope) => !codeSet.has(readScope))
      .map((readScope) => `${writeScope} -> ${readScope}`),
  );

let failed = false;

if (missingFromToml.length > 0) {
  console.error(
    `  FAIL  the toml is missing scopes the app requests: ${missingFromToml.join(", ")}`,
  );
  failed = true;
}
if (missingFromCode.length > 0) {
  console.error(
    `  FAIL  the toml declares scopes the app does not request: ${missingFromCode.join(", ")}`,
  );
  failed = true;
}
if (duplicateToml.length > 0) {
  console.error(
    `  FAIL  the toml lists a scope more than once: ${[...new Set(duplicateToml)].join(", ")}`,
  );
  failed = true;
}
if (writeScopesWithoutEntry.length > 0) {
  console.error(
    `  FAIL  these write scopes have no entry in WRITE_SCOPE_READ_ACCESS: ${writeScopesWithoutEntry.join(", ")}. ` +
      "Add one so the dashboard can tell whether a store's read access is already covered by a write scope.",
  );
  failed = true;
}
if (implicationsForUnusedScopes.length > 0) {
  console.error(
    `  FAIL  WRITE_SCOPE_READ_ACCESS names scopes the app does not request: ${implicationsForUnusedScopes.join(", ")}`,
  );
  failed = true;
}
if (implicationsForUnrequestedReads.length > 0) {
  console.error(
    `  FAIL  WRITE_SCOPE_READ_ACCESS grants read access to scopes the app does not request: ${implicationsForUnrequestedReads.join(", ")}`,
  );
  failed = true;
}

if (failed) {
  console.error(
    "\nThe OAuth request and the app configuration disagree. Shopify grants " +
      "what the app asks for, so a mismatch means merchants can never hold " +
      "the scopes the import pipeline needs.",
  );
  process.exit(1);
}

console.log(`  ok    ${codeScopes.length} scopes match the app configuration`);
console.log(`        ${codeScopes.join(", ")}`);
