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
    <Form method="post" action="/auth/login">
      <input type="hidden" name="shop" value={shop} />
      <input type="hidden" name="state" value={state} />

      <button type="submit">Continue to Shopify</button>
    </Form>
  );
}
