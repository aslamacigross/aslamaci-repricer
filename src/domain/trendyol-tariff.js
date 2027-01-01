// Domestic Trendyol parcels. Explicit event dates are required for a package.
// The listing projection is an operator-installed rate book, never the host clock.
const {
  decimalToInteger,
  integerToDecimal,
  divideRounded,
} = require("../utils/numbers");
const legacy = require("../../data/trendyol-table2.json");
const terms = require("../../data/trendyol-terms-2027.json");
const schedule = require("../../data/trendyol-shipping-2027-01-04.json");
const previous = require("../../data/trendyol-shipping-2026-10-05.json");
const JAN = schedule.effectiveDate;
const FEB = "2027-02-01";
const CARRY = FEB + "/transport";
// Explicit listing scenario only. Neither package events nor a server clock
// can select this marker. During projection the official base rows stay intact.
const GUARD = JAN + "/projection";
const versions = [GUARD, JAN, CARRY, FEB];
const tariffVersionSQL = `(SELECT source_version FROM shipping_tariff_imports
  WHERE marketplace='TRENDYOL' AND source_version IN ('${versions.join("','")}')
  ORDER BY id DESC LIMIT 1)`;
// A private, explicitly installed set of listing identities may opt into
// handover protection before JAN. Parcel events never read it. The official
// transport book takes precedence over every projection.
const projectionKey = "ty_listing_projection_20270104_v1";
const scopedSQL = `COALESCE(((SELECT value -> 'members' FROM system_settings
  WHERE key='${projectionKey}') -> (p.id::text)) =
    jsonb_build_array(p.barcode,p.merchant_sku,p.marketplace_product_id,p.listing_id), FALSE)`;
const listingVersionSQL = `COALESCE(${tariffVersionSQL},CASE WHEN ${scopedSQL} THEN '${GUARD}' END)`;
const gross = (net) =>
  integerToDecimal(divideRounded(decimalToInteger(net, 2) * 6n, 5n), 2);
const asRates = (net) =>
  Object.freeze(
    Object.fromEntries(
      Object.entries(net).map(([carrier, pair]) => [
        carrier,
        Object.freeze(pair.map(gross)),
      ]),
    ),
  );
// Keep the validated base separately. Dispatch must not trust a stale
// database cell just because a current import header exists.
const bookRates = (book) =>
  Object.freeze(
    Object.fromEntries(
      book.carriers.map((carrier, i) => [
        carrier,
        Object.freeze(
          book.rows.map((row) =>
            row[i + 1] == null ? null : gross(row[i + 1]),
          ),
        ),
      ]),
    ),
  );
const standardRates = bookRates(schedule);
const originalRates = bookRates(previous);
const expectedRates = (version) =>
  version === GUARD ? originalRates : standardRates;
const oldRates = asRates(legacy.net),
  currentRates = asRates(terms.netTable2),
  priorityRates = asRates(terms.netTable1);
