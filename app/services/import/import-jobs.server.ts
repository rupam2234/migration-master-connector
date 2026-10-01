import crypto from "node:crypto";
import { unauthenticated } from "../../shopify.server";
import db from "../../db.server";
import { Prisma } from "@prisma/client";
import type { ChannelCredential } from "../connection/connection.server";
import { getResourceWriter } from "./resource-registry";
import type { ImportWriteContext } from "./resource-writer";

const PRODUCT_SET = `#graphql
  mutation ImportProduct($input: ProductSetInput!, $synchronous: Boolean!) {
    productSet(input: $input, synchronous: $synchronous) {
      product {
        id
        handle
        title
        variants(first: 100) {
          nodes {
            id
            selectedOptions {
              name
              value
            }
          }
        }
      }
      productSetOperation { id status }
      userErrors { field message }
    }
  }`;

const PRODUCT_BY_HANDLE = `#graphql
query ExistingProductByHandle($handle: String!) {
  productByHandle(handle: $handle) { id }
}`;

type ProductInput = {
  sourceId: string;
  payload: Record<string, unknown>;
};

function text(value: unknown): string {
  return String(value ?? "").trim();
}

function numberOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

const WEIGHT_UNITS: Record<string, string> = {
  mg: "MILLIGRAMS",
  milligram: "MILLIGRAMS",
  milligrams: "MILLIGRAMS",
  g: "GRAMS",
  gram: "GRAMS",
  grams: "GRAMS",
  kg: "KILOGRAMS",
  kilos: "KILOGRAMS",
  kilogram: "KILOGRAMS",
  kilograms: "KILOGRAMS",
  lb: "POUNDS",
  lbs: "POUNDS",
  pound: "POUNDS",
  pounds: "POUNDS",
  oz: "OUNCES",
  ounce: "OUNCES",
  ounces: "OUNCES",
};

function weightUnit(value: unknown): string {
  return WEIGHT_UNITS[text(value).toLowerCase()] ?? "KILOGRAMS";
}

/**
 * As of Admin API 2026-07 weight is stored on the inventory item as a
 * measurement: neither ProductSetInput nor ProductVariantSetInput accepts
 * `weight` / `weightUnit` anymore, so sending them fails GraphQL validation
 * and the whole product import is rejected.
 */
function weightMeasurement(
  weight: unknown,
  unit: unknown,
): Record<string, unknown> | undefined {
  const value = numberOrNull(weight);
  if (value === null || value <= 0) return undefined;
  return { weight: { value, unit: weightUnit(unit) } };
}

function inventoryItemInput(input: {
  sku: string;
  tracked: boolean;
  requiresShipping: boolean;
  weight: unknown;
  weightUnit: unknown;
}): Record<string, unknown> {
  const measurement = weightMeasurement(input.weight, input.weightUnit);
  return {
    sku: input.sku || undefined,
    tracked: input.tracked,
    requiresShipping: input.requiresShipping,
    ...(measurement ? { measurement } : {}),
  };
}

function inventoryQuantitiesInput(
  locationId: string,
  manageStock: boolean,
  stockQuantity: unknown,
): Record<string, unknown> {
  const quantity = numberOrNull(stockQuantity);
  if (!locationId || !manageStock || quantity === null) return {};
  return {
    inventoryQuantities: [
      { locationId, name: "available", quantity: Math.round(quantity) },
    ],
  };
}

function metafieldKey(value: string): string {
  return text(value)
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);
}

function productMetafields(payload: Record<string, unknown>): Array<Record<string, unknown>> {
  const fields: Array<Record<string, unknown>> = [];
  const used = new Set<string>();
  const push = (key: string, value: string) => {
    const normalized = metafieldKey(key);
    if (!normalized || !value || used.has(normalized)) return;
    used.add(normalized);
    // Only treat a value as numeric when it will actually fit. Shopify's
    // number_decimal is a 32-bit float, so a WooCommerce product id such as
    // 9544607564035 overflows it and the whole productSet is rejected with
    // "Could not coerce value ... to String". Identifiers must stay text.
    const looksNumeric = /^-?\d+(\.\d+)?$/.test(value);
    const withinRange =
      looksNumeric && Math.abs(Number(value)) <= 2_147_483_647;
    const type = withinRange
      ? "number_decimal"
      : /^(true|false)$/i.test(value)
        ? "boolean"
        : value.length > 255
          ? "multi_line_text_field"
          : "single_line_text_field";
    const payloadValue =
      type === "number_decimal"
        ? Number(value)
        : type === "boolean"
          ? value.toLowerCase() === "true"
          : value;
    fields.push({ namespace: "custom", key: normalized, type, value: payloadValue });
  };

  push("short_description", text(payload.shortDescription));
  const meta = Array.isArray(payload.meta) ? payload.meta as Array<Record<string, unknown>> : [];
  for (const entry of meta) push(text(entry.key), text(entry.value));

  // WooCommerce fields that have no first-class Shopify equivalent. They are
  // kept as metafields so nothing from the source product is silently lost.
  push("woo_source_id", text(payload.sourceId));
  push("woo_source_url", text(payload.sourceUrl));
  push("woo_tax_status", text(payload.taxStatus));
  push("woo_shipping_class", text(payload.shippingClass));
  const dimensions = payload.dimensions && typeof payload.dimensions === "object"
    ? payload.dimensions as Record<string, unknown>
    : {};
  push("woo_length", text(dimensions.length));
  push("woo_width", text(dimensions.width));
  push("woo_height", text(dimensions.height));
  return fields;
}

function productInput(item: ProductInput): Record<string, unknown> {
  const payload = item.payload;
  const variants = Array.isArray(payload.variants) ? payload.variants as Array<Record<string, unknown>> : [];
  const optionValues = new Map<string, string[]>();
  for (const variant of variants) {
    const attributes = Array.isArray(variant.attributes) ? variant.attributes as Array<Record<string, unknown>> : [];
    for (const attribute of attributes) {
      const name = text(attribute.name);
      const value = text(attribute.value);
      if (!name || !value) continue;
      optionValues.set(name, [...new Set([...(optionValues.get(name) ?? []), value])]);
    }
  }
  const productOptions = Array.from(optionValues.entries()).map(([name, values], index) => ({
    name,
    position: index + 1,
    values: values.map((value) => ({ name: value })),
  }));

  const seo = payload.seo && typeof payload.seo === "object" ? payload.seo as Record<string, unknown> : {};
  const status = text(payload.status).toLowerCase();
  const requiresShipping = payload.requiresShipping === true;
  const locationId = text(payload.inventoryLocationId);
  // WooCommerce reports tax through tax_status; the taxable flag only exists when
  // a plugin provides it. "shipping" and "none" both mean the product itself is
  // not taxed. An unknown status is left unset so Shopify keeps its own default
  // instead of the import silently making the catalogue tax-exempt.
  const taxStatus = text(payload.taxStatus).toLowerCase();
  const taxable =
    payload.taxable === true
      ? true
      : taxStatus === "none" || taxStatus === "shipping"
        ? false
        : taxStatus === "taxable"
          ? true
          : undefined;
  const taxInput = taxable === undefined ? {} : { taxable };
  const input: Record<string, unknown> = {
    title: text(payload.title),
    handle: text(payload.handle),
    descriptionHtml: text(payload.description),
    status: status === "archived" ? "ARCHIVED" : status === "draft" ? "DRAFT" : "ACTIVE",
    vendor: text(payload.vendor) || undefined,
    productType: text(payload.productType) || undefined,
    tags: Array.isArray(payload.tags) ? payload.tags.map(String).filter(Boolean) : [],
    seo: {
      title: text(seo.title) || undefined,
      description: text(seo.description) || undefined,
    },
    metafields: productMetafields(payload),
    // Media is deliberately NOT sent here. `files` would make Shopify fetch every
    // image URL from its own servers, which fails whenever the source blocks
    // datacenter traffic (hotlink protection, Cloudflare, basic auth, http://).
    // The bytes are uploaded by `attachProductImages` instead, which is the only
    // path that works for those stores and the only one we can verify.
  };

  const hasOptionAttributes = variants.some((variant) =>
    Array.isArray(variant.attributes) && variant.attributes.some((attribute) => {
      const record = attribute as Record<string, unknown>;
      return Boolean(text(record.name) && text(record.value));
    }),
  );

  if (variants.length === 0 || !hasOptionAttributes) {
    // WooCommerce can return variation records without option attributes when
    // the source data is incomplete. productSet cannot accept multiple
    // identical Default Title variants, so preserve the parent product as one
    // default variant instead.
    input.productOptions = [{ name: "Title", position: 1, values: [{ name: "Default Title" }] }];
    input.variants = [{
      optionValues: [{ optionName: "Title", name: "Default Title" }],
      position: 1,
      price: Number(payload.price ?? 0),
      compareAtPrice: numberOrNull(payload.compareAtPrice) ?? undefined,
      sku: text(payload.sku) || undefined,
      barcode: text(payload.barcode) || undefined,
      ...taxInput,
      inventoryItem: inventoryItemInput({
        sku: text(payload.sku),
        tracked: payload.manageStock === true,
        requiresShipping,
        weight: payload.weight,
        weightUnit: payload.weightUnit,
      }),
      ...inventoryQuantitiesInput(locationId, payload.manageStock === true, payload.stockQuantity),
    }];
  } else {
    input.productOptions = productOptions.map((option, index) => ({ ...option, position: index + 1 }));
    input.variants = variants.map((variant, index) => {
      const attributes = (Array.isArray(variant.attributes) ? variant.attributes as Array<Record<string, unknown>> : [])
        .map((attribute) => ({ optionName: text(attribute.name), name: text(attribute.value) }))
        .filter((attribute) => attribute.optionName && attribute.name);
      return {
        optionValues: attributes,
        position: index + 1,
        price: numberOrNull(variant.price) ?? undefined,
        compareAtPrice: numberOrNull(variant.compareAtPrice) ?? undefined,
        sku: text(variant.sku) || undefined,
        barcode: text(variant.barcode) || undefined,
        ...taxInput,
        inventoryItem: inventoryItemInput({
          sku: text(variant.sku),
          tracked: variant.manageStock === true,
          requiresShipping,
          // WooCommerce variations inherit the parent product weight when the
          // variation itself has none.
          weight: numberOrNull(variant.weight) ?? payload.weight,
          weightUnit: payload.weightUnit,
        }),
        ...inventoryQuantitiesInput(locationId, variant.manageStock === true, variant.stockQuantity),
      };
    });
  }
  return input;
}

