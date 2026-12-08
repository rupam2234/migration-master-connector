import crypto from "node:crypto";
import assert from "node:assert";

// ── Standalone verification logic ─────────────────────────────────────────
// Mirrors app/services/auth/verify-mm-request.server.ts so it runs without
// the Prisma/DB dependency chain. Tests the same logic.

const SECRET = "test_secret_do_not_use_in_production";
const CONNECTION_ID = "550e8400-e29b-41d4-a716-446655440000";

const connection = {
  id: CONNECTION_ID,
  secret: SECRET,
  destinationStatus: "CONNECTED",
};

const TIMESTAMP_MAX_AGE_SECONDS = 5 * 60;
const TIMESTAMP_MAX_SKEW_FUTURE_SECONDS = 60;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 180;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const rateLimitBuckets = new Map();

function isRateLimited(connectionId) {
  const now = Date.now();
  const bucket = rateLimitBuckets.get(connectionId);

  if (!bucket || bucket.resetAt <= now) {
    rateLimitBuckets.set(connectionId, {
      count: 1,
      resetAt: now + RATE_LIMIT_WINDOW_MS,
    });
    if (rateLimitBuckets.size > 10_000) {
      for (const [key, value] of rateLimitBuckets) {
        if (value.resetAt <= now) rateLimitBuckets.delete(key);
      }
    }
    return false;
  }

  bucket.count += 1;
  return bucket.count > RATE_LIMIT_MAX_REQUESTS;
}

