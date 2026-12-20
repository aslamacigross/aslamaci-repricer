const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { execFile, spawn } = require("node:child_process");
const { readFileSync, readdirSync } = require("node:fs");
const { createServer } = require("node:net");
const { join, resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { promisify } = require("node:util");
const { createDisposablePostgres } = require("../helpers/disposable-postgres");

const exec = promisify(execFile);
const root = resolve(__dirname, "../..");
const migrations = join(root, "src/db/migrations");
const config = readFileSync(join(root, "railway.toml"), "utf8");
const [defaults, preview] = config.split('[environments."preview-v2".deploy]');
const [preDeploy] = JSON.parse(preview.match(/^preDeployCommand = (.*)$/m)[1]);
const startup = JSON.parse(preview.match(/^startCommand = (.*)$/m)[1]);

test("only preview uses pre-deploy and a verify-only start; restart and drain stay in force", () => {
  assert.doesNotMatch(defaults, /preDeployCommand/);
  assert.match(defaults, /^restartPolicyType = "ON_FAILURE"$/m);
  assert.match(defaults, /^restartPolicyMaxRetries = 3$/m);
  assert.match(defaults, /^drainingSeconds = 60$/m);
  assert.match(defaults, /^healthcheckPath = "\/health"$/m);
  assert.match(preview, /^preDeployTimeoutSeconds = 120$/m);
  assert.doesNotMatch(preview, /restartPolicy|drainingSeconds|healthcheck/);
  assert.equal(preDeploy, "node src/db/migrate.js r2b-predeploy");
  assert.equal(
    startup,
    "node src/db/migrate.js r2b-verify && exec env SKIP_MIGRATIONS=true node index.js",
  );
});

async function setup044(db) {
  await db.query(
    "CREATE TABLE schema_migrations(version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())",
  );
  const client = await db.connect();
  try {
    for (const file of readdirSync(migrations)
      .filter((name) => name.endsWith(".up.sql") && name < "045")
      .sort()) {
      await client.query("BEGIN");
      await client.query(readFileSync(join(migrations, file), "utf8"));
      await client.query("INSERT INTO schema_migrations(version) VALUES($1)", [
        file.split(".")[0],
      ]);
      await client.query("COMMIT");
    }
  } finally {
    client.release();
  }
  await db.query(`
    INSERT INTO schema_migrations(version) VALUES
      ('033_hepsiburada_listing_identifiers'),('034_repricer_campaign_adjustments');
    INSERT INTO products(marketplace,barcode,my_price,commission_rate)
      VALUES('HEPSIBURADA','R2B-HB',499,17);
    INSERT INTO cost_items(item_code,item_name,unit_cost)
      VALUES('R2B-COST','fixture',225);
    INSERT INTO product_cost_mappings(marketplace,barcode,cost_item_code,quantity)
      VALUES('HEPSIBURADA','R2B-HB','R2B-COST',2);
    INSERT INTO system_settings(key,value) VALUES
      ('price_dispatch_gate_v1','{"closed":true,"tickets":[]}'::jsonb);
  `);
}

async function fixtureState(db) {
  return (
    await db.query(`
      SELECT
        (SELECT jsonb_agg(to_jsonb(m) ORDER BY version) FROM schema_migrations m) AS ledger,
        (SELECT to_jsonb(p)-'hb_cash_economics' FROM products p WHERE barcode='R2B-HB') AS product,
        (SELECT to_jsonb(c) FROM cost_items c WHERE item_code='R2B-COST') AS cost,
        (SELECT to_jsonb(m) FROM product_cost_mappings m WHERE barcode='R2B-HB') AS mapping,
        (SELECT COUNT(*)::int FROM information_schema.columns WHERE table_schema='public'
          AND is_nullable='YES' AND ((table_name='file_market_items' AND column_name='current_price')
            OR (table_name='cost_items' AND column_name='unit_cost'))) AS gratis_nullable,
        (SELECT value FROM system_settings WHERE key='price_dispatch_gate_v1') AS gate,
        (SELECT jsonb_build_object('type',data_type,'nullable',is_nullable,'default',column_default)
         FROM information_schema.columns
         WHERE table_schema='public' AND table_name='products' AND column_name='hb_cash_economics') AS column
    `)
  ).rows[0];
}

test(
  "real PG: failed pre-deploy stops startup, explicit recovery commits 045 once, runtime restart verifies only",
  { skip: !process.env.ASLAMACI_DISPOSABLE_PG_ROOT, timeout: 45000 },
  async (t) => {
    const db = await createDisposablePostgres();
    t.after(() => db.end());
    await setup044(db);
    const before = await fixtureState(db);
    assert.equal(before.ledger.length, 45);
    assert.equal(before.ledger.at(-1).version, "044_hb_cash_economy");
    assert.equal(before.gratis_nullable, 0);
    const name = (await db.query("SELECT current_database() AS name")).rows[0]
      .name;
    const socket = encodeURIComponent(process.env.ASLAMACI_DISPOSABLE_PG_ROOT);
    const port = process.env.ASLAMACI_DISPOSABLE_PG_PORT || "55481";
    const env = {
      PATH: `${resolve(process.execPath, "..")}:${process.env.PATH}`,
      NODE_ENV: "test",
      RAILWAY_ENVIRONMENT_NAME: "preview-v2",
      DATABASE_URL: `postgres://pilot_test@localhost:${port}/${name}?host=${socket}`,
      SCHEDULER_DISABLED: "true",
      PORT: "0",
    };
    const run = (command, variables = {}) =>
      exec("/bin/sh", ["-c", command], {
        cwd: root,
        env: { ...env, ...variables },
        timeout: 18000,
      });

    await t.test(
      "wrong environment and runtime before 045 exit without changes",
      async () => {
        await assert.rejects(
          run(preDeploy, { RAILWAY_ENVIRONMENT_NAME: "production" }),
          /requires preview-v2/,
        );
        await assert.rejects(
          run(startup),
          /Pending: 045_gratis_catalog_identity/,
        );
        assert.deepEqual(await fixtureState(db), before);
      },
    );

    await t.test(
      "unexpected pending is rejected under the existing ownership lock",
      async () => {
        const owner = await db.connect();
        try {
          await owner.query("SELECT pg_advisory_lock(21031, 1)");
          const refused = assert.rejects(
            run(preDeploy),
            /Pending: 042_safe_cost_operations, 045_gratis_catalog_identity/,
          );
          try {
            let waiting = false;
            for (let attempt = 0; attempt < 80 && !waiting; attempt++) {
              waiting = (
                await owner.query(`
              SELECT EXISTS(SELECT 1 FROM pg_locks
              WHERE classid=21031 AND objid=1 AND objsubid=2 AND NOT granted
                AND database=(SELECT oid FROM pg_database WHERE datname=current_database())) AS waiting
            `)
              ).rows[0].waiting;
              if (!waiting) await delay(25);
            }
            assert.equal(waiting, true);
            await owner.query(
              "DELETE FROM schema_migrations WHERE version='042_safe_cost_operations'",
            );
          } finally {
            await owner.query("SELECT pg_advisory_unlock(21031, 1)");
          }
          await refused;
          assert.equal((await fixtureState(db)).gratis_nullable, 0);
          await owner.query(
            "INSERT INTO schema_migrations(version,applied_at) VALUES($1,$2)",
            [
              "042_safe_cost_operations",
              before.ledger.find(
                (row) => row.version === "042_safe_cost_operations",
              ).applied_at,
            ],
          );
        } finally {
          owner.release();
        }
      },
    );

    await t.test(
      "supplier catalog lock timeout rolls back and a failed pre-deploy does not reach startup",
      async () => {
        const blocker = await db.connect();
        try {
          await blocker.query("BEGIN");
          await blocker.query(
            "LOCK TABLE file_market_items IN ACCESS SHARE MODE",
          );
          await assert.rejects(
            run(`${preDeploy} && ${startup}`, { PORT: "-1" }),
            (error) => {
              assert.equal(error.code, 1);
              assert.match(
                error.stderr,
                /045_gratis_catalog_identity.*lock timeout/,
              );
              assert.doesNotMatch(
                error.stdout,
                /ERR_SOCKET_BAD_PORT|server_started/,
              );
              return true;
            },
          );
          assert.deepEqual(await fixtureState(db), before);
        } finally {
          await blocker.query("ROLLBACK");
          blocker.release();
        }
      },
    );

    await t.test(
      "explicit next deployment commits once and runtime failure leaves the commit in place",
      async () => {
        await run(preDeploy);
        const after = await fixtureState(db);
        assert.deepEqual(after.ledger.slice(0, -1), before.ledger);
        assert.equal(after.ledger.length, 46);
        assert.equal(after.gratis_nullable, 2);
        assert.equal(
          after.ledger.at(-1).version,
          "045_gratis_catalog_identity",
        );
        assert.deepEqual(after.column, {
          type: "jsonb",
          nullable: "YES",
          default: null,
        });
        for (const key of ["product", "mapping", "cost", "gate"])
          assert.deepEqual(after[key], before[key]);
        assert.equal(
          (
            await db.query(
              "SELECT hb_cash_economics FROM products WHERE barcode='R2B-HB'",
            )
          ).rows[0].hb_cash_economics,
          null,
        );
        await assert.rejects(
          run(startup, { PORT: "-1" }),
          /ERR_SOCKET_BAD_PORT/,
        );
        assert.deepEqual(await fixtureState(db), after);
        // A second pre-deploy must not attempt 045 DDL, which would need
        // ACCESS EXCLUSIVE on file_market_items and time out behind this reader.
        const reader = await db.connect();
        try {
          await reader.query("BEGIN");
          await reader.query(
            "LOCK TABLE file_market_items IN ACCESS SHARE MODE",
          );
          await run(preDeploy);
          assert.deepEqual(await fixtureState(db), after);
        } finally {
          await reader.query("ROLLBACK");
          reader.release();
        }

        const owner = await db.connect();
        try {
          await owner.query("SELECT pg_advisory_lock(21031, 1)");
          const socketProbe = createServer().listen(0, "127.0.0.1");
          await once(socketProbe, "listening");
          const httpPort = String(socketProbe.address().port);
          await new Promise((resolve) => socketProbe.close(resolve));
          const process = spawn("/bin/sh", ["-c", startup], {
            cwd: root,
            env: { ...env, PORT: httpPort },
            stdio: "ignore",
          });
          const closed = once(process, "exit");
          try {
            let health;
            for (let attempt = 0; attempt < 100; attempt++) {
              assert.equal(process.exitCode, null);
              health = await fetch(`http://127.0.0.1:${httpPort}/health`).catch(
                () => null,
              );
              if (health?.ok) break;
              await delay(35);
            }
            assert.ok(
              health?.ok,
              "runtime should start while migration ownership is held",
            );
            const ready = await fetch(`http://127.0.0.1:${httpPort}/ready`);
            assert.equal(ready.status, 200);
            assert.deepEqual(await fixtureState(db), after);
          } finally {
            process.kill("SIGTERM");
            await closed;
          }
        } finally {
          await owner.query("SELECT pg_advisory_unlock(21031, 1)");
          owner.release();
        }
      },
    );
  },
);
