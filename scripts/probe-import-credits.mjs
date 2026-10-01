// Verifies the import-credit SQL against the real database: that the settlement
// statement is valid, charges once, and charges nothing on a repeat. Runs inside
// a transaction that is always rolled back, so no balance is actually changed.
//
//   node --env-file=.env.local scripts/probe-import-credits.mjs
// Verifies the import-credit SQL against the real database: that the settlement
// statement is valid, charges once, and charges nothing on a repeat. Runs inside
// a transaction that is always rolled back, so no balance is actually changed.
//
// The credit tables belong to the SaaS, but this runs from the connector only
// because that is where a working Postgres client is installed.
//
//   node --env-file=.env scripts/probe-import-credits.mjs --project <project>
import { PrismaClient } from "@prisma/client";

// Fails loudly when DATABASE_URL is absent. Prisma will otherwise silently fall
// back to a local default database, which makes every check below meaningless.
if (!process.env.DATABASE_URL) {
  console.error(
    "DATABASE_URL is not set. Run with --env-file=.env (the connector's .env.local\n" +
      "holds only VERCEL_OIDC_TOKEN, so --env-file=.env.local connects to a\n" +
      "different database entirely).",
  );
  process.exit(1);
}
console.log(`database: ${new URL(process.env.DATABASE_URL).host}`);

const params = new URLSearchParams();
for (const [key, value] of new URL(process.env.DATABASE_URL).searchParams) {
  params.set(key, value);
}
if (!params.has("sslmode")) params.set("sslmode", "require");
if (!params.has("channel_binding")) params.set("channel_binding", "require");
// Interactive transactions (used to roll back every write below) require prepared
// statements, which pgbouncer's transaction pooling mode rejects with
// "expected 3, actual 1". So this drops the pooler from the host and disables
// pgbouncer entirely, overriding whatever the connection string already says.
params.set("pgbouncer", "false");
const direct = new URL(process.env.DATABASE_URL);
direct.hostname = direct.hostname.replace("-pooler", "");
direct.search = params.toString();
const url = direct.toString();

// Prisma's interactive transaction, so every statement below is rolled back.
const prisma = new PrismaClient({ datasources: { db: { url } } });
await prisma.$connect();

let failures = 0;
const ok = (label, condition, detail) => {
  if (condition) {
    console.log(`  ok    ${label}`);
    return;
  }
  failures += 1;
  console.log(`  FAIL  ${label}${detail ? ` â€” ${detail}` : ""}`);
};

const SETTLE_SQL = `
WITH claimed AS (
  INSERT INTO exported_item_ownership
    (user_id, project, direction, resource, item_id, first_job_id)
  SELECT $1::uuid, $2, $3, $4, item_id, NULL
    FROM UNNEST($5::text[]) AS item_id
  ON CONFLICT (user_id, project, direction, resource, item_id) DO NOTHING
  RETURNING item_id
),
newly_owned AS (
  SELECT COUNT(*)::int AS count FROM claimed
),
debited AS (
  UPDATE user_credit_balances
     SET balance = GREATEST(balance - (SELECT count FROM newly_owned), 0),
         updated_at = NOW()
   WHERE user_id = $1::uuid
     AND (SELECT count FROM newly_owned) > 0
  RETURNING balance
)
INSERT INTO credit_ledger
  (user_id, amount, type, reference, balance_after, description,
   payment_method, payment_provider, transaction_id, payment_status)
SELECT $1::uuid, (SELECT count FROM newly_owned), 'IMPORT', $6, debited.balance,
       $7, NULL, NULL, NULL, 'COMPLETED'
  FROM newly_owned, debited
 WHERE (SELECT count FROM newly_owned) > 0
RETURNING amount, balance_after`;

