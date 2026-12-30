const test = require("node:test");
const assert = require("node:assert/strict");
const { migrate } = require("../../src/db/migrate");
const { createDisposablePostgres } = require("../helpers/disposable-postgres");
const { createPglitePool } = require("../helpers/pglite-pool");
const { CostEngineService } = require("../../src/services/cost-engine.service");
const {
  ActionRepository,
} = require("../../src/repositories/action.repository");
const {
  ProductRepository,
} = require("../../src/repositories/product.repository");
const { inspectTarget } = require("../../src/domain/candidate-economics");

test("verified changes publish the correct shipping band in the receipt transaction, once per affected SKU", async () => {
  const db = process.env.ASLAMACI_DISPOSABLE_PG_ROOT
    ? await createDisposablePostgres()
    : await createPglitePool();
  try {
    await migrate("up", db);
    const engine = new CostEngineService(db);
    const products = new ProductRepository(db);
    let calls = 0,
      fail = false;
    const actions = new ActionRepository(db, null, {
      costEngine: {
        async recalculate(code, client, market) {
          assert.notEqual(client, db);
          assert.equal(code, "CROSS");
          assert.equal(market, "TRENDYOL");
          calls++;
          if (fail) throw new Error("fixture refresh error");
          return engine.recalculate(code, client, market);
        },
      },
    });
    await db.query(`
      INSERT INTO system_settings(key,value) VALUES('default_carrier_trendyol','"TEX"')
        ON CONFLICT(key) DO UPDATE SET value=excluded.value;
      INSERT INTO packaging_rules(marketplace,min_desi,max_desi,packaging_cost,profile_name,rule_scope,priority,active)
        VALUES('TRENDYOL',0,100,5,'Box','DESI',0,TRUE);
      INSERT INTO shipping_costs(marketplace,carrier,desi_kg,cost_ex_vat,cost_inc_vat)
        VALUES('TRENDYOL','TEX',1,81.95,98.34);
      INSERT INTO cost_items(item_code,item_name,unit_cost,unit_desi)
        VALUES('CROSS-P','Anonymous',20,0.5);
      INSERT INTO products(marketplace,barcode,product_name,commission_rate,my_price,service_fee,target_profit,is_active)
        VALUES('TRENDYOL','CROSS','T',10,199.99,2,25,true),('HEPSIBURADA','CROSS','H',10,350,2,25,true);
      INSERT INTO product_cost_mappings(marketplace,barcode,cost_item_code,quantity)
        VALUES('TRENDYOL','CROSS','CROSS-P',2)`);
    await engine.recalculate("CROSS", db, "TRENDYOL");
    const get = () => products.get("CROSS", "TRENDYOL");
    const hb = await products.get("CROSS", "HEPSIBURADA");
    const initial = await get();
    assert.equal(+initial.calculated_shipping_cost, 88);
    let step = 0;
    for (const [to, shipping, bandChanged] of [
      [200, 94.49, true],
      [349.99, 94.49, false],
      [350, 98.34, true],
      [350.01, 98.34, false],
      [349.99, 94.49, true],
      [199.99, 88, true],
    ]) {
      const before = await get();
      const proof = inspectTarget(before, {}, to);
      assert.deepEqual(proof.failures, []);
      assert.equal(proof.shipping, shipping);
      const a = await actions.create({
        marketplace: "TRENDYOL",
        barcode: "CROSS",
        old_price: before.my_price,
        proposed_price: to,
        action: to > +before.my_price ? "FIYAT_ARTIR" : "FIYAT_DUSUR",
        source: "AUTO",
        idempotency_key: "cross-" + ++step,
        status: "AWAITING_RESULT",
        expected_profit: proof.profit,
        safety_checks: {
          economicFingerprint: proof.fingerprint,
          targetShipping: proof.shipping,
        },
      });
      const batch = "mock-" + a.id;
      await db.query(
        "UPDATE repricer_actions SET batch_id=$2,sent_at=NOW() WHERE id=$1",
        [a.id, batch],
      );
      const verify = (id = batch) =>
        actions.confirmApplied(a.id, {
          expectedBatchId: id,
          marketProduct: { salePrice: to, listPrice: to },
          batchResponse: { status: "SUCCESS" },
        });
      await assert.rejects(verify("wrong"), /batch/);
      if (step === 3) {
        fail = true;
        await assert.rejects(verify(), /fixture refresh/);
        assert.equal((await actions.get(a.id)).status, "AWAITING_RESULT");
        assert.deepEqual(await get(), before);
        fail = false;
      }
      const n = calls;
      await verify();
      await verify();
      const after = await get();
      assert.equal(+after.calculated_shipping_cost, shipping);
      assert.equal(+after.calculated_total_cost, 40 + 5 + 2 + 25 + shipping);
      assert.equal(+after.calculated_net_profit, proof.profit);
      assert.deepEqual(inspectTarget(after, {}, to).failures, []);
      assert.equal(
        shipping !== Number(before.calculated_shipping_cost),
        bandChanged,
      );
      // Same shipping band no longer proves that unit costs are unchanged.
      assert.equal(calls - n, 1);
      assert.equal(+after.min_price, +initial.min_price);
      assert.equal(+after.target_profit, 25);
      assert.equal(+after.calculated_product_cost, 40);
      assert.deepEqual(after.economic_recipe, initial.economic_recipe);
    }
    assert.deepEqual(await products.get("CROSS", "HEPSIBURADA"), hb);
    assert.equal(
      +(
        await db.query(
          "SELECT COUNT(*) FROM price_war_log WHERE barcode='CROSS'",
        )
      ).rows[0].count,
      step,
    );
  } finally {
    await db.end();
  }
});
