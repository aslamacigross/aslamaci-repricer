const GRATIS_TERMS_KEY = "gratis_gold_platinum_terms";
const GRATIS_PREFERENCE_KEY = "gratis_membership_preference";
const DEFAULT_GRATIS_PREFERENCE = Object.freeze({
  tier: "PLATINUM_PLUS",
  useEligiblePrices: true,
});
const MEMBERSHIP_TYPE = "GRATIS_GOLD_PLATINUM_ONLINE";
// Keep the persisted type recognized by the 045 forward-recovery guard.
const CARD_PROGRAM = "GRATIS_CARD";
const GOLD_PLATINUM_PROGRAM = "GOLD_PLATINUM";
const CATALOG_SOURCE = "GRATIS_ONLINE_CATALOG";
const GOLD_PLATINUM_LABELS = [
  "Gold&Platinum Özel Fiyat",
  "Gold&Platinum Fiyati",
  "Gold&Platinum Fiyatı",
];
// The catalog also labels a Kart offer as a campaign. Both readers
// still require "Gratis Kart ile" and the exact cheaper unit quote.
const CARD_LABELS = [
  "Gratis Kart Fiyatı",
  "Gratis Kart Fiyati",
  "Kampanya Fiyatı",
];
const CATALOG_CONDITION = "Gratis Kart ile";
const OFFER_FRESHNESS_MS = 24 * 60 * 60 * 1000;

// The provider's explicit online Gold & Platinum offer and the account's
// confirmed tier establish eligibility for the observed catalog price.
function catalogMemberOffer(row, preference) {
  const raw = row.raw_data || {};
  const observed = Date.parse(row.observed_at);
  const amount = raw.gratis_card_price;
  const program = GOLD_PLATINUM_LABELS.includes(raw.promotion_label)
    ? GOLD_PLATINUM_PROGRAM
    : CARD_LABELS.includes(raw.promotion_label)
      ? CARD_PROGRAM
      : null;
  if (
    preference?.useEligiblePrices !== true ||
    !["GOLD", "PLATINUM", "PLATINUM_PLUS"].includes(preference.tier) ||
    raw.provider !== "gratis-retter-search" ||
    typeof raw.product_id !== "string" ||
    !raw.product_id ||
    row.source_key !== `gratis-api:${raw.product_id}` ||
    !program ||
    raw.promotion_condition !== CATALOG_CONDITION ||
    raw.currency !== "TRY" ||
    raw.historical_price_only ||
    !Number.isFinite(observed) ||
    Number.isNaN(Date.parse(raw.price_observed_at)) ||
    Date.parse(raw.price_observed_at) !== observed ||
    !Number.isFinite(amount) ||
    !(amount > 0 && amount < Number(row.current_price))
  )
    return null;

  return {
    type: MEMBERSHIP_TYPE,
    program,
    source: CATALOG_SOURCE,
    unitPrice: amount,
    expiresAtMs: observed + OFFER_FRESHNESS_MS,
    accountTier: preference.tier,
  };
}
function verifiedMemberOffer(
  row,
  terms,
  preference = DEFAULT_GRATIS_PREFERENCE,
) {
  const catalogOffer = catalogMemberOffer(row, preference);
  if (catalogOffer || terms == null) return catalogOffer;
  const raw = row.raw_data || {};
  const observed = Date.parse(row.observed_at);
  const from = Date.parse(terms?.validFrom);
  // The source may quote a live offer without publishing an end date.
  // This is an observation freshness deadline, not a campaign end date.
  const until = terms?.validUntil == null ? null : Date.parse(terms.validUntil);
  const purchaseObserved = Date.parse(terms?.observedAt);
  if (
    preference?.useEligiblePrices !== true ||
    !Array.isArray(terms?.eligibleTiers) ||
    !terms.eligibleTiers.includes(preference.tier) ||
    terms?.channel !== "ONLINE" ||
    terms?.program !== "GOLD_PLATINUM" ||
    terms?.productId !== raw.product_id ||
    typeof terms?.source !== "string" ||
    !terms.source.trim() ||
    typeof terms?.revision !== "string" ||
    !terms.revision.trim() ||
    (raw.currency || "TRY") !== "TRY" ||
    raw.historical_price_only ||
    !(observed >= from) ||
    (until !== null && !(observed < until)) ||
    !(
      purchaseObserved <= observed &&
      observed - purchaseObserved < OFFER_FRESHNESS_MS
    ) ||
    !(
      Number(raw.gratis_card_price) > 0 &&
      Number(raw.gratis_card_price) === terms.unitPrice &&
      terms.unitPrice < Number(row.current_price)
    )
  )
    return null;
  return {
    type: MEMBERSHIP_TYPE,
    unitPrice: terms.unitPrice,
    expiresAtMs: Math.min(
      until ?? Infinity,
      purchaseObserved + OFFER_FRESHNESS_MS,
    ),
    accountTier: preference.tier,
    terms,
  };
}

