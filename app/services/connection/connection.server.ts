import crypto from "node:crypto";
import sql from "../../db/server";
import db from "../../db.server";
import {
  IMPORT_JOB_LOG_LIMIT,
  MAX_IMPORT_JOB_LOG_ROWS,
} from "../import/job-log";

/**
 * Connection services for the two Migration Master flows.
 *
 * ── Outbound flow (existing): "Data Access" ────────────────────────────────
 * The SaaS reads Shopify data (products, pages, blogs, …).
 * State lives in `shopify_connections` (created by the SaaS):
 *   status: 'PENDING' -> 'CONNECTED'
 *
 * ── Reverse flow (new): "WordPress -> Shopify imports" ─────────────────────
 * The SaaS pushes WordPress content into the store via signed requests.
 * State lives in `migration_connections.destination_*` (SaaS-owned, shared DB):
 *   destination_status: 'PENDING' -> 'CONNECTED'
 *   destination_credentials.channelSecret — HMAC secret for signed requests
 *
 * This connector READS both tables; neither is created or altered here.
 */

const UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeShop(shopDomain: string): string {
    return shopDomain
        .replace(/^https?:\/\//, "")
        .replace(/\/$/, "")
        .trim()
        .toLowerCase();
}

/** Generates a cryptographically strong, URL-safe secret (256-bit entropy). */
export function generateChannelSecret(): string {
    return crypto.randomBytes(32).toString("base64url");
}

// ════════════════════════════════════════════════════════════════════════
// Outbound flow — shopify_connections
// ════════════════════════════════════════════════════════════════════════

export type OutboundConnection = {
    id: number;
    connectionId: string;
    shopDomain: string;
    status: string;
};

type OutboundRow = {
    id: number;
    connection_id: string;
    shop_domain: string;
    status: string;
};

/** Latest outbound (data-access) connection record for a shop. */
export async function getOutboundConnectionForShop(
    shopDomain: string,
): Promise<OutboundConnection | null> {
    const rows = await sql`
        SELECT id, connection_id, shop_domain, status
        FROM shopify_connections
        WHERE shop_domain = ${normalizeShop(shopDomain)}
        ORDER BY id DESC
        LIMIT 1
    `;

    const row = rows[0] as OutboundRow | undefined;
    if (!row) return null;

    return {
        id: row.id,
        connectionId: row.connection_id,
        shopDomain: row.shop_domain,
        status: row.status,
    };
}

/** Flips PENDING outbound rows to CONNECTED after OAuth completes. */
export async function markOutboundConnected(
    shopDomain: string,
): Promise<boolean> {
    const result = await sql`
        UPDATE shopify_connections
        SET status = 'CONNECTED',
            installed_at = COALESCE(installed_at, NOW()),
            updated_at = NOW()
        WHERE shop_domain = ${normalizeShop(shopDomain)}
          AND status = 'PENDING'
        RETURNING id
    `;

    return result.length > 0;
}

/** Validates an outbound connect URL against a PENDING row. */
export async function validateOutboundConnect(
    shopDomain: string,
    connectionId: string,
): Promise<boolean> {
    const rows = await sql`
        SELECT id
        FROM shopify_connections
        WHERE shop_domain = ${normalizeShop(shopDomain)}
          AND connection_id = ${connectionId}
          AND status = 'PENDING'
        LIMIT 1
    `;

    return rows.length > 0;
}

// ════════════════════════════════════════════════════════════════════════
// Reverse flow — migration_connections
// ════════════════════════════════════════════════════════════════════════

export type ChannelCredential = {
    connectionId: string;
    shopDomain: string;
    destinationStatus: string;
    /** Null until the SaaS writes destination_credentials.channelSecret. */
    secret: string | null;
};

type MigrationConnectionRow = {
    id: string;
    destination_address: string;
    destination_status: string;
    destination_credentials: Record<string, unknown> | null;
};

function mapRow(row: MigrationConnectionRow): ChannelCredential {
    const creds = row.destination_credentials ?? {};
    const secret =
        typeof creds.channelSecret === "string" ? creds.channelSecret : null;

    return {
        connectionId: row.id,
        shopDomain: row.destination_address,
        destinationStatus: row.destination_status,
        secret,
    };
}

/**
 * Looks up the reverse-channel credential by migration connection id.
 * Used by the future HMAC middleware to verify signed SaaS requests.
 */
export async function getCredentialByConnectionId(
    connectionId: string,
): Promise<ChannelCredential | null> {
    if (!UUID_RE.test(connectionId)) return null;

    const rows = await sql`
        SELECT id, destination_address, destination_status,
               destination_credentials
        FROM migration_connections
        WHERE id = ${connectionId}::uuid
          AND destination_platform = 'Shopify'
        LIMIT 1
    `;

    const row = rows[0] as MigrationConnectionRow | undefined;
    if (!row) return null;

    return mapRow(row);
}

/** Latest Shopify-destination project for a shop (reverse channel status). */
export async function getReverseChannelForShop(
    shopDomain: string,
): Promise<ChannelCredential | null> {
    const rows = await sql`
        SELECT id, destination_address, destination_status,
               destination_credentials
        FROM migration_connections
        WHERE LOWER(destination_address) = ${normalizeShop(shopDomain)}
          AND destination_platform = 'Shopify'
        ORDER BY created_at DESC
        LIMIT 1
    `;

    const row = rows[0] as MigrationConnectionRow | undefined;
    if (!row) return null;

    return mapRow(row);
}

/**
 * Flips a specific PENDING Shopify-destination project to CONNECTED.
 *
 * Called ONLY when the merchant arrived via /auth/start for this exact
 * connection id (intent carried through OAuth in a short-lived cookie) AND
 * the SaaS has already written destination_credentials.channelSecret. A
 * project without a secret is not activatable — flipping it would report an
 * active channel that cannot authenticate imports.
 */
export async function markReverseConnected(
    connectionId: string,
): Promise<boolean> {
    if (!UUID_RE.test(connectionId)) return false;

    const result = await sql`
        UPDATE migration_connections
        SET destination_status = 'CONNECTED',
            updated_at = NOW()
        WHERE id = ${connectionId}::uuid
          AND destination_platform = 'Shopify'
          AND destination_status = 'PENDING'
          AND destination_credentials->>'channelSecret' IS NOT NULL
        RETURNING id
    `;

    return result.length > 0;
}

/**
 * In-app activation fallback for the reverse flow.
 *
 * WHY: the PENDING→CONNECTED flip normally happens when /app loads with the
 * mm_connect intent cookie. Browsers with strict third-party-cookie rules
 * (e.g. Safari ITP) can drop that SameSite=None cookie during the OAuth
 * redirect chain, leaving the project stuck in PENDING even though the
 * merchant completed the install.
 *
 * Clicking "Activate import channel" INSIDE the authenticated embedded admin
 * IS an explicit merchant consent — a stronger intent signal than a cookie.
 * Safety: only fires when EXACTLY ONE PENDING Shopify-destination project
 * exists for this shop, so an ambiguous multi-project state can never be
 * resolved implicitly; those still require per-project connects from the
 * dashboard.
 */
export async function activateReverseChannelForShop(
    shopDomain: string,
): Promise<boolean> {
    const result = await sql`
        UPDATE migration_connections
        SET destination_status = 'CONNECTED',
            updated_at = NOW()
        WHERE destination_platform = 'Shopify'
          AND destination_status = 'PENDING'
          AND destination_credentials->>'channelSecret' IS NOT NULL
          AND LOWER(destination_address) = ${normalizeShop(shopDomain)}
        RETURNING id
    `;

    // Exactly-one rule: ambiguous states stay untouched.
    return result.length === 1;
}


/**
 * Regenerates the channel secret for a reverse-flow connection.
 *
 * Returns the new secret exactly once — the caller (embedded app UI) must
 * display it to the merchant immediately and never persist it in browser
 * state. If the connection doesn't exist or isn't a Shopify destination,
 * returns null.
 */
export async function regenerateChannelSecret(
  connectionId: string,
): Promise<string | null> {
  if (!UUID_RE.test(connectionId)) return null;

  const newSecret = generateChannelSecret();
  const result = await sql`
    UPDATE migration_connections
    SET destination_credentials = jsonb_set(
      COALESCE(destination_credentials, '{}'::jsonb),
      '{channelSecret}',
      to_jsonb(${newSecret})
    )
    WHERE id = ${connectionId}::uuid
      AND destination_platform = 'Shopify'
    RETURNING id
  `;

  return result.length > 0 ? newSecret : null;
}

/**
 * Fetch import jobs for a connection, newest first, with their items.
 * Used by the Jobs dashboard in the embedded app UI.
 */
export type ImportJobSummary = {
  id: string;
  resource: string;
  status: string;
  totalItems: number;
  processed: number;
  succeeded: number;
  failed: number;
  skipped: number;
  updated: number;
  verifying: number;
  error: string | null;
  createdAt: Date;
  items: Array<{
    externalId: string;
    status: string;
    stage: string | null;
    error: string | null;
    shopifyId: string | null;
  }>;
};

export async function getImportJobsForConnection(
  connectionId: string,
  options: { limit?: number } = {},
): Promise<ImportJobSummary[]> {
  if (!UUID_RE.test(connectionId)) return [];

  // The embedded log shows the most recent runs only. The limit is clamped so
  // a caller cannot turn the log into an unbounded query.
  const limit = Math.min(
    Math.max(Math.trunc(options.limit ?? IMPORT_JOB_LOG_LIMIT), 1),
    MAX_IMPORT_JOB_LOG_ROWS,
  );

  const jobs = await db.importJob.findMany({
    where: { connectionId },
    include: { items: { orderBy: { createdAt: "asc" } } },
    orderBy: { createdAt: "desc" },
    take: limit,
  });

  return jobs.map((job) => {
    const count = (status: string) =>
      job.items.filter((item) => item.status === status).length;
    const succeeded = count("SUCCEEDED");
    const updated = count("UPDATED");
    const failed = count("FAILED");
    const skipped = count("SKIPPED");
    const verifying = count("VERIFYING");

    return {
      id: job.id,
      resource: job.resource,
      status: job.status,
      totalItems: job.totalItems,
      processed: succeeded + updated + failed + skipped,
      succeeded,
      updated,
      failed,
      skipped,
      verifying,
      error: job.error,
      createdAt: job.createdAt,
      items: job.items.map((item) => ({
        externalId: item.externalId,
        status: item.status,
        stage: item.stage,
        error: item.error,
        shopifyId: item.shopifyId,
      })),
    };
  });
}

/**
 * Returns the channel secret for a connection, if one exists.
 *
 * Intended for one-time reveal in the embedded UI only — never include this
 * in loader data sent to the browser by default.
 */
export async function getChannelSecret(
  connectionId: string,
): Promise<string | null> {
  const credential = await getCredentialByConnectionId(connectionId);
  return credential?.secret ?? null;
}
export async function validateReverseConnect(
    shopDomain: string,
    connectionId: string,
    options: { allowConnected?: boolean } = {},
): Promise<boolean> {
    if (!UUID_RE.test(connectionId)) return false;

    // A store that is already CONNECTED may still re-authorise, because adding
    // a scope invalidates the grant Shopify issued earlier. The merchant has
    // to be able to approve the new scope somehow, and the OAuth round trip
    // is the only way that happens.
    //
    // Re-authorising must NOT change the channel's state: the project stays
    // CONNECTED, and only the Shopify session picks up the wider scope set.
    // `markReverseConnected` still only flips PENDING rows, so an already
    // connected project is left alone.
    const rows = options.allowConnected
        ? await sql`
            SELECT id
            FROM migration_connections
            WHERE id = ${connectionId}::uuid
              AND LOWER(destination_address) = ${normalizeShop(shopDomain)}
              AND destination_platform = 'Shopify'
              AND destination_status IN ('PENDING', 'CONNECTED')
            LIMIT 1
        `
        : await sql`
            SELECT id
            FROM migration_connections
            WHERE id = ${connectionId}::uuid
              AND LOWER(destination_address) = ${normalizeShop(shopDomain)}
              AND destination_platform = 'Shopify'
              AND destination_status = 'PENDING'
            LIMIT 1
        `;

    return rows.length > 0;
}

/**
 * Whether a project is already connected, i.e. whether its store would need
 * to re-authorise rather than connect for the first time.
 */
export async function isReverseConnected(
    shopDomain: string,
    connectionId: string,
): Promise<boolean> {
    if (!UUID_RE.test(connectionId)) return false;

    const rows = await sql`
        SELECT id
        FROM migration_connections
        WHERE id = ${connectionId}::uuid
          AND LOWER(destination_address) = ${normalizeShop(shopDomain)}
          AND destination_platform = 'Shopify'
          AND destination_status = 'CONNECTED'
        LIMIT 1
    `;

    return rows.length > 0;
}