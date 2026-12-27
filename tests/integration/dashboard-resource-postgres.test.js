const test = require("node:test");
const assert = require("node:assert/strict");
const { createDisposablePostgres } = require("../helpers/disposable-postgres");
const { migrate } = require("../../src/db/migrate");
const {
  DashboardRepository,
} = require("../../src/repositories/dashboard.repository");
const {
  ActionRepository,
} = require("../../src/repositories/action.repository");
const {
  enrichMetricWithRepricerDiagnostics,
} = require("../../src/routes/dashboard.routes");

const pg = { skip: process.env.ASLAMACI_HB_DATABASE !== "postgres" };
test(
  "dashboard bounds concurrent refresh reads, isolates query settings and preserves both reporting windows",
  pg,
  async () => {
    const db = await createDisposablePostgres();
    try {
      await migrate("up", db);
      await db.query(`INSERT INTO repricer_actions(marketplace,barcode,old_price,proposed_price,action,strategy,status,idempotency_key,created_at)
     SELECT 'TRENDYOL','A',23,25,'FIYAT_ARTIR','Test','SUCCESS','d'||days,NOW()-make_interval(days=>days)
     FROM unnest(array[2,13,15,88,91]) days;
     INSERT INTO repricer_results(action_id,barcode,target_achieved,checked_at)
     SELECT id,barcode,idempotency_key IN ('d13','d88','d91'),created_at FROM repricer_actions;
     INSERT INTO price_change_outcomes(action_id,barcode,elapsed_minutes,buybox_won,buybox_lost,target_achieved,checked_at)
     SELECT id,barcode,5,TRUE,FALSE,TRUE,created_at FROM repricer_actions`);
      let inUse = 0,
        peak = 0,
        reads = 0,
        bad = false;
      const wrapped = {
        async connect() {
          const c = await db.connect();
          peak = Math.max(peak, ++inUse);
          const previous = (
            await c.query("SHOW max_parallel_workers_per_gather")
          ).rows[0].max_parallel_workers_per_gather;
          return {
            async query(sql, params) {
              if (/^SELECT/i.test(sql.trim())) {
                reads++;
                if (bad && sql.includes("90 days"))
                  throw new Error("induced local failure");
                const r = (
                  await c.query(
                    "SELECT current_setting('max_parallel_workers_per_gather') workers,current_setting('transaction_read_only') ro",
                  )
                ).rows[0];
                assert.deepEqual(r, { workers: "0", ro: "on" });
              }
              let result = await c.query(sql, params);
              if (sql === "ROLLBACK" || sql === "COMMIT")
                assert.equal(
                  (await c.query("SHOW max_parallel_workers_per_gather"))
                    .rows[0].max_parallel_workers_per_gather,
                  previous,
                );
              return result;
            },
            release() {
              inUse--;
              c.release();
            },
          };
        },
        async query(...args) {
          peak = Math.max(peak, ++inUse);
          try {
            return await db.query(...args);
          } finally {
            inUse--;
          }
        },
      };
      const repo = new DashboardRepository(wrapped);
      await Promise.all(
        ["TRENDYOL", "HEPSIBURADA"].map((m) => repo.refresh(m)),
      );
      assert.ok(peak <= 2, "parallel database clients requested: " + peak);
      const ty = await repo.get();
      assert.equal(
        ty.charts.actions.reduce((n, a) => n + a.count, 0),
        2,
      );
      assert.equal(
        ty.charts.buybox.reduce((n, a) => n + a.won, 0),
        2,
      );
      assert.deepEqual(
        ty.charts.strategies.map((x) => [
          x.name,
          x.attempts,
          x.successes,
          +x.success_rate,
        ]),
        [["Test", 4, 2, 50]],
      );
      assert.equal(
        (await repo.get({ marketplace: "HEPSIBURADA" })).charts.strategies
          .length,
        0,
      );
      assert.equal(
        (
          await db.query(
            "SELECT * FROM dashboard_cache WHERE cache_key LIKE 'main:%'",
          )
        ).rowCount,
        2,
      );
      assert.equal(reads, 22);
      assert.equal(inUse, 0);
      bad = true;
      await assert.rejects(repo.refresh("TRENDYOL"), /induced local failure/);
      assert.equal(inUse, 0);
      assert.equal(await repo.get(), ty);
      bad = false;
      const repos = new DashboardRepository(wrapped);
      const before = reads;
      await Promise.all(Array.from({ length: 6 }, () => repos.get()));
      assert.equal(reads - before, 11);
      assert.equal(inUse, 0);
    } finally {
      await db.end();
    }
  },
);

