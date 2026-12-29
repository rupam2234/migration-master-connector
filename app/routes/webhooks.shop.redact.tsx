import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import db from "../db.server";

/**
 * Mandatory compliance webhook — `shop/redact`.
 *
 * 48 hours after the store owner uninstalls the app, Shopify asks the app to
 * delete all data it stores for the store. This deletes the connector-owned
 * rows: store sessions, import jobs (and their items), and the resource
 * mappings keyed by the jobs' connection ids.
 *
 * `authenticate.webhook` verifies the HMAC and returns 401 on a failure.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic } = await authenticate.webhook(request);
  console.log(`Received ${topic} webhook for ${shop}`);

  // Collect the connection ids for the store's jobs before deleting anything:
  // resource mappings are keyed by connection id, and the jobs cascade to
  // their items.
  const jobs = await db.importJob.findMany({
    where: { shop },
    select: { connectionId: true },
  });
  const connectionIds = [...new Set(jobs.map((job) => job.connectionId))];

  if (connectionIds.length > 0) {
    await db.resourceMapping.deleteMany({
      where: { connectionId: { in: connectionIds } },
    });
  }

  await db.importJob.deleteMany({ where: { shop } });
  await db.session.deleteMany({ where: { shop } });

  return new Response(null, { status: 200 });
};
