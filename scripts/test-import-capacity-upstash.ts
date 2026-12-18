import assert from "node:assert/strict";
import { Redis } from "@upstash/redis";
import {
  createImportCapacityLimiter,
  createUpstashCapacityBackend,
  importCapacityDimensions,
} from "../app/services/import/import-capacity.server";

const url = process.env.KV_REST_API_URL ?? process.env.UPSTASH_REDIS_REST_URL;
const token =
  process.env.KV_REST_API_TOKEN ?? process.env.UPSTASH_REDIS_REST_TOKEN;
if (!url || !token) {
  throw new Error(
    "Set KV_REST_API_URL + KV_REST_API_TOKEN or UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN",
  );
}

const redis = new Redis({ url, token });
const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
const keyPrefix = `mm:test:capacity:${suffix}`;
const dimensions = importCapacityDimensions(
  {
    connectionId: "live-connection",
    shopDomain: "live-store.myshopify.com",
    jobId: "live-job",
  },
  keyPrefix,
);
const keys = Object.values(dimensions);

async function main() {
  const backend = createUpstashCapacityBackend(redis);
  const limiter = createImportCapacityLimiter({ backend, keyPrefix });
  try {
    const first = await limiter.acquire({
      connectionId: "live-connection",
      shopDomain: "live-store.myshopify.com",
      jobId: "live-job",
    });
    assert.equal(first.acquired, true);
    const duplicate = await limiter.acquire({
      connectionId: "live-connection",
      shopDomain: "live-store.myshopify.com",
      jobId: "live-job",
    });
    assert.equal(duplicate.acquired, false);
    await first.release();
    const afterRelease = await limiter.acquire({
      connectionId: "live-connection",
      shopDomain: "live-store.myshopify.com",
      jobId: "live-job",
    });
    assert.equal(afterRelease.acquired, true);
    await afterRelease.release();
    console.log("Upstash import capacity integration passed");
  } finally {
    if (keys.length > 0) await redis.del(...keys);
  }
}

void main();