test(
  "dashboard details batch open actions and pending rank-one outcomes without changing marketplace scope",
  pg,
  async () => {
    const db = await createDisposablePostgres();
    try {
      await migrate("up", db);
      await db.query(`INSERT INTO repricer_actions(marketplace,barcode,old_price,proposed_price,action,rank_before,status,idempotency_key,created_at)
      VALUES ('TRENDYOL','0',9,10,'FIYAT_ARTIR',1,'SENDING','r0',NOW()-interval '60 min'),
      ('TRENDYOL','1',9,10,'FIYAT_ARTIR',1,'SUCCESS','r1',NOW()),
      ('HEPSIBURADA','2',9,10,'FIYAT_ARTIR',1,'SENDING','r2',NOW()),
      ('TRENDYOL','3',9,10,'FIYAT_ARTIR',1,'SUCCESS','r3',NOW());
      INSERT INTO price_change_outcomes(action_id,barcode,elapsed_minutes)
      SELECT id,barcode,5 FROM repricer_actions WHERE idempotency_key='r3'`);
      const detail = {
        type: "products",
        items: Array.from({ length: 100 }, (_, i) => ({ barcode: String(i) })),
      };
      const repricer = {
        preview: async () =>
          detail.items.map((p) => ({
            ...p,
            action: "FIYAT_ARTIR",
            rank: 1,
            blockedReasons: [],
          })),
      };
      let calls = 0;
      const actions = new ActionRepository({
        query: (...args) => {
          calls++;
          return db.query(...args);
        },
      });
      const out = await enrichMetricWithRepricerDiagnostics(detail, {
        actions,
        repricer,
        marketplace: "TRENDYOL",
      });
      assert.equal(out.items.length, 100);
      assert.deepEqual(
        out.items.slice(0, 4).map((x) => x.repricer_decision),
        [
          "OPEN_ACTION_EXISTS",
          "BUYBOX_INCREASE_OUTCOME_PENDING",
          "AKSIYON_URETILEBILIR",
          "AKSIYON_URETILEBILIR",
        ],
      );
      assert.equal(calls, 2);
    } finally {
      await db.end();
    }
  },
);

test(
  "dashboard shares a scan but keeps action, reconciliation and check times distinct",
  pg,
  async () => {
    const db = await createDisposablePostgres();
    try {
      await migrate("up", db);
      await db.query(`INSERT INTO repricer_actions(marketplace,barcode,old_price,proposed_price,action,strategy,status,idempotency_key,created_at,updated_at)
    SELECT 'TRENDYOL','O',40,41,'FIYAT_ARTIR','Test',s,s,NOW()-interval '23 hours',NOW()
    FROM unnest(ARRAY['SUCCESS','SENT','AWAITING_RESULT','DRY_RUN','SENDING','FAILED']) s;
    INSERT INTO repricer_actions(marketplace,barcode,old_price,proposed_price,action,strategy,status,idempotency_key,created_at,updated_at)
    VALUES ('TRENDYOL','O',33,40,'FIYAT_ARTIR','Test','SUCCESS','old',NOW()-interval '25 hours',NOW()),
      ('TRENDYOL','O',33,40,'FIYAT_ARTIR','Test','RECONCILED_UNKNOWN','reconciled',NOW()-interval '120 days',NOW());
    INSERT INTO repricer_results(action_id,barcode,target_achieved,checked_at)
    SELECT id,barcode,TRUE,NOW() FROM repricer_actions WHERE idempotency_key='reconciled'`);
      const repo = new DashboardRepository(db);
      const { kpis, charts } = await repo.get();
      assert.equal(kpis.actions_24h, 6);
      assert.equal(kpis.successful_actions_24h, 4);
      assert.equal(kpis.failed_actions_24h, 1);
      assert.equal(kpis.reconciled_unknown_actions_24h, 1);
      const totals = (field) =>
        charts.actions.reduce((n, r) => n + r[field], 0);
      assert.deepEqual(
        [totals("count"), totals("successful"), totals("failed")],
        [7, 4, 1],
      );
      assert.deepEqual(Object.keys(charts.actions[0]).sort(), [
        "count",
        "day",
        "failed",
        "successful",
      ]);
      assert.equal(charts.strategies[0].successes, 1);
      const empty = await repo.get({ marketplace: "HEPSIBURADA" });
      assert.equal(empty.kpis.actions_24h, 0);
      assert.equal(empty.kpis.successful_actions_24h, 0);
      assert.equal(empty.kpis.failed_actions_24h, 0);
      assert.deepEqual(empty.charts.actions, []);
    } finally {
      await db.end();
    }
  },
);

test(
  "dashboard returns one clean client on PostgreSQL statement timeout and can refresh again",
  pg,
  async () => {
    const db = await createDisposablePostgres();
    try {
      await migrate("up", db);
      let timeout = true,
        releases = 0;
      const repo = new DashboardRepository({
        async connect() {
          const client = await db.connect();
          const start = (await client.query("SHOW statement_timeout")).rows;
          return {
            async query(sql, params) {
              if (timeout && sql.includes("90 days")) {
                await client.query("SET LOCAL statement_timeout='5ms'");
                await client.query("SELECT pg_sleep(0.5)");
              }
              const res = await client.query(sql, params);
              if (sql === "ROLLBACK")
                assert.deepEqual(
                  (await client.query("SHOW statement_timeout")).rows,
                  start,
                );
              return res;
            },
            release(discard) {
              releases++;
              client.release(discard);
              assert.equal(discard, false);
            },
          };
        },
      });
      await assert.rejects(repo.get({ fresh: true }), { code: "57014" });
      assert.equal(releases, 1);
      timeout = false;
      assert.equal((await repo.get()).kpis.actions_24h, 0);
      assert.equal(releases, 2);
    } finally {
      await db.end();
    }
  },
);
