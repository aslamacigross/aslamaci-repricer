const test = require("node:test");
const assert = require("node:assert/strict");
const { createDisposablePostgres } = require("../helpers/disposable-postgres");
const { migrate } = require("../../src/db/migrate");
const { CostEngineService } = require("../../src/services/cost-engine.service");
const {
  calculateMinimumPrice,
  calculateNetProfit,
  calculateCommissionAmount,
} = require("../../src/domain/pricing");
test("CostEngine and candidate pricing agree across former basket edges, SKU rates and targets", async () => {
  const db = await createDisposablePostgres();
  try {
    await migrate("up", db);
    await db.query(`INSERT INTO cost_items(item_code,item_name,unit_cost,unit_desi) VALUES('Z','Z',200,1.5);
 INSERT INTO system_settings(key,value) VALUES('default_carrier_hepsiburada','"LOCAL"'),('default_carrier_trendyol','"LOCAL"') ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`);
    const engine = new CostEngineService(db);
    for (const marketplace of ["TRENDYOL", "HEPSIBURADA"]) {
      await db.query(
        "insert into shipping_costs(marketplace,carrier,desi_kg,cost_ex_vat,cost_inc_vat) values ($1,'LOCAL',2,80,96)",
        [marketplace],
      );
      await db.query(
        "insert into shipping_barems(marketplace,carrier,min_basket,max_basket,cost_ex_vat,cost_inc_vat) values($1,'LOCAL',0,399.99,20,24)",
        [marketplace],
      );
      await db.query(
        "insert into packaging_rules(marketplace,rule_scope,match_value,packaging_cost,min_desi,max_desi,active) values($1,'BARCODE','EXACT',20,0,100,true)",
        [marketplace],
      );
      await db.query(
        "insert into products(marketplace,barcode,product_name,my_price,commission_rate,service_fee,target_profit) values($1,'EXACT','sample',600,17,20,300)",
        [marketplace],
      );
      await db.query(
        "insert into product_cost_mappings(marketplace,barcode,cost_item_code,quantity) values($1,'EXACT','Z',1)",
        [marketplace],
      );
      for (const rate of [13, 15, 17, 18, 22])
        for (const salePrice of [199.99, 200, 399.99, 400, 600, 668.99]) {
          await db.query(
            "update products set my_price=$2,commission_rate=$3 where marketplace=$1",
            [marketplace, salePrice, rate],
          );
          await engine.recalculate("EXACT", db, marketplace);
          const p = (
            await db.query(
              "select * from products where marketplace=$1 and barcode='EXACT'",
              [marketplace],
            )
          ).rows[0];
          const input = {
            marketplace,
            productCost: 200,
            shippingCost: 96,
            packagingCost: 20,
            serviceFee: 20,
            targetProfit: 300,
            salePrice,
            commissionRate: rate,
          };
          assert.equal(+p.calculated_shipping_cost, 96);
          assert.equal(+p.min_price, calculateMinimumPrice(input));
          assert.equal(+p.calculated_net_profit, calculateNetProfit(input));
          assert.equal(+p.target_profit, 300);
          if (marketplace === "HEPSIBURADA") {
            assert.ok(
              calculateNetProfit({ ...input, salePrice: p.min_price }) >= 300,
            );
            assert.ok(
              calculateNetProfit({ ...input, salePrice: p.min_price - 0.01 }) <
                300,
            );
            if (rate === 17 && salePrice === 600)
              assert.equal(calculateCommissionAmount(input), 122.4);
          }
        }
      await db.query(
        "delete from shipping_costs where carrier='LOCAL' and marketplace=$1",
        [marketplace],
      );
      await engine.recalculate("EXACT", db, marketplace);
      assert.equal(
        (
          await db.query(
            "select data_complete from products where marketplace=$1 and barcode='EXACT'",
            [marketplace],
          )
        ).rows[0].data_complete,
        false,
      );
    }
  } finally {
    await db.end();
  }
});
