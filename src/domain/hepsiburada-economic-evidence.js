const { currentComparison } = require("./hb-current-comparison");
const { createHash } = require("node:crypto");
const {
  cashSnapshot,
  commissionCash,
  cashContribution,
  cashFloorScenario,
} = require("./hepsiburada-commission-cash");
const {
  matchesOwnListing,
  merchantId,
} = require("./hepsiburada-merchant-identity");
const { MAX_AGE_MS } = require("./hepsiburada-commission-evidence");
const { decimalToInteger } = require("../utils/numbers");

const VERSION = "HB_ECONOMIC_EVIDENCE_V1";
const DAY_MS = 86400000;
const exact = (v) => typeof v === "string" && v.length > 0 && v === v.trim();
const amount = (v) =>
  (typeof v === "number" || (typeof v === "string" && v.trim() !== "")) &&
  Number.isFinite(Number(v)) &&
  Number(v) >= 0
    ? Number(v)
    : null;
const minor = (v) => decimalToInteger(v, 2);
const hash = (value) =>
  createHash("sha256")
    .update(
      JSON.stringify(value, (_, entry) =>
        entry && typeof entry === "object" && !Array.isArray(entry)
          ? Object.fromEntries(
              Object.entries(entry).sort(([a], [b]) =>
                a < b ? -1 : a > b ? 1 : 0,
              ),
            )
          : entry,
      ),
    )
    .digest("hex");
const fresh = (at, now, maxAge) =>
  Date.parse(at) <= now && now < Date.parse(at) + maxAge;
const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);
const byScope = (proof, scope) =>
  proof?.merchantId === scope.merchantId &&
  proof.merchantSku === scope.merchantSku &&
  proof.hbSku === scope.hbSku;

function profileFingerprint(profile) {
  const payload = { ...profile };
  delete payload.fingerprint;
  return hash(payload);
}

function exactListing(product, listing, scope) {
  const skuFields = [listing?.hbSku, listing?.hepsiburadaSku];
  const sellerFields = [listing?.merchantSku, listing?.merchantSKU];
  return (
    matchesOwnListing(product, listing) &&
    skuFields.every((v) => v == null || v === scope.hbSku) &&
    sellerFields.every((v) => v == null || v === scope.merchantSku) &&
    [listing.merchantId, listing.sellerId].every(
      (v) => v == null || merchantId(v) === scope.merchantId,
    )
  );
}

function campaignSource(listing, now) {
  const rows = listing?.pricings ?? listing?.Pricings;
  if (rows == null) return { state: "UNKNOWN", active: [] };
  if (!Array.isArray(rows) || rows.length > 20)
    return { state: "UNREADABLE", active: [] };
  const active = [];
  const providerTime = (value) =>
    typeof value === "string" && /(Z|[+-]\d{2}:?\d{2})$/i.test(value)
      ? Date.parse(value)
      : NaN;
  for (const row of rows) {
    const startsAt = providerTime(row?.startDate ?? row?.StartDate);
    const endsAt = providerTime(row?.endDate ?? row?.EndDate);
    if (
      !Number.isFinite(startsAt) ||
      !Number.isFinite(endsAt) ||
      startsAt >= endsAt
    )
      return { state: "UNREADABLE", active: [] };
    if (startsAt <= now && now < endsAt)
      active.push({
        startsAt: iso(startsAt),
        endsAt: iso(endsAt),
        finalPrice: amount(row?.finalPrice ?? row?.FinalPrice),
        // Provider debtor is provenance, not proof of payer share or base.
        debtor:
          typeof (row?.debtor ?? row?.Debtor) === "string"
            ? (row.debtor ?? row.Debtor).slice(0, 80)
            : null,
      });
  }
  return { state: "OBSERVED", active };
}

