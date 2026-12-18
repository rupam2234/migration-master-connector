import crypto from "node:crypto";
import { Redis } from "@upstash/redis";

/**
 * Shared admission control for Shopify import ticks.
 *
 * A tick is the expensive unit of work: it may write up to eight items, with
 * three item writers running concurrently. Redis therefore bounds ticks rather
 * than individual records, keeping the number of Redis commands proportional to
 * the number of job ticks instead of the number of imported items.
 */

export const IMPORT_CAPACITY_LIMITS = {
  /** Maximum active import ticks across the service. */
  global: 12,
  /** Maximum active ticks for one SaaS connection/project. */
  connection: 3,
  /** Maximum active ticks targeting one Shopify store. */
  store: 3,
  /** Only one tick may process a given import job at a time. */
  job: 1,
} as const;

/** Conservative limits used when shared Redis cannot be reached. */
export const EMERGENCY_IMPORT_CAPACITY_LIMITS = {
  global: 4,
  connection: 2,
  store: 2,
  job: 1,
} as const;

export type ImportCapacityLimits = {
  readonly global: number;
  readonly connection: number;
  readonly store: number;
  readonly job: number;
};

export type ImportCapacityRequest = {
  connectionId: string;
  shopDomain: string;
  jobId: string;
};

type CapacityDimensions = {
  global: string;
  connection: string;
  store: string;
  job: string;
};

export type CapacityBackend = {
  tryAcquire(input: {
    dimensions: CapacityDimensions;
    limits: ImportCapacityLimits;
    owner: string;
    now: number;
    ttlMs: number;
  }): Promise<boolean>;
  release(input: {
    dimensions: CapacityDimensions;
    owner: string;
  }): Promise<void>;
};

export type ImportCapacityLease = {
  acquired: true;
  owner: string;
  release: () => Promise<void>;
};

export type ImportCapacityResult =
  | ImportCapacityLease
  | {
      acquired: false;
      reason: "CAPACITY_EXCEEDED";
    };

const KEY_PREFIX = "mm:capacity:import";

function normalizeShop(shopDomain: string): string {
  return shopDomain.trim().toLowerCase();
}

export function importCapacityDimensions(
  input: ImportCapacityRequest,
  keyPrefix = KEY_PREFIX,
): CapacityDimensions {
  return {
    global: `${keyPrefix}:global`,
    connection: `${keyPrefix}:connection:${input.connectionId}`,
    store: `${keyPrefix}:store:${normalizeShop(input.shopDomain)}`,
    job: `${keyPrefix}:job:${input.jobId}`,
  };
}

/**
 * Acquire all four leases or none of them in one Redis script. A sorted set is
 * used for every dimension: the score is the lease expiry and the member is a
 * unique owner token. Expired leases are removed before each capacity check.
 */
const ACQUIRE_SCRIPT = `
local now = tonumber(ARGV[1])
local expires = tonumber(ARGV[2])
local owner = ARGV[3]

for index = 1, #KEYS do
  redis.call('ZREMRANGEBYSCORE', KEYS[index], '-inf', now)
  local active = redis.call('ZCARD', KEYS[index])
  local limit = tonumber(ARGV[3 + index])
  if active >= limit then
    return 0
  end
end

for index = 1, #KEYS do
  redis.call('ZADD', KEYS[index], expires, owner)
  redis.call('PEXPIRE', KEYS[index], math.max(1000, expires - now + 60000))
end

return 1
`;

const RELEASE_SCRIPT = `
local owner = ARGV[1]
for index = 1, #KEYS do
  redis.call('ZREM', KEYS[index], owner)
end
return 1
`;

type UpstashCapacityBackend = CapacityBackend & { client: Redis };

export function createUpstashCapacityBackend(
  client: Redis,
): UpstashCapacityBackend {
  return {
    client,
    async tryAcquire(input) {
      const keys = [
        input.dimensions.global,
        input.dimensions.connection,
        input.dimensions.store,
        input.dimensions.job,
      ];
      const result = await client.eval<unknown[], number>(
        ACQUIRE_SCRIPT,
        keys,
        [
          input.now,
          input.now + input.ttlMs,
          input.owner,
          input.limits.global,
          input.limits.connection,
          input.limits.store,
          input.limits.job,
        ],
      );
      return Number(result) === 1;
    },
    async release(input) {
      await client.eval<unknown[], number>(
        RELEASE_SCRIPT,
        [
          input.dimensions.global,
          input.dimensions.connection,
          input.dimensions.store,
          input.dimensions.job,
        ],
        [input.owner],
      );
    },
  };
}

type InMemoryLease = { owner: string; expiresAt: number };

