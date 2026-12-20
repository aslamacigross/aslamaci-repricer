const crypto = require("node:crypto");
const { AppError } = require("../utils/errors");
const { PRICE_DISPATCH_GATE_KEY } = require("./price-dispatch-gate.service");

// Diagnostic threshold, NOT a lease, permission to close, or proof of non-delivery.
const CANDIDATE_AGE_MS = 60 * 60 * 1000;
const GAPS = [
  "EXECUTOR_OWNERSHIP_SCHEMA_REQUIRED",
  "REMOTE_OUTCOME_NOT_PROVEN",
  "RECONCILIATION_MUTATION_NOT_IMPLEMENTED",
];

function integer(value, name, fallback) {
  if (
    value != null &&
    typeof value !== "number" &&
    (typeof value !== "string" || !/^[1-9]\d*$/.test(value))
  )
    throw new AppError(
      `${name} pozitif tam sayı olmalı`,
      400,
      "VALIDATION_ERROR",
    );
  const number = value == null ? fallback : Number(value);
  if (!Number.isSafeInteger(number) || number < 1)
    throw new AppError(
      `${name} pozitif tam sayı olmalı`,
      400,
      "VALIDATION_ERROR",
    );
  return number;
}

function marketplace(value) {
  const result = String(value || "TRENDYOL").toUpperCase();
  if (!["TRENDYOL", "HEPSIBURADA"].includes(result))
    throw new AppError("Desteklenmeyen pazaryeri", 400, "VALIDATION_ERROR");
  return result;
}

function fingerprint(value) {
  function stable(v) {
    if (v instanceof Date) return v.toISOString();
    if (Array.isArray(v)) return v.map(stable);
    if (!v || typeof v !== "object") return v;
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, stable(v[k])]),
    );
  }
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(stable(value)))
    .digest("hex");
}

class SendingRecoveryService {
  constructor({
    db,
    readMarketPrice,
    withTransaction,
    audit,
    now = () => Date.now(),
  }) {
    this.db = db;
    this.readMarketPrice = readMarketPrice;
    this.withTransaction = withTransaction;
    this.audit = audit;
    this.now = now;
  }

  classify(action) {
    const timestamps = [
      action.created_at,
      action.updated_at,
      action.sent_at,
      action.market_price_checked_at,
      action.batch_checked_at,
    ]
      .filter((v) => v != null)
      .map((v) => new Date(v).getTime());
    const valid = timestamps.length > 0 && timestamps.every(Number.isFinite);
    const ageMs = valid ? this.now() - Math.max(...timestamps) : null;
    const candidate =
      action.status === "SENDING" && valid && ageMs >= CANDIDATE_AGE_MS;
    return {
      actionId: String(action.id),
      marketplace: action.marketplace,
      barcode: action.barcode,
      status: action.status,
      candidate,
      classification:
        action.status !== "SENDING"
          ? "NOT_SENDING"
          : !valid || ageMs < 0
            ? "TIMESTAMP_REVIEW_REQUIRED"
            : candidate
              ? "RECOVERY_CANDIDATE"
              : "RECENT_SEND",
      ageMs,
      thresholdMs: CANDIDATE_AGE_MS,
      missingBatch: !action.batch_id,
      missingSentAt: !action.sent_at,
      activeTicket: Boolean(action.active_ticket),
      receiptState:
        action.batch_id &&
        String(action.batch_id) ===
          String(
            action.api_response?.dispatchReceipt?.batchId ??
              action.api_response?.dispatchReceipt?.uploadId ??
              "",
          )
          ? "MATCHED"
          : action.batch_id || action.api_response?.dispatchReceipt
            ? "INCONSISTENT"
            : "MISSING",
      auditPending: action.api_response?.auditPending === true,
      hbCapacityReservation:
        action.marketplace === "HEPSIBURADA" &&
        action.status === "SENDING" &&
        Boolean(action.api_response?.hbUploadScope),
      blocksSku: ["SENDING", "AWAITING_RESULT"].includes(action.status),
      externalSubmissionOutcome: "UNKNOWN",
      readOnly: true,
      mutationEnabled: false,
      canReconcile: false,
    };
  }

