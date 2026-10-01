import { nodeExists, shopifyGraphql, text, userErrorMessage } from "../writer-shared";
import type {
  ImportResolution,
  ImportWriteContext,
  ImportWriteResult,
  ResourceWriter,
} from "../resource-writer";

/**
 * WooCommerce coupons → Shopify basic discount codes.
 *
 * Matched on the code itself, which is the merchant's own identifier and the
 * only thing a customer ever sees. A code that already exists is updated in
 * place rather than duplicated, since two codes differing only by suffix are
 * indistinguishable to a shopper and confusing to administer.
 *
 * A discount with no usable value is rejected rather than written with an empty
 * `customerGets`, which Shopify accepts and then silently never applies.
 *
 * Requires `write_discounts`.
 */
// The code is the lookup key itself, so only the node id comes back. The code is
// not a field on DiscountCodeNode, and on DiscountCodeBasic it sits behind a
// `codes` connection rather than as a plain field.
const DISCOUNT_BY_CODE = `#graphql
  query WriterDiscountByCode($code: String!) {
    codeDiscountNodeByCode(code: $code) { id }
  }`;

const DISCOUNT_CREATE = `#graphql
  mutation WriterDiscountCreate($basicCodeDiscount: DiscountCodeBasicInput!) {
    discountCodeBasicCreate(basicCodeDiscount: $basicCodeDiscount) {
      codeDiscountNode { id }
      userErrors { field message }
    }
  }`;

const DISCOUNT_UPDATE = `#graphql
  mutation WriterDiscountUpdate($id: ID!, $basicCodeDiscount: DiscountCodeBasicInput!) {
    discountCodeBasicUpdate(id: $id, basicCodeDiscount: $basicCodeDiscount) {
      codeDiscountNode { id }
      userErrors { field message }
    }
  }`;

type DiscountResult = {
  codeDiscountNode?: { id: string } | null;
  userErrors?: Array<{ field?: string[] | null; message?: string }> | null;
};

/** Woo stores coupons as a string: `"25"`, `"25%"` or a fixed `"10"`. */
function couponValue(payload: Record<string, unknown>) {
  const raw = text(payload.amount ?? payload.discount);
  if (!raw) return null;
  const isPercent = raw.endsWith("%");
  const number = Number(isPercent ? raw.slice(0, -1) : raw);
  if (!Number.isFinite(number) || number <= 0) return null;
  // Shopify caps a percentage discount at 100.
  if (isPercent) {
    return { percentage: Math.min(100, number) };
  }
  return { discountAmount: { amount: number } };
}

function isoDate(value: unknown): string | undefined {
  const raw = text(value);
  if (!raw) return undefined;
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

export const couponWriter: ResourceWriter = {
  resource: "coupons",
  stages: ["DISCOUNT", "DONE"],

  async resolve({ admin, item, findMapping }): Promise<ImportResolution> {
    const payload = item.payload as Record<string, unknown>;
    if (!text(payload.code)) throw new Error("Coupon has no code");
    if (!couponValue(payload)) throw new Error("Coupon has no usable discount value");

    const mapped = await findMapping();
    if (mapped && (await nodeExists(admin, mapped)))
      return { action: "write", existingId: mapped, created: false };

    const code = text(payload.code);
    // An exact code lookup, so no fuzzy match has to be filtered afterwards.
    const { json } = await shopifyGraphql(admin, DISCOUNT_BY_CODE, { code });
    const body = json as {
      data?: { codeDiscountNodeByCode?: { id: string } | null };
      errors?: Array<{ message?: string }>;
    };
    if (body.errors?.length)
      throw new Error(
        body.errors[0]?.message ?? "Unable to look up the discount code",
      );
    const existing = body.data?.codeDiscountNodeByCode?.id ?? null;
    return { action: "write", existingId: existing, created: !existing };
  },

  async write(context, existingId): Promise<ImportWriteResult> {
    const { admin, item, payload, recordMapping, setStage } = context;
    await setStage("DISCOUNT");

    const value = couponValue(payload);
    if (!value) throw new Error("Coupon has no usable discount value");

    const input = {
      code: text(payload.code),
      title: text(payload.title) || text(payload.code),
      startsAt: isoDate(payload.startDate) || undefined,
      endsAt: isoDate(payload.expirationDate) || undefined,
      usageLimit: Number(payload.usageLimit) > 0 ? Number(payload.usageLimit) : undefined,
      appliesOncePerCustomer: payload.perUserLimit === true,
      customerGets: {
        value,
        items: { all: true },
        appliesOnOneTimePurchase: true,
      },
    };
    const isUpdate = Boolean(existingId);
    const { json } = await shopifyGraphql(
      admin,
      isUpdate ? DISCOUNT_UPDATE : DISCOUNT_CREATE,
      isUpdate ? { id: existingId, basicCodeDiscount: input } : { basicCodeDiscount: input },
    );
    const body = json as {
      data?: { discountCodeBasicCreate?: DiscountResult; discountCodeBasicUpdate?: DiscountResult };
      errors?: Array<{ message?: string }>;
    };
    const result =
      body.data?.discountCodeBasicCreate ?? body.data?.discountCodeBasicUpdate;
    const errors = userErrorMessage(result?.userErrors);
    if (body.errors?.length || errors || !result?.codeDiscountNode?.id)
      throw new Error(
        errors || body.errors?.[0]?.message || "Shopify did not return a discount code",
      );

    await recordMapping(item.externalId, result.codeDiscountNode.id, true);
    await setStage("DONE");
    return {
      shopifyId: result.codeDiscountNode.id,
      created: !isUpdate,
      complete: true,
      warning: null,
    };
  },
};

export default couponWriter;
