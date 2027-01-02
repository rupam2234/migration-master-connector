-- Connector import job idempotency.
--
-- Adds nullable idempotencyKey and idempotencyPayloadHash columns to
-- "shopify"."ImportJob", plus a partial unique index scoped to
-- (connectionId, idempotencyKey) where idempotencyKey IS NOT NULL.
--
-- Additive and idempotent — safe to re-run. Existing rows keep NULL values.

ALTER TABLE "shopify"."ImportJob"
    ADD COLUMN IF NOT EXISTS "idempotencyKey" TEXT,
    ADD COLUMN IF NOT EXISTS "idempotencyPayloadHash" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "ImportJob_idempotencyKey_key"
    ON "shopify"."ImportJob" ("connectionId", "idempotencyKey")
    WHERE "idempotencyKey" IS NOT NULL;
