import { createCookie } from "react-router";

/**
 * Short-lived cookie that carries the reverse-flow connection id from
 * /auth/start through the Shopify OAuth redirect chain to the first load
 * of the embedded app (/app).
 *
 * Why: migration_connections rows exist from project creation (destination
 * stays PENDING long before any connect attempt), so merely loading the app
 * must NEVER flip them. Only a merchant who clicked "Connect Shopify" for a
 * specific project — validated in /auth/start — may trigger the flip, and
 * only after OAuth completes.
 *
 * Cookie requirements in the embedded (iframe) context: SameSite=None +
 * Secure, otherwise the browser drops it during the admin-iframe redirects.
 * Self-expires in 10 minutes; a stale value simply fails validation and is
 * ignored.
 */
export const mmConnectCookie = createCookie("mm_connect", {
    path: "/",
    httpOnly: true,
    sameSite: "none",
    secure: true,
    maxAge: 600,
});