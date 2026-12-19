const test = require("node:test");
const assert = require("node:assert/strict");
const { verifiedMemberOffer } = require("../../src/domain/gratis-purchasing");

test("Gratis membership requires fresh exact purchase evidence even with no published end", () => {
  const observed = "2026-12-19T00:00:00Z";
  const row = {
    observed_at: observed,
    current_price: 1200,
    availability: "AVAILABLE",
    raw_data: {
      product_id: "10216718",
      gratis_card_price: 600,
      order_limit: 4,
    },
  };
  const terms = {
    productId: "10216718",
    program: "GOLD_PLATINUM",
    eligibleTiers: ["PLATINUM_PLUS"],
    channel: "ONLINE",
    unitPrice: 600,
    availableQuantity: 2,
    orderLimit: 3,
    source: "authorized quote fixture",
    revision: "1",
    observedAt: observed,
    validFrom: observed,
  };
  const offer = verifiedMemberOffer(row, terms);
  assert.equal(offer.maxQuantity, 2);
  assert.equal(offer.expiresAtMs, Date.parse("2026-12-20T00:00:00Z"));
  assert.equal(
    verifiedMemberOffer(row, { ...terms, validUntil: "2026-12-19T02:00:00Z" })
      .expiresAtMs,
    Date.parse("2026-12-19T02:00:00Z"),
  );
  for (const invalid of [
    { validUntil: "invalid" },
    { validUntil: observed },
    { observedAt: "2026-12-18T00:00:00Z" },
    { availableQuantity: undefined },
    { productId: "wrong" },
    { channel: "IN_STORE" },
  ])
    assert.equal(verifiedMemberOffer(row, { ...terms, ...invalid }), null);
  assert.equal(
    verifiedMemberOffer({ ...row, availability: "OUT_OF_STOCK" }, terms),
    null,
  );
  assert.equal(
    verifiedMemberOffer(
      { ...row, raw_data: { ...row.raw_data, historical_price_only: true } },
      terms,
    ),
    null,
  );
});
