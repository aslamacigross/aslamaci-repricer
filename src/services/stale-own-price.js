const { assertAutomaticReturn } = require("../repositories/buybox-return");
const logger = require("../config/logger");
const { AppError } = require("../utils/errors");

async function staleUnsentOwnPrice({
  action,
  observed,
  actions,
  audit,
  actor,
  client,
}) {
  const error = new AppError(
    "Ürün fiyatı aksiyon üretildikten sonra değişmiş",
    409,
    "PRICE_MISMATCH",
    { expected: Number(action.old_price), observed: Number(observed) },
  );
  // The caller holds the action row lock. Only an unsent approval may be
  // superseded here. Any dispatch/receipt evidence keeps reconciliation in charge.
  if (
    action.sent_at ||
    action.batch_id ||
    action.verified_at ||
    action.api_response?.dispatch ||
    action.api_response?.dispatchReceipt ||
    action.market_price_checked_at
  )
    return { staleError: error };

  await actions.updateStatus(
    action.id,
    "STALE",
    {
      expectedStatus: "APPROVED",
      error: error.message,
    },
    client,
  );
  await audit.record(
    {
      actor,
      action:
        action.marketplace === "HEPSIBURADA"
          ? "HB_PRICE_ACTION_STALE"
          : "PRICE_ACTION_STALE",
      entityType: "repricer_action",
      entityId: String(action.id),
      after: {
        code: error.code,
        ...error.details,
        source: "ERP_PRICE_SNAPSHOT",
      },
    },
    client,
  );
  return { staleError: error };
}

// Read only the material inputs used by the ordinary price proposal and safety
// gates. Background changes to unrelated product metadata do not stale a send.
const DISPATCH_FIELDS = [
  "marketplace",
  "barcode",
  "merchant_sku",
  "hb_sku",
  "marketplace_product_id",
  "my_price",
  "min_price",
  "calculated_product_cost",
  "calculated_shipping_cost",
  "standard_shipping",
  "tariff_carrier",
  "tariff_version",
  "recipe_id",
  "economic_recipe",
  "manual_desi_override",
  "packaging_rule_id",
  "listing_id",
  "calculated_net_profit",
  "commission_rate",
  "target_profit",
  "desi",
  "packaging_cost",
  "service_fee",
  "data_complete",
  "stock_quantity",
  "is_active",
  "on_sale",
  "locked",
  "auto_update",
  "buybox_price",
  "rank",
  "second_price",
  "third_price",
];

function dispatchSnapshot(product, global) {
  return JSON.stringify([
    ...DISPATCH_FIELDS.map((key) => product[key] ?? null),
    product.settings,
    product.learning,
    global,
  ]);
}

async function assertOrdinaryDispatchSnapshot({
  action,
  expected,
  products,
  repricer,
  client,
  requireClaim,
}) {
  // Serialize the final authorization with receipt persistence, not with
  // the provider wait. An action read before the last GET may no longer
  // own this request when it reaches the front of the gate queue.
  if (requireClaim) {
    const claim = await client.query(
      `SELECT id FROM repricer_actions
       WHERE id=$1 AND marketplace=$2 AND barcode=$3 AND idempotency_key=$4
         AND proposed_price=$5 AND old_price=$6 AND status='SENDING'
         AND sent_at IS NULL AND batch_id IS NULL AND verified_at IS NULL
         AND api_response->'dispatchReceipt' IS NULL AND api_response->'dispatch' IS NULL
       FOR UPDATE`,
      [
        action.id,
        action.marketplace,
        action.barcode,
        action.idempotency_key,
        action.proposed_price,
        action.old_price,
      ],
    );
    if (claim.rowCount !== 1)
      throw new AppError(
        "Gönderim sahipliği veya makbuz değişti",
        409,
        "ACTION_STATE_CHANGED",
      );
  }
  const observed = await products.get(
    action.barcode,
    action.marketplace,
    client,
  );
  const global = await repricer.globalSettings(client);
  await assertAutomaticReturn(
    client,
    action,
    observed,
    global,
    "PRICE_EVIDENCE_CHANGED",
  );
  if (!observed || dispatchSnapshot(observed, global) !== expected)
    throw new AppError(
      "Fiyat gönderiminden önceki ekonomik veya politika kanıtı değişti",
      409,
      "PRICE_EVIDENCE_CHANGED",
    );
}

// Reuse the completed sellable-listing GET. A newer sync, another dispatch,
// or a recent observation of this SKU wins. The natural scheduler alone may
// generate a new action once it has a fresh competitive snapshot.
async function observeUnsentOwnPrice(actions, action, price) {
  if (!price || !["AUTO", "JOB"].includes(action.source) || !actions.costEngine)
    return;
  try {
    await actions.withTransaction(async (client) => {
      // Lock only the affected product, then recheck the cooldown using a new
      // statement snapshot after any competing observer commits.
      const row = await client.query(
        "SELECT 1 FROM products WHERE marketplace=$1 AND barcode=$2 FOR UPDATE",
        [action.marketplace, action.barcode],
      );
      if (!row.rowCount) return;
      const updated = await client.query(
        `UPDATE products p
         SET my_price=$5, buybox_updated_at=NULL, updated_at=NOW()
         WHERE p.marketplace=$1 AND p.barcode=$2 AND p.my_price=$4
           AND p.is_active AND p.on_sale AND NOT p.locked
           AND p.stock_quantity>0
           AND EXISTS (SELECT 1 FROM product_settings ps
             WHERE ps.marketplace=p.marketplace AND ps.barcode=p.barcode
               AND ps.mode='AUTOMATIC' AND COALESCE(ps.auto_update,p.auto_update)
               AND NOT COALESCE(ps.blacklisted,FALSE))
           AND EXISTS (SELECT 1 FROM repricer_actions a
             WHERE a.id=$3 AND a.marketplace=p.marketplace AND a.barcode=p.barcode
               AND a.status='STALE' AND a.batch_id IS NULL AND a.sent_at IS NULL
               AND a.verified_at IS NULL AND a.market_price_before=$5
               AND a.api_response IS NULL)
           AND NOT EXISTS (SELECT 1 FROM repricer_actions a
             WHERE a.marketplace=p.marketplace AND a.barcode=p.barcode AND a.id<>$3
               AND (a.status IN ('SENDING','AWAITING_RESULT')
                 OR (a.status='STALE'
                   AND a.updated_at > NOW()-INTERVAL '1 minute'
                   AND a.api_response ? 'ownPriceObservation')))`,
        [
          action.marketplace,
          action.barcode,
          action.id,
          action.old_price,
          price,
        ],
      );
      if (!updated.rowCount) return;
      await actions.costEngine.recalculate(
        action.barcode,
        client,
        action.marketplace,
      );
      await client.query(
        `UPDATE repricer_actions SET api_response=jsonb_build_object(
          'ownPriceObservation',jsonb_build_object('price',$2::numeric,'observedAt',market_price_checked_at))
         WHERE id=$1`,
        [action.id, price],
      );
    });
  } catch (error) {
    // Normal listing sync still recovers a STALE action if the observation
    // cannot be written. The old decision never becomes sendable again.
    logger.warn(
      { err: error.code || error.name, actionId: action.id },
      "Own listing observation could not be saved",
    );
  }
}

module.exports = {
  staleUnsentOwnPrice,
  dispatchSnapshot,
  observeUnsentOwnPrice,
  assertOrdinaryDispatchSnapshot,
};
