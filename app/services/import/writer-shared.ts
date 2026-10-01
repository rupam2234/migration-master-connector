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

export function checksum(value: Record<string, unknown>): string {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export type { AdminClient, ImportItemRow, ChannelCredential };
