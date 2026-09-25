-- Connector-owned import job state. The source/destination connection tables
-- remain owned by the Migration Master SaaS.
CREATE TABLE IF NOT EXISTS "shopify"."ImportJob" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "connectionId" UUID NOT NULL,
    "shop" TEXT NOT NULL,
    "resource" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'QUEUED',
    "cursor" INTEGER NOT NULL DEFAULT 0,
    "totalItems" INTEGER NOT NULL DEFAULT 0,
    "processed" INTEGER NOT NULL DEFAULT 0,
    "succeeded" INTEGER NOT NULL DEFAULT 0,
    "failed" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ImportJob_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "ImportJob_connectionId_createdAt_idx" ON "shopify"."ImportJob" ("connectionId", "createdAt");
CREATE INDEX IF NOT EXISTS "ImportJob_shop_status_idx" ON "shopify"."ImportJob" ("shop", "status");

CREATE TABLE IF NOT EXISTS "shopify"."ImportItem" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "jobId" UUID NOT NULL,
    "externalId" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "shopifyId" TEXT,
    "error" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ImportItem_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ImportItem_jobId_externalId_key" UNIQUE ("jobId", "externalId"),
    CONSTRAINT "ImportItem_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "shopify"."ImportJob" ("id") ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS "ImportItem_jobId_status_idx" ON "shopify"."ImportItem" ("jobId", "status");

CREATE TABLE IF NOT EXISTS "shopify"."ResourceMapping" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "connectionId" UUID NOT NULL,
    "resourceType" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "shopifyId" TEXT NOT NULL,
    "checksum" TEXT,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ResourceMapping_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ResourceMapping_connectionId_resourceType_externalId_key" UNIQUE ("connectionId", "resourceType", "externalId")
);
CREATE INDEX IF NOT EXISTS "ResourceMapping_connectionId_resourceType_idx" ON "shopify"."ResourceMapping" ("connectionId", "resourceType");
