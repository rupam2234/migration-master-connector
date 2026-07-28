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

  return (
    <s-page heading="Migration Master Connection">
      <s-section heading="Connection Status">
        {connected ? (
          <>
            <s-banner tone="success">
              Shopify is connected successfully.
            </s-banner>
            <div style={{ marginTop: "16px" }}>
              <s-paragraph>
                Click below to open your Migration Master Dashboard:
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
        ) : (
          <s-banner tone="warning">
            Shopify is not connected. Please refresh to recheck.
          </s-banner>
        )}

        <div style={{ marginTop: "20px" }}>
          <s-paragraph>Store: {shop}</s-paragraph>
        </div>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
