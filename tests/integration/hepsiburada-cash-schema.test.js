const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createDisposablePostgres } = require("../helpers/disposable-postgres");
const { migrate } = require("../../src/db/migrate");
test(
  "real PG: 042 to 044 preserves legacy ledger, products, mappings; bounded lock rollback and retry",
  { skip: process.env.ASLAMACI_HB_DATABASE !== "postgres" },
  async () => {
    const db = await createDisposablePostgres();
    try {
      await db.query(
        "CREATE TABLE schema_migrations(version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())",
      );
      const dir = path.join(__dirname, "../../src/db/migrations");
      for (const file of fs
        .readdirSync(dir)
        .filter((f) => f.endsWith(".up.sql") && f < "043")
        .sort()) {
        const c = await db.connect();
        try {
          await c.query("BEGIN");
          await c.query(fs.readFileSync(path.join(dir, file), "utf8"));
          await c.query("INSERT INTO schema_migrations(version) VALUES($1)", [
            file.split(".")[0],
          ]);
          await c.query("COMMIT");
        } finally {
          c.release();
        }
      }
      await db.query(
        "INSERT INTO schema_migrations(version) VALUES('033_hepsiburada_listing_identifiers'),('034_repricer_campaign_adjustments')",
      );
      await db.query(
        "INSERT INTO products(marketplace,barcode,my_price,commission_rate) VALUES('HEPSIBURADA','SCHEMA-HB',499,17),('TRENDYOL','SCHEMA-TY',100,10); INSERT INTO cost_items(item_code,item_name,unit_cost) VALUES('SCHEMA-COST','fixture',225); INSERT INTO product_cost_mappings(marketplace,barcode,cost_item_code,quantity) VALUES('HEPSIBURADA','SCHEMA-HB','SCHEMA-COST',2)",
      );
      const state = async () => ({
        products: (
          await db.query(
            "SELECT to_jsonb(p)-'hb_cash_economics' AS row FROM products p ORDER BY id",
          )
        ).rows,
        mappings: (
          await db.query("SELECT * FROM product_cost_mappings ORDER BY id")
        ).rows,
        costs: (await db.query("SELECT * FROM cost_items ORDER BY id")).rows,
      });
      const before = await state();
      const holder = await db.connect();
      await holder.query("BEGIN");
      await holder.query("SELECT * FROM products");
      try {
        await assert.rejects(migrate("up", db), { code: "55P03" });
      } finally {
        await holder.query("ROLLBACK");
        holder.release();
      }
      assert.equal(
        (
          await db.query(
            "SELECT COUNT(*)::int n FROM schema_migrations WHERE version='044_hb_cash_economy'",
          )
        ).rows[0].n,
        0,
      );
      await Promise.all([migrate("up", db), migrate("up", db)]);
      assert.deepEqual(await state(), before);
      assert.equal(
        (await db.query("SELECT COUNT(*)::int n FROM schema_migrations"))
          .rows[0].n,
        45,
      );
      const col = (
        await db.query(
          "SELECT data_type,is_nullable,column_default FROM information_schema.columns WHERE table_name='products' AND column_name='hb_cash_economics'",
        )
      ).rows[0];
      assert.deepEqual(col, {
        data_type: "jsonb",
        is_nullable: "YES",
        column_default: null,
      });
      assert.equal(
        (
          await db.query(
            "SELECT COUNT(*)::int n FROM products WHERE hb_cash_economics IS NOT NULL",
          )
        ).rows[0].n,
        0,
      );
      // Prior canonical binary keeps its original scalar query contract with the added nullable column.
      const {
        ProductRepository,
      } = require("../../src/repositories/product.repository");
      const repo = new ProductRepository(db);
      const legacyProduct = await repo.get("SCHEMA-HB", "HEPSIBURADA");
      assert.equal(legacyProduct.my_price, "499.00");
      assert.equal(legacyProduct.hb_cash_economics, null);
      const sql = fs.readFileSync(
        path.join(dir, "044_hb_cash_economy.up.sql"),
        "utf8",
      );
      const c = await db.connect();
      try {
        await c.query("BEGIN");
        await c.query(sql);
        await c.query("ROLLBACK");
      } finally {
        c.release();
      }
      assert.deepEqual(await state(), before);
    } finally {
      await db.end();
    }
  },
);
