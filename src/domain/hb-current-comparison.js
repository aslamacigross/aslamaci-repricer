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
    minor(commission.commissionBase) !== minor(listing)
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
module.exports = { currentComparison };
