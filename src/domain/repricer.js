const {
  inspectTarget,
  gapFloor,
  safeLowerBand,
} = require("./candidate-economics");
const { shippingAt } = require("./shipping-policy");
const { createHash } = require("node:crypto");
const { parseNumber, roundMoney, parseBoolean } = require("../utils/numbers");
const { calculateNetProfit, calculateNetMargin } = require("./pricing");

const STRATEGY_FACTOR = {
  Temkinli: 0.75,
  Normal: 1,
  Agresif: 1.5,
  "Kâr Koru": 1,
  "Buybox Odaklı": 1.25,
  "Öğrenen Pilot": 1,
};

function visibleRankPrice(product, rank) {
  if (rank === 1) return parseNumber(product.buybox_price);
  if (rank === 2) return parseNumber(product.second_price);
  if (rank === 3) return parseNumber(product.third_price);
  return 0;
}

function rankPriceMatchesCurrent(product, rank, tolerance = 0.01) {
  const current = parseNumber(product.my_price);
  const rankPrice = visibleRankPrice(product, rank);
  return rankPrice > 0 && Math.abs(rankPrice - current) <= tolerance;
}

function clamp(value, minimum, maximum) {
  return Math.min(Math.max(value, minimum), maximum);
}

function recommendRankPrice({
  minimumPrice,
  competitorPrices = [],
  undercut = 0.1,
  fallbackPrice = 0,
}) {
  const minimum = Math.max(parseNumber(minimumPrice), 0);
  const cut = Math.max(parseNumber(undercut, 0.1), 0.01);
  const ranked = competitorPrices
    .slice(0, 3)
    .map((value) => parseNumber(value))
    .filter((value) => value > 0);
  for (let index = 0; index < ranked.length; index++) {
    const candidate = roundMoney(ranked[index] - cut);
    if (candidate >= minimum)
      return {
        status: "ECONOMIC_RANK_FOUND",
        targetRank: index + 1,
        proposedPrice: candidate,
        referencePrice: ranked[index],
        undercut: cut,
        reason: `${index + 1}. sıra minimum kâr korunarak hedeflenebilir`,
      };
  }
  if (ranked.length)
    return {
      status: "BUYBOX_TARGET_NOT_ECONOMIC",
      targetRank: null,
      proposedPrice: roundMoney(Math.max(minimum, parseNumber(fallbackPrice))),
      referencePrice: null,
      undercut: cut,
      reason: "Bilinen ilk üç sıra minimum fiyatın altında",
    };
  return {
    status: "MARKET_DATA_MISSING",
    targetRank: null,
    proposedPrice: roundMoney(Math.max(minimum, parseNumber(fallbackPrice))),
    referencePrice: null,
    undercut: cut,
    reason: "Buybox verisi yok; minimum fiyat ve referans fiyat kullanıldı",
  };
}

function effectiveIncreaseLimit(settings) {
  if (parseBoolean(settings.unlimited_increase)) return Infinity;
  const configured = Math.max(parseNumber(settings.max_increase_tl, 10), 0);
  const learned = parseNumber(settings.learned_max_increase_tl);
  const ceiling = configured === 0 ? Infinity : configured;
  return learned > 0 ? Math.min(ceiling, learned) : ceiling;
}

function applyStepLimits(current, target, settings) {
  if (current <= 0 || target === current) return target;
  const singlePct = Math.max(
    parseNumber(
      settings.max_single_change_pct,
      parseNumber(settings.max_daily_change_pct, 15),
    ),
    0,
  );
  if (singlePct <= 0)
    return target > current
      ? Math.min(target, current + effectiveIncreaseLimit(settings))
      : target;
  const lower = current * (1 - singlePct / 100);
  const upper = current * (1 + singlePct / 100);
  if (target < current) return Math.max(target, lower);
  if (parseBoolean(settings.unlimited_increase)) return target;
  return Math.min(target, upper, current + effectiveIncreaseLimit(settings));
}