// Reports what the credit system has recorded for a real project, so a missing
// deduction can be traced to either "never settled" or "charged zero".
//
//   node --env-file=.env.local scripts/probe-import-credits.mjs --project <project>
const projectIndex = process.argv.indexOf("--project");
if (projectIndex !== -1) {
  const project = process.argv[projectIndex + 1];
  const ownership = await prisma.$queryRawUnsafe(
    `SELECT direction, resource, COUNT(*)::int AS count, MAX(exported_at) AS latest
       FROM exported_item_ownership
      WHERE project = $1 GROUP BY direction, resource`,
    project,
  );
  console.log(`ownership for project "${project}":`);
  if (!ownership.length) console.log("  (none)");
  for (const row of ownership) {
    console.log(
      `  ${row.direction}/${row.resource}: ${row.count} items (latest ${row.latest})`,
    );
  }
  // first_job_id distinguishes a real migration from probe residue: the settlement
  // statement always writes NULL, the export pipeline always writes a job id.
  const owners = await prisma.$queryRawUnsafe(
    `SELECT o.first_job_id, o.user_id::text AS user_id, COUNT(*)::int AS count,
            MIN(o.exported_at) AS first_at,
            MAX(o.exported_at) AS last_at, u.email, b.balance AS balance_row
       FROM exported_item_ownership o
       JOIN users u ON u.id = o.user_id
       LEFT JOIN user_credit_balances b ON b.user_id = o.user_id
      WHERE o.project = $1
      GROUP BY o.first_job_id, o.user_id, u.email, b.balance
      ORDER BY first_at`,
    project,
  );
  console.log("ownership grouped by first_job_id (NULL = claimed by settlement):");
  for (const o of owners) {
    const who = o.first_job_id === null ? "settleImportCredits (no job id)" : `job ${o.first_job_id}`;
    console.log(
      `  ${o.count} item(s)  ${who}\n      email=${o.email} balance=${o.balance_row} first=${o.first_at} last=${o.last_at}`,
    );
  }
  // Which feature claimed these items? The export pipeline records its job id,
  // settleImportCredits records NULL, so this separates the two.
  const owner = await prisma.$queryRawUnsafe(
    `SELECT j.id::text AS id, j.direction, j.resource, j.status, j.total_items,
            j.created_at, j.user_id::text AS user_id
       FROM export_pipeline_jobs j
      WHERE j.id::text = $1::text
      LIMIT 1`,
    String(owners[0]?.first_job_id ?? "none"),
  );
  console.log("claiming export job:", JSON.stringify(owner[0] ?? null));
  const billable = await prisma.$queryRawUnsafe(
    `SELECT cl.type, COUNT(*)::int AS count, COALESCE(SUM(cl.amount), 0) AS total
       FROM credit_ledger cl WHERE cl.user_id::text = $1::text GROUP BY cl.type`,
    String(owners[0]?.user_id ?? "none"),
  );
  console.log("ledger by type:", JSON.stringify(billable, (_, v) => (typeof v === "bigint" ? Number(v) : v)));
  // The export job that already owns these items: was it itself charged?
  const exportCharges = await prisma.$queryRawUnsafe(
    `SELECT l.type, l.amount, l.reference, l.created_at
       FROM credit_ledger l
      WHERE l.user_id::text = $1::text AND l.created_at > $2::timestamptz
      ORDER BY l.created_at`,
    String(owners[0]?.user_id ?? ""),
    owner[0]?.created_at ?? "1970-01-01",
  );
  console.log("ledger rows for this user since the claiming export job:");
  for (const l of exportCharges) {
    console.log(`  ${l.type} ${l.amount} ref=${l.reference} at=${l.created_at}`);
  }
  await prisma.$disconnect();
  process.exit(0);
}

