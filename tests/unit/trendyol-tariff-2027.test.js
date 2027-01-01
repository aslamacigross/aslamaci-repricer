const test = require("node:test");
const assert = require("node:assert/strict");
const {
  JAN,
  GUARD,
  CARRY,
  FEB,
  tariffDates,
  quoteParcel,
  recordedStandard,
} = require("../../src/domain/trendyol-tariff");
const {
  calculateMinimumPrice,
  calculateNetProfit,
} = require("../../src/domain/pricing");
const { priceShipping } = require("../../src/domain/shipping-policy");
const parcel = (orderedAt, inTransitAt, amount, changes = {}) =>
  quoteParcel({
    orderedAt,
    inTransitAt,
    amount,
    carrier: "TEX",
    desi: 1,
    priorServiceFee: 13,
    leadDays: 2,
    ...changes,
  });
const pairs = [
  [null, "2026-12-31", "2027-01-01", 88, 94.49, 98.34, 13, 200, 350],
  [null, "2027-01-01", "2027-01-03", 88, 94.49, 98.34, 13, 200, 350],
  [JAN, "2027-01-01", JAN, 119.5, 128.5, 133.88, 13, 200, 350],
  [JAN, "2027-01-03", JAN, 119.5, 128.5, 133.88, 13, 200, 350],
  [CARRY, "2027-01-31", FEB, 119.5, 128.5, 133.88, 16.79, 200, 350],
  [FEB, FEB, FEB, 119.5, 128.5, 133.88, 16.79, 250, 400],
];
const edges = [
  199.98, 199.99, 200, 200.01, 249.99, 250, 349.99, 350, 350.01, 399.99, 400,
  400.01,
];
for (const [version, order, ship, low, mid, full, fee, a, b] of pairs)
  test(
    "TEX • " + order + " → " + ship + " • calendar and all four thresholds",
    () => {
      for (const p of edges)
        for (const d of [1, 2, 9.99, 10, 10.001, 11]) {
          const r = parcel(order, ship, p, { desi: d });
          assert.equal(r.version, version);
          assert.equal(r.lower, a);
          assert.equal(r.upper, b);
          assert.equal(r.serviceFee, fee);
          if (d <= 2) assert.equal(r.standard, full);
          if (version && d > 10) assert.equal(r.shipping, 277.43);
          assert.equal(
            r.shipping,
            d > 10 || p >= b ? r.standard : p < a ? low : mid,
          );
          assert.equal(
            priceShipping({
              marketplace: "TRENDYOL",
              desi: d,
              carrier: "TEX",
              tariffVersion: version,
              standardShipping: r.standard,
              salePrice: p,
            }),
            r.shipping,
          );
        }
    },
  );