function controlledIncreaseProbe(current, ceiling, settings = {}) {
  const available = Math.max(roundMoney(ceiling - current), 0);
  if (available <= 0) return current;
  // A price increase can lose Buybox because coupon, score and delivery
  // advantages are not fully visible in the price feed. Probe the available
  // gap in small, repeatable steps instead of jumping directly to its edge.
  const learned = parseNumber(settings.learned_max_increase_tl);
  const defaultStep = clamp(available * 0.2, 5, 20);
  const configuredPct = parseNumber(settings.max_single_change_pct);
  const reversibleLimit =
    configuredPct > 0 ? (current * configuredPct) / 100 : available;
  const step = Math.min(
    learned > 0 ? Math.min(defaultStep, learned) : defaultStep,
    reversibleLimit,
  );
  return roundMoney(Math.min(current + step, ceiling));
}

function proposePrice(product, settings = {}) {
  const current = parseNumber(product.my_price);
  const scalarMinimum = Math.max(
    parseNumber(product.min_price),
    parseNumber(settings.minimum_price),
  );
  const gap = gapFloor(product, settings, scalarMinimum);
  const minimum = gap || scalarMinimum;
  const maximum =
    parseNumber(settings.maximum_price, Number.MAX_SAFE_INTEGER) ||
    Number.MAX_SAFE_INTEGER;
  const baseCut = Math.max(
    parseNumber(settings.price_cut_tl, 0.1),
    parseNumber(settings.learned_price_cut_tl),
  );
  const rank = parseNumber(product.rank, 0);
  const strategy = settings.strategy || "Normal";
  const factor = STRATEGY_FACTOR[strategy] || 1;
  const minCut = Math.max(parseNumber(settings.min_undercut_tl, 0.1), 0.01);
  const maxCut = Math.max(parseNumber(settings.max_undercut_tl, 75), minCut);
  const cut = clamp(baseCut * factor, minCut, maxCut);
  let proposed = current;
  let targetRank = rank || null;
  let reason = "Fiyat korunuyor";
  let limitedBy = null;
  let effectiveCut = cut;
  let blockerCode = null;

  if (gap === 0) {
    reason = "Geçerli üst sınır ve katkı hedefiyle güvenli fiyat bulunamadı";
    blockerCode = "NO_SAFE_PRICE";
  } else if (minimum > 0 && current < minimum) {
    proposed = minimum;
    reason = "Minimum fiyata güvenli toparlama";
  } else if (strategy !== "Manuel" && strategy !== "Sadece İzle" && rank > 0) {
    const firstRankToTry = strategy === "Kâr Koru" ? rank : 1;
    const bestKnownRank = Math.min(rank, 3);
    let upperRankBlocked = false;
    let found = false;
    for (
      let candidateRank = firstRankToTry;
      candidateRank <= bestKnownRank;
      candidateRank++
    ) {
      if (candidateRank === rank) {
        const nextRankPrice = visibleRankPrice(product, rank + 1);
        // Price-cut is a downward buybox-acquisition setting. When we already
        // own the current rank, maximize profit by moving just below the next
        // visible price instead of applying a potentially stale large cut.
        const currentRankMaximum =
          nextRankPrice > 0 ? roundMoney(nextRankPrice - minCut) : 0;
        if (currentRankMaximum > current) {
          proposed = controlledIncreaseProbe(
            current,
            currentRankMaximum,
            settings,
          );
          effectiveCut = minCut;
          reason = upperRankBlocked
            ? `${rank}. sırada kontrollü kâr artışı yoklaması`
            : "Buybox korunarak kontrollü kâr artışı yoklaması";
          limitedBy = "BUYBOX_KAR_YOKLAMASI";
        } else if (upperRankBlocked) {
          reason = "Üst sıra minimum fiyatın altında; mevcut sıra korunuyor";
          blockerCode = "BUYBOX_MIN_PRICE_LIMIT";
        }
        targetRank = rank;
        found = true;
        break;
      }
      const visiblePrice = visibleRankPrice(product, candidateRank);
      if (visiblePrice <= 0) continue;
      let target = roundMoney(visiblePrice - cut);
      const currentRankPrice = visibleRankPrice(product, rank);
      const listedAtCurrentRank =
        currentRankPrice > 0 && Math.abs(currentRankPrice - current) < 0.01;
      const rankPriceInconsistent =
        candidateRank === 1 &&
        rank > 1 &&
        current < visiblePrice &&
        !listedAtCurrentRank;
      if (rankPriceInconsistent) {
        proposed = current;
        targetRank = rank;
        reason = `${rank}. sıra fiyatı mevcut fiyatla tutarsız; current ${roundMoney(
          current,
        )} TL buybox ${roundMoney(
          visiblePrice,
        )} TL altında ama görünen sıra fiyatı ${roundMoney(
          currentRankPrice,
        )} TL`;
        blockerCode = "RANK_PRICE_INCONSISTENT";
        found = true;
        break;
      }
      if (candidateRank === 1 && target >= current) {
        target = roundMoney(Math.max(minimum || 0, current - cut));
        if (target >= current) continue;
        proposed = target;
        targetRank = candidateRank;
        reason = listedAtCurrentRank
          ? `${candidateRank}. sıra için görünmeyen avantaj ihtimaline karşı kontrollü ek fiyat kırma`
          : `${candidateRank}. sıra için mevcut fiyattan kontrollü ek fiyat kırma`;
        found = true;
        break;
      }
      if (minimum > 0 && target < minimum) {
        if (
          candidateRank === 1 &&
          listedAtCurrentRank &&
          minimum < current &&
          visiblePrice > minimum
        ) {
          proposed = minimum;
          targetRank = candidateRank;
          reason =
            "Öğrenilmiş fiyat kırma minimumun altında; güvenli minimum fiyat hedefleniyor";
          limitedBy = "BUYBOX_MIN_PRICE_FALLBACK";
          found = true;
          break;
        }
        upperRankBlocked = true;
        continue;
      }
      proposed = target;
      targetRank = candidateRank;
      reason = `${candidateRank}. sıraya kontrollü geçiş`;
      found = true;
      break;
    }
    if (!found && upperRankBlocked) {
      reason = "Bilinen üst sıralar minimum fiyatın altında";
      blockerCode = "BUYBOX_MIN_PRICE_LIMIT";
    }
  }

  if (strategy === "Manuel" || strategy === "Sadece İzle") {
    proposed = current;
    targetRank = rank || null;
  }
  proposed = Math.min(Math.max(proposed, 0), maximum);
  const beforeStepLimit = proposed;
  proposed = applyStepLimits(current, proposed, settings);
  if (roundMoney(beforeStepLimit) !== roundMoney(proposed)) {
    limitedBy = proposed > current ? "KADEMELI_ARTIS" : "KADEMELI_DUSUS";
    reason = `${reason}; tek işlem değişim adımı uygulandı`;
  }
  if (!(current < minimum && proposed > current))
    proposed = Math.max(proposed, minimum || 0);
  proposed = roundMoney(Math.min(proposed, maximum));

  if (gap === 0 || (gap !== null && proposed < current)) {
    proposed = current;
    blockerCode = "NO_SAFE_PRICE";
  }
  const action =
    proposed < current
      ? "FIYAT_DUSUR"
      : proposed > current
        ? current < minimum
          ? "MIN_FIYATA_TOPARLA"
          : "FIYAT_ARTIR"
        : "KORU";
  const moneyInput = {
    salePrice: proposed,
    marketplace: product.marketplace,
    commissionRate: product.commission_rate,
    commissionModel: product.hb_cash_commission,
    otherVerifiedCosts: product.hb_cash_other_costs,
    productCost: product.calculated_product_cost,
    shippingCost: shippingAt(product, proposed),
    packagingCost: product.packaging_cost,
    serviceFee: product.service_fee,
  };

  return {
    action,
    currentPrice: current,
    oldPrice: current,
    proposedPrice: proposed,
    minPrice: minimum,
    ...(gap !== null
      ? { unsafeInterval: true, absoluteMinimum: scalarMinimum }
      : {}),
    maxPrice: maximum === Number.MAX_SAFE_INTEGER ? null : maximum,
    buyboxPrice: parseNumber(product.buybox_price),
    secondPrice: parseNumber(product.second_price),
    thirdPrice: parseNumber(product.third_price),
    rank,
    targetRank,
    baseUndercut: parseNumber(settings.price_cut_tl, 0.1),
    learnedUndercut: parseNumber(settings.learned_price_cut_tl),
    effectiveUndercut: effectiveCut,
    effectiveMaxIncrease: effectiveIncreaseLimit(settings),
    expectedProfit: calculateNetProfit(moneyInput),
    expectedMargin: calculateNetMargin(moneyInput),
    difference: roundMoney(proposed - current),
    reason,
    humanReadableReason: reason,
    strategy,
    strategyFactor: factor,
    limitedBy,
    blockerCode,
    confidence: parseNumber(settings.confidence_score, 0),
    expiresAt: new Date(Date.now() + 15 * 60000).toISOString(),
  };
}

