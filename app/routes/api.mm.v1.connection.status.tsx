import type { LoaderFunctionArgs, ActionFunctionArgs } from "react-router";
import db from "../db.server";
import { mmErrorResponse, verifyMmRequest } from "../services/auth/verify-mm-request.server";
import { missingScopes, REQUIRED_SCOPES } from "../scopes.server";

/**
 * GET /api/mm/v1/connection/status — REVERSE_MIGRATION_PLAN.md §2.1.
 *
 * Health-check endpoint for the signed reverse-migration channel:
 *   - proves the SaaS holds a valid secret (verification ran before us)
 *   - reports channel state WITHOUT ever echoing the secret itself
 *   - reports whether the store has a usable Shopify session (token validity)
 *
 * Body: empty. Auth: X-MM-* headers signed per plan §1.3.
 */

export async function loader({ request }: LoaderFunctionArgs) {
    const verification = await verifyMmRequest(request);

    if (!verification.ok) {
        return mmErrorResponse(verification);
    }

    const { connection } = verification;

    // Token validity: newest session for the shop (offline sessions have no
    // expires; expiring tokens carry refreshToken which shopify-app refreshes
    // lazily inside real admin contexts).
    const session = await db.session.findFirst({
        where: { shop: connection.shopDomain },
        orderBy: { expires: "desc" },
    });

    const now = Date.now();

    let shopifyTokenState: "ACTIVE" | "EXPIRED" | "REFRESHABLE" | "MISSING" =
        "MISSING";
    let sessionValid = false;

    if (session) {
        sessionValid = true;

        if (!session.expires) {
            shopifyTokenState = "ACTIVE"; // classic offline token
        } else if (new Date(session.expires).getTime() > now) {
            shopifyTokenState = "ACTIVE";
        } else if (session.refreshToken) {
            shopifyTokenState = "REFRESHABLE"; // library auto-refreshes on use
        } else {
            sessionValid = false;
            shopifyTokenState = "EXPIRED";
        }
    }

    const responseBody = JSON.stringify({
        connectionId: connection.connectionId,
        shopDomain: connection.shopDomain,
        channelStatus: connection.destinationStatus,
        readyForImports:
            connection.destinationStatus === "CONNECTED" &&
            shopifyTokenState !== "EXPIRED" &&
            shopifyTokenState !== "MISSING",
        shopifyTokenState,
        sessionValid,
        session: session
            ? {
                  isOnline: session.isOnline,
                  scope: session.scope ?? null,
                  expiresAt: session.expires
                      ? new Date(session.expires).toISOString()
                      : null,
              }
            : null,
        // Which scopes this store has not approved yet.
        //
        // A store that authorised the app before a scope was added still holds
        // the old, narrower grant. Every write it is missing then fails with
        // "Not authorized" part way through an import, which reads like a bug
        // rather than something the merchant can fix. Reporting the gap here
        // lets the dashboard offer a reconnect link instead.
        //
        // `null` means the granted scopes are unknown — a session predating
        // scope tracking — which is not the same as "missing these scopes".
        scopesKnown: Boolean(session?.scope?.trim()),
        missingScopes: missingScopes(session?.scope),
        requiredScopes: [...REQUIRED_SCOPES],
        serverTimeUtc: new Date().toISOString(),
    });

    // Content-Type always set — this endpoint IS the machine-readable contract.
    return new Response(responseBody, {
        status: 200,
        headers: { "Content-Type": "application/json" },
    });
}

/** The status contract is GET-only; give callers a crisp machine-readable 405. */
export async function action(_: ActionFunctionArgs) {
    return new Response(
        JSON.stringify({
            error: { code: "METHOD_NOT_ALLOWED", message: "Use GET" },
        }),
        { status: 405, headers: { "Content-Type": "application/json" } },
    );
}
