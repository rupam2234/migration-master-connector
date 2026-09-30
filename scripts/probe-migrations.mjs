// Reports which Prisma migrations the live database has actually applied, and
// whether the ImportItem columns the connector writes exist yet. Read-only.
//
//   node --env-file=.env.local scripts/probe-migrations.mjs
import "dotenv/config";
import { PrismaClient } from "@prisma/client";

const params = new URLSearchParams();
for (const [key, value] of new URL(process.env.DATABASE_URL).searchParams) {
  params.set(key, value);
}
if (!params.has("sslmode")) params.set("sslmode", "require");
if (!params.has("channel_binding")) params.set("channel_binding", "require");
if (!params.has("pgbouncer")) params.set("pgbouncer", "true");
const url = `${process.env.DATABASE_URL.replace(/\?.*$/, "")}?${params}`;

const db = new PrismaClient({ datasources: { db: { url } } });

async function withRetry(label, fn) {
  let lastError;
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
    }
  }
  console.error(`${label} failed:`, lastError?.message?.split("\n")[0]);
  return null;
}

try {
  const applied = await withRetry("migrations", () =>
    db.$queryRawUnsafe(
      `SELECT migration_name, finished_at, rolled_back_at
         FROM "_prisma_migrations" ORDER BY started_at`,
    ),
  );
  console.log("applied migrations:");
  for (const row of applied ?? []) {
    console.log(
      `  ${row.migration_name} finished=${row.finished_at ?? "PENDING"} rolledBack=${Boolean(row.rolled_back_at)}`,
    );
  }

  for (const table of ["ImportItem", "ImportJob"]) {
    const columns = await withRetry(table, () =>
      db.$queryRawUnsafe(
        `SELECT column_name FROM information_schema.columns
          WHERE table_name = $1 ORDER BY ordinal_position`,
        table,
      ),
    );
    console.log(`\n${table} columns: ${(columns ?? []).map((c) => c.column_name).join(", ")}`);
  }
} catch (error) {
  console.error("error:", error.message);
  process.exitCode = 1;
} finally {
  await db.$disconnect();
}
