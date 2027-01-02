import type { ChannelCredential } from "../connection/connection.server";

/** The slice of the Shopify admin client a writer needs. */
export type AdminClient = {
  graphql: (
    query: string,
    options?: { variables?: Record<string, unknown> },
  ) => Promise<Response>;
};

/**
 * The subset of an import item row a writer reads.
 *
 * Deliberately minimal — a writer is handed what it needs to decide and write,
 * and nothing that would let it mutate the item's status itself. The pipeline
 * owns status; a writer only reports what happened.
 */
export type ImportItemRow = { id: string; externalId: string; payload: unknown };

/**
 * The contract every resource writer implements.
 *
 * Direct import began as a products-only pipeline and grew a `resource` argument
 * that was threaded through the job model, the mapping table and the tick loop
 * but never used to choose a strategy. This module is where that argument finally
 * selects the write.
 *
 * Splitting the write in two — `resolve` then `write` — is what makes retries and
 * partial failures safe for every resource, not just products:
 *
 *  1. `resolve` decides whether this is a create or an update. It must verify
 *     that a previously mapped Shopify object still exists; a merchant may have
 *     deleted it, and a stale mapping must not be reported as "already imported".
 *  2. `write` performs the mutation and records the mapping immediately, so a
 *     failure in a later stage still leaves a repairable object behind.
 */
export type ImportWriteContext = {
  admin: AdminClient;
  item: ImportItemRow;
  payload: Record<string, unknown>;
  resource: string;
  connection: ChannelCredential;
  /** Records the external-id → Shopify-id mapping. Called by writers. */
  recordMapping: (
    externalId: string,
    shopifyId: string,
    complete: boolean,
  ) => Promise<void>;
  /** Reports progress for the SaaS status card. */
  setStage: (stage: string) => Promise<void>;
  /** Records image counters for the status card. */
  setImages: (expected: number, attached: number) => Promise<void>;
  /**
   * The Shopify id this external id was last written to, or null when it has
   * never been imported.
   *
   * `resolve` needs this to tell an update from a create. The value is only a
   * claim: the merchant may have deleted the object since, so a writer that
   * reuses it must confirm it still resolves before treating it as an update.
   */
  findMapping: () => Promise<string | null>;
};

/**
 * The result of a write.
 *
 * `complete: false` maps to the connector's VERIFYING state: the object exists
 * but something is still outstanding (an image Shopify has not finished
 * processing, say), so the next tick must reconcile rather than declare the item
 * finished.
 */
export type ImportWriteResult = {
  shopifyId: string;
  created: boolean;
  /** Non-fatal problems worth showing the merchant. */
  warning?: string | null;
  /** Expected/attached image counts, when the resource carries media. */
  images?: { expected: number; attached: number; pending?: number };
  /** False while work is still outstanding and must be reconciled. */
  complete: boolean;
  /**
   * True when the item cannot proceed because of a source-data problem rather
   * than a transient Shopify failure (for example, a tracked WooCommerce item
   * whose source stock quantity is missing, or shared parent-managed inventory
   * that Shopify's variant model cannot represent). The item is marked FAILED
   * instead of VERIFYING so it is not retried indefinitely; the merchant
   * corrects the source and re-submits the affected inventory operation.
   */
  blocked?: boolean;
};

/**
 * Whether this item should be written now, or is already up to date.
 *
 * `write` is the normal answer, and the only one a writer may give on its own:
 * the connector does not decide what should be migrated. It decides create
 * versus update from what actually exists in Shopify — a mapped product the
 * merchant deleted has to be created again — and it never drops an item the
 * SaaS asked to have written.
 *
 * `skip` exists for a writer that was told explicitly that an item does not
 * need writing, and must not be used to second-guess the SaaS's selection.
 */
export type ImportResolution =
  | { action: "skip" }
  | { action: "write"; existingId: string | null; created: boolean };

export type ResourceWriter = {
  resource: string;
  /**
   * Sub-steps reported to the status card, in order. The SaaS renders these
   * verbatim, so they are data rather than copy baked into the panel.
   */
  stages: readonly string[];
  resolve: (context: ImportWriteContext) => Promise<ImportResolution>;
  write: (
    context: ImportWriteContext,
    existingId: string | null,
  ) => Promise<ImportWriteResult>;
  /**
   * Re-checks an item left in VERIFYING. Only resources with genuinely
   * asynchronous work (product media) need this; a resource without it settles
   * in a single pass.
   */
  reconcile?: (
    context: ImportWriteContext,
    shopifyId: string,
  ) => Promise<ImportWriteResult>;
};
