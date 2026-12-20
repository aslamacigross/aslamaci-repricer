const fs = require("fs");
const path = require("path");
const { pool } = require("../config/database");

const directory = path.join(__dirname, "migrations");

// Reserved for the migration runner in this database. CLI, startup and DOWN
// all take the same session lock before even checking the ledger.
const MIGRATION_LOCK = "21031, 1";

const HB_CASH_VERSION = "044_hb_cash_economy";
const GRATIS_IDENTITY_VERSION = "045_gratis_catalog_identity";
const R2B_LEDGER_EXTRAS = [
  "033_hepsiburada_listing_identifiers",
  "034_repricer_campaign_adjustments",
];

function migrationFiles(direction) {
  const files = fs
    .readdirSync(directory)
    .filter((file) => file.endsWith(`.${direction}.sql`))
    .sort();
  return direction === "down" ? files.reverse() : files;
}

async function verifyR2bLedger(client, files, allowPending) {
  const active = files.map((file) => file.split(".")[0]);
  if (!active.includes(HB_CASH_VERSION))
    throw new Error("R2B migration source is missing HB 044");

  const {
    rows: [{ versions, cash_column: column, gratis_nullable: gratisNullable }],
  } = await client.query(`
    SELECT ARRAY(SELECT version FROM public.schema_migrations) AS versions,
      (SELECT jsonb_build_object('type', data_type, 'nullable', is_nullable,
                                'default', column_default)
       FROM information_schema.columns
       WHERE table_schema='public' AND table_name='products'
         AND column_name='hb_cash_economics') AS cash_column,
      (SELECT COUNT(*)::int FROM information_schema.columns
       WHERE table_schema='public' AND is_nullable='YES' AND
        ((table_name='file_market_items' AND column_name='current_price') OR
         (table_name='cost_items' AND column_name='unit_cost'))) AS gratis_nullable
  `);
  const pending = active.filter((version) => !versions.includes(version));
  const extras = versions.filter((version) => !active.includes(version)).sort();
  const pending044 =
    allowPending && pending.length === 1 && pending[0] === HB_CASH_VERSION;
  const pending045 =
    allowPending &&
    pending.length === 1 &&
    pending[0] === GRATIS_IDENTITY_VERSION &&
    versions.includes(HB_CASH_VERSION);
  if (
    (pending.length && !pending044 && !pending045) ||
    extras.join(",") !== R2B_LEDGER_EXTRAS.join(",")
  )
    throw new Error(
      `Unexpected R2B ledger. Pending: ${pending.join(", ") || "none"}; extras: ${extras.join(", ") || "none"}`,
    );

  if (
    pending044
      ? column !== null
      : column?.type !== "jsonb" ||
        column.nullable !== "YES" ||
        column.default !== null
  )
    throw new Error("Unexpected R2B products.hb_cash_economics column");
  if (gratisNullable !== (versions.includes(GRATIS_IDENTITY_VERSION) ? 2 : 0))
    throw new Error("Unexpected Gratis catalog price nullability");
}

async function migrate(direction = "up", database = pool, options = {}) {
  const client = await database.connect();
  const useLock = options.compatibility !== "pg-mem";
  let locked = false;
  let reusable = false;
  let connectionError;
  // pg emits idle errors on a checked-out client between queries. Keep those
  // errors in the migration lifecycle instead of crashing the process.
  const onClientError = (error) => {
    connectionError = error;
  };
  client.on?.("error", onClientError);
  try {
    if (useLock) {
      // Bound the server-side wait without changing the pooled session's default.
      await client.query("BEGIN");
      await client.query("SET LOCAL lock_timeout = '30s'");
      await client.query(`SELECT pg_advisory_lock(${MIGRATION_LOCK})`);
      await client.query("COMMIT");
      locked = true;
    }
    await migrateLocked(direction, client, options);
    if (connectionError) throw connectionError;
    reusable = true;
  } finally {
    try {
      if (locked) {
        const result = await client.query(
          `SELECT pg_advisory_unlock(${MIGRATION_LOCK}) AS unlocked`,
        );
        if (result.rows[0]?.unlocked !== true)
          throw new Error("Migration session did not own the advisory lock");
      }
    } catch (error) {
      // Preserve the original failure if one is already propagating.
      const migrationSucceeded = reusable;
      reusable = false;
      if (migrationSucceeded) throw error;
    } finally {
      // Destroy sessions after errors, including uncertain acquisition or unlock.
      // An idle cached connection must never retain a migration lock.
      client.removeListener?.("error", onClientError);
      client.release(!reusable || Boolean(connectionError));
    }
  }
}

