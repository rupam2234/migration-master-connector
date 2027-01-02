// Connector import job idempotency tests.
//
// Tests the idempotent job creation behavior added in Step 2:
//   - Hash determinism (no database needed)
//   - Database idempotency (requires PostgreSQL)
//
// Run with:  npx tsx scripts/test-import-idempotency.ts
//
// Requires DATABASE_URL for database-backed tests (set in .env).
import { PrismaClient } from "@prisma/client";
import {
  createImportJob,
  IdempotencyConflictError,
  computePayloadHash,
  canonicalValue,
} from "../app/services/import/import-jobs.server";

const DATABASE_URL = process.env.DATABASE_URL;
const HAS_DB = !!DATABASE_URL;

const TEST_CONNECTION_ID = "00000000-0000-0000-0000-000000000001";
const TEST_SHOP_DOMAIN = "test-store.myshopify.com";

let db: PrismaClient | null = null;
let passed = 0;
let failed = 0;
let skipped = 0;
const createdJobIds: string[] = [];

function ok(label: string, condition: boolean, detail?: string) {
  if (condition) {
    passed += 1;
    console.log(`  ok    ${label}`);
    return;
  }
  failed += 1;
  console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
}

function skip(label: string, reason: string) {
  skipped += 1;
  console.log(`  skip  ${label} — ${reason}`);
}

async function cleanup() {
  if (!db) return;
  for (const jobId of createdJobIds) {
    try {
      await db.importItem.deleteMany({ where: { jobId } });
      await db.importJob.delete({ where: { id: jobId } });
    } catch {
      // Ignore cleanup errors
    }
  }
  await db.$disconnect();
}

function testItems(count = 3) {
  return Array.from({ length: count }, (_, i) => ({
    externalId: `ext-${i}`,
    payload: { title: `Product ${i}`, price: String(10 + i) },
  }));
}

