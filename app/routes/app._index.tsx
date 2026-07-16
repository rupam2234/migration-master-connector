import { useEffect } from "react";
import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { authenticate } from "../shopify.server";
import { boundary } from "@shopify/shopify-app-react-router/server";
import sql from "../db/server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);

  const connection = await sql`
    SELECT status
    FROM shopify_connections
    WHERE shop_domain = ${session.shop}
    LIMIT 1
  `;

  return {
    shop: session.shop,
    status: connection[0]?.status ?? "NOT_CONNECTED",
  };
};

export default function Index() {
  const { shop, status } = useLoaderData<typeof loader>();

  const connected = status === "CONNECTED";

  return (
    <s-page heading="Migration master connection">
      <s-section heading="Connection Status">
        {connected ? (
          <s-banner tone="success">Shopify is connected successfully.</s-banner>
        ) : (
          <s-banner tone="warning">Shopify is not connected.</s-banner>
        )}

        <s-paragraph>Store: {shop}</s-paragraph>

        {connected && (
          <s-button
            href={`https://migration.master/dashboard?shop=${encodeURIComponent(shop)}`}
          >
            Open Migration Dashboard
          </s-button>
        )}
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
