const { exactFloorRepair } = require("../domain/recovery-floor");
const { createHash } = require("node:crypto");
const { toMoneyMinor } = require("../domain/pricing");

const hash = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

// No credentials, POST adapter, mutating repository or scheduler hook. The
// existing verification/claim protocol alone owns state transitions.
async function reviewFloor({
  db,
  repricer,
  marketplace,
  barcode,
  merchant,
  actionId,
  readOwnListing,
  previous,
  maxObservationAgeMs,
  now = Date.now,
}) {
  const hold = (reason, details = {}) => ({
    ...details,
    reason,
    authorized: false,
    replay: false,
  });
  if (
    !["TRENDYOL", "HEPSIBURADA"].includes(marketplace) ||
    !barcode ||
    !merchant ||
    !Number.isSafeInteger(actionId) ||
    actionId < 1 ||
    !Number.isFinite(maxObservationAgeMs) ||
    maxObservationAgeMs <= 0
  )
    return hold("INVALID_SCOPE");
  const read = async () =>
    (
      await db.query(
        `
 SELECT a.id::text,a.proposed_price historical_price,a.status,a.sent_at,a.verified_at,a.batch_id,
  a.api_response->'dispatchReceipt' receipt,
  p.buybox_updated_at,p.buybox_price,p.rank,p.desi,p.packaging_rule_id,
  a.api_response->>'auditPending' audit_pending, a.api_response->'hbUploadScope' reservation,
  p.is_active,p.on_sale,p.archived,p.locked,p.stock_quantity,p.auto_update,p.merchant_sku,p.hb_sku,
  s.mode,s.auto_update AS enabled,p.data_complete,p.my_price,p.min_price,p.target_profit,
  p.calculated_product_cost,p.calculated_shipping_cost,p.packaging_cost,p.service_fee,p.commission_rate,
  p.hb_cash_economics->>'fingerprint' AS cash_revision, to_jsonb(s) settings,
  (SELECT jsonb_agg(jsonb_build_array(m.id,m.cost_item_code,m.quantity,m.effective_unit_cost,c.unit_cost,c.unit_desi,c.updated_at) ORDER BY m.id)
   FROM product_cost_mappings m JOIN cost_items c ON c.item_code=m.cost_item_code
   WHERE (m.marketplace,m.barcode)=(a.marketplace,a.barcode)) AS recipe,
  EXISTS(SELECT 1 FROM repricer_actions n WHERE n.marketplace=a.marketplace AND n.barcode=a.barcode AND n.id>a.id) newer,
  (SELECT value FROM system_settings WHERE key='price_dispatch_gate_v1') gate
 FROM repricer_actions a JOIN products p USING(marketplace,barcode)
 JOIN product_settings s USING(marketplace,barcode)
 WHERE a.marketplace=$1 AND a.barcode=$2 AND a.id=$3`,
        [marketplace, barcode, actionId],
      )
    ).rows[0];
  const x = await read();
  if (!x || x.newer) return hold("OUTDATED_ACTION");
  if (
    x.mode !== "AUTOMATIC" ||
    !x.enabled ||
    !x.auto_update ||
    x.locked ||
    x.archived ||
    !x.is_active ||
    !x.on_sale ||
    !(x.stock_quantity > 0)
  )
    return hold("AUTO_INELIGIBLE");
  if (
    x.gate?.closed !== false ||
    !Array.isArray(x.gate.tickets) ||
    x.gate.tickets.length ||
    x.audit_pending === "true"
  )
    return hold("DISPATCH_NOT_CLEAR");
  if (
    x.status === "AWAITING_RESULT" ||
    (x.status === "SENDING" && (x.batch_id || x.receipt || x.sent_at))
  )
    return hold("WAIT_VERIFICATION");
  const settled =
    x.status === "SUCCESS" &&
    x.batch_id &&
    (marketplace === "TRENDYOL" ? x.receipt?.batchId : x.receipt?.uploadId) ===
      x.batch_id &&
    String(x.receipt?.actionId) === String(actionId) &&
    x.receipt?.outcome === "ACCEPTED" &&
    x.receipt.before === "SENDING" &&
    x.receipt.after === "AWAITING_RESULT" &&
    typeof x.receipt.actor === "string" &&
    x.receipt.actor.trim() &&
    Number.isFinite(Date.parse(x.receipt.recordedAt)) &&
    Date.parse(x.receipt.recordedAt) <= Date.parse(x.verified_at) &&
    x.sent_at &&
    x.verified_at;
  if (x.status !== "SENDING" && !settled) return hold("OUTCOME_NOT_VERIFIED");
  if (
    !x.data_complete ||
    !x.recipe?.length ||
    x.recipe.some(
      ([, code, q, e, c, d]) =>
        !code || !(q > 0 && c > 0 && (e ?? c) > 0 && d > 0),
    ) ||
    ![
      x.my_price,
      x.min_price,
      x.calculated_product_cost,
      x.calculated_shipping_cost,
      x.commission_rate,
    ].every((v) => Number(v) > 0) ||
    ![x.target_profit, x.packaging_cost, x.service_fee].every(
      (v) => v != null && Number(v) >= 0,
    ) ||
    toMoneyMinor(x.calculated_product_cost) !==
      toMoneyMinor(x.recipe.reduce((s, [, , q, e, c]) => s + q * (e ?? c), 0))
  )
    return hold("ECONOMICS_UNVERIFIED");
  const scope = hash([marketplace, barcode, merchant, actionId]);
  const fingerprint = hash([scope, x]);
  // No transaction or row lock over a network round trip.
  const o = await readOwnListing({ marketplace, barcode, merchant });
  const time = now();
  if (
    !o ||
    o.authenticated !== true ||
    o.merchant !== merchant ||
    o.marketplace !== marketplace ||
    o.barcode !== barcode ||
    (marketplace === "HEPSIBURADA" &&
      (!x.hb_sku ||
        !x.merchant_sku ||
        x.hb_sku !== o.hbSku ||
        x.merchant_sku !== o.merchantSku)) ||
    !Number.isFinite(o.price) ||
    o.price <= 0 ||
    !Number.isSafeInteger(o.at) ||
    o.at > time ||
    time - o.at > maxObservationAgeMs
  )
    return hold("LISTING_UNVERIFIED");
  const [v] = await repricer.preview([barcode], marketplace, db, {
    showExecutionBlockers: true,
  });
  if (
    hash([scope, await read()]) !== fingerprint ||
    now() - o.at > maxObservationAgeMs ||
    !v ||
    v.barcode !== barcode
  )
    return hold("STALE_REVIEW");
  const observation = { scope, fingerprint, at: o.at, price: o.price };
  if (
    toMoneyMinor(o.price) !== toMoneyMinor(x.my_price) ||
    toMoneyMinor(v.oldPrice) !== toMoneyMinor(o.price)
  )
    return hold("REFRESH_SKU_AND_BUYBOX", { observation });
  if (!Number.isFinite(v.minPrice) || v.minPrice <= 0)
    return hold("ECONOMICS_UNVERIFIED");
  const below = o.price < v.minPrice;
  const scalar = Math.max(+x.min_price, +(x.settings.minimum_price ?? 0));
  const exact =
    exactFloorRepair(v.action, o.price, v.proposedPrice, scalar) &&
    toMoneyMinor(v.minPrice) === toMoneyMinor(scalar);
  const repeat =
    previous?.scope === scope &&
    previous.fingerprint === fingerprint &&
    previous.price === o.price &&
    previous.at < o.at &&
    time - previous.at <= maxObservationAgeMs;
  const info = {
    observation,
    below,
    repeat,
    expectedFloor: v.minPrice,
    blockers: v.blockedReasons,
  };
  // Repeated market observations never establish the fate of a missing POST.
  if (!settled)
    return hold("UNRESOLVED_POST", {
      // Advisory only. A new observation cannot fence a late provider write.
      floorDeficitOnly:
        exact &&
        v.openAction?.id === String(actionId) &&
        v.openAction.status === "SENDING" &&
        v.blockedReasons?.length === 1 &&
        v.blockedReasons[0] === "OPEN_ACTION_EXISTS" &&
        v.safetyChecks?.safe === true &&
        v.proposedPrice >= v.minPrice &&
        v.expectedProfit >=
          Math.max(+x.target_profit, +x.settings.minimum_profit_tl || 0),
      ...info,
      capacityReserved: Boolean(x.reservation),
      independent:
        !x.reservation &&
        v.openAction?.id === String(actionId) &&
        v.openAction.status === "SENDING" &&
        v.safetyChecks?.safe === true &&
        v.blockedReasons?.length === 1 &&
        v.blockedReasons[0] === "OPEN_ACTION_EXISTS" &&
        exact &&
        v.expectedProfit >=
          Math.max(+x.target_profit, +x.settings.minimum_profit_tl || 0)
          ? {
              kind: v.action,
              from: o.price,
              target: v.proposedPrice,
              profit: v.expectedProfit,
              minimum: v.minPrice,
              required: Math.max(
                Number(x.target_profit),
                Number(x.settings.minimum_profit_tl ?? 0),
              ),
              historicalTarget: Number(x.historical_price),
              fingerprint,
              observedAt: o.at,
            }
          : null,
    });
  if (!below) return hold("NO_FLOOR_DEFICIT", info);
  if (!repeat || previous.at <= Date.parse(x.verified_at))
    return hold("OBSERVE_AGAIN", info);
  if (
    v.action !== "MIN_FIYATA_TOPARLA" ||
    !v.safetyChecks?.safe ||
    v.blockedReasons?.length !== 0 ||
    v.openAction ||
    !(
      v.proposedPrice >= v.minPrice &&
      v.proposedPrice > o.price &&
      v.expectedProfit >=
        Math.max(+x.target_profit, +x.settings.minimum_profit_tl || 0)
    )
  )
    return hold("CURRENT_SAFETY_BLOCK", info);
  // Never reuse a decision or its approval. Only a fresh, ordinary AUTO cycle
  // can authorize a new claim, check HB capacity and validate the final price.
  return hold("REASSESS_ON_NATURAL_CYCLE", info);
}

