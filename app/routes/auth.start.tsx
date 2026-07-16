import type { LoaderFunctionArgs } from "react-router";
import { redirect } from "react-router";

export async function loader({ request }: LoaderFunctionArgs) {
  const url = new URL(request.url);

  const shop = url.searchParams.get("shop");
  const connectionId = url.searchParams.get("connectionId");

  if (!shop) {
    throw new Response("Missing shop domain", {
      status: 400,
    });
  }

  if (!connectionId) {
    throw new Response("Missing connection id", {
      status: 400,
    });
  }

  const response = redirect(`/auth/login?shop=${encodeURIComponent(shop)}`);

  response.headers.append(
    "Set-Cookie",
    `shopify_connection_id=${connectionId}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600`,
  );

  return response;
}
