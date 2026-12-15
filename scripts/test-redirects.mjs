// Behavioural checks for URL redirects.
//
// Redirects are the one part of an import that touches something the merchant
// did not ask for by name: a path on their store starts answering for a URL
// that used to live on the old site. So the checks below are about what does
// NOT happen as much as what does — a redirect is never created without the
// SaaS asking for one, never pointed at a path, and never duplicated when the
// same page is imported twice.
//
// The module under test is the shared writer helper and the page writer, both
// bundled from source, so the test runs the code the connector actually runs.
//
// Run with:  node scripts/test-redirects.mjs
import { build } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const OUT_DIR = mkdtempSync(join(tmpdir(), "mm-redirects-"));
const ENTRY = new URL(
  "../app/services/import/writers/pages.ts",
  import.meta.url,
).pathname.replace(/^\/([A-Za-z]:)/, "$1");

const outfile = join(OUT_DIR, "pages-writer.mjs");
await build({
  entryPoints: [ENTRY],
  outfile,
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node20",
  logLevel: "error",
});

const { __testing } = await import(pathToFileURL(outfile).href);
const { createRedirect, redirectSourcePath } = __testing;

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

const json = (body) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

/**
 * A fake Shopify admin client.
 *
 * It records every mutation it is asked to run and answers the redirect lookup
 * with whatever redirects the test has registered, so the test can assert on
 * what would really have been sent to Shopify.
 */
function fakeAdmin(options = {}) {
  const calls = [];
  const redirects = options.redirects ?? [];
  const admin = {
    calls,
    async graphql(query, opts) {
      calls.push({ query, variables: opts?.variables ?? {} });
      if (query.includes("urlRedirects(")) {
        const search = String(opts?.variables?.query ?? "");
        const path = search.match(/path:"([^"]+)"/)?.[1];
        const node = redirects.find((entry) => entry.path === path);
        return json({ data: { urlRedirects: { nodes: node ? [node] : [] } } });
      }
      if (query.includes("urlRedirectCreate")) {
        if (options.createError) {
          return json({
            data: {
              urlRedirectCreate: {
                urlRedirect: null,
                userErrors: [{ field: ["path"], message: options.createError }],
              },
            },
          });
        }
        return json({
          data: {
            urlRedirectCreate: {
              urlRedirect: {
                id: "gid://shopify/UrlRedirect/1",
                path: opts?.variables?.urlRedirect?.path,
                target: opts?.variables?.urlRedirect?.target,
              },
              userErrors: [],
            },
          },
        });
      }
      if (query.includes("urlRedirectUpdate")) {
        return json({
          data: {
            urlRedirectUpdate: {
              urlRedirect: {
                id: opts?.variables?.id,
                path: opts?.variables?.urlRedirect?.path,
                target: opts?.variables?.urlRedirect?.target,
              },
              userErrors: [],
            },
          },
        });
      }
      return json({ data: {} });
    },
  };
  return admin;
}

console.log("redirectSourcePath reads the SaaS's instruction");
{
  ok(
    "a path is taken as given",
    redirectSourcePath({ redirect: { from: "/old-page" } }) === "/old-page",
  );
  ok(
    "a missing leading slash is added",
    redirectSourcePath({ redirect: { from: "old-page" } }) === "/old-page",
  );
  ok(
    "a trailing slash is dropped",
    redirectSourcePath({ redirect: { from: "/old-page/" } }) === "/old-page",
  );
  ok("no instruction means no redirect", redirectSourcePath({}) === "");
  ok(
    "a non-object instruction is ignored",
    redirectSourcePath({ redirect: "yes" }) === "",
  );
  ok(
    "the site root is not redirectable",
    redirectSourcePath({ redirect: { from: "/" } }) === "",
  );
}

console.log("\na redirect is created for the path it was asked for");
{
  const admin = fakeAdmin();
  const outcome = await createRedirect(admin, {
    from: "/old-page",
    target: "/pages/new-page",
  });
  const create = admin.calls.find((call) =>
    call.query.includes("urlRedirectCreate"),
  );
  ok("the redirect was created", outcome.ok, outcome.error);
  ok(
    "the path is the old one",
    create?.variables?.urlRedirect?.path === "/old-page",
    JSON.stringify(create?.variables),
  );
  ok(
    "the target is the new page",
    create?.variables?.urlRedirect?.target === "/pages/new-page",
  );
}