// Isolated local orchestration. One observation per scope per tick, no timers,
// no durable permission. Restart deliberately loses observation continuity.
// One instance per configured merchant. Normal generation must perform its own
// complete safety checks and owns all state transitions and idempotency.
function createFloorObserver({
  db,
  repricer,
  marketplace,
  merchant,
  readOwnListing,
  maxObservationAgeMs,
  now = Date.now,
}) {
  const observations = new Map(),
    active = new Map();
  return function tick({ barcode, actionId }) {
    const key = JSON.stringify([barcode, actionId]);
    if (active.has(key)) return active.get(key);
    const work = reviewFloor({
      db,
      repricer,
      marketplace,
      merchant,
      readOwnListing,
      maxObservationAgeMs,
      now,
      barcode,
      actionId,
      previous: observations.get(key),
    })
      .then((result) => {
        for (const [id, entry] of observations)
          if (now() - entry.at > maxObservationAgeMs) observations.delete(id);
        if (
          result.observation &&
          ["OBSERVE_AGAIN", "UNRESOLVED_POST"].includes(result.reason)
        )
          observations.set(key, result.observation);
        else observations.delete(key);
        return {
          ...result,
          nextScope:
            result.reason === "REASSESS_ON_NATURAL_CYCLE"
              ? { marketplace, barcode }
              : null,
        };
      })
      .catch((error) => {
        observations.delete(key);
        throw error;
      })
      .finally(() => active.delete(key));
    active.set(key, work);
    return work;
  };
}
module.exports = { reviewFloor, createFloorObserver };