  async recoverReceiptAudit({
    actionId,
    marketplace: market,
    batchId,
    operator,
  }) {
    const id = integer(actionId, "actionId");
    if (
      !["TRENDYOL", "HEPSIBURADA"].includes(market) ||
      typeof batchId !== "string" ||
      !batchId.trim() ||
      typeof operator !== "string" ||
      !operator.trim()
    )
      throw new AppError(
        "Aksiyon, pazaryeri, makbuz ve operatör gerekli",
        400,
        "VALIDATION_ERROR",
      );

    return this.withTransaction(async (client) => {
      const gate = (
        await client.query(
          "SELECT value FROM system_settings WHERE key=$1 FOR UPDATE",
          [PRICE_DISPATCH_GATE_KEY],
        )
      ).rows[0]?.value;
      if (
        gate?.closed !== true ||
        !Array.isArray(gate.tickets) ||
        gate.tickets.length
      )
        throw new AppError(
          "Kapalı ve boş gönderim kapısı gerekli",
          409,
          "RECOVERY_NOT_QUIESCENT",
        );

      const action = (
        await client.query(
          "SELECT * FROM repricer_actions WHERE id=$1 AND marketplace=$2 FOR UPDATE",
          [id, market],
        )
      ).rows[0];
      const receipt = action?.api_response?.dispatchReceipt;
      const storedBatch =
        market === "TRENDYOL" ? receipt?.batchId : receipt?.uploadId;
      if (
        !["AWAITING_RESULT", "SUCCESS", "FAILED"].includes(action?.status) ||
        !action.sent_at ||
        String(action.batch_id ?? "") !== batchId ||
        String(storedBatch ?? "") !== batchId ||
        String(receipt?.actionId ?? "") !== String(id) ||
        receipt?.outcome !== "ACCEPTED" ||
        receipt.before !== "SENDING" ||
        receipt.after !== "AWAITING_RESULT" ||
        typeof receipt.actor !== "string" ||
        !receipt.actor.trim() ||
        !Number.isFinite(Date.parse(receipt.recordedAt))
      )
        throw new AppError(
          "Aksiyona ait kabul makbuzu doğrulanamadı",
          409,
          "RECOVERY_RECEIPT_UNVERIFIED",
        );
      if (action.api_response.auditPending !== true)
        return { actionId: String(id), marketplace: market, repaired: false };

      await this.audit.record(
        {
          actor: operator,
          action: "PRICE_DISPATCH_AUDIT_RECOVERED",
          entityType: "repricer_action",
          entityId: String(id),
          before: { marketplace: market, auditPending: true },
          after: {
            marketplace: market,
            auditPending: false,
            batchId,
            status: action.status,
            originalActor: receipt.actor,
            receiptRecordedAt: receipt.recordedAt,
          },
        },
        client,
      );
      await client.query(
        "UPDATE repricer_actions SET api_response=api_response-'auditPending' WHERE id=$1",
        [id],
      );
      return { actionId: String(id), marketplace: market, repaired: true };
    });
  }

  async list(input = {}) {
    const selectedMarketplace = marketplace(input.marketplace);
    const status = input.status ?? "SENDING";
    if (!["SENDING", "AWAITING_RESULT"].includes(status))
      throw new AppError(
        "Açık gönderim durumu geçersiz",
        400,
        "VALIDATION_ERROR",
      );
    const limit = Math.min(integer(input.limit, "limit", 50), 200);
    const afterId =
      input.afterId == null ? 0 : integer(input.afterId, "afterId");
    const actionId =
      input.actionId == null ? null : integer(input.actionId, "actionId");
    const barcode = input.barcode == null ? null : String(input.barcode).trim();
    if (
      barcode !== null &&
      (typeof input.barcode !== "string" || !barcode || barcode.length > 256)
    )
      throw new AppError("Geçersiz barkod", 400, "VALIDATION_ERROR");
    const rows = (
      await this.db.query(
        `SELECT id,marketplace,barcode,status,created_at,updated_at,sent_at,
         market_price_checked_at,batch_checked_at,batch_id,api_response,
         EXISTS (SELECT 1 FROM system_settings g,
           jsonb_array_elements(g.value->'tickets') t
           WHERE g.key='price_dispatch_gate_v1' AND t->>'actionId'=a.id::text
             AND t->>'marketplace'=a.marketplace) AS active_ticket
       FROM repricer_actions a
       WHERE marketplace=$1 AND status=$6 AND id>$2
         AND ($3::bigint IS NULL OR id=$3)
         AND ($4::text IS NULL OR barcode=$4)
       ORDER BY id LIMIT $5`,
        [selectedMarketplace, afterId, actionId, barcode, limit + 1, status],
      )
    ).rows;
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    return {
      items: page.map((a) => this.classify(a)),
      hasMore,
      nextAfterId: hasMore ? String(page.at(-1).id) : null,
      readOnly: true,
      mutationEnabled: false,
    };
  }

