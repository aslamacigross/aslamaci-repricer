const { AppError } = require("../utils/errors");
const {
  calculateMinimumPrice,
  calculateNetProfit,
  selectShippingCost,
} = require("./pricing");
const { roundMoney } = require("../utils/numbers");

function requireFloor(condition, code) {
  if (!condition) throw new AppError(code, 409, code);
}
const finite = (value) =>
  (typeof value === "number" ||
    (typeof value === "string" && value.trim() !== "")) &&
  Number.isFinite(Number(value));

// Carrier cost depends on package desi only.
function solveHepsiburadaFloor({
  money,
  minimum,
  current,
  desi,
  carrier,
  rates,
}) {
  requireFloor(Number.isInteger(desi) && desi > 0, "HB_FLOOR_DESI_UNVERIFIED");
  requireFloor(
    finite(money.commissionRate) &&
      Number(money.commissionRate) > 0 &&
      Number(money.commissionRate) < 100,
    "HB_FLOOR_COMMISSION_UNVERIFIED",
  );
  for (const key of [
    "productCost",
    "packagingCost",
    "serviceFee",
    "targetProfit",
  ])
    requireFloor(
      finite(money[key]) && Number(money[key]) >= 0,
      "HB_FLOOR_EXPENSE_UNVERIFIED",
    );
  const rs = rates.filter(
    (r) => r.carrier === carrier && Number(r.desi_kg) === desi,
  );
  requireFloor(rs.length <= 1, "HB_FLOOR_TARIFF_AMBIGUOUS");
  const shippingCost = selectShippingCost({ desi, carrier, costs: rs });
  requireFloor(shippingCost > 0, "HB_FLOOR_NO_STABLE_TARGET");
  const input = { ...money, shippingCost };
  let price = roundMoney(
    Math.max(
      Number(minimum),
      Number(current) + 0.01,
      calculateMinimumPrice(input),
    ),
  );
  // Existing minimum rounds to cents; one extra cent can be required by the
  // existing commission rounding to meet the profit target exactly.
  if (
    calculateNetProfit({ ...input, salePrice: price }) <
    Number(money.targetProfit)
  )
    price = roundMoney(price + 0.01);
  requireFloor(
    calculateNetProfit({ ...input, salePrice: price }) >=
      Number(money.targetProfit),
    "HB_FLOOR_NO_STABLE_TARGET",
  );
  return { price, shippingCost };
}

module.exports = { requireFloor, finite, solveHepsiburadaFloor };