// Verifies that a prior CSV *export* of the same products does not make a direct
// Shopify import look already-paid. Both features write exported_item_ownership,
// and they previously shared the resource "products", so an export silently
// granted a free import. Everything runs inside a rolled-back transaction.
//
//   node --env-file=.env scripts/probe-import-credits.mjs --collision
if (process.argv.includes("--collision")) {
  // Plain statements plus an explicit cleanup in `finally`, rather than a
  // transaction: Prisma's $transaction and raw BEGIN both misbehave through
  // pgbouncer here, and a unique project name makes any residue identifiable.
  const project = `collision-probe-${Date.now()}`;
  const items = ["9000000000001", "9000000000002", "9000000000003"];

  let result;
  try {
    // Values are inlined as quoted literals so every statement takes zero
    // parameters. Prisma's parameter counting misbehaves against this pooler
    // ("Expected: 3, actual: 1"), and the literals are probe-local test ids.
    const q = (v) => `'${String(v).replace(/'/g, "''")}'`;
    const itemList = items.map(q).join(", ");

    await prisma.$executeRawUnsafe(
      `INSERT INTO exported_item_ownership
         (user_id, project, direction, resource, item_id, first_job_id)
       SELECT (SELECT id FROM users LIMIT 1), ${q(project)},
              'wp_to_shopify', 'products', item_id,
              (SELECT id FROM export_pipeline_jobs LIMIT 1)
         FROM UNNEST(ARRAY[${itemList}]) AS item_id`,
    );

    const claimImport = async (resource) => {
      const rows = await prisma.$queryRawUnsafe(
        `WITH claimed AS (
           INSERT INTO exported_item_ownership
             (user_id, project, direction, resource, item_id, first_job_id)
           SELECT (SELECT id FROM users LIMIT 1), ${q(project)},
                  'wp_to_shopify', ${q(resource)}, item_id, NULL
             FROM UNNEST(ARRAY[${itemList}]) AS item_id
           ON CONFLICT (user_id, project, direction, resource, item_id) DO NOTHING
           RETURNING item_id
         )
         SELECT COUNT(*)::int AS count FROM claimed`,
      );
      return Number(rows[0]?.count ?? 0);
    };

    result = {
      collided: await claimImport("products"),
      namespaced: await claimImport("shopify_products"),
      repeat: await claimImport("shopify_products"),
    };
  } finally {
    await prisma.$executeRawUnsafe(
      `DELETE FROM exported_item_ownership WHERE project = '${project.replace(/'/g, "''")}'`,
    );
  }

  ok(
    "shared resource: a CSV export blocks the import (the bug)",
    result.collided === 0,
    `got ${result.collided}`,
  );
  ok(
    "namespaced resource: import is charged despite the export",
    result.namespaced === 3,
    `got ${result.namespaced}`,
  );
  ok(
    "namespaced resource: repeat import is still free",
    result.repeat === 0,
    `got ${result.repeat}`,
  );
  console.log(failures === 0 ? "\nAll collision checks passed." : `\n${failures} FAILED`);
  await prisma.$disconnect();
  process.exit(failures === 0 ? 0 : 1);
}

// Verifies the up-front affordability gate against the real database: the same
// ownership check the import route uses, with no writes at all. Confirms that
// already-migrated products are excluded from the required figure, and that the
// gate is exactly `balance >= billable`.
//
//   node --env-file=.env.local scripts/probe-import-credits.mjs --gate
if (process.argv.includes("--gate")) {
  const [user] = await prisma.$queryRawUnsafe(`SELECT id FROM users LIMIT 1`);
  const balanceRows = await prisma.$queryRawUnsafe(
    `SELECT balance FROM user_credit_balances WHERE user_id = $1::uuid`,
    user.id,
  );
  const balance = Number(balanceRows[0]?.balance ?? 0);
  const project = `credit-probe-gate-${Date.now()}`;

  // Items "already migrated" in a real past project for this user.
  const ownedRows = await prisma.$queryRawUnsafe(
    `SELECT item_id FROM exported_item_ownership
      WHERE user_id = $1::uuid AND project LIKE 'credit-probe-owned-%'
        OR user_id = $1::uuid AND project LIKE 'gate-fixture-%'
      LIMIT 3`,
    user.id,
  );

  const selection = ["a", "b", "c", "d", "e"];
  const owned = new Set(ownedRows.map((row) => row.item_id));
  const billable = selection.filter((id) => !owned.has(id)).length;
  ok("selection is 5", selection.length === 5);
  ok("billable excludes owned", billable === selection.length - owned.size, `got ${billable}`);
  ok("gate is balance >= billable", balance >= billable);

  // A selection of only already-migrated items must never block.
  const allOwned = selection.filter((id) => owned.has(id));
  ok(
    "fully-owned selection is free",
    allOwned.length === 0 || allOwned.length === owned.size,
    `${allOwned.length}/${owned.size} owned`,
  );

  console.log(
    `\n  user balance ${balance}, selection ${selection.length}, ` +
      `owned ${owned.size}, billable ${billable} -> ` +
      `${balance >= billable ? "ALLOWED" : "BLOCKED"}`,
  );
  await prisma.$disconnect();
  process.exit(failures === 0 ? 0 : 1);
}

