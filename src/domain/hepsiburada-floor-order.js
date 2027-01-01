// Ordering only. Neither an execution queue nor an upload reservation. Keep
// just an ordinal for continuously waiting SKUs. Every call uses this cycle's
// candidates and the existing approval, executor and provider limits.
function floorRequest(a, now) {
  return (
    a.marketplace === "HEPSIBURADA" &&
    (a.source === "AUTO" || a.source === "JOB") &&
    (a.status === "PENDING" || a.status === "APPROVED") &&
    a.action === "MIN_FIYATA_TOPARLA" &&
    !a.reverts_action_id &&
    typeof a.barcode === "string" &&
    a.barcode.trim().length > 0 &&
    new Date(a.expires_at).getTime() > now &&
    a.safety_checks?.safe === true &&
    a.safety_checks.economicFingerprint &&
    Number.isFinite(+a.min_price) &&
    +a.old_price > 0 &&
    +a.old_price < +a.min_price &&
    +a.proposed_price === +a.min_price
  );
}
function negative(a) {
  return Number.isFinite(+a.net_profit_before) && +a.net_profit_before < 0;
}
class HepsiburadaFloorOrder {
  constructor() {
    this.waiting = new Map();
  }
  *order(candidates, now, accepted) {
    const floors = [],
      other = [],
      next = new Map();
    // Keep only relative seniority for still present SKUs. No decision,
    // price, key, approval or receipt is retained. Gaps and restarts reset it.
    const prior = new Map(
      Array.from(this.waiting.keys(), (key, i) => [key, i]),
    );
    let ordinal = prior.size;
    for (const item of candidates) {
      if (!floorRequest(item, now)) {
        other.push(item);
        continue;
      }
      if (!next.has(item.barcode))
        next.set(item.barcode, prior.get(item.barcode) ?? ordinal++);
      floors.push(item);
    }
    this.waiting = new Map([...next].sort((a, b) => a[1] - b[1]));
    floors.sort(
      (a, b) =>
        Number(negative(b)) - Number(negative(a)) ||
        next.get(a.barcode) - next.get(b.barcode),
    );
    let f = 0,
      o = 0;
    while (f < floors.length || o < other.length) {
      // Spread two floor turns and three ordinary turns over five successful
      // uploads. Skips don't take a turn. An empty side lends the turn.
      const slot = accepted() % 5;
      const floor =
        o === other.length || (f < floors.length && (slot === 0 || slot === 2));
      const a = floor ? floors[f++] : other[o++];
      const before = accepted();
      yield a;
      if (floor && accepted() > before) this.waiting.delete(a.barcode);
    }
  }
}
module.exports = { HepsiburadaFloorOrder };
