const test = require("node:test"),
  assert = require("node:assert/strict");
const {
  calculateMinimumPrice,
  calculateNetProfit,
  calculateCommissionAmount,
  selectShippingCost,
} = require("../../src/domain/pricing");
const { table2, priceShipping } = require("../../src/domain/shipping-policy");
const { inspectTarget } = require("../../src/domain/candidate-economics");
const { proposePrice, safetyCheck } = require("../../src/domain/repricer");
const ty = "TRENDYOL",
  hb = "HEPSIBURADA";
const prices = [19998, 19999, 20000, 20001, 34998, 34999, 35000, 35001];
const spec = {
  TEX: [8800, 9449],
  Aras: [9700, 10349],
  "DHL eCommerce": [10750, 11399],
  "Kolay Gelsin": [10600, 11249],
  PTT: [8999, 9649],
  Sürat: [10450, 11099],
  Yurtiçi: [13699, 14299],
};
for (const [carrier, fees] of Object.entries(spec))
  test(carrier + " price and desi boundaries", () => {
    for (const desi of [1, 3, 5, 9, 9.001, 10, 10.001, 11])
      for (const p of prices) {
        const params = {
          marketplace: ty,
          desi,
          salePrice: p / 100,
          carrier,
          costs: [{ desi_kg: Math.ceil(desi), carrier, cost_inc_vat: 185 }],
        };
        const expected =
          p >= 35000 || desi > 10 ? 185 : fees[+(p >= 20000)] / 100;
        assert.equal(selectShippingCost(params), expected);
        assert.equal(selectShippingCost({ ...params, eligible: false }), 185);
        assert.equal(selectShippingCost({ ...params, marketplace: hb }), 185);
      }
    for (const desi of [null, undefined, 0, -1, "BAD"])
      assert.equal(
        selectShippingCost({
          marketplace: ty,
          desi,
          carrier,
          salePrice: 100,
          costs: [{ desi_kg: 0, carrier, cost_inc_vat: 30 }],
        }),
        0,
      );
    assert.equal(table2({ marketplace: ty, carrier: "CEVA", desi: 1 }), null);
  });
test("Independent first-safe-cent oracle on step functions, separate HB rounding and custom contributions", () => {
  let count = 0;
  for (const marketplace of [ty, hb])
    for (const target of [0, 55, 100, 150, 200, 300])
      for (const cost of [10, 31, 53, 110, 132, 168, 222, 351])
        for (const rate of [13, 17, 18.5, 22]) {
          const input = {
            marketplace,
            carrier: "TEX",
            desi: 3,
            commissionRate: rate,
            productCost: cost,
            shippingCost: 120,
            packagingCost: 8,
            serviceFee: 10,
            targetProfit: target,
          };
          const result = calculateMinimumPrice(input);
          let p = 1;
          for (; p < 130000; p++) {
            const net = Math.floor((p * rate * 10 + 500) / 1000);
            const vat = marketplace === hb ? Math.floor((net + 2) / 5) : 0;
            const ship =
              marketplace === hb || p >= 35000
                ? 12000
                : p >= 20000
                  ? 9449
                  : 8800;
            if (p - net - vat - ship - (cost + 18) * 100 >= target * 100) break;
          }
          assert.equal(result, p / 100, JSON.stringify(input));
          assert.ok(
            calculateNetProfit({ ...input, salePrice: result }) >= target,
          );
          count++;
        }
  assert.equal(count, 384);
});
test("A safe 349.99 does not make 350 safe, and a recovery never falls back down", () => {
  const p = {
    marketplace: ty,
    tariff_carrier: "TEX",
    desi: 3,
    my_price: 350,
    calculated_product_cost: 120,
    commission_rate: 17,
    service_fee: 10,
    packaging_cost: 15,
    target_profit: 50,
    standard_shipping: 120,
    calculated_shipping_cost: 120,
    data_complete: true,
    min_price: 348.78,
    rank: 2,
    buybox_price: 320,
    buybox_updated_at: new Date(),
    stock_quantity: 5,
    on_sale: true,
    is_active: true,
    auto_update: true,
  };
  const s = {
    mode: "AUTOMATIC",
    strategy: "Normal",
    min_change_interval_minutes: 0,
    max_single_change_pct: 0,
    unlimited_increase: true,
    daily_action_limit: 0,
    minimum_profit_tl: 50,
  };
  assert.ok(inspectTarget(p, s, 349.99).profit >= 50);
  assert.ok(
    inspectTarget(p, s, 350).failures.includes("MIN_PROFIT_TL_VIOLATION"),
  );
  const q = proposePrice(p, s);
  assert.equal(q.action, "MIN_FIYATA_TOPARLA");
  assert.ok(q.proposedPrice > 350 && q.expectedProfit >= 50);
  const unsafe = { ...q, proposedPrice: 350, expectedProfit: 999 };
  assert.equal(
    safetyCheck({ product: p, settings: s, proposal: unsafe }).safe,
    false,
  );
  const blocked = proposePrice(p, { ...s, maximum_price: 349 });
  assert.equal(blocked.action, "KORU");
  assert.equal(blocked.blockerCode, "NO_SAFE_PRICE");
  const v = { ...p, my_price: 349.99, calculated_shipping_cost: 94.49 };
  assert.equal(inspectTarget(v, s, 350).shipping, 120);
  assert.ok(
    inspectTarget(v, s, 350).failures.includes("MIN_PROFIT_TL_VIOLATION"),
  );
  assert.equal(proposePrice(v, { ...s, strategy: "Manuel" }).action, "KORU");
});
test("HB single tax, no TY bands or temporary shipping exemption", () => {
  for (const [desi, n, g] of [
    [1, 81.99, 98.39],
    [3, 99.99, 119.99],
    [5, 115.99, 139.19],
    [10, 159.99, 191.99],
    [20, 260.99, 313.19],
    [30, 372.99, 447.59],
  ]) {
    const t = require("../../data/hepsiburada-shipping-2026-12-01.json");
    assert.equal(t.rows[desi][1 + t.carriers.indexOf("hepsiJET")], n);
    for (const salePrice of [100, 299, 600])
      assert.equal(
        priceShipping({
          marketplace: hb,
          desi,
          carrier: "hepsiJET",
          salePrice,
          shippingCost: g,
        }),
        g,
      );
  }
  assert.equal(
    calculateCommissionAmount({
      marketplace: hb,
      salePrice: 600,
      commissionRate: 17,
    }),
    122.4,
  );
  assert.equal(
    calculateCommissionAmount({
      marketplace: ty,
      salePrice: 600,
      commissionRate: 17,
    }),
    102,
  );
});
