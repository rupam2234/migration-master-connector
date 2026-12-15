// Read-only: reports which access scopes each connected store currently holds.
//
// `Session.scope` is kept current by the app/scopes_update webhook, so this is
// the authoritative answer to "does this merchant still need to re-authorise
// after a scope change?" — no access tokens are read or printed.
//
// The required list comes from the app's own source of truth
// (`app/scopes.server.ts`), so this cannot drift from what the app actually
// asks Shopify for.
//
//   node --env-file=.env scripts/probe-scopes.mjs
import { PrismaClient } from "@prisma/client";
import { missingScopes, readCodeScopes } from "./scope-source.mjs";

if (!process.env.DATABASE_URL) {
  console.error(
    "DATABASE_URL is not set. Run with --env-file=.env (.env.local holds only\n" +
      "VERCEL_OIDC_TOKEN, so it connects to a different database entirely).",
  );
  process.exit(1);
}
console.log(`database: ${new URL(process.env.DATABASE_URL).host}`);

const REQUIRED = readCodeScopes();

const params = new URLSearchParams(process.env.DATABASE_URL);
params.set("pgbouncer", "false");
// Prisma reaches Postgres over TCP, and this host sits behind a pgbouncer that
// only speaks the pooled protocol for app traffic. Dropping the pooler from the
// hostname gets a direct connection for a one-off query.
const direct = new URL(process.env.DATABASE_URL);
direct.hostname = direct.hostname.replace("-pooler", "");
direct.search = params.toString();

const prisma = new PrismaClient({ datasourceUrl: direct.toString() });
try {
  const sessions = await prisma.session.findMany({
    select: { shop: true, scope: true },
  });

  if (sessions.length === 0) {
    console.log("\nno Shopify sessions stored yet");
  }

  for (const session of sessions) {
    const missing = missingScopes(session.scope, REQUIRED);

    console.log(`\n${session.shop}`);
    console.log(`  granted: ${session.scope || "(not recorded)"}`);
    if (missing === null) {
      console.log(
        "  scope unknown — the session predates scope tracking, so this store\n" +
          "  has to re-authorise for the app to be sure what it holds",
      );
    } else if (missing.length === 0) {
      console.log("  up to date — no reconnect needed");
    } else {
      console.log(`  NEEDS RECONNECT for: ${missing.join(", ")}`);
      console.log(
        "  → the dashboard's Connect link re-authorises the store; without it\n" +
          "    these resources fail with \"Not authorized\" part way through",
      );
    }
  }
} finally {
  await prisma.$disconnect();
}
