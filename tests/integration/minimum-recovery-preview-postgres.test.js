const assert = require("node:assert/strict");
const test = require("node:test");
const express = require("express");
const request = require("supertest");
const { migrate } = require("../../src/db/migrate");
const { createDisposablePostgres } = require("../helpers/disposable-postgres");
const {
  ActionRepository,
} = require("../../src/repositories/action.repository");
const {
  SettingsRepository,
} = require("../../src/repositories/settings.repository");
const {
  ProductRepository,
} = require("../../src/repositories/product.repository");
const { RepricerService } = require("../../src/services/repricer.service");
const { ActionService } = require("../../src/services/action.service");
const { systemRoutes } = require("../../src/routes/system.routes");

test(
  "Buybox exposes the same marketplace-scoped open action that blocks floor recovery",
  {
    skip: process.env.ASLAMACI_HB_DATABASE !== "postgres",
  },
  async () => {
    const db = await createDisposablePostgres();
    const transaction = async (work) => {
      const client = await db.connect();
      try {
        await client.query("BEGIN");
        const result = await work(client);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    };
    try {
      await migrate("up", db);
      const actions = new ActionRepository(db, transaction);
      const products = new ProductRepository(db);
      const settings = new SettingsRepository(db);
      const repricer = new RepricerService({ db, actions, settings });
      let providerCalls = 0;
      const executor = new ActionService({
        actions,
        products,
        repricer,
        withTransaction: transaction,
        trendyol: {
          async updatePrices() {
            providerCalls++;
          },
        },
      });
      await db.query(`
      INSERT INTO system_settings(key,value) VALUES
        ('global_dry_run','false'),('global_repricer_enabled','true'),
        ('global_max_price_change_pct','0'),('global_max_daily_decrease_pct','0')
      ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value;
      INSERT INTO products(marketplace,barcode,product_name,my_price,min_price,buybox_price,rank,
        buybox_updated_at,commission_rate,is_active,on_sale,auto_update,data_complete,stock_quantity)
      SELECT marketplace,barcode,barcode,100,125,100,1,NOW(),15,true,true,true,true,5
      FROM (VALUES ('TRENDYOL','FLOOR'),('TRENDYOL','CLEAR'),
        ('TRENDYOL','WAIT'),('TRENDYOL','MANUAL'),('HEPSIBURADA','CLEAR')) AS p(marketplace,barcode);
      INSERT INTO system_settings(key,value) VALUES('default_carrier_trendyol','"MOCK"'),('default_carrier_hepsiburada','"MOCK"') ON CONFLICT (key) DO UPDATE SET value=excluded.value;
      INSERT INTO shipping_costs(marketplace,carrier,desi_kg,cost_ex_vat,cost_inc_vat) VALUES ('TRENDYOL','MOCK',1,8.33,10),('HEPSIBURADA','MOCK',1,8.33,10);
      UPDATE products SET calculated_product_cost=20,calculated_shipping_cost=10,desi=1,packaging_cost=1,service_fee=1,target_profit=10;
      INSERT INTO product_settings(marketplace,barcode,mode,auto_update,strategy)
      SELECT marketplace,barcode,CASE WHEN barcode='MANUAL' THEN 'MANUAL' ELSE 'AUTOMATIC' END,true,'Normal'
        FROM products;
      INSERT INTO repricer_actions(id,marketplace,barcode,old_price,proposed_price,action,status,idempotency_key,expires_at,batch_id)
      VALUES (100,'TRENDYOL','FLOOR',96,97,'FIYAT_ARTIR','SENDING','legacy-unknown',NOW()-INTERVAL '5 days',NULL),
        (101,'HEPSIBURADA','CLEAR',96,97,'FIYAT_ARTIR','SENDING','different-market',NULL,NULL),
        (102,'TRENDYOL','CLEAR',100,125,'FIYAT_ARTIR','PENDING','expired',NOW()-INTERVAL '1 day',NULL),
        (103,'TRENDYOL','WAIT',100,125,'FIYAT_ARTIR','AWAITING_RESULT','known-batch',NULL,'batch-1');
    `);
      const app = express();
      app.use(
        systemRoutes({
          repricer,
          products: {
            async list({ marketplace }) {
              return {
                items: (
                  await db.query(
                    "SELECT barcode FROM products WHERE marketplace=$1",
                    [marketplace],
                  )
                ).rows,
              };
            },
          },
        }),
      );
      const result = await request(app)
        .get("/buybox?marketplace=TRENDYOL")
        .expect(200);
      const rows = Object.fromEntries(
        result.body.items.map((row) => [row.barcode, row]),
      );
      assert.equal(rows.FLOOR.preview_proposed_price, 125);
      assert.deepEqual(rows.FLOOR.preview_blocked_reasons, [
        "OPEN_ACTION_EXISTS",
      ]);
      assert.deepEqual(rows.FLOOR.preview_open_action, {
        id: "100",
        status: "SENDING",
      });
      assert.deepEqual(rows.WAIT.preview_open_action, {
        id: "103",
        status: "AWAITING_RESULT",
      });
      assert.deepEqual(rows.CLEAR.preview_blocked_reasons, []);
      assert.equal(rows.CLEAR.preview_open_action, null);
      assert.ok(
        rows.MANUAL.preview_blocked_reasons.includes("AUTOMATIC_MODE_REQUIRED"),
      );

      const blocked = await repricer.generate({
        barcode: "FLOOR",
        source: "AUTO",
      });
      assert.equal(blocked.created, 0);
      assert.equal(String(blocked.skippedItems[0].actionId), "100");
      const clear = await repricer.generate({
        barcode: "CLEAR",
        source: "AUTO",
      });
      assert.equal(clear.created, 1);
      const duplicate = await repricer.generate({
        barcode: "CLEAR",
        source: "AUTO",
      });
      assert.equal(duplicate.created, 0);

      await db.query(`
      INSERT INTO repricer_actions(id,marketplace,barcode,old_price,proposed_price,action,status,idempotency_key)
      VALUES (104,'TRENDYOL','FLOOR',100,125,'FIYAT_ARTIR','APPROVED','test-approved');
    `);
      await assert.rejects(executor.apply(104, "system"), {
        code: "OPEN_ACTION_EXISTS",
      });
      assert.equal(providerCalls, 0);
      const protectedAction = await actions.get(100);
      assert.equal(protectedAction.status, "SENDING");
      assert.equal(protectedAction.batch_id, null);
    } finally {
      await db.end();
    }
  },
);
