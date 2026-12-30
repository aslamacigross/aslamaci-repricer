const { assertAutomaticReturn } = require("../repositories/buybox-return");
const {
  inspectTarget,
  gapFloor,
  safeLowerBand,
} = require("../domain/candidate-economics");
const { shippingAt } = require("../domain/shipping-policy");
const {
  staleUnsentOwnPrice,
  observeUnsentOwnPrice,
  dispatchSnapshot,
  assertOrdinaryDispatchSnapshot,
} = require("./stale-own-price");
const { AppError } = require("../utils/errors");
const { proposePrice, safetyCheck } = require("../domain/repricer");
const { calculateNetProfit, calculateNetMargin } = require("../domain/pricing");
const { roundMoney, parseBoolean } = require("../utils/numbers");
const {
  verifyCommissionEvidence,
} = require("../domain/hepsiburada-commission-evidence");

class ActionService {
  constructor({
    db,
    dispatchGate,
    withTransaction,
    actions,
    products,
    settings,
    trendyol,
    audit,
    repricer,
  }) {
    Object.assign(this, {
      db,
      dispatchGate,
      withTransaction,
      actions,
      products,
      settings,
      trendyol,
      audit,
      repricer,
    });
  }

  async assertApprovalEconomy(
    action,
    client,
    price = action.proposed_price,
    edit = false,
  ) {
    if (
      !edit &&
      (action.safety_checks?.hbCash || action.safety_checks?.hbFloorRecovery)
    )
      return;
    const p = await this.products.get(
      action.barcode,
      action.marketplace,
      client,
    );
    if (!p) throw new AppError("Ürün bulunamadı", 404, "PRODUCT_NOT_FOUND");
    if (!edit) await assertAutomaticReturn(client, action, p);
    const evidence = inspectTarget(p, p.settings || {}, price);
    if (
      evidence &&
      (!p.data_complete ||
        +p.my_price !== +action.old_price ||
        evidence.failures.length ||
        (!edit &&
          action.safety_checks?.economicFingerprint !== evidence.fingerprint))
    )
      throw new AppError(
        "Teklifin güncel maliyet ve katkı kontrolü başarısız. Yeni önizleme gerekli",
        409,
        "STALE_PREVIEW",
        evidence.failures,
      );
    return { product: p, evidence };
  }
  async assertPilotApproval(action, client) {
    if (action.marketplace === "HEPSIBURADA" && this.repricer?.hbCashEconomy) {
      const current = await this.products.get(
        action.barcode,
        "HEPSIBURADA",
        client,
      );
      if (!current)
        throw new AppError("Ürün bulunamadı", 404, "PRODUCT_NOT_FOUND");
      const valued = await this.repricer.hbCashEconomy.prepare(current, {
        queryable: client || this.db,
        actionId: action.id,
      });
      this.repricer.hbCashEconomy.assertAction(action, valued);
    }
    if (action.marketplace !== "HEPSIBURADA" || !this.repricer?.hbPilot) return;
    const product = await this.products.get(
      action.barcode,
      "HEPSIBURADA",
      client,
    );
    if (!product)
      throw new AppError("Ürün bulunamadı", 404, "PRODUCT_NOT_FOUND");
    const proof = this.repricer.hbPilot.assertAction(action, product);
    if (
      action.safety_checks?.hbFloorRecovery &&
      action.safety_checks?.hbCash?.mode !== "ENFORCE"
    ) {
      const saved = action.safety_checks.hbFloorRecovery.commission;
      const current = verifyCommissionEvidence(
        saved,
        product,
        this.repricer.hbPilot.config().hepsiburadaMerchantId,
      );
      if (current.fingerprint !== saved.fingerprint)
        throw new AppError("Komisyon snapshot değişti", 409, "STALE_PREVIEW");
    }
    if (
      proof &&
      (product.settings?.mode !== "AUTOMATIC" ||
        !parseBoolean(product.auto_update) ||
        !parseBoolean(product.settings?.auto_update))
    )
      throw new AppError(
        "Pilot otomasyon izni kapalı",
        409,
        "HB_PILOT_POLICY_DENIED",
      );
  }

