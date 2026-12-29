const { toMoneyMinor } = require("./pricing");

// Scope of the first independent recovery. Never authorize a competitor
// adjustment or an upper-band probe on the strength of an old unknown.
function exactFloorRepair(kind, from, target, minimum) {
  if (
    kind !== "MIN_FIYATA_TOPARLA" ||
    ![from, target, minimum].every((v) => Number.isFinite(+v) && +v > 0)
  )
    return false;
  const cents = toMoneyMinor(minimum);
  return toMoneyMinor(from) < cents && toMoneyMinor(target) === cents;
}
module.exports = { exactFloorRepair };
