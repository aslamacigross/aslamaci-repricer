const { shippingAt } = require("../domain/shipping-policy");
const { tariffSQL } = require("../domain/candidate-economics");
const { blockedGratisCostSql } = require("../domain/gratis-purchasing");
const { HepsiburadaPilotPolicy } = require("../domain/hepsiburada-pilot");
const crypto = require("crypto");
const {
  proposePrice,
  safetyCheck,
  buyboxState,
} = require("../domain/repricer");
const { calculateNetProfit, calculateNetMargin } = require("../domain/pricing");
const { roundMoney, parseBoolean } = require("../utils/numbers");
const { env } = require("../config/env");
const { AppError } = require("../utils/errors");

class RepricerService {
  constructor({
    db,
    actions,
    settings,
    hbFloorRecovery,
    hbCashEconomy = null,
  }) {
    this.db = db;
    this.actions = actions;
    this.settings = settings;
    this.hbCashEconomy = hbCashEconomy;
    this.hbFloorRecovery = hbFloorRecovery;
    this.hbPilot = hbFloorRecovery?.pilot || new HepsiburadaPilotPolicy();
  }

  async globalSettings(queryable = this.db) {
    const stored = await this.settings.getAll(queryable);
    return {
      dryRun: stored.global_dry_run ?? env.dryRun,
      repricerEnabled: stored.global_repricer_enabled ?? env.repricerEnabled,
      maxChangePct:
        stored.global_max_price_change_pct ?? env.globalMaxPriceChangePct,
      maxDailyDecreasePct:
        stored.global_max_daily_decrease_pct ??
        env.globalMaxDailyDecreasePct ??
        0,
      unlimitedIncrease: stored.global_unlimited_increase ?? true,
      minChangeTl: env.minPriceChangeTl,
      buyboxMaxAgeMinutes:
        stored.buybox_max_age_minutes ?? env.buyboxMaxAgeMinutes,
      defaultMaxIncrease:
        stored.default_max_increase_tl ?? env.defaultMaxIncrease,
      defaultPriceCut: stored.default_price_cut_tl ?? 0.1,
      defaultTargetProfit:
        stored.default_target_profit ?? env.defaultTargetProfit,
    };
  }

  ensureSupportedMarketplace(marketplace) {
    const normalized = String(marketplace || "TRENDYOL").toUpperCase();
    if (!["TRENDYOL", "HEPSIBURADA"].includes(normalized))
      throw new AppError(
        `${normalized} repricer bağlantısı desteklenmiyor`,
        409,
        "MARKETPLACE_NOT_SUPPORTED",
      );
    return normalized;
  }

  async candidates(barcode, marketplace = "TRENDYOL", queryable = this.db) {
    const normalizedMarketplace = this.ensureSupportedMarketplace(marketplace);
    const params = [normalizedMarketplace];
    let filter = "AND COALESCE(ps.auto_update,p.auto_update,FALSE)=TRUE";
    if (Array.isArray(barcode) && barcode.length) {
      params.push(barcode);
      filter = "AND p.barcode=ANY($2::text[])";
    } else if (barcode) {
      params.push(barcode);
      filter = "AND p.barcode=$2";
    }
    return (
      await queryable.query(
        `SELECT p.*, ${tariffSQL}, (p.data_complete AND NOT ${blockedGratisCostSql("p")}) AS data_complete,row_to_json(ps) AS cash_settings,
      COALESCE(ps.strategy,'Manuel') strategy,
      ps.price_cut_tl,ps.max_increase_tl,ps.max_single_change_pct,ps.max_daily_change_pct,
      ps.minimum_profit_tl,
      COALESCE(ps.minimum_profit_pct,0)minimum_profit_pct,
      COALESCE(ps.minimum_margin_pct,0)minimum_margin_pct,ps.minimum_price,ps.maximum_price,
      COALESCE(ps.min_undercut_tl,0.1)min_undercut_tl,COALESCE(ps.max_undercut_tl,75)max_undercut_tl,
      COALESCE(ps.min_change_interval_minutes,30)min_change_interval_minutes,COALESCE(ps.daily_action_limit,3)daily_action_limit,
      COALESCE(ps.buybox_max_age_minutes,20)buybox_max_age_minutes,COALESCE(ps.blacklisted,FALSE)blacklisted,
      COALESCE(ps.auto_update,p.auto_update,FALSE)setting_auto_update,COALESCE(ps.mode,'MANUAL')mode,
      COALESCE(ps.unlimited_increase,TRUE) unlimited_increase,
      COALESCE(rl.learned_price_cut_tl,0)learned_price_cut_tl,
      rl.learned_max_increase_tl,COALESCE(rl.confidence_score,0)confidence_score,
      COALESCE(rl.paused,FALSE)learning_paused
      FROM products p LEFT JOIN product_settings ps ON ps.marketplace=p.marketplace AND ps.barcode=p.barcode
      LEFT JOIN repricer_learning rl ON rl.marketplace=p.marketplace AND rl.barcode=p.barcode
      WHERE p.marketplace=$1 ${filter} ORDER BY p.product_name`,
        params,
      )
    ).rows;
  }

