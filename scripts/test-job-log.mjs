// Behavioural checks for the import-job log shown in the embedded app.
//
// The log is the only place a merchant sees how their imports went, and it is
// a summary: the ten most recent runs, one row each, with the reason a run
// failed in the row itself. So the checks below are about what the log says
// as much as how it says it.
//
// Two of them guard real mistakes that shipped before:
//
//   - A completed job used to be rendered in the neutral tone, because the
//     status was compared against "CONNECTED" — a connection state, never a
//     job state. A finished import is the one thing a merchant looks for, so
//     it has to stand out.
//   - The failure a merchant needs is the reason, not a count. A row that
//     says "3 failed" and nothing else sends them looking for the detail
//     somewhere else, so the reason is carried in the row.
//
// The module under test is app/services/import/job-log.ts, bundled from
// source, so the test runs the code the connector actually runs.
//
// Run with:  node scripts/test-job-log.mjs
import { build } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const OUT_DIR = mkdtempSync(join(tmpdir(), "mm-job-log-"));
const ENTRY = new URL("../app/services/import/job-log.ts", import.meta.url)
  .pathname.replace(/^\/([A-Za-z]:)/, "$1");

const outfile = join(OUT_DIR, "job-log.mjs");
await build({
  entryPoints: [ENTRY],
  outfile,
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node20",
  logLevel: "error",
});

const {
  IMPORT_JOB_LOG_LIMIT,
  formatRelativeTime,
  jobFailure,
  jobResultCounts,
  jobStatusTone,
  progressPercent,
  resourceLabel,
  summarizeResult,
  truncate,
} = await import(pathToFileURL(outfile).href);

let failures = 0;
let checks = 0;
const ok = (label, condition, detail) => {
  checks += 1;
  if (condition) {
    console.log(`  ok    ${label}`);
    return;
  }
  failures += 1;
  console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
};

/** A job entry with everything set, so a check can change one field. */
const job = (overrides = {}) => ({
  resource: "products",
  status: "COMPLETED",
  totalItems: 10,
  processed: 10,
  succeeded: 8,
  updated: 1,
  failed: 1,
  skipped: 0,
  error: null,
  createdAt: new Date("2026-12-15T17:24:00Z"),
  items: [],
  ...overrides,
});

const failedItem = (externalId, error) => ({
  externalId,
  status: "FAILED",
  stage: null,
  error,
  shopifyId: null,
});

console.log("the log shows ten runs, newest first");
{
  ok(
    "the limit is ten",
    IMPORT_JOB_LOG_LIMIT === 10,
    String(IMPORT_JOB_LOG_LIMIT),
  );
}

console.log("\na finished job is not shown in the neutral tone");
{
  ok("a completed job reads as a success", jobStatusTone("COMPLETED") === "success");
  ok("a failed job reads as a failure", jobStatusTone("FAILED") === "critical");
  ok("a running job reads as in progress", jobStatusTone("RUNNING") === "info");
  ok("a queued job reads as waiting", jobStatusTone("QUEUED") === "caution");
  ok("a paused job reads as attention", jobStatusTone("PAUSED") === "warning");
  ok("a pending job reads as neutral", jobStatusTone("PENDING") === "neutral");
}

console.log("\nresources are named the way a merchant would say them");
{
  ok("products are plural", resourceLabel("products") === "Products");
  ok("articles are plural", resourceLabel("articles") === "Articles");
  ok("collections are plural", resourceLabel("collections") === "Collections");
  ok(
    "an unknown resource is still title-cased",
    resourceLabel("gifts") === "Gifts",
  );
  ok("an empty resource has a name", resourceLabel("") === "Content");
}