function gratisPriceForQuantity(offer, quantity) {
  const tier = offer.raw_data?.verified_gold_platinum;
  return tier?.type === MEMBERSHIP_TYPE &&
    tier.expiresAtMs > Date.now() &&
    Number(quantity) > 0
    ? { unitPrice: tier.unitPrice, tier }
    : {
        unitPrice:
          offer.current_price == null ? null : Number(offer.current_price),
        tier: null,
      };
}

const gratisOfferUsableSql = (o) =>
  o +
  ".current_price>0 AND " +
  o +
  ".last_seen_at>=NOW()-INTERVAL '30 days' AND NOT COALESCE(" +
  o +
  ".raw_data @> '{\"historical_price_only\":true}',FALSE)";

function blockedGratisCostSql(p) {
  return (
    "EXISTS (SELECT 1 FROM product_cost_mappings gm " +
    "JOIN cost_items gc ON gc.item_code=gm.cost_item_code AND gc.price_source='GRATIS' " +
    "WHERE gm.marketplace=" +
    p +
    ".marketplace AND gm.barcode=" +
    p +
    ".barcode AND (" +
    "NOT EXISTS (SELECT 1 FROM cost_item_file_links gl JOIN file_market_items go ON go.id=gl.file_market_item_id " +
    "WHERE gl.cost_item_code=gc.item_code AND gl.status='APPROVED' AND go.supplier_code='GRATIS' AND (" +
    gratisOfferUsableSql("go") +
    ") AND go.current_price=gc.unit_cost AND (" +
    "NOT COALESCE(gm.supplier_price_tier->>'type'='" +
    MEMBERSHIP_TYPE +
    "',FALSE) OR (" +
    "go.raw_data->'verified_gold_platinum'=gm.supplier_price_tier AND " +
    "CASE WHEN jsonb_typeof(gm.supplier_price_tier->'expiresAtMs')='number' THEN " +
    "(gm.supplier_price_tier->>'expiresAtMs')::numeric>EXTRACT(EPOCH FROM NOW())*1000 ELSE FALSE END AND " +
    "COALESCE((SELECT p.value->>'tier' FROM system_settings p WHERE p.key='" +
    GRATIS_PREFERENCE_KEY +
    "'),'PLATINUM_PLUS')=gm.supplier_price_tier->>'accountTier' AND " +
    "COALESCE((SELECT p.value->'useEligiblePrices' FROM system_settings p WHERE p.key='" +
    GRATIS_PREFERENCE_KEY +
    "'),'true'::jsonb)='true'::jsonb AND " +
    "((gm.supplier_price_tier->>'source'='" +
    CATALOG_SOURCE +
    "' AND go.source_key='gratis-api:'||(go.raw_data->>'product_id') AND " +
    "go.raw_data->>'provider'='gratis-retter-search' AND " +
    "go.raw_data->>'currency'='TRY' AND " +
    "go.raw_data->>'promotion_condition'='" +
    CATALOG_CONDITION +
    "' AND ((gm.supplier_price_tier->>'program'='" +
    GOLD_PLATINUM_PROGRAM +
    "' AND go.raw_data->>'promotion_label' IN (" +
    GOLD_PLATINUM_LABELS.map((label) => "'" + label + "'").join(",") +
    ")) OR (gm.supplier_price_tier->>'program'='" +
    CARD_PROGRAM +
    "' AND go.raw_data->>'promotion_label' IN (" +
    CARD_LABELS.map((label) => "'" + label + "'").join(",") +
    "))) AND go.raw_data->'gratis_card_price'=gm.supplier_price_tier->'unitPrice' AND " +
    "CASE WHEN jsonb_typeof(gm.supplier_price_tier->'unitPrice')='number' THEN " +
    "gm.effective_unit_cost=(gm.supplier_price_tier->>'unitPrice')::numeric ELSE FALSE END) OR " +
    "EXISTS (SELECT 1 FROM system_settings gs WHERE gs.key='" +
    GRATIS_TERMS_KEY +
    "' AND " +
    "gs.value->(go.raw_data->>'product_id')=gm.supplier_price_tier->'terms')))))))"
  );
}

module.exports = {
  GRATIS_TERMS_KEY,
  GRATIS_PREFERENCE_KEY,
  DEFAULT_GRATIS_PREFERENCE,
  verifiedMemberOffer,
  gratisPriceForQuantity,
  blockedGratisCostSql,
};
