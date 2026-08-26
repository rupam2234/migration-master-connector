import { type HeadersFunction, type LoaderFunctionArgs } from "react-router";
import { Outlet, useLoaderData, useRouteError } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { AppProvider } from "@shopify/shopify-app-react-router/react";

import { authenticate } from "../shopify.server";
import {
  markOutboundConnected,
  markReverseConnected,
} from "../services/connection/connection.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);

  // The merchant has completed Shopify OAuth and loaded the embedded app.
  // Flip any PENDING rows for this shop in both flows:
  //   - outbound data access (shopify_connections)
  //   - reverse imports (migration_connections.destination_*)
  const [outboundConnected, reverseConnected] = await Promise.all([
    markOutboundConnected(session.shop),
    markReverseConnected(session.shop),
  ]);

  return {
    apiKey: process.env.SHOPIFY_API_KEY || "",
    justConnected: outboundConnected || reverseConnected,
    shop: session.shop,
  };
};

export default function App() {
  const { apiKey } = useLoaderData<typeof loader>();

  return (
    <AppProvider embedded apiKey={apiKey}>
      <s-app-nav>
        <s-link href="/app">Connection</s-link>
        <s-link href="https://migrationmaster.online/blog" target="_top">
          Resources
        </s-link>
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