/**
 * Media is read back instead of being trusted at creation time: Shopify
 * processes an uploaded image asynchronously, so a mutation can succeed while
 * the image itself later lands in FAILED. Without this read-back the failure is
 * invisible and the product is reported as complete.
 *
 * `fileStatus` / `fileErrors` are declared on `MediaImage` itself (verified
 * against the 2026-07 schema), while `status` / `mediaErrors` come from the
 * `Media` interface. Both are read so the check works whichever one Shopify
 * populates.
 */
const PRODUCT_MEDIA = `#graphql
  query ImportedProductMedia($id: ID!) {
    product(id: $id) {
      media(first: 100) {
        nodes {
          id
          status
          alt
          mediaErrors { code details message }
          ... on MediaImage {
            fileStatus
            fileErrors { code details }
            image { url }
          }
        }
      }
    }
  }`;

/**
 * Attaches media that is not on the product yet (a fresh gallery, or images
 * Shopify failed to process).
 *
 * `productUpdate` is the replacement for the deprecated `productCreateMedia`.
 * Its payload only exposes `product` and `userErrors` — there is no `media` and
 * no `mediaUserErrors` on `ProductUpdatePayload`, so a rejected image cannot be
 * detected from this response. The mutation therefore reports only request-level
 * problems, and `verifyProductMedia` is the sole authority on what actually
 * landed, which is also where the media IDs used for variant images come from.
 */
const PRODUCT_UPDATE_MEDIA = `#graphql
  mutation AttachProductImages($productId: ID!, $media: [CreateMediaInput!]!) {
    productUpdate(product: { id: $productId }, media: $media) {
      product { id }
      userErrors { field message }
    }
  }`;

type ShopifyMediaError = { field?: string[]; message: string; code?: string };
const PRODUCT_EXISTS = `#graphql
  query ExistingProduct($id: ID!) {
    node(id: $id) { id }
  }`;

type ShopifyMediaClient = {
  graphql: (query: string, options?: { variables?: Record<string, unknown> }) => Promise<Response>;
};

/**
 * Runs a Shopify GraphQL call, retrying the failures that are safe to repeat.
 *
 * The import fans out over many products per tick and each product issues
 * several calls, so the store's points-per-second budget is easy to exceed.
 * A throttled response used to abort the item outright, which — because
 * `productSet` had already created the product — left a live product with no
 * images and no mapping. Retrying costs a little time and removes that class of
 * failure entirely.
 */
const GRAPHQL_MAX_ATTEMPTS = 4;
const GRAPHQL_BASE_DELAY_MS = 500;

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/** `Retry-After` is either seconds or an HTTP date. */
function retryAfterMs(response: Response): number | null {
  const header = response.headers.get("retry-after");
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.min(10_000, seconds * 1000);
  const date = Date.parse(header);
  if (Number.isNaN(date)) return null;
  return Math.min(10_000, Math.max(0, date - Date.now()));
}

function isThrottled(json: {
  errors?: Array<{ message?: string; extensions?: { code?: string } }>;
}): boolean {
  return (json.errors ?? []).some(
    (error) =>
      error.extensions?.code === "THROTTLED" ||
      /throttl/i.test(error.message ?? ""),
  );
}

async function shopifyGraphql(
  admin: ShopifyMediaClient,
  query: string,
  variables?: Record<string, unknown>,
): Promise<{ response: Response; json: Record<string, unknown> }> {
  let lastError: Error | null = null;
  for (let attempt = 1; attempt <= GRAPHQL_MAX_ATTEMPTS; attempt += 1) {
    try {
      const response = await admin.graphql(query, { variables });
      // 429 and 5xx are transient; the body still decides for GraphQL-level
      // throttling, which arrives as a 200 carrying a THROTTLED error.
      if (response.status === 429 || response.status >= 500) {
        lastError = new Error(`Shopify responded with ${response.status}`);
        if (attempt === GRAPHQL_MAX_ATTEMPTS) return { response, json: {} };
        await sleep(retryAfterMs(response) ?? GRAPHQL_BASE_DELAY_MS * 2 ** (attempt - 1));
        continue;
      }
      const json = (await response.json()) as Record<string, unknown>;
      if (attempt < GRAPHQL_MAX_ATTEMPTS && isThrottled(json)) {
        await sleep(GRAPHQL_BASE_DELAY_MS * 2 ** (attempt - 1));
        continue;
      }
      return { response, json };
    } catch (error) {
      lastError = error instanceof Error ? error : new Error("Shopify request failed");
      if (attempt === GRAPHQL_MAX_ATTEMPTS) throw lastError;
      await sleep(GRAPHQL_BASE_DELAY_MS * 2 ** (attempt - 1));
    }
  }
  throw lastError ?? new Error("Shopify request failed");
}

function variantRecords(payload: Record<string, unknown>): Array<Record<string, unknown>> {
  return Array.isArray(payload.variants) ? payload.variants as Array<Record<string, unknown>> : [];
}

/**
 * Gallery images in WooCommerce order, plus any variation image that is not part
 * of the gallery, so a variant never points at an image that was never uploaded.
 */
function productImages(payload: Record<string, unknown>): Array<{ sourceUrl: string; alt: string }> {
  const images = Array.isArray(payload.images)
    ? payload.images as Array<Record<string, unknown>>
    : [];
  const ordered = images
    .map((image, index) => ({
      sourceUrl: text(image.sourceUrl),
      alt: text(image.alt),
      position: numberOrNull(image.position) ?? index,
    }))
    .sort((a, b) => a.position - b.position);
  const unique: Array<{ sourceUrl: string; alt: string }> = [];
  const seen = new Set<string>();
  const add = (sourceUrl: string, alt: string) => {
    if (!/^https?:\/\//i.test(sourceUrl) || seen.has(sourceUrl) || unique.length >= 50) return;
    seen.add(sourceUrl);
    unique.push({ sourceUrl, alt });
  };
  for (const image of ordered) add(image.sourceUrl, image.alt);
  for (const variant of variantRecords(payload)) {
    const image = variant.image && typeof variant.image === "object"
      ? variant.image as Record<string, unknown>
      : null;
    if (image) add(text(image.sourceUrl), text(image.alt));
  }
  return unique;
}

const IMAGE_MIME_TYPES: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  tif: "image/tiff",
  tiff: "image/tiff",
  ico: "image/x-icon",
};

