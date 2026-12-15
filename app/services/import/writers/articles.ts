import {
  createRedirect,
  handleOf,
  nodeExists,
  redirectSourcePath,
  shopifyGraphql,
  text,
  userErrorMessage,
} from "../writer-shared";
import type {
  AdminClient,
  ImportResolution,
  ImportWriteContext,
  ImportWriteResult,
  ResourceWriter,
} from "../resource-writer";

/**
 * WordPress posts → Shopify articles.
 *
 * Posts differ from pages in one structural way: an article always belongs to a
 * blog, so a target `blogId` must be supplied by the SaaS. There is no sensible
 * default — a merchant may have several blogs, and silently writing every post
 * into whichever one happened to be first would scatter their content.
 *
 * WordPress categories and tags become Shopify tags. Shopify has no category
 * concept for articles, and tags are the only grouping the Admin API offers.
 */
const ARTICLE_BY_HANDLE = `#graphql
  query WriterArticleByHandle($query: String!) {
    articles(first: 1, query: $query) {
      nodes { id handle }
    }
  }`;

const ARTICLE_CREATE = `#graphql
  mutation WriterArticleCreate($article: ArticleCreateInput!) {
    articleCreate(article: $article) {
      article { id handle }
      userErrors { field message }
    }
  }`;

const ARTICLE_UPDATE = `#graphql
  mutation WriterArticleUpdate($id: ID!, $article: ArticleUpdateInput!) {
    articleUpdate(id: $id, article: $article) {
      article { id handle }
      userErrors { field message }
    }
  }`;

type ArticleResult = {
  article?: { id: string; handle?: string } | null;
  userErrors?: Array<{ field?: string[] | null; message?: string }> | null;
};

const BLOG_BY_ID = `#graphql
  query WriterArticleBlog($id: ID!) {
    blog(id: $id) { handle }
  }`;

/**
 * The handle of the blog an article is written to.
 *
 * An article's public URL is "/blogs/<blog handle>/<article handle>", so a
 * redirect cannot be built without it. A blog's handle does not change while a
 * job runs, so it is read once per blog.
 */
const blogHandleCache = new Map<string, string>();

async function blogHandleOf(
  admin: AdminClient,
  blogId: string,
): Promise<string> {
  if (!blogId) return "";
  const cached = blogHandleCache.get(blogId);
  if (cached !== undefined) return cached;
  const { json } = await shopifyGraphql(admin, BLOG_BY_ID, { id: blogId });
  const body = json as {
    data?: { blog?: { handle?: string } | null };
    errors?: Array<{ message?: string }>;
  };
  const handle = body.data?.blog?.handle ?? "";
  blogHandleCache.set(blogId, handle);
  return handle;
}

function articleTitle(payload: Record<string, unknown>): string {
  return text(payload.title) || text(payload.name) || handleOf(payload);
}

/** `author` is required by Shopify and accepts a free-text name, not a user id. */
function articleAuthor(payload: Record<string, unknown>): string {
  return text(payload.author) || "Migration Master";
}

function articleTags(payload: Record<string, unknown>): string[] {
  const list = (value: unknown): string[] =>
    Array.isArray(value)
      ? value
          .map((entry) =>
            entry && typeof entry === "object"
              ? text((entry as { name?: unknown }).name)
              : text(entry),
          )
          .filter(Boolean)
      : text(value)
        ? [text(value)]
        : [];
  // Categories and tags are merged: Shopify articles have one flat tag list.
  return Array.from(
    new Set([...list(payload.categories), ...list(payload.tags)]),
  ).slice(0, 255);
}

export const articleWriter: ResourceWriter = {
  resource: "articles",
  stages: ["ARTICLE", "DONE"],

  async resolve({ admin, item, findMapping }): Promise<ImportResolution> {
    const payload = item.payload as Record<string, unknown>;
    if (!articleTitle(payload)) throw new Error("Post has no title");
    if (!text(payload.blogId))
      throw new Error("Post has no target blog selected for the Shopify article");

    const mapped = await findMapping();
    if (mapped && (await nodeExists(admin, mapped)))
      return { action: "write", existingId: mapped, created: false };
    return { action: "write", existingId: null, created: true };
  },

  async write(context, existingId): Promise<ImportWriteResult> {
    const { admin, item, payload, recordMapping, setStage } = context;
    await setStage("ARTICLE");

    let targetId = existingId;
    if (!targetId) {
      const handle = handleOf(payload);
      if (handle) {
        const { json } = await shopifyGraphql(admin, ARTICLE_BY_HANDLE, {
          query: `handle:${handle}`,
        });
        const body = json as {
          data?: { articles?: { nodes?: Array<{ id: string; handle?: string }> } };
          errors?: Array<{ message?: string }>;
        };
        if (body.errors?.length)
          throw new Error(body.errors[0]?.message ?? "Unable to look up the article");
        const match = (body.data?.articles?.nodes ?? []).find(
          (node) => node.handle === handle,
        );
        targetId = match?.id ?? null;
      }
    }

    const fields = {
      blogId: text(payload.blogId),
      title: articleTitle(payload),
      handle: handleOf(payload) || undefined,
      body: text(payload.bodyHtml) || text(payload.content) || undefined,
      summary: text(payload.excerpt) || undefined,
      author: { name: articleAuthor(payload) },
      tags: articleTags(payload),
      isPublished: payload.published !== false,
      publishDate: text(payload.publishDate) || undefined,
    };
    const isUpdate = Boolean(targetId);
    const { json } = await shopifyGraphql(
      admin,
      isUpdate ? ARTICLE_UPDATE : ARTICLE_CREATE,
      isUpdate ? { id: targetId, article: fields } : { article: fields },
    );
    const body = json as {
      data?: { articleCreate?: ArticleResult; articleUpdate?: ArticleResult };
      errors?: Array<{ message?: string }>;
    };
    const result = body.data?.articleCreate ?? body.data?.articleUpdate;
    const errors = userErrorMessage(result?.userErrors);
    if (body.errors?.length || errors || !result?.article?.id)
      throw new Error(
        errors || body.errors?.[0]?.message || "Shopify did not return an article",
      );

    // The SaaS authorises the redirect by putting the old path in the payload;
    // only the connector knows the handles the article and its blog ended up
    // with, because a handle that was already taken comes back changed.
    const redirectFrom = redirectSourcePath(payload);
    let warning: string | null = null;
    if (redirectFrom && result.article.handle) {
      const blogHandle = await blogHandleOf(admin, text(payload.blogId));
      if (!blogHandle) {
        warning = `The article was imported, but the redirect from ${redirectFrom} was not created: the target blog's handle could not be read`;
      } else {
        const outcome = await createRedirect(admin, {
          from: redirectFrom,
          target: `/blogs/${blogHandle}/${result.article.handle}`,
        });
        if (!outcome.ok) {
          warning = `The article was imported, but the redirect from ${redirectFrom} was not created: ${outcome.error}`;
        }
      }
    }

    await recordMapping(item.externalId, result.article.id, true);
    await setStage("DONE");
    return {
      shopifyId: result.article.id,
      created: !isUpdate,
      complete: true,
      warning,
    };
  },
};

export default articleWriter;
