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
    const { SyncService } = require("../../src/services/sync.service");
    const replace = async (m, price, beforeReturn, costEngine = engine) => {
      const mock = async () => {
        await beforeReturn?.();
        return m === ty
          ? {
              content: [
                {
                  barcode: "SAME",
                  title: "Test",
                  salePrice: price,
                  listPrice: price,
                  commission: 17,
                  approved: true,
                  onSale: true,
                  quantity: 6,
                },
              ],
              last: true,
            }
          : [
              {
                merchantSku: "SAME",
                hepsiburadaSku: "HB-SAME",
                productName: "Test",
                price,
                availableStock: 6,
                isSalable: true,
                commissionRate: 17,
              },
            ];
      };
      const app = new SyncService({
        db,
        costEngine,
        trendyol: { listProducts: mock },
        hepsiburada: { configured: () => true, fetchAllListings: mock },
        audit: { record: async () => {} },
      });
      return m === ty ? app.products() : app.hepsiburadaProducts();
    };
    test("TY • one calculation per changed page, no unrelated SKU writes", async () => {
      const before = await read(hb);
      let costCalls = 0;
      const dbCapture = {
        query: db.query,
        async connect() {
          const c = await db.connect();
          return {
            query(sql, values) {
              if (sql.includes("WITH mapping_totals")) costCalls++;
              return c.query(sql, values);
            },
            release(...args) {
              c.release(...args);
            },
          };
        },
      };
      const app = new SyncService({
        db: dbCapture,
        trendyol: {
          listProducts: async () => ({
            last: true,
            content: ["SAME", "SECOND"].map((barcode) => ({
              barcode,
              title: "Test",
              salePrice: 510,
              listPrice: 510,
              quantity: 6,
              approved: true,
              onSale: true,
              commission: 17,
            })),
          }),
        },
      });
      assert.equal((await app.products()).successful, 2);
      assert.equal(costCalls, 1);
      assert.equal(+(await read(ty)).calculated_net_profit, 138.3);
      assert.deepEqual(await read(hb), before);
      const extra = (
        await db.query(
          "SELECT data_complete,calculated_net_profit FROM products WHERE barcode='SECOND'",
        )
      ).rows[0];
      assert.deepEqual(extra, {
        data_complete: false,
        calculated_net_profit: null,
      });
    });
    test("HB • a merchant identity swap cannot remove a recipe edited during fetch", async () => {
      await db.query(
        "UPDATE products SET hb_sku='ORIGINAL' WHERE marketplace=$1",
        [hb],
      );
      const result = await replace(hb, 510, async () =>
        db.query(
          "UPDATE product_cost_mappings SET quantity=4 WHERE marketplace=$1",
          [hb],
        ),
      );
      assert.equal((await read(hb)).hb_sku, "ORIGINAL");
      assert.equal(result.metadata.concurrentListingsSkipped, 1);
      const items = (
        await db.query(
          "SELECT quantity FROM product_cost_mappings WHERE marketplace=$1",
          [hb],
        )
      ).rows;
      assert.equal(items.length, 1);
      assert.equal(+items[0].quantity, 4);
    });
    for (const m of [ty, hb]) {
      test(
        m +
          " • a blocked cost refresh cannot replace newer price, target and recipe economics",
        async () => {
          const owner = await db.connect(),
            refresh = await db.connect();
          let work;
          try {
            const pid = (await refresh.query("SELECT pg_backend_pid() AS pid"))
              .rows[0].pid;
            await owner.query("BEGIN");
            await owner.query(
              "UPDATE products SET my_price=550,target_profit=300 WHERE marketplace=$1",
              [m],
            );
            await owner.query(
              "UPDATE product_cost_mappings SET quantity=2 WHERE marketplace=$1",
              [m],
            );
            await engine.recalculate("SAME", owner, m);
            const expected = (
              await owner.query(
                "SELECT my_price,target_profit,min_price,calculated_product_cost,calculated_net_profit,calculated_net_margin FROM products WHERE marketplace=$1",
                [m],
              )
            ).rows[0];
            work = engine.recalculate(undefined, refresh, m);
            const until = Date.now() + 5000;
            let locked = false;
            while (!locked && Date.now() < until) {
              locked = (
                await db.query(
                  "SELECT cardinality(pg_blocking_pids($1))>0 AS waiting",
                  [pid],
                )
              ).rows[0].waiting;
              if (!locked)
                await new Promise((resolve) => setTimeout(resolve, 8));
            }
            assert.ok(locked);
            await owner.query("COMMIT");
            assert.equal((await work).processed, 1);
            const actual = await read(m);
            for (const k of Object.keys(expected))
              assert.equal(actual[k], expected[k], k);
          } finally {
            await owner.query("ROLLBACK");
            if (work) await work.catch(() => {});
            refresh.release();
            owner.release();
          }
        },
      );
    }
    for (const m of [ty, hb]) {
      test(
        m +
          " • product sync refreshes own price and economics in one transaction",
        async () => {
          const prev = await read(m === ty ? hb : ty);
          await replace(m, 500, async () => {
            await db.query(
              "update products set target_profit=200,rank=2,buybox_updated_at=now() where marketplace=$1",
              [m],
            );
          });
          const row = await read(m);
          assert.equal(+row.my_price, 500);
          assert.equal(+row.calculated_net_profit, m === ty ? 130 : 113);
          assert.equal(+row.target_profit, 200);
          assert.ok(+row.min_price > 500);
          assert.deepEqual(await read(m === ty ? hb : ty), prev);
        },
      );
      test(
        m + " • missing price cannot display old positive contribution",
        async () => {
          await replace(m, null);
          const p = await read(m);
          assert.equal(p.is_active, false);
          assert.equal(p.calculated_net_profit, null);
          assert.equal(p.calculated_net_margin, null);
        },
      );
      test(
        m + " • a stale catalog page cannot replace a later verification",
        async () => {
          const action = await make(m);
          await replace(m, 450, async () =>
            actions.confirmApplied(action.id, verified),
          );
          const p = await read(m);
          assert.equal(+p.my_price, 500);
          assert.equal(+p.calculated_net_profit, m === ty ? 130 : 113);
          assert.equal((await actions.get(action.id)).status, "SUCCESS");
        },
      );
      test(
        m + " • two refreshes, older provider call finishes last",
        async () => {
          await replace(m, 450, async () => replace(m, 500));
          assert.equal(+(await read(m)).my_price, 500);
        },
      );
      test(
        m +
          " • error rolls back the page and concurrent observers never see half a change",
        async () => {
          const p = await read(m);
          let steps = 0;
          await assert.rejects(
            replace(m, 510, null, {
              async recalculate(code, tx, market) {
                steps++;
                assert.equal(market, m);
                assert.notEqual(tx, db);
                assert.deepEqual(await read(m), p);
                await engine.recalculate(code, tx, m);
                throw new Error("price refresh failure");
              },
            }),
            /price refresh failure/,
          );
          assert.equal(steps, 1);
          assert.deepEqual(await read(m), p);
        },
      );
      test(
        m + " • new recipe missing while catalog was in flight",
        async () => {
          await replace(m, 510, async () =>
            db.query("DELETE FROM product_cost_mappings WHERE marketplace=$1", [
              m,
            ]),
          );
          const p = await read(m);
          assert.equal(+p.my_price, 510);
          assert.equal(p.data_complete, false);
          assert.equal(p.calculated_net_profit, null);
          assert.equal(p.min_price, null);
        },
      );
      test(
        m + " • an unchanged page does not recalculate SKUs again",
        async () => {
          await replace(m, 510);
          let calls = 0;
          await replace(m, 510, null, {
            async recalculate() {
              calls++;
              throw Error("unnecessary");
            },
          });
          assert.equal(calls, 0);
          assert.equal(+(await read(m)).my_price, 510);
        },
      );
    }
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
        m +
          " • no synthetic contribution in a preview with unknown cost or invalid own price",
        async () => {
          const {
            RepricerService,
          } = require("../../src/services/repricer.service");
          const {
            SettingsRepository,
          } = require("../../src/repositories/settings.repository");
          const service = new RepricerService({
            db,
            actions,
            settings: new SettingsRepository(db),
          });
          const getPreview = async () => (await service.preview("SAME", m))[0];
          const ok = await getPreview();
          assert.equal(
            ok.netProfitBefore,
            Number((await read(m)).calculated_net_profit),
          );
          assert.ok(Number.isFinite(ok.expectedProfit));
          for (const sql of [
            "UPDATE products SET my_price=0,calculated_net_profit=NULL WHERE marketplace=$1",
            "UPDATE products SET my_price=490,data_complete=FALSE,calculated_net_profit=122 WHERE marketplace=$1",
            "UPDATE products SET data_complete=TRUE,commission_rate=0 WHERE marketplace=$1",
          ]) {
            await db.query(sql, [m]);
            const preview = await getPreview();
            assert.equal(preview.safetyChecks.safe, false);
            assert.equal(preview.netProfitBefore, null);
            assert.equal(preview.expectedProfit, null);
            assert.equal(preview.expectedMargin, null);
          }
        },
      );
      test(
        m +
          " • invalid price and incomplete cost are not scored as actual profit or loss",
        async () => {
          const {
            DashboardRepository,
          } = require("../../src/repositories/dashboard.repository");
          const board = new DashboardRepository(db);
          const metrics = () => board.get({ marketplace: m, fresh: true });
          const full = await metrics();
          assert.equal(full.topProfit.length, 1);
          for (const sql of [
            "UPDATE products SET my_price=0,calculated_net_profit=-100 WHERE marketplace=$1",
            "UPDATE products SET my_price=20,data_complete=false,calculated_net_profit=-100 WHERE marketplace=$1",
            "UPDATE products SET my_price=20,data_complete=true,commission_rate=0,calculated_net_profit=-100 WHERE marketplace=$1",
          ]) {
            await db.query(sql, [m]);
            const current = await metrics();
            assert.equal(current.kpis.loss_products, 0);
            assert.equal(current.kpis.below_minimum, 0);
            assert.equal(current.kpis.average_margin, null);
            assert.equal(current.topProfit.length, 0);
            assert.equal(current.topRisk.length, 0);
          }
          await db.query(
            "UPDATE products SET commission_rate=17 WHERE marketplace=$1",
            [m],
          );
          await engine.recalculate("SAME", db, m);
          const loss = await metrics();
          assert.equal(loss.kpis.loss_products, 1);
          assert.equal(loss.kpis.below_minimum, 1);
          assert.equal(loss.topRisk.length, 1);
        },
      );
      for (const [before, after, minute] of [
        [1, null, 5],
        [1, 0, 60],
        [0, null, 60],
        [0, 1, 5],
      ])
        test(`${m} • absent ranking is not a loss or a win (${before}, ${after}, ${minute}m)`, async () => {
          const rec = await make(m);
          await actions.confirmApplied(rec.id, verified);
          await db.query(
            "UPDATE repricer_actions SET rank_before=$2, target_rank=NULL, sent_at=NOW()-INTERVAL '2 hours' WHERE id=$1",
            [rec.id, before],
          );
          await db.query(
            "UPDATE products SET rank=$2,buybox_price=500,buybox_updated_at=NOW() WHERE marketplace=$1",
            [m, after],
          );
          const sync = {
            verifyPriceAction: async () => assert.fail("no second receipt"),
            buybox: async () => ({ updatedBarcodes: ["SAME"] }),
          };
          let learns = 0,
            returns = 0;
          const observed = Object.create(actions);
          observed.applyLearningOutcome = async () => {
            learns++;
          };
          observed.createBuyboxRecovery = async () => {
            returns++;
          };
          const svc = new LearningService({
            actions: observed,
            sync,
            marketplace: m,
          });
          const run = await svc.checkOutcomes(minute, rec.id);
          const q = (
            await db.query(
              "SELECT result,target_achieved,buybox_won,buybox_lost FROM price_change_outcomes WHERE action_id=$1",
              [rec.id],
            )
          ).rows;
          assert.deepEqual(q, [
            {
              result: "OBSERVATION_MISSING",
              target_achieved: null,
              buybox_won: null,
              buybox_lost: null,
            },
          ]);
          assert.equal(run.processed, 1);
          assert.equal(run.failed, 0);
          assert.equal(run.successful, 0);
          assert.equal(run.recoveries, 0);
          assert.equal(returns, 0);
          assert.equal(learns, 0);
          assert.equal((await svc.checkOutcomes(minute, rec.id)).processed, 0);
          const row = await actions.get(rec.id);
          assert.equal(row.status, "SUCCESS");
          assert.equal(row.batch_id, "receipt-1");
          assert.equal(row.buybox_lost, null);
          assert.equal(row.buybox_won, null);
          const {
            DashboardRepository,
          } = require("../../src/repositories/dashboard.repository");
          const dashboard = new DashboardRepository(db);
          await dashboard.refresh(m);
          assert.deepEqual(
            (await dashboard.get({ marketplace: m })).charts.strategies,
            [],
          );
        });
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
