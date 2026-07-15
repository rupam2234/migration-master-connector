import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { redirect } from "react-router";
import { authenticate } from "../shopify.server";
import { boundary } from "@shopify/shopify-app-react-router/server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  try {
    console.log("OAuth callback started");

    const { session } = await authenticate.admin(request);
    console.log("Authenticated:", session.shop);

    const url = new URL(request.url);
    const state = url.searchParams.get("state");

    console.log("State:", state);

    if (!state) {
      throw new Error("Missing state");
    }

    const decoded = JSON.parse(Buffer.from(state, "base64url").toString());

    console.log("Decoded:", decoded);

    const response = await fetch(
      "https://migrationmaster.online/api/shopify/connected",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-connector-secret": process.env.CONNECTOR_SECRET ?? "",
        },
        body: JSON.stringify({
          userId: decoded.userId,
          shopDomain: session.shop,
          accessToken: session.accessToken,
          scope: session.scope,
        }),
      },
    );

    console.log("SaaS status:", response.status);
    console.log("SaaS body:", await response.text());

    return redirect(`https://migrationmaster.online/dashboard/${session.shop}`);
  } catch (err) {
    console.error("OAuth callback failed:", err);
    throw err;
  }
};

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