  // The scheduler can fail before the executor claims the action. Only the
  // same unsent automatic decision can be failed, and only with its audit.
  async failUnsentAutomation(queued, latest, error) {
    if (!["PENDING", "APPROVED"].includes(latest.status)) return;
    return this.withTransaction(async (client) => {
      const { rows } = await client.query(
        `SELECT id FROM repricer_actions
         WHERE id=$1 AND marketplace=$2 AND barcode=$3
           AND source IN ('AUTO','JOB') AND idempotency_key=$4
           AND proposed_price=$5 AND status=$6
           AND approved_by IS NOT DISTINCT FROM $7
           AND sent_at IS NULL AND verified_at IS NULL AND batch_id IS NULL
           AND api_response->'dispatchReceipt' IS NULL
           AND api_response->'dispatch' IS NULL
         FOR UPDATE`,
        [
          queued.id,
          queued.marketplace,
          queued.barcode,
          queued.idempotency_key,
          queued.proposed_price,
          latest.status,
          latest.approved_by,
        ],
      );
      if (!rows.length) return;
      const changed = await this.actions.updateStatus(
        queued.id,
        "FAILED",
        {
          actor: "system",
          expectedStatus: latest.status,
          error: error.message,
        },
        client,
      );
      if (!changed) return;
      await this.audit.record(
        {
          action:
            queued.marketplace === "HEPSIBURADA"
              ? "HB_PRICE_ACTION_FAILED"
              : "PRICE_ACTION_FAILED",
          actor: "system",
          entityType: "repricer_action",
          entityId: String(queued.id),
          before: { status: latest.status },
          after: {
            status: "FAILED",
            code: error.code || "AUTO_REPRICER_ACTION_FAILED",
          },
        },
        client,
      );
      return changed;
    });
  }

  async approve(id, actor) {
    const action = await this.actions.get(id);
    if (!action)
      throw new AppError("Aksiyon bulunamadı", 404, "ACTION_NOT_FOUND");
    if (action.status !== "PENDING")
      throw new AppError(
        "Yalnızca bekleyen aksiyon onaylanabilir",
        409,
        "INVALID_ACTION_STATE",
      );
    await this.assertPilotApproval(action);
    if (action.safety_checks?.independent && actor !== "system")
      throw new AppError("Otomatik işlem sahibi gerekli", 409, "REVIEW_OWNER");
    if (
      action.safety_checks?.hbPilot ||
      action.safety_checks?.hbCash ||
      action.safety_checks?.independent ||
      action.safety_checks?.economicFingerprint ||
      ["TRENDYOL", "HEPSIBURADA"].includes(action.marketplace)
    ) {
      return this.withTransaction(async (client) => {
        const locked = (
          await client.query(
            "SELECT * FROM repricer_actions WHERE id=$1 FOR UPDATE",
            [id],
          )
        ).rows[0];
        if (locked?.status !== "PENDING")
          throw new AppError(
            "Aksiyon artık beklemiyor",
            409,
            "INVALID_ACTION_STATE",
          );
        if (
          locked.safety_checks?.independent &&
          (actor !== "system" || !this.repricer.independent)
        )
          throw new AppError(
            "Otomatik işlem sahibi gerekli",
            409,
            "REVIEW_OWNER",
          );
        await this.assertPilotApproval(locked, client);
        await this.assertApprovalEconomy(locked, client);
        const updated = await this.actions.updateStatus(
          id,
          "APPROVED",
          { actor },
          client,
        );
        await this.audit.record(
          {
            actor,
            action: "REPRICER_ACTION_APPROVED",
            entityType: "repricer_action",
            entityId: String(id),
            before: locked,
            after: updated,
          },
          client,
        );
        return updated;
      });
    }
    const updated = await this.actions.updateStatus(id, "APPROVED", {
      actor,
      expectedStatus: "PENDING",
    });
    if (!updated)
      throw new AppError(
        "Aksiyon artık beklemiyor",
        409,
        "INVALID_ACTION_STATE",
      );
    await this.audit.record({
      actor,
      action: "REPRICER_ACTION_APPROVED",
      entityType: "repricer_action",
      entityId: String(id),
      after: updated,
    });
    return updated;
  }