// An absent competitor cannot authorize a competitive move. Only the exact
// current floor can be decided from the seller's own listing and costs.
function buyboxState(product, global) {
  const age = Date.now() - Date.parse(product.buybox_updated_at);
  const missing =
    parseNumber(product.buybox_price) <= 0 || parseNumber(product.rank) <= 0;
  const stale =
    !Number.isFinite(age) ||
    age < 0 ||
    age > parseNumber(global.buyboxMaxAgeMinutes, 20) * 60000;
  return { missing, stale };
}

function ownFloorEvidence(product, settings, proposal, minimum) {
  const current = parseNumber(product.my_price);
  const validExpense = (v) => parseNumber(v, -1) >= 0;
  if (
    settings.mode !== "AUTOMATIC" ||
    !parseBoolean(product.auto_update) ||
    !parseBoolean(settings.auto_update) ||
    !parseBoolean(product.data_complete) ||
    parseBoolean(product.archived) ||
    !product.barcode ||
    !["TRENDYOL", "HEPSIBURADA"].includes(product.marketplace) ||
    (product.marketplace === "HEPSIBURADA" &&
      !(product.hb_sku || product.marketplace_product_id)) ||
    proposal.action !== "MIN_FIYATA_TOPARLA" ||
    !(current > 0 && current < minimum && minimum === proposal.proposedPrice) ||
    !(
      product.min_price > 0 &&
      product.calculated_product_cost > 0 &&
      product.desi > 0 &&
      product.calculated_shipping_cost > 0 &&
      product.commission_rate > 0 &&
      product.commission_rate *
        (product.marketplace === "HEPSIBURADA" ? 1.2 : 1) <
        100
    ) ||
    ![product.packaging_cost, product.service_fee, product.target_profit].every(
      validExpense,
    ) ||
    !(
      proposal.expectedProfit >=
      Math.max(+product.target_profit, parseNumber(settings.minimum_profit_tl))
    )
  )
    return null;
  return createHash("sha256")
    .update(
      JSON.stringify([
        product.marketplace,
        product.barcode,
        product.merchant_sku,
        product.hb_sku || product.marketplace_product_id,
        current,
        minimum,
        +product.min_price,
        +product.calculated_product_cost,
        +product.calculated_shipping_cost,
        +product.desi,
        +product.packaging_cost,
        +product.service_fee,
        +product.commission_rate,
        +product.target_profit,
        Math.max(
          +product.target_profit,
          parseNumber(settings.minimum_profit_tl),
        ),
        proposal.expectedProfit,
      ]),
    )
    .digest("hex");
}