function campaignEvidence(listingPrice, observation, profile, scope, now) {
  if (!(
    byScope(profile, scope) &&
    exact(profile.revision) &&
    fresh(profile.checkedAt, now, MAX_AGE_MS) &&
    profile.source === "HB_REVIEWED_SKU_BASE" &&
    observation.state !== "UNREADABLE" &&
    listingPrice !== null
  ))
    return { state: "UNKNOWN" };
  if (profile.rule === "LISTING_PRICE_NO_CAMPAIGN") {
    if (
      profile.sellerFundedDiscount !== 0 ||
      profile.hbFundedDiscount !== 0 ||
      observation.active.length > 0
    )
      return { state: "CONFLICT" };
    return {
      state: "VERIFIED",
      checkedAt: profile.checkedAt,
      buyerRevenue: listingPrice,
      hbFundedDiscount: 0,
      sellerFundedDiscount: 0,
      financing: "NONE",
      revision: profile.revision,
      source: profile.source,
      expiresAt: iso(Date.parse(profile.checkedAt) + MAX_AGE_MS),
    };
  }
  if (
    profile.rule !== "LISTING_PRICE_REVIEWED_CAMPAIGN" ||
    !exact(profile.campaignReference) ||
    !/^[a-f0-9]{64}$/.test(profile.documentSha256 || "") ||
    !(
      Date.parse(profile.validFrom) <= now &&
      now < Date.parse(profile.validUntil)
    )
  )
    return { state: "UNKNOWN" };
  const values = [
    "listingPrice",
    "buyerRevenue",
    "hbFundedDiscount",
    "sellerFundedDiscount",
  ];
  if (!values.every((k) => amount(profile[k]) !== null))
    return { state: "UNKNOWN" };
  const [base, buyer, hb, seller] = values.map((k) => Number(profile[k]));
  if (
    minor(base) !== minor(listingPrice) ||
    minor(buyer) + minor(hb) + minor(seller) !== minor(base) ||
    minor(hb) + minor(seller) <= 0n
  )
    return { state: "CONFLICT" };
  const active = observation.active;
  if (
    (observation.state === "OBSERVED" && !active.length) ||
    active.length > 1 ||
    active.some(
      (item) =>
        item.finalPrice === null ||
        minor(item.finalPrice) !== minor(buyer) ||
        item.startsAt !== iso(Date.parse(profile.validFrom)) ||
        item.endsAt !== iso(Date.parse(profile.validUntil)),
    )
  )
    return { state: "CONFLICT" };
  return {
    state: "VERIFIED",
    buyerRevenue: buyer,
    hbFundedDiscount: hb,
    sellerFundedDiscount: seller,
    financing: seller === 0 ? "HB" : hb === 0 ? "SELLER" : "SHARED",
    revision: profile.revision,
    source: profile.source,
    checkedAt: profile.checkedAt,
    documentSha256: profile.documentSha256,
    campaignReference: profile.campaignReference,
    expiresAt: iso(
      Math.min(
        Date.parse(profile.checkedAt) + MAX_AGE_MS,
        Date.parse(profile.validUntil),
      ),
    ),
  };
}

function uniqueProfile(value, scope) {
  const all = Array.isArray(value) ? value : [value];
  const found = all.filter((entry) => byScope(entry, scope));
  return found.length === 1 ? found[0] : null;
}

