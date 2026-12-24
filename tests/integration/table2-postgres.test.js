const test = require("node:test");
const assert = require("node:assert/strict");
const { migrate } = require("../../src/db/migrate");
const { createDisposablePostgres } = require("../helpers/disposable-postgres");
const { createPglitePool } = require("../helpers/pglite-pool");
const { CostEngineService } = require("../../src/services/cost-engine.service");
const {
  calculateMinimumPrice,
  calculateNetProfit,
} = require("../../src/domain/pricing");
const { priceShipping } = require("../../src/domain/shipping-policy");
test("SQL materialization matches SKU pricing at every step and for fractional recipe quantities", async () => {
  const db = process.env.ASLAMACI_DISPOSABLE_PG_ROOT
    ? await createDisposablePostgres()
    : await createPglitePool();
  try {
    await migrate("up", db);
    const engine = new CostEngineService(db);
    for (const [m, c] of [
      ["TRENDYOL", "TEX"],
      ["HEPSIBURADA", "hepsiJET"],
    ]) {
      await db.query(
        "INSERT INTO system_settings(key,value) VALUES($1,to_jsonb($2::text)) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        ["default_carrier_" + m.toLowerCase(), c],
      );
      await db.query(
        "INSERT INTO packaging_rules(marketplace,min_desi,max_desi,packaging_cost,profile_name,rule_scope,priority,active) VALUES($1,0,100,15,'FLOOR','DESI',0,TRUE)",
        [m],
      );
      await db.query(
        "INSERT INTO shipping_costs(marketplace,carrier,desi_kg,cost_ex_vat,cost_inc_vat) SELECT $1,$2,n,100,120 FROM generate_series(1,11)n",
        [m, c],
      );
      await db.query(
        `CREATE TEMP TABLE inputs AS SELECT 'B'||row_number() OVER() id,d,price,profit FROM unnest(array[1,3,5,9,9.01,10,10.01]) d CROSS JOIN unnest(array[199.98,199.99,200,200.01,349.98,349.99,350,350.01]) price CROSS JOIN unnest(array[50,100,150,200,300]) profit`,
      );
      await db.query(
        "INSERT INTO cost_items(item_code,item_name,unit_cost,unit_desi) SELECT $1||id,id,120,d FROM inputs",
        [m],
      );
      await db.query(
        "INSERT INTO products(marketplace,barcode,product_name,commission_rate,my_price,service_fee,target_profit,is_active) SELECT $1,id,id,17,price,10,profit,true FROM inputs",
        [m],
      );
      await db.query(
        "INSERT INTO product_cost_mappings(marketplace,barcode,cost_item_code,quantity) SELECT $1,id,$1||id,1 FROM inputs",
        [m],
      );
      await engine.recalculate(null, db, m);
      const { rows } = await db.query(
        "SELECT i.*,p.* FROM inputs i JOIN products p ON p.barcode=i.id WHERE marketplace=$1",
        [m],
      );
      assert.equal(rows.length, 280);
      for (const row of rows) {
        const x = {
          marketplace: m,
          carrier: c,
          desi: +row.d,
          productCost: 120,
          packagingCost: 15,
          serviceFee: 10,
          targetProfit: +row.profit,
          commissionRate: 17,
          shippingCost: 120,
          salePrice: +row.price,
        };
        assert.equal(row.data_complete, true);
        assert.equal(+row.desi, Math.ceil(x.desi));
        assert.equal(+row.calculated_shipping_cost, priceShipping(x));
        assert.equal(+row.min_price, calculateMinimumPrice(x));
        assert.equal(+row.calculated_net_profit, calculateNetProfit(x));
      }
      await db.query(
        "DELETE FROM shipping_costs WHERE marketplace=$1 AND desi_kg=1",
        [m],
      );
      await engine.recalculate(null, db, m);
      const incomplete = (
        await db.query(
          "SELECT * FROM products WHERE marketplace=$1 AND desi=1",
          [m],
        )
      ).rows;
      assert.equal(incomplete.length, 40);
      for (const v of incomplete) {
        assert.equal(v.data_complete, false);
        assert.equal(v.min_price, null);
        assert.equal(v.calculated_net_profit, null);
      }
      await db.query("DROP TABLE inputs");
    }
  } finally {
    await db.end();
  }
});