const old = Object.freeze({
  version: null,
  lower: 200,
  upper: 350,
  rates: oldRates,
});
const january = Object.freeze({ ...old, version: JAN, rates: currentRates });
const protection = Object.freeze({
  ...january,
  version: GUARD,
  rates: Object.freeze(
    Object.fromEntries(
      Object.entries(currentRates).map(([carrier, pair]) => [
        carrier,
        Object.freeze(
          pair.map((price, i) => Math.max(price, oldRates[carrier][i])),
        ),
      ]),
    ),
  ),
});
const carry = Object.freeze({
  ...january,
  version: CARRY,
  serviceFee: gross(terms.serviceFeeNet.standard),
});
const february = Object.freeze({
  ...carry,
  version: FEB,
  lower: 250,
  upper: 400,
});
function tariffPeriod(version) {
  if (version == null) return old;
  if (version === GUARD) return protection;
  if (version === JAN) return january;
  if (version === CARRY) return carry;
  if (version === FEB) return february;
  throw new RangeError("Unknown Trendyol tariff");
}
const inTurkey = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Istanbul",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
function eventTime(value) {
  if (value instanceof Date && Number.isFinite(value.getTime()))
    return { day: inTurkey.format(value), time: value.getTime() };
  const stamp =
    typeof value === "string" &&
    /^(\d{4}-\d{2}-\d{2})(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d))?$/.exec(
      value,
    );
  if (
    !stamp ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(stamp[1]).toISOString().slice(0, 10) !== stamp[1]
  )
    throw new RangeError("Expected valid dates or zoned timestamps");
  if (stamp[1] === value) return { day: value, time: null };
  return eventTime(new Date(value));
}
function tariffDates(orderedAt, inTransitAt) {
  const a = eventTime(orderedAt),
    b = eventTime(inTransitAt);
  if (b.day < a.day || (a.time !== null && b.time !== null && b.time < a.time))
    throw new RangeError("Transport precedes order");
  if (b.day < previous.effectiveDate)
    throw new RangeError("No historical tariff for transport day");
  // A January order handed over in February pays the new fee at the old thresholds.
  const period =
    a.day >= FEB
      ? february
      : b.day >= FEB
        ? carry
        : b.day >= JAN
          ? january
          : old;
  return { orderDay: a.day, transportDay: b.day, ...period };
}
function tableRate(pair, price, { lower, upper }) {
  if (!pair || price == null || !Number.isFinite(+price) || +price < 0)
    return null;
  const amount = decimalToInteger(price, 2);
  return amount < BigInt(lower * 100)
    ? pair[0]
    : amount < BigInt(upper * 100)
      ? pair[1]
      : null;
}
function heavyCharge(carrier, d, version) {
  if (!version || d < 100 || !Object.hasOwn(terms.heavyNetFrom100, carrier))
    return 0;
  return gross(terms.heavyNetFrom100[carrier]);
}
// Both the stored base and the separate per-shipment surcharge are gross.
// A legacy-only carrier remains in the old book, never remapped by name.
function standardCharge(base, carrier, weight, version) {
  const d = Math.ceil(Number(weight));
  if (!Number.isFinite(+base) || !(base > 0)) return 0;
  if (!version) return +base;
  const checked = expectedRates(version);
  if (
    !(Number.isSafeInteger(d) && d > 0) ||
    !Object.hasOwn(checked, carrier) ||
    checked[carrier][d] !== +base
  )
    return 0;
  if (version === GUARD) {
    const next = standardCharge(standardRates[carrier]?.[d], carrier, d, JAN);
    return next > 0 ? Math.max(+base, next) : 0;
  }
  return integerToDecimal(
    decimalToInteger(base) + decimalToInteger(heavyCharge(carrier, d, version)),
  );
}
function recordedStandard(carrier, weight, version) {
  const book = version && version !== GUARD ? schedule : previous;
  const d = Math.ceil(Number(weight)),
    c = book.carriers.indexOf(carrier);
  if (c < 0 || !Number.isSafeInteger(d) || d < 1) return 0;
  const net = book.rows[d]?.[c + 1];
  return net > 0 ? standardCharge(gross(net), carrier, d, version) : 0;
}
// One domestic parcel at a time. Caller supplies the applicable amount, label
// and actual handover evidence for that parcel, also for a split shipment.
// Exceptional failed deliveries / redelivery / outside area are not quoted here.
function quoteParcel({
  orderedAt,
  inTransitAt,
  carrier,
  desi,
  amount,
  eligible = true,
  returnShipment = false,
  leadDays,
  metDeadline,
  sameDayLabel = false,
  priorServiceFee,
}) {
  const p = tariffDates(orderedAt, inTransitAt);
  const d = Math.ceil(Number(desi));
  if (
    !(
      Number.isFinite(desi) ||
      (typeof desi === "string" && /^\d+(?:\.\d+)?$/.test(desi))
    ) ||
    !Number.isFinite(amount) ||
    amount < 0 ||
    Math.abs(amount * 100 - Math.round(amount * 100)) > 1e-6 ||
    typeof eligible !== "boolean" ||
    typeof returnShipment !== "boolean" ||
    typeof sameDayLabel !== "boolean" ||
    (!returnShipment && (!Number.isInteger(leadDays) || leadDays < 0))
  )
    throw new RangeError("Missing parcel facts");
  const standard = recordedStandard(carrier, d, p.version);
  if (!standard) throw new RangeError("No verified domestic rate");
  const within =
    eligible &&
    d <= 10 &&
    Object.hasOwn(p.rates, carrier) &&
    decimalToInteger(amount) < BigInt(p.upper * 100);
  if (
    within &&
    !returnShipment &&
    leadDays <= 1 &&
    typeof metDeadline !== "boolean"
  )
    throw new RangeError("Missing handover evidence");
  const priority = returnShipment || (leadDays <= 1 && metDeadline === true);
  if (priority && within && !p.version)
    throw new RangeError("Prior table 1 unavailable");
  const rate = within
    ? tableRate((priority ? priorityRates : p.rates)[carrier], amount, p)
    : null;
  // Never infer a label from a short lead time. Holidays and the merchant
  // cut-off are evidenced by the actual order label, not the server clock.
  if (
    sameDayLabel &&
    !returnShipment &&
    [0, 6].includes(new Date(p.orderDay).getUTCDay())
  )
    throw new RangeError("Unexpected weekday-only label");
  const sameDay =
    leadDays === 0 && sameDayLabel && p.orderDay === p.transportDay;
  const fee = returnShipment
    ? 0
    : sameDay
      ? gross(terms.serviceFeeNet.sameDay)
      : (p.serviceFee ?? priorServiceFee);
  if (!returnShipment && !(Number.isFinite(fee) && fee > 0))
    throw new RangeError("Missing prior service fee");
  return {
    orderDay: p.orderDay,
    transportDay: p.transportDay,
    version: p.version,
    lower: p.lower,
    upper: p.upper,
    serviceFee: fee,
    source: rate == null ? "DESI" : priority ? "TABLO_1" : "TABLO_2",
    shipping: rate ?? standard,
    standard,
    heavy: heavyCharge(carrier, d, p.version),
  };
}
module.exports = {
  JAN,
  GUARD,
  expectedRates,
  FEB,
  CARRY,
  tariffVersionSQL,
  listingVersionSQL,
  projectionKey,
  scopedSQL,
  tariffDates,
  tariffPeriod,
  standardCharge,
  standardRates,
  recordedStandard,
  tableRate,
  quoteParcel,
  heavyCharge,
};