  async preview(
    barcode,
    marketplace = "TRENDYOL",
    queryable = this.db,
    { showExecutionBlockers = false } = {},
  ) {
    if (Array.isArray(barcode) && barcode.length === 0) return [];
    const normalizedMarketplace = this.ensureSupportedMarketplace(marketplace);
    const global = await this.globalSettings(queryable);
    const products = await this.candidates(
      barcode,
      normalizedMarketplace,
      queryable,
    );
    const floorBatches = new Map();
    if (
      this.hbFloorRecovery?.enabled &&
      normalizedMarketplace === "HEPSIBURADA"
    ) {
      const eligible = products.filter((p) =>
        this.hbFloorRecovery.eligible(p, {
          ...p,
          auto_update: p.setting_auto_update,
        }),
      );
      for (let offset = 0; offset < eligible.length; offset += 200) {
        const chunk = eligible.slice(offset, offset + 200);
        try {
          const batch = await this.hbFloorRecovery.loadBatch(chunk, queryable);
          for (const p of chunk) floorBatches.set(p.barcode, batch);
        } catch (error) {
          for (const p of chunk) floorBatches.set(p.barcode, { error });
        }
      }
    }
    const stats =
      products.length > 1 && this.actions.todayStatsForBarcodes
        ? await this.actions.todayStatsForBarcodes(
            products.map((p) => p.barcode),
            normalizedMarketplace,
            queryable,
          )
        : null;
    const results = [];
    for (let product of products) {
      let cashError;
      if (this.hbCashEconomy) {
        try {
          product = await this.hbCashEconomy.prepare(product, { queryable });
        } catch (error) {
          cashError = error.code || "HB_CASH_EVIDENCE_UNAVAILABLE";
          product = { ...product, data_complete: false };
        }
      }
      const settings = {
        ...product,
        price_cut_tl: product.price_cut_tl ?? global.defaultPriceCut,
        max_increase_tl: product.max_increase_tl ?? global.defaultMaxIncrease,
        max_single_change_pct:
          product.max_single_change_pct ?? global.maxChangePct,
        max_daily_change_pct:
          product.max_daily_change_pct ?? global.maxChangePct,
        minimum_profit_tl:
          product.minimum_profit_tl ??
          product.target_profit ??
          global.defaultTargetProfit,
        auto_update: product.setting_auto_update,
        // The global unlimited switch is a safety-wide override. A legacy
        // product-level cap must not silently turn an unlimited pilot into KORU.
        unlimited_increase:
          parseBoolean(global.unlimitedIncrease) ||
          parseBoolean(product.unlimited_increase),
      };
      const { missing, stale } = buyboxState(product, global);
      let proposal = proposePrice(
        missing || stale ? { ...product, rank: null } : product,
        settings,
      );
      const today = stats
        ? stats.get(product.barcode)
        : await this.actions.todayStats(
            product.barcode,
            normalizedMarketplace,
            queryable,
          );
      let safety = safetyCheck({
        // The separate HB pilot and CASH flows retain their own verification.
        allowOwnFloor:
          normalizedMarketplace === "TRENDYOL" ||
          (!this.hbFloorRecovery?.enabled &&
            (this.hbCashEconomy?.policy?.().mode ?? "OFF") === "OFF"),
        product,
        settings,
        global,
        proposal,
        today: {
          actionCount: today.action_count,
          dayStartPrice: today.day_start_price,
          automaticDayStartPrice: today.automatic_day_start_price,
        },
      });
      if (floorBatches.has(product.barcode)) {
        const batch = floorBatches.get(product.barcode);
        if (batch.error)
          safety = {
            ...safety,
            safe: false,
            failures: [
              ...new Set([...safety.failures, "HB_FLOOR_EVIDENCE_UNAVAILABLE"]),
            ],
          };
        else {
          const recovery = await this.hbFloorRecovery.evaluate({
            product,
            settings,
            global,
            proposal,
            today: {
              actionCount: today.action_count,
              dayStartPrice: today.day_start_price,
              automaticDayStartPrice: today.automatic_day_start_price,
            },
            batch,
          });
          if (recovery) ({ proposal, safety } = recovery);
        }
      }
      if (this.hbCashEconomy)
        proposal = this.hbCashEconomy.proposal(product, proposal);
      if (proposal.economicComparison)
        safety.hbCash = proposal.economicComparison;
      if (cashError)
        safety = {
          ...safety,
          safe: false,
          failures: [...new Set([...safety.failures, cashError])],
        };
      // Destination shipping can lower the actual contribution at any target.
      if (
        product.hb_cash_economics?.mode === "ENFORCE" &&
        proposal.expectedProfit <
          Math.max(
            Number(product.target_profit || 0),
            Number(settings.minimum_profit_tl || 0),
          )
      )
        safety = {
          ...safety,
          safe: false,
          failures: [
            ...new Set([...safety.failures, "MIN_PROFIT_TL_VIOLATION"]),
          ],
        };
      if (
        product.hb_cash_economics?.mode === "ENFORCE" &&
        (product.mode !== "AUTOMATIC" ||
          !parseBoolean(product.auto_update) ||
          !parseBoolean(product.setting_auto_update))
      )
        safety = {
          ...safety,
          safe: false,
          failures: [...new Set([...safety.failures, "HB_CASH_POLICY_DENIED"])],
        };
      let pilotCandidate = false;
      if (normalizedMarketplace === "HEPSIBURADA") {
        try {
          const proof = this.hbPilot.proof(product, {
            floor: Boolean(safety.hbFloorRecovery),
          });
          if (proof) {
            safety.hbPilot = proof;
            pilotCandidate = true;
          }
        } catch (error) {
          pilotCandidate = true;
          safety = {
            ...safety,
            safe: false,
            failures: [...new Set([...safety.failures, error.code])],
          };
        }
      }
      // Do not turn a missing current contribution into a zero, or show
      // a simulated profit calculated with an invalid cost as a real quote.
      const unknown = safety.failures.some((code) =>
        [
          "COST_INCOMPLETE",
          "CURRENT_PRICE_INVALID",
          "COMMISSION_MISSING",
          "TARIFF_CHANGED",
          "HB_CASH_EVIDENCE_UNAVAILABLE",
        ].includes(code),
      );
      results.push({
        ...proposal,
        ...(unknown || !(proposal.proposedPrice > 0)
          ? { expectedProfit: null, expectedMargin: null }
          : {}),
        ...(showExecutionBlockers &&
        proposal.action !== "KORU" &&
        product.mode !== "AUTOMATIC"
          ? { executionBlocker: "AUTOMATIC_MODE_REQUIRED" }
          : {}),
        ...(pilotCandidate ? { pilotCandidate: true } : {}),
        ...(floorBatches.has(product.barcode)
          ? { floorRecoveryCandidate: true }
          : {}),
        safetyChecks: safety,
        blockedReasons: safety.failures,
        barcode: product.barcode,
        productName: product.product_name,
        netProfitBefore:
          unknown ||
          product.calculated_net_profit == null ||
          !Number.isFinite(+product.calculated_net_profit)
            ? null
            : Number(product.calculated_net_profit),
      });
    }
    if (!showExecutionBlockers) return results;
    const open = await this.actions.findOpenForBarcodes(
      results.filter((row) => row.action !== "KORU").map((row) => row.barcode),
      normalizedMarketplace,
      queryable,
    );
    const openByBarcode = new Map(open.map((row) => [row.barcode, row]));
    return results.map(({ executionBlocker, ...row }) => {
      const openAction = openByBarcode.get(row.barcode);
      const blockedReasons = [...row.blockedReasons];
      if (executionBlocker) blockedReasons.push(executionBlocker);
      if (openAction) blockedReasons.push("OPEN_ACTION_EXISTS");
      return {
        ...row,
        blockedReasons,
        ...(openAction && {
          openAction: { id: String(openAction.id), status: openAction.status },
        }),
      };
    });
  }

