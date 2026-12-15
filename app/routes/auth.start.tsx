import type { LoaderFunctionArgs } from "react-router";
import { redirect } from "react-router";
import {
  validateOutboundConnect,
  validateReverseConnect,
} from "../services/connection/connection.server";
import { mmConnectCookie } from "../services/connection/connect-cookie.server";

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
 * For the reverse flow, the validated connection id is stored in a
 * short-lived cookie so that ONLY this explicit connect attempt flips the
 * project to CONNECTED after OAuth completes. Merely opening the app never
 * activates an import channel.
 */
export async function loader({ request }: LoaderFunctionArgs) {
  const url = new URL(request.url);

  const shop = url.searchParams.get("shop");
  const connectionId = url.searchParams.get("connectionId");
  // A store that is already connected still has to approve a new scope when
  // the app's scope list grows. Shopify only grants a wider scope set through
  // a fresh OAuth round trip, so the SaaS asks for that explicitly with
  // `reauthorize=1`.
  const reauthorize = url.searchParams.get("reauthorize") === "1";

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
  if (await validateOutboundConnect(normalizedShop, connectionId)) {
    return redirect(`/auth/login?shop=${encodeURIComponent(normalizedShop)}`);
  }

  if (
    await validateReverseConnect(normalizedShop, connectionId, {
      allowConnected: reauthorize,
    })
  ) {
    // The intent cookie is what tells /app which project this OAuth round
    // trip was for. On a re-authorisation the project is already CONNECTED,
    // so the cookie is not needed to activate it — and omitting it means a
    // re-authorisation can never flip a project's state by accident.
    if (reauthorize) {
      return redirect(`/auth/login?shop=${encodeURIComponent(normalizedShop)}`);
    }
    return redirect(`/auth/login?shop=${encodeURIComponent(normalizedShop)}`, {
      headers: {
        "Set-Cookie": await mmConnectCookie.serialize(connectionId),
      },
    });
  }

  throw new Response("Invalid or expired connection", {
    status: 400,
  });
}
