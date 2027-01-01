const {
  tariffPeriod,
  tableRate,
  standardCharge,
  GUARD,
  expectedRates,
  heavyCharge,
} = require("./trendyol-tariff");

// A single domestic outbound listing is modelled as one package. Historical
// baskets, returns and international charges must not be inferred from it.
function table2({
  marketplace,
  carrier,
  desi,
  eligible = true,
  tariffVersion,
}) {
  if (
    marketplace !== "TRENDYOL" ||
    !eligible ||
    !(desi > 0 && Math.ceil(desi) <= 10)
  )
    return null;
  const { rates } = tariffPeriod(tariffVersion);
  return Object.hasOwn(rates, carrier) ? rates[carrier] : null;
}
function band(input) {
  const pair = table2(input);
  if (!pair) return null;
  return tableRate(pair, input.salePrice, tariffPeriod(input.tariffVersion));
}
function standardFor(input) {
  const base = Number(input.standardShipping ?? input.shippingCost);
  return input.marketplace === "TRENDYOL" && input.tariffVersion
    ? standardCharge(base, input.carrier, input.desi, input.tariffVersion)
    : base;
}
function priceShipping(input) {
  const standard = standardFor(input);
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
    tariffVersion: p.tariff_version,
    desi: p.desi,
    standardShipping: p.standard_shipping,
    salePrice,
  });
}
// Build parameter-only numeric expressions from the very same checked table.
// No request values are interpolated.
function bandSQL(i, version) {
  const { rates } = tariffPeriod(version);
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
// The PDF has a separate outbound surcharge from 100 desi on five carriers.
function standardSQL(carrier, version) {
  if (!version) return "COALESCE(sc.cost_inc_vat,0)";
  if (version === GUARD) {
    // The JOIN checks the old base from this exact snapshot. Calculate both
    // gross amounts once per carrier before the query, never per listing.
    const db = expectedRates(version);
    if (!Object.hasOwn(db, carrier)) return "0::numeric";
    const prices = db[carrier]
      .slice(1)
      .map((old, i) => standardCharge(old, carrier, i + 1, version).toFixed(2));
    return `COALESCE((ARRAY[${prices.join(",")}]::numeric[])[sc.desi_kg::int],0)`;
  }
  const charge = heavyCharge(carrier, 100, version);
  const {
    carriers,
    rows,
  } = require("../../data/trendyol-shipping-2027-01-04.json");
  if (!carriers.includes(carrier)) return "0::numeric";
  const column = carriers.indexOf(carrier) + 1;
  const max = rows.findLast((row) => row[column] != null)[0];
  return `CASE WHEN sc.cost_inc_vat>0 AND sc.desi_kg BETWEEN 1 AND ${max} THEN sc.cost_inc_vat+CASE WHEN sc.desi_kg>=100 THEN ${charge.toFixed(2)} ELSE 0 END ELSE 0::numeric END`;
}
module.exports = {
  table2,
  band,
  priceShipping,
  shippingAt,
  bandSQL,
  standardFor,
  standardSQL,
};