  async approveMany(ids, actor) {
    const unique = [
      ...new Set((ids || []).map(Number).filter(Number.isFinite)),
    ];
    if (!unique.length || unique.length > 200)
      throw new AppError(
        "Toplu onay için 1-200 aksiyon seçilmeli",
        400,
        "INVALID_BULK_SELECTION",
      );
    const updated = await this.withTransaction(async (client) => {
      const locked = (
        await client.query(
          `SELECT * FROM repricer_actions
           WHERE id=ANY($1::bigint[]) FOR UPDATE`,
          [unique],
        )
      ).rows;
      if (
        locked.length !== unique.length ||
        locked.some((action) => action.status !== "PENDING")
      )
        throw new AppError(
          "Seçili aksiyonlardan biri artık onaylanabilir durumda değil",
          409,
          "INVALID_ACTION_STATE",
        );
      for (const action of locked) {
        if (action.safety_checks?.independent)
          throw new AppError(
            "Bağımsız taban kararı toplu onaya kapalı",
            409,
            "REVIEW_OWNER",
          );
        await this.assertPilotApproval(action, client);
        await this.assertApprovalEconomy(action, client);
      }
      return (
        await client.query(
          `UPDATE repricer_actions SET status='APPROVED',approved_by=$2,
           approved_at=NOW(),updated_at=NOW()
           WHERE id=ANY($1::bigint[]) RETURNING *`,
          [unique, actor],
        )
      ).rows;
    });
    await this.audit.record({
      actor,
      action: "ACTIONS_BULK_APPROVED",
      entityType: "repricer_action",
      after: { ids: unique },
    });
    return updated;
  }

  async editAndApprove(id, input, actor) {
    const proposedPrice = roundMoney(input.proposedPrice);
    if (!Number.isFinite(proposedPrice) || proposedPrice <= 0)
      throw new AppError(
        "Önerilen fiyat pozitif olmalı",
        400,
        "INVALID_PROPOSED_PRICE",
      );
    const { before, after } = await this.withTransaction(async (client) => {
      const action = (
        await client.query(
          "SELECT * FROM repricer_actions WHERE id=$1 FOR UPDATE",
          [id],
        )
      ).rows[0];
      if (!action)
        throw new AppError("Aksiyon bulunamadı", 404, "ACTION_NOT_FOUND");
      if (action.status !== "PENDING")
        throw new AppError(
          "Yalnızca bekleyen aksiyon düzenlenebilir",
          409,
          "INVALID_ACTION_STATE",
        );
      await this.assertPilotApproval(action, client);
      if (action.safety_checks?.independent)
        throw new AppError(
          "Bağımsız taban kararının fiyatı düzenlenemez",
          409,
          "REVIEW_OWNER",
        );
      if (action.safety_checks?.hbPilot || action.safety_checks?.hbCash)
        throw new AppError(
          "Pilot hedefi düzenlemek için yeni preview gerekli",
          409,
          "HB_PILOT_REPREVIEW_REQUIRED",
        );
      const { product, evidence } = await this.assertApprovalEconomy(
        action,
        client,
        proposedPrice,
        true,
      );
      let editedBound = null;
      let minimumPrice = Math.max(
        Number(action.min_price || 0),
        Number(product.min_price || 0),
      );
      // A PENDING upward repair stores the upper-band bound as min_price.
      // Only replace that derived bound on an explicit edit. A configured
      // floor and the original economic snapshot remain binding.
      if (
        proposedPrice < minimumPrice &&
        action.action === "MIN_FIYATA_TOPARLA" &&
        !action.reverts_action_id &&
        !action.safety_checks?.independent &&
        !action.safety_checks?.ownFloor &&
        safeLowerBand(product, proposedPrice, evidence)
      ) {
        const policy = product.settings || {};
        const scalar = Math.max(+product.min_price, +policy.minimum_price || 0);
        if (minimumPrice === gapFloor(product, policy, scalar)) {
          await this.assertApprovalEconomy(action, client);
          minimumPrice = scalar;
          editedBound = scalar;
        }
      }
      if (proposedPrice < minimumPrice)
        throw new AppError(
          "Düzenlenen fiyat minimum fiyatın altında olamaz",
          409,
          "BELOW_MINIMUM_PRICE",
          { proposedPrice, minimumPrice },
        );
      if (proposedPrice === roundMoney(action.old_price))
        throw new AppError(
          "Yeni fiyat mevcut fiyatla aynı olamaz",
          409,
          "MEANINGLESS_PRICE_CHANGE",
        );
      const moneyInput = {
        salePrice: proposedPrice,
        marketplace: product.marketplace,
        commissionRate: product.commission_rate,
        commissionModel: product.hb_cash_commission,
        otherVerifiedCosts: product.hb_cash_other_costs,
        productCost: product.calculated_product_cost,
        shippingCost: shippingAt(product, proposedPrice),
        packagingCost: product.packaging_cost,
        serviceFee: product.service_fee,
      };
      const expectedProfit = calculateNetProfit(moneyInput);
      const expectedMargin = calculateNetMargin(moneyInput);
      const actionType =
        proposedPrice > Number(action.old_price)
          ? "FIYAT_ARTIR"
          : "FIYAT_DUSUR";
      const reason = String(input.reason || "").trim() || action.reason;
      const updated = (
        await client.query(
          `UPDATE repricer_actions SET proposed_price=$2,action=$3,
           expected_profit=$4,expected_margin=$5,reason=$6,source='MANUAL_EDIT',min_price=COALESCE($9,min_price),
           status='APPROVED',approved_by=$7,approved_at=NOW(),
           expires_at=NOW()+INTERVAL '30 minutes',
           safety_checks=COALESCE(safety_checks,'{}'::jsonb)||$8::jsonb,
           updated_at=NOW() WHERE id=$1 RETURNING *`,
          [
            id,
            proposedPrice,
            actionType,
            expectedProfit,
            expectedMargin,
            reason,
            actor,
            JSON.stringify({
              manuallyEdited: true,
              economicFingerprint: evidence?.fingerprint,
              targetShipping: evidence?.shipping,
              previousProposedPrice: Number(action.proposed_price),
              editedBy: actor,
            }),
            editedBound,
          ],
        )
      ).rows[0];
      return { before: action, after: updated };
    });
    await this.audit.record({
      actor,
      action: "REPRICER_ACTION_EDITED_AND_APPROVED",
      entityType: "repricer_action",
      entityId: String(id),
      before,
      after,
    });
    return after;
  }

