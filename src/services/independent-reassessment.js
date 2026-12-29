const { createHash } = require("node:crypto");
const { toMoneyMinor } = require("../domain/pricing");
const digest = (x) =>
  createHash("sha256").update(JSON.stringify(x)).digest("hex");
const result = (reason, details = {}) => ({
  reason,
  ...details,
  authorized: false,
  replay: false,
  history: "UNKNOWN",
});
const same = (a, b) =>
  Number.isFinite(a) &&
  Number.isFinite(b) &&
  toMoneyMinor(a) === toMoneyMinor(b);
const positive = (x) => Number.isFinite(x) && x > 0;

// Local replay boundary only. No provider adapter, action mutation, production
// table, timer or activation. A serializable compare-and-swap store controls
// single flight and tombstones across process restarts. No TTL on an intent.
function independentReview({
  store,
  observe,
  proof,
  now,
  intervalMs,
  maxAgeMs,
  budget,
}) {
  if (
    ![intervalMs, maxAgeMs, budget].every(
      (v) => Number.isSafeInteger(v) && v > 0,
    ) ||
    maxAgeMs < intervalMs ||
    budget < 2
  )
    throw Error("INVALID_OBSERVATION_BUDGET");
  const key = (s) => digest([s.marketplace, s.merchant, s.barcode]);
  const valid = (s) =>
    ["TRENDYOL", "HEPSIBURADA"].includes(s.marketplace) &&
    [s.merchant, s.barcode].every(
      (v) => typeof v === "string" && v.trim() === v && v,
    ) &&
    Number.isSafeInteger(s.actionId) &&
    s.actionId > 0;
  const scope = (s) =>
    digest([s.marketplace, s.barcode, s.merchant, s.actionId]);
  function fenced(p, s) {
    return (
      p?.scope === scope(s) &&
      p.gateOpen === true &&
      p.ticketCount === 0 &&
      p.handlers === 0 &&
      p.locks === 0 &&
      p.auditDebt === 0 &&
      p.pendingVerification === 0 &&
      p.history === "SENDING_NO_RECEIPT" &&
      p.openCount === 1 &&
      p.ownershipClear === true &&
      p.mode === "AUTOMATIC" &&
      p.manualApprovalRequired === false &&
      (p.buyboxFresh === true ||
        (positive(p.ownPrice) &&
          p.ownPrice < p.minimum &&
          same(p.target, p.minimum))) &&
      p.policyGranted === true &&
      p.costsComplete === true &&
      p.tariffValidated === true &&
      p.dispatchEligibleExceptHistory === true &&
      typeof p.fingerprint === "string" &&
      !!p.fingerprint &&
      p.v3OwnerClear === true &&
      Number.isSafeInteger(p.checkedAt) &&
      p.checkedAt <= now() &&
      now() - p.checkedAt <= maxAgeMs &&
      (s.marketplace !== "HEPSIBURADA" ||
        (p.available === true &&
          p.cooldown === false &&
          p.unknownReservations === 0))
    );
  }
  const fresh = (d, p, s) =>
    d &&
    (p.buyboxFresh === true ||
      (d.kind === "MIN_FIYATA_TOPARLA" && same(d.target, d.minimum))) &&
    d.fingerprint === p.fingerprint &&
    !!p.fingerprint &&
    d.observedAt <= now() &&
    now() - d.observedAt <= maxAgeMs &&
    [d.from, d.target, d.minimum, d.historicalTarget].every(positive) &&
    Number.isFinite(d.required) &&
    d.required >= 0 &&
    Number.isFinite(d.profit) &&
    d.profit >= d.required &&
    d.target >= d.minimum &&
    !same(d.target, d.from) &&
    same(d.from, p.ownPrice) &&
    same(d.minimum, p.minimum) &&
    same(d.profit, p.targetContribution) &&
    same(d.required, p.required) &&
    same(d.target, p.target) &&
    same(d.historicalTarget, p.historicalTarget) &&
    s.actionId === p.actionId &&
    ((d.kind === "MIN_FIYATA_TOPARLA" &&
      d.from < d.minimum &&
      d.target > d.from) ||
      (d.kind === "FIYAT_ARTIR" && d.target > d.from) ||
      (d.kind === "FIYAT_DUSUR" && d.target < d.from));
  async function tick(s) {
    if (!valid(s)) return result("INVALID_SCOPE");
    const k = key(s),
      id = scope(s),
      entry = await store.get(k);
    if (entry && entry.scope !== id) return result("OTHER_UNKNOWN");
    const prev = entry || {
      scope: id,
      version: 0,
      count: 0,
      phase: "WATCH",
      receipts: [],
    };
    if (
      !(prev.phase === "OBSERVING" && prev.next <= now()) &&
      !["WATCH", "SEEN"].includes(prev.phase)
    )
      return result(prev.phase);
    if (prev.count >= budget) return result("OBSERVATION_BUDGET");
    if (prev.next > now()) return result("COOLDOWN");
    const start = await proof(s);
    if (!fenced(start, s)) return result("SAFETY_HOLD");
    const reading = {
      ...prev,
      version: prev.version + 1,
      phase: "OBSERVING",
      next: now() + intervalMs,
      count: prev.count + 1,
    };
    if (!(await store.cas(k, prev.version, reading)))
      return result("CONCURRENT_REVIEW");
    const finish = async (phase, reason, delta = {}) => {
      const after = {
        ...reading,
        phase,
        version: reading.version + 1,
        last: null,
        refresh: null,
        ...delta,
      };
      return (await store.cas(k, reading.version, after))
        ? result(reason, delta)
        : result("CONCURRENT_REVIEW");
    };
    // Only a read may expire. Its late result loses the CAS. Intent ownership never expires.
    let r, p;
    try {
      r = await observe(s);
      p = await proof(s);
    } catch {
      return finish("WATCH", "OBSERVATION_ERROR");
    }
    if (
      !fenced(p, s) ||
      start.fingerprint !== p.fingerprint ||
      r?.authorized !== false ||
      r.observation?.scope !== id ||
      r.observation.fingerprint !== p.fingerprint ||
      !Number.isSafeInteger(r.observation.at) ||
      r.observation.at > now() ||
      now() - r.observation.at > maxAgeMs
    )
      return finish("WATCH", "REVALIDATE");
    // This is a scoped refresh instruction only. Do not reuse stale Buybox,
    // approval or cost evidence even if the late price matches a known target.
    if (
      r.reason === "REFRESH_SKU_AND_BUYBOX" &&
      positive(r.observation.price) &&
      !same(p.ownPrice, r.observation.price)
    )
      return finish("WATCH", "REFRESH_SKU_AND_BUYBOX", {
        refresh: {
          marketplace: s.marketplace,
          merchant: s.merchant,
          barcode: s.barcode,
          previous: p.ownPrice,
          observed: r.observation.price,
          at: r.observation.at,
          fingerprint: p.fingerprint,
        },
      });
    if (r.reason !== "UNRESOLVED_POST" || r.capacityReserved !== false)
      return finish("WATCH", "REVALIDATE");
    const d = r.independent;
    if (
      !fresh(d, p, s) ||
      !same(r.observation.price, d.from) ||
      r.observation.at !== d.observedAt
    )
      return finish("WATCH", "NO_INDEPENDENT_DECISION");
    const decision = digest([
      id,
      d.kind,
      d.fingerprint,
      d.from,
      d.target,
      d.minimum,
      d.required,
      d.profit,
      prev.receipts.at(-1)?.intent || null,
    ]);
    if (
      prev.last?.decision !== decision ||
      d.observedAt - prev.last.at < intervalMs ||
      now() - prev.last.at > maxAgeMs
    )
      return finish("SEEN", "OBSERVE_AGAIN", {
        last: { at: d.observedAt, decision },
      });
    const intent = {
      id: decision,
      scope: id,
      observedAt: d.observedAt,
      target: d.target,
      kind: d.kind,
      minimum: d.minimum,
      fingerprint: d.fingerprint,
      approval: null,
    };
    return finish("RESERVED", "SIMULATION_ONLY", { intent });
  }
  async function record(s, event) {
    if (!valid(s)) return result("INVALID_SCOPE");
    const k = key(s),
      old = await store.get(k);
    if (
      !old ||
      old.scope !== scope(s) ||
      !old.intent ||
      event?.intent !== old.intent.id ||
      event.scope !== old.scope ||
      !["RESERVED", "AWAITING"].includes(old.phase)
    )
      return result("OWNERSHIP_MISMATCH");
    let next = { ...old, version: old.version + 1 };
    if (event.kind === "UNKNOWN" && old.phase === "RESERVED")
      next.phase = "SECOND_UNKNOWN";
    else if (
      event.kind === "RECEIPT" &&
      old.phase === "RESERVED" &&
      typeof event.batch === "string" &&
      event.batch.trim() &&
      !old.receipts.some((r) => r.batch === event.batch) &&
      event.accepted === true &&
      event.audit === true &&
      Number.isSafeInteger(event.at) &&
      event.at >= old.intent.observedAt &&
      event.at <= now()
    )
      Object.assign(next, {
        phase: "AWAITING",
        batch: event.batch,
        acceptedAt: event.at,
      });
    else if (
      event.kind === "VERIFIED" &&
      old.phase === "AWAITING" &&
      event.batch === old.batch &&
      event.authenticated === true &&
      event.terminal === true &&
      Number.isSafeInteger(event.at) &&
      event.at >= old.acceptedAt &&
      event.at <= now() &&
      same(event.price, old.intent.target)
    )
      Object.assign(next, {
        phase: "WATCH",
        receipts: [
          ...old.receipts,
          { batch: old.batch, intent: old.intent.id, at: event.at },
        ],
        intent: null,
        next: now() + intervalMs,
      });
    else return result("EVIDENCE_MISSING");
    return (await store.cas(k, old.version, next))
      ? result(next.phase)
      : result("CONCURRENT_REVIEW");
  }
  return { tick, record, scope };
}
module.exports = { independentReview };
