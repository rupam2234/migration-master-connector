import type { LoaderFunctionArgs } from "react-router";
import { unauthenticated } from "../shopify.server";
import { mmErrorResponse, verifyMmRequest } from "../services/auth/verify-mm-request.server";

const QUERY = `#graphql
query ImportLocations($first: Int!, $after: String) {
  locations(first: $first, after: $after) {
    nodes { id name isActive address { formatted } }
    pageInfo { hasNextPage endCursor }
  }
}`;

export async function loader({ request }: LoaderFunctionArgs) {
  const verification = await verifyMmRequest(request);
  if (!verification.ok) return mmErrorResponse(verification);
  const url = new URL(request.url);
  const first = Math.min(100, Math.max(1, Number(url.searchParams.get("first")) || 50));
  const after = url.searchParams.get("after");
  try {
    const { admin } = await unauthenticated.admin(verification.connection.shopDomain);
    const response = await admin.graphql(QUERY, { variables: { first, after } });
    const json = await response.json() as { data?: { locations?: { nodes: Array<{ id: string; name: string; isActive: boolean; address?: { formatted?: string[] } | null }>; pageInfo: { hasNextPage: boolean; endCursor: string | null } } }; errors?: Array<{ message: string }> };
    if (json.errors?.length || !json.data?.locations) {
      const message = json.errors?.[0]?.message ?? "Unable to load Shopify locations";
      console.error("Shopify locations GraphQL error", {
        shop: verification.connection.shopDomain,
        errors: json.errors ?? [],
        hasLocations: Boolean(json.data?.locations),
      });
      return new Response(JSON.stringify({ error: { code: "SHOPIFY_LOCATIONS_FAILED", message } }), { status: 502, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ locations: json.data.locations.nodes.map((location) => ({ ...location, address: location.address?.formatted ?? null })), hasNextPage: json.data.locations.pageInfo.hasNextPage, endCursor: json.data.locations.pageInfo.endCursor }), { headers: { "Content-Type": "application/json", "Cache-Control": "private, max-age=300" } });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to load Shopify locations";
    console.error("Shopify locations request error", { shop: verification.connection.shopDomain, message });
    return new Response(JSON.stringify({ error: { code: "SHOPIFY_LOCATIONS_FAILED", message } }), { status: 502, headers: { "Content-Type": "application/json" } });
  }
}
