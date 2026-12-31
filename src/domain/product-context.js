const { createHash } = require("node:crypto");
const { AppError } = require("../utils/errors");

const hash = (data) =>
  createHash("sha256").update(JSON.stringify(data)).digest("hex");

function stale() {
  throw new AppError(
    "Pazaryeri, ürün veya ayarlar değişti. Güncel bilgiyi tekrar açın.",
    409,
    "STALE_PRODUCT_CONTEXT",
  );
}

function requestMarket(req, required = false) {
  const sources = [
    req.query?.marketplace,
    req.body?.marketplace,
    req.body?.filters?.marketplace,
  ].filter((v) => v !== undefined);
  if (required && !sources.length) stale();
  if (
    sources.some(
      (v) =>
        typeof v !== "string" ||
        !["TRENDYOL", "HEPSIBURADA"].includes(v.toUpperCase()),
    )
  )
    stale();
  const market = sources[0]?.toUpperCase() || "TRENDYOL";
  if (sources.some((v) => v.toUpperCase() !== market)) stale();
  if (
    req.params?.barcode &&
    req.body?.barcode !== undefined &&
    req.body.barcode !== req.params.barcode
  )
    stale();
  return market;
}

// adaptiveBuybox updates these outputs even when it only schedules a retry.
// Include all other fields, especially adaptive_sync_enabled and user choices.
function settingsContext(settings) {
  if (!settings) return settings;
  const data = { ...settings };
  delete data.updated_at;
  delete data.adaptive_sync_minutes;
  delete data.next_buybox_sync_at;
  delete data.competition_score;
  return data;
}

// The revision is an optimistic concurrency check, never an access credential.
function identity(p) {
  return [
    p.marketplace,
    p.barcode,
    p.id,
    p.hb_sku,
    p.merchant_sku,
    p.marketplace_product_id,
    p.listing_id,
    p.product_name,
    p.is_active,
    p.archived,
    p.locked,
    p.auto_update,
    p.target_profit,
    settingsContext(p.settings),
  ];
}
function revision(p) {
  return hash([
    identity(p),
    p.on_sale,
    p.my_price,
    p.min_price,
    p.calculated_min_price,
    p.commission_rate,
    p.calculated_product_cost,
    p.desi,
    p.calculated_shipping_cost,
    p.economic_recipe,
    p.tariff_carrier,
    p.standard_shipping,
    ...(p.tariff_version ? [p.tariff_version] : []),
    p.packaging_rule_id,
    p.approved,
    p.packaging_cost,
    p.service_fee,
    p.data_status,
    p.data_complete,
  ]);
}
function bulkRevision(items, settings) {
  const ordered = items
    .map(identity)
    .sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  return hash([
    ordered,
    Object.keys(settings)
      .sort()
      .map((k) => [k, settings[k]]),
  ]);
}
module.exports = { stale, requestMarket, revision, bulkRevision };
