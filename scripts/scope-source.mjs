// Reads the scope list from the app's source of truth.
//
// The scopes live in `app/scopes.server.ts` because that module is what the
// running app uses to build the OAuth request. The scripts that check them
// cannot import a TypeScript module, so they parse the file instead.
//
// This helper is shared by `verify-scopes.mjs` (which compares the code
// against the app configuration) and `probe-scopes.mjs` (which reports what
// each connected store has actually granted), so both read the same list and
// neither can drift from the app.
import { readFileSync } from "node:fs";

const SCOPES_SOURCE = new URL("../app/scopes.server.ts", import.meta.url);
const TOML = new URL(
  "../shopify.app.migration-master-connector.toml",
  import.meta.url,
);

/**
 * The scopes the app code asks for.
 *
 * The source is parsed rather than imported because it is a TypeScript module
 * and these scripts run on plain Node. The list is a flat array of quoted
 * strings, so the extraction stays simple on purpose: a change to its shape
 * should fail loudly rather than be silently mis-parsed.
 */
export function readCodeScopes() {
  const source = readFileSync(SCOPES_SOURCE, "utf8");
  const block = source.match(
    /export const REQUIRED_SCOPES\s*=\s*\[([\s\S]*?)\]\s*as const;/,
  );
  if (!block) {
    throw new Error(
      "Could not find REQUIRED_SCOPES in app/scopes.server.ts. " +
        "This helper expects `export const REQUIRED_SCOPES = [...] as const;`.",
    );
  }
  const scopes = [...block[1].matchAll(/["']([^"']+)["']/g)].map(
    (match) => match[1],
  );
  if (scopes.length === 0) {
    throw new Error("REQUIRED_SCOPES parsed as an empty list.");
  }
  return scopes;
}

/** The scopes the app configuration declares. */
export function readTomlScopes() {
  const source = readFileSync(TOML, "utf8");
  const match = source.match(/^\s*scopes\s*=\s*"([^"]*)"/m);
  if (!match) {
    throw new Error(
      'Could not find a `scopes = "..."` line in the app configuration toml.',
    );
  }
  return match[1]
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/**
 * Which read scopes each write scope already grants.
 *
 * Shopify's rule: "Any scope that writes a resource also grants read access to
 * it." A store holding `write_content` can read content even though
 * `read_content` is not in its granted scope list — Shopify drops the read
 * handle when the write handle is present, so a naive comparison reports a
 * read scope as missing on a store that can in fact use it.
 *
 * The map is parsed from the same source as the required list, so the two
 * cannot drift apart.
 */
export function readWriteScopeReadAccess() {
  const source = readFileSync(SCOPES_SOURCE, "utf8");
  const block = source.match(
    /export const WRITE_SCOPE_READ_ACCESS[^=]*=\s*\{([\s\S]*?)\n\};/,
  );
  if (!block) {
    throw new Error(
      "Could not find WRITE_SCOPE_READ_ACCESS in app/scopes.server.ts.",
    );
  }
  const map = new Map();
  // Each entry looks like `write_products: ["read_products"],`.
  for (const entry of block[1].matchAll(
    /(write_[a-z_]+)\s*:\s*\[([^\]]*)\]/g,
  )) {
    const readScopes = [...entry[2].matchAll(/["']([^"']+)["']/g)].map(
      (match) => match[1],
    );
    map.set(entry[1], readScopes);
  }
  if (map.size === 0) {
    throw new Error("WRITE_SCOPE_READ_ACCESS parsed as an empty map.");
  }
  return map;
}

/**
 * The required scopes a store has not granted.
 *
 * Returns null when the store's granted scopes are unknown, which is a
 * different state from "missing scopes": an unknown grant must not be
 * reported as a specific list of missing permissions, because that would name
 * permissions the store may well hold.
 */
export function missingScopes(scope, required) {
  if (!scope || !String(scope).trim()) return null;
  const held = new Set(
    String(scope)
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean),
  );
  const implications = readWriteScopeReadAccess();
  const missing = [];
  for (const entry of required) {
    if (held.has(entry)) continue;
    // A write scope grants read access to the same resource, so holding the
    // write scope satisfies the read requirement.
    const covered = [...implications.entries()].some(
      ([writeScope, readScopes]) =>
        held.has(writeScope) && readScopes.includes(entry),
    );
    if (!covered) missing.push(entry);
  }
  return missing;
}
