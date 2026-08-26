import crypto from "node:crypto";
import sql from "../../db/server";

/**
 * Reverse-sync channel credentials.
 *
 * IMPORTANT: The Migration Master SaaS and this connector SHARE the same
 * Neon database. The canonical credential lives in
 * `migration_connections.destination_credentials` (JSONB), owned by the SaaS:
 *
 *     { "channelSecret": "mmsh_<256-bit base64url>" }
 *
 * This connector only READS that column (to verify HMAC-signed requests).
 * No shadow table and no secret delivery via URL are needed.
 *
 * The `migration_connections` row is the single source of truth for both
 * platforms of a project:
 *   source_platform='WordPress', destination_platform='Shopify',
 *   destination_address='<shop>.myshopify.com',
 *   destination_status: 'PENDING' -> 'CONNECTED'
 */

const UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Generates a cryptographically strong, URL-safe secret (256-bit entropy). */
export function generateChannelSecret(): string {
    return crypto.randomBytes(32).toString("base64url");
}

export type ChannelCredential = {
    connectionId: string;
    shopDomain: string;
    destinationStatus: string;
    /** Null when the SaaS has not generated/stored the secret yet. */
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
 * Looks up the channel credential by migration connection id.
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

/**
 * Latest Shopify-destination connection for a shop domain.
 * Used by the embedded UI to display channel status.
 */
export async function getCredentialForShop(
    shopDomain: string,
): Promise<ChannelCredential | null> {
    const normalized = shopDomain
        .replace(/^https?:\/\//, "")
        .replace(/\/$/, "")
        .trim()
        .toLowerCase();

    const rows = await sql`
        SELECT id, destination_address, destination_status,
               destination_credentials
        FROM migration_connections
        WHERE LOWER(destination_address) = ${normalized}
          AND destination_platform = 'Shopify'
        ORDER BY created_at DESC
        LIMIT 1
    `;

    const row = rows[0] as MigrationConnectionRow | undefined;
    if (!row) return null;

    return mapRow(row);
}

/**
 * Marks every PENDING Shopify-destination connection for a shop as CONNECTED.
 * Called after the merchant completes OAuth (embedded app load).
 */
export async function markConnectionsConnected(
    shopDomain: string,
): Promise<boolean> {
    const normalized = shopDomain
        .replace(/^https?:\/\//, "")
        .replace(/\/$/, "")
        .trim()
        .toLowerCase();

    const result = await sql`
        UPDATE migration_connections
        SET destination_status = 'CONNECTED',
            updated_at = NOW()
        WHERE LOWER(destination_address) = ${normalized}
          AND destination_platform = 'Shopify'
          AND destination_status = 'PENDING'
        RETURNING id
    `;

    return result.length > 0;
}