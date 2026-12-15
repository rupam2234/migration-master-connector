import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import db from "../db.server";

/**
 * Keeps `Session.scope` current when a merchant changes what the app may do.
 *
 * Without this webhook the stored scope is frozen at whatever was granted
 * when the app was installed. The dashboard then cannot tell a store that
 * still needs to approve a new scope from one that has already approved it,
 * and the import fails with "Not authorized" for a reason nobody can see.
 *
 * Shopify sends the new grant as `current` (an array of scope handles) and
 * the previous one as `previous`.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { payload, session, topic, shop } = await authenticate.webhook(request);
  console.log(`Received ${topic} webhook for ${shop}`);

  const current = payload.current as string[] | undefined;
  const scope = Array.isArray(current) ? current.join(",") : null;

  if (session && scope) {
    await db.session.update({
      where: {
        id: session.id,
      },
      data: {
        scope,
      },
    });
  }
  return new Response();
};
