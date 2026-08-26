/**
 * Phase 1b verifier test vectors — no database required.
 * Bundles the TS verifier with esbuild, then exercises every rejection path
 * plus the happy paths against an injected connection resolver.
 *
 * Run: node scripts/test-mm-auth.mjs   (from the connector repo root)
 */
process.env.DATABASE_URL ??= "postgres://offline-stub:test@localhost/db";

import { fileURLToPath } from "node:url";
import { unlinkSync } from "node:fs";

const BUNDLE_PATH = fileURLToPath(
    new URL(".mm-auth-test-bundle.mjs", import.meta.url),
);

const esbuild = await import("esbuild");

await esbuild.build({
    entryPoints: ["app/services/auth/verify-mm-request.server.ts"],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: BUNDLE_PATH,
    logLevel: "silent",
});

const { verifyMmRequest } = await import(new URL(".mm-auth-test-bundle.mjs", import.meta.url).href);

// ─── vector harness ─────────────────────────────────────────────────────────

import crypto from "node:crypto";

const UUID_OK = "11111111-2222-3333-4444-555555555555";
const UUID_PENDING = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const UUID_NO_SECRET = "99999999-8888-7777-6666-555555555555";
const SECRET = "mmsh_unit-test-secret";
const BASE = "https://connector.test/api/mm/v1/connection/status";

const stubConnections = {
    [UUID_OK]: {
        connectionId: UUID_OK,
        shopDomain: "unit.example.myshopify.com",
        destinationStatus: "CONNECTED",
        secret: SECRET,
    },
    [UUID_PENDING]: {
        connectionId: UUID_PENDING,
        shopDomain: "pending.example.myshopify.com",
        destinationStatus: "PENDING",
        secret: SECRET,
    },
    [UUID_NO_SECRET]: {
        connectionId: UUID_NO_SECRET,
        shopDomain: "nosecret.example.myshopify.com",
        destinationStatus: "CONNECTED",
        secret: null,
    },
};

function sign({ secret = SECRET, rawBody = "", timestamp, connectionId }) {
    return crypto
        .createHmac("sha256", secret)
        .update(`${rawBody}.${timestamp}.${connectionId}`)
        .digest("hex");
}

function buildRequest({
    method = "GET",
    body = "",
    timestamp = Math.floor(Date.now() / 1000).toString(),
    connectionId = UUID_OK,
    signature,
    secret,
    dropHeader,
}) {
    const headers = new Headers();
    if (dropHeader !== "id") headers.set("x-mm-connection-id", connectionId);
    if (dropHeader !== "ts") headers.set("x-mm-timestamp", timestamp);
    if (dropHeader !== "sig")
        headers.set(
            "x-mm-signature",
            signature ?? sign({ rawBody: body, timestamp, connectionId, secret }),
        );
    return new Request(BASE, { method, headers, body: method === "POST" ? body : undefined });
}

const resolveConnection = (id) => Promise.resolve(stubConnections[id] ?? null);

let passed = 0;
let failed = 0;

async function expect(name, requestOverrides, predicate) {
    try {
        const result = await verifyMmRequest(buildRequest(requestOverrides), {
            resolveConnection,
        });

        if (predicate(result)) {
            passed += 1;
            console.log(`PASS ${name}`);
        } else {
            failed += 1;
            console.log(`FAIL ${name} ->`, JSON.stringify(result));
        }
    } catch (error) {
        failed += 1;
        console.log(`FAIL ${name} threw:`, error.message);
    }
}

const nowSecs = () => Math.floor(Date.now() / 1000).toString();

await expect("happy path GET", {}, (r) => r.ok && r.connection.shopDomain === "unit.example.myshopify.com");
await expect("valid POST binds raw body", { method: "POST", body: '{"items":[]}' }, (r) => r.ok);
await expect("tampered body rejected", { method: "POST", body: '{"a":1}', signature: sign({ rawBody: '{"b":2}', timestamp: nowSecs(), connectionId: UUID_OK }) }, (r) => !r.ok && r.code === "INVALID_SIGNATURE" && r.status === 401);
await expect("wrong secret rejected", { signature: sign({ secret: "mmsh_wrong", rawBody: "", timestamp: nowSecs(), connectionId: UUID_OK }) }, (r) => !r.ok && r.code === "INVALID_SIGNATURE");
await expect("stale timestamp (> 5 min)", { timestamp: (Number(nowSecs()) - 400).toString() }, (r) => !r.ok && r.code === "TIMESTAMP_OUT_OF_RANGE");
await expect("future timestamp beyond skew", { timestamp: (Number(nowSecs()) + 120).toString() }, (r) => !r.ok && r.code === "TIMESTAMP_OUT_OF_RANGE");
await expect("missing header", { dropHeader: "sig" }, (r) => !r.ok && r.code === "MISSING_HEADER");
await expect("malformed uuid", { connectionId: "not-a-uuid" }, (r) => !r.ok && r.code === "BAD_CONNECTION_ID");
await expect("unknown connection", { connectionId: "00000000-0000-0000-0000-000000000000" }, (r) => !r.ok && r.code === "CONNECTION_NOT_FOUND" && r.status === 404);
await expect("unprovisioned channel (no secret)", { connectionId: UUID_NO_SECRET }, (r) => !r.ok && r.code === "CHANNEL_NOT_PROVISIONED" && r.status === 409);
await expect("channel not connected yet", { connectionId: UUID_PENDING }, (r) => !r.ok && r.code === "CHANNEL_NOT_CONNECTED" && r.status === 403);

// Rate limiting on its own connection id so earlier vectors stay clean.
const RATE_ID = "77777777-7777-7777-7777-777777777777";
stubConnections[RATE_ID] = stubConnections[UUID_OK];
let rateLimited = null;
for (let i = 0; i < 200; i += 1) {
    const result = await verifyMmRequest(buildRequest({ connectionId: RATE_ID }), { resolveConnection });
    if (!result.ok && result.code === "RATE_LIMITED") { rateLimited = result; break; }
}
if (rateLimited && rateLimited.status === 429) { passed += 1; console.log("PASS rate limited at window cap"); }
else { failed += 1; console.log("FAIL rate limit never triggered"); }

console.log(`\n${passed} passed, ${failed} failed`);
unlinkSync(BUNDLE_PATH);
process.exit(failed === 0 ? 0 : 1);

