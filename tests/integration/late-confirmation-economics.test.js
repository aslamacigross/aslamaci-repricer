const test = require("node:test");
const assert = require("node:assert/strict");
const { migrate } = require("../../src/db/migrate");
const { createDisposablePostgres } = require("../helpers/disposable-postgres");
const { CostEngineService } = require("../../src/services/cost-engine.service");
const {
  ActionRepository,
} = require("../../src/repositories/action.repository");
const { LearningService } = require("../../src/services/learning.service");

const pg = test.describe;
pg(
  "fresh economics after receipt",
  { skip: !process.env.ASLAMACI_DISPOSABLE_PG_ROOT },
  () => {
    let db, engine, actions;
    const ty = "TRENDYOL",
      hb = "HEPSIBURADA";
    const read = async (m) =>
      (
        await db.query(
          "SELECT * FROM products WHERE marketplace=$1 AND barcode='SAME'",
          [m],
        )
      ).rows[0];
    const verified = {
      expectedBatchId: "receipt-1",
      marketProduct: { salePrice: 500, listPrice: 505 },
      batchResponse: { status: "SUCCESS" },
    };
    const make = async (m) => {
      const action = await actions.create({
        marketplace: m,
        barcode: "SAME",
        product_name: "Test",
        old_price: 490,
        proposed_price: 500,
        action: "FIYAT_ARTIR",
        source: "AUTO",
        status: "AWAITING_RESULT",
        idempotency_key: "no-post-" + m,
        expected_profit: m === ty ? 130 : 113,
        expected_margin: 55,
        safety_checks: { targetShipping: 90 },
      });
      await db.query(
        "UPDATE repricer_actions SET batch_id='receipt-1',sent_at=NOW() WHERE id=$1",
        [action.id],
      );
      return action;
    };
    test.before(async () => {
      db = await createDisposablePostgres();
      assert.ok(db.realPostgres);
      await migrate("up", db);
      engine = new CostEngineService(db);
      actions = new ActionRepository(db, null, { costEngine: engine });
      await db.query(`
     INSERT INTO system_settings(key,value) VALUES ('default_carrier_trendyol','"TEX"'),('default_carrier_hepsiburada','"HBX"')
       ON CONFLICT(key) DO UPDATE SET value=excluded.value;
     INSERT INTO packaging_rules(marketplace,min_desi,max_desi,packaging_cost,profile_name,rule_scope,priority,active)
       VALUES ('TRENDYOL',0,100,5,'Box','DESI',100,TRUE),('HEPSIBURADA',0,100,5,'Box','DESI',100,TRUE);
     INSERT INTO shipping_costs(marketplace,carrier,desi_kg,cost_ex_vat,cost_inc_vat)
       VALUES ('TRENDYOL','TEX',1,75,90),('HEPSIBURADA','HBX',1,75,90);
     INSERT INTO cost_items(item_code,item_name,unit_cost,unit_desi) VALUES('PART','T',180,0.25);
    `);
    });
    test.after(async () => db?.end());
    test.beforeEach(async () => {
      await db.query(`TRUNCATE products,repricer_actions,price_war_log,product_cost_mappings CASCADE;
      UPDATE cost_items SET unit_cost=180 WHERE item_code='PART';
      UPDATE shipping_costs SET cost_inc_vat=90 WHERE carrier IN ('TEX','HBX');
      INSERT INTO products(marketplace,barcode,product_name,commission_rate,my_price,list_price,service_fee,target_profit,is_active,on_sale,approved,stock_quantity)
      VALUES('TRENDYOL','SAME','Test',17,490,490,10,60,true,true,true,6),('HEPSIBURADA','SAME','Test',17,490,490,10,60,true,true,true,6);
      INSERT INTO product_cost_mappings(marketplace,barcode,cost_item_code,quantity)VALUES('TRENDYOL','SAME','PART',1),('HEPSIBURADA','SAME','PART',1);`);
      for (const m of [ty, hb]) await engine.recalculate("SAME", db, m);
    });
    for (const m of [ty, hb]) {
      for (const [name, sql, delta] of [
        [
          "cost increase",
          "UPDATE cost_items SET unit_cost=350 WHERE item_code='PART'",
          -170,
        ],
        [
          "cost decrease",
          "UPDATE cost_items SET unit_cost=100 WHERE item_code='PART'",
          80,
        ],
        [
          "changed tariff",
          "UPDATE shipping_costs SET cost_inc_vat=127.14 WHERE desi_kg=1",
          -37.14,
        ],
        [
          "changed recipe",
          "UPDATE product_cost_mappings SET quantity=2 WHERE barcode='SAME'",
          -180,
        ],
        [
          "changed commission",
          "UPDATE products SET commission_rate=19 WHERE barcode='SAME'",
          m === ty ? -10 : -12,
        ],
        [
          "incomplete recipe",
          "DELETE FROM product_cost_mappings WHERE barcode='SAME'",
          null,
        ],
      ]) {
        test(
          m + " • " + name + " between dispatch and verification",
          async () => {
            const rec = await make(m);
            const afterDispatch = await read(m);
            assert.equal(+afterDispatch.my_price, 490);
            await db.query(sql);
            await db.query(
              "UPDATE products SET target_profit=150 WHERE marketplace=$1",
              [m],
            );
            await engine.recalculate("SAME", db, m);
            const expected = (await read(m)).min_price;
            const other = m === ty ? hb : ty;
            const beforeOther = await read(other);
            const row = await actions.confirmApplied(rec.id, verified);
            const current = await read(m);
            assert.equal(row.status, "SUCCESS");
            assert.equal(+row.expected_profit, m === ty ? 130 : 113);
            assert.equal(current.min_price, expected);
            assert.equal(+current.target_profit, 150);
            assert.equal(+current.my_price, 500);
            if (delta === null) {
              assert.equal(current.calculated_net_profit, null);
              assert.equal(current.calculated_net_margin, null);
              assert.equal(current.data_complete, false);
            } else {
              const gain = +row.expected_profit + delta;
              assert.equal(
                Math.round(current.calculated_net_profit * 100),
                Math.round(gain * 100),
              );
              assert.equal(
                Math.round(current.calculated_net_margin * 100),
                Math.round(gain * 20),
              );
            }
            assert.deepEqual(await read(other), beforeOther);
            await actions.confirmApplied(rec.id, verified);
            assert.equal(
              (await db.query("select count(*)::int n from price_war_log"))
                .rows[0].n,
              1,
            );
          },
        );
      }
      test(
        m + " • no overwrite after a newer own listing during final GET",
        async () => {
          const rec = await make(m);
          const sync = {
            verifyPriceAction: async () => {
              await db.query(
                "UPDATE products SET my_price=530,list_price=530,last_price_change_at=clock_timestamp() WHERE marketplace=$1",
                [m],
              );
              await engine.recalculate("SAME", db, m);
              return { ...verified, status: "VERIFIED", observedPrice: 500 };
            },
          };
          const svc = new LearningService({ actions, sync, marketplace: m });
          await svc.verifyPendingActions(rec.id);
          assert.equal(+(await read(m)).my_price, 530);
          assert.equal((await actions.get(rec.id)).status, "AWAITING_RESULT");
          assert.equal((await actions.get(rec.id)).batch_id, "receipt-1");
          assert.equal(
            (await db.query("select count(*)::int n from price_war_log"))
              .rows[0].n,
            0,
          );
        },
      );
      test(
        m + " • concurrent verification writes one receipt outcome and audit",
        async () => {
          const a = await make(m);
          let count = 0;
          await Promise.all(
            [1, 2].map(() =>
              actions.confirmApplied(a.id, verified, async () => {
                count++;
              }),
            ),
          );
          assert.equal(count, 1);
          assert.equal(
            (await db.query("select count(*)::int n from price_war_log"))
              .rows[0].n,
            1,
          );
        },
      );
      test(m + " • audit failure leaves no partial verification", async () => {
        const a = await make(m);
        const prev = await read(m);
        await assert.rejects(
          actions.confirmApplied(a.id, verified, async () => {
            throw new Error("audit failed");
          }),
          /audit failed/,
        );
        assert.deepEqual(await read(m), prev);
        assert.equal((await actions.get(a.id)).status, "AWAITING_RESULT");
        assert.equal(
          (await db.query("select count(*)::int n from price_war_log")).rows[0]
            .n,
          0,
        );
      });
    }
  },
);