/**
 * Filename sent to Shopify for the upload. WordPress image URLs are usually
 * already named (`product-1.jpg`), but query-string based URLs such as
 * `?image=3` are not — the extension is appended so Shopify can detect the
 * content type from the name.
 */
function sourceFileName(sourceUrl: string, mimeType: string): string {
  let name = "image";
  try {
    name = decodeURIComponent(new URL(sourceUrl).pathname.split("/").pop() ?? "") || name;
  } catch {
    // Keep the default: a URL that cannot be parsed still gets a usable name.
  }
  if (/\.[a-z0-9]{2,5}$/i.test(name)) return name;
  const extension = Object.entries(IMAGE_MIME_TYPES).find(([, value]) => value === mimeType)?.[0];
  return extension ? `${name}.${extension}` : name;
}

const STAGED_UPLOADS_CREATE = `#graphql
  mutation CreateStagedUploads($input: [StagedUploadInput!]!) {
    stagedUploadsCreate(input: $input) {
      stagedTargets { url resourceUrl parameters { name value } }
      userErrors { field message }
    }
  }`;

type StagedTarget = {
  url: string | null;
  resourceUrl: string | null;
  parameters?: Array<{ name: string; value: string }> | null;
};

/** Extension based MIME type, falling back to what the response declares. */
function imageMimeType(sourceUrl: string, contentType?: string | null): string {
  const extension = sourceUrl.split("?")[0].split("#")[0].split(".").pop()?.toLowerCase() ?? "";
  const known = IMAGE_MIME_TYPES[extension];
  if (known) return known;
  if (contentType && /^image\//i.test(contentType)) return contentType;
  return "image/jpeg";
}

/** Uploads are capped so one oversized image cannot blow the function budget. */
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const IMAGE_FETCH_TIMEOUT_MS = 15_000;
/** The S3/Azure staged POST needs its own bound so one stalled upload cannot hang a tick. */
const UPLOAD_TIMEOUT_MS = 30_000;

type FetchedImage = { bytes: ArrayBuffer; mimeType: string; contentLength: number };

/**
 * Downloads the image ourselves instead of letting Shopify fetch it. Shopify's
 * image downloader runs from its own infrastructure and is refused by many
 * WordPress installs (hotlink protection, Cloudflare bot rules, basic auth,
 * plain http), which is why galleries silently came out empty. Fetching here
 * uses the same origin the merchant already authenticated for.
 */
async function fetchImageBytes(sourceUrl: string): Promise<FetchedImage | null> {
  try {
    const response = await fetch(sourceUrl, {
      redirect: "follow",
      signal: AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS),
      headers: { Accept: "image/*" },
    });
    if (!response.ok) return null;
    const declared = Number(response.headers.get("content-length") ?? "0");
    if (declared > MAX_IMAGE_BYTES) return null;
    const mimeType = imageMimeType(sourceUrl, response.headers.get("content-type"));
    // Shopify only accepts real image media types; a WordPress HTML error page
    // served with a 200 would otherwise be uploaded as a broken image.
    if (!mimeType.startsWith("image/")) return null;
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_BYTES) return null;
    return { bytes, mimeType, contentLength: bytes.byteLength };
  } catch {
    return null;
  }
}

/**
 * Uploads a product's images into Shopify's own storage and returns the
 * `resourceUrl` for each, which `productUpdate(media:)` accepts as an
 * `originalSource`. Only `write_products` is required for that path — unlike
 * `fileCreate`, which would additionally need `write_files`.
 *
 * Every download is done here rather than by Shopify: Shopify's own image
 * downloader runs from its own infrastructure and is refused by many WordPress
 * installs (hotlink protection, Cloudflare bot rules, basic auth, plain http).
 * Fetching the bytes ourselves also lets one `stagedUploadsCreate` cover the
 * whole gallery, instead of one round trip per image.
 */
async function stageImageUploads(
  admin: ShopifyMediaClient,
  images: Array<{ sourceUrl: string }>,
): Promise<{
  uploads: Array<{ sourceUrl: string; resourceUrl: string }>;
  errors: string[];
}> {
  const uploads: Array<{ sourceUrl: string; resourceUrl: string }> = [];
  const errors: string[] = [];
  if (images.length === 0) return { uploads, errors };

  // Download first, so only real images take up a staged target.
  const fetched: Array<{ sourceUrl: string; filename: string; image: FetchedImage }> = [];
  for (const entry of images) {
    const image = await fetchImageBytes(entry.sourceUrl);
    if (!image) {
      errors.push(`Could not download the image from ${entry.sourceUrl}`);
      continue;
    }
    fetched.push({
      sourceUrl: entry.sourceUrl,
      filename: sourceFileName(entry.sourceUrl, image.mimeType),
      image,
    });
  }
  if (fetched.length === 0) return { uploads, errors };

  const { json } = await shopifyGraphql(admin, STAGED_UPLOADS_CREATE, {
    input: fetched.map((entry) => ({
      filename: entry.filename,
      mimeType: entry.image.mimeType,
      // IMAGE is the resource type documented for product media. PRODUCT_IMAGE
      // still appears in older examples but is deprecated.
      resource: "IMAGE",
      httpMethod: "POST",
      // Only required for VIDEO / MODEL_3D, but sending the real size lets
      // Shopify validate the upload before it is stored.
      fileSize: String(entry.image.contentLength),
    })),
  });
  const body = json as {
    data?: {
      stagedUploadsCreate?: {
        stagedTargets?: StagedTarget[];
        userErrors?: ShopifyMediaError[];
      };
    };
    errors?: Array<{ message?: string }>;
  };
  const payload = body.data?.stagedUploadsCreate;
  const targets = payload?.stagedTargets ?? [];
  const userErrors = payload?.userErrors ?? [];
  const requestErrors = (body.errors ?? []).map(
    (error) => error.message ?? "Shopify staged upload request failed",
  );
  if (requestErrors.length || userErrors.length) {
    return {
      uploads,
      errors: [
        ...requestErrors,
        ...userErrors.map(
          (error) =>
            `${error.field?.join(".") ? `${error.field.join(".")}: ` : ""}${error.message}`,
        ),
      ],
    };
  }

  for (const [index, entry] of fetched.entries()) {
    const target = targets[index];
    if (!target?.url || !target.resourceUrl) {
      errors.push(`Shopify did not return an upload target for ${entry.sourceUrl}`);
      continue;
    }

    // The staged target is a form post: every returned parameter plus the file
    // itself go into the body, and the file field must be named "file".
    const form = new FormData();
    for (const parameter of target.parameters ?? [])
      form.append(parameter.name, parameter.value);
    form.append(
      "file",
      new Blob([entry.image.bytes], { type: entry.image.mimeType }),
      entry.filename,
    );

    try {
      const upload = await fetch(target.url, {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
      });
      if (upload.ok || upload.status === 204) {
        uploads.push({ sourceUrl: entry.sourceUrl, resourceUrl: target.resourceUrl });
      } else {
        errors.push(
          `Image upload failed with status ${upload.status} for ${entry.sourceUrl}`,
        );
      }
    } catch (error) {
      errors.push(
        `${entry.sourceUrl}: ${error instanceof Error ? error.message : "Image upload failed"}`,
      );
    }
  }
  return { uploads, errors };
}

type MediaNode = {
  id: string;
  /** MediaStatus (Media interface): READY, PROCESSING, UPLOADED or FAILED. */
  status?: string | null;
  /** FileStatus (MediaImage): the file-level equivalent of `status`. */
  fileStatus?: string | null;
  mediaErrors?: Array<{
    code?: string | null;
    details?: string | null;
    message?: string | null;
  }> | null;
  fileErrors?: Array<{ code?: string | null; details?: string | null }> | null;
};

type ProductMediaResult = {
  error: string | null;
  mediaIdBySourceUrl: Map<string, string>;
  expected: number;
  attached: number;
  /** Images Shopify has accepted but has not finished processing yet. */
  pending: number;
};

