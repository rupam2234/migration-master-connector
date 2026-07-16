import {
  redirect,
  type HeadersFunction,
  type LoaderFunctionArgs,
} from "react-router";
import { Outlet, useLoaderData, useRouteError } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { AppProvider } from "@shopify/shopify-app-react-router/react";

import { authenticate } from "../shopify.server";
import sql from "../db/server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);

  const pendingConnection = await sql`
    SELECT id
    FROM shopify_connections
    WHERE shop_domain = ${session.shop}
      AND status = 'PENDING'
    LIMIT 1
  `;

  let justConnected = false;

  if (pendingConnection.length > 0) {
    await sql`
      UPDATE shopify_connections
      SET status = 'CONNECTED',
          installed_at = COALESCE(installed_at, NOW()),
          updated_at = NOW()
      WHERE shop_domain = ${session.shop}
        AND status = 'PENDING'
    `;

    justConnected = true;
  }

  return {
    apiKey: process.env.SHOPIFY_API_KEY || "",
    justConnected,
    shop: session.shop,
  };
};

export default function App() {
  const { apiKey, justConnected, shop } = useLoaderData<typeof loader>();

  return (
    <AppProvider embedded apiKey={apiKey}>
      {justConnected && (
        <s-banner tone="success">
          Shopify connected successfully.
          <s-button href={`https://migration.master/dashboard?shop=${shop}`}>
            Go to dashboard
          </s-button>
        </s-banner>
      )}

      <s-app-nav>
        <s-link href="/app">Connection</s-link>
        <s-link href="/app/additional">Additional page</s-link>
      </s-app-nav>

      <Outlet />
    </AppProvider>
  );
}

export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