  generationInput(preview, normalizedMarketplace, source, key) {
    return {
      marketplace: normalizedMarketplace,
      barcode: preview.barcode,
      product_name: preview.productName,
      old_price: preview.oldPrice,
      proposed_price: preview.proposedPrice,
      action: preview.action,
      strategy: preview.strategy,
      reason: preview.reason,
      status: "PENDING",
      source,
      idempotency_key: key,
      min_price: preview.minPrice,
      buybox_before: preview.buyboxPrice,
      rank_before: preview.rank,
      target_rank: preview.targetRank,
      second_price: preview.secondPrice,
      third_price: preview.thirdPrice,
      expected_profit: preview.expectedProfit,
      expected_margin: preview.expectedMargin,
      net_profit_before: preview.netProfitBefore,
      safety_checks: preview.safetyChecks,
      expires_at: preview.expiresAt,
    };
  }
  async generate({ barcode, source = "WEB", marketplace = "TRENDYOL" } = {}) {
    const normalizedMarketplace = this.ensureSupportedMarketplace(marketplace);
    const previews = await this.preview(barcode, normalizedMarketplace);
    const created = [];
    const errors = [];
    const skipped = [];
    for (const preview of previews) {
      if (preview.action === "KORU") continue;
      try {
        const automatic = source === "AUTO" || source === "JOB";
        const blockingSafetyFailures = (preview.blockedReasons || []).filter(
          (code) => !["DRY_RUN", "GLOBAL_REPRICER_DISABLED"].includes(code),
        );
        if (
          (automatic ||
            preview.floorRecoveryCandidate ||
            preview.pilotCandidate ||
            preview.safetyChecks?.hbCash) &&
          blockingSafetyFailures.length
        ) {
          skipped.push({
            barcode: preview.barcode,
            reason: "SAFETY_BLOCKED",
            blockedReasons: blockingSafetyFailures,
          });
          continue;
        }
        if (preview.action === "FIYAT_ARTIR" && preview.rank === 1) {
          const probe = await this.actions.findPendingIncreaseProbe(
            preview.barcode,
            normalizedMarketplace,
          );
          if (probe) {
            skipped.push({
              barcode: preview.barcode,
              reason: "BUYBOX_INCREASE_OUTCOME_PENDING",
              actionId: probe.id,
              status: probe.status,
            });
            continue;
          }
        }
        const open = await this.actions.findOpen(
          preview.barcode,
          this.db,
          null,
          normalizedMarketplace,
        );
        if (open) {
          skipped.push({
            barcode: preview.barcode,
            reason: "OPEN_ACTION_EXISTS",
            actionId: open.id,
            status: open.status,
          });
          continue;
        }
        const validityBucket = Math.floor(
          new Date(preview.expiresAt).getTime() / (15 * 60 * 1000),
        );
        const key = crypto
          .createHash("sha256")
          .update(
            `${normalizedMarketplace}:${preview.barcode}:${preview.oldPrice}:${preview.proposedPrice}:${preview.buyboxPrice}:${validityBucket}${preview.safetyChecks.hbPilot ? `:${preview.safetyChecks.hbPilot.revision}` : ""}${preview.safetyChecks.hbFloorRecovery ? `:${preview.safetyChecks.hbFloorRecovery.fingerprint}` : ""}`,
          )
          .digest("hex");
        const input = this.generationInput(
          preview,
          normalizedMarketplace,
          source,
          key,
        );
        const action =
          preview.safetyChecks.hbPilot || preview.safetyChecks.hbCash
            ? await this.createFloorAction(input, preview)
            : await this.actions.createForGeneration(input);
        if (!action) {
          skipped.push({
            barcode: preview.barcode,
            reason: "IDEMPOTENT_DECISION",
          });
          continue;
        }
        if (!preview.safetyChecks.hbPilot && !preview.safetyChecks.hbCash)
          await this.actions.recordDecision(
            action.id,
            { barcode: preview.barcode, strategy: preview.strategy },
            preview,
          );
        created.push(action);
      } catch (error) {
        errors.push({
          barcode: preview.barcode,
          code: error.code || "ACTION_CREATE_FAILED",
          message: error.message,
        });
      }
    }
    return {
      processed: previews.length,
      created: created.length,
      items: created,
      failed: errors.length,
      skipped: skipped.length,
      skippedItems: skipped,
      errors,
    };
  }