// Shopify downloads an `originalSource` image on its own schedule, so a media
// node can still be UPLOADED/PROCESSING right after the write. A short, bounded
// wait covers the common case and keeps each tick inside the function budget;
// anything still processing afterwards is reported as unverified instead of
// being counted as an attached image.
const MEDIA_SETTLING = new Set(["UPLOADED", "PROCESSING"]);
// Sleeping here is the single largest cost in an import: it ran twice per product
// and up to 1.8s each time, so most of a tick was spent waiting rather than
// writing. Verification is therefore a single read, and anything still settling
// is re-checked on a later tick (see reconcileProductMedia) instead of blocking.
const MEDIA_POLL_ATTEMPTS = 1;
const MEDIA_POLL_DELAY_MS = 600;

async function readProductMedia(
  admin: ShopifyMediaClient,
  productId: string,
): Promise<MediaNode[]> {
  const { json } = await shopifyGraphql(admin, PRODUCT_MEDIA, { id: productId });
  const body = json as {
    data?: { product?: { media?: { nodes?: MediaNode[] } | null } | null };
    errors?: Array<{ message?: string }>;
  };
  if (body.errors?.length) {
    throw new Error(body.errors[0]?.message ?? "Unable to verify Shopify product media");
  }
  return body.data?.product?.media?.nodes ?? [];
}

/** The status Shopify reports for a media node, whichever field carries it. */
function nodeStatus(node: MediaNode): string {
  return String(node.fileStatus ?? node.status ?? "");
}

function mediaFailure(node: MediaNode): string | null {
  const mediaError = (node.mediaErrors ?? [])[0];
  if (mediaError)
    return (
      mediaError.details ||
      mediaError.message ||
      mediaError.code ||
      "Shopify could not process the image"
    );
  const fileError = (node.fileErrors ?? [])[0];
  if (fileError)
    return fileError.details || fileError.code || "Shopify could not process the image";
  return nodeStatus(node) === "FAILED"
    ? "Shopify reported the image as failed"
    : null;
}

type AttachOutcome = {
  error: string | null;
  /**
   * Source URLs that were successfully handed to Shopify, in the order they were
   * sent. Shopify appends them to the gallery in that order, so the read-back can
   * be matched positionally to recover the media IDs needed for variant images.
   */
  attachedSourceUrls: string[];
};

/**
 * Adds media that is not on the product yet (a fresh gallery, or images Shopify
 * failed to process).
 *
 * The bytes are uploaded to a Shopify staged target first and the resulting
 * `resourceUrl` is attached as the `originalSource`. `CreateMediaInput
 * .originalSource` accepts a staged upload URL, so this only needs
 * `write_products` and — unlike pointing Shopify straight at the WordPress URL —
 * it cannot be blocked by the source store refusing Shopify's downloaders.
 */
async function attachProductMedia(
  admin: ShopifyMediaClient,
  productId: string,
  images: Array<{ sourceUrl: string; alt: string }>,
): Promise<AttachOutcome> {
  const { uploads, errors } = await stageImageUploads(admin, images);
  if (uploads.length === 0) {
    return { error: errors.join("; ") || null, attachedSourceUrls: [] };
  }

  const altBySourceUrl = new Map(images.map((i) => [i.sourceUrl, i.alt]));
  const media = uploads.map((upload) => {
    const alt = altBySourceUrl.get(upload.sourceUrl);
    return {
      originalSource: upload.resourceUrl,
      mediaContentType: "IMAGE",
      ...(alt ? { alt } : {}),
    };
  });

  const { json } = await shopifyGraphql(admin, PRODUCT_UPDATE_MEDIA, {
    productId,
    media,
  });
  const body = json as {
    data?: {
      productUpdate?: { userErrors?: ShopifyMediaError[] } | null;
    };
    errors?: Array<{ message?: string }>;
  };
  const describe = (error: ShopifyMediaError) =>
    `${error.field?.join(".") ? `${error.field.join(".")}: ` : ""}${error.message}`;
  const requestErrors = [
    ...(body.errors ?? []).map(
      (error) => error.message ?? "Shopify media request failed",
    ),
    ...(body.data?.productUpdate?.userErrors ?? []).map(describe),
  ];
  if (requestErrors.length) {
    return {
      error: [...errors, ...requestErrors].join("; "),
      attachedSourceUrls: [],
    };
  }
  // `productUpdate` answers without any per-image verdict, so the request being
  // accepted proves nothing. The caller re-reads the gallery to find out what
  // really landed; the URLs sent here are returned so it can match them up.
  return {
    error: errors.length ? errors.join("; ") : null,
    attachedSourceUrls: uploads.map((upload) => upload.sourceUrl),
  };
}

/**
 * Reads the images back off the product and reports how many really made it,
 * plus the gallery positions whose download failed.
 */
async function verifyProductMedia(
  admin: ShopifyMediaClient,
  productId: string,
  wanted: Array<{ sourceUrl: string; alt: string }>,
): Promise<{
  nodes: MediaNode[];
  failure: string | null;
  missedIndexes: number[];
  attached: number;
  /** Nodes Shopify has accepted but not finished processing. */
  settling: number;
  aligned: boolean;
}> {
  let nodes = await readProductMedia(admin, productId);
  for (let attempt = 1; attempt < MEDIA_POLL_ATTEMPTS; attempt += 1) {
    if (!nodes.some((node) => MEDIA_SETTLING.has(nodeStatus(node)))) break;
    await sleep(MEDIA_POLL_DELAY_MS);
    nodes = await readProductMedia(admin, productId);
  }

  // Shopify returns product media in gallery order, so positions can only be
  // matched when the product holds exactly the images this import sent.
  const aligned = nodes.length === wanted.length;
  const missedIndexes: number[] = [];
  const failures: string[] = [];
  nodes.forEach((node, index) => {
    const failure = mediaFailure(node);
    if (!failure) return;
    failures.push(failure);
    if (aligned) missedIndexes.push(index);
  });
  // An image still being processed is not yet an attached image. Counting it as
  // one is what let a product report a full gallery while Shopify still held
  // nothing usable, so settling nodes are excluded until they reach READY.
  const settling = nodes.filter((node) => MEDIA_SETTLING.has(nodeStatus(node))).length;
  const attached = nodes.length - failures.length - settling;
  const failure = failures.length
    ? failures.slice(0, 3).join("; ")
    : settling > 0
      ? `${settling} image${settling === 1 ? "" : "s"} still processing in Shopify`
      : null;
  return { nodes, failure, missedIndexes, attached, settling, aligned };
}

/**
 * Makes sure every gallery image from WooCommerce exists on the Shopify product,
 * verifies the result and re-uploads images Shopify failed to process.
 *
 * `productSet` no longer receives the media, so a freshly created product
 * uploads its whole gallery. An existing product is read first and only the
 * images it is missing are uploaded, so re-running an import repairs media on
 * products imported earlier instead of skipping or duplicating them.
 */
