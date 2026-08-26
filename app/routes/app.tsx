import { type HeadersFunction, type LoaderFunctionArgs } from "react-router";
import {
  data,
  Outlet,
  useLoaderData,
  useRouteError,
} from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { AppProvider } from "@shopify/shopify-app-react-router/react";

import { authenticate } from "../shopify.server";
import {
  markOutboundConnected,
  markReverseConnected,
} from "../services/connection/connection.server";
import { mmConnectCookie } from "../services/connection/connect-cookie.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);

  // Outbound flow: any PENDING data-access row for this shop flips after
  // OAuth (rows are only created by an explicit connect attempt).
  const outboundConnected = await markOutboundConnected(session.shop);

  // Reverse flow: flip ONLY the specific project whose connect was started
  // via /auth/start (intent carried in a short-lived cookie through OAuth).
  // Merely opening the app must never activate an import channel.
  const cookieHeader = request.headers.get("Cookie");
  const pendingConnectionId = await mmConnectCookie.parse(cookieHeader);

  let reverseConnected = false;
  let headers: Record<string, string> | undefined;

  if (typeof pendingConnectionId === "string" && pendingConnectionId) {
    reverseConnected = await markReverseConnected(pendingConnectionId);
    // Consume the cookie either way — one connect attempt, one activation.
    headers = {
      "Set-Cookie": await mmConnectCookie.serialize("", { maxAge: 0 }),
    };
  }

  // NOTE: headers MUST ride on a DataWithResponseInit (`data(...)`) for
  // React Router to emit them; returning them as plain object keys sends
  // them nowhere (previous bug — the intent cookie was never cleared).
  return headers
    ? data(
        {
          apiKey: process.env.SHOPIFY_API_KEY || "",
          justConnected: outboundConnected || reverseConnected,
          shop: session.shop,
        },
        { headers },
      )
    : {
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
