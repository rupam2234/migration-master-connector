import type { LoaderFunctionArgs } from "react-router";
import { redirect } from "react-router";
import {
  validateOutboundConnect,
  validateReverseConnect,
} from "../services/connection/connection.server";

/**
 * Entry point of the "Connect Shopify" flow, launched from the Migration
 * Master dashboard. Supports both flows:
 *
 *   Outbound (data access):
 *     /auth/start?shop=<shop>&connectionId=<shopify_connections.connection_id>
 *
 *   Reverse (WordPress -> Shopify imports):
 *     /auth/start?shop=<shop>&connectionId=<migration_connections.id UUID>
 *
 * The connection is validated against the appropriate table before the
 * merchant is sent through Shopify OAuth. After OAuth completes and the
 * embedded app loads, the matching rows flip PENDING -> CONNECTED.
 */
export async function loader({ request }: LoaderFunctionArgs) {
  const url = new URL(request.url);

  const shop = url.searchParams.get("shop");
  const connectionId = url.searchParams.get("connectionId");

  if (!shop) {
    throw new Response("Missing shop domain", {
      status: 400,
    });
  }

  if (!connectionId) {
    throw new Response("Missing connection id", {
      status: 400,
    });
  }

  const normalizedShop = shop
    .replace(/^https?:\/\//, "")
    .replace(/\/$/, "")
    .trim()
    .toLowerCase();

  // Try the outbound flow first, then the reverse flow. Exactly one should
  // match; if neither does, the connect link is invalid or already used.
  const valid =
    (await validateOutboundConnect(normalizedShop, connectionId)) ||
    (await validateReverseConnect(normalizedShop, connectionId));

  if (!valid) {
    throw new Response("Invalid or expired connection", {
      status: 400,
    });
  }

  return redirect(`/auth/login?shop=${encodeURIComponent(normalizedShop)}`);
}
