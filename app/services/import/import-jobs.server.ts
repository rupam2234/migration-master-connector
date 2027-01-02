import crypto from "node:crypto";
import { unauthenticated } from "../../shopify.server";
import db from "../../db.server";
import { Prisma } from "@prisma/client";
import type { ChannelCredential } from "../connection/connection.server";
import { getResourceWriter } from "./resource-registry";
import type { ImportWriteContext } from "./resource-writer";

type ShopifyMediaClient = {
  graphql: (query: string, options?: { variables?: Record<string, unknown> }) => Promise<Response>;
};

function checksum(value: Record<string, unknown>): string {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/**
 * Custom error for idempotency key conflicts (HTTP 409).
 * Thrown when the same idempotency key is reused with a different payload.
 */
export class IdempotencyConflictError extends Error {
  statusCode = 409;
  constructor(message: string) {
    super(message);
    this.name = "IdempotencyConflictError";
  }
}

/**
 * Canonical serialization for deterministic hashing.
 * Object keys are sorted recursively; array order is preserved.
 * Null, undefined, booleans, numbers, and strings are serialized stably.
 */
export function canonicalValue(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "null";
    return String(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return "[" + value.map(canonicalValue).join(",") + "]";
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    return (
      "{" +
      keys.map((k) => JSON.stringify(k) + ":" + canonicalValue(obj[k])).join(",") +
      "}"
    );
  }
  return String(value);
}

/**
 * Computes a SHA-256 payload hash from the actual received job-creation payload.
 * The connector computes this independently — it never trusts a client-supplied hash.
 * Includes connection ID, shop, resource, external IDs, and complete item payloads.
 */
export function computePayloadHash(input: {
  resource: string;
  connectionId: string;
  shop: string;
  items: Array<{ externalId: string; payload: unknown }>;
}): string {
  const canonical = {
    resource: input.resource,
    connectionId: input.connectionId,
    shop: input.shop,
    items: input.items.map((i) => ({ externalId: i.externalId, payload: i.payload })),
  };
  return crypto.createHash("sha256").update(canonicalValue(canonical)).digest("hex");
}

/**
 * Upserts the external-id → Shopify-id mapping for an item. Called as soon as
 * the Shopify resource exists, and again when the item settles, so a failure in
 * any later stage still leaves a product that the next run can find and repair.
 *
 * `complete` must only be true once the whole write — media included — actually
 * landed. The checksum records exactly what was written, so a later run can tell
 * an unchanged item from a changed one; recording it for a product whose images
 * never attached would claim a completeness that does not exist.
 *
 * The connector never skips an item by itself. Whether an item is written again
 * is the SaaS's call — it owns the retry and idempotency decisions — and the
 * SaaS sends only the items it wants written. What the connector guarantees is
 * that a mapped item is updated rather than duplicated.
 */
async function recordResourceMapping(
  connection: ChannelCredential,
  resource: string,
  externalId: string,
  shopifyId: string,
  payload: Record<string, unknown>,
  complete: boolean,
) {
  // An incomplete write stores no checksum, so the next run reconciles instead
  // of skipping.
  const checksum = complete ? sourceChecksum(payload) : null;
  await db.resourceMapping.upsert({
    where: {
      connectionId_resourceType_externalId: {
        connectionId: connection.connectionId,
        resourceType: resource,
        externalId,
      },
    },
    create: {
      connectionId: connection.connectionId,
      resourceType: resource,
      externalId,
      shopifyId,
      checksum,
    },
    update: { shopifyId, checksum },
  });
}

export async function createImportJob(input: {
  connection: ChannelCredential;
  resource: string;
  idempotencyKey?: string;
  items: Array<{ externalId: string; payload: Record<string, unknown> }>;
}): Promise<{ job: Prisma.ImportJobGetPayload<{ include: { items: true } }>; created: boolean }> {
  const externalIds = input.items.map((item) => item.externalId);
  if (new Set(externalIds).size !== externalIds.length) {
    throw new Error("Duplicate external IDs are not allowed in one import job");
  }

  // Legacy path: no idempotency key — create a new job every time.
  if (!input.idempotencyKey) {
    const job = await db.importJob.create({
      data: {
        connectionId: input.connection.connectionId,
        shop: input.connection.shopDomain,
        resource: input.resource,
        totalItems: input.items.length,
        items: {
          create: input.items.map((item) => ({
            externalId: item.externalId,
            payload: item.payload as Prisma.InputJsonValue,
          })),
        },
      },
      include: { items: { orderBy: { createdAt: "asc" } } },
    });
    return { job, created: true };
  }

  // Validate idempotency key length.
  if (input.idempotencyKey.length > 255) {
    throw new Error("Idempotency key must not exceed 255 characters");
  }

  // Compute canonical payload hash from the ACTUAL received payload.
  const computedHash = computePayloadHash({
    resource: input.resource,
    connectionId: input.connection.connectionId,
    shop: input.connection.shopDomain,
    items: input.items.map((i) => ({ externalId: i.externalId, payload: i.payload })),
  });

  // Atomic: insert job + all items in one database transaction.
  // ON CONFLICT matches the partial unique index on (connectionId, idempotencyKey)
  // WHERE idempotencyKey IS NOT NULL.
  const result = await db.$transaction(async (tx) => {
    const created = await tx.$queryRawUnsafe<{ id: string }[]>(`
      INSERT INTO "shopify"."ImportJob"
        ("connectionId", "shop", "resource", "totalItems", "status",
         "idempotencyKey", "idempotencyPayloadHash", "createdAt", "updatedAt")
      VALUES ($1, $2, $3, $4, 'QUEUED', $5, $6, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      ON CONFLICT ("connectionId", "idempotencyKey") DO NOTHING
      RETURNING "id"
    `,
      input.connection.connectionId,
      input.connection.shopDomain,
      input.resource,
      input.items.length,
      input.idempotencyKey,
      computedHash,
    );

    if (created.length > 0) {
      const jobId = created[0].id;
      // Create all ImportItems in the same transaction.
      await tx.importItem.createMany({
        data: input.items.map((item) => ({
          jobId,
          externalId: item.externalId,
          payload: item.payload as Prisma.InputJsonValue,
        })),
      });
      return { jobId, created: true };
    }

    return { jobId: null as string | null, created: false };
  });

  if (result.created) {
    if (!result.jobId) throw new Error("Created import job has no ID");
    const job = await db.importJob.findUnique({
      where: { id: result.jobId },
      include: { items: { orderBy: { createdAt: "asc" } } },
    });
    if (!job) throw new Error("Created import job not found");
    return { job, created: true };
  }

  // Conflict: retrieve the existing job and its items.
  const existing = await db.importJob.findFirst({
    where: {
      connectionId: input.connection.connectionId,
      idempotencyKey: input.idempotencyKey,
    },
    include: { items: { orderBy: { createdAt: "asc" } } },
  });

  if (!existing) {
    throw new Error("Idempotency key conflict but no existing job found");
  }

  // Same key + same computed hash → return existing job.
  if (existing.idempotencyPayloadHash === computedHash) {
    return { job: existing, created: false };
  }

  // Same key + different computed hash → HTTP 409.
  throw new IdempotencyConflictError(
    "Idempotency key reused with a different payload",
  );
}

/**
 * Shape the SaaS consumes. Counters are derived from the item rows instead of
 * from a running tally, so a resumed or retried tick can never report progress
 * that disagrees with the items it already settled.
 */
function serializeJob(job: Prisma.ImportJobGetPayload<{ include: { items: true } }>) {
  const count = (status: string) => job.items.filter((item) => item.status === status).length;
  const succeeded = count("SUCCEEDED");
  const updated = count("UPDATED");
  const failed = count("FAILED");
  const skipped = count("SKIPPED");
  // Products written but whose images Shopify is still processing. Surfaced so
  // the UI can say "waiting on Shopify" instead of appearing stalled.
  const verifying = count(STATUS_VERIFYING);
  return {
    id: job.id,
    resource: job.resource,
    status: job.status,
    cursor: job.cursor,
    totalItems: job.totalItems,
    processed: succeeded + updated + failed + skipped,
    succeeded,
    updated,
    failed,
    skipped,
    verifying,
    error: job.error,
    items: job.items.map((item) => ({
      externalId: item.externalId,
      status: item.status,
      stage: item.stage,
      imagesExpected: item.imagesExpected,
      imagesAttached: item.imagesAttached,
      shopifyId: item.shopifyId,
      error: item.error,
      attempts: item.attempts,
    })),
  };
}

async function jobView(jobId: string, connectionId: string) {
  const job = await db.importJob.findFirst({
    where: { id: jobId, connectionId },
    include: { items: { orderBy: { createdAt: "asc" } } },
  });
  return job ? serializeJob(job) : null;
}

export async function getImportJob(jobId: string, connectionId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(jobId)) return null;
  return jobView(jobId, connectionId);
}