test("TSİ midnight and invalid timestamp pairs", () => {
  assert.equal(
    tariffDates("2027-01-03", "2027-01-03T20:59:59.999Z").version,
    null,
  );
  assert.equal(tariffDates("2027-01-03", "2027-01-03T21:00:00Z").version, JAN);
  assert.equal(
    tariffDates("2027-01-31T20:59:59Z", "2027-01-31T21:00:00Z").version,
    CARRY,
  );
  assert.equal(
    tariffDates("2027-01-31T21:00Z", new Date("2027-01-31T21:01:00Z")).version,
    FEB,
  );
  for (const date of [
    "2027-02-29",
    "2027-01-04T00:30",
    null,
    "",
    "2027-13-10",
    "2027-01-01T24:02:00Z",
  ])
    assert.throws(() => tariffDates(JAN, date), RangeError);
  assert.throws(
    () => tariffDates("2027-01-04T09:31:41+03:00", "2027-01-04T09:31:39+03:00"),
    RangeError,
  );
  assert.throws(() => tariffDates(FEB, JAN), RangeError);
});
test("Label, actual handover, split parcels, Table 1 and returns are distinct", () => {
  const exp = { leadDays: 0, sameDayLabel: true, metDeadline: true };
  assert.equal(parcel(FEB, FEB, 249.99, exp).shipping, 62.99);
  assert.equal(parcel(FEB, FEB, 250, exp).shipping, 115);
  assert.equal(parcel(FEB, FEB, 250, exp).serviceFee, 5.99);
  assert.equal(
    parcel(FEB, FEB, 250, { ...exp, sameDayLabel: false }).serviceFee,
    16.79,
  );
  assert.equal(
    parcel(FEB, FEB, 250, { ...exp, leadDays: 1 }).serviceFee,
    16.79,
  );
  assert.equal(
    parcel(FEB, "2027-02-02", 250, { ...exp, metDeadline: false }).serviceFee,
    16.79,
  );
  assert.equal(
    parcel(FEB, "2027-02-02", 250, { ...exp, metDeadline: false }).shipping,
    128.5,
  );
  assert.equal(
    parcel(FEB, "2027-02-02", 250, { leadDays: 1, metDeadline: true }).shipping,
    115,
  );
  assert.equal(
    parcel(FEB, "2027-02-02", 250, { leadDays: 1, metDeadline: false })
      .shipping,
    128.5,
  );
  assert.throws(() => parcel(FEB, FEB, 250, { leadDays: 1 }), RangeError);
  assert.throws(
    () => parcel("2027-02-06", "2027-02-06", 200, exp),
    /weekday-only/,
  );
  assert.equal(
    priceShipping({
      marketplace: "TRENDYOL",
      carrier: "TEX",
      desi: 1,
      standardShipping: 98.34,
      tariffVersion: JAN,
      salePrice: 150,
    }),
    0,
  );
  const ret = { returnShipment: true };
  assert.equal(parcel(FEB, FEB, 300, ret).serviceFee, 0);
  assert.equal(parcel(FEB, FEB, 300, ret).source, "TABLO_1");
  assert.equal(parcel(FEB, FEB, 300, { ...ret, desi: 10.1 }).source, "DESI");
  assert.equal(
    parcel(FEB, FEB, 300, { ...ret, eligible: false }).source,
    "DESI",
  );
  assert.equal(parcel(FEB, FEB, 100, { carrier: "Horoz" }).shipping, 861.32);
  assert.equal(parcel(FEB, FEB, 100, { carrier: "CEVA" }).shipping, 924.67);
  assert.equal(parcel(FEB, FEB, 100, { carrier: "PTT" }).shipping, 119.5);
  assert.equal(
    parcel(FEB, FEB, 100, { carrier: "DHL eCommerce" }).shipping,
    142.49,
  );
  assert.equal(parcel(FEB, FEB, 100, { carrier: "Yurtiçi" }).shipping, 166.99);
  for (const v of [
    { carrier: "CEVA Tedarik" },
    { desi: 101 },
    { desi: null },
    { desi: 0 },
    { desi: NaN },
    { desi: -1 },
    { amount: -3 },
    { amount: 149.999 },
    { eligible: null },
  ])
    assert.throws(() => parcel(FEB, FEB, 100, v), RangeError);
  assert.equal(parcel(FEB, FEB, 100, { carrier: "Aras", desi: 99 }).heavy, 0);
  assert.equal(
    parcel(FEB, FEB, 100, { carrier: "Aras", desi: 100 }).heavy,
    7200,
  );
  assert.equal(
    parcel(FEB, FEB, 100, { carrier: "Aras", desi: 100 }).shipping,
    9166.24,
  );
  assert.equal(parcel(FEB, FEB, 100, { carrier: "TEX", desi: 100 }).heavy, 0);
  assert.equal(recordedStandard("CEVA Tedarik", 3, JAN), 0);
  assert.equal(recordedStandard("PTT", 101, FEB), 0);
});
test("Independent integer-cent oracle across discontinuities, bounds and effective fees", () => {
  for (const [tariffVersion, order, ship, lo, mid, high, fee, a, b] of pairs) {
    for (const rate of [70000, 152500, 170000, 201250])
      for (const cost of [
        21, 52.25, 67.01, 90, 128.33, 146, 180, 192.22, 260,
      ]) {
        const x = {
          marketplace: "TRENDYOL",
          carrier: "TEX",
          tariffVersion,
          desi: 1,
          commissionRate: rate / 1e4,
          productCost: cost,
          shippingCost: high,
          packagingCost: 3,
          serviceFee: 13,
          targetProfit: 60,
        };
        // No production shipping / commission / floor helper in the oracle.
        const profit = (p) =>
          p -
          Math.floor((p * rate + 500000) / 1000000) -
          Math.round(cost * 100) -
          300 -
          Math.round(fee * 100) -
          Math.round((p < a * 100 ? lo : p < b * 100 ? mid : high) * 100);
        let first = 1;
        while (first <= 90000 && profit(first) < 6000) first++;
        assert(first <= 90000);
        assert.equal(calculateMinimumPrice(x), first / 100, order + "→" + ship);
        assert.equal(
          calculateMinimumPrice({ ...x, upperPrice: (first - 1) / 100 }),
          0,
        );
        for (const salePrice of [...edges, first / 100])
          assert.equal(
            calculateNetProfit({ ...x, salePrice }),
            profit(Math.round(salePrice * 100)) / 100,
          );
        for (const cut of [a, b]) {
          let safe = cut * 100;
          while (profit(safe) < 6000) safe++;
          assert.equal(
            calculateMinimumPrice({ ...x, lowerPrice: cut }),
            safe / 100,
          );
        }
      }
  }
});
test("HB does not use the dated TY fee or table", () => {
  const hb = {
    marketplace: "HEPSIBURADA",
    desi: 1,
    carrier: "hepsiJET",
    commissionRate: 17,
    shippingCost: 98.39,
    productCost: 200,
    packagingCost: 3,
    serviceFee: 10.5,
    targetProfit: 70,
  };
  assert.equal(
    calculateNetProfit({ ...hb, salePrice: 600, tariffVersion: FEB }),
    165.71,
  );
  assert.equal(
    calculateMinimumPrice({ ...hb, tariffVersion: FEB }),
    calculateMinimumPrice(hb),
  );
});
test("An explicitly staged handover protects the higher gross rate without redating parcels", () => {
  const s = require("../../data/trendyol-shipping-2026-10-05.json");
  const {
    standardCharge,
    tariffPeriod,
  } = require("../../src/domain/trendyol-tariff");
  assert.equal(GUARD, "2027-01-04/projection");
  assert.equal(tariffPeriod(GUARD).lower, 200);
  let cells = 0,
    oldWins = 0;
  for (const carrier of s.carriers)
    for (let i = 1; i < s.rows.length; i++) {
      const a = recordedStandard(carrier, i, null);
      const b = recordedStandard(carrier, i, JAN);
      if (!a || !b) {
        assert.equal(recordedStandard(carrier, i, GUARD), 0);
        continue;
      }
      const expected = Math.max(a, b);
      assert.equal(standardCharge(a, carrier, i, GUARD), expected);
      assert.equal(recordedStandard(carrier, i, GUARD), expected);
      if (a > b) oldWins++;
      if (a !== b) assert.equal(standardCharge(b, carrier, i, GUARD), 0);
      for (const price of [199.99, 200, 349.99, 350, 400]) {
        const base = {
          marketplace: "TRENDYOL",
          carrier,
          desi: i,
          salePrice: price,
        };
        const amt = (version, standardShipping) =>
          priceShipping({ ...base, standardShipping, tariffVersion: version });
        const normal = parcel("2027-01-01", JAN, price, { carrier, desi: i });
        assert.equal(amt(GUARD, a), Math.max(amt(null, a), normal.shipping));
      }
      cells++;
    }
  assert(cells > 3600 && oldWins > 0);
  assert.equal(parcel("2027-01-01", "2027-01-03", 350).shipping, 98.34);
  assert.equal(parcel("2027-01-01", JAN, 350).shipping, 133.88);
  assert.equal(
    priceShipping({
      marketplace: "HEPSIBURADA",
      carrier: "TEX",
      desi: 1,
      standardShipping: 11,
      salePrice: 350,
      tariffVersion: GUARD,
    }),
    11,
  );
});
