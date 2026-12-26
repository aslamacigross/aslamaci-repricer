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
    source: "authorized quote fixture",
    revision: "1",
    observedAt: observed,
    validFrom: observed,
  };
  const offer = verifiedMemberOffer(row, terms);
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
    { productId: "wrong" },
    { channel: "IN_STORE" },
  ])
    assert.equal(verifiedMemberOffer(row, { ...terms, ...invalid }), null);
  assert.equal(
    verifiedMemberOffer({ ...row, availability: "OUT_OF_STOCK" }, terms)
      .unitPrice,
    600,
  );
  assert.equal(
    verifiedMemberOffer(
      { ...row, raw_data: { ...row.raw_data, historical_price_only: true } },
      terms,
    ),
    null,
  );
});

test("Gratis campaign label still requires an explicit single-unit Kart price on the same observation", () => {
  const at = new Date().toISOString();
  const offer = {
    observed_at: at,
    current_price: 502,
    source_key: "gratis-api:123",
    raw_data: {
      provider: "gratis-retter-search",
      product_id: "123",
      gratis_card_price: 200.5,
      promotion_label: "Kampanya Fiyatı",
      promotion_condition: "Gratis Kart ile",
      price_observed_at: at,
      currency: "TRY",
    },
  };
  assert.equal(verifiedMemberOffer(offer)?.unitPrice, 200.5);
  assert.equal(verifiedMemberOffer(offer).program, "GRATIS_CARD");
  const invalid = [
    { product_id: "124" },
    { provider: "other" },
    { currency: "EUR" },
    { promotion_label: "Sepette özel" },
    { promotion_condition: "2 Al 1 Öde" },
    { promotion_condition: null },
    { historical_price_only: true },
    { price_observed_at: null },
    { gratis_card_price: null },
    { gratis_card_price: 0 },
    { gratis_card_price: 502 },
    { gratis_card_price: 800 },
  ];
  for (const patch of invalid)
    assert.equal(
      verifiedMemberOffer({
        ...offer,
        raw_data: { ...offer.raw_data, ...patch },
      }),
      null,
    );
  assert.equal(
    verifiedMemberOffer(offer, null, {
      tier: "PLATINUM_PLUS",
      useEligiblePrices: false,
    }),
    null,
  );
});
