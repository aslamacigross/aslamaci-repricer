const test = require("node:test");
const assert = require("node:assert/strict");
const {
  commissionCash,
} = require("../../src/domain/hepsiburada-commission-cash");
const { currentComparison } = require("../../src/domain/hb-current-comparison");
const now = Date.parse("2026-12-21T10:00Z");
const campaign = {
  state: "VERIFIED",
  buyerRevenue: 668.99,
  hbFundedDiscount: 0,
  sellerFundedDiscount: 0,
};
const quote = (skuRate = 17, vatBasis = "EXCLUDED") =>
  commissionCash({
    commissionBase: 668.99,
    skuRate,
    vatBasis,
    vatRate: 20,
    roundingProfile: "NET_THEN_VAT_2DP",
  });
const fixture = {
  now,
  expiresAt: new Date(now + 60000).toISOString(),
  listing: 668.99,
  campaign,
  costs: {
    productCost: 308,
    shippingCost: 94.2,
    packagingCost: 15,
    serviceFee: 13.19,
    otherVerifiedCosts: 0,
  },
  commission: quote(),
};
test("Daycare x2 historical price scope, no target permission", () => {
  const r = currentComparison(fixture);
  assert.deepEqual(
    [
      r.commission.net,
      r.commission.vat,
      r.commission.gross,
      r.contributionAtQuotedRate,
      r.cashContribution,
      r.pricingAuthorized,
    ],
    [113.73, 22.75, 136.48, 124.87, 102.12, false],
  );
  assert.equal(
    currentComparison({ ...fixture, commission: quote(15) }).commission.net,
    100.35,
  );
  const gross = currentComparison({
    ...fixture,
    commission: quote(20.4, "INCLUDED"),
  });
  assert.equal(gross.vatAdjustment, 0);
  assert.equal(gross.commission.gross, 136.47);
});
test("sponsorship and expiry fail closed", () => {
  for (const update of [
    { campaign: { ...campaign, state: "UNKNOWN" } },
    { campaign: { ...campaign, sellerFundedDiscount: 3 } },
    { now: now + 60000 },
    { commission: { ...quote(), gross: 113.73 } },
    { listing: 669 },
  ])
    assert.equal(currentComparison({ ...fixture, ...update }), null);
  for (const seller of [0, 10, 30])
    assert.equal(
      currentComparison({
        ...fixture,
        commission: commissionCash({
          ...quote(),
          skuRate: 17,
          commissionBase: 668.99 - seller,
        }),
        campaign: {
          ...campaign,
          buyerRevenue: 638.99,
          hbFundedDiscount: 30 - seller,
          sellerFundedDiscount: seller,
        },
      }).cashContribution,
      Number((102.12 - seller * 0.796).toFixed(2)),
    );
});

const {
  normalizedComparison,
} = require("../../src/domain/hb-current-comparison");
const input = {
  price: 600,
  basis: "ORIGINAL",
  rate: 17,
  source: "HB_API_NET",
  costs: {
    productCost: 200,
    shippingCost: 96,
    serviceFee: 20,
    packagingCost: 20,
    otherVerifiedCosts: 0,
  },
  now,
  expiresAt: fixture.expiresAt,
};
for (const [seller, platform, base, gross, profit] of [
  [0, 0, 600, 122.4, 141.6],
  [0, 50, 600, 122.4, 141.6],
  [50, 0, 550, 112.2, 101.8],
  [20, 30, 580, 118.32, 125.68],
]) {
  test("HB source reconciliation " + seller + "/" + platform, () => {
    const r = normalizedComparison({ ...input, seller, platform });
    assert.equal(r.sellerRevenue, base);
    assert.equal(r.buyerRevenue, 600 - platform - seller);
    assert.equal(r.commission.commissionBase, base);
    assert.equal(r.commission.gross, gross);
    assert.equal(r.cashContribution, profit);
    assert.equal(r.pricingAuthorized, false);
    for (const [basis, price] of [
      ["SELLER_NET", base],
      ["CUSTOMER_PAID", base - platform],
    ])
      assert.deepEqual(
        normalizedComparison({ ...input, seller, platform, price, basis }),
        r,
      );
    assert.equal(
      normalizedComparison({
        ...input,
        seller,
        platform,
        source: "GROSS_RATE",
        rate: 20.4,
      }).cashContribution,
      profit,
    );
  });
}
test("no inferred price basis, rate or seller funding", () => {
  for (const bad of [
    { basis: "UNKNOWN" },
    { seller: null },
    { seller: 601 },
    { rate: undefined },
    { source: "TY" },
  ])
    assert.equal(
      normalizedComparison({ ...input, platform: 0, seller: 0, ...bad }),
      null,
    );
});
