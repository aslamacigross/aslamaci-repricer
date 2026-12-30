const { exactFloorRepair } = require("../domain/recovery-floor");
const {
  HepsiburadaUploadBackpressure,
} = require("./hepsiburada-upload-backpressure.service");

// A FAILED status or an empty receipt is not proof. Only the HB executor's
// failure committed *before* entering submitPriceUpdate has this audit shape.
// The generic queue catch writes a different payload. A post-start failure
// remains SENDING + UNKNOWN. Do not release a claim or change prior history.
async function provenUnsent(
  client,
  { row, scope, intent, merchantScope, reviewKey },
) {
  const proof = row.safety_checks?.independent;
  if (
    scope.marketplace !== "HEPSIBURADA" ||
    row.status !== "FAILED" ||
    row.batch_id != null ||
    row.sent_at != null ||
    row.verified_at != null ||
    row.reverts_action_id != null ||
    proof?.parent !== scope.actionId ||
    !/^[a-f0-9]{64}$/.test(proof.fp) ||
    proof.intent !== intent ||
    proof.quote?.merchantId !== scope.merchant ||
    proof.quote.source !== "HEPSIBURADA_COMMISSION_API" ||
    proof.quote.requestScope !== "AUTHENTICATED_MERCHANT_GET" ||
    !merchantScope
  )
    return false;

  const uploadKey = new HepsiburadaUploadBackpressure(null, merchantScope).key;
  // Lock the particular child again. Check the same chain, including the
  // account reservation. No scanning of past audit history on a normal tick.
  const {
    rows: [claim],
  } = await client.query(
    `SELECT f.action,f.old_price,f.proposed_price,f.min_price,
     f.created_at::text AS first_at,f.updated_at::text AS last_at
     FROM repricer_actions f
     WHERE f.id=$1 AND f.marketplace=$2 AND f.barcode=$3
       AND f.status='FAILED' AND f.error='DISPATCH_BUSY'
       AND f.source='AUTO' AND f.approved_by='system'
       AND f.idempotency_key=$4 AND f.safety_checks->'independent'=$5::jsonb
       AND f.api_response=jsonb_build_object('hbUploadScope',$6::text)
       AND f.batch_id IS NULL AND f.sent_at IS NULL AND f.applied_price IS NULL
       AND f.verified_at IS NULL AND f.batch_checked_at IS NULL
       AND f.verification_error IS NULL AND f.checked_at IS NULL
       AND f.reverts_action_id IS NULL AND f.reverted_by_action_id IS NULL AND f.reverted_at IS NULL
       AND f.market_price_checked_at BETWEEN f.approved_at AND f.updated_at
       AND f.market_price_before=f.old_price
       AND f.created_at<=f.approved_at AND f.updated_at<=f.created_at+interval '5 minutes'
       AND ($7::text IS NULL OR EXISTS (
         SELECT 1 FROM system_settings WHERE key=$7
          AND value->>'child'=f.id::text AND value->>'intent'=f.idempotency_key))
     FOR SHARE OF f NOWAIT`,
    [
      row.id,
      scope.marketplace,
      scope.barcode,
      intent,
      JSON.stringify(proof),
      uploadKey,
      reviewKey,
    ],
  );
  if (
    !claim ||
    !exactFloorRepair(
      claim.action,
      claim.old_price,
      claim.proposed_price,
      claim.min_price,
    )
  )
    return false;

  const { rows: events } = await client.query(
    `SELECT l.action,l.actor,
      l.created_at=f.created_at AND l.after_data=jsonb_build_object(
        'parent',$2::bigint,'intent',f.idempotency_key) AS decision,
      l.created_at=f.approved_at AND l.before_data->>'status'='PENDING'
        AND l.before_data->>'id'=f.id::text AND l.after_data->>'status'='APPROVED'
        AND l.after_data->>'id'=f.id::text
        AND l.after_data->>'idempotency_key'=f.idempotency_key AS approval,
      l.created_at BETWEEN f.approved_at AND f.market_price_checked_at
        AND l.before_data->>'status'='APPROVED'
        AND l.after_data='{"status":"SENDING","outcome":"NOT_YET_KNOWN"}'::jsonb AS preparing,
      l.before_data->>'id'=f.id::text AND l.before_data->>'barcode'=f.barcode
        AND l.before_data->>'marketplace'=f.marketplace
        AND l.before_data->>'idempotency_key'=f.idempotency_key
        AND l.before_data->'safety_checks'->'independent'=f.safety_checks->'independent'
        AND (l.before_data->>'proposed_price')::numeric=f.proposed_price
        AND (l.before_data->>'old_price')::numeric=f.old_price AS same_claim,
      l.created_at=f.updated_at AND l.before_data='null'::jsonb
        AND l.after_data='{"code":"DISPATCH_BUSY"}'::jsonb AS unsent
     FROM repricer_actions f JOIN audit_logs l
       ON l.entity_type='repricer_action' AND l.entity_id=f.id::text
      AND l.created_at BETWEEN f.created_at AND f.updated_at
     WHERE f.id=$1 AND l.created_at BETWEEN $3::timestamptz AND $4::timestamptz
     ORDER BY l.created_at,l.id LIMIT 5`,
    [row.id, scope.actionId, claim.first_at, claim.last_at],
  );
  const [decision, approval, preparing, failed] = events;
  return Boolean(
    events.length === 4 &&
    events.every((e) => e.actor === "system") &&
    decision.action === "INDEPENDENT_DECISION" &&
    decision.decision &&
    approval.action === "REPRICER_ACTION_APPROVED" &&
    approval.approval &&
    approval.same_claim &&
    preparing.action === "HB_PRICE_DISPATCH_INTENT" &&
    preparing.preparing &&
    preparing.same_claim &&
    failed.action === "HB_PRICE_ACTION_FAILED" &&
    failed.unsent,
  );
}
module.exports = { provenUnsent };
