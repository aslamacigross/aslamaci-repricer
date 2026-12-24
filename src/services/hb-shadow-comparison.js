const { normalizedComparison } = require("../domain/hb-current-comparison");
const {
  matchesOwnListing,
  merchantId,
} = require("../domain/hepsiburada-merchant-identity");
const { MAX_AGE_MS } = require("../domain/hepsiburada-commission-evidence");
const { selectShippingCost } = require("../domain/pricing");

// Only the explicit, single-item preview route can request this comparison.
// No action, product cache, generator, approval or dispatch consumes the result.
async function shadowComparison(service, product, policy) {
  const scope = policy.entries[0];
  const unknown = { status: "UNKNOWN", pricingAuthorized: false };
  const snapshot = (x) =>
    JSON.stringify([
      x.my_price,
      x.merchant_sku,
      x.hb_sku,
      x.calculated_product_cost,
      x.commission_rate,
      x.packaging_cost,
      x.service_fee,
      x.calculated_shipping_cost,
      x.desi,
      x.data_complete,
    ]);
  const expires = service.now() + MAX_AGE_MS;
  const api = service.hepsiburada;
  const quote = await api.readCommissionForPrice(scope);
  const listing = await api.readListingForPrice(scope);
  const price = Number(
    listing?.price?.amount ??
      listing?.price?.value ??
      listing?.price ??
      listing?.salePrice,
  );
  const now = service.now();
  if (
    !matchesOwnListing(product, listing) ||
    ![listing?.merchantId, listing?.sellerId].every(
      (id) => id == null || merchantId(id) === policy.merchantId,
    ) ||
    !product.data_complete ||
    !(price > 0) ||
    price !== Number(product.my_price) ||
    !Number.isFinite(quote.rate) ||
    (quote.quotedPrice != null && quote.quotedPrice !== price) ||
    quote.rate !== Number(product.commission_rate) ||
    quote.source !== "HEPSIBURADA_COMMISSION_API" ||
    quote.requestScope !== "AUTHENTICATED_MERCHANT_GET" ||
    quote.merchantId !== policy.merchantId ||
    quote.merchantSku !== scope.merchantSku ||
    quote.hbSku !== scope.hbSku ||
    !["INCLUDED", "EXCLUDED", "UNKNOWN"].includes(quote.vatBasis) ||
    !(
      Date.parse(quote.checkedAt) <= now &&
      now < Date.parse(quote.checkedAt) + MAX_AGE_MS
    )
  )
    return unknown;
  const batch = await service.floor.loadBatch([product], service.db);
  const shippingCost = selectShippingCost({
    salePrice: price,
    desi: Number(product.desi),
    carrier: batch.carrier,
    barems: batch.barems,
    costs: batch.rates,
  });
  const rows = (
    await service.db.query(
      "SELECT * FROM products WHERE marketplace='HEPSIBURADA' AND barcode=$1",
      [product.barcode],
    )
  ).rows;
  if (
    rows.length !== 1 ||
    snapshot(product) !== snapshot(rows[0]) ||
    policy.revision !== service.configuredPolicy().revision ||
    !(
      shippingCost > 0 &&
      shippingCost === Number(product.calculated_shipping_cost)
    ) ||
    !["calculated_product_cost", "packaging_cost", "service_fee"].every(
      (k) => product[k] != null && Number(product[k]) >= 0,
    ) ||
    !(Number(product.calculated_product_cost) > 0)
  )
    return unknown;
  // Current listing is already net of direct listing discounts. Do not subtract
  // seller contribution a second time or forecast an optional coupon.
  const result = normalizedComparison({
    price,
    basis: "SELLER_NET",
    seller: 0,
    platform: 0,
    source: quote.vatBasis === "INCLUDED" ? "GROSS_RATE" : "HB_API_NET",
    rate: quote.rate,
    now: service.now(),
    expiresAt: new Date(
      Math.min(expires, Date.parse(quote.checkedAt) + MAX_AGE_MS),
    ).toISOString(),
    costs: {
      productCost: Number(product.calculated_product_cost),
      shippingCost,
      packagingCost: Number(product.packaging_cost),
      serviceFee: Number(product.service_fee),
      otherVerifiedCosts: 0,
    },
  });
  return result
    ? {
        ...result,
        status: "CONDITIONAL",
        commissionBasis:
          quote.vatBasis === "UNKNOWN" ? "HB_API_NET_POLICY" : quote.vatBasis,
        assumptions: [
          "NET_LISTING",
          "NO_ADDITIONAL_DIRECT_DISCOUNT",
          "NO_EXTRA_FEES",
        ],
        targetRate: quote.rate,
        mode: "SHADOW",
      }
    : unknown;
}
module.exports = { shadowComparison };
