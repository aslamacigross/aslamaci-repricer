const { decimalToInteger, integerToDecimal } = require("../utils/numbers");
const {
  commissionCash,
  cashContribution,
} = require("./hepsiburada-commission-cash");
const minor = (x) => decimalToInteger(x, 2);
const money = (x) => integerToDecimal(x, 2);

// Arithmetic only. The caller has already bound the reviewed LISTING_PRICE
// contract to a current merchant, SKU, campaign, expense and price observation.
function currentComparison({
  listing,
  campaign,
  costs,
  commission,
  expiresAt,
  now,
}) {
  if (
    !Number.isFinite(now) ||
    !(Date.parse(expiresAt) > now) ||
    campaign?.state !== "VERIFIED" ||
    !(listing > 0) ||
    !commission
  )
    return null;
  const { buyerRevenue, hbFundedDiscount, sellerFundedDiscount } = campaign;
  if (
    ![
      listing,
      buyerRevenue,
      hbFundedDiscount,
      sellerFundedDiscount,
      commission.commissionBase,
      commission.net,
      commission.vat,
      commission.gross,
    ].every((n) => Number.isFinite(n) && n >= 0)
  )
    return null;
  const revenue = minor(buyerRevenue) + minor(hbFundedDiscount);
  if (
    revenue + minor(sellerFundedDiscount) !== minor(listing) ||
    minor(commission.commissionBase) !== revenue
  )
    return null;
  const checked = commissionCash({
    ...commission,
    skuRate: commission.originalSkuRate,
  });
  if (
    ["net", "vat", "gross"].some(
      (k) => minor(checked[k]) !== minor(commission[k]),
    )
  )
    return null;
  const contribution = cashContribution({
    ...costs,
    buyerRevenue,
    hbFundedDiscount,
    commission,
  });
  // Isolate the VAT effect at identical revenue, financing and expense scope.
  const delta = commission.vatBasis === "EXCLUDED" ? minor(commission.vat) : 0n;
  return {
    listing,
    buyerRevenue,
    hbFundedDiscount,
    sellerFundedDiscount,
    sellerRevenue: money(revenue),
    commission: checked,
    contributionAtQuotedRate: money(minor(contribution) + delta),
    cashContribution: contribution,
    vatAdjustment: money(-delta),
    expiresAt,
    scope: "CURRENT_PRICE_ONLY",
    pricingAuthorized: false,
  };
}

// Only for a documented source basis. Never infer it from a discount column.
function normalizedComparison({
  price,
  basis,
  seller,
  platform,
  rate,
  source,
  costs,
  now,
  expiresAt,
}) {
  if (
    ![price, seller, platform, rate].every(
      (x) => Number.isFinite(x) && x >= 0,
    ) ||
    !(rate > 0 && rate < 100) ||
    !["HB_API_NET", "GROSS_RATE"].includes(source)
  )
    return null;
  const value = minor(price),
    S = minor(seller),
    H = minor(platform);
  const total = {
    ORIGINAL: value,
    SELLER_NET: value + S,
    CUSTOMER_PAID: value + S + H,
  }[basis];
  if (typeof total !== "bigint" || total < S + H || total <= S) return null;
  const campaign = {
    state: "VERIFIED",
    sellerFundedDiscount: seller,
    hbFundedDiscount: platform,
    buyerRevenue: money(total - S - H),
  };
  const commission = commissionCash({
    commissionBase: money(total - S),
    skuRate: rate,
    vatRate: 20,
    vatBasis: source === "HB_API_NET" ? "EXCLUDED" : "INCLUDED",
    roundingProfile: "NET_THEN_VAT_2DP",
  });
  return currentComparison({
    listing: money(total),
    campaign,
    costs,
    commission,
    expiresAt,
    now,
  });
}
module.exports = { currentComparison, normalizedComparison };