async function migrateLocked(direction, client, options) {
  const files = migrationFiles(direction);
  if (options.r2bPreDeploy) {
    // This check and the migration run under the same advisory lock.
    await verifyR2bLedger(client, files, true);
  } else {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
  }

  for (const file of files) {
    const version = file.split(".")[0];
    const applied = await client.query(
      "SELECT 1 FROM schema_migrations WHERE version = $1",
      [version],
    );
    if (direction === "up" ? applied.rowCount : !applied.rowCount) continue;

    try {
      await client.query("BEGIN");
      let sql = fs.readFileSync(path.join(directory, file), "utf8");
      if (options.compatibility === "pg-mem") {
        sql = sql.replaceAll(" NOT VALID", "");
        sql = sql.replaceAll(
          "manual_review_interval_days || ' days'",
          "manual_review_interval_days::text || ' days'",
        );
        sql = sql.replace(
          /UPDATE marketplace_registry\s+SET capabilities=JSONB_SET\(\s+COALESCE\(capabilities,'\{}'::jsonb\),\s+'\{supportsCommissionApi\}',\s+'true'::jsonb,\s+TRUE\s+\),\s+updated_at=NOW\(\)\s+WHERE code='HEPSIBURADA';/g,
          `UPDATE marketplace_registry
SET capabilities='{"supportsCatalogSearch":false,"supportsCatalogProductRead":true,"supportsExistingCatalogOfferCreate":false,"supportsNewProductCreate":false,"supportsCategorySync":false,"supportsAttributeSync":false,"supportsBrandSync":false,"supportsCommissionApi":true,"supportsBuybox":false,"supportsContentUpdate":false,"supportsImageUpdate":false,"supportsVideo":false,"supportsOrders":true,"supportsFinancialTransactions":false,"supportsPriceUpdate":false,"supportsInventoryUpdate":false,"supportsBatchStatus":false,"supportsListingVerification":false}'::jsonb,
    updated_at=NOW()
WHERE code='HEPSIBURADA';`,
        );
        sql = sql.replace(
          /UPDATE marketplace_registry\s+SET capabilities=JSONB_SET\(\s+COALESCE\(capabilities,'\{}'::jsonb\),\s+'\{supportsCommissionApi\}',\s+'false'::jsonb,\s+TRUE\s+\),\s+updated_at=NOW\(\)\s+WHERE code='HEPSIBURADA';/g,
          `UPDATE marketplace_registry
SET capabilities='{"supportsCatalogSearch":false,"supportsCatalogProductRead":true,"supportsExistingCatalogOfferCreate":false,"supportsNewProductCreate":false,"supportsCategorySync":false,"supportsAttributeSync":false,"supportsBrandSync":false,"supportsCommissionApi":false,"supportsBuybox":false,"supportsContentUpdate":false,"supportsImageUpdate":false,"supportsVideo":false,"supportsOrders":true,"supportsFinancialTransactions":false,"supportsPriceUpdate":false,"supportsInventoryUpdate":false,"supportsBatchStatus":false,"supportsListingVerification":false}'::jsonb,
    updated_at=NOW()
WHERE code='HEPSIBURADA';`,
        );
        if (version === "034_trendyol_august_2026_shipping_tariffs") {
          sql = sql.replace(
            "DROP INDEX IF EXISTS shipping_barems_min_basket_max_basket_carrier_key;",
            `DROP INDEX IF EXISTS shipping_barems_min_basket_max_basket_carrier_key;
ALTER TABLE shipping_barems DROP CONSTRAINT IF EXISTS shipping_barems_pkey;`,
          );
          sql = sql.replace(
            "DELETE FROM shipping_costs WHERE marketplace='TRENDYOL';",
            `UPDATE shipping_barems
SET min_basket=min_basket+100000,
    max_basket=max_basket+100000
WHERE marketplace='HEPSIBURADA';

DELETE FROM shipping_costs WHERE marketplace='TRENDYOL';`,
          );
        }
      }
      await client.query(sql);
      if (direction === "up") {
        await client.query(
          "INSERT INTO schema_migrations(version) VALUES ($1)",
          [version],
        );
      } else {
        await client.query("DELETE FROM schema_migrations WHERE version = $1", [
          version,
        ]);
      }
      await client.query("COMMIT");
      if (direction === "down") break;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // A lost session rolls back server-side and is discarded by migrate().
      }
      error.message = `Migration ${file} failed: ${error.message}`;
      throw error;
    }
  }
  if (options.r2bPreDeploy) await verifyR2bLedger(client, files, false);
}

async function runCli(mode) {
  if (mode !== "r2b-predeploy" && mode !== "r2b-verify") return migrate(mode);
  if (
    process.env.RAILWAY_ENVIRONMENT_NAME !== "preview-v2" ||
    !process.env.DATABASE_URL
  )
    throw new Error(
      "R2B command requires preview-v2 and an explicit DATABASE_URL",
    );

  if (mode === "r2b-verify")
    return verifyR2bLedger(pool, migrationFiles("up"), false);
  await migrate("up", pool, { r2bPreDeploy: true });
  console.log(
    "Preview pre-deploy verified migration ledger and schema, no pending migrations",
  );
}

if (require.main === module) {
  runCli(process.argv[2] || "up")
    .then(() => pool.end())
    .catch(async (error) => {
      console.error(error.message);
      process.exitCode = 1;
      await pool.end();
    });
}

module.exports = { migrate };
