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
}) {
  const observed = await products.get(action.barcode, action.marketplace);
  const global = await repricer.globalSettings();
  if (!observed || dispatchSnapshot(observed, global) !== expected)
    throw new AppError(
      "Fiyat gönderiminden önceki ekonomik veya politika kanıtı değişti",
      409,
      "PRICE_EVIDENCE_CHANGED",
    );
}

module.exports = {
  staleUnsentOwnPrice,
  dispatchSnapshot,
  assertOrdinaryDispatchSnapshot,
};
