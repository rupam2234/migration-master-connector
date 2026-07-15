import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { redirect } from "react-router";
import { authenticate } from "../shopify.server";
import { boundary } from "@shopify/shopify-app-react-router/server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);

  const url = new URL(request.url);

  const state = url.searchParams.get("state");

  if (!state) {
    throw new Response("Missing state", {
      status: 400,
    });
  }

  const decoded = JSON.parse(Buffer.from(state, "base64url").toString());

  await fetch("https://migrationmaster.online/api/shopify/connected", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-connector-secret": process.env.CONNECTOR_SECRET!,
    },
    body: JSON.stringify({
      userId: decoded.userId,
      shopDomain: session.shop,
      accessToken: session.accessToken,
      scope: session.scope,
    }),
  });

  return redirect(`https://migrationmaster.online/dashboard/${session.shop}`);
};

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
