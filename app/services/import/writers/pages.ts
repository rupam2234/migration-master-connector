import { handleOf, nodeExists, shopifyGraphql, text, userErrorMessage } from "../writer-shared";
import type {
  ImportResolution,
  ImportWriteContext,
  ImportWriteResult,
  ResourceWriter,
} from "../resource-writer";

/**
 * WordPress pages → Shopify online-store pages.
 *
 * Pages carry no variants and no gallery, so this is a single create-or-update.
 * The body is the one field that needs care: WordPress stores rendered HTML
 * including absolute links to the old site, and Shopify renders it as-is. Those
 * links are rewritten at export time (the SaaS owns the URL mapping); this
 * writer only has to hand the HTML over without mangling it.
 */
const PAGE_BY_HANDLE = `#graphql
  query WriterPageByHandle($query: String!) {
    pages(first: 1, query: $query) {
      nodes { id handle }
    }
  }`;

const PAGE_CREATE = `#graphql
  mutation WriterPageCreate($page: PageCreateInput!) {
    pageCreate(page: $page) {
      page { id handle }
      userErrors { field message }
    }
  }`;

const PAGE_UPDATE = `#graphql
  mutation WriterPageUpdate($id: ID!, $page: PageUpdateInput!) {
    pageUpdate(id: $id, page: $page) {
      page { id handle }
      userErrors { field message }
    }
  }`;

type PageResult = {
  page?: { id: string; handle?: string } | null;
  userErrors?: Array<{ field?: string[] | null; message?: string }> | null;
};

function pageTitle(payload: Record<string, unknown>): string {
  return text(payload.title) || text(payload.name) || handleOf(payload);
}

export const pageWriter: ResourceWriter = {
  resource: "pages",
  stages: ["PAGE", "DONE"],

  async resolve({ admin, item, findMapping }): Promise<ImportResolution> {
    const payload = item.payload as Record<string, unknown>;
    if (!pageTitle(payload)) throw new Error("Page has no title");

    const mapped = await findMapping();
    if (mapped && (await nodeExists(admin, mapped)))
      return { action: "write", existingId: mapped, created: false };
    return { action: "write", existingId: null, created: true };
  },

  async write(context, existingId): Promise<ImportWriteResult> {
    const { admin, item, payload, recordMapping, setStage } = context;
    await setStage("PAGE");

    let targetId = existingId;
    if (!targetId) {
      const handle = handleOf(payload);
      if (handle) {
        // Shopify exposes no pageByHandle, so the handle is matched through the
        // store search instead. The returned handle is compared exactly, because
        // the search is a fuzzy match and would otherwise let a partial hit
        // silently overwrite an unrelated page.
        const { json } = await shopifyGraphql(admin, PAGE_BY_HANDLE, {
          query: `handle:${handle}`,
        });
        const body = json as {
          data?: { pages?: { nodes?: Array<{ id: string; handle?: string }> } };
          errors?: Array<{ message?: string }>;
        };
        if (body.errors?.length)
          throw new Error(body.errors[0]?.message ?? "Unable to look up the page");
        const match = (body.data?.pages?.nodes ?? []).find(
          (node) => node.handle === handle,
        );
        targetId = match?.id ?? null;
      }
    }

    const fields = {
      title: pageTitle(payload),
      handle: handleOf(payload) || undefined,
      // `body` is the field name; the source calls it `bodyHtml`/`content`.
      body: text(payload.bodyHtml) || text(payload.content) || undefined,
      isPublished: payload.published !== false,
    };
    const isUpdate = Boolean(targetId);
    const { json } = await shopifyGraphql(
      admin,
      isUpdate ? PAGE_UPDATE : PAGE_CREATE,
      isUpdate ? { id: targetId, page: fields } : { page: fields },
    );
    const body = json as {
      data?: { pageCreate?: PageResult; pageUpdate?: PageResult };
      errors?: Array<{ message?: string }>;
    };
    const result = body.data?.pageCreate ?? body.data?.pageUpdate;
    const errors = userErrorMessage(result?.userErrors);
    if (body.errors?.length || errors || !result?.page?.id)
      throw new Error(errors || body.errors?.[0]?.message || "Shopify did not return a page");

    await recordMapping(item.externalId, result.page.id, true);
    await setStage("DONE");
    return { shopifyId: result.page.id, created: !isUpdate, complete: true, warning: null };
  },
};

export default pageWriter;