  async state(actionId, selectedMarketplace) {
    // One statement supplies a coherent snapshot; no row locks or writes in preview.
    const row = (
      await this.db.query(
        `SELECT to_jsonb(a) || jsonb_build_object('active_ticket', EXISTS (
           SELECT 1 FROM system_settings g, jsonb_array_elements(g.value->'tickets') t
           WHERE g.key='price_dispatch_gate_v1' AND t->>'actionId'=a.id::text
             AND t->>'marketplace'=a.marketplace)) AS action,
         json_build_object('barcode',p.barcode,'marketplace',p.marketplace,
           'my_price',p.my_price,'min_price',p.min_price,
           'cost',p.calculated_product_cost,'profit',p.calculated_net_profit,
           'stock',p.stock_quantity,'active',p.is_active,'locked',p.locked,
           'mode',s.mode,'productAutoUpdate',p.auto_update,
           'settingsAutoUpdate',s.auto_update,
           'merchantSku',p.merchant_sku,'hbSku',p.hb_sku,
           'marketplaceProductId',p.marketplace_product_id) AS product,
         COALESCE((SELECT json_agg(row_to_json(o) ORDER BY o.id)
           FROM repricer_actions o WHERE o.marketplace=a.marketplace
             AND o.barcode=a.barcode AND o.id<>a.id
             AND o.status IN('PENDING','APPROVED','SENDING','AWAITING_RESULT')
             AND NOT(o.status IN('PENDING','APPROVED')
               AND o.expires_at IS NOT NULL AND o.expires_at<NOW())), '[]'::json) AS other_open
       FROM repricer_actions a
       LEFT JOIN products p ON p.marketplace=a.marketplace AND p.barcode=a.barcode
       LEFT JOIN product_settings s ON s.marketplace=p.marketplace AND s.barcode=p.barcode
       WHERE a.id=$1 AND a.marketplace=$2`,
        [actionId, selectedMarketplace],
      )
    ).rows[0];
    if (!row) throw new AppError("Aksiyon bulunamadı", 404, "ACTION_NOT_FOUND");
    return row;
  }

  async preview(input = {}) {
    const id = integer(input.actionId, "actionId");
    const selectedMarketplace = marketplace(input.marketplace);
    const before = await this.state(id, selectedMarketplace);
    const stateFingerprint = fingerprint(before);
    if (
      input.stateFingerprint != null &&
      input.stateFingerprint !== stateFingerprint
    )
      throw new AppError(
        "Kayıt değişti; yeni önizleme gerekli",
        409,
        "STALE_PREVIEW",
      );
    const assessment = this.classify(before.action);
    const blockers = [...GAPS];
    let market = { status: "NOT_READ", price: null };
    if (!assessment.candidate) blockers.push(assessment.classification);
    if (assessment.activeTicket) blockers.push("DURABLE_DISPATCH_TICKET");
    if (assessment.auditPending) blockers.push("DISPATCH_AUDIT_PENDING");
    if (assessment.receiptState === "INCONSISTENT")
      blockers.push("RECEIPT_MISMATCH");
    if (assessment.hbCapacityReservation)
      blockers.push("HB_UPLOAD_CAPACITY_PENDING");
    if (
      before.action.status === "AWAITING_RESULT" &&
      assessment.receiptState === "MATCHED"
    )
      blockers.push("WAIT_PROVIDER_VERIFICATION");
    if (!before.product.barcode) blockers.push("PRODUCT_NOT_FOUND");
    if (before.other_open.length) blockers.push("OTHER_OPEN_ACTIONS");
    if (
      before.product.mode !== "MANUAL" ||
      before.product.productAutoUpdate !== false ||
      before.product.settingsAutoUpdate !== false
    )
      blockers.push("SKU_AUTOMATION_NOT_GUARDED");
    if (
      assessment.candidate &&
      !assessment.activeTicket &&
      before.product.barcode
    ) {
      try {
        const price = await this.readMarketPrice(
          selectedMarketplace,
          before.product,
        );
        if (typeof price !== "number" || !Number.isFinite(price) || price <= 0)
          throw new Error("INVALID_MARKET_PRICE");
        market = {
          status: "OBSERVED",
          price,
          observedAt: new Date(this.now()).toISOString(),
        };
      } catch {
        market = { status: "UNAVAILABLE", price: null };
        blockers.push("MARKET_PRICE_UNAVAILABLE");
      }
    }
    const after = await this.state(id, selectedMarketplace);
    if (fingerprint(after) !== stateFingerprint)
      throw new AppError(
        "Önizleme sırasında kayıt değişti",
        409,
        "STALE_PREVIEW",
      );
    return {
      ...assessment,
      stateFingerprint,
      previewFingerprint: fingerprint({
        state: before,
        marketPrice: market.price,
      }),
      currentProduct: before.product,
      market,
      blockers,
      // A matching market price cannot establish the historical POST outcome.
      externalSubmissionOutcome: "UNKNOWN",
      oldTargetWillBeResent: false,
      otherOpenActionIds: before.other_open.map((a) => String(a.id)),
      requiredApprovals: [
        "SINGLE_SKU_GUARD",
        "SUPPORTED_RECONCILIATION",
        "NEW_PRICE_PREVIEW_AND_APPLY",
        "CONDITIONAL_AUTOMATION_RESTORE",
      ],
    };
  }
}

module.exports = { SendingRecoveryService, CANDIDATE_AGE_MS };
