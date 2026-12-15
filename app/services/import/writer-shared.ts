import crypto from "node:crypto";
import type { ChannelCredential } from "../connection/connection.server";
import type { AdminClient, ImportItemRow } from "./resource-writer";

/**
 * Shared helpers for every resource writer.
 *
 * The products pipeline already contained a retrying GraphQL caller, a
 * user-error flattener and a "does this still exist" check. Each of those is
 * resource-independent, so they live here rather than being re-derived per
 * writer — a writer that forgets to retry or to drop a stale mapping is the kind
 * of bug that only shows up on a merchant's live store.
 */

const GRAPHQL_MAX_ATTEMPTS = 4;
const GRAPHQL_BASE_DELAY_MS = 500;

export function text(value: unknown): string {
  return String(value ?? "").trim();
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Flattens GraphQL `userErrors` into one merchant-readable line. */
export function userErrorMessage(
  errors: Array<{ field?: string[] | null; message?: string }> | null | undefined,
): string {
  return (errors ?? [])
    .map((error) =>
      `${error.field?.length ? `${error.field.join(".")}: ` : ""}${error.message ?? ""}`,
    )
    .filter(Boolean)
    .join("; ");
}

function retryAfterMs(response: Response): number | null {
  const header = response.headers.get("retry-after");
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.min(10_000, seconds * 1000);
  const date = Date.parse(header);
  if (Number.isNaN(date)) return null;
  return Math.min(10_000, Math.max(0, date - Date.now()));
}

function isThrottled(json: {
  errors?: Array<{ message?: string; extensions?: { code?: string } }>;
}): boolean {
  return (json.errors ?? []).some(
    (error) =>
      error.extensions?.code === "THROTTLED" || /throttl/i.test(error.message ?? ""),
  );
}

export type GraphqlResult = {
  response: Response;
  json: Record<string, unknown>;
};

/**
 * Runs a GraphQL document with bounded retries.
 *
 * 429 and 5xx are transient; GraphQL-level throttling arrives as a 200 carrying a
 * THROTTLED error, so the body has to be inspected too. Retrying here is what
 * keeps a cost budget spike from failing an item that would otherwise succeed.
 */
export async function shopifyGraphql(
  admin: AdminClient,
  query: string,
  variables?: Record<string, unknown>,
): Promise<GraphqlResult> {
  let lastError: Error | null = null;
  for (let attempt = 1; attempt <= GRAPHQL_MAX_ATTEMPTS; attempt += 1) {
    try {
      const response = await admin.graphql(query, { variables });
      if (response.status === 429 || response.status >= 500) {
        lastError = new Error(`Shopify responded with ${response.status}`);
        if (attempt === GRAPHQL_MAX_ATTEMPTS) return { response, json: {} };
        await sleep(
          retryAfterMs(response) ?? GRAPHQL_BASE_DELAY_MS * 2 ** (attempt - 1),
        );
        continue;
      }
      const json = (await response.json()) as Record<string, unknown>;
      if (attempt < GRAPHQL_MAX_ATTEMPTS && isThrottled(json)) {
        await sleep(GRAPHQL_BASE_DELAY_MS * 2 ** (attempt - 1));
        continue;
      }
      return { response, json };
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      if (attempt === GRAPHQL_MAX_ATTEMPTS) throw lastError;
      await sleep(GRAPHQL_BASE_DELAY_MS * 2 ** (attempt - 1));
    }
  }
  throw lastError ?? new Error("Shopify request failed");
}

/**
 * Looks a node up by id and reports whether it still exists.
 *
 * A stored mapping only proves we imported something once. The merchant may have
 * deleted it since, and treating a dangling mapping as "already imported" would
 * silently skip an item forever.
 */
export async function nodeExists(
  admin: AdminClient,
  id: string,
): Promise<boolean> {
  const { json } = await shopifyGraphql(
    admin,
    `#graphql
      query NodeExists($id: ID!) {
        node(id: $id) { id }
      }`,
    { id },
  );
  const body = json as {
    data?: { node?: { id: string } | null };
    errors?: Array<{ message?: string }>;
  };
  if (body.errors?.length)
    throw new Error(
      body.errors[0]?.message ?? "Unable to verify the existing Shopify object",
    );
  return Boolean(body.data?.node?.id);
}

/** Slug a writer can match on, since Shopify has no id we control beforehand. */
export function handleOf(payload: Record<string, unknown>): string {
  return text(payload.handle);
}

/**
 * URL redirects, so a link that used to point at the old site still lands on the
 * migrated page.
 *
 * The decision to redirect belongs to the SaaS: it owns the merchant's "create
 * redirects" setting and authorises one per item by putting the old path in the
 * payload. The connector only executes it, because only the connector knows the
 * handle Shopify actually gave the new page — a handle can be taken and changed
 * on the way in, so the one the SaaS sent is not necessarily the one that exists.
 *
 * The target is a store-relative path ("/pages/about"). Shopify accepts one and
 * it keeps working if the store's domain changes later.
 */
const URL_REDIRECT_BY_PATH = `#graphql
  query WriterUrlRedirect($query: String!) {
    urlRedirects(first: 1, query: $query, sortKey: PATH) {
      nodes { id path target }
    }
  }`;

const URL_REDIRECT_CREATE = `#graphql
  mutation WriterUrlRedirectCreate($urlRedirect: UrlRedirectInput!) {
    urlRedirectCreate(urlRedirect: $urlRedirect) {
      urlRedirect { id path target }
      userErrors { field message }
    }
  }`;

const URL_REDIRECT_UPDATE = `#graphql
  mutation WriterUrlRedirectUpdate($id: ID!, $urlRedirect: UrlRedirectInput!) {
    urlRedirectUpdate(id: $id, urlRedirect: $urlRedirect) {
      urlRedirect { id path target }
      userErrors { field message }
    }
  }`;

type RedirectPayload = {
  userErrors?: Array<{ field?: string[] | null; message: string }> | null;
};

export type RedirectOutcome = { ok: true } | { ok: false; error: string };

/** The old path a writer should redirect from, if the SaaS authorised one. */
export function redirectSourcePath(payload: Record<string, unknown>): string {
  const directive = payload.redirect;
  if (!directive || typeof directive !== "object") return "";
  const from = text((directive as Record<string, unknown>).from);
  if (!from) return "";
  const path = from.startsWith("/") ? from : `/${from}`;
  const trimmed = path.replace(/\/+$/, "");
  // The site root cannot be redirected; Shopify rejects it.
  return trimmed === "" ? "" : trimmed;
}

/**
 * Creates the redirect, or repoints the one that already occupies the path.
 *
 * A second import of the same item must not fail: the path is registered by then,
 * so the existing redirect is updated rather than duplicated. Shopify allows one
 * redirect per path, which is why the lookup comes first.
 */
export async function createRedirect(
  admin: AdminClient,
  input: { from: string; target: string },
): Promise<RedirectOutcome> {
  const path = input.from.replace(/\/+$/, "");
  const target = input.target.trim();
  if (!path || path === "") {
    return { ok: false, error: "The old URL has no path to redirect from" };
  }
  if (!target.startsWith("/")) {
    return { ok: false, error: "The redirect target must be a path on the store" };
  }

  const outcome = await upsertRedirect(admin, path, target);
  if (outcome.ok) return outcome;

  // A path can be taken between the lookup and the create — or the lookup can
  // miss it — so a conflict is resolved by pointing the existing redirect at the
  // new target rather than reported as a failure.
  if (/taken|already exist/i.test(outcome.error)) {
    const existing = await findRedirect(admin, path);
    if (existing) {
      return existing.target === target
        ? { ok: true }
        : updateRedirect(admin, existing.id, path, target);
    }
  }
  return outcome;
}

async function upsertRedirect(
  admin: AdminClient,
  path: string,
  target: string,
): Promise<RedirectOutcome> {
  const existing = await findRedirect(admin, path);
  if (existing) {
    return existing.target === target
      ? { ok: true }
      : updateRedirect(admin, existing.id, path, target);
  }

  const { json } = await shopifyGraphql(admin, URL_REDIRECT_CREATE, {
    urlRedirect: { path, target },
  });
  const body = json as {
    data?: { urlRedirectCreate?: RedirectPayload };
    errors?: Array<{ message?: string }>;
  };
  const error = redirectError(body.data?.urlRedirectCreate, body.errors);
  return error ? { ok: false, error } : { ok: true };
}

async function updateRedirect(
  admin: AdminClient,
  id: string,
  path: string,
  target: string,
): Promise<RedirectOutcome> {
  const { json } = await shopifyGraphql(admin, URL_REDIRECT_UPDATE, {
    id,
    urlRedirect: { path, target },
  });
  const body = json as {
    data?: { urlRedirectUpdate?: RedirectPayload };
    errors?: Array<{ message?: string }>;
  };
  const error = redirectError(body.data?.urlRedirectUpdate, body.errors);
  return error ? { ok: false, error } : { ok: true };
}

/** The redirect already registered for a path, if there is one. */
async function findRedirect(
  admin: AdminClient,
  path: string,
): Promise<{ id: string; target: string } | null> {
  const { json } = await shopifyGraphql(admin, URL_REDIRECT_BY_PATH, {
    // The path is quoted because it may contain spaces.
    query: `path:"${path}"`,
  });
  const body = json as {
    data?: {
      urlRedirects?: { nodes?: Array<{ id: string; path?: string; target?: string }> };
    };
    errors?: Array<{ message?: string }>;
  };
  if (body.errors?.length) return null;
  const nodes = body.data?.urlRedirects?.nodes ?? [];
  // The search is fuzzy, so the exact path is preferred over the first hit.
  const match = nodes.find((node) => node.path === path) ?? nodes[0] ?? null;
  return match ? { id: match.id, target: match.target ?? "" } : null;
}

function redirectError(
  payload: RedirectPayload | undefined,
  errors: Array<{ message?: string }> | undefined,
): string | null {
  const message = userErrorMessage(payload?.userErrors);
  if (errors?.length) {
    return message || errors[0]?.message || "Shopify rejected the redirect";
  }
  return message || null;
}

export function checksum(value: Record<string, unknown>): string {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/**
 * The internals the behavioural tests drive.
 *
 * The redirect rules — the path normalisation, the create-or-update choice, the
 * conflict handling — are the kind of logic that compiles perfectly and still
 * does the wrong thing on a merchant's store, so they are tested directly.
 */
export const __testing = {
  createRedirect,
  redirectSourcePath,
};

export type { AdminClient, ImportItemRow, ChannelCredential };
