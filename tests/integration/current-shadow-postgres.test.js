const test = require("node:test"),
  assert = require("node:assert/strict"),
  request = require("supertest"),
  express = require("express");
const { repricerRoutes } = require("../../src/routes/repricer.routes");
const {
  HepsiburadaCashEconomyService,
} = require("../../src/services/hepsiburada-cash-economy.service");
const { createDisposablePostgres } = require("../helpers/disposable-postgres");
const { migrate } = require("../../src/db/migrate");
const { RepricerService } = require("../../src/services/repricer.service");
const {
  SettingsRepository,
} = require("../../src/repositories/settings.repository");
const {
  ActionRepository,
} = require("../../src/repositories/action.repository");
test(
  "Exact current shadow comparison has no dispatch, cache or proposal authority",
  { skip: process.env.ASLAMACI_HB_DATABASE !== "postgres" },
  async (t) => {
    const db = await createDisposablePostgres();
    t.after(() => db.end());
    await migrate("up", db);
    await db.query(`insert into products(marketplace,barcode,merchant_sku,hb_sku,my_price,commission_rate,calculated_product_cost,calculated_shipping_cost,packaging_cost,service_fee,data_complete,desi)
 select 'HEPSIBURADA',b,b,'H'||b,600,17,200,96,20,20,true,1 from unnest(array['A','B']) b`);
    const scope = {
      merchantId: "m",
      merchantSku: "A",
      hbSku: "HA",
      marketplace: "HEPSIBURADA",
    };
    const cfg = {
      hepsiburadaMerchantId: "m",
      hepsiburadaCashEconomyMode: "OFF",
      hepsiburadaCashAllowlist: [scope],
      hepsiburadaCashContract: { scope: "CURRENT_PRICE_ONLY" },
    };
    let gets = 0;
    const service = new HepsiburadaCashEconomyService({
      db,
      config: () => cfg,
      floor: {
        loadBatch: async () => ({
          rates: [{ desi_kg: 1, carrier: "X", cost_inc_vat: 96 }],
          barems: [],
          carrier: "X",
        }),
      },
      hepsiburada: {
        readListingForPrice: async () => ({ ...scope, price: 600 }),
        readCommissionForPrice: async () => {
          gets++;
          return {
            ...scope,
            source: "HEPSIBURADA_COMMISSION_API",
            requestScope: "AUTHENTICATED_MERCHANT_GET",
            checkedAt: new Date().toISOString(),
            quotedPrice: 600,
            rate: 17,
            vatBasis: "UNKNOWN",
          };
        },
      },
    });
    const repricer = new RepricerService({
      db,
      hbCashEconomy: service,
      actions: new ActionRepository(db),
      settings: new SettingsRepository(db),
    });
    const app = express();
    app.use(express.json(), repricerRoutes({ repricer }));
    const read = async (barcode) =>
      (
        await request(app)
          .post("/repricer/preview")
          .send({ marketplace: scope.marketplace, barcode })
          .expect(200)
      ).body;
    const normal = await read("A");
    assert.equal(normal.shadow, undefined);
    cfg.hepsiburadaCashEconomyMode = "SHADOW";
    assert.equal(service.policy().mode, "OFF");
    assert.equal((await read("B")).shadow, undefined);
    assert.equal(gets, 0);
    const r = await read("A");
    assert.equal(r.shadow.cashContribution, 141.6);
    assert.equal(r.shadow.pricingAuthorized, false);
    assert.equal(r.shadow.commission.gross, 122.4);
    for (const x of [r, normal]) delete x.items[0].expiresAt;
    assert.deepEqual(r.items, normal.items);
    assert.equal((await read("A")).shadow.status, "COOLDOWN");
    assert.equal(gets, 1);
    assert.equal(
      (
        await db.query(
          "select count(*)::int n from products where hb_cash_economics is not null",
        )
      ).rows[0].n,
      0,
    );
    assert.equal(
      (await db.query("select count(*)::int n from repricer_actions")).rows[0]
        .n,
      0,
    );
    cfg.hepsiburadaCashEconomyMode = "ENFORCE";
    assert.throws(() => service.policy());
  },
);
