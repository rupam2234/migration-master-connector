import { AppProvider } from "@shopify/shopify-app-react-router/react";
import type { LoaderFunctionArgs } from "react-router";
import { Form, useLoaderData } from "react-router";

export async function loader({ request }: LoaderFunctionArgs) {
  const url = new URL(request.url);

  const shop = url.searchParams.get("shop");
  const state = url.searchParams.get("state");

  if (!shop) {
    throw new Response("Missing shop domain", {
      status: 400,
    });
  }

  if (!state) {
    throw new Response("Missing state", {
      status: 400,
    });
  }

  return {
    shop,
    state,
  };
}

export default function AuthStart() {
  const { shop, state } = useLoaderData<typeof loader>();

  return (
    <AppProvider embedded={false}>
      <s-page heading="Connect Shopify Store">
        <s-section>
          <div
            style={{
              maxWidth: "420px",
              margin: "40px auto",
              textAlign: "center",
            }}
          >
            <s-heading>Connect your Shopify store</s-heading>

            <s-paragraph>
              You will be redirected to Shopify to securely approve access for
              Migration Master.
            </s-paragraph>

            <div style={{ marginTop: "24px" }}>
              <Form method="post" action="/auth/login">
                <input type="hidden" name="shop" value={shop} />
                <input type="hidden" name="state" value={state} />

                <s-button type="submit" variant="primary">
                  Continue to Shopify
                </s-button>
              </Form>
            </div>

            <div
              style={{
                marginTop: "20px",
                opacity: 0.7,
              }}
            >
              <s-paragraph>
                🔒 Shopify manages authentication securely. Your credentials are
                never shared with Migration Master.
              </s-paragraph>
            </div>
          </div>
        </s-section>
      </s-page>
    </AppProvider>
  );
}