console.log("\na row says what happened, and only what happened");
{
  const counts = jobResultCounts(job());
  ok("succeeded items count as created", counts.created === 8);
  ok("updated items count as updated", counts.updated === 1);
  ok("skipped items count as skipped", counts.skipped === 0);
  ok("failed items count as failed", counts.failed === 1);

  const summary = summarizeResult(counts);
  ok(
    "the summary names what happened",
    summary === "8 created · 1 updated · 1 failed",
    summary,
  );
  ok("the summary leaves out the zeroes", !summary.includes("skipped"), summary);
  ok(
    "a run that did nothing says so",
    summarizeResult({ created: 0, updated: 0, skipped: 0, failed: 0 }) ===
      "nothing imported yet",
  );
}

console.log("\nthe reason a run failed is in the row");
{
  ok(
    "a job-level error is the reason shown",
    jobFailure(job({ error: "Shopify rejected the batch" }))?.message ===
      "Shopify rejected the batch",
  );
  ok(
    "a job-level error wins over an item error",
    jobFailure(
      job({
        error: "Shopify rejected the batch",
        items: [failedItem("1", "Item failed")],
      }),
    )?.message === "Shopify rejected the batch",
  );
  ok(
    "the first failed item is the reason shown",
    jobFailure(job({ items: [failedItem("1", "Title is too long")] }))?.message ===
      "Title is too long",
  );
  ok(
    "the other failures are counted",
    jobFailure(
      job({
        items: [
          failedItem("1", "Title is too long"),
          failedItem("2", "Price is invalid"),
        ],
      }),
    )?.remaining === 1,
  );
  ok("a clean run has no failure", jobFailure(job()) === null);
  ok(
    "a failed item without a message is not a reason",
    jobFailure(job({ items: [failedItem("1", null)] })) === null,
  );
}

console.log("\none row cannot stretch the table");
{
  ok(
    "a short message is left alone",
    truncate("Title is too long") === "Title is too long",
  );
  const long = truncate("x".repeat(200));
  ok(
    "a long message is cut with an ellipsis",
    long.length === 60 && long.endsWith("…"),
    `${long.length} chars`,
  );
  ok(
    "a message with a stack trace is collapsed to one line",
    truncate("Bad input\n    at Object.run\n    at Object.next") ===
      "Bad input at Object.run at Object.next",
  );
}

console.log("\nprogress is a percentage of the run");
{
  ok(
    "a run with no items is at zero",
    progressPercent(job({ totalItems: 0, processed: 0 })) === 0,
  );
  ok("a finished run is at a hundred", progressPercent(job()) === 100);
  ok(
    "a half-finished run is in the middle",
    progressPercent(job({ totalItems: 10, processed: 5 })) === 50,
  );
  ok(
    "progress never goes past a hundred",
    progressPercent(job({ totalItems: 10, processed: 20 })) === 100,
  );
  ok(
    "progress never goes below zero",
    progressPercent(job({ totalItems: 10, processed: -5 })) === 0,
  );
}

console.log("\nwhen a run happened is said in relative words");
{
  const now = Date.parse("2026-12-15T18:00:00Z");
  const ago = (seconds) => formatRelativeTime(new Date(now - seconds * 1000), now);

  ok("a run that just happened is 'just now'", ago(5) === "just now", ago(5));
  ok("a run an hour ago is counted in minutes", ago(120) === "2m ago", ago(120));
  ok(
    "a run that day is counted in hours",
    ago(3 * 3600) === "3h ago",
    ago(3 * 3600),
  );
  ok(
    "a run this week is counted in days",
    ago(3 * 86400) === "3d ago",
    ago(3 * 86400),
  );
  ok(
    "a run older than a week falls back to a date",
    /\d/.test(ago(30 * 86400)) && !ago(30 * 86400).includes("ago"),
    ago(30 * 86400),
  );
  ok(
    "an unreadable date is not shown as a number",
    formatRelativeTime("not a date", now) === "—",
  );
}

rmSync(OUT_DIR, { recursive: true, force: true });

if (failures > 0) {
  console.error(`\n${failures} of ${checks} job log checks failed.`);
  process.exit(1);
}
console.log(`\nAll ${checks} job log checks passed.`);