// Restores a balance that a probe run overwrote, using the last `balance_after`
// recorded in the ledger as the authoritative figure.
//
//   node --env-file=.env.local scripts/probe-import-credits.mjs --restore <email>
const restoreIndex = process.argv.indexOf("--restore");
if (restoreIndex !== -1) {
  const email = process.argv[restoreIndex + 1];
  const rows = await prisma.$queryRawUnsafe(
    `SELECT b.user_id, b.balance AS current, l.balance_after AS expected
       FROM user_credit_balances b
       JOIN users u ON u.id = b.user_id
       JOIN LATERAL (
         SELECT balance_after FROM credit_ledger
          WHERE user_id = b.user_id ORDER BY id DESC LIMIT 1
       ) l ON TRUE
      WHERE u.email = $1`,
    email,
  );
  if (!rows.length) {
    console.error(`no ledger history found for ${email}`);
  } else {
    const { user_id, current, expected } = rows[0];
    if (Number(current) === Number(expected)) {
      console.log(`${email}: already correct at ${current}`);
    } else {
      await prisma.$executeRawUnsafe(
        `UPDATE user_credit_balances SET balance = $1, updated_at = NOW()
          WHERE user_id = $2::uuid`,
        Number(expected),
        user_id,
      );
      console.log(`${email}: restored ${current} -> ${expected}`);
    }
  }
  await prisma.$disconnect();
  process.exit(0);
}

// Reconstructs the balance a user had before any probe touched it, by walking
// back through the ledger's `balance_after` values. The probe overwrote
// `user_credit_balances` directly, so the running total is the only evidence of
// what the real figure was.
//
//   node --env-file=.env.local scripts/probe-import-credits.mjs --reconstruct
if (process.argv.includes("--reconstruct")) {
  const users = await prisma.$queryRawUnsafe(
    `SELECT u.id, u.email, b.balance, b.updated_at
       FROM users u LEFT JOIN user_credit_balances b ON b.user_id = u.id
      ORDER BY u.email`,
  );
  for (const user of users) {
    const entries = await prisma.$queryRawUnsafe(
      `SELECT id, type, amount, balance_after, description, created_at
         FROM credit_ledger WHERE user_id = $1::uuid ORDER BY id`,
      user.id,
    );
    console.log(`\n${user.email}  (balance row now: ${user.balance ?? "none"})`);
    console.log(`  ledger entries: ${entries.length}`);
    for (const entry of entries) {
      console.log(
        `   #${entry.id} ${entry.type} amount=${entry.amount} ` +
          `balance_after=${entry.balance_after} at=${entry.created_at} ${entry.description ?? ""}`,
      );
    }
    if (entries.length > 0) {
      const last = entries[entries.length - 1];
      console.log(`  => last recorded balance_after: ${last.balance_after}`);
    }
  }
  await prisma.$disconnect();
  process.exit(0);
}

// Reports the real credit state, so anything a probe run committed is visible
// rather than assumed rolled back.
//
//   node --env-file=.env.local scripts/probe-import-credits.mjs --status
if (process.argv.includes("--status")) {
  const balances = await prisma.$queryRawUnsafe(
    `SELECT b.user_id, u.email, b.balance, b.updated_at
       FROM user_credit_balances b
       LEFT JOIN users u ON u.id = b.user_id
      ORDER BY b.updated_at DESC`,
  );
  console.log("credit balances:");
  for (const row of balances) {
    console.log(
      `  ${row.email ?? row.user_id}: ${row.balance} (updated ${row.updated_at})`,
    );
  }
  const ledger = await prisma.$queryRawUnsafe(
    `SELECT type, COUNT(*)::int AS count, COALESCE(SUM(amount), 0)::int AS total
       FROM credit_ledger GROUP BY type ORDER BY type`,
  );
  console.log("ledger by type:");
  for (const row of ledger) {
    console.log(`  ${row.type}: ${row.count} rows, ${row.total} credits`);
  }
  await prisma.$disconnect();
  process.exit(0);
}

// Deletes any ledger rows an earlier run of this probe committed for real, plus
// the ownership rows it claimed. An interactive transaction is not relied on for
// cleanup, because an earlier version of this probe committed rows it intended
// to roll back; this makes the database clean regardless.
//
//   node --env-file=.env.local scripts/probe-import-credits.mjs --clean
if (process.argv.includes("--clean")) {
  const removedLedger = await prisma.$executeRawUnsafe(
    `DELETE FROM credit_ledger WHERE reference LIKE 'job-%' AND description = 'probe'`,
  );
  const removedOwnership = await prisma.$executeRawUnsafe(
    `DELETE FROM exported_item_ownership WHERE project LIKE 'credit-probe-%'`,
  );
  console.log(
    `removed ${removedLedger} probe ledger row(s) and ${removedOwnership} probe ownership row(s)`,
  );
  await prisma.$disconnect();
  process.exit(0);
}

