import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useLoaderData } from "react-router";
import { authenticate } from "../shopify.server";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { getCredentialForShop } from "../services/connection/connection.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);

  const credential = await getCredentialForShop(session.shop);

  return {
    shop: session.shop,
    status: credential?.destinationStatus ?? "NOT_CONNECTED",
    connectionId: credential?.connectionId ?? null,
  };
};

export default function Index() {
  const { shop, status, connectionId } = useLoaderData<typeof loader>();

  const connected = status === "CONNECTED";
  const targetUrl = `https://migrationmaster.online/dashboard/${encodeURIComponent(shop)}`;

  return (
    <s-page heading="Migration Master Connection">
      <s-section heading="Connection Status">
        {connected ? (
          <s-banner tone="success">
            Shopify is connected to Migration Master. Content imports are
            authorized.
          </s-banner>
        ) : (
          <s-banner tone="warning">
            Shopify is not connected. Connect this store from your Migration
            Master dashboard.
          </s-banner>
        )}

        <div style={{ marginTop: "20px" }}>
          <s-paragraph>Store: {shop}</s-paragraph>
        </div>

        {connected && connectionId && (
          <>
            <div style={{ marginTop: "12px" }}>
              <s-paragraph>
                Connection ID: <code>{connectionId}</code>
              </s-paragraph>
            </div>
            <div style={{ marginTop: "16px" }}>
              <a
                href={targetUrl}
                target="_top"
                rel="noopener noreferrer"
                style={{
                  display: "inline-block",
                  padding: "12px 24px",
                  backgroundColor: "#008060",
                  color: "#ffffff",
                  borderRadius: "6px",
                  textDecoration: "none",
                  fontWeight: "600",
                  fontSize: "15px",
                  boxShadow: "0 2px 4px rgba(0,0,0,0.1)",
                }}
              >
                Go to Migration Master Dashboard
              </a>
            </div>
          </>
        )}
      </s-section>

      <s-section heading="How it works">
        <s-paragraph>
          When you connect a store from the Migration Master dashboard, a secure
          channel is established automatically. All import requests are
          cryptographically signed and verified by this app — no secrets are
          ever shown to or handled by you.
        </s-paragraph>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