type ImportItemRow = { id: string; externalId: string; payload: unknown };

/**
 * Caches the admin client per shop for the life of the warm serverless instance.
 * `unauthenticated.admin()` re-reads the session from the database on every call,
 * and it was being called once per tick — pure overhead on a loop that runs many
 * times for one import.
 */
const adminCache = new Map<string, ReturnType<typeof unauthenticated.admin>>();

async function adminFor(shopDomain: string) {
  const cached = adminCache.get(shopDomain);
  if (cached) return cached;
  const created = unauthenticated.admin(shopDomain);
  adminCache.set(shopDomain, created);
  return created;
}

/**
 * How many products one call may process. The SaaS drives the loop by posting
 * `/imports/:id/start` repeatedly until the job is terminal, so every request
 * stays well inside the serverless function budget instead of running a whole
 * batch inline — which is also what made the status card jump straight to its
 * final result.
 *
 * A tick no longer blocks waiting for Shopify to finish processing images — they
 * are settled on a later tick instead — so a tick is now mostly real network
 * work rather than sleeping, and this can be larger than the 2 it used to be. It
 * is still bounded so a single request cannot approach the function timeout.
 */
const TICK_SIZE = 8;

/**
 * Bump this when the write strategy changes. It is part of every checksum stored
 * on ResourceMapping, so a mapping written by an older pipeline cannot pass as
 * "already imported" for a product that is missing images the new pipeline adds.
 *
 * "p3": images are uploaded by the connector and attached from a staged upload
 * instead of being handed to Shopify as an `originalSource` URL, which is what
 * made galleries come out empty.
 *
 * "p4": a product whose gallery came back empty is no longer recorded as a
 * finished import. It is marked FAILED and its mapping is stored without a
 * checksum, so the next run reconciles the images instead of skipping the
 * product as "already imported and unchanged".
 */
