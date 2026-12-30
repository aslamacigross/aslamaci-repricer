const { createHash } = require("node:crypto");
const { env } = require("../config/env");
const { AppError } = require("../utils/errors");
const { buyboxState } = require("../domain/repricer");

// A return belongs to one verified rank-one probe. An operator's explicit
// ROLLBACK, a floor repair and an independent decision have other owners.
function isAutomaticReturn(a) {
  return (
    ["AUTO", "JOB"].includes(a.source) &&
    Boolean(a.reverts_action_id || a.safety_checks?.automaticRecovery)
  );
}

function receiptOwner(a) {
  const r = a?.api_response?.dispatchReceipt;
  const batch =
    a?.marketplace === "TRENDYOL"
      ? r?.batchId
      : a?.marketplace === "HEPSIBURADA"
        ? r?.uploadId
        : null;
  if (
    !a ||
    !a.id ||
    !batch ||
    batch !== a.batch_id ||
    r?.outcome !== "ACCEPTED" ||
    String(r.actionId) !== String(a.id) ||
    a.api_response?.auditPending ||
    a.status !== "SUCCESS" ||
    !a.verified_at ||
    !a.sent_at ||
    !["AUTO", "JOB"].includes(a.source) ||
    a.reverts_action_id ||
    a.safety_checks?.independent ||
    a.safety_checks?.ownFloor ||
    a.action !== "FIYAT_ARTIR" ||
    +a.rank_before !== 1 ||
    !(+a.old_price > 0 && +a.applied_price > +a.old_price) ||
    +a.applied_price !== +a.proposed_price
  )
    return null;
  return createHash("sha256")
    .update(
      JSON.stringify([
        a.marketplace,
        a.barcode,
        String(a.id),
        a.idempotency_key,
        batch,
        a.verified_at,
        +a.old_price,
        +a.applied_price,
        a.source,
      ]),
    )
    .digest("hex");
}

function ownsLoss(probe, product, global) {
  const board = buyboxState(
    product,
    global ?? {
      buyboxMaxAgeMinutes: probe.live_age ?? env.buyboxMaxAgeMinutes,
    },
  );
  return (
    !board.missing &&
    !board.stale &&
    Number.isSafeInteger(+product.rank) &&
    +product.rank > 1 &&
    (probe.marketplace !== "HEPSIBURADA" || !product.buybox_error_code) &&
    Date.parse(product.buybox_updated_at) >= Date.parse(probe.verified_at) &&
    product.marketplace === probe.marketplace &&
    product.barcode === probe.barcode &&
    +product.my_price === +probe.applied_price
  );
}

// Revalidate the parent after the last listing GET on the same transaction
// client as the dispatch ticket. Never hold the lock over a network call.
async function returnOwner(client, product, id, child = null, global = null) {
  if (!id || !product) return null;
  const {
    rows: [a],
  } = await client.query(
    `SELECT a.*,(SELECT value #>> '{}' FROM system_settings WHERE key='buybox_max_age_minutes') live_age,
         p.rank observed_rank,p.buybox_price leader,p.buybox_updated_at board_at,
        p.buybox_error_code board_error,p.my_price observed_own
      FROM repricer_actions a JOIN products p USING(marketplace,barcode)
      WHERE a.id=$1 AND a.marketplace=$2 AND a.barcode=$3
        AND p.buybox_updated_at>=a.verified_at
        AND ($4::bigint IS NULL OR EXISTS(
          SELECT 1 FROM repricer_actions c
          WHERE c.id=$4 AND c.reverts_action_id=a.id AND c.marketplace=a.marketplace
            AND c.barcode=a.barcode AND c.source='AUTO' AND c.action='FIYAT_DUSUR'
            AND c.safety_checks->>'returnOwner'=$5 AND c.proposed_price=$6
            AND c.old_price=a.applied_price))
        AND NOT EXISTS(
          SELECT 1 FROM repricer_actions n
          WHERE n.marketplace=a.marketplace AND n.barcode=a.barcode
            AND n.id<>a.id AND n.id IS DISTINCT FROM $4::bigint
            AND (n.id>a.id OR n.sent_at>a.sent_at)
            AND n.status IN ('SENDING','AWAITING_RESULT','SENT','SUCCESS','REVERTED'))
       FOR SHARE OF a,p`,
    [
      id,
      product.marketplace,
      product.barcode,
      child?.id ?? null,
      child?.safety_checks?.returnOwner ?? null,
      child?.proposed_price ?? null,
    ],
  );
  const owner = receiptOwner(a);
  if (
    !owner ||
    !ownsLoss(a, product, global) ||
    +a.observed_rank !== +product.rank ||
    +a.leader !== +product.buybox_price ||
    +a.observed_own !== +product.my_price ||
    a.board_error !== product.buybox_error_code ||
    Date.parse(a.board_at) !== Date.parse(product.buybox_updated_at)
  )
    return null;
  return owner;
}

async function assertAutomaticReturn(
  client,
  action,
  product,
  global = null,
  code = "STALE_PREVIEW",
) {
  if (!isAutomaticReturn(action)) return;
  const s = action.safety_checks;
  if (
    action.source !== "AUTO" ||
    action.action !== "FIYAT_DUSUR" ||
    !action.reverts_action_id ||
    !s?.returnOwner ||
    !s.automaticRecovery ||
    s.independent ||
    s.ownFloor ||
    String(s.revertsActionId) !== String(action.reverts_action_id) ||
    !(+action.proposed_price < +action.old_price) ||
    (await returnOwner(
      client,
      product,
      action.reverts_action_id,
      action,
      global,
    )) !== s.returnOwner
  )
    throw new AppError(
      "Buybox kaybı veya ilk fiyat artışının sahipliği artık doğrulanamıyor",
      409,
      code,
    );
}

module.exports = { returnOwner, assertAutomaticReturn };
