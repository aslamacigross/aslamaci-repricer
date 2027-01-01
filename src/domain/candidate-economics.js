const { createHash } = require("node:crypto");
const { listingVersionSQL, tariffPeriod } = require("./trendyol-tariff");
const { shippingAt } = require("./shipping-policy");
const {
  calculateNetProfit,
  calculateMinimumPrice,
  toMoneyMinor,
} = require("./pricing");
const { env } = require("../config/env");

// Both the batch query and the final GET read the *standard* rate. A stored
// amount on a cheap listing may represent a band and cannot price a new target.
const carrierSQL = `COALESCE((SELECT NULLIF(value #>> '{}','') FROM system_settings WHERE key='default_carrier_'||lower($1::text)),
 (SELECT NULLIF(value #>> '{}','') FROM system_settings WHERE key='default_carrier'),
 '${String(env.defaultCarrier).replaceAll("'", "''")}')`;
const tariffSQL = `${carrierSQL} AS tariff_carrier,
 CASE WHEN p.marketplace='TRENDYOL' THEN ${listingVersionSQL} END AS tariff_version,
 (SELECT jsonb_agg(jsonb_build_array(m.cost_item_code,m.quantity,m.effective_unit_cost,ci.unit_cost,ci.unit_desi) ORDER BY m.id)
    FROM product_cost_mappings m LEFT JOIN cost_items ci ON ci.item_code=m.cost_item_code
    WHERE m.marketplace=p.marketplace AND m.barcode=p.barcode) AS economic_recipe,
 (SELECT sc.cost_inc_vat FROM shipping_costs sc
  WHERE sc.marketplace=p.marketplace AND sc.carrier=${carrierSQL}
  AND sc.desi_kg=CEIL(p.desi) AND sc.desi_kg>0) AS standard_shipping`;
function inputs(p, s, price) {
  return {
    marketplace: p.marketplace,
    salePrice: +price,
    commissionRate: +p.commission_rate,
    productCost: +p.calculated_product_cost,
    shippingCost: shippingAt(p, price),
    packagingCost: +p.packaging_cost,
    serviceFee: +p.service_fee,
    targetProfit: Math.max(+p.target_profit || 0, +s.minimum_profit_tl || 0),
  };
}
function inspectTarget(p, s, price) {
  if (!Object.hasOwn(p, "standard_shipping") || p.hb_cash_commission)
    return null;
  const x = inputs(p, s, price);
  const failures = [];
  if (!(
    p.data_complete &&
    p.desi > 0 &&
    x.productCost > 0 &&
    x.commissionRate > 0 &&
    x.commissionRate * (p.marketplace === "HEPSIBURADA" ? 1.2 : 1) < 100 &&
    x.shippingCost > 0 &&
    p.packaging_cost != null &&
    x.packagingCost >= 0 &&
    p.service_fee != null &&
    x.serviceFee >= 0 &&
    p.target_profit != null &&
    p.target_profit >= 0
  ))
    failures.push("COST_INCOMPLETE");
  if (
    (p.marketplace === "TRENDYOL" &&
      tariffPeriod(p.tariff_version).serviceFee != null &&
      tariffPeriod(p.tariff_version).serviceFee !== +p.service_fee) ||
    toMoneyMinor(shippingAt(p, p.my_price)) !==
      toMoneyMinor(p.calculated_shipping_cost)
  )
    failures.push("TARIFF_CHANGED");
  if (
    !(price > 0 && Number.isFinite(+price)) ||
    !(p.min_price > 0) ||
    +price < Math.max(+p.min_price, +s.minimum_price || 0)
  )
    failures.push("BELOW_MIN_PRICE");
  if (+s.maximum_price > 0 && +price > +s.maximum_price)
    failures.push("ABOVE_MAX_PRICE");
  const profit = calculateNetProfit(x);
  if (toMoneyMinor(profit) < toMoneyMinor(x.targetProfit))
    failures.push("MIN_PROFIT_TL_VIOLATION");
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify([
        p.marketplace === "TRENDYOL" && p.tariff_version
          ? "T2-" + p.tariff_version
          : "T2-HB12",
        p.marketplace,
        p.barcode,
        p.hb_sku,
        p.merchant_sku,
        p.tariff_carrier,
        +p.standard_shipping,
        +p.desi,
        +p.my_price,
        +p.min_price,
        +p.target_profit,
        +s.minimum_price || 0,
        +s.maximum_price || 0,
        +s.minimum_profit_pct || 0,
        +s.minimum_margin_pct || 0,
        p.recipe_id,
        p.economic_recipe,
        p.manual_desi_override,
        p.marketplace_product_id,
        p.listing_id,
        p.packaging_rule_id,
        x,
      ]),
    )
    .digest("hex");
  return { fingerprint, failures, profit, shipping: x.shippingCost };
}
function gapFloor(p, s, minimum) {
  if (
    !Object.hasOwn(p, "standard_shipping") ||
    p.hb_cash_commission ||
    !(
      minimum > 0 &&
      p.my_price > 0 &&
      p.data_complete &&
      p.standard_shipping > 0
    )
  )
    return null;
  // A stale materialized floor must be refreshed, never guessed from a prior approval.
  if (+p.my_price < +p.min_price && minimum === +p.min_price) return null;
  const start = Math.max(minimum, +p.my_price);
  const x = inputs(p, s, start);
  if (calculateNetProfit(x) >= x.targetProfit) return null;
  const floor = calculateMinimumPrice({
    ...x,
    shippingCost: +p.standard_shipping,
    carrier: p.tariff_carrier,
    tariffVersion: p.tariff_version,
    desi: p.desi,
    lowerPrice: start,
    upperPrice: s.maximum_price > 0 ? +s.maximum_price : Infinity,
  });
  return floor > +p.my_price ? floor : 0;
}
// An explicit edit can leave a shipping discontinuity in the cheaper
// direction. Never infer permission from an item's management mode.
function safeLowerBand(p, price, evidence) {
  return (
    p.marketplace === "TRENDYOL" &&
    +price < +p.my_price &&
    evidence?.failures.length === 0 &&
    evidence.shipping < shippingAt(p, p.my_price)
  );
}
module.exports = {
  tariffSQL,
  inspectTarget,
  gapFloor,
  safeLowerBand,
  targetInputs: inputs,
};
