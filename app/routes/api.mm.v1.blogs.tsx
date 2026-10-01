import type { LoaderFunctionArgs } from "react-router";
import { unauthenticated } from "../shopify.server";
import { mmErrorResponse, verifyMmRequest } from "../services/auth/verify-mm-request.server";

const QUERY = `#graphql
  query MmBlogs($first: Int!) {
    blogs(first: $first) {
      nodes { id title handle }
    }
  }`;

/**
 * The store's blogs.
 *
 * Articles must belong to a blog and Shopify offers no default, so the SaaS
 * asks for this list and lets the merchant choose rather than guessing which of
 * their blogs should receive the posts.
 */
export async function loader({ request }: LoaderFunctionArgs) {
  const verification = await verifyMmRequest(request);
  if (!verification.ok) return mmErrorResponse(verification);
  const url = new URL(request.url);
  const first = Math.min(100, Math.max(1, Number(url.searchParams.get("first")) || 50));
  try {
    const { admin } = await unauthenticated.admin(verification.connection.shopDomain);
    const response = await admin.graphql(QUERY, { variables: { first } });
    const json = (await response.json()) as {
      data?: { blogs?: { nodes: Array<{ id: string; title: string; handle: string }> } };
      errors?: Array<{ message: string }>;
    };
    if (json.errors?.length || !json.data?.blogs) {
      const message = json.errors?.[0]?.message ?? "Unable to load Shopify blogs";
      console.error("Shopify blogs GraphQL error", {
        shop: verification.connection.shopDomain,
        errors: json.errors ?? [],
      });
      return new Response(JSON.stringify({ error: { code: "SHOPIFY_BLOGS_FAILED", message } }), { status: 502, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ blogs: json.data.blogs.nodes }), {
      headers: { "Content-Type": "application/json", "Cache-Control": "private, max-age=300" },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to load Shopify blogs";
    console.error("Shopify blogs request error", { shop: verification.connection.shopDomain, message });
    return new Response(JSON.stringify({ error: { code: "SHOPIFY_BLOGS_FAILED", message } }), { status: 502, headers: { "Content-Type": "application/json" } });
  }
}
