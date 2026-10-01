import { nodeExists, shopifyGraphql, text, userErrorMessage } from "../writer-shared";
import type {
  ImportResolution,
  ImportWriteContext,
  ImportWriteResult,
  ResourceWriter,
} from "../resource-writer";

/**
 * WooCommerce orders → Shopify draft orders.
 *
 * ### What this cannot do
 *
 * Shopify's Admin API has no way to create a *historical* order. No mutation
 * accepts an original order date or a gateway that actually settled the money.
 * The documented workaround is to create a draft order and complete it, which is
 * what this does — but the consequences belong in the code, not buried:
 *
 *  - the order is stamped with the import time, not when it was placed;
 *  - no transaction is recorded against the original gateway;
 *  - inventory is decremented, so stock and fulfilment reports reflect the
 *    import date.
 *
 * That is acceptable for record-keeping and analytics continuity. It is not a
 * faithful order-history reconstruction, and the SaaS must not imply otherwise.
 *
 * Line items use `originalUnitPrice`, so an order imports at the price actually
 * charged rather than today's catalogue price.
 *
 * Requires `write_draftorders`.
 */
const DRAFT_ORDER_CREATE = `#graphql
  mutation WriterDraftOrderCreate($input: DraftOrderInput!) {
    draftOrderCreate(input: $input) {
      draftOrder { id name }
      userErrors { field message }
    }
  }`;

const DRAFT_ORDER_COMPLETE = `#graphql
  mutation WriterDraftOrderComplete($id: ID!, $sourceName: String) {
    draftOrderComplete(id: $id, sourceName: $sourceName) {
      draftOrder { id }
      userErrors { field message }
    }
  }`;

type DraftOrderResult = {
  draftOrder?: { id: string; name?: string } | null;
  userErrors?: Array<{ field?: string[] | null; message?: string }> | null;
};

/** Woo sends a two-letter country code; Shopify wants the enum name. */
function countryCode(value: unknown): string | undefined {
  const raw = text(value).toUpperCase();
  return /^[A-Z]{2}$/.test(raw) ? raw : undefined;
}

function address(value: unknown) {
  const source = (value ?? {}) as Record<string, unknown>;
  const built = {
    firstName: text(source.firstName) || undefined,
    lastName: text(source.lastName) || undefined,
    address1: text(source.address1) || undefined,
    address2: text(source.address2) || undefined,
    city: text(source.city) || undefined,
    provinceCode: text(source.state) || text(source.province) || undefined,
    zip: text(source.postalCode) || text(source.zip) || undefined,
    countryCode: countryCode(source.country ?? source.countryCode),
    phone: text(source.phone) || undefined,
  };
  // Shopify rejects an address with no usable content.
  return Object.values(built).some(Boolean) ? built : undefined;
}


function lineItems(payload: Record<string, unknown>) {
  const items = Array.isArray(payload.lineItems) ? payload.lineItems : [];
  return items
    .map((entry) => {
      const line = (entry ?? {}) as Record<string, unknown>;
      const title = text(line.name) || text(line.title);
      const quantity = Number(line.quantity) || 1;
      // A line needs a price as well as a title. Woo omits price on some
      // custom line items, and those cannot be reconstructed.
      const price = Number(line.price ?? line.subtotal);
      if (!title || !Number.isFinite(price)) return null;
      return {
        title,
        quantity,
        originalUnitPriceWithCurrency: { amount: price.toFixed(2) },
        sku: text(line.sku) || undefined,
        taxable: line.taxable !== false,
        requiresShipping: line.requiresShipping !== false,
      };
    })
    .filter((line): line is NonNullable<typeof line> => line !== null);
}

export const orderWriter: ResourceWriter = {
  resource: "orders",
  stages: ["ORDER", "DONE"],

  async resolve({ admin, item, findMapping }): Promise<ImportResolution> {
    const payload = item.payload as Record<string, unknown>;
    if (!lineItems(payload).length)
      throw new Error("Order has no line items with a usable title and price");

    // A mapping is enough here: a draft order is created and completed in one
    // pass, so there is no partially-written state to re-verify.
    const mapped = await findMapping();
    if (mapped && (await nodeExists(admin, mapped)))
      return { action: "write", existingId: mapped, created: false };
    return { action: "write", existingId: null, created: true };
  },

  async write(context, existingId): Promise<ImportWriteResult> {
    const { admin, item, payload, recordMapping, setStage } = context;
    await setStage("ORDER");

    const items = lineItems(payload);
    if (!items.length)
      throw new Error("Order has no line items with a usable title and price");

    let orderId = existingId;

    if (!orderId) {
      const { json } = await shopifyGraphql(admin, DRAFT_ORDER_CREATE, {
        input: {
          lineItems: items,
          email: text(payload.email) || undefined,
          note: text(payload.note) || undefined,
          // An imported historical order must not appear in the customer's order
          // history, so the draft stays hidden.
          visibleToCustomer: false,
          billingAddress: address(payload.billing),
          shippingAddress: address(payload.shipping),
          tags: Array.isArray(payload.tags)
            ? payload.tags.map((tag) => text(tag)).filter(Boolean).join(", ")
            : undefined,
          // The original order date cannot be set on a draft, so it is recorded
          // as an attribute rather than silently lost.
          customAttributes: payload.date
            ? [{ key: "Original order date", value: text(payload.date) }]
            : undefined,
        },
      });
      const body = json as {
        data?: { draftOrderCreate?: DraftOrderResult };
        errors?: Array<{ message?: string }>;
      };
      const result = body.data?.draftOrderCreate;
      const errors = userErrorMessage(result?.userErrors);
      if (body.errors?.length || errors || !result?.draftOrder?.id)
        throw new Error(
          errors || body.errors?.[0]?.message || "Shopify did not return an order",
        );
      orderId = result.draftOrder.id;
    }

    // A draft order is not an order until it is completed. Skipping this would
    // leave a pile of invisible drafts in the merchant's admin.
    const { json } = await shopifyGraphql(admin, DRAFT_ORDER_COMPLETE, {
      id: orderId,
      sourceName: "migration_master_import",
    });
    const body = json as {
      data?: { draftOrderComplete?: DraftOrderResult };
      errors?: Array<{ message?: string }>;
    };
    const result = body.data?.draftOrderComplete;
    const completeErrors = userErrorMessage(result?.userErrors);
    if (body.errors?.length || completeErrors)
      throw new Error(
        completeErrors ||
          body.errors?.[0]?.message ||
          "Shopify could not complete the draft order",
      );

    await recordMapping(item.externalId, orderId, true);
    await setStage("DONE");
    return {
      shopifyId: orderId,
      created: !existingId,
      complete: true,
      warning: null,
    };
  },
};

export default orderWriter;

