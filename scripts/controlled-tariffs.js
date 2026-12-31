// Operator-only. No URL, scheduler or connection of its own. The caller owns
// the transaction and must also verify the derived economy before commit.
const { createHash } = require("node:crypto");
const assert = require("node:assert/strict");
const tariffs = [
  require("../data/hepsiburada-shipping-2026-12-01.json"),
  require("../data/trendyol-shipping-2026-10-05.json"),
];
const digest = (v) =>
  createHash("sha256").update(JSON.stringify(v)).digest("hex");
function normalized(rows) {
  return rows
    .map((r) => [
      r.marketplace,
      r.carrier,
      +r.desi_kg,
      Math.round(+r.cost_ex_vat * 100),
      Math.round(+r.cost_inc_vat * 100),
      +r.vat_rate,
    ])
    .sort(
      (a, b) =>
        a[0].localeCompare(b[0], "en") ||
        a[1].localeCompare(b[1], "en") ||
        a[2] - b[2],
    );
}
function plan(rows) {
  const before = normalized(rows);
  const keys = new Map(
    before.map((r, i) => [JSON.stringify(r.slice(0, 3)), i]),
  );
  assert.equal(keys.size, before.length);
  const after = before.slice();
  for (const t of tariffs) {
    assert.equal(t.vatRate, 20);
    for (const [d, ...values] of t.rows) {
      assert.equal(values.length, t.carriers.length);
      values.forEach((n, j) => {
        if (n === null) return;
        const key = [t.marketplace, t.carriers[j], d];
        const cents = Math.round(n * 100);
        const i = keys.get(JSON.stringify(key));
        assert.ok(i !== undefined && cents > 0, "Missing tariff " + key);
        after[i] = [...key, cents, Math.round(cents * 1.2), 20];
      });
    }
  }
  return { before, after, oldHash: digest(before), newHash: digest(after) };
}
async function transition(client, manifest, direction, actor) {
  assert(["apply", "rollback"].includes(direction) && actor);
  const { before, after, oldHash, newHash } = manifest;
  assert.equal(digest(before), oldHash);
  assert.equal(digest(after), newHash);
  const rebuilt = plan(
    before.map(([marketplace, carrier, desi_kg, n, g, vat_rate]) => ({
      marketplace,
      carrier,
      desi_kg,
      cost_ex_vat: n / 100,
      cost_inc_vat: g / 100,
      vat_rate,
    })),
  );
  assert.equal(rebuilt.oldHash, oldHash);
  assert.equal(rebuilt.newHash, newHash);
  const reverse = direction === "rollback";
  const expected = reverse ? newHash : oldHash,
    target = reverse ? oldHash : newHash;
  // LOCK requires a transaction. No REFRESH, DELETE or write outside its scope.
  await client.query("SET LOCAL lock_timeout='5s'");
  await client.query(
    "LOCK TABLE shipping_costs,shipping_tariff_imports IN SHARE ROW EXCLUSIVE MODE",
  );
  const current = async () =>
    normalized(
      (
        await client.query(
          "SELECT marketplace,carrier,desi_kg,cost_ex_vat,cost_inc_vat,vat_rate FROM shipping_costs WHERE marketplace IN ('TRENDYOL','HEPSIBURADA')",
        )
      ).rows,
    );
  const actual = await current();
  const hash = digest(actual);
  if (hash === target) return 0;
  assert.equal(hash, expected, "Tariff drift");
  const changes = (reverse ? before : after).flatMap((r, i) => {
    assert.deepEqual(r.slice(0, 3), actual[i].slice(0, 3));
    if (r.slice(3).join() === actual[i].slice(3).join()) return [];
    const [m, c, d, n, g, v] = r;
    return [{ m, c, d, n, g, v }];
  });
  const result = await client.query(
    `UPDATE shipping_costs s SET cost_ex_vat=x.n/100,cost_inc_vat=x.g/100,vat_rate=x.v,updated_at=now()
 FROM jsonb_to_recordset($1::jsonb) AS x(m text,c text,d numeric,n numeric,g numeric,v numeric)
 WHERE (s.marketplace,s.carrier,s.desi_kg)=(x.m,x.c,x.d)`,
    [JSON.stringify(changes)],
  );
  assert.equal(result.rowCount, changes.length);
  assert.equal(digest(await current()), target);
  for (const t of tariffs) {
    const version = t.effectiveDate;
    const source = t.source + "#" + t.sha256;
    const args = [t.marketplace, version, source];
    if (reverse) {
      const deleted = await client.query(
        "DELETE FROM shipping_tariff_imports WHERE marketplace=$1 AND source_version=$2 AND source_name=$3",
        args,
      );
      assert.equal(deleted.rowCount, 1);
    } else {
      await client.query(
        "INSERT INTO shipping_tariff_imports(marketplace,source_version,source_name,rate_count) VALUES($1,$2,$3,$4)",
        [...args, actual.filter((r) => r[0] === t.marketplace).length],
      );
    }
  }
  await client.query(
    `INSERT INTO audit_logs(actor,action,entity_type,entity_id,before_data,after_data)
 VALUES($1,$2,'shipping_tariff',$3,$4,$5)`,
    [
      actor,
      reverse ? "TARIFF_REVISION_ROLLBACK" : "TARIFF_REVISION_APPLY",
      newHash,
      JSON.stringify({ hash }),
      JSON.stringify({ hash: target, changes: changes.length }),
    ],
  );
  return changes.length;
}
module.exports = { plan, transition, normalized };