const IMPORT_REVISION = "p4";

function sourceChecksum(payload: Record<string, unknown>): string {
  return checksum({ revision: IMPORT_REVISION, payload });
}

/** Sub-steps of a single product, in the order they happen. */
const STAGE = {
  PRODUCT: "PRODUCT",
  MEDIA: "MEDIA",
  VARIANTS: "VARIANTS",
  COLLECTIONS: "COLLECTIONS",
  DONE: "DONE",
} as const;

/**
 * An item whose product is fully written but whose images Shopify is still
 * processing. It is deliberately not terminal: the next tick re-reads the
 * gallery and settles it, which is what lets the import stop blocking on Shopify's
 * asynchronous image processing.
 */
const STATUS_VERIFYING = "VERIFYING";

/** Records how far the current product has got, for the SaaS status card. */
async function setItemStage(
  itemId: string,
  stage: string,
  images?: { expected: number; attached: number },
) {
  await db.importItem.update({
    where: { id: itemId },
    data: {
      stage,
      ...(images ? { imagesExpected: images.expected, imagesAttached: images.attached } : {}),
    },
  });
}

async function countItems(jobId: string) {
  const grouped = await db.importItem.groupBy({
    by: ["status"],
    where: { jobId },
    _count: { _all: true },
  });
  const count = (status: string) =>
    grouped.find((entry) => entry.status === status)?._count._all ?? 0;
  const succeeded = count("SUCCEEDED");
  const updated = count("UPDATED");
  const failed = count("FAILED");
  const skipped = count("SKIPPED");
  const verifying = count(STATUS_VERIFYING);
  // An item still verifying has not settled yet, so it must not be counted as
  // processed while it is also still outstanding.
  const processed = succeeded + updated + failed + skipped;
  return {
    processed,
    succeeded,
    updated,
    failed,
    skipped,
    verifying,
    // PENDING and VERIFYING both mean the job is not finished.
    remaining: count("PENDING") + verifying,
  };
}

/**
 * Persists aggregate progress after every settled product, so a poll taken while
 * the run is in flight sees real numbers, and so an interrupted run resumes from
 * the item rows instead of from a tally that was only written at the very end.
 *
 * The remaining count comes from the same grouped query that produces the
 * counters, which removes one query per product from the hot path.
 */
async function syncJobCounters(jobId: string) {
  const counted = await countItems(jobId);
  await db.importJob.update({
    where: { id: jobId },
    data: {
      processed: counted.processed,
      succeeded: counted.succeeded,
      updated: counted.updated,
      failed: counted.failed,
      skipped: counted.skipped,
      cursor: counted.processed,
      status:
        counted.remaining > 0
          ? "QUEUED"
          : counted.failed > 0
            ? "PARTIALLY_COMPLETED"
            : "COMPLETED",
    },
  });
}

