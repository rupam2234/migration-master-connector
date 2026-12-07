// Read-only: reports which access scopes each connected store currently holds.
//
// `Session.scope` is kept current by the app/scopes_update webhook, so this is
// the authoritative answer to "does this merchant still need to re-authorise
// after a scope change?" — no access tokens are read or printed.
//
//   node --env-file=.env scripts/probe-scopes.mjs
import { PrismaClient } from "@prisma/client";

if (!process.env.DATABASE_URL) {
  console.error(
    "DATABASE_URL is not set. Run with --env-file=.env (.env.local holds only\n" +
      "VERCEL_OIDC_TOKEN, so it connects to a different database entirely).",
  );
  process.exit(1);
}
console.log(`database: ${new URL(process.env.DATABASE_URL).host}`);

const NEEDED_NOW = [
  "write_discounts",
  "write_customers",
  "write_draft_orders",
];
// Already held before this change, so these resources work either way.
const ALREADY = ["write_content", "write_products"];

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
    const held = new Set(
      (session.scope ?? "")
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean),
    );
    const missing = NEEDED_NOW.filter((scope) => !held.has(scope));
    const have = ALREADY.filter((scope) => held.has(scope));

    console.log(`\n${session.shop}`);
    console.log(`  granted: ${session.scope || "(not recorded)"}`);
    console.log(`  working without reconnect: ${have.join(", ") || "none"}`);
    console.log(
      missing.length
        ? `  NEEDS RECONNECT for: ${missing.join(", ")}`
        : "  up to date — no reconnect needed",
    );
  }
} finally {
  await prisma.$disconnect();
}
