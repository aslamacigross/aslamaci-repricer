const test = require("node:test");
const assert = require("node:assert/strict");
const {
  reviewFloor,
  createFloorObserver,
} = require("../../src/services/floor-reassessment.service");
const { migrate } = require("../../src/db/migrate");
const { createDisposablePostgres } = require("../helpers/disposable-postgres");
const { RepricerService } = require("../../src/services/repricer.service");
const {
  SettingsRepository,
} = require("../../src/repositories/settings.repository");
const {
  ActionRepository,
} = require("../../src/repositories/action.repository");
test(
  "A fresh AUTO review cannot convert observations into historical receipt or price authority",
  { skip: process.env.ASLAMACI_HB_DATABASE !== "postgres" },
  async () => {
    const db = await createDisposablePostgres();
    try {
      await migrate("up", db);
      await db.query(`
 INSERT INTO system_settings(key,value) VALUES ('global_dry_run','false'),('global_repricer_enabled','true'),('global_max_price_change_pct','0'),('global_max_daily_decrease_pct','0'),('price_dispatch_gate_v1','{"closed":false,"tickets":[]}') ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value;
 INSERT INTO products(marketplace,barcode,product_name,my_price,min_price,buybox_price,rank,buybox_updated_at,commission_rate,is_active,on_sale,auto_update,data_complete,stock_quantity,calculated_product_cost,calculated_shipping_cost,packaging_cost,service_fee,target_profit)
 VALUES ('TRENDYOL','F','F',100,125,100,1,NOW(),15,true,true,true,true,5,80,10,2,1,10);
 UPDATE products SET desi=2;
 INSERT INTO system_settings(key,value) VALUES ('default_carrier_trendyol','"SAFE"') ON CONFLICT(key) DO UPDATE SET value=excluded.value;
 INSERT INTO shipping_costs(marketplace,carrier,desi_kg,cost_ex_vat,cost_inc_vat) VALUES ('TRENDYOL','SAFE',2,8.33,10);
 INSERT INTO cost_items(item_code,item_name,unit_cost,unit_desi) VALUES('C','Foo',40,1);
 INSERT INTO product_cost_mappings(marketplace,barcode,cost_item_code,quantity) VALUES('TRENDYOL','F','C',2);
 INSERT INTO product_settings(marketplace,barcode,mode,auto_update,strategy,minimum_profit_tl) VALUES('TRENDYOL','F','AUTOMATIC',true,'Normal',10);
 INSERT INTO repricer_actions(id,marketplace,barcode,old_price,proposed_price,action,status,idempotency_key,expires_at)
 VALUES(3,'TRENDYOL','F',95,100,'FIYAT_ARTIR','SENDING','test-floor',NOW()-INTERVAL '90 days');`);
      const repricer = new RepricerService({
        db,
        actions: new ActionRepository(db),
        settings: new SettingsRepository(db),
      });
      let t = Date.now() + 100;
      const readOwnListing = async (s) => ({
        ...s,
        authenticated: true,
        at: t++,
        price: 100,
      });
      const review = (options = {}) =>
        reviewFloor({
          db,
          repricer,
          barcode: "F",
          merchant: "S",
          actionId: 3,
          marketplace: "TRENDYOL",
          readOwnListing,
          now: () => t,
          maxObservationAgeMs: 30000,
          ...options,
        });
      let gets = 0;
      const observer = () =>
        createFloorObserver({
          db,
          repricer,
          merchant: "S",
          marketplace: "TRENDYOL",
          maxObservationAgeMs: 30000,
          now: () => t,
          readOwnListing: async (s) => {
            gets++;
            return readOwnListing(s);
          },
        });
      const tick = observer(),
        key = { barcode: "F", actionId: 3 };
      const [a, b] = await Promise.all([tick(key), tick(key)]);
      assert.equal(gets, 1);
      assert.equal(a, b);
      assert.equal(a.floorDeficitOnly, true);
      assert.equal((await tick(key)).nextScope, null);
      assert.equal((await observer()(key)).repeat, false);
      assert.equal(
        (
          await repricer.generate({
            barcode: "F",
            marketplace: "TRENDYOL",
            source: "AUTO",
          })
        ).created,
        0,
      );
      const one = await review();
      assert.equal(one.reason, "UNRESOLVED_POST");
      const twice = await review({ previous: one.observation });
      assert.equal(twice.repeat, true);
      assert.equal(twice.authorized, false);
      assert.equal(twice.below, true);
      assert.deepEqual(twice.blockers, ["OPEN_ACTION_EXISTS"]);
      assert.equal(
        (
          await review({
            readOwnListing: async (s) => ({
              ...(await readOwnListing(s)),
              merchant: "X",
            }),
          })
        ).reason,
        "LISTING_UNVERIFIED",
      );
      assert.equal(
        (
          await review({
            readOwnListing: async (s) => ({
              ...(await readOwnListing(s)),
              price: 99,
            }),
          })
        ).reason,
        "REFRESH_SKU_AND_BUYBOX",
      );
      assert.equal(
        (
          await review({
            readOwnListing: async (s) => {
              await db.query("UPDATE cost_items SET unit_cost=41");
              return readOwnListing(s);
            },
          })
        ).reason,
        "STALE_REVIEW",
      );
      assert.equal((await review()).reason, "ECONOMICS_UNVERIFIED");
      await db.query(
        "UPDATE cost_items SET unit_cost=40; UPDATE product_settings SET mode='MANUAL'",
      );
      assert.equal((await review()).reason, "AUTO_INELIGIBLE");
      await db.query(
        "UPDATE product_settings SET mode='AUTOMATIC'; UPDATE system_settings SET value='{\"closed\":true}' WHERE key='price_dispatch_gate_v1'",
      );
      assert.equal((await review()).reason, "DISPATCH_NOT_CLEAR");
      assert.deepEqual(
        (await db.query("SELECT status,batch_id FROM repricer_actions")).rows,
        [{ status: "SENDING", batch_id: null }],
      );
      await db.query(
        `UPDATE system_settings SET value='{"closed":false,"tickets":[]}' WHERE key='price_dispatch_gate_v1';UPDATE repricer_actions SET status='AWAITING_RESULT',sent_at=NOW()-interval '1 day',batch_id='abc',api_response='{"dispatchReceipt":{"batchId":"abc"}}'`,
      );
      assert.equal((await review()).reason, "WAIT_VERIFICATION");
      await db.query(
        "UPDATE repricer_actions SET status='SUCCESS',verified_at=NOW()-interval '1 minute'",
      );
      assert.equal((await tick(key)).reason, "OUTCOME_NOT_VERIFIED");
      await db.query(
        `UPDATE repricer_actions SET api_response='{"dispatchReceipt":{"batchId":"abc","outcome":"ACCEPTED","actionId":3,"actor":"test","before":"SENDING","after":"AWAITING_RESULT","recordedAt":"2020-01-01T00:00:00Z"}}' WHERE id=3`,
      );
      const first = await review({ previous: one.observation });
      assert.equal(first.reason, "OBSERVE_AGAIN");
      const decision = await review({ previous: first.observation });
      assert.equal(decision.reason, "REASSESS_ON_NATURAL_CYCLE");
      assert.equal(decision.authorized, false);
      assert.equal(decision.replay, false);
      assert.equal((await tick(key)).nextScope, null);
      const fresh = await tick(key);
      assert.deepEqual(fresh.nextScope, {
        marketplace: "TRENDYOL",
        barcode: "F",
      });
      // No previous target or approval transferred. A regular AUTO cycle still
      // performs a complete decision and creates exactly one fresh PENDING.
      await db.query(
        "SELECT setval(pg_get_serial_sequence('repricer_actions','id'), 10)",
      );
      const gen = () =>
        repricer.generate({ ...fresh.nextScope, source: "AUTO" });
      const concurrent = await Promise.all([gen(), gen()]);
      assert.equal(
        concurrent.reduce((s, r) => s + r.created, 0),
        1,
      );
      const row = concurrent.flatMap((x) => x.items)[0];
      assert.equal(row.status, "PENDING");
      assert.equal(+row.proposed_price, 125);
      assert.equal((await tick(key)).reason, "OUTDATED_ACTION");
    } finally {
      await db.end();
    }
  },
);
