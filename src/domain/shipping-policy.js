const {
  decimalToInteger,
  integerToDecimal,
  divideRounded,
} = require("../utils/numbers");
const table = require("../../data/trendyol-table2.json");
const gross = (n) =>
  integerToDecimal(divideRounded(decimalToInteger(n, 2) * 6n, 5n), 2);
const rates = Object.fromEntries(
  Object.entries(table.net).map(([carrier, net]) => [carrier, net.map(gross)]),
);

// A single domestic outbound listing is modelled as one package. Historical
// baskets, returns and international charges must not be inferred from it.
function table2({ marketplace, carrier, desi, eligible = true }) {
  if (
    marketplace !== "TRENDYOL" ||
    !eligible ||
    !(desi > 0 && Math.ceil(desi) <= 10)
  )
    return null;
  return Object.hasOwn(rates, carrier) ? rates[carrier] : null;
}
function band(input) {
  const pair = table2(input);
  if (!pair || input.salePrice == null || !(input.salePrice >= 0)) return null;
  const price = decimalToInteger(input.salePrice, 2);
  return price < 20000n ? pair[0] : price < 35000n ? pair[1] : null;
}
function priceShipping(input) {
  const standard = Number(input.standardShipping ?? input.shippingCost);
  return standard > 0 && Number.isFinite(standard)
    ? (band(input) ?? standard)
    : 0;
}
function shippingAt(p, salePrice) {
  if (!Object.hasOwn(p, "standard_shipping"))
    return Number(p.calculated_shipping_cost);
  return priceShipping({
    marketplace: p.marketplace,
    carrier: p.tariff_carrier,
    desi: p.desi,
    standardShipping: p.standard_shipping,
    salePrice,
  });
}
// Build parameter-only numeric expressions from the very same checked table.
// No request values are interpolated.
function bandSQL(i) {
  return (
    "(CASE $1::text " +
    Object.entries(rates)
      .map(
        ([c, r]) =>
          "WHEN '" +
          c.replaceAll("'", "''") +
          "' THEN " +
          r[i].toFixed(2) +
          "::numeric",
      )
      .join(" ") +
    " END)"
  );
}
module.exports = { table2, band, priceShipping, shippingAt, bandSQL };