  async reject(id, actor) {
    const action = await this.actions.get(id);
    if (!action)
      throw new AppError("Aksiyon bulunamadı", 404, "ACTION_NOT_FOUND");
    if (!["PENDING", "APPROVED"].includes(action.status))
      throw new AppError(
        "Bu durumdaki aksiyon reddedilemez",
        409,
        "INVALID_ACTION_STATE",
      );
    const updated = await this.actions.updateStatus(id, "REJECTED", {
      actor,
      expectedStatus: action.status,
    });
    if (!updated)
      throw new AppError(
        "Aksiyonun durumu değişti",
        409,
        "INVALID_ACTION_STATE",
      );
    await this.audit.record({
      actor,
      action: "REPRICER_ACTION_REJECTED",
      entityType: "repricer_action",
      entityId: String(id),
      after: updated,
    });
    return updated;
  }

  async requestRevert(id, actor) {
    const original = await this.actions.get(id);
    if (!original)
      throw new AppError("Aksiyon bulunamadı", 404, "ACTION_NOT_FOUND");
    if (original.status !== "SUCCESS" || !original.applied_price)
      throw new AppError(
        "Yalnızca sonucu doğrulanmış fiyat aksiyonları geri alınabilir",
        409,
        "ACTION_NOT_REVERSIBLE",
      );
    const existing = await this.actions.findReversal(original.id);
    if (existing)
      throw new AppError(
        "Bu aksiyon için zaten bir geri alma kaydı var",
        409,
        "REVERSAL_EXISTS",
      );
    const product = await this.products.get(
      original.barcode,
      original.marketplace,
    );
    if (!product)
      throw new AppError("Ürün bulunamadı", 404, "PRODUCT_NOT_FOUND");
    if (Number(product.my_price) !== Number(original.applied_price))
      throw new AppError(
        "Ürünün güncel fiyatı geri alınacak aksiyonla eşleşmiyor",
        409,
        "PRICE_MISMATCH",
      );
    const open = await this.actions.findOpen(
      original.barcode,
      undefined,
      null,
      original.marketplace,
    );
    if (open)
      throw new AppError(
        "Ürün için açık bir fiyat aksiyonu var",
        409,
        "OPEN_ACTION_EXISTS",
      );
    const reversal = await this.repricer.manualAction(
      original.barcode,
      Number(original.old_price),
      actor,
      {
        source: "ROLLBACK",
        marketplace: original.marketplace,
        strategy: "Manuel",
        reason: `#${original.id} fiyat aksiyonunu güvenli geri alma`,
        revertsActionId: original.id,
        idempotencyKey: `rollback:${original.id}:${original.applied_price}:${original.old_price}`,
      },
    );
    await this.audit.record({
      actor,
      action: "PRICE_ACTION_REVERT_REQUESTED",
      entityType: "repricer_action",
      entityId: String(original.id),
      after: { reversalActionId: reversal.id },
    });
    return reversal;
  }

