import {
  handleOf,
  nodeExists,
  shopifyGraphql,
  text,
  userErrorMessage,
} from "../writer-shared";
import type {
  ImportResolution,
  ImportWriteContext,
  ImportWriteResult,
  ResourceWriter,
} from "../resource-writer";

/**
 * WordPress categories → Shopify collections.
 *
 * A category has no variants and no gallery of its own, so this is the smallest
 * complete writer in the set: one mutation, one stage, nothing to reconcile.
 *
 * Collections are matched by handle before creating. A storefront that already
 * has a "Shoes" collection must join it rather than produce "shoes-2" on every
 * import, and the same lookup is what makes a re-import idempotent.
 */
const COLLECTION_BY_HANDLE = `#graphql
  query WriterCollectionByHandle($handle: String!) {
    collectionByHandle(handle: $handle) { id }
  }`;

const COLLECTION_CREATE = `#graphql
  mutation WriterCollectionCreate($collection: CollectionCreateInput!) {
    collectionCreate(collection: $collection) {
      collection { id handle }
      userErrors { field message }
    }
  }`;

const COLLECTION_UPDATE = `#graphql
  mutation WriterCollectionUpdate($collection: CollectionUpdateInput!) {
    collectionUpdate(collection: $collection) {
      collection { id handle }
      userErrors { field message }
    }
  }`;

/** Shape shared by the collectionCreate and collectionUpdate payloads. */
type CollectionResult = {
  collection?: { id: string; handle?: string } | null;
  userErrors?: Array<{ field?: string[] | null; message?: string }> | null;
};

/** Shopify flattens hierarchy; a child category keeps its ancestry in the title. */
function collectionTitle(payload: Record<string, unknown>): string {
  return text(payload.title) || text(payload.name) || handleOf(payload);
}

/**
 * The shared fields of the create and update inputs. They are separate types in
 * the Admin API, so the common part is built once and spread into each.
 */
function collectionFields(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  return {
    title: collectionTitle(payload),
    handle: handleOf(payload) || undefined,
    // A collection body is `descriptionHtml`; the source calls it `bodyHtml`.
    descriptionHtml: text(payload.bodyHtml) || undefined,
  };
}

export const collectionWriter: ResourceWriter = {
  resource: "collections",
  stages: ["COLLECTION", "DONE"],

  async resolve({ admin, item, findMapping }): Promise<ImportResolution> {
    const payload = item.payload as Record<string, unknown>;
    if (!handleOf(payload) && !collectionTitle(payload))
      throw new Error("Category has neither a handle nor a title");

    // A stored mapping only proves we wrote this category once. If the merchant
    // has since deleted the collection, the id no longer resolves and this has
    // to be a create — reporting "already imported" for a deleted collection
    // would silently drop the category for good.
    const mapped = await findMapping();
    if (mapped && (await nodeExists(admin, mapped)))
      return { action: "write", existingId: mapped, created: false };
    return { action: "write", existingId: null, created: true };
  },

  async write(context, existingId): Promise<ImportWriteResult> {
    const { admin, item, recordMapping, setStage } = context;
    await setStage("COLLECTION");

    // A handle is the only identifier we control on the Shopify side, so it is
    // how an existing collection is found. A mapping is preferred, but a
    // category imported before this writer existed still matches on its handle.
    let targetId = existingId;
    if (!targetId) {
      const handle = handleOf(context.payload);
      if (handle) {
        const { json } = await shopifyGraphql(admin, COLLECTION_BY_HANDLE, {
          handle,
        });
        const body = json as {
          data?: { collectionByHandle?: { id: string } | null };
          errors?: Array<{ message?: string }>;
        };
        if (body.errors?.length)
          throw new Error(
            body.errors[0]?.message ?? "Unable to look up the collection",
          );
        targetId = body.data?.collectionByHandle?.id ?? null;
      }
    }

    const fields = collectionFields(context.payload);
    const isUpdate = Boolean(targetId);
    const { json } = await shopifyGraphql(
      admin,
      isUpdate ? COLLECTION_UPDATE : COLLECTION_CREATE,
      { collection: isUpdate ? { ...fields, id: targetId } : fields },
    );
    const body = json as {
      data?: {
        collectionCreate?: CollectionResult;
        collectionUpdate?: CollectionResult;
      };
      errors?: Array<{ message?: string }>;
    };
    const result = body.data?.collectionCreate ?? body.data?.collectionUpdate;
    const errors = userErrorMessage(result?.userErrors);
    if (body.errors?.length || errors || !result?.collection?.id)
      throw new Error(
        errors || body.errors?.[0]?.message || "Shopify did not return a collection",
      );

    await recordMapping(item.externalId, result.collection.id, true);
    await setStage("DONE");
    return {
      shopifyId: result.collection.id,
      created: !isUpdate,
      complete: true,
      warning: null,
    };
  },
};

export default collectionWriter;
