import crypto from "node:crypto";

import {
    getCredentialByConnectionId,
    type ChannelCredential,
} from "../connection/connection.server";

/**
 * Migration Master request authentication — REVERSE_MIGRATION_PLAN.md §1.3.
 *
 * Every SaaS call to /api/mm/v1/* MUST carry:
 *
 *   X-MM-Connection-Id : migration_connections.id (UUID)
 *   X-MM-Timestamp     : unix epoch seconds
 *   X-MM-Signature     : hex(HMAC_SHA256(rawBody + "." + timestamp + "." +
 *                        connectionId, channelSecret))
 *
 * Protections implemented here:
 *   - constant-time signature comparison
 *   - replay window: reject timestamps older than 5 minutes (and more than
 *     60s in the future, absorbing benign clock skew)
 *   - per-connection rate limiting (in-memory fixed window; revisit for
 *     multi-instance deployments)
 *   - resolution of the connection row + activation state BEFORE any handler
 *     logic runs
 *
 * Nonce caching is intentionally left as an extension point (plan marks it
 * optional); the timestamp window already bounds replays.
 *
 * Error responses are machine-readable JSON:
 *   { "error": { "code": "INVALID_SIGNATURE", "message": "…" } }
 */

const TIMESTAMP_MAX_AGE_SECONDS = 5 * 60; // plan §1.3: reject > 5 min old
const TIMESTAMP_MAX_SKEW_FUTURE_SECONDS = 60;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 180; // generous for bursty batch imports

export type MmErrorCode =
    | "MISSING_HEADER"
    | "BAD_CONNECTION_ID"
    | "TIMESTAMP_OUT_OF_RANGE"
    | "INVALID_SIGNATURE"
    | "RATE_LIMITED"
    | "CONNECTION_NOT_FOUND"
    | "CHANNEL_NOT_CONNECTED"
    | "CHANNEL_NOT_PROVISIONED"
    | "INTERNAL_ERROR";

export type MmVerificationError = {
    ok: false;
    status: number;
    code: MmErrorCode;
    message: string;
};

export type MmVerificationSuccess = {
    ok: true;
    connection: ChannelCredential;
};

export type MmVerificationResult =
    | MmVerificationSuccess
    | MmVerificationError;

/** Injectable resolver so tests never touch the database. */
type ConnectionResolver = (
    connectionId: string,
) => Promise<ChannelCredential | null>;

async function defaultResolveConnection(
    connectionId: string,
): Promise<ChannelCredential | null> {
    return getCredentialByConnectionId(connectionId);
}

// ─── rate limiting ──────────────────────────────────────────────────────────

type Bucket = { count: number; resetAt: number };

// Keyed by connectionId; bounded so the map cannot grow unbounded.
const rateLimitBuckets = new Map<string, Bucket>();

function isRateLimited(connectionId: string): boolean {
    const now = Date.now();
    const bucket = rateLimitBuckets.get(connectionId);

    if (!bucket || bucket.resetAt <= now) {
        rateLimitBuckets.set(connectionId, {
            count: 1,
            resetAt: now + RATE_LIMIT_WINDOW_MS,
        });

        // opportunistic cleanup once the map grows stale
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

/* PART2_ANCHOR */

// ─── helpers ────────────────────────────────────────────────────────────────

const UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fail(
    status: number,
    code: MmErrorCode,
    message: string,
): MmVerificationError {
    return { ok: false, status, code, message };
}

/** Builds the machine-readable error Response described in plan §1.3. */
export function mmErrorResponse(error: MmVerificationError): Response {
    return new Response(
        JSON.stringify({
            error: { code: error.code, message: error.message },
        }),
        {
            status: error.status,
            headers: { "Content-Type": "application/json" },
        },
    );
}

function expectedSignature(
    secret: string,
    rawBody: string,
    timestamp: string,
    connectionId: string,
): string {
    return crypto
        .createHmac("sha256", secret)
        .update(`${rawBody}.${timestamp}.${connectionId}`)
        .digest("hex");
}

// ─── main entry point ───────────────────────────────────────────────────────

/**
 * Verifies an incoming SaaS request. Call this FIRST in every /api/mm/v1/*
 * loader/action; on success the returned connection carries the shop domain
 * and activation state needed downstream.
 *
 * GET/HEAD requests sign the empty body (""). POST endpoints should let this
 * function read the raw body from the original request object — the signature
 * binds RAW bytes, so re-serialized JSON will not match.
 */
export async function verifyMmRequest(
    request: Request,
    opts?: { resolveConnection?: ConnectionResolver },
): Promise<MmVerificationResult> {
    try {
        const connectionId =
            request.headers.get("x-mm-connection-id")?.trim() ?? "";
        const timestamp = request.headers.get("x-mm-timestamp")?.trim() ?? "";
        const signature =
            request.headers.get("x-mm-signature")?.trim().toLowerCase() ?? "";

        if (!connectionId || !timestamp || !signature) {
            return fail(400, "MISSING_HEADER", "Required MM auth headers absent");
        }

        if (!UUID_RE.test(connectionId)) {
            return fail(400, "BAD_CONNECTION_ID", "Malformed connection id");
        }

        if (!/^\d+$/.test(timestamp)) {
            return fail(
                401,
                "TIMESTAMP_OUT_OF_RANGE",
                "Timestamp must be unix epoch seconds",
            );
        }

        const tsSeconds = Number.parseInt(timestamp, 10);
        const nowSeconds = Math.floor(Date.now() / 1000);
        const deltaSeconds = nowSeconds - tsSeconds;

        if (
            deltaSeconds > TIMESTAMP_MAX_AGE_SECONDS ||
            deltaSeconds < -TIMESTAMP_MAX_SKEW_FUTURE_SECONDS
        ) {
            return fail(
                401,
                "TIMESTAMP_OUT_OF_RANGE",
                "Timestamp outside the accepted replay window",
            );
        }

        if (isRateLimited(connectionId)) {
            return fail(
                429,
                "RATE_LIMITED",
                "Too many requests for this connection",
            );
        }

        const resolveConnection =
            opts?.resolveConnection ?? defaultResolveConnection;
        const connection = await resolveConnection(connectionId);

        if (!connection) {
            return fail(
                404,
                "CONNECTION_NOT_FOUND",
                "No Shopify destination exists for this connection id",
            );
        }

        if (!connection.secret) {
            // The SaaS has not provisioned destination_credentials yet.
            return fail(
                409,
                "CHANNEL_NOT_PROVISIONED",
                "Channel secret missing — wait for the SaaS to provision it",
            );
        }

        if (connection.destinationStatus !== "CONNECTED") {
            return fail(
                403,
                "CHANNEL_NOT_CONNECTED",
                "Merchant has not completed the connect flow for this project",
            );
        }

        let rawBody = "";
        if (request.method !== "GET" && request.method !== "HEAD") {
            rawBody = await request.text();
        }

        const expected = Buffer.from(
            expectedSignature(connection.secret, rawBody, timestamp, connectionId),
            "utf8",
        );
        const received = Buffer.from(signature, "utf8");

        if (!timingSafeEqual(expected, received)) {
            return fail(401, "INVALID_SIGNATURE", "Signature mismatch");
        }

        return { ok: true, connection };
    } catch (error: unknown) {
        console.error("verifyMmRequest internal failure", error);
        return fail(500, "INTERNAL_ERROR", "Unexpected verifier failure");
    }
}

function timingSafeEqual(a: Buffer, b: Buffer): boolean {
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