async function ensureProductImages(
  admin: ShopifyMediaClient,
  productId: string,
  payload: Record<string, unknown>,
): Promise<ProductMediaResult> {
  const wanted = productImages(payload);
  if (wanted.length === 0) {
    return { error: null, mediaIdBySourceUrl: new Map(), expected: 0, attached: 0, pending: 0 };
  }

  const errors: string[] = [];
  let verification = await verifyProductMedia(admin, productId, wanted);
  // Source URLs already confirmed on the product, in gallery order. Shopify
  // appends media, so the gallery always starts with whatever was there before,
  // which is what makes a positional match against `wanted` safe.
  let settled: string[] = verification.aligned
    ? wanted.map((image) => image.sourceUrl)
    : [];

  // Upload whatever the product is still missing, then re-verify. Two rounds are
  // enough to also cover the images Shopify rejected the first time.
  //
  // Images that are merely still processing are not retried: re-uploading them
  // would duplicate them, and they are already on their way to being attached.
  for (let round = 0; round < 2; round += 1) {
    if (verification.missedIndexes.length === 0) break;

    const missing = verification.missedIndexes
      .map((index) => wanted[index])
      .filter((image): image is { sourceUrl: string; alt: string } => Boolean(image));
    if (missing.length === 0) break;

    const outcome = await attachProductMedia(admin, productId, missing);
    if (outcome.attachedSourceUrls.length > 0) {
      settled = [...settled, ...outcome.attachedSourceUrls];
    }
    if (outcome.error) {
      errors.push(outcome.error);
      break;
    }
    verification = await verifyProductMedia(admin, productId, wanted);
  }

  // A product holding fewer nodes than the source asked for never had the rest
  // uploaded, so the missing tail is sent even when nothing is "failing".
  if (verification.nodes.length < wanted.length) {
    const tail = wanted.slice(verification.nodes.length);
    if (tail.length > 0) {
      const outcome = await attachProductMedia(admin, productId, tail);
      if (outcome.attachedSourceUrls.length > 0) {
        settled = [...settled, ...outcome.attachedSourceUrls];
      }
      if (outcome.error) errors.push(outcome.error);
      else verification = await verifyProductMedia(admin, productId, wanted);
    }
  }

  if (verification.failure && !errors.includes(verification.failure)) {
    errors.push(verification.failure);
  }

  // Recover the media IDs for variant images from the verified gallery. This is
  // only meaningful when the gallery lines up with what the source asked for;
  // when it does not, variant images are left alone rather than guessed at.
  const mediaIdBySourceUrl = new Map<string, string>();
  if (verification.aligned) {
    wanted.forEach((image, index) => {
      const node = verification.nodes[index];
      if (node?.id && !mediaFailure(node)) {
        mediaIdBySourceUrl.set(image.sourceUrl, node.id);
      }
    });
  } else if (settled.length > 0) {
    // The product holds media this import did not create (a re-run against a
    // product that already had images), so positions cannot be trusted for
    // mapping. Fall back to matching the trailing nodes we did send.
    const offset = verification.nodes.length - settled.length;
    settled.forEach((sourceUrl, index) => {
      const node = verification.nodes[offset + index];
      if (node?.id && !mediaFailure(node)) {
        mediaIdBySourceUrl.set(sourceUrl, node.id);
      }
    });
  }

  return {
    error: errors.length ? errors.join(" | ") : null,
    mediaIdBySourceUrl,
    expected: wanted.length,
    attached: verification.attached,
    pending: verification.settling,
  };
}

const PRODUCT_VARIANT_MEDIA = `#graphql
  mutation AttachVariantImages($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkUpdate(productId: $productId, variants: $variants) {
      productVariants { id }
      userErrors { field message }
    }
  }`;

const PRODUCT_VARIANTS = `#graphql
  query ImportProductVariants($id: ID!) {
    product(id: $id) {
      variants(first: 100) {
        nodes {
          id
          selectedOptions {
            name
            value
          }
        }
      }
    }
  }`;

type CreatedVariant = {
  id: string;
  selectedOptions?: Array<{ name?: string | null; value?: string | null }> | null;
};

function optionKey(values: string[]): string {
  return values.filter(Boolean).map((value) => value.toLowerCase()).sort().join("\u0000");
}

async function createdVariants(
  admin: ShopifyMediaClient,
  productId: string,
): Promise<CreatedVariant[]> {
  try {
    const response = await admin.graphql(PRODUCT_VARIANTS, { variables: { id: productId } });
    const json = await response.json() as {
      data?: { product?: { variants?: { nodes?: CreatedVariant[] } | null } | null };
    };
    return json.data?.product?.variants?.nodes ?? [];
  } catch {
    return [];
  }
}

/**
 * productSet creates variants without images, so each variation image is linked
 * to its variant afterwards. The only handle back to a created variant is its
 * option values, which are unique within a product.
 */
async function attachVariantImages(
  admin: ShopifyMediaClient,
  productId: string,
  payload: Record<string, unknown>,
  mediaIdBySourceUrl: Map<string, string>,
  knownVariants: CreatedVariant[],
): Promise<string | null> {
  if (mediaIdBySourceUrl.size === 0) return null;

  const wanted: Array<{ key: string; mediaId: string }> = [];
  for (const variant of variantRecords(payload)) {
    const image = variant.image && typeof variant.image === "object"
      ? variant.image as Record<string, unknown>
      : null;
    const sourceUrl = text(image?.sourceUrl);
    if (!sourceUrl) continue;
    const mediaId = mediaIdBySourceUrl.get(sourceUrl);
    if (!mediaId) continue;
    const key = optionKey(
      (Array.isArray(variant.attributes) ? variant.attributes as Array<Record<string, unknown>> : [])
        .map((attribute) => text(attribute.value)),
    );
    // A variation without option values became the Default Title variant, which
    // has no image of its own.
    if (!key) continue;
    wanted.push({ key, mediaId });
  }
  if (wanted.length === 0) return null;

  // A product that was still being finalised can come back from productSet
  // without its variants, so re-query before giving up on the images.
  const variants = knownVariants.length > 0 ? knownVariants : await createdVariants(admin, productId);
  const variantIdByOptionKey = new Map<string, string>();
  for (const variant of variants) {
    const key = optionKey((variant.selectedOptions ?? []).map((option) => text(option.value)));
    if (key) variantIdByOptionKey.set(key, variant.id);
  }

  const updates: Array<Record<string, unknown>> = [];
  for (const entry of wanted) {
    const variantId = variantIdByOptionKey.get(entry.key);
    if (variantId) updates.push({ id: variantId, mediaId: entry.mediaId });
  }
  if (updates.length === 0)
    return "Variant images could not be matched to the created variants";

  const response = await admin.graphql(PRODUCT_VARIANT_MEDIA, {
    variables: { productId, variants: updates },
  });
  const json = await response.json() as {
    data?: { productVariantsBulkUpdate?: { userErrors?: ShopifyMediaError[] } };
    errors?: Array<{ message?: string }>;
  };
  const errors = [
    ...(json.errors ?? []).map((error) => error.message ?? "Shopify variant image update failed"),
    ...(json.data?.productVariantsBulkUpdate?.userErrors ?? []).map((error) => `${error.field?.join(".") ? `${error.field.join(".")}: ` : ""}${error.message}`),
  ];
  return errors.length ? errors.join("; ") : null;
}

const COLLECTION_CREATE = `#graphql
  mutation CreateCollection($collection: CollectionCreateInput!) {
    collectionCreate(collection: $collection) { collection { id title handle } userErrors { field message } }
  }`;

const COLLECTION_BY_HANDLE = `#graphql
  query ExistingCollection($handle: String!) {
    collectionByHandle(handle: $handle) { id }
  }`;

