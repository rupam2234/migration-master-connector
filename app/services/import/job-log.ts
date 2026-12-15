/**
 * Formatting helpers for the import-job log in the embedded app.
 *
 * The log is a summary of what happened, not an archive: a merchant opening the
 * app wants to see "did my last import work, and what failed if it did" — not
 * fifty stacked cards of history. These helpers keep that summary honest and
 * keep the formatting decisions out of the route component, so they can be
 * tested without rendering anything.
 */

/**
 * How many import jobs the embedded log shows.
 *
 * The list is ordered newest first, so this is the ten most recent runs. Older
 * runs stay available in the Migration Master dashboard; the embedded app is
 * not the place to page through history.
 */
export const IMPORT_JOB_LOG_LIMIT = 10;

/**
 * Upper bound on rows the log will ever read.
 *
 * The limit exists to keep the table short, not to allow an unbounded query,
 * so it is clamped before it reaches the database.
 */
export const MAX_IMPORT_JOB_LOG_ROWS = 50;

/** The tones Polaris accepts for badges, progress and text. */
export type JobLogTone =
  | "auto"
  | "neutral"
  | "info"
  | "success"
  | "caution"
  | "warning"
  | "critical";

export type JobLogItem = {
  externalId: string;
  status: string;
  stage: string | null;
  error: string | null;
  shopifyId: string | null;
};

export type JobLogEntry = {
  resource: string;
  status: string;
  totalItems: number;
  processed: number;
  succeeded: number;
  updated: number;
  failed: number;
  skipped: number;
  error: string | null;
  createdAt: Date | string;
  items: JobLogItem[];
};

/** How each import resource is named in the log. */
const RESOURCE_LABELS: Record<string, string> = {
  articles: "Articles",
  collections: "Collections",
  coupons: "Coupons",
  customers: "Customers",
  orders: "Orders",
  pages: "Pages",
  products: "Products",
};

/**
 * The label for a resource.
 *
 * Known resources get their proper plural name. An unknown one is title-cased
 * rather than shown raw, so the table never leaks a lower-case identifier
 * such as "collection" or a resource that has since been renamed.
 */
export function resourceLabel(resource: string): string {
  const known = RESOURCE_LABELS[resource];
  if (known) return known;

  const trimmed = resource.trim();
  if (!trimmed) return "Content";
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

/**
 * The tone a job status is shown in.
 *
 * The old UI compared the status against "CONNECTED", which is a connection
 * state and never a job state, so every finished job was rendered as neutral.
 * A completed import is the one thing a merchant looks for, so it has to stand
 * out.
 */
export function jobStatusTone(status: string): JobLogTone {
  switch (status) {
    case "COMPLETED":
      return "success";
    case "FAILED":
      return "critical";
    case "RUNNING":
      return "info";
    case "QUEUED":
      return "caution";
    case "PAUSED":
      return "warning";
    default:
      // PENDING, and anything a future version adds.
      return "neutral";
  }
}

export type JobResultCounts = {
  created: number;
  updated: number;
  skipped: number;
  failed: number;
};

/** The four counts the log shows for a run. */
export function jobResultCounts(entry: JobLogEntry): JobResultCounts {
  return {
    created: entry.succeeded,
    updated: entry.updated,
    skipped: entry.skipped,
    failed: entry.failed,
  };
}

/**
 * A one-line summary of what a run did.
 *
 * Only the counts that are not zero appear: a row reading "12 created" is
 * easier to scan than "12 created · 0 updated · 0 skipped · 0 failed".
 */
export function summarizeResult(counts: JobResultCounts): string {
  const parts: string[] = [];
  if (counts.created > 0) parts.push(`${counts.created} created`);
  if (counts.updated > 0) parts.push(`${counts.updated} updated`);
  if (counts.skipped > 0) parts.push(`${counts.skipped} skipped`);
  if (counts.failed > 0) parts.push(`${counts.failed} failed`);
  return parts.length > 0 ? parts.join(" · ") : "nothing imported yet";
}

export type JobFailure = {
  message: string;
  /** How many further failures are not shown inline. */
  remaining: number;
};

/**
 * The failure worth putting in front of the merchant.
 *
 * A job-level error is what stopped the whole run, so it wins over any single
 * item error. Otherwise the first failed item is shown, with a count of the
 * others behind it.
 */
export function jobFailure(entry: JobLogEntry): JobFailure | null {
  if (entry.error && entry.error.trim()) {
    return { message: entry.error.trim(), remaining: 0 };
  }

  const failed = entry.items.filter(
    (item) => item.status === "FAILED" && item.error && item.error.trim(),
  );
  if (failed.length === 0) return null;

  return {
    message: failed[0].error!.trim(),
    remaining: failed.length - 1,
  };
}

/**
 * Shortens a message so one row cannot stretch the table.
 *
 * Whitespace is collapsed first: Shopify error payloads are often a single
 * long sentence with a stack trace underneath it, and the stack trace is not
 * what the merchant needs to read here.
 */
export function truncate(text: string, max = 60): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1).trimEnd()}…`;
}

/** How far through a run is, as a percentage. */
export function progressPercent(entry: JobLogEntry): number {
  if (!entry.totalItems) return 0;
  const percent = Math.round((entry.processed / entry.totalItems) * 100);
  return Math.min(100, Math.max(0, percent));
}

/**
 * How long ago a run started, in words.
 *
 * The label is relative to the browser's clock, so it is produced on the client
 * only — rendering it during SSR would bake the server's clock into the HTML
 * and then disagree with the browser on hydration.
 *
 * Anything older than a week falls back to a date: "43d ago" stops being
 * useful once it is that far away.
 */
export function formatRelativeTime(createdAt: Date | string, now: number): string {
  const then =
    createdAt instanceof Date ? createdAt.getTime() : new Date(createdAt).getTime();
  if (!Number.isFinite(then)) return "—";

  const seconds = Math.round((now - then) / 1000);
  if (seconds < 60) return "just now";

  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;

  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;

  return new Date(then).toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}
