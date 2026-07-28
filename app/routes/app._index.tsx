import { useEffect } from "react";
import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useLoaderData } from "react-router";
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
  const targetUrl = `https://migrationmaster.online/dashboard/${encodeURIComponent(shop)}`;

  useEffect(() => {
    if (connected && typeof window !== "undefined") {
      try {
        if (window.top && window.top !== window) {
          window.top.location.href = targetUrl;
        } else {
          window.location.href = targetUrl;
        }
      } catch (e) {
        window.location.href = targetUrl;
      }
    }
  }, [connected, targetUrl]);

  return (
    <s-page heading="Migration master connection">
      <s-section heading="Connection Status">
        {connected ? (
          <>
            <s-banner tone="success">
              Shopify connected successfully. Redirecting you to Migration Master Dashboard...
            </s-banner>
            <div style={{ marginTop: "16px" }}>
              <s-paragraph>
                If you are not redirected automatically, please click below:
              </s-paragraph>
            </div>
            <div style={{ marginTop: "12px" }}>
              <a
                href={targetUrl}
                target="_top"
                rel="noopener noreferrer"
                style={{
                  display: "inline-block",
                  padding: "10px 20px",
                  backgroundColor: "#008060",
                  color: "#ffffff",
                  borderRadius: "4px",
                  textDecoration: "none",
                  fontWeight: "600",
                  fontSize: "14px",
                }}
              >
                Open Migration Dashboard
              </a>
            </div>
          </>
        ) : (
          <s-banner tone="warning">
            Shopify is not connected. Please refresh to recheck.
          </s-banner>
        )}

        <div style={{ marginTop: "16px" }}>
          <s-paragraph>Store: {shop}</s-paragraph>
        </div>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
