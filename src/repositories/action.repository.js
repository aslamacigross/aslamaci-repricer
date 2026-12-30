const { transactionFor } = require("../utils/transaction");
const { ProductRepository } = require("./product.repository");
const { returnOwner } = require("./buybox-return");
const {
  inspectTarget,
  targetInputs,
} = require("../domain/candidate-economics");
const { calculateNetMargin } = require("../domain/pricing");
const {
  describeRecoveryStatus,
  rejectGenericReconciliation,
  requireWriteResult,
} = require("../domain/action-recovery-status");

const { roundMoney } = require("../utils/numbers");
const { CostEngineService } = require("../services/cost-engine.service");

// Observe the listing, not the whole row. A Buybox refresh or a new cost is
// allowed during GET. A different identity or a newer own price is not.
const VERIFY_LISTING = `jsonb_build_array(p.id::text,p.merchant_sku,p.hb_sku,
 p.listing_id,p.marketplace_product_id,p.catalog_gtin,p.my_price,p.list_price,
 p.last_price_change_at)`;

const PENDING_INCREASE = `AND ra.action='FIYAT_ARTIR' AND ra.rank_before=1
           AND ra.status IN('PENDING','APPROVED','SENDING','AWAITING_RESULT','SENT','SUCCESS')
           AND ra.created_at>NOW()-INTERVAL '30 minutes'
           AND NOT EXISTS(
             SELECT 1 FROM price_change_outcomes pco
             WHERE pco.action_id=ra.id AND pco.elapsed_minutes=5
           )`;

function nextLearningRecommendation(item) {
  if (!item) return "Henüz öğrenme verisi yok; sonuç kontrolleri bekleniyor.";
  if (item.paused)
    return "Öğrenme duraklatıldı; ürün Kâr Koru yaklaşımıyla manuel incelenmeli.";
  const learned = Number(item.learned_price_cut_tl || 0);
  const successful = Number(item.last_successful_undercut || 0);
  const confidence = Number(item.confidence_score || 0);
  const attempts = Number(item.outcome_count || 0);
  const format = (value) => Number(value).toFixed(2).replace(".", ",");
  if (successful > 0)
    return `${format(successful)} TL başarılı en küçük fiyat kırmasını koru.`;
  if (Number(item.consecutive_failures || 0) >= 2 && learned > 0)
    return `${format(learned)} TL kontrollü adımı manuel onayla; başarısızlık sürerse agresifleşme.`;
  if (attempts === 0)
    return "Henüz ölçülmüş sonuç yok; önce dry-run ve manuel onayla veri topla.";
  if (confidence < 0.4)
    return "Güven skoru düşük; sonraki öneriyi otomatik değil manuel onayla.";
  return learned > 0
    ? `${format(learned)} TL öğrenilmiş fiyat adımını güvenlik sınırları içinde kullan.`
    : "Mevcut fiyatı koru ve yeni buybox sonucu topla.";
}

function actionFilter({ status, barcode, marketplace } = {}) {
  const params = [];
  const where = ["1=1"];
  if (marketplace) {
    params.push(String(marketplace).toUpperCase());
    where.push(`ra.marketplace=$${params.length}`);
  }
  if (status === "EXPIRED")
    where.push("ra.status IN('PENDING','APPROVED') AND ra.expires_at<NOW()");
  else if (status) {
    params.push(status);
    where.push(`ra.status=$${params.length}`);
  }
  if (barcode) {
    params.push(barcode);
    where.push(`ra.barcode=$${params.length}`);
  }
  return { params, where };
}

const OPEN_ACTION_PREDICATE = `status IN('PENDING','APPROVED','SENDING','AWAITING_RESULT')
       AND NOT(status IN('PENDING','APPROVED') AND expires_at IS NOT NULL AND expires_at<NOW())`;

class ActionRepository {
  constructor(db, withTransaction, { costEngine } = {}) {
    this.db = db;
    this.costEngine = costEngine;
    this.withTransaction = withTransaction || transactionFor(db);
  }

