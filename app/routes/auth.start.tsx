import type { LoaderFunctionArgs } from "react-router";
import { redirect } from "react-router";
import sql from "../db/server";

/**
 * Entry point of the "Connect Shopify" flow, launched from the Migration
 * Master dashboard. The dashboard links here with the project's connection id
 * and shop domain:
 *
 *   /auth/start?shop=<shop>.myshopify.com&connectionId=<migration_connections.id>
 *
 * The migration_connections row (shared database) is validated before the
 * merchant is sent through Shopify OAuth. After OAuth completes and the
 * embedded app loads, destination_status flips PENDING -> CONNECTED.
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

  const connection = await sql`
        SELECT id
        FROM migration_connections
        WHERE id = ${connectionId}::uuid
          AND LOWER(destination_address) = ${normalizedShop}
          AND destination_platform = 'Shopify'
          AND destination_status = 'PENDING'
        LIMIT 1
    `;

  if (connection.length === 0) {
    throw new Response("Invalid or expired connection", {
      status: 400,
    });
  }

  return redirect(`/auth/login?shop=${encodeURIComponent(normalizedShop)}`);
}