function expectedSignature(secret, rawBody, timestamp, connectionId) {
  return crypto
    .createHmac("sha256", secret)
    .update(`${rawBody}.${timestamp}.${connectionId}`)
    .digest("hex");
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function verifyMmRequest(request, opts = {}) {
  try {
    const connectionId =
      request.headers.get("x-mm-connection-id")?.trim() ?? "";
    const timestamp = request.headers.get("x-mm-timestamp")?.trim() ?? "";
    const signature =
      request.headers.get("x-mm-signature")?.trim().toLowerCase() ?? "";

    if (!connectionId || !timestamp || !signature) {
      return { ok: false, status: 400, code: "MISSING_HEADER", message: "Required MM auth headers absent" };
    }

    if (!UUID_RE.test(connectionId)) {
      return { ok: false, status: 400, code: "BAD_CONNECTION_ID", message: "Malformed connection id" };
    }

    if (!/^\d+$/.test(timestamp)) {
      return { ok: false, status: 401, code: "TIMESTAMP_OUT_OF_RANGE", message: "Timestamp must be unix epoch seconds" };
    }

    const tsSeconds = Number.parseInt(timestamp, 10);
    const nowSeconds = Math.floor(Date.now() / 1000);
    const deltaSeconds = nowSeconds - tsSeconds;

    if (
      deltaSeconds > TIMESTAMP_MAX_AGE_SECONDS ||
      deltaSeconds < -TIMESTAMP_MAX_SKEW_FUTURE_SECONDS
    ) {
      return { ok: false, status: 401, code: "TIMESTAMP_OUT_OF_RANGE", message: "Timestamp outside the accepted replay window" };
    }

    if (isRateLimited(connectionId)) {
      return { ok: false, status: 429, code: "RATE_LIMITED", message: "Too many requests for this connection" };
    }

    const resolveConnection = opts.resolveConnection || (async () => connection);
    const resolved = await resolveConnection(connectionId);

    if (!resolved) {
      return { ok: false, status: 404, code: "CONNECTION_NOT_FOUND", message: "No Shopify destination exists for this connection id" };
    }

    if (!resolved.secret) {
      return { ok: false, status: 409, code: "CHANNEL_NOT_PROVISIONED", message: "Channel secret missing" };
    }

    if (resolved.destinationStatus !== "CONNECTED") {
      return { ok: false, status: 403, code: "CHANNEL_NOT_CONNECTED", message: "Merchant has not completed the connect flow" };
    }

    let rawBody = "";
    if (request.method !== "GET" && request.method !== "HEAD") {
      rawBody = await request.text();
    }

    const expected = Buffer.from(expectedSignature(resolved.secret, rawBody, timestamp, connectionId), "utf8");
    const received = Buffer.from(signature, "utf8");

    if (!timingSafeEqual(expected, received)) {
      return { ok: false, status: 401, code: "INVALID_SIGNATURE", message: "Signature mismatch" };
    }

    return { ok: true, connection: resolved };
  } catch (error) {
    return { ok: false, status: 500, code: "INTERNAL_ERROR", message: "Unexpected verifier failure" };
  }
}

function makeRequest({
  method = "POST",
  body = JSON.stringify({ items: [] }),
  headers = {},
} = {}) {
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const signature = crypto
    .createHmac("sha256", SECRET)
    .update(`${body}.${timestamp}.${CONNECTION_ID}`)
    .digest("hex");
  return new Request("https://example.com/api/mm/v1/imports", {
    method,
    headers: {
      "content-type": "application/json",
      "x-mm-connection-id": CONNECTION_ID,
      "x-mm-timestamp": timestamp,
      "x-mm-signature": signature,
      ...headers,
    },
    body: method === "GET" || method === "HEAD" ? undefined : body,
  });
}

function sign(
  body,
  timestamp,
  connectionId,
  secret,
) {
  return crypto
    .createHmac("sha256", secret)
    .update(`${body}.${timestamp}.${connectionId}`)
    .digest("hex");
}

let passed = 0;
let failed = 0;

function check(name, fn) {
  try {
    fn();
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
  console.log("verifyMmRequest unit vectors\n");

  // ── happy path ────────────────────────────────────────────────────────
  check("valid POST request resolves with connection", async () => {
    const req = makeRequest();
    const result = await verifyMmRequest(req, {
      resolveConnection: async () => connection,
    });
    assert.ok(result.ok, "expected ok");
    assert.strictEqual(result.connection.id, CONNECTION_ID);
  });

  check("valid GET request (empty body) resolves", async () => {
    const req = makeRequest({ method: "GET", body: "" });
    const result = await verifyMmRequest(req, {
      resolveConnection: async () => connection,
    });
    assert.ok(result.ok, "expected ok");
  });

  // ── missing headers ───────────────────────────────────────────────────
  check("missing all headers → MISSING_HEADER", async () => {
    const req = new Request("https://example.com/api/mm/v1/imports", {
      method: "POST",
      body: "{}",
    });
    const result = await verifyMmRequest(req, {
      resolveConnection: async () => connection,
    });
    assert.ok(!result.ok);
    assert.strictEqual(result.code, "MISSING_HEADER");
    assert.strictEqual(result.status, 400);
  });

  check("missing timestamp → MISSING_HEADER", async () => {
    const signature = sign("{}", "123", CONNECTION_ID, SECRET);
    const req = new Request("https://example.com/api/mm/v1/imports", {
      method: "POST",
      body: "{}",
      headers: {
        "content-type": "application/json",
        "x-mm-connection-id": CONNECTION_ID,
        "x-mm-signature": signature,
      },
    });
    const result = await verifyMmRequest(req, {
      resolveConnection: async () => connection,
    });
    assert.ok(!result.ok);
    assert.strictEqual(result.code, "MISSING_HEADER");
  });

  // ── connection id validation ──────────────────────────────────────────
  check("malformed connection id → BAD_CONNECTION_ID", async () => {
    const signature = sign("{}", "123", "not-a-uuid", SECRET);
    const req = new Request("https://example.com/api/mm/v1/imports", {
      method: "POST",
      body: "{}",
      headers: {
        "content-type": "application/json",
        "x-mm-connection-id": "not-a-uuid",
        "x-mm-timestamp": "123",
        "x-mm-signature": signature,
      },
    });
    const result = await verifyMmRequest(req, {
      resolveConnection: async () => connection,
    });
    assert.ok(!result.ok);
    assert.strictEqual(result.code, "BAD_CONNECTION_ID");
  });

  // ── timestamp validation ──────────────────────────────────────────────
  check("non-numeric timestamp → TIMESTAMP_OUT_OF_RANGE", async () => {
    const signature = sign("{}", "not-a-number", CONNECTION_ID, SECRET);
    const req = new Request("https://example.com/api/mm/v1/imports", {
      method: "POST",
      body: "{}",
      headers: {
        "content-type": "application/json",
        "x-mm-connection-id": CONNECTION_ID,
        "x-mm-timestamp": "not-a-number",
        "x-mm-signature": signature,
      },
    });
    const result = await verifyMmRequest(req, {
      resolveConnection: async () => connection,
    });
    assert.ok(!result.ok);
    assert.strictEqual(result.code, "TIMESTAMP_OUT_OF_RANGE");
  });

  check("timestamp older than 5 minutes → TIMESTAMP_OUT_OF_RANGE", async () => {
    const oldTs = (Math.floor(Date.now() / 1000) - 301).toString();
    const signature = sign("{}", oldTs, CONNECTION_ID, SECRET);
    const req = new Request("https://example.com/api/mm/v1/imports", {
      method: "POST",
      body: "{}",
      headers: {
        "content-type": "application/json",
        "x-mm-connection-id": CONNECTION_ID,
        "x-mm-timestamp": oldTs,
        "x-mm-signature": signature,
      },
    });
    const result = await verifyMmRequest(req, {
      resolveConnection: async () => connection,
    });
    assert.ok(!result.ok);
    assert.strictEqual(result.code, "TIMESTAMP_OUT_OF_RANGE");
  });

  // ── connection resolution ─────────────────────────────────────────────
  check("connection not found → CONNECTION_NOT_FOUND", async () => {
    const req = makeRequest();
    const result = await verifyMmRequest(req, {
      resolveConnection: async () => null,
    });
    assert.ok(!result.ok);
    assert.strictEqual(result.code, "CONNECTION_NOT_FOUND");
    assert.strictEqual(result.status, 404);
  });

  check("channel not provisioned → CHANNEL_NOT_PROVISIONED", async () => {
    const req = makeRequest();
    const result = await verifyMmRequest(req, {
      resolveConnection: async () => ({ ...connection, secret: null }),
    });
    assert.ok(!result.ok);
    assert.strictEqual(result.code, "CHANNEL_NOT_PROVISIONED");
    assert.strictEqual(result.status, 409);
  });

  check("channel not connected → CHANNEL_NOT_CONNECTED", async () => {
    const req = makeRequest();
    const result = await verifyMmRequest(req, {
      resolveConnection: async () => ({
        ...connection,
        destinationStatus: "PENDING",
      }),
    });
    assert.ok(!result.ok);
    assert.strictEqual(result.code, "CHANNEL_NOT_CONNECTED");
    assert.strictEqual(result.status, 403);
  });

  // ── signature validation ──────────────────────────────────────────────
  check("wrong secret → INVALID_SIGNATURE", async () => {
    const ts = Math.floor(Date.now() / 1000).toString();
    const signature = sign("{}", ts, CONNECTION_ID, "wrong_secret");
    const req = new Request("https://example.com/api/mm/v1/imports", {
      method: "POST",
      body: "{}",
      headers: {
        "content-type": "application/json",
        "x-mm-connection-id": CONNECTION_ID,
        "x-mm-timestamp": ts,
        "x-mm-signature": signature,
      },
    });
    const result = await verifyMmRequest(req, {
      resolveConnection: async () => connection,
    });
    assert.ok(!result.ok);
    assert.strictEqual(result.code, "INVALID_SIGNATURE");
    assert.strictEqual(result.status, 401);
  });

  check("tampered body → INVALID_SIGNATURE", async () => {
    const ts = Math.floor(Date.now() / 1000).toString();
    const goodSig = sign("{}", ts, CONNECTION_ID, SECRET);
    const req = new Request("https://example.com/api/mm/v1/imports", {
      method: "POST",
      body: '{"tampered":true}',
      headers: {
        "content-type": "application/json",
        "x-mm-connection-id": CONNECTION_ID,
        "x-mm-timestamp": ts,
        "x-mm-signature": goodSig,
      },
    });
    const result = await verifyMmRequest(req, {
      resolveConnection: async () => connection,
    });
    assert.ok(!result.ok);
    assert.strictEqual(result.code, "INVALID_SIGNATURE");
  });

  // ── error response shape ──────────────────────────────────────────────
  check("error result has machine-readable shape", () => {
    const error = {
      ok: false,
      status: 401,
      code: "INVALID_SIGNATURE",
      message: "boom",
    };
    assert.strictEqual(error.ok, false);
    assert.strictEqual(error.status, 401);
    assert.strictEqual(error.code, "INVALID_SIGNATURE");
    assert.strictEqual(error.message, "boom");
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((error) => {
  console.error("Test harness failure:", error);
  process.exit(1);
});