  async createFloorAction(input, preview) {
    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      // Product scope exists even before the first action. All new floor
      // generators serialize here, then repeat preview and open-action checks.
      const locked = await client.query(
        "SELECT id FROM products WHERE marketplace='HEPSIBURADA' AND barcode=$1 FOR UPDATE",
        [input.barcode],
      );
      if (!locked.rows.length)
        throw new AppError("Ürün bulunamadı", 404, "PRODUCT_NOT_FOUND");
      const fresh = (
        await this.preview(input.barcode, "HEPSIBURADA", client)
      )[0];
      if (
        !fresh?.safetyChecks.safe ||
        !(fresh.safetyChecks.hbPilot || fresh.safetyChecks.hbCash) ||
        JSON.stringify(fresh.safetyChecks.hbPilot) !==
          JSON.stringify(preview.safetyChecks.hbPilot) ||
        fresh.safetyChecks.hbFloorRecovery?.fingerprint !==
          preview.safetyChecks.hbFloorRecovery?.fingerprint ||
        fresh.safetyChecks.hbCash?.fingerprint !==
          preview.safetyChecks.hbCash?.fingerprint ||
        fresh.safetyChecks.hbCash?.revision !==
          preview.safetyChecks.hbCash?.revision ||
        fresh.proposedPrice !== preview.proposedPrice
      )
        throw new AppError("Floor preview değişti", 409, "STALE_PREVIEW");
      if (
        await this.actions.findOpen(input.barcode, client, null, "HEPSIBURADA")
      )
        throw new AppError(
          "Açık fiyat aksiyonu var",
          409,
          "OPEN_ACTION_EXISTS",
        );
      const action = await this.actions.createForGeneration(input, client);
      if (action)
        await this.actions.recordDecision(
          action.id,
          { barcode: input.barcode, strategy: input.strategy },
          fresh,
          client,
        );
      await client.query("COMMIT");
      return action;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async manualAction(barcode, proposedPrice, actor, options = {}) {
    const normalizedMarketplace = this.ensureSupportedMarketplace(
      options.marketplace,
    );
    const client = options.client;
    const products = await this.candidates(
      barcode,
      normalizedMarketplace,
      client,
    );
    let product = products[0];
    if (!product)
      throw new AppError("Ürün bulunamadı", 404, "PRODUCT_NOT_FOUND");
    if (this.hbCashEconomy && product)
      product = await this.hbCashEconomy.prepare(product, {
        queryable: client || this.db,
      });
    const price = roundMoney(proposedPrice);
    const current = roundMoney(product.my_price);
    const action =
      price < current
        ? "FIYAT_DUSUR"
        : price > current
          ? current < Number(product.min_price)
            ? "MIN_FIYATA_TOPARLA"
            : "FIYAT_ARTIR"
          : "KORU";
    const moneyInput = {
      salePrice: price,
      marketplace: product.marketplace,
      commissionRate: product.commission_rate,
      commissionModel: product.hb_cash_commission,
      otherVerifiedCosts: product.hb_cash_other_costs,
      productCost: product.calculated_product_cost,
      shippingCost: shippingAt(product, price),
      packagingCost: product.packaging_cost,
      serviceFee: product.service_fee,
    };
    let proposal = {
      action,
      proposedPrice: price,
      expectedProfit: calculateNetProfit(moneyInput),
      expectedMargin: calculateNetMargin(moneyInput),
    };
    if (this.hbCashEconomy)
      proposal = this.hbCashEconomy.proposal(product, proposal);
    const global = await this.globalSettings(client);
    const today = await this.actions.todayStats(
      barcode,
      normalizedMarketplace,
      client,
    );
    const settings = {
      ...product,
      price_cut_tl: product.price_cut_tl ?? global.defaultPriceCut,
      max_increase_tl: product.max_increase_tl ?? global.defaultMaxIncrease,
      max_single_change_pct:
        product.max_single_change_pct ?? global.maxChangePct,
      max_daily_change_pct: product.max_daily_change_pct ?? global.maxChangePct,
      minimum_profit_tl:
        product.minimum_profit_tl ??
        product.target_profit ??
        global.defaultTargetProfit,
      auto_update: product.setting_auto_update,
      unlimited_increase:
        parseBoolean(global.unlimitedIncrease) ||
        parseBoolean(product.unlimited_increase),
    };
    const safety = safetyCheck({
      product,
      settings,
      global,
      proposal,
      manual: true,
      // Only the authenticated price-entry route omits both reversal fields.
      manualPriceEntry: !options.source && !options.revertsActionId,
      today: {
        actionCount: today.action_count,
        dayStartPrice: today.day_start_price,
        automaticDayStartPrice: today.automatic_day_start_price,
      },
    });
    if (
      product.hb_cash_economics?.mode === "ENFORCE" &&
      (price < Number(product.min_price) ||
        proposal.expectedProfit <
          Math.max(
            Number(product.target_profit || 0),
            Number(settings.minimum_profit_tl || 0),
          ))
    ) {
      safety.safe = false;
      safety.failures = [
        ...new Set([...safety.failures, "MIN_PROFIT_TL_VIOLATION"]),
      ];
    }
    const hardFailures = safety.failures.filter((code) => code !== "DRY_RUN");
    if (hardFailures.length)
      throw new AppError(
        `Manuel fiyat aksiyonu güvenlik kontrollerinden geçmedi: ${hardFailures.join(", ")}`,
        409,
        "SAFETY_BLOCKED",
        hardFailures,
      );
    const key =
      options.idempotencyKey ||
      crypto
        .createHash("sha256")
        .update(
          `manual:${normalizedMarketplace}:${barcode}:${current}:${price}:${product.updated_at}`,
        )
        .digest("hex");
    if (proposal.economicComparison)
      safety.hbCash = proposal.economicComparison;
    const source = options.source || "MANUAL";
    const strategy = options.strategy || "Manuel";
    const draft = {
      marketplace: normalizedMarketplace,
      barcode,
      product_name: product.product_name,
      old_price: current,
      proposed_price: price,
      action,
      strategy,
      reason: options.reason || `${actor} tarafından manuel fiyat aksiyonu`,
      status: "PENDING",
      source,
      idempotency_key: key,
      min_price: product.min_price,
      buybox_before: product.buybox_price,
      rank_before: product.rank,
      target_rank: product.rank,
      second_price: product.second_price,
      third_price: product.third_price,
      expected_profit: proposal.expectedProfit,
      expected_margin: proposal.expectedMargin,
      net_profit_before: product.calculated_net_profit,
      safety_checks: safety,
      expires_at: new Date(Date.now() + 15 * 60000),
      reverts_action_id: options.revertsActionId || null,
    };
    const created = options.drawerRevision
      ? await this.actions.createForGeneration(draft, client)
      : await this.actions.create(draft, client);
    if (!created)
      throw new AppError(
        "Bu işlem daha önce kaydedildi. İşlemlerden kontrol edin.",
        409,
        "DUPLICATE_MANUAL_ACTION",
      );
    await this.actions.recordDecision(
      created.id,
      { barcode, strategy, actor, source },
      { ...proposal, safety },
      client,
    );
    return created;
  }
}

module.exports = { RepricerService };
