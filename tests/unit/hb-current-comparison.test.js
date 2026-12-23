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
        campaign: {
          ...campaign,
          buyerRevenue: 638.99,
          hbFundedDiscount: 30 - seller,
          sellerFundedDiscount: seller,
        },
      }).cashContribution,
      Number((102.12 - seller).toFixed(2)),
    );
});