function supplierEvidence(rows, review, scope, now) {
  return rows.map((row) => {
    const offers = row.selected_offers.length
      ? row.selected_offers
      : row.legacy_offers;
    const offer = offers.length === 1 ? offers[0] : null;
    const explicit = offer?.checked_at;
    const raw = offer?.raw_data || {};
    const fallback =
      offer?.supplier_code === "FILE_MARKET" &&
      raw.provider === "file-market-api" &&
      amount(raw.product_price) === amount(offer.current_price)
        ? row.source_checked_at
        : offer?.supplier_code === "BIZIM_MARKET" &&
            raw.price_tiers_verified === true &&
            raw.price_tiers_source === "BIZIM_PRODUCT_DETAIL"
          ? raw.price_tiers_verified_at
          : null;
    const observedAt = fresh(explicit, now, DAY_MS) ? explicit : fallback;
    const proofs = (Array.isArray(review) ? review : []).filter(
      (entry) =>
        byScope(entry, scope) &&
        offer &&
        String(entry.offerId) === String(offer.id),
    );
    const proof = proofs.length === 1 ? proofs[0] : null;
    const quantity = Number(row.quantity);
    const limit =
      raw.provider === "file-market-api" ? amount(raw.max_amount) : null;
    const available = Number(proof?.availableQuantity);
    const unit = amount(offer?.current_price);
    let availability = "UNKNOWN";
    if (
      offer &&
      (offer.availability !== "AVAILABLE" ||
        (limit !== null && limit > 0 && limit < quantity))
    )
      availability = "CONFLICT";
    else if (
      proof?.source === "REVIEWED_SUPPLIER_AVAILABILITY" &&
      exact(proof.revision) &&
      /^[a-f0-9]{64}$/.test(proof.documentSha256 || "") &&
      fresh(proof.checkedAt, now, DAY_MS) &&
      Date.parse(proof.validUntil) > now &&
      unit !== null &&
      unit === amount(proof.unitPrice) &&
      Number.isInteger(available)
    )
      availability = available >= quantity ? "VERIFIED" : "CONFLICT";
    return {
      costItemCode: row.cost_item_code,
      quantity,
      supplier: offer?.supplier_code ?? null,
      offerId: offer?.id ?? null,
      offerPrice: unit,
      canonicalUnitCost: amount(row.canonical_unit_cost),
      effectiveUnitCost: amount(
        row.effective_unit_cost ?? row.canonical_unit_cost,
      ),
      offerObservedAt: observedAt ?? null,
      offerExpiresAt: fresh(observedAt, now, DAY_MS)
        ? iso(Date.parse(observedAt) + DAY_MS)
        : null,
      listedAvailability: offer?.availability ?? null,
      purchaseCap: limit,
      availability,
      availableQuantity: availability === "VERIFIED" ? available : null,
      quantityProof:
        availability === "VERIFIED"
          ? {
              revision: proof.revision,
              source: proof.source,
              checkedAt: proof.checkedAt,
              documentSha256: proof.documentSha256,
              expiresAt: iso(
                Math.min(
                  Date.parse(proof.checkedAt) + DAY_MS,
                  Date.parse(proof.validUntil),
                ),
              ),
            }
          : null,
    };
  });
}

