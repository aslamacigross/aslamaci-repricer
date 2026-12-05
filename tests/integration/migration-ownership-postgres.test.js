const test = require("node:test");
const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const { migrate } = require("../../src/db/migrate");
const { createDisposablePostgres } = require("../helpers/disposable-postgres");

const enabled = Boolean(process.env.ASLAMACI_DISPOSABLE_PG_ROOT);
const lockRows = async (db) =>
  (
    await db.query(`SELECT pid,granted FROM pg_locks
       WHERE locktype='advisory' AND classid=21031 AND objid=1 AND objsubid=2
         AND database=(SELECT oid FROM pg_database WHERE datname=current_database())`)
  ).rows;

async function waitForWaiters(db, count) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const waiters = (await lockRows(db)).filter((row) => !row.granted);
    if (waiters.length === count) return waiters;
    await delay(20);
  }
  throw new Error("Expected migration sessions did not queue");
}

async function ledger(db) {
  return (
    await db.query("SELECT version FROM schema_migrations ORDER BY version")
  ).rows.map((row) => row.version);
}

test(
  "independent startups queue before discovery and apply each migration once",
  { skip: !enabled },
  async (t) => {
    const db = await createDisposablePostgres();
    t.after(() => db.end());
    const blocker = await db.connect();
    await blocker.query("SELECT pg_advisory_lock(21031, 1)");
    const pending = Promise.allSettled([migrate("up", db), migrate("up", db)]);
    try {
      const waiters = await waitForWaiters(db, 2);
      assert.equal(new Set(waiters.map((r) => r.pid)).size, 2);
      assert.equal(
        (await db.query("SELECT to_regclass('schema_migrations') AS name"))
          .rows[0].name,
        null,
      );
    } finally {
      await blocker.query("SELECT pg_advisory_unlock(21031, 1)");
      blocker.release();
    }
    assert.deepEqual(
      (await pending).map((r) => r.status),
      ["fulfilled", "fulfilled"],
    );
    const versions = await ledger(db);
    assert.equal(versions.length, 42);
    assert.equal(versions.at(-1), "042_safe_cost_operations");
    assert.deepEqual(await lockRows(db), []);
    await db.query(`INSERT INTO schema_migrations(version) VALUES
    ('033_hepsiburada_listing_identifiers'),('034_repricer_campaign_adjustments')`);
    const before = await ledger(db);
    await migrate("up", db);
    assert.equal(before.length, 44);
    assert.deepEqual(await ledger(db), before);
    assert.equal(
      (
        await db.query(`SELECT count(*)::int AS count
    FROM information_schema.columns WHERE table_name='products' AND column_name='hb_cash_economics'`)
      ).rows[0].count,
      0,
    );
  },
);

test(
  "terminated waiting session leaves ownership with the holder and allows retry",
  { skip: !enabled },
  async (t) => {
    const db = await createDisposablePostgres();
    t.after(() => db.end());
    const blocker = await db.connect();
    await blocker.query("SELECT pg_advisory_lock(21031, 1)");
    const failed = assert.rejects(
      migrate("up", db),
      (error) => error.code === "57P01" || /terminated/i.test(error.message),
    );
    try {
      const [waiter] = await waitForWaiters(db, 1);
      assert.equal(
        (
          await db.query("SELECT pg_terminate_backend($1) AS done", [
            waiter.pid,
          ])
        ).rows[0].done,
        true,
      );
      await failed;
      assert.equal((await lockRows(db)).length, 1);
    } finally {
      await blocker.query("SELECT pg_advisory_unlock(21031, 1)");
      blocker.release();
    }
    await migrate("up", db);
    assert.equal((await ledger(db)).length, 42);
    assert.deepEqual(await lockRows(db), []);
  },
);

test(
  "failed ledger write rolls back its migration and releases the advisory lock",
  { skip: !enabled },
  async (t) => {
    const db = await createDisposablePostgres();
    t.after(() => db.end());
    const failingDb = {
      async connect() {
        const client = await db.connect();
        return {
          release: client.release.bind(client),
          query(sql, params) {
            // Break the first ledger INSERT after pending migration DDL has run.
            if (sql.startsWith("INSERT INTO schema_migrations"))
              return client.query("SELECT 1/0");
            return client.query(sql, params);
          },
        };
      },
    };
    await assert.rejects(migrate("up", failingDb), { code: "22012" });
    assert.deepEqual(await ledger(db), []);
    assert.equal(
      (await db.query("SELECT to_regclass('products') AS name")).rows[0].name,
      null,
    );
    assert.deepEqual(await lockRows(db), []);
    await migrate("up", db);
    assert.equal((await ledger(db)).length, 42);
  },
);

test(
  "owned migration lock wait is bounded at 30 seconds",
  { skip: !enabled, timeout: 38000 },
  async (t) => {
    const db = await createDisposablePostgres();
    t.after(() => db.end());
    const blocker = await db.connect();
    await blocker.query("SELECT pg_advisory_lock(21031, 1)");
    const start = Date.now();
    try {
      await assert.rejects(migrate("up", db), { code: "55P03" });
      assert.ok(Date.now() - start < 37000);
      assert.equal(
        (await db.query("SELECT to_regclass('schema_migrations') AS name"))
          .rows[0].name,
        null,
      );
    } finally {
      await blocker.query("SELECT pg_advisory_unlock(21031, 1)");
      blocker.release();
    }
    assert.deepEqual(await lockRows(db), []);
    await migrate("up", db);
  },
);

test(
  "owner connection loss rolls back in-flight DDL and permits a successor",
  { skip: !enabled, timeout: 9000 },
  async (t) => {
    const db = await createDisposablePostgres();
    t.after(() => db.end());
    let signalOwner;
    let resumeOwner;
    const reached = new Promise((resolve) => {
      signalOwner = resolve;
    });
    const resume = new Promise((resolve) => {
      resumeOwner = resolve;
    });
    const controlled = {
      async connect() {
        const client = await db.connect();
        return {
          on: client.on.bind(client),
          removeListener: client.removeListener.bind(client),
          release: client.release.bind(client),
          async query(sql, params) {
            if (sql.startsWith("INSERT INTO schema_migrations")) {
              signalOwner();
              await resume;
            }
            return client.query(sql, params);
          },
        };
      },
    };
    const failed = assert.rejects(migrate("up", controlled));
    try {
      await Promise.race([
        reached,
        delay(3000, null, { ref: false }).then(() => {
          throw new Error("Migration owner did not reach the ledger write");
        }),
      ]);
      const [owner] = await lockRows(db);
      assert.ok(owner?.granted);
      const terminated = await db.query(
        "SELECT pg_terminate_backend($1,2000) AS done",
        [owner.pid],
      );
      assert.equal(terminated.rows[0].done, true);
    } finally {
      resumeOwner();
    }
    await failed;
    assert.deepEqual(await ledger(db), []);
    assert.deepEqual(await lockRows(db), []);
    assert.equal(
      (await db.query("SELECT to_regclass('products') AS name")).rows[0].name,
      null,
    );
    await migrate("up", db);
    assert.equal((await ledger(db)).length, 42);
  },
);
