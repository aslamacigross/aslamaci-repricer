const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express"),
  request = require("supertest");
const { productsRoutes } = require("../../src/routes/products.routes");
const { migrate } = require("../../src/db/migrate");
const { createDisposablePostgres } = require("../helpers/disposable-postgres");
const {
  ProductRepository,
} = require("../../src/repositories/product.repository");
const {
  safetyCheck,
  effectiveIncreaseLimit,
} = require("../../src/domain/repricer");
const product = {
  is_active: true,
  on_sale: true,
  stock_quantity: 3,
  data_complete: true,
  commission_rate: 10,
  min_price: 100,
  my_price: 1200,
  buybox_price: 155,
  rank: 2,
  auto_update: true,
  buybox_updated_at: new Date().toISOString(),
  calculated_product_cost: 50,
  calculated_net_profit: 800,
};
const cmp = (settings, price = 150, p = product) =>
  safetyCheck({
    product: p,
    settings,
    global: {
      maxChangePct: 5,
      repricerEnabled: true,
      dryRun: false,
      maxDailyDecreasePct: 0,
    },
    proposal: { proposedPrice: price, expectedProfit: 65, targetRank: 1 },
    today: { actionCount: 9999 },
  });
test("large real movement and invalid input are distinct", () => {
  const s = {
    daily_action_limit: 0,
    max_single_change_pct: 0,
    min_change_interval_minutes: 0,
    max_increase_tl: 0,
  };
  assert.equal(effectiveIncreaseLimit(s), Infinity);
  for (const price of [150, 9000]) assert.deepEqual(cmp(s, price).failures, []);
  for (const x of [0, -1, Infinity, NaN])
    assert.ok(cmp(s, x).failures.includes("TARGET_PRICE_INVALID"));
  assert.ok(
    cmp(s, 150, { ...product, my_price: NaN }).failures.includes(
      "CURRENT_PRICE_INVALID",
    ),
  );
  assert.ok(
    cmp(s, 150, { ...product, data_complete: false }).failures.includes(
      "COST_INCOMPLETE",
    ),
  );
  assert.ok(
    cmp({ ...s, daily_action_limit: 3 }).failures.includes(
      "DAILY_ACTION_LIMIT",
    ),
  );
  assert.ok(
    cmp({ ...s, max_single_change_pct: 10 }).failures.includes(
      "SINGLE_CHANGE_LIMIT",
    ),
  );
  assert.ok(
    cmp({ ...s, minimum_profit_tl: 300 }).failures.includes(
      "MIN_PROFIT_TL_VIOLATION",
    ),
  );
  assert.ok(cmp(s, 50).failures.includes("BELOW_MIN_PRICE"));
});
test(
  "SKU PATCH persists zero, no daily or cooldown fallback, no marketplace crossover",
  { skip: process.env.ASLAMACI_HB_DATABASE !== "postgres" },
  async () => {
    const db = await createDisposablePostgres();
    try {
      await migrate("up", db);
      for (const m of ["TRENDYOL", "HEPSIBURADA"]) {
        await db.query(
          "INSERT INTO products(marketplace,barcode,product_name) VALUES ($1,'P','P')",
          [m],
        );
        await db.query(
          "INSERT INTO product_settings(marketplace,barcode,minimum_profit_tl) VALUES ($1,'P',300)",
          [m],
        );
      }
      const app = express(),
        products = new ProductRepository(db);
      app.use(express.json(), (req, res, next) => {
        req.user = { username: "test" };
        next();
      });
      app.use(productsRoutes({ products, audit: { record: async () => {} } }));
      app.use((err, req, res, next) =>
        res.status(err.status || err.statusCode || 500).end(),
      );
      const path = "/P?marketplace=HEPSIBURADA";
      for (const v of [-1, 0.5, " ", false])
        await request(app)
          .patch(path)
          .send({ daily_action_limit: v })
          .expect(400);
      await request(app)
        .patch(path)
        .send({
          min_change_interval_minutes: 1,
          daily_action_limit: 0,
          max_single_change_pct: 0,
        })
        .expect(200);
      const hb = (await products.get("P", "HEPSIBURADA")).settings;
      assert.deepEqual(
        [
          hb.min_change_interval_minutes,
          hb.daily_action_limit,
          +hb.max_single_change_pct,
          +hb.minimum_profit_tl,
        ],
        [1, 0, 0, 300],
      );
      assert.equal(
        (await products.get("P", "TRENDYOL")).settings.daily_action_limit,
        3,
      );
      assert.equal(cmp(hb).failures.includes("DAILY_ACTION_LIMIT"), false);
    } finally {
      await db.end();
    }
  },
);
