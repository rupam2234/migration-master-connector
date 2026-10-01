import type { ResourceWriter } from "./resource-writer";
import { articleWriter } from "./writers/articles";
import { collectionWriter } from "./writers/collections";
import { couponWriter } from "./writers/coupons";
import { customerWriter } from "./writers/customers";
import { orderWriter } from "./writers/orders";
import { pageWriter } from "./writers/pages";

/**
 * The writers direct import can dispatch to, keyed by resource.
 *
 * This is the single place that decides which strategy an import item gets. The
 * tick loop used to call `importItem()` directly, which ignored the job's
 * `resource` and always wrote a product — a job created for a page would have
 * been sent to `productSet` and failed with a confusing validation error.
 *
 * The SaaS is told about this list so it can reject an unsupported resource at
 * the door rather than half way through a run.
 */
const WRITERS: Record<string, ResourceWriter> = {
  collections: collectionWriter,
  pages: pageWriter,
  articles: articleWriter,
  customers: customerWriter,
  coupons: couponWriter,
  orders: orderWriter,
  /**
   * Products are not in this map yet. The existing product pipeline is the
   * reference implementation and carries media verification, variant images and
   * collection attachment that the writer contract does not yet model. It keeps
   * its own path until it is ported unchanged behind the same contract, so this
   * registry is additive rather than a rewrite of working code.
   */
};

export function getResourceWriter(resource: string): ResourceWriter | null {
  return WRITERS[resource] ?? null;
}

/** Resources the connector can write, for the SaaS to validate against. */
export function supportedImportResources(): string[] {
  return Object.keys(WRITERS).sort();
}

/** True when the resource has a writer here. Products are handled separately. */
export function isSupportedImportResource(resource: string): boolean {
  return resource === "products" || resource in WRITERS;
}
