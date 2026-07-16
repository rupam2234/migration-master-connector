import type { LoaderFunctionArgs } from "react-router";
import { redirect } from "react-router";
import sql from "../db/server";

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
    FROM shopify_connections
    WHERE shop_domain = ${normalizedShop}
      AND connection_id = ${connectionId}
      AND status = 'PENDING'
    LIMIT 1
  `;

  if (connection.length === 0) {
    throw new Response("Invalid or expired connection", {
      status: 400,
    });
  }

  return redirect(`/auth/login?shop=${encodeURIComponent(normalizedShop)}`);
}