/**
 * Deterministic backend used by local tests. JavaScript's single-threaded
 * execution makes each tryAcquire/release operation atomic within the process.
 */
export function createInMemoryCapacityBackend(): CapacityBackend {
  const leases = new Map<string, Map<string, InMemoryLease>>();

  function activeCount(key: string, at: number): number {
    const entries = leases.get(key);
    if (!entries) return 0;
    for (const [owner, lease] of entries) {
      if (lease.expiresAt <= at) entries.delete(owner);
    }
    return entries.size;
  }

  return {
    async tryAcquire(input) {
      const keys = [
        input.dimensions.global,
        input.dimensions.connection,
        input.dimensions.store,
        input.dimensions.job,
      ];
      const limits = [
        input.limits.global,
        input.limits.connection,
        input.limits.store,
        input.limits.job,
      ];
      for (let index = 0; index < keys.length; index += 1) {
        if (activeCount(keys[index], input.now) >= limits[index]) return false;
      }
      for (const key of keys) {
        const entries = leases.get(key) ?? new Map<string, InMemoryLease>();
        entries.set(input.owner, {
          owner: input.owner,
          expiresAt: input.now + input.ttlMs,
        });
        leases.set(key, entries);
      }
      return true;
    },
    async release(input) {
      const keys = [
        input.dimensions.global,
        input.dimensions.connection,
        input.dimensions.store,
        input.dimensions.job,
      ];
      for (const key of keys) leases.get(key)?.delete(input.owner);
    },
  };
}

const localEmergencyBackend = createInMemoryCapacityBackend();

let upstashBackend: UpstashCapacityBackend | null = null;

function getUpstashBackend(): UpstashCapacityBackend | null {
  if (upstashBackend) return upstashBackend;
  const url = process.env.KV_REST_API_URL ?? process.env.UPSTASH_REDIS_REST_URL;
  const token =
    process.env.KV_REST_API_TOKEN ?? process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  upstashBackend = createUpstashCapacityBackend(new Redis({ url, token }));
  return upstashBackend;
}

export type ImportCapacityLimiterOptions = {
  backend?: CapacityBackend;
  now?: () => number;
  ttlMs?: number;
  emergencyBackend?: CapacityBackend;
  keyPrefix?: string;
};

export function createImportCapacityLimiter(
  options?: ImportCapacityLimiterOptions,
) {
  const now = options?.now ?? Date.now;
  const ttlMs = options?.ttlMs ?? 90_000;
  const emergencyBackend = options?.emergencyBackend ?? localEmergencyBackend;

  return {
    async acquire(input: ImportCapacityRequest): Promise<ImportCapacityResult> {
      const dimensions = importCapacityDimensions(input, options?.keyPrefix);
      const owner = crypto.randomUUID();
      const sharedBackend = options?.backend ?? getUpstashBackend();
      const backend = sharedBackend ?? emergencyBackend;
      const limits = sharedBackend
        ? IMPORT_CAPACITY_LIMITS
        : EMERGENCY_IMPORT_CAPACITY_LIMITS;

      let acquired = false;
      let activeBackend = backend;
      try {
        acquired = await backend.tryAcquire({
          dimensions,
          limits,
          owner,
          now: now(),
          ttlMs,
        });
      } catch (error) {
        if (!sharedBackend) throw error;
        console.warn(
          "Shared import capacity unavailable; using emergency limits",
          {
            message: error instanceof Error ? error.message : String(error),
          },
        );
        activeBackend = emergencyBackend;
        acquired = await emergencyBackend.tryAcquire({
          dimensions,
          limits: EMERGENCY_IMPORT_CAPACITY_LIMITS,
          owner,
          now: now(),
          ttlMs,
        });
      }

      if (!acquired) {
        return { acquired: false, reason: "CAPACITY_EXCEEDED" };
      }

      return {
        acquired: true,
        owner,
        release: async () => {
          try {
            await activeBackend.release({ dimensions, owner });
          } catch (error) {
            // The TTL is the final safety net if an explicit release fails.
            console.warn("Failed to release import capacity lease", {
              message: error instanceof Error ? error.message : String(error),
            });
          }
        },
      };
    },
  };
}

const defaultLimiter = createImportCapacityLimiter();

export function acquireImportCapacity(
  input: ImportCapacityRequest,
): Promise<ImportCapacityResult> {
  return defaultLimiter.acquire(input);
}

export function importCapacityExceededResponse(): Response {
  return new Response(
    JSON.stringify({
      error: {
        code: "CAPACITY_EXCEEDED",
        message: "Migration capacity is busy; retry shortly",
      },
    }),
    {
      status: 503,
      headers: {
        "Content-Type": "application/json",
        "Retry-After": "1",
      },
    },
  );
}