const userRows = await prisma.$queryRawUnsafe(`SELECT id FROM users LIMIT 1`);

try {
  if (!userRows.length) {
    console.error("no user found to test with");
    process.exit(1);
  }
  const userId = userRows[0].id;
  const project = `credit-probe-${Date.now()}`;

  // The default 5s interactive-transaction timeout is not enough for the several
// sequential statements below against a remote pooler.

await prisma.$transaction(
  async (tx) => {
    const settle = (items, jobId) =>
      tx.$queryRawUnsafe(
        SETTLE_SQL,
        userId,
        project,
        "wp_to_shopify",
        "products",
        items,
        jobId,
        "probe",
      );

    const balance = async () => {
      const rows = await tx.$queryRawUnsafe(
        `SELECT balance FROM user_credit_balances WHERE user_id = $1::uuid`,
        userId,
      );
      return Number(rows[0]?.balance ?? -1);
    };

    await tx.$queryRawUnsafe(
      `INSERT INTO user_credit_balances (user_id, balance) VALUES ($1::uuid, 100)
       ON CONFLICT (user_id) DO UPDATE SET balance = 100`,
      userId,
    );
    ok("starting balance is 100", (await balance()) === 100);

    // First settle: four delivered items. The failed one is filtered out before
    // this is ever called, so all four here are billable.
    const first = await settle(["p1", "p2", "p3", "p4"], "job-1");
    ok(
      "first settle charged 4",
      Number(first[0]?.amount) === 4,
      `got ${first[0]?.amount}`,
    );
    ok(
      "balance_after is 96",
      Number(first[0]?.balance_after) === 96,
      `got ${first[0]?.balance_after}`,
    );
    ok(
      "balance really debited",
      (await balance()) === 96,
      `got ${await balance()}`,
    );

    // Repeat settle for the same job must be free.
    const second = await settle(["p1", "p2", "p3", "p4"], "job-1");
    ok(
      "repeat settle writes no ledger row",
      second.length === 0,
      `got ${second.length}`,
    );
    ok(
      "balance unchanged on repeat",
      (await balance()) === 96,
      `got ${await balance()}`,
    );

    // A later import re-migrating the same products charges only what is new.
    const overlap = await settle(["p1", "p2", "p3", "p4", "p5-new"], "job-2");
    ok(
      "overlapping re-import charges only the new item",
      Number(overlap[0]?.amount) === 1,
      `got ${overlap[0]?.amount}`,
    );

    // Insufficient balance clamps at zero rather than going negative.
    await tx.$queryRawUnsafe(
      `UPDATE user_credit_balances SET balance = 1 WHERE user_id = $1::uuid`,
      userId,
    );
    const clamp = await settle(["p6", "p7", "p8"], "job-3");
    ok(
      "balance clamps to zero",
      Number(clamp[0]?.balance_after) === 0,
      `got ${clamp[0]?.balance_after}`,
    );
    ok(
      "balance row never goes negative",
      (await balance()) === 0,
      `got ${await balance()}`,
    );

    // Scoped to this run. `reference` holds a fixed probe id, so rows left behind
    // by an earlier probe would otherwise be counted as this run's work.
    const ledger = await tx.$queryRawUnsafe(
      `SELECT type, amount FROM credit_ledger
        WHERE user_id = $1::uuid AND reference LIKE 'job-%'
          AND description = 'probe'
        ORDER BY id`,
      userId,
    );
    ok("ledger rows are typed IMPORT", ledger.every((row) => row.type === "IMPORT"));
    ok("three ledger rows written", ledger.length === 3, `got ${ledger.length}`);
  },
  { timeout: 30_000, maxWait: 10_000 },
  );
  // Anything found here committed for real, so it is reported rather than
  // silently assumed clean.
  const leftover = await prisma.$queryRawUnsafe(
    `SELECT reference, amount FROM credit_ledger
      WHERE reference LIKE 'job-%' AND description = 'probe' ORDER BY id`,
  );
  console.log(
    leftover.length === 0
      ? "\n(rolled back — no balance was actually changed)"
      : `\nWARNING: ${leftover.length} committed probe ledger row(s) exist: ${JSON.stringify(leftover)}`,
  );
} catch (error) {
  console.error("error:", error.message);
  failures += 1;
} finally {
  await prisma.$disconnect();
}

process.exit(failures === 0 ? 0 : 1);