  async apply(id, actor) {
    const apply = (dispatch, finish) =>
      this.#apply(id, actor, dispatch, finish);
    return this.dispatchGate
      ? this.dispatchGate.run(id, "TRENDYOL", apply)
      : apply(async (send, authorize) => {
          await authorize();
          return send();
        });
  }

  async #apply(id, actor, dispatch, finish) {
    const preparation = await this.withTransaction(async (client) => {
      const locked = (
        await client.query(
          "SELECT * FROM repricer_actions WHERE id=$1 FOR UPDATE",
          [id],
        )
      ).rows[0];
      if (!locked)
        throw new AppError("Aksiyon bulunamadı", 404, "ACTION_NOT_FOUND");
      if (!["APPROVED", "PENDING"].includes(locked.status))
        throw new AppError(
          "Aksiyon daha önce işlendi veya uygun durumda değil",
          409,
          "DUPLICATE_APPLY",
        );
      if (locked.status === "PENDING")
        throw new AppError(
          "Aksiyon önce onaylanmalı",
          409,
          "ACTION_NOT_APPROVED",
        );
      if (locked.expires_at && new Date(locked.expires_at) < new Date())
        throw new AppError("Aksiyonun süresi dolmuş", 409, "ACTION_EXPIRED");
      const product = await this.products.get(
        locked.barcode,
        locked.marketplace,
        client,
      );
      if (!product)
        throw new AppError("Ürün bulunamadı", 404, "PRODUCT_NOT_FOUND");
      if (Number(product.my_price) !== Number(locked.old_price))
        return staleUnsentOwnPrice({
          action: locked,
          observed: product.my_price,
          actions: this.actions,
          audit: this.audit,
          actor,
          client,
        });
      if (locked.safety_checks?.independent) {
        if (
          !this.repricer.independent ||
          !this.dispatchGate ||
          actor !== "system" ||
          (locked.marketplace === "HEPSIBURADA" && !this.uploadBackpressure)
        )
          throw new AppError(
            "Bağımsız karar yetkisiz",
            409,
            "REVIEW_NOT_ACTIVE",
          );
        await this.repricer.independent.assertChild(client, locked);
      }
      const open = locked.safety_checks?.independent
        ? null
        : await this.actions.findOpen(
            locked.barcode,
            client,
            id,
            locked.marketplace,
          );
      if (open)
        throw new AppError(
          "Ürün için başka açık aksiyon var",
          409,
          "OPEN_ACTION_EXISTS",
        );
      const global = await this.repricer.globalSettings(client);
      await assertAutomaticReturn(client, locked, product, global);
      const settings = product.settings || {};
      const effectiveSettings = {
        ...settings,
        max_increase_tl: settings.max_increase_tl ?? global.defaultMaxIncrease,
        max_single_change_pct:
          settings.max_single_change_pct ?? global.maxChangePct,
        learned_price_cut_tl: product.learning?.learned_price_cut_tl,
        learned_max_increase_tl: product.learning?.learned_max_increase_tl,
        learning_paused: product.learning?.paused,
        // Keep the final apply-time safety gate aligned with preview/generate.
        unlimited_increase:
          parseBoolean(global.unlimitedIncrease) ||
          parseBoolean(settings.unlimited_increase),
      };
      const proposal = proposePrice(product, effectiveSettings);
      proposal.proposedPrice = Number(locked.proposed_price);
      const moneyInput = {
        salePrice: proposal.proposedPrice,
        marketplace: product.marketplace,
        commissionRate: product.commission_rate,
        commissionModel: product.hb_cash_commission,
        otherVerifiedCosts: product.hb_cash_other_costs,
        productCost: product.calculated_product_cost,
        shippingCost: shippingAt(product, proposal.proposedPrice),
        packagingCost: product.packaging_cost,
        serviceFee: product.service_fee,
      };
      proposal.expectedProfit = calculateNetProfit(moneyInput);
      proposal.expectedMargin = calculateNetMargin(moneyInput);
      const today = await this.actions.todayStats(
        product.barcode,
        locked.marketplace,
        client,
      );
      const safety = safetyCheck({
        product,
        settings: {
          ...effectiveSettings,
          auto_update: settings.auto_update ?? product.auto_update,
        },
        global,
        proposal,
        manual: ["MANUAL", "MANUAL_EDIT", "ROLLBACK"].includes(locked.source),
        automaticRecovery: Boolean(locked.reverts_action_id),
        lockedAction: locked,
        today: {
          actionCount: today.action_count,
          dayStartPrice: today.day_start_price,
          automaticDayStartPrice: today.automatic_day_start_price,
        },
      });
      const hardFailures = safety.failures.filter((code) => code !== "DRY_RUN");
      if (hardFailures.length)
        throw new AppError(
          `Fiyat güvenlik kontrollerinden geçmedi: ${hardFailures.join(", ")}`,
          409,
          "SAFETY_BLOCKED",
          hardFailures,
        );
      if (global.dryRun) {
        const updated = await this.actions.updateStatus(
          id,
          "DRY_RUN",
          { actor, apiResponse: { dryRun: true, safety } },
          client,
        );
        return { dryRun: true, updated };
      }
      await this.actions.updateStatus(id, "SENDING", { actor }, client);
      return {
        dryRun: false,
        locked,
        expectedDispatch: dispatchSnapshot(product, global),
      };
    });
    if (preparation.staleError) throw preparation.staleError;
    if (preparation.dryRun) {
      await this.audit.record({
        actor,
        action: "PRICE_ACTION_DRY_RUN",
        entityType: "repricer_action",
        entityId: String(id),
        after: preparation.updated,
      });
      return preparation.updated;
    }
    const locked = preparation.locked;
    let dispatchStarted = false;
    let driftPrice;
    let response;
    let batchId;
    try {
      if (locked.marketplace !== "TRENDYOL")
        throw new AppError(
          "Hepsiburada fiyat gönderimi credentials tamamlanana kadar kilitli",
          409,
          "MARKETPLACE_CREDENTIALS_MISSING",
        );
      const marketProduct = await this.trendyol.getProductByBarcode(
        locked.barcode,
      );
      if (
        !marketProduct ||
        (locked.safety_checks?.independent &&
          String(marketProduct.barcode) !== locked.barcode)
      )
        throw new AppError(
          "Ürün Trendyol'da bulunamadı; fiyat gönderimi durduruldu",
          409,
          "MARKET_PRODUCT_NOT_FOUND",
        );
      if (
        locked.safety_checks?.ownFloor &&
        String(marketProduct.barcode) !== String(locked.barcode)
      )
        throw new AppError(
          "Toparlama için kendi ilan kimliği doğrulanamadı",
          409,
          "MARKET_IDENTITY_MISMATCH",
        );
      const marketPrice = roundMoney(marketProduct.salePrice);
      await this.actions.recordMarketPreflight(id, marketPrice, locked);
      if (
        marketPrice > 0 &&
        marketPrice !== roundMoney(locked.old_price) &&
        String(marketProduct.barcode) === String(locked.barcode) &&
        marketProduct.archived !== true &&
        marketProduct.approved !== false &&
        marketProduct.onSale !== false &&
        Number(marketProduct.quantity) > 0
      )
        driftPrice = marketPrice;
      if (marketPrice <= 0 || marketPrice !== roundMoney(locked.old_price))
        throw new AppError(
          "Trendyol'daki güncel fiyat aksiyonun beklediği fiyatla eşleşmiyor",
          409,
          "MARKET_PRICE_MISMATCH",
          {
            expected: roundMoney(locked.old_price),
            observed: marketPrice,
          },
        );
      if (
        marketProduct.archived === true ||
        marketProduct.approved === false ||
        marketProduct.onSale === false ||
        (marketProduct.quantity !== undefined &&
          Number(marketProduct.quantity) <= 0)
      )
        throw new AppError(
          "Ürün Trendyol'da satışa uygun değil; fiyat gönderimi durduruldu",
          409,
          "MARKET_PRODUCT_UNAVAILABLE",
        );
      response = await dispatch(
        (permit) => {
          dispatchStarted = true;
          return this.trendyol.updatePrices(
            [
              {
                barcode: locked.barcode,
                salePrice: Number(locked.proposed_price),
                listPrice: Number(locked.proposed_price),
              },
            ],
            { dryRun: false, ...(permit && { dispatchPermit: permit }) },
          );
        },
        async (client) => {
          await assertOrdinaryDispatchSnapshot({
            action: locked,
            expected: preparation.expectedDispatch,
            products: this.products,
            repricer: this.repricer,
            requireClaim: Boolean(this.dispatchGate),
            client,
          });
          if (locked.safety_checks?.independent)
            await this.repricer.independent.assertChild(client, locked, true);
        },
      );
      batchId = response.batchRequestId || response.batchId || null;
      if (!batchId)
        throw new AppError(
          "Trendyol fiyat isteği takip numarası döndürmedi",
          502,
          "MARKET_BATCH_ID_MISSING",
        );
    } catch (error) {
      if (!dispatchStarted && error.code === "ACTION_STATE_CHANGED")
        throw error;
      if (!dispatchStarted && error.code === "PRICE_DISPATCH_PAUSED") {
        await this.actions.releaseUnsentClaim(locked);
        throw error;
      }
      if (dispatchStarted) {
        // Once POST starts, transport failure/missing receipt cannot prove
        // rejection. Keep the already committed SENDING barrier for reconciliation.
        try {
          await this.actions.updateStatus(id, "SENDING", {
            expectedStatus: "SENDING",
            actor,
            error: "External outcome UNKNOWN",
            apiResponse: {
              dispatch: {
                outcome: "UNKNOWN",
                code: error.code || "TRANSPORT_ERROR",
              },
              ...(response ? { submission: response } : {}),
            },
          });
        } catch {
          /* Original committed SENDING still blocks another dispatch. */
        }
        throw new AppError(
          "Trendyol gönderim sonucu belirsiz; otomatik tekrar yasak",
          409,
          "TY_SUBMISSION_OUTCOME_UNKNOWN",
        );
      }
      const stale = [
        "PRICE_MISMATCH",
        "MARKET_PRICE_MISMATCH",
        "PRICE_EVIDENCE_CHANGED",
      ].includes(error.code);
      // No transport started. Keep the failure and its audit together even
      // when the pool cannot supply a second connection (as in HB).
      await this.withTransaction(async (client) => {
        const changed = await this.actions.updateStatus(
          id,
          stale ? "STALE" : "FAILED",
          { expectedStatus: "SENDING", actor, error: error.message },
          client,
        );
        if (!changed) return;
        await this.audit.record(
          {
            actor,
            action: stale ? "PRICE_ACTION_STALE" : "PRICE_ACTION_FAILED",
            entityType: "repricer_action",
            entityId: String(id),
            after: { code: error.code || "PRICE_ACTION_FAILED" },
          },
          client,
        );
      });
      if (error.code === "MARKET_PRICE_MISMATCH")
        await observeUnsentOwnPrice(this.actions, locked, driftPrice);
      throw error;
    }
    const receipt = {
      submission: response,
      dispatchReceipt: {
        outcome: "ACCEPTED",
        batchId,
        actor,
        actionId: id,
        before: "SENDING",
        after: "AWAITING_RESULT",
        recordedAt: new Date().toISOString(),
      },
    };
    try {
      return await this.withTransaction(async (client) => {
        const updated = await this.actions.recordTrendyolSubmission(
          id,
          batchId,
          actor,
          receipt,
          client,
        );
        await this.audit.record(
          {
            actor,
            action: "PRICE_ACTION_SENT",
            entityType: "repricer_action",
            entityId: String(id),
            after: { batchId },
          },
          client,
        );
        return updated;
      }, finish);
    } catch {
      try {
        return await this.withTransaction(
          (client) =>
            this.actions.recordTrendyolSubmission(
              id,
              batchId,
              actor,
              { ...receipt, auditPending: true },
              client,
            ),
          finish,
        );
      } catch {
        throw new AppError(
          "Trendyol kabul etti; yerel kayıt doğrulanamadı",
          503,
          "TY_SUBMISSION_PERSISTENCE_UNCERTAIN",
        );
      }
    }
  }
}

module.exports = { ActionService };
