const { tariffPeriod } = require("./trendyol-tariff");
const { priceShipping, table2, standardFor } = require("./shipping-policy");
const {
  parseNumber,
  decimalToInteger,
  integerToDecimal,
  divideRounded,
} = require("../utils/numbers");

const RATE_SCALE = 10000n;
const PERCENT_SCALE = 100n * RATE_SCALE;
const cents = (value) => decimalToInteger(value, 2);
const rateUnits = (value) => decimalToInteger(value, 4);
const money = (value) => integerToDecimal(value, 2);
const toMoneyMinor = (value) => Number(cents(value));
const fromMoneyMinor = (value) => money(BigInt(value || 0));

// HB SKU rate is net, independent of the listing price. Round net and VAT separately.
function netHB(input) {
  return input.marketplace === "HEPSIBURADA" && !input.commissionModel;
}
function grossMinor(price, r) {
  const net = divideRounded(price * r, PERCENT_SCALE);
  return net + divideRounded(net, 5n);
}
function flatMinimum(input) {
  const commissionRate = rateUnits(input.commissionRate);
  const base =
    cents(input.productCost) +
    cents(input.shippingCost) +
    cents(input.packagingCost) +
    cents(input.serviceFee) +
    cents(input.otherVerifiedCosts || 0) +
    cents(input.targetProfit);
  const denominator = PERCENT_SCALE - commissionRate;
  if (commissionRate <= 0n || denominator <= 0n || base <= 0n) return 0;
  if (netHB(input)) {
    const margin = 5n * PERCENT_SCALE - 6n * commissionRate;
    if (margin <= 0n) return 0;
    // The two roundings deviate by at most 1 cent in total (0.5*1.2 + 0.4).
    // Search only the resulting interval, including the lower endpoint.
    let candidate = ((base - 1n) * 5n * PERCENT_SCALE + margin - 1n) / margin;
    while (candidate - grossMinor(candidate, commissionRate) < base)
      candidate++;
    return money(candidate);
  }
  // p - round(p*r) >= base iff p*(1-r) > base - half a cent.
  if (input.marketplace === "TRENDYOL")
    return money(((2n * base - 1n) * PERCENT_SCALE) / (2n * denominator) + 1n);
  return money(divideRounded(base * PERCENT_SCALE, denominator));
}

function calculateMinimumPrice(input) {
  const bands = table2(input);
  const {
    lower: low,
    upper: high,
    serviceFee,
  } = tariffPeriod(
    input.marketplace === "TRENDYOL" ? input.tariffVersion : null,
  );
  const standard = standardFor(input);
  if (
    input.marketplace === "TRENDYOL" &&
    input.tariffVersion &&
    !(standard > 0)
  )
    return 0;
  if (serviceFee != null) input = { ...input, serviceFee };
  const lower = Math.max(0, Number(input.lowerPrice || 0));
  const upper = Number(input.upperPrice ?? Infinity);
  if (!bands && !lower && upper === Infinity)
    return flatMinimum(
      standard === input.shippingCost
        ? input
        : { ...input, shippingCost: standard },
    );
  if (bands && !(standard > 0)) return 0;
  const windows = bands
    ? [
        [0.01, low - 0.01, bands[0]],
        [low, high - 0.01, bands[1]],
        [high, Infinity, standard],
      ]
    : [[0.01, Infinity, standard]];
  for (const [start, end, shippingCost] of windows) {
    const flat = flatMinimum({ ...input, shippingCost });
    if (!flat) continue;
    const limit = Math.min(upper, end);
    let candidate = Math.max(start, Math.ceil(lower * 100 - 1e-8) / 100, flat);
    // HB rounds net and VAT separately, so verify even a user-supplied lower bound.
    if (candidate > limit) continue;
    while (candidate <= limit) {
      const profit = calculateNetProfit({
        ...input,
        salePrice: candidate,
        shippingCost: input.shippingCost,
      });
      if (cents(profit) >= cents(input.targetProfit)) return candidate;
      if (!netHB(input)) break;
      candidate = money(cents(candidate) + 1n);
    }
  }
  return 0;
}

function calculateCommissionAmount(input) {
  if (netHB(input))
    return money(
      grossMinor(cents(input.salePrice), rateUnits(input.commissionRate)),
    );
  if (input.commissionModel) {
    if (input.commissionModel.version !== "HB_CASH_RUNTIME_V1")
      throw new Error("Unsupported commission model");
    // Lazy import avoids the existing cash-floor/pricing module cycle.
    return require("./hepsiburada-commission-cash").commissionCash({
      commissionBase: input.salePrice,
      skuRate: input.commissionRate,
      ...input.commissionModel,
    }).gross;
  }
  return money(
    divideRounded(
      cents(input.salePrice) * rateUnits(input.commissionRate),
      PERCENT_SCALE,
    ),
  );
}

function calculateNetProfit(input) {
  const salePrice = cents(input.salePrice);
  const commission = cents(calculateCommissionAmount(input));
  return money(
    salePrice -
      commission -
      cents(input.productCost) -
      cents(priceShipping(input)) -
      cents(input.packagingCost) -
      cents(
        (input.marketplace === "TRENDYOL"
          ? tariffPeriod(input.tariffVersion).serviceFee
          : null) ?? input.serviceFee,
      ) -
      cents(input.otherVerifiedCosts || 0),
  );
}

function calculateNetMargin(input) {
  const salePrice = cents(input.salePrice);
  if (salePrice <= 0n) return 0;
  const profit = cents(calculateNetProfit(input));
  return integerToDecimal(divideRounded(profit * 100n * 100n, salePrice), 2);
}

function selectShippingCost({
  desi,
  costs = [],
  carrier,
  marketplace,
  salePrice,
  eligible,
  tariffVersion,
}) {
  const roundedDesi = Math.ceil(parseNumber(desi));
  if (!(roundedDesi > 0)) return 0;
  const cost = costs.find(
    (item) =>
      (!marketplace || !item.marketplace || item.marketplace === marketplace) &&
      item.carrier === carrier &&
      parseNumber(item.desi_kg) === roundedDesi,
  );
  return priceShipping({
    desi: roundedDesi,
    carrier,
    marketplace,
    salePrice,
    eligible,
    tariffVersion: tariffVersion ?? cost?.tariff_version,
    standardShipping: cost?.cost_inc_vat,
  });
}

function selectPackagingCost(desi, rules = []) {
  const roundedDesi = Math.ceil(parseNumber(desi));
  const rule = rules.find(
    (item) =>
      (!item.rule_scope || item.rule_scope === "DESI") &&
      roundedDesi >= parseNumber(item.min_desi) &&
      roundedDesi <= parseNumber(item.max_desi),
  );
  return rule ? parseNumber(rule.packaging_cost) : 0;
}

function isCostComplete(product) {
  return (
    parseNumber(product.calculated_product_cost) > 0 &&
    parseNumber(product.desi) > 0 &&
    parseNumber(product.calculated_shipping_cost) > 0 &&
    parseNumber(product.min_price) > 0 &&
    parseNumber(product.commission_rate) > 0 &&
    !product.has_orphan_mapping
  );
}

module.exports = {
  calculateMinimumPrice,
  calculateCommissionAmount,
  calculateNetProfit,
  calculateNetMargin,
  selectShippingCost,
  selectPackagingCost,
  isCostComplete,
  toMoneyMinor,
  fromMoneyMinor,
};
