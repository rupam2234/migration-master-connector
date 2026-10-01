import { nodeExists, shopifyGraphql, text, userErrorMessage } from "../writer-shared";
import type {
  ImportResolution,
  ImportWriteContext,
  ImportWriteResult,
  ResourceWriter,
} from "../resource-writer";

/**
 * WooCommerce customers → Shopify customers.
 *
 * Customers are matched by email, not by a handle: there is no slug to control,
 * and the email is what makes a re-import join an existing customer instead of
 * creating a duplicate. A store may legitimately hold two customers with the
 * same address in WooCommerce, so the source id is checked first and the email
 * is only the fallback.
 *
 * Addresses are not written. Shopify attaches addresses through their own
 * mutations and a malformed one fails the whole customer, so address import is
 * deliberately out of scope here rather than half-done.
 *
 * Requires `write_customers`. It also handles PII, which is why App Store
 * distribution additionally needs Shopify's Protected Customer Data review.
 */
const CUSTOMER_BY_EMAIL = `#graphql
  query WriterCustomerByEmail($query: String!) {
    customers(first: 1, query: $query) {
      nodes { id email }
    }
  }`;

const CUSTOMER_CREATE = `#graphql
  mutation WriterCustomerCreate($input: CustomerInput!) {
    customerCreate(input: $input) {
      customer { id email }
      userErrors { field message }
    }
  }`;

const CUSTOMER_UPDATE = `#graphql
  mutation WriterCustomerUpdate($input: CustomerInput!) {
    customerUpdate(input: $input) {
      customer { id email }
      userErrors { field message }
    }
  }`;

type CustomerResult = {
  customer?: { id: string; email?: string } | null;
  userErrors?: Array<{ field?: string[] | null; message?: string }> | null;
};

function customerEmail(payload: Record<string, unknown>): string {
  return text(payload.email).toLowerCase();
}

export const customerWriter: ResourceWriter = {
  resource: "customers",
  stages: ["CUSTOMER", "DONE"],

  async resolve({ admin, item, findMapping }): Promise<ImportResolution> {
    const payload = item.payload as Record<string, unknown>;
    // Shopify rejects a customer with no address, and an imported account with a
    // placeholder email would be a real, contactable record on the store.
    if (!customerEmail(payload)) throw new Error("Customer has no email address");

    const mapped = await findMapping();
    if (mapped && (await nodeExists(admin, mapped)))
      return { action: "write", existingId: mapped, created: false };

    const email = customerEmail(payload);
    const { json } = await shopifyGraphql(admin, CUSTOMER_BY_EMAIL, {
      query: `email:${email}`,
    });
    const body = json as {
      data?: { customers?: { nodes?: Array<{ id: string; email?: string }> } };
      errors?: Array<{ message?: string }>;
    };
    if (body.errors?.length)
      throw new Error(body.errors[0]?.message ?? "Unable to look up the customer");
    // Compared exactly: the query is a fuzzy search.
    const match = (body.data?.customers?.nodes ?? []).find(
      (node) => (node.email ?? "").toLowerCase() === email,
    );
    return { action: "write", existingId: match?.id ?? null, created: !match };
  },

  async write(context, existingId): Promise<ImportWriteResult> {
    const { admin, item, payload, recordMapping, setStage } = context;
    await setStage("CUSTOMER");

    const email = customerEmail(payload);
    const fields = {
      email,
      firstName: text(payload.firstName) || undefined,
      lastName: text(payload.lastName) || undefined,
      phone: text(payload.phone) || undefined,
      note: text(payload.note) || undefined,
      // Tax exemption is per-customer in Woo and a single flag in Shopify.
      taxExempt: payload.taxExempt === true,
    };
    const isUpdate = Boolean(existingId);
    const { json } = await shopifyGraphql(
      admin,
      isUpdate ? CUSTOMER_UPDATE : CUSTOMER_CREATE,
      // customerUpdate takes the same CustomerInput; `id` selects the target.
      { input: isUpdate ? { ...fields, id: existingId } : fields },
    );
    const body = json as {
      data?: { customerCreate?: CustomerResult; customerUpdate?: CustomerResult };
      errors?: Array<{ message?: string }>;
    };
    const result = body.data?.customerCreate ?? body.data?.customerUpdate;
    const errors = userErrorMessage(result?.userErrors);
    if (body.errors?.length || errors || !result?.customer?.id)
      throw new Error(
        errors || body.errors?.[0]?.message || "Shopify did not return a customer",
      );

    await recordMapping(item.externalId, result.customer.id, true);
    await setStage("DONE");
    return {
      shopifyId: result.customer.id,
      created: !isUpdate,
      complete: true,
      warning: null,
    };
  },
};

export default customerWriter;