console.log("\na second import of the same page does not duplicate the redirect");
{
  const admin = fakeAdmin({
    redirects: [
      {
        id: "gid://shopify/UrlRedirect/9",
        path: "/old-page",
        target: "/pages/new-page",
      },
    ],
  });
  const outcome = await createRedirect(admin, {
    from: "/old-page",
    target: "/pages/new-page",
  });
  const created = admin.calls.filter((call) =>
    call.query.includes("urlRedirectCreate"),
  );
  const updated = admin.calls.filter((call) =>
    call.query.includes("urlRedirectUpdate"),
  );
  ok("the redirect is accepted", outcome.ok, outcome.error);
  ok("nothing was created again", created.length === 0);
  ok("nothing had to be changed", updated.length === 0);
}

console.log("\na redirect that points elsewhere is repointed");
{
  const admin = fakeAdmin({
    redirects: [
      {
        id: "gid://shopify/UrlRedirect/9",
        path: "/old-page",
        target: "/pages/old-target",
      },
    ],
  });
  const outcome = await createRedirect(admin, {
    from: "/old-page",
    target: "/pages/new-page",
  });
  const update = admin.calls.find((call) =>
    call.query.includes("urlRedirectUpdate"),
  );
  ok("the redirect is accepted", outcome.ok, outcome.error);
  ok(
    "the existing redirect was updated",
    update?.variables?.urlRedirect?.target === "/pages/new-page",
    JSON.stringify(update?.variables),
  );
}

console.log("\na path taken by another redirect is not left broken");
{
  // Shopify allows one redirect per path. The lookup misses it, the create is
  // rejected, and the redirect that holds the path has to be repointed.
  const admin = fakeAdmin({ createError: "Path has already been taken" });
  admin.graphql = async (query, opts) => {
    admin.calls.push({ query, variables: opts?.variables ?? {} });
    if (query.includes("urlRedirects(")) {
      const search = String(opts?.variables?.query ?? "");
      const path = search.match(/path:"([^"]+)"/)?.[1];
      // The first lookup finds nothing; the retry after the rejection does.
      const seen = admin.calls.filter((call) =>
        call.query.includes("urlRedirects("),
      ).length;
      const node =
        seen > 1
          ? { id: "gid://shopify/UrlRedirect/7", path, target: "/pages/stale" }
          : null;
      return json({ data: { urlRedirects: { nodes: node ? [node] : [] } } });
    }
    if (query.includes("urlRedirectCreate")) {
      return json({
        data: {
          urlRedirectCreate: {
            urlRedirect: null,
            userErrors: [
              { field: ["path"], message: "Path has already been taken" },
            ],
          },
        },
      });
    }
    if (query.includes("urlRedirectUpdate")) {
      return json({
        data: {
          urlRedirectUpdate: {
            urlRedirect: {
              id: opts?.variables?.id,
              path: opts?.variables?.urlRedirect?.path,
              target: opts?.variables?.urlRedirect?.target,
            },
            userErrors: [],
          },
        },
      });
    }
    return json({ data: {} });
  };

  const outcome = await createRedirect(admin, {
    from: "/old-page",
    target: "/pages/new-page",
  });
  const update = admin.calls.find((call) =>
    call.query.includes("urlRedirectUpdate"),
  );
  ok("the redirect is accepted", outcome.ok, outcome.error);
  ok(
    "the redirect holding the path was repointed",
    update?.variables?.urlRedirect?.target === "/pages/new-page",
    JSON.stringify(update?.variables),
  );
}

console.log("\na rejected redirect is reported rather than swallowed");
{
  const admin = fakeAdmin({ createError: "Not authorized" });
  const outcome = await createRedirect(admin, {
    from: "/old-page",
    target: "/pages/new-page",
  });
  ok("the failure is reported", outcome.ok === false);
  ok(
    "the reason is kept",
    outcome.ok === false && outcome.error.includes("Not authorized"),
    outcome.ok ? "" : outcome.error,
  );
}

console.log("\nnothing is created without an instruction");
{
  const admin = fakeAdmin();
  const outcome = await createRedirect(admin, {
    from: "",
    target: "/pages/new-page",
  });
  const creates = admin.calls.filter((call) =>
    call.query.includes("urlRedirectCreate"),
  );
  ok("the redirect is refused", outcome.ok === false);
  ok("Shopify was not called", creates.length === 0);
}

rmSync(OUT_DIR, { recursive: true, force: true });

console.log(
  failures === 0
    ? `\nAll ${checks} checks passed.`
    : `\n${failures} of ${checks} checks FAILED.`,
);
process.exit(failures === 0 ? 0 : 1);
