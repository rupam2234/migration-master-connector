import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import db from "../db.server";

/**
 * Mandatory compliance webhook — `customers/redact`.
 *
 * Store owners can request that a customer's data is deleted. This deletes the
 * personal data this app holds about that customer: the imported customer
 * records (ImportItem payloads) held in the connector's own database. One
 * redaction is per-customer; the jobs and mappings around it stay untouched.
 *
 * `authenticate.webhook` verifies the HMAC and returns 401 on a failure.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { payload, shop, topic } = await authenticate.webhook(request);
  console.log(`Received ${topic} webhook for ${shop}`);

  const body = payload as {
    customer?: { email?: string | null } | null;
  };
  const email = (body?.customer?.email ?? "").trim().toLowerCase();

  if (email) {
    const jobs = await db.importJob.findMany({
      where: { shop },
      select: { id: true },
    });
    const jobIds = jobs.map((job) => job.id);

    if (jobIds.length > 0) {
      const items = await db.importItem.findMany({
        where: { jobId: { in: jobIds } },
        select: { id: true, payload: true },
      });
      const redactIds = items
        .filter((item) => {
          const record = item.payload as Record<string, unknown> | null;
          return typeof record?.email === "string" && record.email.toLowerCase() === email;
        })
        .map((item) => item.id);

      if (redactIds.length > 0) {
        await db.importItem.deleteMany({ where: { id: { in: redactIds } } });
      }
    }
  }

  return new Response(null, { status: 200 });
};
