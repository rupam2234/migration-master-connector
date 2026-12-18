import assert from "node:assert/strict";
import {
  createImportCapacityLimiter,
  createInMemoryCapacityBackend,
  importCapacityDimensions,
  importCapacityExceededResponse,
  type CapacityBackend,
} from "../app/services/import/import-capacity.server";

const base = {
  connectionId: "connection-a",
  shopDomain: "Example-Store.myshopify.com",
  jobId: "job-a",
};

let passed = 0;
let failed = 0;

async function check(name: string, test: () => Promise<void> | void) {
  try {
    await test();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    console.error(
      `  ✗ ${name}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function main() {
  console.log("import capacity limiter\n");

  await check(
    "returns a retryable machine-readable busy response",
    async () => {
      const response = importCapacityExceededResponse();
      assert.equal(response.status, 503);
      assert.equal(response.headers.get("Retry-After"), "1");
      assert.match(
        response.headers.get("Content-Type") ?? "",
        /application\/json/,
      );
      const body = (await response.json()) as {
        error: { code: string; message: string };
      };
      assert.equal(body.error.code, "CAPACITY_EXCEEDED");
    },
  );

  await check("normalizes the Shopify store dimension", () => {
    const dimensions = importCapacityDimensions(base);
    assert.equal(
      dimensions.store,
      "mm:capacity:import:store:example-store.myshopify.com",
    );
  });

  await check(
    "allows up to the global limit and rejects the next tick",
    async () => {
      const limiter = createImportCapacityLimiter({
        backend: createInMemoryCapacityBackend(),
      });
      const leases = [];
      for (let index = 0; index < 12; index += 1) {
        const lease = await limiter.acquire({
          connectionId: `connection-${index}`,
          shopDomain: `store-${index}.myshopify.com`,
          jobId: `job-${index}`,
        });
        assert.equal(lease.acquired, true);
        leases.push(lease);
      }
      const rejected = await limiter.acquire({
        connectionId: "connection-extra",
        shopDomain: "store-extra.myshopify.com",
        jobId: "job-extra",
      });
      assert.equal(rejected.acquired, false);
      await Promise.all(leases.map((lease) => lease.release()));
    },
  );

  await check("limits active ticks for one project connection", async () => {
    const limiter = createImportCapacityLimiter({
      backend: createInMemoryCapacityBackend(),
    });
    for (let index = 0; index < 3; index += 1) {
      const lease = await limiter.acquire({
        connectionId: base.connectionId,
        shopDomain: `store-${index}.myshopify.com`,
        jobId: `job-${index}`,
      });
      assert.equal(lease.acquired, true);
    }
    const rejected = await limiter.acquire({
      connectionId: base.connectionId,
      shopDomain: "another-store.myshopify.com",
      jobId: "job-extra",
    });
    assert.equal(rejected.acquired, false);
  });

  await check("limits active ticks for one Shopify store", async () => {
    const limiter = createImportCapacityLimiter({
      backend: createInMemoryCapacityBackend(),
    });
    for (let index = 0; index < 3; index += 1) {
      const lease = await limiter.acquire({
        connectionId: `connection-${index}`,
        shopDomain: base.shopDomain,
        jobId: `job-${index}`,
      });
      assert.equal(lease.acquired, true);
    }
    const rejected = await limiter.acquire({
      connectionId: "connection-extra",
      shopDomain: base.shopDomain,
      jobId: "job-extra",
    });
    assert.equal(rejected.acquired, false);
  });

  await check("allows only one active tick for an import job", async () => {
    const limiter = createImportCapacityLimiter({
      backend: createInMemoryCapacityBackend(),
    });
    const first = await limiter.acquire(base);
    assert.equal(first.acquired, true);
    const rejected = await limiter.acquire(base);
    assert.equal(rejected.acquired, false);
    await first.release();
    const afterRelease = await limiter.acquire(base);
    assert.equal(afterRelease.acquired, true);
    await afterRelease.release();
  });

  await check("only the lease owner can release capacity", async () => {
    const backend = createInMemoryCapacityBackend();
    const limiter = createImportCapacityLimiter({ backend });
    const first = await limiter.acquire(base);
    assert.equal(first.acquired, true);
    await backend.release({
      dimensions: importCapacityDimensions(base),
      owner: "a-different-owner",
    });
    const stillActive = await limiter.acquire({
      connectionId: base.connectionId,
      shopDomain: base.shopDomain,
      jobId: base.jobId,
    });
    assert.equal(stillActive.acquired, false);
    await first.release();
  });

  await check(
    "does not retain a lease in another dimension after rejection",
    async () => {
      const limiter = createImportCapacityLimiter({
        backend: createInMemoryCapacityBackend(),
      });
      const first = await limiter.acquire(base);
      assert.equal(first.acquired, true);
      const rejected = await limiter.acquire({
        connectionId: "another-connection",
        shopDomain: "another-store.myshopify.com",
        jobId: base.jobId,
      });
      assert.equal(rejected.acquired, false);
      await first.release();
      const admitted = await limiter.acquire({
        connectionId: "another-connection",
        shopDomain: "another-store.myshopify.com",
        jobId: base.jobId,
      });
      assert.equal(admitted.acquired, true);
      await admitted.release();
    },
  );

  await check(
    "expires a lease when its owner does not release it",
    async () => {
      let now = 1_000;
      const limiter = createImportCapacityLimiter({
        backend: createInMemoryCapacityBackend(),
        now: () => now,
        ttlMs: 100,
      });
      const first = await limiter.acquire(base);
      assert.equal(first.acquired, true);
      now += 101;
      const afterExpiry = await limiter.acquire(base);
      assert.equal(afterExpiry.acquired, true);
      await afterExpiry.release();
    },
  );

  await check("uses emergency limits when shared Redis fails", async () => {
    const failedBackend: CapacityBackend = {
      async tryAcquire() {
        throw new Error("Redis unavailable");
      },
      async release() {},
    };
    const emergencyBackend = createInMemoryCapacityBackend();
    const limiter = createImportCapacityLimiter({
      backend: failedBackend,
      emergencyBackend,
    });
    const first = await limiter.acquire(base);
    assert.equal(first.acquired, true);
    const second = await limiter.acquire({
      connectionId: base.connectionId,
      shopDomain: base.shopDomain,
      jobId: base.jobId,
    });
    assert.equal(second.acquired, false);
    await first.release();
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

void main();
