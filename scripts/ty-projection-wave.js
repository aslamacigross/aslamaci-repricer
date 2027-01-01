// Explicit, reversible listing preview. The caller owns an isolated transaction,
// a quiescent dispatcher and the list of identities. No timers or write route.
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const {
  projectionKey,
  tariffDates,
  GUARD,
  JAN,
} = require("../src/domain/trendyol-tariff");
const {
  tariffSQL,
  inspectTarget,
} = require("../src/domain/candidate-economics");
const { CostEngineService } = require("../src/services/cost-engine.service");
const { AuditRepository } = require("../src/repositories/audit.repository");
const {
  SettingsRepository,
} = require("../src/repositories/settings.repository");
const { preview } = require("./controlled-ty-2027");
const TY = "TRENDYOL";
const freeze = (item) =>
  Array.isArray(item)
    ? item.map(freeze)
    : item && typeof item === "object"
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((k) => [k, freeze(item[k])]),
        )
      : item;
const digest = (data) =>
  createHash("sha256")
    .update(JSON.stringify(freeze(data)))
    .digest("hex");
function checkInputs(dates, wave, keys) {
  assert(
    typeof dates.orderedAt === "string" &&
      typeof dates.inTransitAt === "string" &&
      Object.keys(dates).length === 2,
    "Two explicit event times required",
  );
  const calendar = tariffDates(dates.orderedAt, dates.inTransitAt);
  assert(
    calendar.orderDay >= "2027-01-01" &&
      calendar.orderDay < JAN &&
      calendar.version === JAN &&
      !Object.hasOwn(dates, "projection"),
    "Expected handover crossing",
  );
  assert(
    Number.isSafeInteger(wave) &&
      wave > 0 &&
      wave <= 4 &&
      Array.isArray(keys) &&
      keys.length,
  );
  assert.equal(new Set(keys.map((k) => k.id)).size, keys.length);
  assert.equal(new Set(keys.map((k) => k.barcode)).size, keys.length);
  for (const k of keys)
    assert(
      k.marketplace === TY &&
        typeof k.id === "string" &&
        /^[1-9]\d*$/.test(k.id) &&
        typeof k.barcode === "string" &&
        k.barcode.trim() &&
        !k.barcode.includes("*") &&
        Number.isFinite(k.goal) &&
        k.goal >= 0,
      "Exact TY identity and current goal required",
    );
}
async function current(c, dates) {
  const plan = await preview(c, dates);
  assert.equal(plan.before.version, null, "Official tariff already installed");
  const source = digest([plan.source, plan.before.rates, plan.before.service]);
  const q = await c.query("SELECT value FROM system_settings WHERE key=$1", [
    projectionKey,
  ]);
  const state = q.rows[0]?.value ?? null;
  assert.equal(Boolean(plan.before.selection), !!state, "Selection changed");
  if (state) {
    assert(
      state.source === source &&
        state.members &&
        Array.isArray(state.waves) &&
        state.waves.length >= 1 &&
        state.waves.length <= 4 &&
        state.waves.every(
          (stamp) => typeof stamp === "string" && /^[0-9a-f]{64}$/.test(stamp),
        ),
      "Projection source changed",
    );
    assert.equal(
      state.hash,
      digest([source, state.members, state.waves]),
      "Projection changed",
    );
  }
  return { source, state };
}
const identity = (r) => [
  r.barcode,
  r.merchant_sku,
  r.marketplace_product_id,
  r.listing_id,
];
async function active(c, keys, lock = false, undo = false) {
  const { rows } = await c.query(
    `SELECT p.*,${tariffSQL},ps.mode,ps.minimum_profit_tl,ps.auto_update as enabled,
    to_jsonb(ps)-ARRAY['updated_at','competition_score','next_buybox_sync_at','adaptive_sync_minutes'] AS policy,
    EXISTS(SELECT 1 FROM repricer_actions a WHERE a.marketplace=p.marketplace AND a.barcode=p.barcode
      AND a.status IN ('PENDING','APPROVED','SENDING','AWAITING_RESULT','SENT','UNKNOWN') AND NOT(
        a.status IN ('PENDING','APPROVED') AND a.expires_at IS NOT NULL AND a.expires_at<now())) AS busy
    FROM products p JOIN product_settings ps USING(marketplace,barcode)
    WHERE p.marketplace=$1 AND p.barcode=ANY($2::text[]) ORDER BY p.barcode,p.id
    ${lock ? "FOR UPDATE OF p,ps NOWAIT" : ""}`,
    [TY, keys.map((k) => k.barcode)],
  );
  assert.equal(rows.length, keys.length, "Listing missing");
  const requested = new Map(keys.map((k) => [k.barcode, k]));
  for (const r of rows) {
    const k = requested.get(r.barcode);
    assert.equal(String(r.id), k.id, "Listing changed");
    assert(!r.busy, "Open action");
    if (undo) continue;
    assert(
      r.approved &&
        r.is_active &&
        r.stock_quantity > 0 &&
        r.on_sale &&
        !r.locked &&
        !r.archived &&
        !r.policy.blacklisted &&
        r.mode === "AUTOMATIC" &&
        r.auto_update &&
        r.enabled,
      "Protected listing",
    );
    assert(
      +r.target_profit === k.goal && +r.minimum_profit_tl === k.goal,
      "Target changed",
    );
    assert(
      r.data_complete &&
        r.my_price > 0 &&
        r.min_price > 0 &&
        r.economic_recipe?.length,
      "Incomplete listing",
    );
    const now = inspectTarget(r, r, +r.my_price);
    assert(
      now &&
        now.profit === +r.calculated_net_profit &&
        now.shipping === +r.calculated_shipping_cost &&
        !now.failures.includes("TARIFF_CHANGED") &&
        !now.failures.includes("COST_INCOMPLETE"),
      "Recalculate first",
    );
  }
  return rows;
}
function witness(rows) {
  return digest(
    rows.map((p) => [
      String(p.id),
      identity(p),
      p.policy,
      p.my_price,
      p.min_price,
      p.target_profit,
      p.calculated_product_cost,
      p.economic_recipe,
      p.commission_rate,
      p.desi,
      p.packaging_cost,
      p.service_fee,
      p.standard_shipping,
      p.tariff_carrier,
      p.tariff_version,
      p.calculated_net_profit,
    ]),
  );
}
function next(before, source, wave, keys, identities, review, dates) {
  const waves = before?.waves ?? [],
    members = { ...before?.members };
  // Limit a transaction to the reviewed identities. Separate slices may
  // append to the latest wave, but cannot reopen a closed wave or skip one.
  assert(wave === waves.length || wave === waves.length + 1, "Out of sequence");
  for (const k of keys) {
    assert(
      !Object.hasOwn(members, k.id) && identities[k.id]?.[0] === k.barcode,
      "Identity repeated or changed",
    );
    members[k.id] = identities[k.id];
  }
  // Keep the current tip per wave, binding every slice to its predecessor.
  // Both replay and rollback still compare the entire before/after image.
  const sequence = [...waves];
  sequence[wave - 1] = digest([
    wave,
    keys,
    identities,
    review,
    dates,
    waves[wave - 1] ?? null,
  ]);
  return {
    source,
    members,
    waves: sequence,
    hash: digest([source, members, sequence]),
  };
}
async function previewWave(c, dates, wave, keys) {
  checkInputs(dates, wave, keys);
  const { source, state: before } = await current(c, dates);
  const rows = await active(c, keys);
  const identities = Object.fromEntries(
    rows.map((r) => [String(r.id), identity(r)]),
  );
  const review = witness(rows);
  const after = next(before, source, wave, keys, identities, review, dates);
  return {
    dates,
    wave,
    keys,
    identities,
    before,
    source,
    review,
    oldHash: digest(before),
    newHash: digest(after),
  };
}
async function transitionWave(c, manifest, direction, actor) {
  assert(
    ["apply", "rollback"].includes(direction) &&
      typeof actor === "string" &&
      actor.trim(),
  );
  const {
    dates,
    wave,
    keys,
    identities,
    before,
    source,
    review,
    oldHash,
    newHash,
  } = manifest;
  checkInputs(dates, wave, keys);
  const after = next(before, source, wave, keys, identities, review, dates);
  assert.equal(oldHash, digest(before));
  assert.equal(newHash, digest(after));
  const undo = direction === "rollback",
    from = undo ? after : before,
    to = undo ? before : after;
  await c.query("SET LOCAL lock_timeout='5s'");
  await c.query(
    "LOCK TABLE shipping_costs,shipping_tariff_imports IN SHARE ROW EXCLUSIVE MODE",
  );
  await c.query(
    "SELECT key FROM system_settings WHERE key=ANY($1::text[]) ORDER BY key FOR UPDATE NOWAIT",
    [[projectionKey, "service_fee_trendyol", "default_carrier_trendyol"]],
  );
  const now = await current(c, dates);
  assert.equal(now.source, source);
  if (digest(now.state) === digest(to)) return { refreshed: 0, noop: true };
  assert.deepEqual(now.state, from, "Selection changed since preview");
  const rows = await active(c, keys, true, undo);
  for (const r of rows)
    assert.deepEqual(identity(r), identities[r.id], "Listing changed");
  if (!undo)
    assert.equal(witness(rows), review, "Re-preview changed economics");
  if (to) await new SettingsRepository(c).set(projectionKey, to, actor);
  else
    assert.equal(
      (
        await c.query(
          "DELETE FROM system_settings WHERE key=$1 AND value=$2::jsonb",
          [projectionKey, from],
        )
      ).rowCount,
      1,
    );
  // The recalculator is bound to the same transaction. Recalculate from today's
  // price and recipe on rollback, never restore an old price or user preference.
  const engine = new CostEngineService({ query: c.query.bind(c) });
  const result = await engine.recalculate(
    keys.map((v) => v.barcode),
    c,
    TY,
  );
  assert.equal(result.processed, keys.length);
  const checked = await active(c, keys, false, undo);
  for (const [i, r] of checked.entries()) {
    assert.deepEqual(identity(r), identity(rows[i]));
    assert.equal(r.tariff_version, undo ? null : GUARD);
    assert.deepEqual(r.policy, rows[i].policy);
    assert.equal(r.my_price, rows[i].my_price);
    if (r.data_complete) {
      const spot = inspectTarget(r, r, +r.my_price);
      assert(
        spot &&
          spot.profit === +r.calculated_net_profit &&
          spot.shipping === +r.calculated_shipping_cost,
        "Projection mismatch",
      );
    }
  }
  assert.deepEqual((await current(c, dates)).state, to);
  await new AuditRepository(c).record(
    {
      actor,
      action: undo ? "TY_PROJECTION_ROLLBACK" : "TY_PROJECTION_APPLY",
      entityType: "ty_projection",
      entityId: newHash,
      before: { hash: digest(from) },
      after: { hash: digest(to), wave, dates, source, review, keys },
    },
    c,
  );
  return { refreshed: result.processed, noop: false, hash: digest(to) };
}
module.exports = { previewWave, transitionWave };