function collectionHandle(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/**
 * Collections are looked up by handle and created when missing. A batch usually
 * reuses the same handful of categories, so the result is memoised for the life
 * of the warm instance — previously every product re-queried (and could re-create
 * the lookup for) the same category handle.
 */
const collectionCache = new Map<string, string | null>();

/**
 * WooCommerce categories map to Shopify collections. The collection is looked up
 * by handle first, so re-importing joins the collection that already exists
 * instead of creating a "shoes-2", "shoes-3" duplicate per product.
 */
async function attachProductCollections(
  admin: ShopifyMediaClient,
  productId: string,
  payload: Record<string, unknown>,
): Promise<string | null> {
  const categories = Array.isArray(payload.categories)
    ? payload.categories.map(text).filter(Boolean).slice(0, 20)
    : [];
  if (categories.length === 0) return null;
  const collectionIds: string[] = [];
  const failures: string[] = [];
  const handled = new Set<string>();
  for (const title of categories) {
    const handle = collectionHandle(title);
    if (!handle || handled.has(handle)) continue;
    handled.add(handle);

    const cached = collectionCache.get(handle);
    if (cached) {
      collectionIds.push(cached);
      continue;
    }

    const existingResponse = await admin.graphql(COLLECTION_BY_HANDLE, { variables: { handle } });
    const existingJson = await existingResponse.json() as { data?: { collectionByHandle?: { id: string } | null } };
    const existingId = existingJson.data?.collectionByHandle?.id;
    if (existingId) {
      collectionCache.set(handle, existingId);
      collectionIds.push(existingId);
      continue;
    }
    const response = await admin.graphql(COLLECTION_CREATE, {
      variables: { collection: { title, handle } },
    });
    const json = await response.json() as {
      data?: { collectionCreate?: { collection?: { id: string }; userErrors?: ShopifyMediaError[] } };
      errors?: Array<{ message?: string }>;
    };
    const id = json.data?.collectionCreate?.collection?.id;
    if (id) {
      collectionCache.set(handle, id);
      collectionIds.push(id);
    } else {
      failures.push(...(json.data?.collectionCreate?.userErrors ?? []).map((error) => error.message));
    }
  }
  if (collectionIds.length === 0)
    return failures.length
      ? failures.join("; ")
      : "Product categories could not be created as Shopify collections";

  const response = await admin.graphql(`#graphql
    mutation JoinCollections($id: ID!, $collectionsToJoin: [ID!]!) {
      productUpdate(product: { id: $id, collectionsToJoin: $collectionsToJoin }) { product { id } userErrors { field message } }
    }`, { variables: { id: productId, collectionsToJoin: collectionIds } });

  const json = await response.json() as { data?: { productUpdate?: { userErrors?: ShopifyMediaError[] } }; errors?: Array<{ message?: string }> };

  const errors = [
    ...(json.errors ?? []).map((error) => error.message ?? "Shopify collection update failed"),
    ...(json.data?.productUpdate?.userErrors ?? []).map((error) => error.message),
    ...failures,
  ];
  return errors.length ? errors.join("; ") : null;
}

function checksum(value: Record<string, unknown>): string {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/**
 * Upserts the external-id → Shopify-id mapping for an item. Called as soon as
 * the Shopify resource exists, and again when the item settles, so a failure in
 * any later stage still leaves a product that the next run can find and repair.
 *
 * `complete` must only be true once the whole write — media included — actually
 * landed. The stored checksum is what makes a later run skip a product as
 * "already imported and unchanged", so recording it for a product whose images
 * never attached would permanently rule out the repair that fixes it.
 */
async function recordResourceMapping(
  connection: ChannelCredential,
  resource: string,
  externalId: string,
  shopifyId: string,
  payload: Record<string, unknown>,
  complete: boolean,
) {
  // An incomplete write stores no checksum, so the next run reconciles instead
  // of skipping.
  const checksum = complete ? sourceChecksum(payload) : null;
  await db.resourceMapping.upsert({
    where: {
      connectionId_resourceType_externalId: {
        connectionId: connection.connectionId,
        resourceType: resource,
        externalId,
      },
    },
    create: {
      connectionId: connection.connectionId,
      resourceType: resource,
      externalId,
      shopifyId,
      checksum,
    },
    update: { shopifyId, checksum },
  });
}

export async function createImportJob(input: {
  connection: ChannelCredential;
  resource: string;
  items: Array<{ externalId: string; payload: Record<string, unknown> }>;
}) {
  const externalIds = input.items.map((item) => item.externalId);
  if (new Set(externalIds).size !== externalIds.length) {
    throw new Error("Duplicate external IDs are not allowed in one import job");
  }

  return db.importJob.create({
    data: {
      connectionId: input.connection.connectionId,
      shop: input.connection.shopDomain,
      resource: input.resource,
      totalItems: input.items.length,
      items: {
        create: input.items.map((item) => ({
          externalId: item.externalId,
          payload: item.payload as Prisma.InputJsonValue,
        })),
      },
    },
    include: { items: { orderBy: { createdAt: "asc" } } },
  });
}

/**
 * Shape the SaaS consumes. Counters are derived from the item rows instead of
 * from a running tally, so a resumed or retried tick can never report progress
 * that disagrees with the items it already settled.
 */
function serializeJob(job: Prisma.ImportJobGetPayload<{ include: { items: true } }>) {
  const count = (status: string) => job.items.filter((item) => item.status === status).length;
  const succeeded = count("SUCCEEDED");
  const updated = count("UPDATED");
  const failed = count("FAILED");
  const skipped = count("SKIPPED");
  // Products written but whose images Shopify is still processing. Surfaced so
  // the UI can say "waiting on Shopify" instead of appearing stalled.
  const verifying = count(STATUS_VERIFYING);
  return {
    id: job.id,
    resource: job.resource,
    status: job.status,
    cursor: job.cursor,
    totalItems: job.totalItems,
    processed: succeeded + updated + failed + skipped,
    succeeded,
    updated,
    failed,
    skipped,
    verifying,
    error: job.error,
    items: job.items.map((item) => ({
      externalId: item.externalId,
      status: item.status,
      stage: item.stage,
      imagesExpected: item.imagesExpected,
      imagesAttached: item.imagesAttached,
      shopifyId: item.shopifyId,
      error: item.error,
      attempts: item.attempts,
    })),
  };
}

async function jobView(jobId: string, connectionId: string) {
  const job = await db.importJob.findFirst({
    where: { id: jobId, connectionId },
    include: { items: { orderBy: { createdAt: "asc" } } },
  });
  return job ? serializeJob(job) : null;
}

export async function getImportJob(jobId: string, connectionId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(jobId)) return null;
  return jobView(jobId, connectionId);
}

type ImportItemRow = { id: string; externalId: string; payload: unknown };

/**
 * Caches the admin client per shop for the life of the warm serverless instance.
 * `unauthenticated.admin()` re-reads the session from the database on every call,
 * and it was being called once per tick — pure overhead on a loop that runs many
 * times for one import.
 */
const adminCache = new Map<string, ReturnType<typeof unauthenticated.admin>>();

async function adminFor(shopDomain: string) {
  const cached = adminCache.get(shopDomain);
  if (cached) return cached;
  const created = unauthenticated.admin(shopDomain);
  adminCache.set(shopDomain, created);
  return created;
}

type ProductWrite = {
  admin: ShopifyMediaClient;
  item: ImportItemRow;
  payload: Record<string, unknown>;
  resource: string;
  connection: ChannelCredential;
  productId: string;
  knownVariants: CreatedVariant[];
  created: boolean;
};

/**
 * Completes one product: images (verified, with a retry), variant images and
 * collections. Every sub-step is written to the item row as soon as it is
 * finished, which is what lets the SaaS status card move one step at a time
 * instead of switching to its final state in a single frame.
 */
async function finishProduct(input: ProductWrite) {
  const { admin, item, payload, productId, connection, resource, knownVariants, created } = input;

  await setItemStage(item.id, STAGE.PRODUCT);
  const images = await ensureProductImages(admin, productId, payload);
  await setItemStage(item.id, STAGE.MEDIA, { expected: images.expected, attached: images.attached });
  const variantImageError = await attachVariantImages(admin, productId, payload, images.mediaIdBySourceUrl, knownVariants);
  await setItemStage(item.id, STAGE.VARIANTS);
  const collectionError = await attachProductCollections(admin, productId, payload);
  await setItemStage(item.id, STAGE.COLLECTIONS);

  const warning = [images.error, variantImageError, collectionError].filter(Boolean).join(" | ") || null;

  // The checksum is only written once every expected image is really on the
  // product, so an incomplete gallery is reconciled by the next run instead of
  // being skipped as already-imported.
  //
  // Images Shopify is still processing are not "missing": they are on the
  // product and on their way to being visible, so they must not fail the import.
  // Only a gallery that came back genuinely empty, with nothing pending, is a
  // failure — that is the case that used to be reported as a success and left
  // products in the catalogue with no images at all.
  const mediaMissing =
    images.expected > 0 && images.attached === 0 && images.pending === 0;
  const mediaIncomplete =
    images.attached + images.pending < images.expected;

  await recordResourceMapping(
    connection,
    resource,
    item.externalId,
    productId,
    payload,
    !mediaIncomplete,
  );

  // Everything is written and images are on their way in, so the product is left
  // in VERIFYING rather than being declared done. The next tick re-reads the
  // gallery and settles it. Declaring it done here is what let a slow image be
  // reported as attached before Shopify had actually stored it.
  const awaitingMedia = !mediaMissing && images.pending > 0;

  await db.importItem.update({
    where: { id: item.id },
    data: {
      status: mediaMissing
        ? "FAILED"
        : awaitingMedia
          ? STATUS_VERIFYING
          : created
            ? "SUCCEEDED"
            : "UPDATED",
      stage: mediaMissing ? STAGE.MEDIA : awaitingMedia ? STAGE.MEDIA : STAGE.DONE,
      shopifyId: productId,
      error: mediaMissing
        ? [
            images.error,
            `None of the ${images.expected} image(s) could be attached in Shopify`,
            variantImageError,
            collectionError,
          ]
            .filter(Boolean)
            .join(" | ")
        : warning,
      imagesExpected: images.expected,
      imagesAttached: images.attached,
      attempts: { increment: 1 },
    },
  });
}

/**
 * Settles an item that was left in VERIFYING: the product is already written, so
 * this only re-reads the gallery, re-attaches anything Shopify actually rejected,
 * and records the outcome. It never re-creates the product, so a slow image costs
 * one read rather than a second full write.
 */
async function reconcileProductMedia(
  admin: ShopifyMediaClient,
  item: ImportItemRow,
  connection: ChannelCredential,
  resource: string,
) {
  const payload = item.payload as Record<string, unknown>;
  const shopifyId = (item as ImportItemRow & { shopifyId?: string | null }).shopifyId;
  if (!shopifyId) {
    // Nothing was written, so there is nothing to verify; treat it as a retry of
    // the original import rather than leaving the item stuck.
    await db.importItem.update({
      where: { id: item.id },
      data: { status: "PENDING", stage: STAGE.PRODUCT, error: null },
    });
    return;
  }

  const images = await ensureProductImages(admin, shopifyId, payload);
  const stillVerifying = images.pending > 0;

  await setItemStage(item.id, STAGE.MEDIA, {
    expected: images.expected,
    attached: images.attached,
  });

  const mediaMissing = images.expected > 0 && images.attached === 0 && !stillVerifying;
  const mediaIncomplete = images.attached + images.pending < images.expected;

  await recordResourceMapping(
    connection,
    resource,
    item.externalId,
    shopifyId,
    payload,
    !mediaIncomplete,
  );

  await db.importItem.update({
    where: { id: item.id },
    data: {
      status: mediaMissing
        ? "FAILED"
        : stillVerifying
          ? STATUS_VERIFYING
          : "SUCCEEDED",
      stage: stillVerifying || mediaMissing ? STAGE.MEDIA : STAGE.DONE,
      error: mediaMissing
        ? [
            images.error,
            `None of the ${images.expected} image(s) could be attached in Shopify`,
          ]
            .filter(Boolean)
            .join(" | ")
        : images.error,
      imagesExpected: images.expected,
      imagesAttached: images.attached,
      attempts: { increment: 1 },
    },
  });
}

/** Creates one product, or completes one that already exists in Shopify. */
async function importItem(
  admin: ShopifyMediaClient,
  item: ImportItemRow,
  resource: string,
  connection: ChannelCredential,
) {
  const payload = item.payload as Record<string, unknown>;
  try {
    const mapping = await db.resourceMapping.findUnique({
      where: { connectionId_resourceType_externalId: { connectionId: connection.connectionId, resourceType: resource, externalId: item.externalId } },
    });
    let existingId: string | null = null;
    if (mapping) {
      // A stored mapping only proves we imported the item once. The merchant may
      // have deleted that Shopify product since, so verify the product still
      // exists before treating it as already imported.
      const existsResponse = await admin.graphql(PRODUCT_EXISTS, { variables: { id: mapping.shopifyId } });
      const existsJson = await existsResponse.json() as { data?: { node?: { id: string } | null }; errors?: Array<{ message?: string }> };
      if (existsJson.errors?.length) throw new Error(existsJson.errors[0]?.message ?? "Unable to verify the previously imported Shopify product");
      if (existsJson.data?.node?.id) existingId = mapping.shopifyId;
      else await db.resourceMapping.delete({ where: { id: mapping.id } });
    }

    const handle = text(payload.handle);
    if (!existingId && handle) {
      const existingResponse = await admin.graphql(PRODUCT_BY_HANDLE, { variables: { handle } });
      const existingJson = await existingResponse.json() as { data?: { productByHandle?: { id: string } | null }; errors?: Array<{ message?: string }> };
      if (existingJson.errors?.length) throw new Error(existingJson.errors[0]?.message ?? "Unable to check existing Shopify product");
      existingId = existingJson.data?.productByHandle?.id ?? null;
    }

    if (existingId && mapping?.checksum === sourceChecksum(payload)) {
      // The stored checksum matches, but it is only ever written for a write that
      // completed — media included. It can still be stale if a previous run left
      // the product without images, so the gallery is confirmed before skipping.
      const wanted = productImages(payload);
      if (wanted.length === 0) {
        await db.importItem.update({
          where: { id: item.id },
          data: { status: "SKIPPED", stage: STAGE.DONE, shopifyId: existingId, error: "Already imported and unchanged in Shopify", attempts: { increment: 1 } },
        });
        return;
      }
      const current = await verifyProductMedia(admin, existingId, wanted);
      if (current.attached + current.settling >= wanted.length) {
        await db.importItem.update({
          where: { id: item.id },
          data: { status: "SKIPPED", stage: STAGE.DONE, shopifyId: existingId, error: "Already imported and unchanged in Shopify", attempts: { increment: 1 } },
        });
        return;
      }
      // The product exists but its gallery does not: fall through and repair it
      // instead of reporting it as already imported.
    }

    if (existingId) {
      // An earlier run (or the merchant) already created this product. Only
      // media, variant images and collections are reconciled here: running
      // productSet on an existing product replaces its variant and media lists,
      // which would wipe content edited in Shopify since the first import.
      await finishProduct({
        admin,
        item,
        payload,
        resource,
        connection,
        productId: existingId,
        knownVariants: await createdVariants(admin, existingId),
        created: false,
      });
      return;
    }

    const { json } = await shopifyGraphql(admin, PRODUCT_SET, {
      input: productInput({ sourceId: item.externalId, payload }),
      synchronous: true,
    });
    const body = json as {
      data?: {
        productSet?: {
          product?: { id: string; variants?: { nodes?: CreatedVariant[] } | null };
          userErrors?: Array<{ field?: string[]; message: string }>;
        };
      };
      errors?: Array<{ message?: string }>;
    };
    const result = body?.data?.productSet;
    const userErrors = result?.userErrors ?? [];
    if (body.errors?.length || userErrors.length || !result?.product?.id) {
      const details = userErrors.map((error) => `${error.field?.join(".") ? `${error.field.join(".")}: ` : ""}${error.message}`).join("; ");
      const message = details || body.errors?.[0]?.message || "Shopify did not return a product";
      console.error("Shopify productSet rejected product", { externalId: item.externalId, message, graphqlErrors: body.errors ?? [] });
      throw new Error(message);
    }

    // The product exists but its media is not settled yet, so the mapping is
    // written without a checksum: the next run must reconcile the gallery rather
    // than treat this as a finished import.
    await recordResourceMapping(
      connection,
      resource,
      item.externalId,
      result.product.id,
      payload,
      false,
    );

    await finishProduct({
      admin,
      item,
      payload,
      resource,
      connection,
      productId: result.product.id,
      knownVariants: result.product.variants?.nodes ?? [],
      created: true,
    });
  } catch (error) {
    await db.importItem.update({
      where: { id: item.id },
      data: { status: "FAILED", error: error instanceof Error ? error.message : "Unknown product error", attempts: { increment: 1 } },
    });
  }
}

/**
 * How many products one call may process. The SaaS drives the loop by posting
 * `/imports/:id/start` repeatedly until the job is terminal, so every request
 * stays well inside the serverless function budget instead of running a whole
 * batch inline — which is also what made the status card jump straight to its
 * final result.
 *
 * A tick no longer blocks waiting for Shopify to finish processing images — they
 * are settled on a later tick instead — so a tick is now mostly real network
 * work rather than sleeping, and this can be larger than the 2 it used to be. It
 * is still bounded so a single request cannot approach the function timeout.
 */
const TICK_SIZE = 8;

/**
 * Bump this when the write strategy changes. It is part of every checksum stored
 * on ResourceMapping, so a mapping written by an older pipeline cannot pass as
 * "already imported" for a product that is missing images the new pipeline adds.
 *
 * "p3": images are uploaded by the connector and attached from a staged upload
 * instead of being handed to Shopify as an `originalSource` URL, which is what
 * made galleries come out empty.
 *
 * "p4": a product whose gallery came back empty is no longer recorded as a
 * finished import. It is marked FAILED and its mapping is stored without a
 * checksum, so the next run reconciles the images instead of skipping the
 * product as "already imported and unchanged".
 */
const IMPORT_REVISION = "p4";

function sourceChecksum(payload: Record<string, unknown>): string {
  return checksum({ revision: IMPORT_REVISION, payload });
}

/** Sub-steps of a single product, in the order they happen. */
const STAGE = {
  PRODUCT: "PRODUCT",
  MEDIA: "MEDIA",
  VARIANTS: "VARIANTS",
  COLLECTIONS: "COLLECTIONS",
  DONE: "DONE",
} as const;

/**
 * An item whose product is fully written but whose images Shopify is still
 * processing. It is deliberately not terminal: the next tick re-reads the
 * gallery and settles it, which is what lets the import stop blocking on Shopify's
 * asynchronous image processing.
 */
const STATUS_VERIFYING = "VERIFYING";

/** Records how far the current product has got, for the SaaS status card. */
async function setItemStage(
  itemId: string,
  stage: string,
  images?: { expected: number; attached: number },
) {
  await db.importItem.update({
    where: { id: itemId },
    data: {
      stage,
      ...(images ? { imagesExpected: images.expected, imagesAttached: images.attached } : {}),
    },
  });
}

async function countItems(jobId: string) {
  const grouped = await db.importItem.groupBy({
    by: ["status"],
    where: { jobId },
    _count: { _all: true },
  });
  const count = (status: string) =>
    grouped.find((entry) => entry.status === status)?._count._all ?? 0;
  const succeeded = count("SUCCEEDED");
  const updated = count("UPDATED");
  const failed = count("FAILED");
  const skipped = count("SKIPPED");
  const verifying = count(STATUS_VERIFYING);
  // An item still verifying has not settled yet, so it must not be counted as
  // processed while it is also still outstanding.
  const processed = succeeded + updated + failed + skipped;
  return {
    processed,
    succeeded,
    updated,
    failed,
    skipped,
    verifying,
    // PENDING and VERIFYING both mean the job is not finished.
    remaining: count("PENDING") + verifying,
  };
}

/**
 * Persists aggregate progress after every settled product, so a poll taken while
 * the run is in flight sees real numbers, and so an interrupted run resumes from
 * the item rows instead of from a tally that was only written at the very end.
 *
 * The remaining count comes from the same grouped query that produces the
 * counters, which removes one query per product from the hot path.
 */
async function syncJobCounters(jobId: string) {
  const counted = await countItems(jobId);
  await db.importJob.update({
    where: { id: jobId },
    data: {
      processed: counted.processed,
      succeeded: counted.succeeded,
      updated: counted.updated,
      failed: counted.failed,
      skipped: counted.skipped,
      cursor: counted.processed,
      status:
        counted.remaining > 0
          ? "QUEUED"
          : counted.failed > 0
            ? "PARTIALLY_COMPLETED"
            : "COMPLETED",
    },
  });
}

// Exported for `scripts/test-product-media.mjs` and `scripts/test-metafields.mjs`,
// which drive this logic against a fake Shopify client and a stubbed `fetch`.
// The failures these guard against were invisible to the type system and to
// schema validation: the code compiled and every document was valid, yet
// galleries came out empty and every product was rejected outright. Declared last
// so it can reference the module's hoisted constants.
export const __testing = {
  ensureProductImages,
  verifyProductMedia,
  productImages,
  mediaFailure,
  nodeStatus,
  sourceFileName,
  imageMimeType,
  productMetafields,
  metafieldKey,
  productInput,
  sourceChecksum,
  IMPORT_REVISION,
};

/**
 * Writes one item using the writer registered for the job's resource.
 *
 * This is the seam the products-only pipeline never had: the job's `resource`
 * is finally used to choose a strategy. Products keep their existing path for
 * now, because that pipeline carries media verification and variant handling
 * that the writer contract does not model yet — porting it is a separate change
 * so this stays additive.
 */
async function importItemWithWriter(
  admin: ShopifyMediaClient,
  item: ImportItemRow,
  resource: string,
  connection: ChannelCredential,
) {
  const writer = getResourceWriter(resource);
  if (!writer) {
    // Should be unreachable: job creation rejects unknown resources. Failing
    // loudly beats silently doing nothing.
    throw new Error(`No import writer is registered for "${resource}"`);
  }

  const payload = item.payload as Record<string, unknown>;
  const context: ImportWriteContext = {
    admin,
    item,
    payload,
    resource,
    connection,
    findMapping: async () => {
      const mapping = await db.resourceMapping.findUnique({
        where: {
          connectionId_resourceType_externalId: {
            connectionId: connection.connectionId,
            resourceType: resource,
            externalId: item.externalId,
          },
        },
      });
      return mapping?.shopifyId ?? null;
    },
    recordMapping: (externalId, shopifyId, complete) =>
      recordResourceMapping(connection, resource, externalId, shopifyId, payload, complete),
    setStage: (stage) => setItemStage(item.id, stage),
    setImages: async (expected, attached) => {
      // Only the counters are recorded; the stage is the pipeline's to choose.
      await db.importItem.update({
        where: { id: item.id },
        data: { imagesExpected: expected, imagesAttached: attached },
      });
    },
  };

  try {
    const resolution = await writer.resolve(context);
    if (resolution.action === "skip") {
      await db.importItem.update({
        where: { id: item.id },
        data: { status: "SKIPPED", attempts: { increment: 1 } },
      });
      return;
    }

    const result = await writer.write(context, resolution.existingId);
    await db.importItem.update({
      where: { id: item.id },
      data: {
        // A resource that is still outstanding (media Shopify is processing)
        // must not be declared finished, or the repair that would fix it is
        // ruled out on the next run.
        status: !result.complete
          ? STATUS_VERIFYING
          : resolution.created
            ? "SUCCEEDED"
            : "UPDATED",
        stage: result.complete ? "DONE" : STAGE.DONE,
        shopifyId: result.shopifyId,
        error: result.warning ?? null,
        ...(result.images
          ? {
              imagesExpected: result.images.expected,
              imagesAttached: result.images.attached,
            }
          : {}),
        attempts: { increment: 1 },
      },
    });
  } catch (error) {
    await db.importItem.update({
      where: { id: item.id },
      data: {
        status: "FAILED",
        error: error instanceof Error ? error.message : "Unknown import error",
        attempts: { increment: 1 },
      },
    });
  }
}

export async function processImportJob(input: {
  jobId: string;
  connection: ChannelCredential;
}) {
  const job = await db.importJob.findFirst({
    where: { id: input.jobId, connectionId: input.connection.connectionId },
    include: {
      items: {
        where: { status: { in: ["PENDING", STATUS_VERIFYING] } },
        orderBy: { createdAt: "asc" },
        take: TICK_SIZE,
      },
    },
  });
  if (!job) throw new Error("Import job not found");
  if (job.items.length > 0) {
    await db.importJob.update({ where: { id: job.id }, data: { status: "RUNNING" } });
  }

  const { admin } = await adminFor(input.connection.shopDomain);

  // Products are independent, so a tick processes them concurrently. A tick used
  // to walk them one at a time, which meant the wall clock was the sum of every
  // product's network time rather than the slowest one. The bound keeps a tick
  // from opening more simultaneous uploads than Shopify is comfortable with.
  const CONCURRENCY = 3;
  for (let index = 0; index < job.items.length; index += CONCURRENCY) {
    const slice = job.items.slice(index, index + CONCURRENCY);
    await Promise.all(
      slice.map((item) => {
        // Products keep the original pipeline: it settles media across several
        // ticks, which the writer contract does not model yet. Every other
        // resource is dispatched through the registry.
        if (job.resource === "products") {
          return item.status === STATUS_VERIFYING
            ? // The product already exists; only its gallery is still settling.
              reconcileProductMedia(admin, item, input.connection, job.resource)
            : importItem(admin, item, job.resource, input.connection);
        }
        return importItemWithWriter(admin, item, job.resource, input.connection);
      }),
    );
    // Progress is persisted after each batch, so a poll taken while the run is
    // still in flight shows real numbers instead of zero-until-finished.
    await syncJobCounters(job.id);
  }
  await syncJobCounters(job.id);

  // The same shape the polling endpoint returns, including per-item detail, so
  // the SaaS can render every step of this tick immediately.
  return jobView(job.id, input.connection.connectionId);
}
