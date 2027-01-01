// Library for a single controlled operator transaction. No timer, route,
// connection, credentials or automatic execution. Always preview before apply.
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { normalized } = require("./controlled-tariffs");
const {
  tariffDates,
  tariffPeriod,
  tariffVersionSQL,
  projectionKey,
  JAN,
  GUARD,
  FEB,
  CARRY,
} = require("../src/domain/trendyol-tariff");
const {
  SettingsRepository,
} = require("../src/repositories/settings.repository");
const { AuditRepository } = require("../src/repositories/audit.repository");
const { CostEngineService } = require("../src/services/cost-engine.service");
const old = require("../data/trendyol-shipping-2026-10-05.json");
const next = require("../data/trendyol-shipping-2027-01-04.json");
const terms = require("../data/trendyol-terms-2027.json");
const TY = "TRENDYOL";
const digest = (data) =>
  createHash("sha256").update(JSON.stringify(data)).digest("hex");
const phases = [null, GUARD, JAN, CARRY, FEB];
const feeKey = "service_fee_trendyol";
const source = next.source + "#" + next.sha256 + "#" + digest(terms);
function expected(version) {
  const file = version ? next : old;
  assert.equal(file.vatRate, 20);
  assert.equal(file.marketplace, TY);
  const rows = [];
  file.rows.forEach(([d, ...values], index) => {
    assert.equal(d, index);
    assert.equal(values.length, file.carriers.length);
    values.forEach((v, i) => {
      if (v == null) return;
      assert(v > 0);
      const n = Math.round(v * 100);
      rows.push({
        marketplace: TY,
        carrier: file.carriers[i],
        desi_kg: d,
        cost_ex_vat: n / 100,
        cost_inc_vat: Math.round(n * 1.2) / 100,
        vat_rate: 20,
      });
    });
  });
  assert.equal(rows.length, 3709);
  return normalized(rows);
}
const standard = { old: expected(null), next: expected(JAN) };
const supported = (rows) => rows.filter((r) => next.carriers.includes(r[1]));
function toState(before, dates) {
  const calendar = tariffDates(dates.orderedAt, dates.inTransitAt);
  const project = Object.hasOwn(dates, "projection");
  if (project) assert(!before.selection, "Listing projection already active");
  if (project)
    assert(
      dates.projection === "JANUARY_HANDOVER" &&
        calendar.orderDay >= "2027-01-01" &&
        calendar.orderDay < JAN &&
        calendar.version === JAN,
      "Unexpected projection",
    );
  const v = project ? GUARD : calendar.version;
  assert(
    v &&
      phases.includes(before.version) &&
      phases.indexOf(v) > phases.indexOf(before.version),
    "Unexpected tariff sequence",
  );
  assert.deepEqual(
    supported(before.rates),
    before.version && before.version !== GUARD ? standard.next : standard.old,
    "Unexpected TY base rates",
  );
  const book = new Map(
    standard.next.map((r) => [JSON.stringify(r.slice(1, 3)), r]),
  );
  const rates = project
    ? before.rates
    : before.rates.map((r) => book.get(JSON.stringify(r.slice(1, 3))) || r);
  const service = calendar.serviceFee ?? before.service;
  const changeFee =
    tariffPeriod(before.version).serviceFee !== calendar.serviceFee;
  if (changeFee) {
    assert.equal(before.service, 13);
    assert(
      before.fees.every(
        ([, , fee]) => fee === 13 || fee === 13.19 || fee === null,
      ),
      "Review non-standard fees",
    );
  }
  return {
    version: v,
    service,
    selection: before.selection,
    rates,
    fees: changeFee
      ? before.fees.map(([id, barcode]) => [id, barcode, service])
      : before.fees,
  };
}
async function read(client) {
  const header = (
    await client.query(
      `SELECT ${tariffVersionSQL} version,(SELECT value FROM system_settings WHERE key=$1) service,(SELECT encode(sha256(convert_to(value::text,'UTF8')),'hex') FROM system_settings WHERE key='${projectionKey}') selection`,
      [feeKey],
    )
  ).rows[0];
  assert(
    Number.isFinite(header.service) && header.service > 0,
    "TY service fee missing",
  );
  if (header.version) {
    const stamp = await client.query(
      "select id from shipping_tariff_imports where marketplace=$1 and source_version=$2 and source_name=$3 and rate_count=$4",
      [TY, header.version, source, standard.next.length],
    );
    assert.equal(stamp.rows.length, 1, "Unrecognized tariff source");
    if (tariffPeriod(header.version).serviceFee != null)
      assert.equal(header.service, tariffPeriod(header.version).serviceFee);
  }
  const rates = normalized(
    (
      await client.query(
        "SELECT marketplace,carrier,desi_kg,cost_ex_vat,cost_inc_vat,vat_rate FROM shipping_costs WHERE marketplace=$1",
        [TY],
      )
    ).rows,
  );
  const fees = (
    await client.query(
      "SELECT id::text,barcode,service_fee FROM products WHERE marketplace=$1 ORDER BY barcode,id",
      [TY],
    )
  ).rows.map((x) => [
    x.id,
    x.barcode,
    x.service_fee == null ? null : Number(x.service_fee),
  ]);
  return { ...header, rates, fees };
}
async function preview(client, dates) {
  const before = await read(client);
  const after = toState(before, dates);
  return {
    before,
    dates,
    oldHash: digest(before),
    newHash: digest(after),
    source,
  };
}
async function transition(client, manifest, direction, actor) {
  assert(
    ["apply", "rollback"].includes(direction) &&
      typeof actor === "string" &&
      actor.trim(),
  );
  const { before, oldHash, newHash, dates } = manifest;
  assert.equal(manifest.source, source);
  const after = toState(before, dates);
  assert.equal(digest(before), oldHash);
  assert.equal(digest(after), newHash);
  const reverse = direction === "rollback",
    from = reverse ? after : before,
    to = reverse ? before : after;
  // Requires an explicit transaction. Keep the lock order fixed and reject
  // intervening fee edits, market changes and rate/manifest drift.
  await client.query("SET LOCAL lock_timeout='5s'");
  await client.query(
    "LOCK TABLE shipping_costs,shipping_tariff_imports IN SHARE ROW EXCLUSIVE MODE",
  );
  await client.query(
    "SELECT key FROM system_settings WHERE key=$1 FOR UPDATE NOWAIT",
    [feeKey],
  );
  await client.query(
    "SELECT 1 FROM products WHERE marketplace=$1 ORDER BY barcode,id FOR UPDATE NOWAIT",
    [TY],
  );
  const actual = await read(client);
  if (digest(actual) === digest(to))
    return { changed: 0, refreshed: 0, noop: true };
  assert.equal(digest(actual), digest(from), "TY data changed since preview");
  const changes = to.rates.flatMap((r, i) => {
    assert.deepEqual(r.slice(0, 3), actual.rates[i].slice(0, 3));
    if (r.slice(3).join() === actual.rates[i].slice(3).join()) return [];
    const [, c, d, n, g, v] = r;
    return [{ c, d, n, g, v }];
  });
  if (changes.length) {
    assert.equal(changes.length, standard.next.length);
    const result = await client.query(
      `UPDATE shipping_costs s SET cost_ex_vat=x.n/100,cost_inc_vat=x.g/100,vat_rate=x.v,updated_at=now()
  FROM jsonb_to_recordset($1::jsonb) AS x(c text,d numeric,n numeric,g numeric,v numeric)
  WHERE s.marketplace='TRENDYOL' AND (s.carrier,s.desi_kg)=(x.c,x.d)`,
      [JSON.stringify(changes)],
    );
    assert.equal(result.rowCount, changes.length);
  }
  const args = [TY, after.version, source, standard.next.length];
  const receipt = await client.query(
    reverse
      ? "DELETE FROM shipping_tariff_imports WHERE marketplace=$1 AND source_version=$2 AND source_name=$3 AND rate_count=$4"
      : "INSERT INTO shipping_tariff_imports(marketplace,source_version,source_name,rate_count) VALUES($1,$2,$3,$4)",
    args,
  );
  assert.equal(receipt.rowCount, 1);
  if (from.service !== to.service) {
    await new SettingsRepository(client).set(feeKey, to.service, actor);
    const rowFees = to.fees.map(([id, b, f]) => ({ id, b, f }));
    const result = await client.query(
      `UPDATE products p SET service_fee=x.f
    FROM jsonb_to_recordset($1::jsonb) x(id bigint,b text,f numeric)
    WHERE p.marketplace='TRENDYOL' AND p.id=x.id AND p.barcode=x.b`,
      [JSON.stringify(rowFees)],
    );
    assert.equal(result.rowCount, rowFees.length);
  }
  const engine = new CostEngineService(client);
  const refresh = await engine.recalculate(null, client, TY);
  assert.equal(refresh.processed, to.fees.length);
  assert.equal(digest(await read(client)), digest(to), "Failed readback");
  const data = (x) => ({
    hash: digest(x),
    version: x.version,
    service: x.service,
  });
  await new AuditRepository(client).record(
    {
      actor,
      action: reverse ? "TY_TARIFF_ROLLBACK" : "TY_TARIFF_APPLY",
      entityType: "shipping_tariff",
      entityId: newHash,
      before: data(from),
      after: {
        ...data(to),
        changed: changes.length,
        refreshed: refresh.processed,
        source,
        dates,
      },
    },
    client,
  );
  return { changed: changes.length, refreshed: refresh.processed, noop: false };
}
module.exports = { preview, transition };