function safetyCheck(context) {
  const { product, settings = {}, global = {}, proposal, today = {} } = context;
  const manual = parseBoolean(context.manual);
  const automaticRecovery = parseBoolean(context.automaticRecovery);
  const failures = [];
  const current = parseNumber(product.my_price);
  const proposed = parseNumber(proposal.proposedPrice);
  const rank = parseNumber(product.rank);
  const scalarMinimum = Math.max(
    parseNumber(product.min_price),
    parseNumber(settings.minimum_price),
  );
  const economic = inspectTarget(product, settings, proposed);
  const locked = context.lockedAction;
  const entered = locked
    ? ["MANUAL", "MANUAL_EDIT"].includes(locked.source) &&
      !locked.reverts_action_id &&
      !locked.safety_checks?.independent &&
      !locked.safety_checks?.ownFloor
    : context.manualPriceEntry === true;
  const manualDiscount =
    manual &&
    !automaticRecovery &&
    entered &&
    safeLowerBand(product, proposed, economic);
  // The upward recovery bound belongs to automation. A human target still
  // needs its own shipping, profit, scalar price floor and all other checks.
  const gap = manualDiscount
    ? null
    : gapFloor(product, settings, scalarMinimum);
  const minimum = gap || scalarMinimum;
  const recovery = current < minimum && proposed > current;
  if (economic) {
    if (gap === 0 || (gap !== null && proposed < current))
      failures.push("NO_SAFE_PRICE");
    for (const code of economic.failures) failures.push(code);
    const saved = context.lockedAction?.safety_checks?.economicFingerprint;
    if (context.lockedAction && saved !== economic.fingerprint)
      failures.push("STALE_PREVIEW");
  }
  const productMaxSingle = parseNumber(
    settings.max_single_change_pct,
    parseNumber(global.maxChangePct, Infinity),
  );
  const maxSingleChangePct = productMaxSingle > 0 ? productMaxSingle : Infinity;
  const changePct =
    current > 0 ? (Math.abs(proposed - current) / current) * 100 : 100;
  const dayStartPrice = parseNumber(today.dayStartPrice, current);
  const dailyNetChangePct =
    dayStartPrice > 0
      ? (Math.abs(proposed - dayStartPrice) / dayStartPrice) * 100
      : changePct;
  const { missing, stale } = buyboxState(product, global);
  const bound = context.lockedAction?.safety_checks?.ownFloor;
  const ownFloor =
    (bound || (context.allowOwnFloor && (missing || stale))) &&
    !manual &&
    !automaticRecovery
      ? ownFloorEvidence(product, settings, proposal, minimum)
      : null;
  // A locked increase must not inherit the partial-step recovery exemption
  // just because the minimum rose after approval. Require a fresh decision.
  if (
    locked &&
    ((!manual && !automaticRecovery && !bound && !ownFloor) ||
      proposed < minimum) &&
    (recovery || locked.action === "MIN_FIYATA_TOPARLA") &&
    (!recovery ||
      locked.action !== "MIN_FIYATA_TOPARLA" ||
      parseNumber(locked.min_price) !== minimum)
  )
    failures.push("STALE_PREVIEW");
  // Never upgrade an earlier competitive or edited approval into a floor exception.
  if (
    context.lockedAction &&
    (bound || ownFloor) &&
    (context.lockedAction.action !== "MIN_FIYATA_TOPARLA" || bound !== ownFloor)
  )
    failures.push("STALE_PREVIEW");

  if (!parseBoolean(product.is_active)) failures.push("PRODUCT_INACTIVE");
  if (!parseBoolean(product.on_sale)) failures.push("PRODUCT_NOT_ON_SALE");
  if (parseBoolean(product.locked)) failures.push("PRODUCT_LOCKED");
  if (parseNumber(product.stock_quantity) <= 0) failures.push("OUT_OF_STOCK");
  if (!parseBoolean(product.data_complete)) failures.push("COST_INCOMPLETE");
  if (parseNumber(product.commission_rate) <= 0)
    failures.push("COMMISSION_MISSING");
  if (minimum <= 0) failures.push("MIN_PRICE_MISSING");
  if (proposed < minimum && !recovery) failures.push("BELOW_MIN_PRICE");
  if (current <= 0 || !Number.isFinite(current))
    failures.push("CURRENT_PRICE_INVALID");
  if (!(proposed > 0 && Number.isFinite(proposed)))
    failures.push("TARGET_PRICE_INVALID");
  if (missing && !ownFloor) failures.push("BUYBOX_MISSING");
  if (stale && !ownFloor) failures.push("BUYBOX_STALE");
  if (proposed < current && changePct > maxSingleChangePct)
    failures.push("SINGLE_CHANGE_LIMIT");
  const maxDailyDecreasePct = parseNumber(global.maxDailyDecreasePct, 0);
  const automaticDayStart =
    parseNumber(today.automaticDayStartPrice, current) || current;
  if (
    !manual &&
    proposed < current &&
    maxDailyDecreasePct > 0 &&
    proposed + 1e-8 < automaticDayStart * (1 - maxDailyDecreasePct / 100)
  )
    failures.push("DAILY_CHANGE_LIMIT");
  const dailyCap = parseNumber(settings.daily_action_limit, 3);
  if (!Number.isInteger(dailyCap) || dailyCap < 0)
    failures.push("INVALID_DAILY_LIMIT");
  if (
    !automaticRecovery &&
    dailyCap > 0 &&
    parseNumber(today.actionCount) >= dailyCap
  )
    failures.push("DAILY_ACTION_LIMIT");
  if (parseBoolean(settings.blacklisted)) failures.push("BLACKLISTED");
  const autoUpdate =
    settings.auto_update === undefined
      ? product.auto_update
      : settings.auto_update;
  if (!manual && settings.mode === "MANUAL")
    failures.push("AUTO_UPDATE_DISABLED");
  if (!manual && !parseBoolean(autoUpdate))
    failures.push("AUTO_UPDATE_DISABLED");
  if (!manual && !parseBoolean(global.repricerEnabled))
    failures.push("GLOBAL_REPRICER_DISABLED");
  if (parseBoolean(global.dryRun)) failures.push("DRY_RUN");
  const targetRank = parseNumber(proposal.targetRank);
  const buyboxAcquisitionAttempt =
    rank > 1 &&
    targetRank > 0 &&
    targetRank < rank &&
    proposed < current &&
    proposed >= minimum;
  const delta = Math.abs(proposed - current);
  const hasRealChange = delta >= parseNumber(global.platformMinChangeTl, 0.01);
  const controlledProfitProbe =
    proposal.limitedBy === "BUYBOX_KAR_YOKLAMASI" &&
    rank === 1 &&
    proposed > current &&
    targetRank === rank &&
    delta >= 1;
  if (
    proposal.blockerCode &&
    !(manualDiscount && proposal.blockerCode === "NO_SAFE_PRICE")
  )
    failures.push(proposal.blockerCode);
  if (
    hasRealChange &&
    !recovery &&
    !controlledProfitProbe &&
    !buyboxAcquisitionAttempt &&
    delta < parseNumber(global.minChangeTl, 5)
  )
    failures.push("CHANGE_TOO_SMALL");
  if (
    !manualDiscount &&
    parseNumber(product.calculated_net_profit) < 0 &&
    proposed < current
  )
    failures.push("LOSS_MAKING_DECREASE");
  if (parseNumber(proposal.expectedProfit) < 0 && !recovery)
    failures.push("EXPECTED_LOSS");
  if (
    !parseBoolean(settings.unlimited_increase) &&
    proposed > current &&
    proposed - current > effectiveIncreaseLimit(settings) + 0.009
  )
    failures.push("MAX_INCREASE_LIMIT");
  if (
    parseNumber(settings.minimum_profit_tl) > 0 &&
    parseNumber(proposal.expectedProfit) <
      parseNumber(settings.minimum_profit_tl) &&
    !recovery
  )
    failures.push("MIN_PROFIT_TL_VIOLATION");
  const costBase =
    parseNumber(product.calculated_product_cost) +
    parseNumber(shippingAt(product, proposed)) +
    parseNumber(product.packaging_cost) +
    parseNumber(product.service_fee);
  const expectedProfitPct =
    costBase > 0 ? (parseNumber(proposal.expectedProfit) / costBase) * 100 : 0;
  if (
    parseNumber(settings.minimum_profit_pct) > 0 &&
    expectedProfitPct < parseNumber(settings.minimum_profit_pct) &&
    (!recovery || ownFloor)
  )
    failures.push("MIN_PROFIT_PCT_VIOLATION");
  if (
    parseNumber(settings.minimum_margin_pct) > 0 &&
    parseNumber(proposal.expectedMargin) <
      parseNumber(settings.minimum_margin_pct)
  )
    failures.push("MIN_MARGIN_VIOLATION");
  if (
    parseNumber(settings.maximum_price) > 0 &&
    proposed > parseNumber(settings.maximum_price)
  )
    failures.push("ABOVE_MAX_PRICE");
  if (current < minimum && proposed < current)
    failures.push("BELOW_MIN_DECREASE");
  const cooldownMs =
    parseNumber(settings.min_change_interval_minutes, 30) * 60000;
  if (
    !automaticRecovery &&
    product.last_price_change_at &&
    Date.now() - new Date(product.last_price_change_at).getTime() < cooldownMs
  ) {
    failures.push("COOLDOWN_ACTIVE");
  }
  return {
    ...(ownFloor ? { ownFloor } : {}),
    safe: failures.length === 0,
    failures: [...new Set(failures)],
    ...(economic
      ? {
          economicFingerprint: economic.fingerprint,
          targetShipping: economic.shipping,
        }
      : {}),
    changePct: roundMoney(changePct),
    dailyNetChangePct: roundMoney(dailyNetChangePct),
    expectedProfitPct: roundMoney(expectedProfitPct),
    recovery,
    manual,
  };
}

module.exports = {
  buyboxState,
  proposePrice,
  safetyCheck,
  visibleRankPrice,
  effectiveIncreaseLimit,
  controlledIncreaseProbe,
  recommendRankPrice,
};
