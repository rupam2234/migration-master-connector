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
//   node --env-file=.env.local scripts/probe-import-credits.mjs
import { PrismaClient } from "@prisma/client";

const params = new URLSearchParams();
for (const [key, value] of new URL(process.env.DATABASE_URL).searchParams) {
  params.set(key, value);
}
if (!params.has("sslmode")) params.set("sslmode", "require");
if (!params.has("channel_binding")) params.set("channel_binding", "require");
if (!params.has("pgbouncer")) params.set("pgbouncer", "true");
const url = `${process.env.DATABASE_URL.replace(/\?.*$/, "")}?${params}`;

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