/**
 * Writes one item using the writer registered for the job's resource.
 *
 * The job's `resource` finally selects a strategy for every resource —
 * products included. Products were the last holdout, ported unchanged behind
 * the ResourceWriter contract in writers/products.ts.
 */
async function importItemWithWriter(
  admin: ShopifyMediaClient,
  item: ImportItemRow,
  resource: string,
  connection: ChannelCredential,
) {
  const writer = getResourceWriter(resource);
  if (!writer) {
    // Should be unreachable: job creation rejects unknown resources. Failing
    // loudly beats silently doing nothing.
    throw new Error(`No import writer is registered for "${resource}"`);
  }

  const payload = item.payload as Record<string, unknown>;
  const context: ImportWriteContext = {
    admin,
    item,
    payload,
    resource,
    connection,
    findMapping: async () => {
      const mapping = await db.resourceMapping.findUnique({
        where: {
          connectionId_resourceType_externalId: {
            connectionId: connection.connectionId,
            resourceType: resource,
            externalId: item.externalId,
          },
        },
      });
      return mapping?.shopifyId ?? null;
    },
    recordMapping: (externalId, shopifyId, complete) =>
      recordResourceMapping(connection, resource, externalId, shopifyId, payload, complete),
    setStage: (stage) => setItemStage(item.id, stage),
    setImages: async (expected, attached) => {
      // Only the counters are recorded; the stage is the pipeline's to choose.
      await db.importItem.update({
        where: { id: item.id },
        data: { imagesExpected: expected, imagesAttached: attached },
      });
    },
  };

  try {
    const resolution = await writer.resolve(context);
    if (resolution.action === "skip") {
      await db.importItem.update({
        where: { id: item.id },
        data: { status: "SKIPPED", attempts: { increment: 1 } },
      });
      return;
    }

    const result = await writer.write(context, resolution.existingId);
    // A `blocked` result is a source-data problem (missing source quantity,
    // shared parent inventory) rather than a transient Shopify failure. It is
    // marked FAILED so the tick loop does not retry it indefinitely; the
    // merchant corrects the source and re-submits the affected inventory
    // operation. The product creation result is preserved via recordMapping.
    const status = result.blocked
      ? "FAILED"
      : !result.complete
        ? STATUS_VERIFYING
        : resolution.created
          ? "SUCCEEDED"
          : "UPDATED";
    await db.importItem.update({
      where: { id: item.id },
      data: {
        status,
        // A blocked item is not outstanding work the tick can repair; VERIFYING
        // would cause infinite retries of an unchangeable source-data problem.
        stage: STAGE.DONE,
        shopifyId: result.shopifyId,
        error: result.warning ?? null,
        ...(result.images
          ? {
              imagesExpected: result.images.expected,
              imagesAttached: result.images.attached,
            }
          : {}),
        attempts: { increment: 1 },
      },
    });
  } catch (error) {
    await db.importItem.update({
      where: { id: item.id },
      data: {
        status: "FAILED",
        error: error instanceof Error ? error.message : "Unknown import error",
        attempts: { increment: 1 },
      },
    });
  }
}

export async function processImportJob(input: {
  jobId: string;
  connection: ChannelCredential;
}) {
  const job = await db.importJob.findFirst({
    where: { id: input.jobId, connectionId: input.connection.connectionId },
    include: {
      items: {
        where: { status: { in: ["PENDING", STATUS_VERIFYING] } },
        orderBy: { createdAt: "asc" },
        take: TICK_SIZE,
      },
    },
  });
  if (!job) throw new Error("Import job not found");
  if (job.items.length > 0) {
    await db.importJob.update({ where: { id: job.id }, data: { status: "RUNNING" } });
  }

  const { admin } = await adminFor(input.connection.shopDomain);

  // Products are independent, so a tick processes them concurrently. A tick used
  // to walk them one at a time, which meant the wall clock was the sum of every
  // product's network time rather than the slowest one. The bound keeps a tick
  // from opening more simultaneous uploads than Shopify is comfortable with.
  const CONCURRENCY = 3;
  for (let index = 0; index < job.items.length; index += CONCURRENCY) {
    const slice = job.items.slice(index, index + CONCURRENCY);
    await Promise.all(
      slice.map((item) =>
        importItemWithWriter(admin, item, job.resource, input.connection),
      ),
    );
    // Progress is persisted after each batch, so a poll taken while the run is
    // still in flight shows real numbers instead of zero-until-finished.
    await syncJobCounters(job.id);
  }
  await syncJobCounters(job.id);

  // The same shape the polling endpoint returns, including per-item detail, so
  // the SaaS can render every step of this tick immediately.
  return jobView(job.id, input.connection.connectionId);
}