async function main() {
  try {
    // ── 1. Canonical value / hash determinism (no database needed) ───────
    console.log("\ncanonicalValue / computePayloadHash");

    const a = { b: 2, a: 1, c: { z: 3, y: 2 } };
    const b = { a: 1, b: 2, c: { y: 2, z: 3 } };
    ok("canonicalValue key-order independent", canonicalValue(a) === canonicalValue(b));

    const hashA = computePayloadHash({
      resource: "products",
      connectionId: TEST_CONNECTION_ID,
      shop: TEST_SHOP_DOMAIN,
      items: [{ externalId: "ext-1", payload: { b: 2, a: 1 } }],
    });
    const hashB = computePayloadHash({
      resource: "products",
      connectionId: TEST_CONNECTION_ID,
      shop: TEST_SHOP_DOMAIN,
      items: [{ externalId: "ext-1", payload: { a: 1, b: 2 } }],
    });
    ok("computePayloadHash key-order independent", hashA === hashB);

    const hashC = computePayloadHash({
      resource: "products",
      connectionId: TEST_CONNECTION_ID,
      shop: TEST_SHOP_DOMAIN,
      items: [{ externalId: "ext-1", payload: { a: 1, b: 3 } }],
    });
    ok("computePayloadHash different payload differs", hashA !== hashC);

    if (!HAS_DB) {
      console.log("\nSkipping database-backed tests (DATABASE_URL not set)");
      console.log(`\n=== Results: ${passed} passed, ${failed} failed, ${skipped} skipped ===`);
      process.exit(failed > 0 ? 1 : 0);
    }

    let dbConnected = false;
    try {
      db = new PrismaClient({ datasources: { db: { url: DATABASE_URL } } });
      await db.$queryRaw`SELECT 1`;
      dbConnected = true;
    } catch {
      console.log("\nSkipping database-backed tests (cannot connect to database)");
      skipped += 9;
      console.log(`\n=== Results: ${passed} passed, ${failed} failed, ${skipped} skipped ===`);
      process.exit(failed > 0 ? 1 : 0);
    }

    if (!dbConnected) {
      console.log("\nSkipping database-backed tests (database connection failed)");
      skipped += 9;
      console.log(`\n=== Results: ${passed} passed, ${failed} failed, ${skipped} skipped ===`);
      process.exit(failed > 0 ? 1 : 0);
    }

    // ── 2. First request creates one job and all items ───────────────────
    console.log("\nFirst request creates job + items");

    const key1 = "test-key-001";
    const items1 = testItems(3);
    const result1 = await createImportJob({
      connection: {
        connectionId: TEST_CONNECTION_ID,
        shopDomain: TEST_SHOP_DOMAIN,
        destinationStatus: "CONNECTED",
        secret: null,
      },
      resource: "products",
      idempotencyKey: key1,
      items: items1,
    });

    ok("first call returns created=true", result1.created === true);
    ok("first call has job id", typeof result1.job.id === "string" && result1.job.id.length > 0);
    ok("first call has all items", result1.job.items.length === 3);
    ok("first call totalItems matches", result1.job.totalItems === 3);
    createdJobIds.push(result1.job.id);

    // ── 3. Repeating same request returns same job ID ────────────────────
    console.log("\nRepeat same request returns existing job");

    const result2 = await createImportJob({
      connection: {
        connectionId: TEST_CONNECTION_ID,
        shopDomain: TEST_SHOP_DOMAIN,
        destinationStatus: "CONNECTED",
        secret: null,
      },
      resource: "products",
      idempotencyKey: key1,
      items: items1,
    });

    ok("repeat returns created=false", result2.created === false);
    ok("repeat returns same job id", result2.job.id === result1.job.id);
    ok("repeat has same items", result2.job.items.length === 3);

    // ── 4. Same key with different payload → IdempotencyConflictError ────
    console.log("\nSame key + different payload → 409");

    const itemsDifferent = testItems(3).map((it, i) => ({
      ...it,
      payload: { ...it.payload, price: "999" },
    }));

    let threw409 = false;
    try {
      await createImportJob({
        connection: {
          connectionId: TEST_CONNECTION_ID,
          shopDomain: TEST_SHOP_DOMAIN,
          destinationStatus: "CONNECTED",
          secret: null,
        },
        resource: "products",
        idempotencyKey: key1,
        items: itemsDifferent,
      });
    } catch (error) {
      threw409 = error instanceof IdempotencyConflictError;
    }
    ok("different payload throws IdempotencyConflictError", threw409 === true);

    // ── 5. Concurrent identical requests → exactly one job ───────────────
    console.log("\nConcurrent identical requests → one job");

    const keyConcurrent = "test-key-concurrent";
    const itemsConcurrent = testItems(2);
    const concurrentResults = await Promise.all(
      Array.from({ length: 5 }).map(() =>
        createImportJob({
          connection: {
            connectionId: TEST_CONNECTION_ID,
            shopDomain: TEST_SHOP_DOMAIN,
            destinationStatus: "CONNECTED",
            secret: null,
          },
          resource: "products",
          idempotencyKey: keyConcurrent,
          items: itemsConcurrent,
        }),
      ),
    );

    const createdCount = concurrentResults.filter((r) => r.created).length;
    const concurrentJobIds = new Set(concurrentResults.map((r) => r.job.id));
    ok("concurrent: exactly one created", createdCount === 1);
    ok("concurrent: all same job id", concurrentJobIds.size === 1);
    createdJobIds.push(...concurrentJobIds);

    // ── 6. Different connection IDs with same key → independent jobs ─────
    console.log("\nDifferent connection IDs with same key → independent jobs");

    const keyShared = "test-key-shared";
    const itemsShared = testItems(1);
    const resultA = await createImportJob({
      connection: {
        connectionId: "00000000-0000-0000-0000-000000000001",
        shopDomain: "store-a.myshopify.com",
        destinationStatus: "CONNECTED",
        secret: null,
      },
      resource: "products",
      idempotencyKey: keyShared,
      items: itemsShared,
    });
    const resultB = await createImportJob({
      connection: {
        connectionId: "00000000-0000-0000-0000-000000000002",
        shopDomain: "store-b.myshopify.com",
        destinationStatus: "CONNECTED",
        secret: null,
      },
      resource: "products",
      idempotencyKey: keyShared,
      items: itemsShared,
    });

    ok("different connections: different job ids", resultA.job.id !== resultB.job.id);
    ok("different connections: both created", resultA.created === true && resultB.created === true);
    createdJobIds.push(resultA.job.id, resultB.job.id);

    // ── 7. No idempotency key → legacy behavior ──────────────────────────
    console.log("\nNo idempotency key → legacy behavior");

    const resultLegacy1 = await createImportJob({
      connection: {
        connectionId: TEST_CONNECTION_ID,
        shopDomain: TEST_SHOP_DOMAIN,
        destinationStatus: "CONNECTED",
        secret: null,
      },
      resource: "products",
      items: testItems(1),
    });
    const resultLegacy2 = await createImportJob({
      connection: {
        connectionId: TEST_CONNECTION_ID,
        shopDomain: TEST_SHOP_DOMAIN,
        destinationStatus: "CONNECTED",
        secret: null,
      },
      resource: "products",
      items: testItems(1),
    });

    ok("legacy: both calls create jobs", resultLegacy1.created === true && resultLegacy2.created === true);
    ok("legacy: different job ids", resultLegacy1.job.id !== resultLegacy2.job.id);
    createdJobIds.push(resultLegacy1.job.id, resultLegacy2.job.id);

    // ── 8. Duplicate external IDs rejected ───────────────────────────────
    console.log("\nDuplicate external IDs rejected");

    let threwDup = false;
    try {
      await createImportJob({
        connection: {
          connectionId: TEST_CONNECTION_ID,
          shopDomain: TEST_SHOP_DOMAIN,
          destinationStatus: "CONNECTED",
          secret: null,
        },
        resource: "products",
        idempotencyKey: "test-key-dup",
        items: [
          { externalId: "ext-1", payload: { title: "A" } },
          { externalId: "ext-1", payload: { title: "B" } },
        ],
      });
    } catch (error) {
      threwDup = (error as Error).message.includes("Duplicate external IDs");
    }
    ok("duplicate external IDs throw", threwDup === true);

    // ── 9. Verify database state matches ─────────────────────────────────
    console.log("\nDatabase state verification");

    const jobFromDb = await db!.importJob.findUnique({
      where: { id: result1.job.id },
      include: { items: true },
    });
    ok("job exists in database", jobFromDb !== null);
    ok("job has idempotency key", jobFromDb?.idempotencyKey === key1);
    ok("job has payload hash", typeof jobFromDb?.idempotencyPayloadHash === "string" && jobFromDb?.idempotencyPayloadHash.length > 0);
    ok("items count matches", jobFromDb?.items.length === 3);
    ok("no duplicate items in database", new Set(jobFromDb?.items.map((i) => i.externalId)).size === 3);

    // ── Summary ──────────────────────────────────────────────────────────
    console.log(`\n=== Results: ${passed} passed, ${failed} failed, ${skipped} skipped ===`);
    process.exit(failed > 0 ? 1 : 0);
  } catch (error) {
    console.error("Test suite error:", error);
    await cleanup();
    process.exit(1);
  }
}

main().finally(() => cleanup());