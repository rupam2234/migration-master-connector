import {
  redirect,
  type HeadersFunction,
  type LoaderFunctionArgs,
} from "react-router";
import { authenticate } from "../shopify.server";
import { boundary } from "@shopify/shopify-app-react-router/server";
import sql from "../db/server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);

  console.log("CALLBACK SESSION SHOP:", session.shop);

  const connection = await sql`
    SELECT connection_id
    FROM shopify_connections
    WHERE shop_domain = ${session.shop}
      AND status = 'PENDING'
    LIMIT 1
  `;

  if (connection.length > 0) {
    await sql`
      UPDATE shopify_connections
      SET status = 'CONNECTED',
          updated_at = NOW()
      WHERE shop_domain = ${session.shop}
    `;
  }

  return redirect(
    `https://migrationmaster.online/shopify/success?shop=${encodeURIComponent(session.shop)}`,
  );
};

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
