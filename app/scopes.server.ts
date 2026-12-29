/**
 * The access scopes this app requests, and the tools to reason about them.
 *
 * WHY THIS FILE EXISTS
 *
 * The scopes used to live in two places at once: the `SCOPES` environment
 * variable (read by `shopify.server.ts` when it builds the OAuth request) and
 * the `[access_scopes]` block in `shopify.app.migration-master-connector.toml`
 * (read by Shopify when the app configuration is deployed). Nothing checked
 * that the two agreed, so they silently drifted: the environment variable kept
 * a read-only list from months earlier while the toml carried the full write
 * set. The OAuth request then asked for the wrong scopes, and a store that
 * authorised the app never held the write permissions the import needs.
 *
 * This file is now the single source of truth. `shopify.server.ts` builds the
 * OAuth request from it, `scripts/verify-scopes.mjs` checks the toml against
 * it, and the connection status endpoint compares a store's granted scopes
 * against it. One list, three consumers, no drift.
 */

/**
 * Every scope the app asks Shopify for.
 *
 * The order mirrors the toml so the two read the same way. Each entry earns
 * its place:
 *
 *   read_products              — product reads and the product catalogue
 *   write_products             — products, variants, AND collections
 *                                (Shopify requires `write_products` for
 *                                `collectionCreate`/`collectionUpdate`, not
 *                                `write_content` — see scripts/verify-scopes.mjs)
 *   read_content               — pages, articles and blogs
 *   write_content              — pages and articles
 *   read_files                 — file and media reads
 *   read_orders                — order reads
 *   write_draft_orders         — `draftOrderCreate` / `draftOrderComplete`
 *   read_customers             — customer reads
 *   write_customers            — `customerCreate`
 *   read_product_reviews       — product reviews
 *   read_discounts             — discount reads
 *   write_discounts            — `discountCodeBasicCreate`
 *   read_locations             — the inventory location picker
 *   read_publications          — finding the online store publication to
 *                                publish products to
 *   write_online_store_navigation — `urlRedirectCreate` / `urlRedirectUpdate`
 *   write_publications          — `publishablePublish` (publishes imported
 *                                products/collections to the online store)
 *
 * Note the scope name is `write_draft_orders`, not `write_draftorders`.
 * Shopify's configuration validation rejects the latter outright:
 *   "scopes: These scopes are invalid - [write_draftorders]"
 */
export const REQUIRED_SCOPES = [
  "read_products",
  "write_products",
  "read_content",
  "write_content",
  "read_files",
  "read_orders",
  "write_draft_orders",
  "read_customers",
  "write_customers",
  "read_product_reviews",
  "read_discounts",
  "write_discounts",
  "read_locations",
  "read_publications",
  "write_online_store_navigation",
  "write_publications",
] as const;

export type RequiredScope = (typeof REQUIRED_SCOPES)[number];

/** The scopes as a comma-separated string, the form Shopify's config uses. */
export const REQUIRED_SCOPES_STRING = REQUIRED_SCOPES.join(",");

/**
 * Which read scopes each write scope already grants.
 *
 * Shopify's rule: "Any scope that writes a resource also grants read access to
 * it." So a store holding `write_content` can read content even though
 * `read_content` is not in its granted scope list — Shopify drops the read
 * handle when the write handle is present, so a naive comparison reports a
 * read scope as missing on a store that can in fact use it.
 *
 * The map is explicit rather than derived, because the relationship is not
 * uniform:
 *
 *   write_draft_orders covers DRAFT orders, which are a different resource
 *   from the orders `read_orders` covers. It grants no read access to real
 *   orders, so it maps to nothing.
 *
 *   write_online_store_navigation covers URL redirects, which have no read
 *   counterpart at all.
 *
 * Every write scope in REQUIRED_SCOPES must have an entry here, even an empty
 * one — `scripts/verify-scopes.mjs` fails if a new write scope is added
 * without saying what it grants.
 */
export const WRITE_SCOPE_READ_ACCESS: Record<string, string[]> = {
  write_products: ["read_products"],
  write_content: ["read_content"],
  write_customers: ["read_customers"],
  write_discounts: ["read_discounts"],
  // Draft orders are not orders: this grants no read access to real orders.
  write_draft_orders: [],
  // URL redirects have no read scope.
  write_online_store_navigation: [],
  // Publications: `write_publications` grants read access to publications,
  // which the app needs to find the online store publication ID.
  write_publications: ["read_publications"],
};

/**
 * The scopes a store holds, as a set.
 *
 * `Session.scope` is the raw comma-separated string Shopify records on the
 * access token. It can be null on a session that predates scope tracking, so
 * an unreadable value is reported as "unknown" rather than as "nothing
 * granted" — the two lead to different messages and only one of them is true.
 */
export function grantedScopes(scope: string | null | undefined): Set<string> {
  return new Set(
    (scope ?? "")
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean),
  );
}

/**
 * Whether a store's grant satisfies a required scope.
 *
 * A required read scope is satisfied by holding that scope OR by holding a
 * write scope that grants read access to the same resource.
 */
function scopeSatisfied(
  required: string,
  held: Set<string>,
): boolean {
  if (held.has(required)) return true;
  for (const [writeScope, readScopes] of Object.entries(
    WRITE_SCOPE_READ_ACCESS,
  )) {
    if (held.has(writeScope) && readScopes.includes(required)) return true;
  }
  return false;
}

/**
 * The required scopes this store has not granted.
 *
 * Returns null when the store's granted scopes are unknown, which is a
 * different state from "missing scopes": an unknown grant must not be
 * reported as a specific list of missing permissions, because that would name
 * permissions the store may well hold.
 */
export function missingScopes(
  scope: string | null | undefined,
): string[] | null {
  if (!scope || !scope.trim()) return null;
  const held = grantedScopes(scope);
  return REQUIRED_SCOPES.filter((required) => !scopeSatisfied(required, held));
}
