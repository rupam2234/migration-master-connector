/**
 * Runtime schema management for connector-managed tables.
 *
 * The reverse-sync channel reads credentials directly from the SaaS-owned
 * `migration_connections` table (shared Neon database), so this connector
 * currently creates NO additional tables. Kept as the extension point for
 * future connector-side tables (e.g. import jobs, resource mappings).
 *
 * Prisma-managed tables (the `shopify.Session` model) are migrated via
 * `prisma migrate deploy`; `shopify_connections` and other SaaS tables are
 * owned by the Migration Master SaaS.
 */

let ensured: Promise<void> | null = null;

async function runMigrations(): Promise<void> {
    // No connector-managed DDL at this time.
}

export default function ensureSchema(): Promise<void> {
    if (!ensured) {
        ensured = runMigrations();
    }
    return ensured;
}