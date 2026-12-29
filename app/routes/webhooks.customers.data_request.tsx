import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";

/**
 * Mandatory compliance webhook — `customers/data_request`.
 *
 * Shopify asks the app to hand the customer's stored data over to the store
 * owner on request. The app's answer is a 200 acknowledgment only: the data
 * itself is sent to the store owner out-of-band by the SaaS, never in the
 * webhook response — echoing PII back in the response would leak it to anyone
 * who can observe the call.
 *
 * `authenticate.webhook` verifies the HMAC and returns 401 on a failure, as
 * the compliance requirements demand.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic } = await authenticate.webhook(request);
  console.log(`Received ${topic} webhook for ${shop}`);

  return new Response(null, { status: 200 });
};