function economicProfile({
  product,
  batch,
  scope,
  policy,
  localFingerprint,
  remote,
  floor,
  now,
}) {
  const blockers = [];
  const block = (field, state, code) => blockers.push({ field, state, code });
  const { listing, quote, listingCheckedAt } = remote;
  const listingPrice = exactListing(product, listing, scope)
    ? amount(
        listing.price?.amount ??
          listing.price?.value ??
          listing.price ??
          listing.salePrice,
      )
    : null;
  const listingFresh = fresh(listingCheckedAt, now, MAX_AGE_MS);
  if (!listing)
    block(
      "listing",
      "UNKNOWN",
      remote.listingError ?? "HB_R3A_LISTING_UNAVAILABLE",
    );
  else if (listingPrice === null)
    block("listing", "CONFLICT", "HB_R3A_LISTING_ID_OR_PRICE");
  else if (!listingFresh) block("listing", "STALE", "HB_R3A_LISTING_STALE");
  else if (listingPrice <= 0 || listingPrice !== amount(product.my_price))
    block("listing", "CONFLICT", "MARKET_PRICE_MISMATCH");
  const validQuote =
    quote?.source === "HEPSIBURADA_COMMISSION_API" &&
    quote?.version === "HB_SKU_COMMISSION_V1" &&
    quote?.requestScope === "AUTHENTICATED_MERCHANT_GET" &&
    byScope(quote, scope) &&
    Number.isFinite(quote.rate) &&
    quote.rate > 0 &&
    quote.rate < 100;
  if (!quote)
    block(
      "commission",
      "UNKNOWN",
      remote.quoteError ?? "HB_R3A_COMMISSION_UNAVAILABLE",
    );
  else if (!validQuote || quote.rate !== amount(product.commission_rate))
    block("commission", "CONFLICT", "HB_R3A_COMMISSION_ID_OR_RATE");
  else if (!fresh(quote.checkedAt, now, MAX_AGE_MS))
    block("commission", "STALE", "HB_CASH_QUOTE_STALE");
  else if (quote.quotedPrice != null && quote.quotedPrice !== listingPrice)
    block("commission", "CONFLICT", "HB_R3A_COMMISSION_PRICE_MISMATCH");

  const contract = policy.contract;
  const pricing = campaignSource(listing, now);
  const campaign = campaignEvidence(
    listingPrice,
    pricing,
    uniqueProfile(contract?.pricingBaseEvidence, scope),
    scope,
    now,
  );
  if (campaign.state !== "VERIFIED")
    block("campaign", campaign.state, "HB_CASH_CAMPAIGN_BASE_UNVERIFIED");
  const expense = uniqueProfile(contract?.expenseEvidence, scope);
  const expenseValid =
    expense?.source === "HB_REVIEWED_EXPENSE_PROFILE" &&
    exact(expense.revision) &&
    expense.otherCostsKnown === true &&
    amount(expense.otherVerifiedCosts) !== null &&
    fresh(expense.checkedAt, now, DAY_MS);
  if (!expenseValid) block("expenses", "UNKNOWN", "HB_CASH_EXPENSE_UNVERIFIED");
  const suppliers = supplierEvidence(
    batch.mappings,
    contract?.supplierAvailabilityEvidence,
    scope,
    now,
  );
  if (suppliers.some((source) => !source.offerExpiresAt))
    block("supplierPrice", "STALE", "HB_R3A_SUPPLIER_PRICE_STALE");
  let cost;
  try {
    cost = floor.verifyCost(product, { ...batch, open: [] }, null, {
      verifyCommission: () => null,
      requireSupplierAvailability: false,
    });
  } catch (error) {
    if (!error.code) throw error;
    block(
      "cost",
      error.code.endsWith("_STALE")
        ? "STALE"
        : /MISMATCH|CHANGED/.test(error.code)
          ? "CONFLICT"
          : "UNKNOWN",
      error.code,
    );
  }
  let snapshot, minimum, contribution, currentCommission;
  const money = cost &&
    expenseValid && {
      productCost: cost.cost,
      shippingCost: amount(product.calculated_shipping_cost),
      packagingCost: amount(product.packaging_cost),
      serviceFee: amount(product.service_fee),
      otherVerifiedCosts: Number(expense.otherVerifiedCosts),
    };
  if (validQuote && listingPrice !== null && money) {
    try {
      snapshot = cashSnapshot({
        product,
        quote,
        configuredMerchantId: scope.merchantId,
        contract,
        base: {
          source: "PROVIDER_OWN_LISTING",
          ...scope,
          amount: listingPrice,
          checkedAt: listingCheckedAt,
        },
        money: { ...money, buyerRevenue: listingPrice, hbFundedDiscount: 0 },
        now,
      });
    } catch (error) {
      if (!error.code) throw error;
      block(
        "commissionContract",
        /CONFLICT|CHANGED|MISMATCH/.test(error.code)
          ? "CONFLICT"
          : error.code.endsWith("_STALE")
            ? "STALE"
            : "UNKNOWN",
        error.code,
      );
    }
  } else if (!contract)
    block("commissionContract", "UNKNOWN", "HB_CASH_CONTRACT_UNVERIFIED");
  const targetProfit = Math.max(
    Number(product.target_profit ?? 0),
    Number(product.settings?.minimum_profit_tl ?? 0),
  );
  if (!blockers.length) {
    const original = snapshot.evidence.commission;
    // The authenticated observation is pre-discount. Seller funding changes
    // both revenue and taxable base, but never the immutable listing snapshot.
    const base =
      minor(campaign.buyerRevenue) + minor(campaign.hbFundedDiscount);
    currentCommission = commissionCash({
      ...original,
      commissionBase: Number(base) / 100,
      skuRate: original.originalSkuRate,
    });
    contribution = cashContribution({
      ...money,
      commission: currentCommission,
      buyerRevenue: campaign.buyerRevenue,
      hbFundedDiscount: campaign.hbFundedDiscount,
    });
    if (campaign.sellerFundedDiscount === 0) {
      try {
        minimum = cashFloorScenario({
          money: { ...money, commissionRate: quote.rate, targetProfit },
          minimum: Number(product.settings?.minimum_price ?? 0),
          current: 0,
          desi: cost.desi,
          carrier: batch.carrier,
          barems: batch.barems,
          rates: batch.rates,
          commissionBaseRule: contract.commissionBase,
          vatBasis: contract.rateBasis,
          vatRate: contract.vatEvidence.rate,
          roundingProfile: contract.roundingProfile,
        });
        if (quote.quotedPrice != null && minimum.price !== quote.quotedPrice) {
          minimum = null;
          block("minimum", "UNKNOWN", "HB_R3A_TARGET_COMMISSION_UNVERIFIED");
        }
      } catch (error) {
        if (!error.code) throw error;
        block("minimum", "UNKNOWN", error.code);
      }
    } else block("minimum", "UNKNOWN", "HB_R3A_TARGET_CAMPAIGN_UNVERIFIED");
  }
  const coverage = {
    listing:
      listingPrice === null
        ? null
        : {
            source: "HEPSIBURADA_LISTING_API",
            price: listingPrice,
            checkedAt: listingCheckedAt,
            expiresAt: iso(Date.parse(listingCheckedAt) + MAX_AGE_MS),
          },
    commission: validQuote
      ? { ...quote, expiresAt: iso(Date.parse(quote.checkedAt) + MAX_AGE_MS) }
      : null,
    contract: snapshot?.evidence.contract ?? null,
    commissionCash: snapshot?.evidence.commission ?? null,
    advantage: "UNKNOWN",
    campaignObservation: pricing,
    campaign,
    suppliers,
    cost: cost && {
      source: "ERP_CANONICAL_RECIPE",
      amount: cost.cost,
      desi: cost.desi,
      shipping: money?.shippingCost ?? amount(product.calculated_shipping_cost),
      carrier: batch.carrier,
      shippingSource: "ERP_SHIPPING_TARIFF",
      packaging: amount(product.packaging_cost),
      packagingRuleId: cost.expense.rule_id,
      serviceFee: amount(product.service_fee),
      targetProfit,
    },
    expense: expenseValid
      ? {
          source: expense.source,
          checkedAt: expense.checkedAt,
          revision: expense.revision,
          otherVerifiedCosts: Number(expense.otherVerifiedCosts),
          expiresAt: iso(Date.parse(expense.checkedAt) + DAY_MS),
        }
      : null,
  };
  const state =
    ["CONFLICT", "STALE", "UNKNOWN"].find((s) =>
      blockers.some((b) => b.state === s),
    ) || "VERIFIED";
  const comparisonExpiry =
    contribution !== undefined
      ? iso(
          Math.min(
            Date.parse(coverage.listing.expiresAt),
            Date.parse(coverage.commission.expiresAt),
            Date.parse(coverage.campaign.expiresAt),
            Date.parse(coverage.expense.expiresAt),
            Date.parse(contract.validUntil),
            ...suppliers.map((supplier) => Date.parse(supplier.offerExpiresAt)),
          ),
        )
      : iso(now);
  // An unquoted target still blocks the full profile and cache. Only the
  // observed listing comparison has its own, bounded evidence lifetime.
  const expiresAt = state === "VERIFIED" ? comparisonExpiry : iso(now);
  const profile = {
    version: VERSION,
    state,
    identity: { marketplace: "HEPSIBURADA", ...scope },
    checkedAt: iso(now),
    expiresAt,
    policyRevision: policy.revision,
    localFingerprint,
    pricingAuthorized: false,
    currentPrice:
      contribution === undefined
        ? null
        : currentComparison({
            listing: listingPrice,
            campaign,
            costs: money,
            commission: currentCommission,
            expiresAt: comparisonExpiry,
            now,
          }),
    blockers,
    coverage,
    comparison:
      contribution === undefined
        ? null
        : {
            contribution,
            minimum: minimum?.price ?? null,
            minimumShipping: minimum?.shippingCost ?? null,
          },
  };
  return { ...profile, fingerprint: profileFingerprint(profile) };
}

module.exports = {
  profileFingerprint,
  VERSION,
  exact,
  hash,
  economicProfile,
  campaignEvidence,
};
