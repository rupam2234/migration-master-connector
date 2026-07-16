import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { boundary } from "@shopify/shopify-app-react-router/server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);

  const cookieHeader = request.headers.get("cookie") ?? "";

  const connectionId = cookieHeader
    .split("; ")
    .find((cookie) => cookie.startsWith("shopify_connection_id="))
    ?.split("=")[1];

  console.log("AUTH COMPLETE", {
    shop: session.shop,
    sessionId: session.id,
    connectionId,
  });

  return Response.json({
    shop: session.shop,
    sessionId: session.id,
    connectionId,
  });
};

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