  async list({ status, barcode, marketplace, page = 1, limit = 50 }) {
    const { params, where } = actionFilter({ status, barcode, marketplace });
    params.push(
      Math.min(Number(limit) || 50, 200),
      (Math.max(Number(page) || 1, 1) - 1) * Math.min(Number(limit) || 50, 200),
    );
    return (
      await this.db.query(
        `SELECT ra.*,
          CASE WHEN ra.status IN('PENDING','APPROVED') AND ra.expires_at<NOW()
            THEN 'EXPIRED' ELSE ra.status END display_status,
          outcome.result outcome_result,outcome.elapsed_minutes outcome_elapsed_minutes
         FROM repricer_actions ra
         LEFT JOIN LATERAL(
           SELECT result,elapsed_minutes FROM price_change_outcomes pco
           WHERE pco.action_id=ra.id ORDER BY checked_at DESC LIMIT 1
         ) outcome ON TRUE
         WHERE ${where.join(" AND ")} ORDER BY ra.created_at DESC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
      )
    ).rows.map(describeRecoveryStatus);
  }

  async count(filters = {}) {
    const { params, where } = actionFilter(filters);
    return Number(
      (
        await this.db.query(
          `SELECT COUNT(*) FROM repricer_actions ra WHERE ${where.join(" AND ")}`,
          params,
        )
      ).rows[0].count,
    );
  }

  async get(id, client = this.db) {
    return describeRecoveryStatus(
      (await client.query("SELECT * FROM repricer_actions WHERE id=$1", [id]))
        .rows[0],
    );
  }

  async findOpen(
    barcode,
    client = this.db,
    excludeId = null,
    marketplace = null,
  ) {
    return (
      await client.query(
        `SELECT * FROM repricer_actions WHERE barcode=$1
       AND ($2::text IS NULL OR marketplace=$2)
       AND ($3::bigint IS NULL OR id<>$3)
       AND ${OPEN_ACTION_PREDICATE}
       ORDER BY created_at DESC,id DESC LIMIT 1`,
        [barcode, marketplace, excludeId],
      )
    ).rows[0];
  }

  async findOpenForBarcodes(barcodes, marketplace, client = this.db) {
    if (!barcodes.length) return [];
    return (
      await client.query(
        `SELECT sku.barcode, o.id, o.status
         FROM unnest($1::text[]) AS sku(barcode)
         JOIN LATERAL (
           SELECT id,status FROM repricer_actions
           WHERE barcode=sku.barcode AND marketplace=$2 AND ${OPEN_ACTION_PREDICATE}
           ORDER BY created_at DESC,id DESC LIMIT 1
         ) o ON TRUE`,
        [barcodes, marketplace],
      )
    ).rows;
  }

  async openAutomationActions(marketplace = "TRENDYOL", limit = 200) {
    return (
      await this.db.query(
        `SELECT * FROM repricer_actions
         WHERE marketplace=$1
           AND source IN('AUTO','JOB')
           AND status IN('PENDING','APPROVED')
           AND NOT(expires_at IS NOT NULL AND expires_at<NOW())
         ORDER BY created_at ASC
         LIMIT $2`,
        [
          String(marketplace || "TRENDYOL").toUpperCase(),
          Math.min(Number(limit) || 200, 500),
        ],
      )
    ).rows;
  }

  async findReversal(actionId, client = this.db) {
    return (
      await client.query(
        `SELECT * FROM repricer_actions
         WHERE reverts_action_id=$1 AND status NOT IN('REJECTED','FAILED')
         ORDER BY created_at DESC LIMIT 1`,
        [actionId],
      )
    ).rows[0];
  }

  async findPendingIncreaseProbe(
    barcode,
    marketplace = "TRENDYOL",
    client = this.db,
  ) {
    return (
      await client.query(
        `SELECT ra.id,ra.status FROM repricer_actions ra
         WHERE ra.marketplace=$1 AND ra.barcode=$2
           ${PENDING_INCREASE}
         ORDER BY ra.created_at DESC LIMIT 1`,
        [String(marketplace).toUpperCase(), barcode],
      )
    ).rows[0];
  }

  async findPendingIncreaseProbes(barcodes, marketplace = "TRENDYOL") {
    if (!barcodes.length) return [];
    return (
      await this.db.query(
        `SELECT sku.barcode, pending.id, pending.status
         FROM unnest($2::text[]) AS sku(barcode)
         JOIN LATERAL (
           SELECT ra.id,ra.status FROM repricer_actions ra
           WHERE ra.marketplace=$1 AND ra.barcode=sku.barcode
             ${PENDING_INCREASE}
           ORDER BY ra.created_at DESC LIMIT 1
         ) pending ON TRUE`,
        [String(marketplace).toUpperCase(), barcodes],
      )
    ).rows;
  }

  async createBuyboxRecovery(action) {
    return this.withTransaction(async (client) => {
      const original = (
        await client.query(
          "SELECT * FROM repricer_actions WHERE id=$1 FOR UPDATE",
          [action.id],
        )
      ).rows[0];
      if (
        !original ||
        Number(original.rank_before) !== 1 ||
        Number(original.proposed_price) <= Number(original.old_price) ||
        !["SUCCESS", "AWAITING_RESULT", "SENT"].includes(original.status)
      )
        return null;
      const existing = await this.findReversal(original.id, client);
      if (existing) return existing;
      const open = await this.findOpen(
        original.barcode,
        client,
        null,
        original.marketplace,
      );
      if (open) return null;
      const product = (
        await client.query(
          "SELECT my_price,min_price FROM products WHERE marketplace=$1 AND barcode=$2 FOR UPDATE",
          [original.marketplace, original.barcode],
        )
      ).rows[0];
      if (
        !product ||
        Number(product.my_price) !==
          Number(original.applied_price || original.proposed_price) ||
        Number(original.old_price) < Number(product.min_price || 0)
      )
        return null;
      // The original margin describes the raised price. Reprice the return
      // against today's recipe and its own shipping band, on the locked client.
      const current = await new ProductRepository(client).get(
        original.barcode,
        original.marketplace,
        client,
      );
      const owner = await returnOwner(client, current, original.id);
      if (!owner) return null;
      const settings = current?.settings;
      if (
        settings?.mode !== "AUTOMATIC" ||
        !(settings.auto_update ?? current.auto_update)
      )
        return null;
      const target = inspectTarget(current, settings, original.old_price);
      if (!target || target.failures.length) return null;
      const before = inspectTarget(current, settings, current.my_price);
      return this.create(
        {
          marketplace: original.marketplace,
          barcode: original.barcode,
          product_name: original.product_name,
          old_price: product.my_price,
          proposed_price: original.old_price,
          action: "FIYAT_DUSUR",
          strategy: original.strategy,
          reason: "Buybox kaybı sonrası son doğrulanmış fiyata otomatik dönüş",
          status: "PENDING",
          source: "AUTO",
          idempotency_key: `buybox-recovery:${original.id}:${original.old_price}`,
          min_price: product.min_price,
          buybox_before: original.buybox_after,
          rank_before: original.rank_after,
          second_price: original.second_price,
          third_price: original.third_price,
          expected_profit: target.profit,
          expected_margin: calculateNetMargin(
            targetInputs(current, settings, original.old_price),
          ),
          safety_checks: {
            economicFingerprint: target.fingerprint,
            targetShipping: target.shipping,
            automaticRecovery: true,
            returnOwner: owner,
            revertsActionId: original.id,
          },
          expires_at: new Date(Date.now() + 15 * 60000).toISOString(),
          net_profit_before: before.profit,
          target_rank: 1,
          reverts_action_id: original.id,
        },
        client,
      );
    });
  }

  create(input, client = this.db) {
    return this.#insert(input, client, true);
  }

  // Generation treats a collision as a skipped decision. Other callers retain
  // the existing row-returning contract for manual actions and reversals.
  createForGeneration(input, client = this.db) {
    return this.#insert(input, client, false);
  }

  async #insert(input, client, returnExisting) {
    const conflict = returnExisting
      ? "DO UPDATE SET updated_at=repricer_actions.updated_at WHERE repricer_actions.status<>'RECONCILED_UNKNOWN'"
      : "DO NOTHING";
    rejectGenericReconciliation(input.status);
    const result = await client.query(
      `INSERT INTO repricer_actions(
        marketplace,barcode,product_name,old_price,proposed_price,action,strategy,reason,status,source,
        idempotency_key,min_price,buybox_before,rank_before,second_price,third_price,expected_profit,
        expected_margin,safety_checks,expires_at,net_profit_before,target_rank,reverts_action_id
       ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::jsonb,$20,$21,$22,$23)
       ON CONFLICT(idempotency_key) ${conflict} RETURNING *`,
      [
        input.marketplace || "TRENDYOL",
        input.barcode,
        input.product_name,
        input.old_price,
        input.proposed_price,
        input.action,
        input.strategy,
        input.reason,
        input.status || "PENDING",
        input.source || "WEB",
        input.idempotency_key,
        input.min_price,
        input.buybox_before,
        input.rank_before,
        input.second_price,
        input.third_price,
        input.expected_profit,
        input.expected_margin,
        JSON.stringify(input.safety_checks || {}),
        input.expires_at,
        input.net_profit_before,
        input.target_rank,
        input.reverts_action_id || null,
      ],
    );
    return returnExisting ? requireWriteResult(result) : result.rows[0];
  }

  async recordDecision(actionId, input, decision, client = this.db) {
    await client.query(
      `INSERT INTO repricer_decisions(action_id,barcode,strategy,inputs,decision,rule_version)
      VALUES($1,$2,$3,$4::jsonb,$5::jsonb,'2.0.0')`,
      [
        actionId,
        input.barcode,
        input.strategy,
        JSON.stringify(input),
        JSON.stringify(decision),
      ],
    );
  }

  async pendingOutcomes(elapsedMinutes, actionId = null, marketplace = null) {
    return (
      await this.db.query(
        `SELECT ra.*,p.buybox_price buybox_after,p.rank rank_after,p.calculated_net_profit profit_after
      FROM repricer_actions ra JOIN products p ON p.marketplace=ra.marketplace AND p.barcode=ra.barcode
      WHERE ra.status IN('SENT','AWAITING_RESULT','SUCCESS')
      AND ($3::bigint IS NULL OR ra.id=$3::bigint)
      AND ($4::text IS NULL OR ra.marketplace=$4)
      AND ra.verified_at IS NOT NULL
      AND ra.sent_at<=NOW()-(($1::text||' minutes')::interval)
      AND NOT EXISTS(SELECT 1 FROM price_change_outcomes pco WHERE pco.action_id=ra.id AND pco.elapsed_minutes=$2::integer)`,
        [
          String(elapsedMinutes),
          elapsedMinutes,
          actionId == null ? null : String(actionId),
          marketplace == null ? null : String(marketplace).toUpperCase(),
        ],
      )
    ).rows;
  }

  async pendingVerifications(limit = 200, actionId = null, marketplace = null) {
    return (
      await this.db.query(
        `SELECT ra.*, (SELECT ${VERIFY_LISTING} FROM products p
          WHERE p.marketplace=ra.marketplace AND p.barcode=ra.barcode) AS verification_listing
          FROM repricer_actions ra
         WHERE status='AWAITING_RESULT' AND verified_at IS NULL
           AND ($2::bigint IS NULL OR id=$2)
           AND ($3::text IS NULL OR marketplace=$3)
         ORDER BY COALESCE(batch_checked_at,sent_at) ASC NULLS FIRST,id ASC LIMIT $1`,
        [
          Math.min(Math.max(Number(limit) || 200, 1), 500),
          actionId,
          marketplace == null ? null : String(marketplace).toUpperCase(),
        ],
      )
    ).rows;
  }

  async recordMarketPreflight(id, price, claim) {
    const result = await this.db.query(
      `UPDATE repricer_actions SET market_price_before=$2,
         market_price_checked_at=NOW(),
         updated_at=NOW() WHERE id=$1 AND status<>'RECONCILED_UNKNOWN'
         AND ($3::boolean IS FALSE OR
           (status='SENDING' AND idempotency_key=$4 AND batch_id IS NULL
            AND verified_at IS NULL AND sent_at IS NULL
            AND api_response->'dispatchReceipt' IS NULL
            AND api_response->'dispatch' IS NULL)) RETURNING *`,
      [id, price, Boolean(claim), claim?.idempotency_key],
    );
    return requireWriteResult(result);
  }

  async confirmApplied(
    id,
    { marketProduct, batchResponse, expectedBatchId, verificationListing },
    onVerified,
  ) {
    return this.withTransaction(async (client) => {
      const locked = (
        await client.query(
          "SELECT * FROM repricer_actions WHERE id=$1 FOR UPDATE",
          [id],
        )
      ).rows[0];
      if (!locked) throw new Error("Fiyat aksiyonu bulunamadı");
      if (
        expectedBatchId != null &&
        String(locked.batch_id) !== String(expectedBatchId)
      )
        throw new Error("Fiyat doğrulama batch kimliği değişti");
      if (locked.verified_at) return locked;
      if (locked.status !== "AWAITING_RESULT")
        throw new Error("Fiyat aksiyonu doğrulanabilir durumda değil");
      const appliedPrice = Number(marketProduct.salePrice);
      if (
        !Number.isFinite(appliedPrice) ||
        appliedPrice <= 0 ||
        roundMoney(appliedPrice) !== roundMoney(locked.proposed_price) ||
        (locked.marketplace === "TRENDYOL" &&
          marketProduct.barcode != null &&
          String(marketProduct.barcode) !== String(locked.barcode))
      )
        throw new Error("Doğrulanan ilan veya fiyat işlemle uyuşmuyor");
      const listPrice = Number(marketProduct.listPrice) || appliedPrice;
      const apiResponse = {
        ...(locked.api_response || {}),
        verification: {
          salePrice: appliedPrice,
          listPrice,
          batch: batchResponse,
        },
      };
      const action = (
        await client.query(
          `UPDATE repricer_actions SET status='SUCCESS',applied_price=$2,verified_at=NOW(),
           batch_checked_at=NOW(),verification_error=NULL,
           api_response=$3::jsonb,
           updated_at=NOW() WHERE id=$1 RETURNING *`,
          [id, appliedPrice, JSON.stringify(apiResponse)],
        )
      ).rows[0];
      const updated = await client.query(
        `UPDATE products p SET my_price=$1,list_price=$2,
         calculated_net_profit=NULL,calculated_net_margin=NULL,
         last_price_change_at=NOW(),updated_at=NOW()
         WHERE p.marketplace=$3 AND p.barcode=$4
           AND ($5::boolean OR ${VERIFY_LISTING}=$6::jsonb)
         RETURNING p.barcode`,
        [
          appliedPrice,
          listPrice,
          locked.marketplace,
          locked.barcode,
          verificationListing === undefined,
          JSON.stringify(verificationListing ?? null),
        ],
      );
      if (updated.rowCount !== 1)
        throw new Error(
          "İlan teyidi sırasında kayıt değişti, yeniden okunmalı",
        );
      // expected_profit belongs to the original decision. A late listing GET
      // cannot prove that the tariff, recipe or target is still the same.
      if (
        !this.costEngine &&
        (locked.safety_checks?.hbFloorRecovery || locked.safety_checks?.hbCash)
      )
        throw new Error(
          "Economic verification requires transactional CostEngine",
        );
      const engine = this.costEngine || new CostEngineService(this.db);
      const refreshed = await engine.recalculate(
        locked.barcode,
        client,
        locked.marketplace,
      );
      if (refreshed.processed !== 1)
        throw new Error("Teyit edilen ilanın güncel maliyeti yenilenemedi");
      await client.query(
        `INSERT INTO price_war_log(
          marketplace,barcode,product_name,old_price,new_price,price_diff,
          buybox_price,second_price,third_price,rank,min_price,action
        )VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [
          locked.marketplace,
          locked.barcode,
          locked.product_name,
          locked.old_price,
          appliedPrice,
          appliedPrice - Number(locked.old_price),
          locked.buybox_before,
          locked.second_price,
          locked.third_price,
          locked.rank_before,
          locked.min_price,
          locked.action,
        ],
      );
      if (locked.reverts_action_id) {
        const original = await this.markReverted(
          locked.reverts_action_id,
          locked.id,
          client,
        );
        if (!original)
          throw new Error("Geri alınan aksiyon doğrulama sırasında değişti");
      }
      await onVerified?.(client);
      return action;
    });
  }

  async recordVerificationPending(id, result, expectedBatchId) {
    return this.withTransaction(async (client) => {
      const current = (
        await client.query(
          "SELECT * FROM repricer_actions WHERE id=$1 FOR UPDATE",
          [id],
        )
      ).rows[0];
      if (
        !current ||
        current.status !== "AWAITING_RESULT" ||
        current.verified_at ||
        String(current.batch_id) !== String(expectedBatchId)
      )
        return null;
      const apiResponse = {
        ...current.api_response,
        verification: {
          ...current.api_response?.verification,
          status: result.status,
          ...(result.batchResponse !== undefined
            ? { batch: result.batchResponse }
            : {}),
          ...(result.marketProduct
            ? { observedPrice: result.marketProduct.salePrice }
            : {}),
          error: result.error || null,
        },
      };
      return (
        await client.query(
          `UPDATE repricer_actions SET batch_checked_at=NOW(),verification_error=$2,
         api_response=$3::jsonb,updated_at=NOW() WHERE id=$1 RETURNING *`,
          [id, result.error || null, JSON.stringify(apiResponse)],
        )
      ).rows[0];
    });
  }

  async markVerificationFailed(
    id,
    error,
    batchResponse,
    expectedBatchId = null,
    onRejected,
  ) {
    return this.withTransaction(async (client) => {
      const current = (
        await client.query(
          "SELECT * FROM repricer_actions WHERE id=$1 FOR UPDATE",
          [id],
        )
      ).rows[0];
      if (
        !current ||
        current.status !== "AWAITING_RESULT" ||
        current.verified_at ||
        (expectedBatchId != null &&
          String(current.batch_id) !== String(expectedBatchId))
      )
        return null;
      const apiResponse = {
        ...current.api_response,
        verification: { batch: batchResponse },
      };
      const failed = (
        await client.query(
          `UPDATE repricer_actions SET status='FAILED',batch_checked_at=NOW(),
         verification_error=$2,error=$2,api_response=$3::jsonb,updated_at=NOW()
         WHERE id=$1 RETURNING *`,
          [id, error, JSON.stringify(apiResponse)],
        )
      ).rows[0];
      if (failed) await onRejected?.(client);
      return failed;
    });
  }

  async recordOutcome(action, outcome) {
    return this.withTransaction(async (client) => {
      // A result worker may hold a stale snapshot from before reconciliation.
      // Keep the terminal guard and all outcome writes under the same row lock.
      requireWriteResult(
        await client.query(
          "SELECT id FROM repricer_actions WHERE id=$1 AND status<>'RECONCILED_UNKNOWN' FOR UPDATE",
          [action.id],
        ),
      );
      const values = [
        action.id,
        action.rank_before,
        action.rank_after,
        action.buybox_before,
        action.buybox_after,
        outcome.buyboxWon,
        outcome.buyboxLost,
        action.net_profit_before,
        action.expected_profit,
        outcome.elapsedMinutes,
        outcome.result,
        action.target_rank,
        outcome.targetAchieved,
        action.profit_after,
      ];
      const recorded = (
        await client.query(
          `INSERT INTO repricer_outcomes(
            action_id,rank_before,rank_after,buybox_before,buybox_after,
            buybox_won,buybox_lost,profit_before,expected_profit,
            elapsed_minutes,outcome,target_rank,target_achieved,profit_after
          ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
          ON CONFLICT(action_id,elapsed_minutes)DO NOTHING RETURNING *`,
          values,
        )
      ).rows[0];
      if (!recorded) return null;
      await client.query(
        `INSERT INTO price_change_outcomes(
          action_id,marketplace,barcode,old_price,proposed_price,applied_price,
          buybox_before,buybox_after,rank_before,rank_after,target_rank,
          target_achieved,buybox_won,buybox_lost,net_profit_before,
          net_profit_after,expected_net_profit_after,elapsed_minutes,result
        ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
        ON CONFLICT(action_id,elapsed_minutes)DO NOTHING`,
        [
          action.id,
          action.marketplace,
          action.barcode,
          action.old_price,
          action.proposed_price,
          action.applied_price,
          action.buybox_before,
          action.buybox_after,
          action.rank_before,
          action.rank_after,
          action.target_rank,
          outcome.targetAchieved,
          outcome.buyboxWon,
          outcome.buyboxLost,
          action.net_profit_before,
          action.profit_after,
          action.expected_profit,
          outcome.elapsedMinutes,
          outcome.result,
        ],
      );
      await client.query(
        `INSERT INTO repricer_results(
          action_id,marketplace,barcode,applied_price,buybox_before,buybox_after,
          rank_before,rank_after,target_rank,target_achieved,buybox_won,
          buybox_lost,result,elapsed_minutes,checked_at,updated_at
        ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NOW(),NOW())
        ON CONFLICT(action_id)DO UPDATE SET
          buybox_after=EXCLUDED.buybox_after,rank_after=EXCLUDED.rank_after,
          target_rank=EXCLUDED.target_rank,target_achieved=EXCLUDED.target_achieved,
          buybox_won=EXCLUDED.buybox_won,buybox_lost=EXCLUDED.buybox_lost,
          result=EXCLUDED.result,elapsed_minutes=EXCLUDED.elapsed_minutes,
          checked_at=NOW(),updated_at=NOW()`,
        [
          action.id,
          action.marketplace,
          action.barcode,
          action.applied_price,
          action.buybox_before,
          action.buybox_after,
          action.rank_before,
          action.rank_after,
          action.target_rank,
          outcome.targetAchieved,
          outcome.buyboxWon,
          outcome.buyboxLost,
          outcome.result,
          outcome.elapsedMinutes,
        ],
      );
      await client.query(
        `UPDATE repricer_actions SET rank_after=$2,buybox_after=$3,
         checked_at=NOW(),buybox_won=$4,buybox_lost=$5,elapsed_minutes=$6,
         updated_at=NOW() WHERE id=$1`,
        [
          action.id,
          action.rank_after,
          action.buybox_after,
          outcome.buyboxWon,
          outcome.buyboxLost,
          outcome.elapsedMinutes,
        ],
      );
      return recorded;
    });
  }

  async recordHbSubmission(id, submission, actor, apiResponse, client) {
    return this.recordSubmission(
      id,
      "HEPSIBURADA",
      submission.uploadId,
      actor,
      apiResponse,
      client,
    );
  }

  async recordTrendyolSubmission(id, batchId, actor, apiResponse, client) {
    return this.recordSubmission(
      id,
      "TRENDYOL",
      batchId,
      actor,
      apiResponse,
      client,
    );
  }

  async recordSubmission(id, marketplace, batchId, actor, apiResponse, client) {
    const locked = (
      await client.query(
        "SELECT * FROM repricer_actions WHERE id=$1 FOR UPDATE",
        [id],
      )
    ).rows[0];
    if (!locked || locked.marketplace !== marketplace)
      throw new Error("Submission action missing");
    if (
      ["AWAITING_RESULT", "SUCCESS"].includes(locked.status) &&
      String(locked.batch_id) === String(batchId)
    )
      return locked;
    if (locked.status !== "SENDING")
      throw new Error("Submission receipt state conflict");
    return this.updateStatus(
      id,
      "AWAITING_RESULT",
      { actor, batchId, apiResponse },
      client,
    );
  }

  async releaseUnsentClaim(action) {
    await this.db.query(
      `UPDATE repricer_actions
       SET status='APPROVED', approved_by=$2, approved_at=$3, updated_at=NOW()
       WHERE id=$1 AND status='SENDING' AND sent_at IS NULL AND batch_id IS NULL`,
      [action.id, action.approved_by, action.approved_at],
    );
  }

  async updateStatus(id, status, fields = {}, client = this.db) {
    rejectGenericReconciliation(status);
    const result = await client.query(
      `UPDATE repricer_actions SET status=$2, approved_by=COALESCE($3,approved_by),
       approved_at=CASE WHEN $2='APPROVED' THEN NOW() ELSE approved_at END,
       sent_at=CASE WHEN $2 IN('SENT','AWAITING_RESULT') THEN NOW() ELSE sent_at END,
       applied_price=COALESCE($4,applied_price), batch_id=COALESCE($5,batch_id),
       api_response=COALESCE($6::jsonb,api_response), error=COALESCE($7,error),updated_at=NOW()
       WHERE id=$1 AND status<>'RECONCILED_UNKNOWN' AND ($8::text IS NULL OR status=$8) RETURNING *`,
      [
        id,
        status,
        fields.actor || null,
        fields.appliedPrice || null,
        fields.batchId || null,
        fields.apiResponse ? JSON.stringify(fields.apiResponse) : null,
        fields.error || null,
        fields.expectedStatus || null,
      ],
    );
    if (!result.rowCount && fields.expectedStatus) {
      const current = await this.get(id, client);
      if (current?.status !== "RECONCILED_UNKNOWN") return undefined;
    }
    return requireWriteResult(result);
  }

  async markReverted(actionId, reversalActionId, client = this.db) {
    return (
      await client.query(
        `UPDATE repricer_actions SET status='REVERTED',
         reverted_by_action_id=$2,reverted_at=NOW(),updated_at=NOW()
         WHERE id=$1 AND status='SUCCESS'
         RETURNING *`,
        [actionId, reversalActionId],
      )
    ).rows[0];
  }

  // Count by database day. The automatic decrease baseline uses Istanbul send day instead.
  async todayStatsForBarcodes(
    barcodes,
    marketplace = "TRENDYOL",
    client = this.db,
  ) {
    if (!barcodes.length) return new Map();
    const { rows } = await client.query(
      `WITH requested AS (SELECT DISTINCT unnest($1::text[]) barcode),
      daily AS (
        SELECT barcode,count(*)::int action_count,
          sum(abs(coalesce(applied_price,proposed_price)-old_price)) total_change,
          (array_agg(old_price ORDER BY created_at,id))[1] day_start_price
        FROM repricer_actions
        WHERE marketplace=$2 AND barcode=ANY($1::text[]) AND created_at>=CURRENT_DATE
          AND status IN ('SENT','SUCCESS','AWAITING_RESULT') GROUP BY barcode
      ), automatic AS (
        SELECT DISTINCT ON (barcode) barcode,old_price automatic_day_start_price
        FROM repricer_actions WHERE marketplace=$2 AND barcode=ANY($1::text[])
          AND source IN ('AUTO','JOB') AND status IN ('SENT','SUCCESS','AWAITING_RESULT','REVERTED')
          AND sent_at >= DATE_TRUNC('day',NOW() AT TIME ZONE 'Europe/Istanbul') AT TIME ZONE 'Europe/Istanbul'
        ORDER BY barcode,sent_at,id
      )
      SELECT requested.barcode,coalesce(action_count,0) action_count,
          coalesce(total_change,0) total_change, day_start_price,automatic_day_start_price
      FROM requested LEFT JOIN daily USING(barcode) LEFT JOIN automatic USING(barcode)`,
      [barcodes, marketplace],
    );
    return new Map(rows.map(({ barcode, ...stats }) => [barcode, stats]));
  }

  async todayStats(barcode, marketplace = "TRENDYOL", client = this.db) {
    if (marketplace && typeof marketplace.query === "function") {
      client = marketplace;
      marketplace = "TRENDYOL";
    }
    return (
      await client.query(
        `SELECT COUNT(*)::int action_count,
          COALESCE(SUM(ABS(COALESCE(applied_price,proposed_price)-old_price)),0) total_change,
          (SELECT old_price FROM repricer_actions first_action
           WHERE first_action.marketplace=$2 AND first_action.barcode=$1
             AND first_action.created_at>=CURRENT_DATE
             AND first_action.status IN('SENT','SUCCESS','AWAITING_RESULT')
           ORDER BY first_action.created_at,first_action.id LIMIT 1) day_start_price,
          (SELECT first_auto.old_price FROM repricer_actions first_auto
           WHERE first_auto.marketplace=$2 AND first_auto.barcode=$1
             AND first_auto.source IN('AUTO','JOB')
             AND first_auto.status IN('SENT','SUCCESS','AWAITING_RESULT','REVERTED')
             AND first_auto.sent_at >= DATE_TRUNC('day',NOW() AT TIME ZONE 'Europe/Istanbul')
                                        AT TIME ZONE 'Europe/Istanbul'
           ORDER BY first_auto.sent_at,first_auto.id LIMIT 1) automatic_day_start_price
       FROM repricer_actions WHERE marketplace=$2 AND barcode=$1
         AND created_at>=CURRENT_DATE
         AND status IN('SENT','SUCCESS','AWAITING_RESULT')`,
        [barcode, marketplace],
      )
    ).rows[0];
  }

  async learningList(barcode, marketplace = "TRENDYOL") {
    const params = [String(marketplace).toUpperCase()];
    let where = "WHERE rl.marketplace=$1";
    if (barcode) {
      params.push(barcode);
      where += " AND rl.barcode=$2";
    }
    return (
      await this.db.query(
        `SELECT rl.*,p.product_name,p.my_price,p.rank,p.buybox_price,
       (SELECT COUNT(*) FROM price_change_outcomes pco
         WHERE pco.marketplace=rl.marketplace AND pco.barcode=rl.barcode)::int outcome_count
       FROM repricer_learning rl LEFT JOIN products p ON p.marketplace=rl.marketplace AND p.barcode=rl.barcode
       ${where} ORDER BY rl.updated_at DESC`,
        params,
      )
    ).rows;
  }

  async learningDetail(barcode, marketplace = "TRENDYOL") {
    const learning = (await this.learningList(barcode, marketplace))[0] || null;
    const attempts = (
      await this.db.query(
        `SELECT ra.id,ra.action,ra.strategy,ra.reason,ra.old_price,
                ra.proposed_price,ra.applied_price,ra.buybox_before,
                ra.rank_before,ra.target_rank,ra.status,ra.created_at,
                GREATEST(COALESCE(ra.buybox_before,0)-
                  COALESCE(ra.applied_price,ra.proposed_price),0) attempted_undercut,
                outcome.result,outcome.elapsed_minutes,outcome.rank_after,
                outcome.buybox_after,outcome.target_achieved,outcome.checked_at
         FROM repricer_actions ra
         LEFT JOIN LATERAL(
           SELECT result,elapsed_minutes,rank_after,buybox_after,
                  target_achieved,checked_at
           FROM price_change_outcomes pco WHERE pco.action_id=ra.id
           ORDER BY checked_at DESC LIMIT 1
         ) outcome ON TRUE
         WHERE ra.marketplace=$1 AND ra.barcode=$2
         ORDER BY ra.created_at DESC LIMIT 20`,
        [marketplace, barcode],
      )
    ).rows;
    return {
      learning,
      attempts,
      nextRecommendation: nextLearningRecommendation(learning),
    };
  }

  async updateLearning(barcode, input, marketplace = "TRENDYOL") {
    return (
      await this.db.query(
        `UPDATE repricer_learning SET learned_price_cut_tl=COALESCE($3,learned_price_cut_tl),
       min_undercut=COALESCE($4,min_undercut),max_undercut=COALESCE($5,max_undercut),
       paused=COALESCE($6,paused),learned_max_increase_tl=COALESCE($7,learned_max_increase_tl),
       strategy=COALESCE($8,strategy),consecutive_failures=COALESCE($9,consecutive_failures),
       updated_at=NOW() WHERE marketplace=$1 AND barcode=$2 RETURNING *`,
        [
          marketplace,
          barcode,
          input.learned_price_cut_tl,
          input.min_undercut,
          input.max_undercut,
          input.paused,
          input.learned_max_increase_tl,
          input.strategy,
          input.consecutive_failures,
        ],
      )
    ).rows[0];
  }

  async applyLearningOutcome(action, outcome) {
    const success = outcome.targetAchieved;
    const current =
      (
        await this.db.query(
          `SELECT * FROM repricer_learning WHERE marketplace=$1 AND barcode=$2`,
          [action.marketplace, action.barcode],
        )
      ).rows[0] || {};
    const oldCut = Number(current.learned_price_cut_tl || 0);
    const attempted = Math.max(
      Number(action.buybox_before || 0) -
        Number(action.applied_price || action.proposed_price || 0),
      0,
    );
    let learned = oldCut,
      failed = Number(current.failed_attempts || 0),
      succeeded = Number(current.success_attempts || 0),
      consecutive = Number(current.consecutive_failures || 0),
      paused = Boolean(current.paused),
      learnedMaxIncrease = Number(current.learned_max_increase_tl || 0),
      learnedStrategy = current.strategy || action.strategy || "Öğrenen Pilot";
    const direction =
      Number(action.proposed_price) > Number(action.old_price)
        ? "increase"
        : Number(action.proposed_price) < Number(action.old_price)
          ? "decrease"
          : "keep";
    if (success) {
      succeeded++;
      consecutive = 0;
      if (attempted > 0)
        learned = oldCut > 0 ? Math.min(oldCut, attempted) : attempted;
    } else if (direction === "decrease") {
      failed++;
      consecutive++;
      if (consecutive <= 3)
        learned = Math.min(
          Number(current.max_undercut || 75),
          Math.max(oldCut, attempted) +
            Math.max(5, Number(action.old_price) * 0.005),
        );
      if (consecutive >= 5) paused = true;
    }
    if (!success && direction !== "decrease") failed++;
    if (direction === "increase") {
      const attemptedIncrease = Math.max(
        Number(action.applied_price || action.proposed_price) -
          Number(action.old_price),
        0,
      );
      if (success) {
        if (attemptedIncrease > 0)
          learnedMaxIncrease = Math.max(learnedMaxIncrease, attemptedIncrease);
      } else if (attemptedIncrease > 0) {
        learnedMaxIncrease = Math.max(0.1, attemptedIncrease * 0.75);
      }
    }
    if (paused) learnedStrategy = "Kâr Koru";
    const confidence =
      Math.min(1, (succeeded + failed) / 5) *
      (succeeded / Math.max(succeeded + failed, 1));
    const scores = { ...(current.strategy_scores || {}) };
    const scoreKey = action.strategy || "Normal";
    const score = scores[scoreKey] || { attempts: 0, successes: 0, score: 0 };
    score.attempts++;
    if (success) score.successes++;
    score.score = Number((score.successes / score.attempts).toFixed(4));
    scores[scoreKey] = score;
    return (
      await this.db.query(
        `INSERT INTO repricer_learning(
      marketplace,barcode,learned_price_cut_tl,failed_attempts,success_attempts,
      consecutive_failures,confidence_score,last_successful_undercut,
      last_failed_undercut,paused,learned_max_increase_tl,strategy,
      strategy_scores,last_outcome,last_rank,last_my_price,last_buybox_price,
      last_second_price,last_required_gap_tl,last_action,last_note,updated_at
    )VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15,$16,$17,$18,$19,$20,$21,NOW())ON CONFLICT(marketplace,barcode)DO UPDATE SET
      learned_price_cut_tl=EXCLUDED.learned_price_cut_tl,failed_attempts=EXCLUDED.failed_attempts,success_attempts=EXCLUDED.success_attempts,
      consecutive_failures=EXCLUDED.consecutive_failures,confidence_score=EXCLUDED.confidence_score,
      last_successful_undercut=COALESCE(EXCLUDED.last_successful_undercut,repricer_learning.last_successful_undercut),
      last_failed_undercut=COALESCE(EXCLUDED.last_failed_undercut,repricer_learning.last_failed_undercut),
      paused=EXCLUDED.paused,learned_max_increase_tl=COALESCE(EXCLUDED.learned_max_increase_tl,repricer_learning.learned_max_increase_tl),
      strategy=EXCLUDED.strategy,strategy_scores=EXCLUDED.strategy_scores,
      last_outcome=EXCLUDED.last_outcome,last_rank=EXCLUDED.last_rank,
      last_my_price=EXCLUDED.last_my_price,last_buybox_price=EXCLUDED.last_buybox_price,
      last_second_price=EXCLUDED.last_second_price,last_required_gap_tl=EXCLUDED.last_required_gap_tl,
      last_action=EXCLUDED.last_action,last_note=EXCLUDED.last_note,updated_at=NOW()RETURNING *`,
        [
          action.marketplace,
          action.barcode,
          Number(learned.toFixed(2)),
          failed,
          succeeded,
          consecutive,
          Number(confidence.toFixed(4)),
          success ? attempted : null,
          success ? null : attempted,
          paused,
          learnedMaxIncrease > 0 ? Number(learnedMaxIncrease.toFixed(2)) : null,
          learnedStrategy,
          JSON.stringify(scores),
          outcome.result,
          action.rank_after,
          action.applied_price || action.proposed_price,
          action.buybox_after,
          action.second_price,
          attempted,
          action.action,
          success ? "Hedef sıra korundu/alındı" : "Hedef sıra alınamadı",
        ],
      )
    ).rows[0];
  }
}

module.exports = { ActionRepository, nextLearningRecommendation };
