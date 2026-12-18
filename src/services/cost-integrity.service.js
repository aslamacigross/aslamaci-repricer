const { gratisPriceForQuantity } = require("../domain/gratis-purchasing");
const crypto = require("node:crypto");
const { AppError } = require("../utils/errors");
const { priceTierForQuantity } = require("../domain/supplier-products");
const {
  generatedCostCode,
  uniqueCostCode,
} = require("../domain/cost-item-identity");

const OPERATION_TYPES = new Set([
  "REPLACE_PRODUCT_COST_RECIPE",
  "CHANGE_SELECTED_OFFER",
  "REASSIGN_PRODUCT_COST",
  "ASSIGN_PRODUCT_COST",
  "REMOVE_PRODUCT_COST_COMPONENT",
  "CREATE_COST_ITEM_FROM_OFFER_AND_ASSIGN",
  "REPLACE_COST_ITEM",
  "SPLIT_COST_MAPPINGS",
  "MANUAL_TO_LIVE",
  "REPLACE_SUPPLIER_OFFER",
  "ARCHIVE_COST_ITEM",
  "HARD_DELETE_COST_ITEM",
  "REPAIR_ORPHAN",
  "QUARANTINE_ORPHAN",
  "CREATE_MANUAL_COST",
  "EDIT_MANUAL_COST",
]);
const MARKETPLACES = new Set(["TRENDYOL", "HEPSIBURADA"]);
const PHYSICAL_SUPPLIERS = new Set([
  "FILE_MARKET",
  "BIZIM_MARKET",
  "BIM",
  "ROSSMANN",
  "OTHER",
]);
const ORPHAN_TABLES = new Set([
  "PRODUCT_COST_MAPPINGS",
  "COST_ITEM_FILE_LINKS",
]);

function required(value, field) {
  const normalized = String(value ?? "").trim();
  if (!normalized)
    throw new AppError(`${field} zorunludur`, 400, "VALIDATION_ERROR");
  return normalized;
}

function positiveId(value, field) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0)
    throw new AppError(`${field} geçersizdir`, 400, "VALIDATION_ERROR");
  return number;
}

function stableValue(value) {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, stableValue(value[key])]),
  );
}

function fingerprint(value) {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(stableValue(value)))
    .digest("hex");
}

function normalizedType(value) {
  const type = required(value, "operationType").toUpperCase();
  if (!OPERATION_TYPES.has(type))
    throw new AppError(
      "Maliyet operasyonu desteklenmiyor",
      400,
      "UNSUPPORTED_COST_OPERATION",
    );
  return type;
}

function normalizedMarketplace(value) {
  const marketplace = required(value, "marketplace").toUpperCase();
  if (!MARKETPLACES.has(marketplace))
    throw new AppError("Marketplace geçersizdir", 400, "VALIDATION_ERROR");
  return marketplace;
}

function normalizedPhysicalSupplier(value) {
  const supplier = required(value, "physicalSupplierCode").toUpperCase();
  if (!PHYSICAL_SUPPLIERS.has(supplier))
    throw new AppError("Fiziki tedarikçi geçersizdir", 400, "VALIDATION_ERROR");
  return supplier;
}

function positiveNumber(value, field, { allowZero = false } = {}) {
  const number = Number(value);
  if (!Number.isFinite(number) || (allowZero ? number < 0 : number <= 0))
    throw new AppError(`${field} geçersizdir`, 400, "VALIDATION_ERROR");
  return number;
}

function positiveInteger(value, field) {
  const normalized = required(value, field);
  const number = Number(normalized);
  if (!Number.isSafeInteger(number) || number < 1)
    throw new AppError(
      `${field} pozitif tam sayı olmalıdır`,
      400,
      "VALIDATION_ERROR",
    );
  return number;
}

class CostIntegrityService {
  constructor({ db, withTransaction, costEngine }) {
    this.db = db;
    this.withTransaction = withTransaction;
    this.costEngine = costEngine;
  }

  async legacyBackfillPreview(queryable = this.db) {
    const rows = (
      await queryable.query(
        `SELECT l.id AS legacy_link_id,l.cost_item_code,l.file_market_item_id,
                ci.id AS cost_item_id,ci.item_name,ci.unit_cost,
                f.supplier_code,f.product_name AS supplier_product_name,
                f.current_price,f.availability,
                canonical.id AS canonical_relation_id,
                canonical.cost_item_id AS canonical_cost_item_id,
                canonical.status AS canonical_status,
                canonical.is_selected,
                (SELECT COUNT(*)::int FROM cost_item_supplier_offers existing
                 WHERE existing.cost_item_id=ci.id
                   AND existing.status='APPROVED') AS canonical_item_relation_count,
                COUNT(*) OVER(PARTITION BY l.file_market_item_id)::int AS parallel_count
         FROM cost_item_file_links l
         LEFT JOIN cost_items ci ON ci.item_code=l.cost_item_code
         LEFT JOIN file_market_items f ON f.id=l.file_market_item_id
         LEFT JOIN cost_item_supplier_offers canonical
           ON canonical.supplier_offer_id=l.file_market_item_id
          AND canonical.status='APPROVED'
         WHERE l.status='APPROVED'
         ORDER BY l.id`,
      )
    ).rows;
    const classified = rows.map((row) => {
      let classification = "SAFE";
      if (!row.cost_item_id || !row.file_market_item_id || !row.supplier_code)
        classification = "ORPHAN";
      else if (
        row.canonical_relation_id &&
        Number(row.canonical_cost_item_id) !== Number(row.cost_item_id)
      )
        classification = "CONFLICT";
      else if (
        Number(row.canonical_item_relation_count) > 0 &&
        !row.canonical_relation_id
      )
        classification = "CONFLICT";
      else if (Number(row.parallel_count) > 1) classification = "PARALLEL";
      else if (row.canonical_relation_id) classification = "EXISTING";
      return {
        ...row,
        cost_item_id: row.cost_item_id ? Number(row.cost_item_id) : null,
        file_market_item_id: row.file_market_item_id
          ? Number(row.file_market_item_id)
          : null,
        classification,
      };
    });
    const counts = classified.reduce(
      (result, row) => {
        result.total++;
        result[row.classification.toLowerCase()]++;
        return result;
      },
      { total: 0, safe: 0, conflict: 0, orphan: 0, parallel: 0, existing: 0 },
    );
    const preview = { counts, rows: classified };
    return { ...preview, previewFingerprint: fingerprint(preview) };
  }

  async applyLegacyBackfill(input) {
    const actor = required(input.actor, "actor");
    const reason = required(input.reason, "reason");
    const idempotencyKey = required(input.idempotencyKey, "idempotencyKey");
    const expectedFingerprint = required(
      input.previewFingerprint,
      "previewFingerprint",
    );
    return this.withTransaction(async (client) => {
      await this._lockIdempotency(client, idempotencyKey);
      const previous = await this._idempotentResult(client, idempotencyKey);
      if (previous) return previous;
      const preview = await this.legacyBackfillPreview(client);
      this._assertFresh(preview.previewFingerprint, expectedFingerprint);
      const safeRows = preview.rows.filter(
        (row) => row.classification === "SAFE",
      );
      if (
        input.confirmedSafeCount !== undefined &&
        Number(input.confirmedSafeCount) !== safeRows.length
      )
        throw new AppError(
          "Onaylanan backfill sayısı güncel preview ile eşleşmiyor",
          409,
          "STALE_PREVIEW",
        );
      const operation = await this._startOperation(client, {
        operationType: "LEGACY_CANONICAL_BACKFILL",
        actor,
        reason,
        idempotencyKey,
        previewFingerprint: expectedFingerprint,
        payload: { confirmedSafeCount: safeRows.length },
        targetType: "legacy_supplier_links",
      });
      for (const row of safeRows)
        await client.query(
          `INSERT INTO cost_item_supplier_offers(
             cost_item_id,supplier_offer_id,status,is_selected,approved_by,
             approved_at,selected_by,selected_at,selection_reason
           )VALUES($1,$2,'APPROVED',TRUE,$3,NOW(),$3,NOW(),$4)
           ON CONFLICT(cost_item_id,supplier_offer_id) DO NOTHING`,
          [row.cost_item_id, row.file_market_item_id, actor, reason],
        );
      return this._finishOperation(client, operation.id, {
        before: { legacyLinks: preview.counts.total },
        after: {
          inserted: safeRows.length,
          unitCostChanged: false,
          skipped: preview.counts.total - safeRows.length,
        },
      });
    });
  }

  async preview(operationType, payload = {}, queryable = this.db) {
    const type = normalizedType(operationType);
    const state = await this._operationState(queryable, type, payload, false);
    const preview = { operationType: type, ...state };
    return { ...preview, previewFingerprint: fingerprint(preview) };
  }

  async apply(input) {
    const operationType = normalizedType(input.operationType);
    const actor = required(input.actor, "actor");
    const reason = required(input.reason, "reason");
    const idempotencyKey = required(input.idempotencyKey, "idempotencyKey");
    const expectedFingerprint = required(
      input.previewFingerprint,
      "previewFingerprint",
    );
    return this.withTransaction(async (client) => {
      await this._lockIdempotency(client, idempotencyKey);
      const previous = await this._idempotentResult(client, idempotencyKey);
      if (previous) return previous;
      const state = await this._operationState(
        client,
        operationType,
        input.payload || {},
        true,
      );
      const current = { operationType, ...state };
      this._assertFresh(fingerprint(current), expectedFingerprint);
      if (
        input.confirmedMappingCount !== undefined &&
        Number(input.confirmedMappingCount) !==
          Number(state.impact.mappingCount)
      )
        throw new AppError(
          "Onaylanan mapping sayısı güncel etkiyle eşleşmiyor",
          409,
          "STALE_PREVIEW",
        );
      const operation = await this._startOperation(client, {
        operationType,
        actor,
        reason,
        idempotencyKey,
        previewFingerprint: expectedFingerprint,
        payload: input.payload || {},
        targetType: state.target.type,
        targetId: state.target.id,
      });
      const result = await this._execute(client, operationType, state, {
        actor,
        reason,
        operationId: operation.id,
      });
      await this._recalculate(client, result.affectedMappings || []);
      if (operationType === "REPLACE_PRODUCT_COST_RECIPE")
        result.after.product = (
          await client.query(
            `SELECT calculated_product_cost,desi,manual_desi_override,min_price,
                  calculated_net_profit,data_complete FROM products
           WHERE marketplace=$1 AND barcode=$2`,
            [state.payload.marketplace, state.payload.barcode],
          )
        ).rows[0];
      return this._finishOperation(client, operation.id, {
        before: state.before,
        after: result.after,
      });
    });
  }

  async reverse(operationId, input) {
    const actor = required(input.actor, "actor");
    const reason = required(input.reason, "reason");
    const idempotencyKey = required(input.idempotencyKey, "idempotencyKey");
    return this.withTransaction(async (client) => {
      await this._lockIdempotency(client, idempotencyKey);
      const previous = await this._idempotentResult(client, idempotencyKey);
      if (previous) return previous;
      const original = (
        await client.query(
          `SELECT * FROM cost_integrity_operations
           WHERE id=$1 AND status='APPLIED' FOR UPDATE`,
          [positiveId(operationId, "operationId")],
        )
      ).rows[0];
      if (!original)
        throw new AppError(
          "Geri alınabilir operasyon bulunamadı",
          404,
          "COST_OPERATION_NOT_REVERSIBLE",
        );
      if (original.operation_type === "HARD_DELETE_COST_ITEM")
        throw new AppError(
          "Kalıcı silme geri alınamaz",
          409,
          "COST_OPERATION_NOT_REVERSIBLE",
        );
      const reversal = await this._startOperation(client, {
        operationType: `REVERSE_${original.operation_type}`,
        actor,
        reason,
        idempotencyKey,
        payload: { operationId: Number(original.id) },
        targetType: original.target_type,
        targetId: original.target_id,
        reversesOperationId: original.id,
      });
      let affectedMappings;
      if (original.operation_type === "REPLACE_PRODUCT_COST_RECIPE")
        affectedMappings = await this._reverseRecipe(client, original);
      else if (original.operation_type === "CREATE_MANUAL_COST")
        affectedMappings = await this._reverseManualCreate(client, original);
      else if (
        original.operation_type === "CREATE_COST_ITEM_FROM_OFFER_AND_ASSIGN"
      )
        affectedMappings = await this._reverseLiveCostCreate(client, original);
      else if (original.operation_type === "ASSIGN_PRODUCT_COST")
        affectedMappings = await this._reverseAssignedMapping(client, original);
      else if (original.operation_type === "REMOVE_PRODUCT_COST_COMPONENT")
        affectedMappings = await this._reverseRemovedComponent(
          client,
          original,
        );
      else if (original.operation_type === "REASSIGN_PRODUCT_COST")
        affectedMappings = await this._reverseReassignedComponent(
          client,
          original,
        );
      else
        affectedMappings = await this._restoreSnapshot(
          client,
          original.before_snapshot,
          actor,
          reason,
          original,
        );
      await this._recalculate(client, affectedMappings);
      await client.query(
        `UPDATE cost_integrity_operations
         SET status='REVERSED',reversed_at=NOW(),reversed_by=$2,
             reversal_reason=$3 WHERE id=$1`,
        [original.id, actor, reason],
      );
      return this._finishOperation(client, reversal.id, {
        before: original.after_snapshot,
        after: original.before_snapshot,
      });
    });
  }

  async hardDeleteEligibility(costItemId, queryable = this.db) {
    const id = positiveId(costItemId, "costItemId");
    const item = await this._costItem(queryable, id);
    const counts = (
      await queryable.query(
        `SELECT
          (SELECT COUNT(*)::int FROM product_cost_mappings WHERE cost_item_code=$1) mappings,
          (SELECT COUNT(*)::int FROM cost_item_file_links WHERE cost_item_code=$1) legacy_links,
          (SELECT COUNT(*)::int FROM cost_item_supplier_offers WHERE cost_item_id=$2) supplier_relations,
          (SELECT COUNT(*)::int FROM cost_item_aliases WHERE canonical_cost_item_id=$2) aliases,
          (SELECT COUNT(*)::int FROM supplier_cost_sync_events WHERE cost_item_code=$1) history,
          (SELECT COUNT(*)::int FROM cost_integrity_operations
            WHERE target_type='cost_item' AND target_id=$2::text) operations`,
        [item.item_code, id],
      )
    ).rows[0];
    const normalized = Object.fromEntries(
      Object.entries(counts).map(([key, value]) => [key, Number(value)]),
    );
    const eligible = Object.values(normalized).every((value) => value === 0);
    return {
      costItem: item,
      dependencies: normalized,
      eligible,
      reason: eligible ? null : "COST_ITEM_HAS_DEPENDENCIES",
    };
  }

  async searchCostItems({ search = "", page = 1, limit = 25 } = {}) {
    const safePage = Math.max(Number(page) || 1, 1);
    const safeLimit = Math.min(Math.max(Number(limit) || 25, 1), 100);
    const normalizedSearch = String(search).trim();
    const params = [];
    const where = ["ci.lifecycle_status='ACTIVE'"];
    if (normalizedSearch) {
      params.push(`%${normalizedSearch}%`);
      where.push("(ci.item_name ILIKE $1 OR ci.item_code ILIKE $1)");
    }
    const total = await this.db.query(
      `SELECT COUNT(*)::int AS total FROM cost_items ci WHERE ${where.join(" AND ")}`,
      params,
    );
    params.push(safeLimit, (safePage - 1) * safeLimit);
    const rows = await this.db.query(
      `SELECT ci.*,
              selected.supplier_offer_id,
              offer.product_name AS supplier_product_name,
              offer.supplier_code,offer.offer_type,offer.availability,
              offer.checked_at,offer.last_seen_at,
              (SELECT COUNT(*)::int FROM product_cost_mappings pcm
               WHERE pcm.cost_item_code=ci.item_code) AS mapping_count
       FROM cost_items ci
       LEFT JOIN cost_item_supplier_offers selected
         ON selected.cost_item_id=ci.id AND selected.status='APPROVED'
        AND selected.is_selected=TRUE
       LEFT JOIN file_market_items offer ON offer.id=selected.supplier_offer_id
       WHERE ${where.join(" AND ")}
       ORDER BY ci.item_name,ci.id
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    return {
      items: rows.rows,
      total: Number(total.rows[0].total),
      page: safePage,
      limit: safeLimit,
    };
  }

  async costItemContext(costItemId) {
    const item = await this._costItem(
      this.db,
      positiveId(costItemId, "costItemId"),
    );
    const [mappings, relations, eligibility, operations] = await Promise.all([
      this._mappings(this.db, item.item_code),
      this.db.query(
        `SELECT relation.*,offer.product_name,offer.current_price,
                offer.supplier_code,offer.offer_type,offer.physical_supplier_code,
                offer.availability,offer.checked_at,offer.last_seen_at,offer.source_url
         FROM cost_item_supplier_offers relation
         JOIN file_market_items offer ON offer.id=relation.supplier_offer_id
         WHERE relation.cost_item_id=$1 ORDER BY relation.is_selected DESC,relation.id`,
        [item.id],
      ),
      this.hardDeleteEligibility(item.id),
      this.db.query(
        `SELECT id,operation_type,status,actor,reason,created_at,reversed_at
         FROM cost_integrity_operations
         WHERE target_type='cost_item' AND target_id=$1
         ORDER BY created_at DESC LIMIT 20`,
        [String(item.id)],
      ),
    ]);
    return {
      costItem: item,
      mappings,
      supplierOffers: relations.rows,
      hardDeleteEligibility: eligibility,
      recentOperations: operations.rows,
    };
  }

  async operation(operationId) {
    const row = (
      await this.db.query(
        `SELECT id,batch_id,operation_type,actor,reason,target_type,target_id,
                status,created_at,reversed_at,reversal_reason
         FROM cost_integrity_operations WHERE id=$1`,
        [positiveId(operationId, "operationId")],
      )
    ).rows[0];
    if (!row)
      throw new AppError(
        "Maliyet operasyonu bulunamadı",
        404,
        "COST_OPERATION_NOT_FOUND",
      );
    return row;
  }

  async reviewQueue({
    category = "parallel",
    search = "",
    page = 1,
    limit = 25,
  } = {}) {
    const safeCategory = String(category || "parallel");
    const safePage = Math.max(Number(page) || 1, 1);
    const safeLimit = Math.min(Math.max(Number(limit) || 25, 1), 50);
    const normalizedSearch = String(search || "").trim();
    const summary = await this._reviewSummary(this.db);
    const loaders = {
      parallel: () =>
        this._reviewParallel({
          search: normalizedSearch,
          page: safePage,
          limit: safeLimit,
        }),
      "orphan-mappings": () =>
        this._reviewOrphanMappings({
          search: normalizedSearch,
          page: safePage,
          limit: safeLimit,
        }),
      "orphan-links": () =>
        this._reviewOrphanLinks({
          search: normalizedSearch,
          page: safePage,
          limit: safeLimit,
        }),
      "source-anomalies": () =>
        this._reviewSourceAnomalies({
          search: normalizedSearch,
          page: safePage,
          limit: safeLimit,
        }),
      "manual-live": () =>
        this._reviewManualLive({
          search: normalizedSearch,
          page: safePage,
          limit: safeLimit,
        }),
      duplicates: () =>
        this._reviewDuplicateCandidates({
          search: normalizedSearch,
          page: safePage,
          limit: safeLimit,
        }),
    };
    const selectedCategory = loaders[safeCategory] ? safeCategory : "parallel";
    const result = await loaders[selectedCategory]();
    return {
      summary,
      definitions: {
        parallel:
          "Aynı tedarikçi kaydı birden fazla legacy maliyet bağlantısında görünüyor.",
        "orphan-mappings":
          "Marketplace mapping mevcut ama bağlı olduğu canonical maliyet kalemi bulunamıyor.",
        "orphan-links":
          "Legacy supplier link onaylı görünüyor ama maliyet kalemi veya supplier kaydı eksik.",
        "source-anomalies":
          "Seçili canonical supplier kaynağı unavailable veya kontrol tarihi eskimiş görünüyor.",
        "manual-live":
          "Manual/Diğer maliyet kalemi için kullanıcı incelemesi gerektiren canlı tedarikçi adayı var.",
        duplicates:
          "Aynı fiziksel ürün olabilir diye incelenecek canonical maliyet adayları. Fuzzy benzerlik karar değildir.",
      },
      category: selectedCategory,
      page: safePage,
      limit: safeLimit,
      search: normalizedSearch,
      total: result.total,
      items: result.items,
    };
  }

  async _reviewSummary(queryable) {
    const summary = (
      await queryable.query(
        `WITH duplicate_keys AS (
           SELECT lower(regexp_replace(coalesce(item_name,''),'[^[:alnum:]]','','g')) AS normalized_key
           FROM cost_items
           WHERE lifecycle_status='ACTIVE'
           GROUP BY 1
           HAVING COUNT(*) > 1 AND length(lower(regexp_replace(coalesce(item_name,''),'[^[:alnum:]]','','g'))) >= 8
         )
         SELECT
          (SELECT COUNT(*)::int FROM cost_item_file_links WHERE status='APPROVED') AS approved_legacy_links,
          (SELECT COUNT(*)::int FROM cost_item_supplier_offers WHERE status='APPROVED') AS canonical_relations,
          (SELECT COUNT(*)::int FROM cost_item_supplier_offers WHERE status='APPROVED' AND is_selected=TRUE) AS selected_relations,
          (SELECT COUNT(*)::int FROM (
             SELECT file_market_item_id FROM cost_item_file_links
             WHERE status='APPROVED' AND file_market_item_id IS NOT NULL
             GROUP BY file_market_item_id HAVING COUNT(*) > 1
           ) groups) AS parallel_groups,
          (SELECT COALESCE(SUM(link_count),0)::int FROM (
             SELECT COUNT(*) AS link_count FROM cost_item_file_links
             WHERE status='APPROVED' AND file_market_item_id IS NOT NULL
             GROUP BY file_market_item_id HAVING COUNT(*) > 1
           ) groups) AS parallel_rows,
          (SELECT COUNT(*)::int FROM product_cost_mappings pcm
             LEFT JOIN cost_items ci ON ci.item_code=pcm.cost_item_code
             WHERE ci.id IS NULL) AS orphan_mappings,
          (SELECT COUNT(*)::int FROM cost_item_file_links l
             LEFT JOIN cost_items ci ON ci.item_code=l.cost_item_code
             LEFT JOIN file_market_items f ON f.id=l.file_market_item_id
             WHERE l.status='APPROVED' AND (ci.id IS NULL OR f.id IS NULL)) AS orphan_legacy_links,
          (SELECT COUNT(*)::int FROM (
             SELECT cost_item_id FROM cost_item_supplier_offers
             WHERE status='APPROVED' AND is_selected=TRUE
             GROUP BY cost_item_id HAVING COUNT(*) > 1
           ) selected_conflicts) AS selected_conflicts,
          (SELECT COUNT(*)::int FROM (
             SELECT cost_item_id FROM cost_item_supplier_offers
             WHERE status='APPROVED'
             GROUP BY cost_item_id
             HAVING SUM(CASE WHEN is_selected THEN 1 ELSE 0 END)=0
           ) zero_selected) AS zero_selected_relations,
          (SELECT COUNT(*)::int FROM cost_item_supplier_offers relation
             LEFT JOIN file_market_items offer ON offer.id=relation.supplier_offer_id
             WHERE relation.status='APPROVED' AND relation.is_selected=TRUE
               AND (offer.id IS NULL
                    OR offer.availability IS DISTINCT FROM 'AVAILABLE'
                    OR offer.checked_at < NOW() - INTERVAL '30 days')) AS source_anomalies,
          (SELECT COUNT(*)::int FROM cost_items
             WHERE lifecycle_status='ACTIVE'
               AND COALESCE(price_source,'MANUAL') IN ('MANUAL','OTHER')) AS manual_live_candidates,
          (SELECT COUNT(*)::int FROM duplicate_keys) AS duplicate_candidates,
          (SELECT COUNT(*)::int FROM cost_items ci
             JOIN product_cost_mappings pcm ON pcm.cost_item_code=ci.item_code
             WHERE ci.lifecycle_status='ARCHIVED') AS archived_active_mappings`,
      )
    ).rows[0];
    return Object.fromEntries(
      Object.entries(summary).map(([key, value]) => [key, Number(value) || 0]),
    );
  }

  _reviewPagination(page, limit) {
    return {
      limit,
      offset: (page - 1) * limit,
    };
  }

  _searchClause(search, expressions, params) {
    if (!search) return "";
    params.push(`%${search}%`);
    const marker = `$${params.length}`;
    return ` AND (${expressions.map((expression) => `${expression} ILIKE ${marker}`).join(" OR ")})`;
  }

  async _reviewParallel({ search, page, limit }) {
    const { offset } = this._reviewPagination(page, limit);
    const params = [];
    const searchClause = this._searchClause(
      search,
      ["f.product_name", "f.supplier_code", "ci.item_code", "ci.item_name"],
      params,
    );
    const total = (
      await this.db.query(
        `SELECT COUNT(*)::int AS total FROM (
           SELECT l.file_market_item_id
           FROM cost_item_file_links l
           JOIN file_market_items f ON f.id=l.file_market_item_id
           LEFT JOIN cost_items ci ON ci.item_code=l.cost_item_code
           WHERE l.status='APPROVED' AND l.file_market_item_id IS NOT NULL${searchClause}
           GROUP BY l.file_market_item_id
           HAVING COUNT(*) > 1
         ) groups`,
        params,
      )
    ).rows[0].total;
    params.push(limit, offset);
    const rows = (
      await this.db.query(
        `WITH groups AS (
           SELECT l.file_market_item_id,COUNT(*)::int AS legacy_link_count
           FROM cost_item_file_links l
           JOIN file_market_items f ON f.id=l.file_market_item_id
           LEFT JOIN cost_items ci ON ci.item_code=l.cost_item_code
           WHERE l.status='APPROVED' AND l.file_market_item_id IS NOT NULL${searchClause}
           GROUP BY l.file_market_item_id
           HAVING COUNT(*) > 1
           ORDER BY COUNT(*) DESC,l.file_market_item_id
           LIMIT $${params.length - 1} OFFSET $${params.length}
         )
         SELECT g.file_market_item_id AS supplier_offer_id,
                g.legacy_link_count,
                f.supplier_code,f.product_name AS supplier_product_name,
                f.current_price,f.availability,f.checked_at,f.last_seen_at,
                json_agg(
                  json_build_object(
                    'legacyLinkId',l.id,
                    'costItemCode',l.cost_item_code,
                    'costItemId',ci.id,
                    'itemName',ci.item_name,
                    'unitCost',ci.unit_cost,
                    'unitDesi',ci.unit_desi,
                    'lifecycleStatus',ci.lifecycle_status,
                    'canonicalRelationId',relation.id,
                    'selected',COALESCE(relation.is_selected,FALSE),
                    'mappingCount',(SELECT COUNT(*)::int FROM product_cost_mappings pcm WHERE pcm.cost_item_code=l.cost_item_code),
                    'trendyolMappings',(SELECT COUNT(*)::int FROM product_cost_mappings pcm WHERE pcm.cost_item_code=l.cost_item_code AND pcm.marketplace='TRENDYOL'),
                    'hbMappings',(SELECT COUNT(*)::int FROM product_cost_mappings pcm WHERE pcm.cost_item_code=l.cost_item_code AND pcm.marketplace='HEPSIBURADA')
                  )
                  ORDER BY ci.item_name,l.id
                ) AS legacy_links
         FROM groups g
         JOIN file_market_items f ON f.id=g.file_market_item_id
         JOIN cost_item_file_links l ON l.file_market_item_id=g.file_market_item_id AND l.status='APPROVED'
         LEFT JOIN cost_items ci ON ci.item_code=l.cost_item_code
         LEFT JOIN cost_item_supplier_offers relation
           ON relation.cost_item_id=ci.id
          AND relation.supplier_offer_id=l.file_market_item_id
          AND relation.status='APPROVED'
         GROUP BY g.file_market_item_id,g.legacy_link_count,f.id
         ORDER BY g.legacy_link_count DESC,g.file_market_item_id`,
        params,
      )
    ).rows;
    return {
      total: Number(total),
      items: rows.map((row) => ({ type: "parallel", ...row })),
    };
  }

  async _reviewOrphanMappings({ search, page, limit }) {
    const { offset } = this._reviewPagination(page, limit);
    const params = [];
    const searchClause = this._searchClause(
      search,
      ["pcm.barcode", "pcm.cost_item_code", "p.product_name"],
      params,
    );
    const total = (
      await this.db.query(
        `SELECT COUNT(*)::int AS total
         FROM product_cost_mappings pcm
         LEFT JOIN cost_items ci ON ci.item_code=pcm.cost_item_code
         LEFT JOIN products p ON p.marketplace=pcm.marketplace AND p.barcode=pcm.barcode
         WHERE ci.id IS NULL${searchClause}`,
        params,
      )
    ).rows[0].total;
    params.push(limit, offset);
    const rows = (
      await this.db.query(
        `SELECT pcm.id AS mapping_id,pcm.marketplace,pcm.barcode,pcm.cost_item_code,
                pcm.quantity,p.product_name,p.my_price,p.manual_desi_override
         FROM product_cost_mappings pcm
         LEFT JOIN cost_items ci ON ci.item_code=pcm.cost_item_code
         LEFT JOIN products p ON p.marketplace=pcm.marketplace AND p.barcode=pcm.barcode
         WHERE ci.id IS NULL${searchClause}
         ORDER BY pcm.marketplace,pcm.barcode
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
      )
    ).rows;
    return {
      total: Number(total),
      items: rows.map((row) => ({ type: "orphan-mapping", ...row })),
    };
  }

  async _reviewOrphanLinks({ search, page, limit }) {
    const { offset } = this._reviewPagination(page, limit);
    const params = [];
    const searchClause = this._searchClause(
      search,
      ["l.cost_item_code", "f.product_name", "f.supplier_code"],
      params,
    );
    const total = (
      await this.db.query(
        `SELECT COUNT(*)::int AS total
         FROM cost_item_file_links l
         LEFT JOIN cost_items ci ON ci.item_code=l.cost_item_code
         LEFT JOIN file_market_items f ON f.id=l.file_market_item_id
         WHERE l.status='APPROVED' AND (ci.id IS NULL OR f.id IS NULL)${searchClause}`,
        params,
      )
    ).rows[0].total;
    params.push(limit, offset);
    const rows = (
      await this.db.query(
        `SELECT l.id AS legacy_link_id,l.cost_item_code,l.file_market_item_id,
                CASE WHEN ci.id IS NULL THEN TRUE ELSE FALSE END AS missing_cost_item,
                CASE WHEN f.id IS NULL THEN TRUE ELSE FALSE END AS missing_supplier_offer,
                f.supplier_code,f.product_name AS supplier_product_name,
                f.current_price,f.availability,f.checked_at
         FROM cost_item_file_links l
         LEFT JOIN cost_items ci ON ci.item_code=l.cost_item_code
         LEFT JOIN file_market_items f ON f.id=l.file_market_item_id
         WHERE l.status='APPROVED' AND (ci.id IS NULL OR f.id IS NULL)${searchClause}
         ORDER BY l.id
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
      )
    ).rows;
    return {
      total: Number(total),
      items: rows.map((row) => ({ type: "orphan-link", ...row })),
    };
  }

  async _reviewSourceAnomalies({ search, page, limit }) {
    const { offset } = this._reviewPagination(page, limit);
    const params = [];
    const searchClause = this._searchClause(
      search,
      ["ci.item_code", "ci.item_name", "f.product_name", "f.supplier_code"],
      params,
    );
    const where = `relation.status='APPROVED' AND relation.is_selected=TRUE
      AND (f.id IS NULL
           OR f.availability IS DISTINCT FROM 'AVAILABLE'
           OR f.checked_at < NOW() - INTERVAL '30 days')${searchClause}`;
    const total = (
      await this.db.query(
        `SELECT COUNT(*)::int AS total
         FROM cost_item_supplier_offers relation
         JOIN cost_items ci ON ci.id=relation.cost_item_id
         LEFT JOIN file_market_items f ON f.id=relation.supplier_offer_id
         WHERE ${where}`,
        params,
      )
    ).rows[0].total;
    params.push(limit, offset);
    const rows = (
      await this.db.query(
        `SELECT relation.id AS relation_id,relation.cost_item_id,ci.item_code,
                ci.item_name,ci.unit_cost,ci.unit_desi,
                relation.supplier_offer_id,f.supplier_code,
                f.product_name AS supplier_product_name,f.current_price,
                f.availability,f.checked_at,f.last_seen_at,
                (SELECT COUNT(*)::int FROM product_cost_mappings pcm WHERE pcm.cost_item_code=ci.item_code) AS mapping_count,
                (SELECT COUNT(*)::int FROM product_cost_mappings pcm WHERE pcm.cost_item_code=ci.item_code AND pcm.marketplace='TRENDYOL') AS trendyol_mappings,
                (SELECT COUNT(*)::int FROM product_cost_mappings pcm WHERE pcm.cost_item_code=ci.item_code AND pcm.marketplace='HEPSIBURADA') AS hb_mappings
         FROM cost_item_supplier_offers relation
         JOIN cost_items ci ON ci.id=relation.cost_item_id
         LEFT JOIN file_market_items f ON f.id=relation.supplier_offer_id
         WHERE ${where}
         ORDER BY f.checked_at NULLS FIRST,relation.id
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
      )
    ).rows;
    return {
      total: Number(total),
      items: rows.map((row) => ({ type: "source-anomaly", ...row })),
    };
  }

  async _reviewManualLive({ search, page, limit }) {
    const { offset } = this._reviewPagination(page, limit);
    const params = [];
    const searchClause = this._searchClause(
      search,
      ["ci.item_code", "ci.item_name"],
      params,
    );
    const where = `ci.lifecycle_status='ACTIVE'
      AND COALESCE(ci.price_source,'MANUAL') IN ('MANUAL','OTHER')${searchClause}`;
    const total = (
      await this.db.query(
        `SELECT COUNT(*)::int AS total FROM cost_items ci WHERE ${where}`,
        params,
      )
    ).rows[0].total;
    params.push(limit, offset);
    const rows = (
      await this.db.query(
        `SELECT ci.id AS cost_item_id,ci.item_code,ci.item_name,
                ci.unit_cost,ci.unit_desi,ci.price_source,
                (SELECT COUNT(*)::int FROM product_cost_mappings pcm WHERE pcm.cost_item_code=ci.item_code) AS mapping_count,
                candidate.id AS candidate_offer_id,candidate.supplier_code,
                candidate.product_name AS candidate_product_name,
                candidate.current_price AS candidate_price,
                candidate.availability AS candidate_availability,
                candidate.checked_at AS candidate_checked_at,
                CASE
                  WHEN lower(candidate.product_name)=lower(ci.item_name) THEN 'STRONG'
                  WHEN candidate.id IS NOT NULL THEN 'SUPPORTING'
                  ELSE 'REVIEW'
                END AS evidence_tier
         FROM cost_items ci
         LEFT JOIN LATERAL (
           SELECT f.*
           FROM file_market_items f
           WHERE f.availability='AVAILABLE'
             AND f.current_price IS NOT NULL
             AND (
               lower(f.product_name)=lower(ci.item_name)
               OR lower(f.product_name) LIKE '%' || lower(split_part(ci.item_name,' ',1)) || '%'
             )
           ORDER BY CASE WHEN lower(f.product_name)=lower(ci.item_name) THEN 0 ELSE 1 END,
                    f.checked_at DESC NULLS LAST
           LIMIT 1
         ) candidate ON TRUE
         WHERE ${where}
         ORDER BY candidate.id NULLS LAST,ci.item_name
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
      )
    ).rows;
    return {
      total: Number(total),
      items: rows.map((row) => ({ type: "manual-live", ...row })),
    };
  }

  async _reviewDuplicateCandidates({ search, page, limit }) {
    const { offset } = this._reviewPagination(page, limit);
    const params = [];
    const searchClause = this._searchClause(
      search,
      ["ci.item_code", "ci.item_name"],
      params,
    );
    const activeCte = `SELECT ci.*,
              lower(regexp_replace(coalesce(ci.item_name,''),'[^[:alnum:]]','','g')) AS normalized_key
       FROM cost_items ci
       WHERE ci.lifecycle_status='ACTIVE'${searchClause}`;
    const total = (
      await this.db.query(
        `WITH active AS (${activeCte})
         SELECT COUNT(*)::int AS total FROM (
           SELECT normalized_key FROM active
           WHERE length(normalized_key) >= 8
           GROUP BY normalized_key HAVING COUNT(*) > 1
         ) keys`,
        params,
      )
    ).rows[0].total;
    params.push(limit, offset);
    const rows = (
      await this.db.query(
        `WITH active AS (${activeCte}),
         keys AS (
           SELECT normalized_key,COUNT(*)::int AS candidate_count
           FROM active
           WHERE length(normalized_key) >= 8
           GROUP BY normalized_key
           HAVING COUNT(*) > 1
           ORDER BY COUNT(*) DESC,normalized_key
           LIMIT $${params.length - 1} OFFSET $${params.length}
         )
         SELECT keys.normalized_key,keys.candidate_count,
                json_agg(
                  json_build_object(
                    'costItemId',active.id,
                    'itemCode',active.item_code,
                    'itemName',active.item_name,
                    'unitCost',active.unit_cost,
                    'unitDesi',active.unit_desi,
                    'priceSource',active.price_source,
                    'mappingCount',(SELECT COUNT(*)::int FROM product_cost_mappings pcm WHERE pcm.cost_item_code=active.item_code),
                    'supplierRelationCount',(SELECT COUNT(*)::int FROM cost_item_supplier_offers relation WHERE relation.cost_item_id=active.id AND relation.status='APPROVED')
                  )
                  ORDER BY active.item_name,active.id
                ) AS candidates
         FROM keys
         JOIN active ON active.normalized_key=keys.normalized_key
         GROUP BY keys.normalized_key,keys.candidate_count
         ORDER BY keys.candidate_count DESC,keys.normalized_key`,
        params,
      )
    ).rows;
    return {
      total: Number(total),
      items: rows.map((row) => ({
        type: "duplicate-candidate",
        evidenceTier: "REVIEW",
        warning:
          "Fuzzy veya normalize isim benzerliği tek başına aynı fiziksel ürün değildir.",
        ...row,
      })),
    };
  }

  async _operationState(queryable, type, payload, lock) {
    const suffix = lock ? " FOR UPDATE" : "";
    if (type === "REPLACE_PRODUCT_COST_RECIPE")
      return this._recipeState(queryable, payload, lock);
    if (type === "CREATE_MANUAL_COST") {
      const marketplace = normalizedMarketplace(payload.marketplace);
      const barcode = required(payload.barcode, "barcode");
      const itemName = required(payload.itemName, "itemName");
      const itemCode = required(payload.itemCode, "itemCode")
        .toUpperCase()
        .replace(/[^A-Z0-9_]/g, "_");
      const unitCost = positiveNumber(payload.unitCost, "unitCost");
      const unitDesi = positiveNumber(payload.unitDesi ?? 0, "unitDesi", {
        allowZero: true,
      });
      const quantity = positiveInteger(payload.quantity, "quantity");
      const physicalSupplierCode = normalizedPhysicalSupplier(
        payload.physicalSupplierCode,
      );
      const checkedAt = new Date(required(payload.checkedAt, "checkedAt"));
      if (Number.isNaN(checkedAt.getTime()))
        throw new AppError("checkedAt geçersizdir", 400, "VALIDATION_ERROR");
      const product = (
        await queryable.query(
          `SELECT * FROM products WHERE marketplace=$1 AND barcode=$2${suffix}`,
          [marketplace, barcode],
        )
      ).rows[0];
      if (!product)
        throw new AppError("Ürün bulunamadı", 404, "PRODUCT_NOT_FOUND");
      const existingCode = await queryable.query(
        `SELECT id FROM cost_items WHERE item_code=$1${suffix}`,
        [itemCode],
      );
      if (existingCode.rowCount)
        throw new AppError(
          "Bu maliyet kodu zaten kullanılıyor",
          409,
          "COST_ITEM_CODE_EXISTS",
        );
      const productMappings = await this._productRecipe(
        queryable,
        marketplace,
        barcode,
        lock,
      );
      let source = null;
      let sourceMapping = null;
      if (payload.sourceCostItemId) {
        source = await this._costItem(
          queryable,
          positiveId(payload.sourceCostItemId, "sourceCostItemId"),
          suffix,
        );
        sourceMapping = productMappings.find(
          (row) => Number(row.cost_item_id) === Number(source.id),
        );
        if (!sourceMapping)
          throw new AppError(
            "Kaynak mapping bulunamadı",
            404,
            "COST_MAPPING_NOT_FOUND",
          );
      } else if (productMappings.length && payload.addToRecipe !== true) {
        throw new AppError(
          "Üründe mevcut mapping var; değiştirilecek mapping seçilmelidir",
          409,
          "SOURCE_MAPPING_REQUIRED",
        );
      }
      const normalizedPayload = {
        marketplace,
        barcode,
        sourceCostItemId: source?.id || null,
        itemCode,
        itemName,
        unitCost,
        unitDesi,
        quantity,
        physicalSupplierCode,
        checkedAt: checkedAt.toISOString(),
        addToRecipe: payload.addToRecipe === true,
      };
      const before = this._snapshot({
        costItems: source ? [source] : [],
        mappings: productMappings,
      });
      return {
        payload: normalizedPayload,
        target: { type: "product", id: `${marketplace}:${barcode}` },
        before,
        impact: {
          ...this._assignmentImpact(
            sourceMapping || {
              marketplace,
              barcode,
              product_name: product.product_name,
              is_active: product.is_active,
              archived: product.archived,
            },
            {
              currentUnitCost:
                sourceMapping?.effective_unit_cost ?? source?.unit_cost ?? null,
              targetUnitCost: unitCost,
              currentQuantity: sourceMapping?.quantity ?? null,
              targetQuantity: quantity,
              currentUnitDesi: source?.unit_desi ?? null,
              targetUnitDesi: unitDesi,
              product,
              recipe: productMappings,
              sourceMapping,
            },
          ),
          createsCanonicalCostItem: true,
        },
        warnings: unitDesi > 0 ? [] : ["TARGET_DESI_MISSING"],
      };
    }
    if (type === "EDIT_MANUAL_COST") {
      const costItemId = positiveId(payload.costItemId, "costItemId");
      const supplierOfferId = positiveId(
        payload.supplierOfferId,
        "supplierOfferId",
      );
      const item = await this._costItem(queryable, costItemId, suffix);
      const offer = await this._supplierOffer(
        queryable,
        supplierOfferId,
        suffix,
      );
      if (offer.offer_type !== "MANUAL")
        throw new AppError(
          "Yalnız manuel maliyet kaynağı düzenlenebilir",
          409,
          "MANUAL_OFFER_REQUIRED",
        );
      const relations = await this._supplierRelations(
        queryable,
        costItemId,
        suffix,
      );
      if (
        !relations.some(
          (row) => Number(row.supplier_offer_id) === supplierOfferId,
        )
      )
        throw new AppError(
          "Manuel offer bu maliyet kalemine bağlı değildir",
          409,
          "SUPPLIER_OFFER_NOT_LINKED",
        );
      const itemName = required(payload.itemName, "itemName");
      const unitCost = positiveNumber(payload.unitCost, "unitCost");
      const physicalSupplierCode = normalizedPhysicalSupplier(
        payload.physicalSupplierCode,
      );
      const checkedAt = new Date(required(payload.checkedAt, "checkedAt"));
      if (Number.isNaN(checkedAt.getTime()))
        throw new AppError("checkedAt geçersizdir", 400, "VALIDATION_ERROR");
      const mappings = await this._mappings(queryable, item.item_code, suffix);
      const legacyLinks = await this._legacyLinks(
        queryable,
        item.item_code,
        lock,
      );
      return {
        payload: {
          costItemId,
          supplierOfferId,
          itemName,
          unitCost,
          physicalSupplierCode,
          checkedAt: checkedAt.toISOString(),
        },
        target: { type: "cost_item", id: costItemId },
        before: this._snapshot({
          costItems: [item],
          relations,
          mappings,
          offers: [offer],
          legacyLinks,
        }),
        impact: this._impact(mappings, item.unit_cost, unitCost),
        warnings: [],
      };
    }
    if (type === "REMOVE_PRODUCT_COST_COMPONENT") {
      const marketplace = normalizedMarketplace(payload.marketplace);
      const barcode = required(payload.barcode, "barcode");
      const mappingId = positiveId(payload.mappingId, "mappingId");
      const product = (
        await queryable.query(
          `SELECT * FROM products WHERE marketplace=$1 AND barcode=$2${suffix}`,
          [marketplace, barcode],
        )
      ).rows[0];
      if (!product)
        throw new AppError("Ürün bulunamadı", 404, "PRODUCT_NOT_FOUND");
      const recipe = await this._productRecipe(
        queryable,
        marketplace,
        barcode,
        lock,
      );
      const mapping = recipe.find((row) => Number(row.id) === mappingId);
      if (!mapping)
        throw new AppError(
          "Maliyet bileşeni bulunamadı",
          404,
          "COST_MAPPING_NOT_FOUND",
        );
      if (recipe.length <= 1)
        throw new AppError(
          "Son maliyet bileşeni bu akıştan kaldırılamaz",
          409,
          "LAST_PRODUCT_COST_COMPONENT",
        );
      const lineCost =
        Number(mapping.quantity) *
        Number(mapping.effective_unit_cost ?? mapping.unit_cost);
      const lineDesi =
        Number(mapping.quantity) * Number(mapping.unit_desi || 0);
      const recipeCost = recipe.reduce(
        (total, row) =>
          total +
          Number(row.quantity) *
            Number(row.effective_unit_cost ?? row.unit_cost),
        0,
      );
      const recipeDesi = recipe.reduce(
        (total, row) =>
          total + Number(row.quantity) * Number(row.unit_desi || 0),
        0,
      );
      return {
        payload: { marketplace, barcode, mappingId },
        target: { type: "product_mapping", id: mapping.id },
        before: this._snapshot({ mappings: recipe }),
        impact: {
          ...this._impact(
            [mapping],
            mapping.effective_unit_cost ?? mapping.unit_cost,
            null,
          ),
          removesComponent: true,
          componentName: mapping.item_name,
          currentQuantity: Number(mapping.quantity),
          currentLineCost: lineCost,
          currentTotalDesi: lineDesi,
          recipeCurrentCost: recipeCost,
          recipeTargetCost: recipeCost - lineCost,
          recipeCurrentDesi: recipeDesi,
          recipeTargetDesi: recipeDesi - lineDesi,
          manualDesiOverride:
            product.manual_desi_override == null
              ? null
              : Number(product.manual_desi_override),
        },
        warnings: [],
      };
    }
    if (type === "ASSIGN_PRODUCT_COST") {
      const marketplace = normalizedMarketplace(payload.marketplace);
      const barcode = required(payload.barcode, "barcode");
      const targetCostItemId = positiveId(
        payload.targetCostItemId,
        "targetCostItemId",
      );
      const quantity = positiveInteger(payload.quantity, "quantity");
      const product = (
        await queryable.query(
          `SELECT * FROM products WHERE marketplace=$1 AND barcode=$2${suffix}`,
          [marketplace, barcode],
        )
      ).rows[0];
      if (!product)
        throw new AppError("Ürün bulunamadı", 404, "PRODUCT_NOT_FOUND");
      const targetItem = await this._costItem(
        queryable,
        targetCostItemId,
        suffix,
      );
      const targetPricing = await this._mappingPricing(
        queryable,
        targetItem,
        quantity,
        lock,
      );
      const existing = await this._productRecipe(
        queryable,
        marketplace,
        barcode,
        lock,
      );
      if (existing.some((row) => row.cost_item_code === targetItem.item_code))
        throw new AppError(
          "Bu fiziki ürün zaten bağlı. Adedini değiştirebilirsiniz.",
          409,
          "TARGET_MAPPING_EXISTS",
        );
      const previewMapping = {
        marketplace,
        barcode,
        quantity,
        product_name: product.product_name,
        is_active: product.is_active,
        archived: product.archived,
      };
      return {
        payload: { marketplace, barcode, targetCostItemId, quantity },
        target: { type: "product_mapping", id: `${marketplace}:${barcode}` },
        before: this._snapshot({
          costItems: [targetItem],
          mappings: existing,
          offers: targetPricing.offer ? [targetPricing.offer] : [],
        }),
        impact: this._assignmentImpact(previewMapping, {
          currentUnitCost: null,
          targetUnitCost: targetPricing.unitCost,
          currentQuantity: null,
          targetQuantity: quantity,
          currentUnitDesi: null,
          targetUnitDesi: targetItem.unit_desi,
          product,
          recipe: existing,
          sourceMapping: null,
        }),
        warnings:
          Number(targetItem.unit_desi) > 0 ? [] : ["TARGET_DESI_MISSING"],
      };
    }
    if (type === "CREATE_COST_ITEM_FROM_OFFER_AND_ASSIGN") {
      const marketplace = normalizedMarketplace(payload.marketplace);
      const barcode = required(payload.barcode, "barcode");
      const supplierOfferId = positiveId(
        payload.supplierOfferId,
        "supplierOfferId",
      );
      const quantity = positiveInteger(payload.quantity, "quantity");
      const product = (
        await queryable.query(
          `SELECT * FROM products WHERE marketplace=$1 AND barcode=$2${suffix}`,
          [marketplace, barcode],
        )
      ).rows[0];
      if (!product)
        throw new AppError("Ürün bulunamadı", 404, "PRODUCT_NOT_FOUND");
      const existingMapping = await this._productRecipe(
        queryable,
        marketplace,
        barcode,
        lock,
      );
      let source = null;
      let sourceMapping = null;
      if (payload.sourceCostItemId) {
        source = await this._costItem(
          queryable,
          positiveId(payload.sourceCostItemId, "sourceCostItemId"),
          suffix,
        );
        sourceMapping = existingMapping.find(
          (row) => row.cost_item_code === source.item_code,
        );
        if (!sourceMapping)
          throw new AppError(
            "Kaynak mapping bulunamadı",
            404,
            "COST_MAPPING_NOT_FOUND",
          );
      } else if (existingMapping.length && payload.addToRecipe !== true)
        throw new AppError(
          "Ürün önizlemeden sonra başka bir maliyet kalemine bağlandı",
          409,
          "STALE_PREVIEW",
        );
      const offer = await this._supplierOffer(
        queryable,
        supplierOfferId,
        suffix,
      );
      if ((offer.offer_type || "LIVE") !== "LIVE")
        throw new AppError(
          "Yalnız canlı supplier offer için maliyet kalemi oluşturulabilir",
          409,
          "LIVE_SUPPLIER_OFFER_REQUIRED",
        );
      const identityOnly =
        offer.supplier_code === "GRATIS" &&
        (offer.availability === "UNAVAILABLE" ||
          (offer.availability === "AVAILABLE" &&
            (offer.current_price == null ||
              offer.raw_data?.historical_price_only)));
      if (offer.availability !== "AVAILABLE" && !identityOnly)
        throw new AppError(
          "Supplier offer kullanılabilir değil",
          409,
          "SUPPLIER_OFFER_NOT_AVAILABLE",
        );
      if (!identityOnly && !(Number(offer.current_price) > 0))
        throw new AppError(
          "Supplier offer fiyatı geçersizdir",
          409,
          "SUPPLIER_OFFER_PRICE_INVALID",
        );
      const lastSeenAt = new Date(offer.last_seen_at || offer.checked_at || 0);
      const oldestCurrent = Date.now() - 30 * 24 * 60 * 60 * 1000;
      if (
        !identityOnly &&
        (!lastSeenAt.getTime() || lastSeenAt.getTime() < oldestCurrent)
      )
        throw new AppError(
          "Supplier offer güncel değildir",
          409,
          "SUPPLIER_OFFER_STALE",
        );
      const relation = await queryable.query(
        `SELECT id,cost_item_id,status FROM cost_item_supplier_offers
         WHERE supplier_offer_id=$1${lock ? " FOR UPDATE" : ""}`,
        [supplierOfferId],
      );
      if (relation.rowCount)
        throw new AppError(
          "Supplier offer artık bir canonical maliyet kalemiyle ilişkilidir",
          409,
          "SUPPLIER_OFFER_ALREADY_LINKED",
        );
      const legacyLink = await queryable.query(
        `SELECT id,cost_item_code FROM cost_item_file_links
         WHERE file_market_item_id=$1 AND status='APPROVED'${
           lock ? " FOR UPDATE" : ""
         }`,
        [supplierOfferId],
      );
      if (legacyLink.rowCount)
        throw new AppError(
          "Supplier offer üzerinde mevcut veya belirsiz bir legacy bağlantı var",
          409,
          "SUPPLIER_OFFER_LEGACY_LINK_CONFLICT",
        );
      const itemCode = await this._availableCostItemCode(
        queryable,
        offer,
        lock,
      );
      const itemName = required(
        payload.itemName || offer.product_name,
        "itemName",
      );
      const unitDesi = positiveNumber(payload.unitDesi ?? 0, "unitDesi", {
        allowZero: true,
      });
      const normalizedPayload = {
        marketplace,
        barcode,
        supplierOfferId,
        itemCode,
        itemName,
        unitCost:
          offer.current_price == null ? null : Number(offer.current_price),
        unitDesi,
        quantity,
        sourceCheckedAt: identityOnly
          ? null
          : offer.checked_at || offer.last_seen_at || null,
        identityOnly,
        addToRecipe: payload.addToRecipe === true,
        sourceCostItemId: source?.id || null,
      };
      const offerPricing =
        offer.supplier_code === "BIZIM_MARKET"
          ? priceTierForQuantity(
              offer.current_price,
              offer.price_tiers || [],
              quantity,
            )
          : offer.supplier_code === "GRATIS"
            ? gratisPriceForQuantity(offer, quantity)
            : { tier: null, unitPrice: Number(offer.current_price) };
      const previewMapping = {
        marketplace,
        barcode,
        quantity,
        product_name: product.product_name,
        is_active: product.is_active,
        archived: product.archived,
      };
      return {
        payload: normalizedPayload,
        target: { type: "product_mapping", id: `${marketplace}:${barcode}` },
        before: this._snapshot({
          offers: [offer],
          costItems: source ? [source] : [],
          mappings: existingMapping,
        }),
        impact: {
          ...this._assignmentImpact(previewMapping, {
            currentUnitCost:
              sourceMapping?.effective_unit_cost ?? source?.unit_cost ?? null,
            targetUnitCost: identityOnly ? null : offerPricing.unitPrice,
            currentQuantity: sourceMapping?.quantity ?? null,
            targetQuantity: quantity,
            currentUnitDesi: source?.unit_desi ?? null,
            targetUnitDesi: unitDesi,
            product,
            recipe: existingMapping,
            sourceMapping,
          }),
          ...(identityOnly
            ? {
                targetUnitCost: null,
                targetLineCost: null,
                recipeTargetCost: null,
                supplierCostStatus: "UNKNOWN",
              }
            : {}),
          createsCanonicalCostItem: true,
          supplierCode: offer.supplier_code,
          supplierProductName: offer.product_name,
          canonicalItemName: itemName,
        },
        warnings: [
          ...(unitDesi > 0 ? [] : ["TARGET_DESI_MISSING"]),
          ...(identityOnly ? ["SUPPLIER_COST_UNKNOWN"] : []),
        ],
      };
    }
    if (["CHANGE_SELECTED_OFFER", "MANUAL_TO_LIVE"].includes(type)) {
      const costItemId = positiveId(payload.costItemId, "costItemId");
      const targetSupplierOfferId = positiveId(
        payload.targetSupplierOfferId,
        "targetSupplierOfferId",
      );
      const item = await this._costItem(queryable, costItemId, suffix);
      const targetOffer = await this._supplierOffer(
        queryable,
        targetSupplierOfferId,
        suffix,
      );
      const relations = await this._supplierRelations(
        queryable,
        costItemId,
        suffix,
      );
      const mappings = await this._mappings(queryable, item.item_code, suffix);
      const legacyLinks = await this._legacyLinks(
        queryable,
        item.item_code,
        lock,
      );
      const targetRelation = relations.find(
        (row) => Number(row.supplier_offer_id) === targetSupplierOfferId,
      );
      if (
        type === "CHANGE_SELECTED_OFFER" &&
        targetRelation?.status !== "APPROVED"
      )
        throw new AppError(
          "Hedef supplier offer onaylı değildir",
          409,
          "SUPPLIER_OFFER_NOT_APPROVED",
        );
      if (!(Number(targetOffer.current_price) > 0))
        throw new AppError(
          "Hedef supplier offer fiyatı geçersizdir",
          409,
          "SUPPLIER_OFFER_PRICE_INVALID",
        );
      const before = this._snapshot({
        costItems: [item],
        relations,
        mappings,
        legacyLinks,
      });
      return {
        payload: { costItemId, targetSupplierOfferId },
        target: { type: "cost_item", id: costItemId },
        before,
        impact: this._impact(
          mappings,
          item.unit_cost,
          targetOffer.current_price,
        ),
        targetOffer,
        warnings:
          targetOffer.availability === "AVAILABLE"
            ? []
            : ["TARGET_OFFER_NOT_AVAILABLE"],
      };
    }
    if (type === "REASSIGN_PRODUCT_COST") {
      const marketplace = normalizedMarketplace(payload.marketplace);
      const barcode = required(payload.barcode, "barcode");
      const sourceCostItemId = positiveId(
        payload.sourceCostItemId,
        "sourceCostItemId",
      );
      const targetCostItemId = positiveId(
        payload.targetCostItemId,
        "targetCostItemId",
      );
      const quantity = positiveInteger(payload.quantity, "quantity");
      const source = await this._costItem(queryable, sourceCostItemId, suffix);
      const targetItem = await this._costItem(
        queryable,
        targetCostItemId,
        suffix,
      );
      const targetPricing = await this._mappingPricing(
        queryable,
        targetItem,
        quantity,
        lock,
      );
      const recipe = await this._productRecipe(
        queryable,
        marketplace,
        barcode,
        lock,
      );
      const mapping = recipe.find(
        (row) => row.cost_item_code === source.item_code,
      );
      if (!mapping)
        throw new AppError(
          "Kaynak mapping bulunamadı",
          404,
          "COST_MAPPING_NOT_FOUND",
        );
      if (
        source.item_code !== targetItem.item_code &&
        recipe.some((row) => row.cost_item_code === targetItem.item_code)
      )
        throw new AppError(
          "Bu fiziki ürün zaten bağlı. Adedini değiştirebilirsiniz.",
          409,
          "TARGET_MAPPING_EXISTS",
        );
      const before = this._snapshot({
        costItems: [source, targetItem],
        mappings: recipe,
        offers: targetPricing.offer ? [targetPricing.offer] : [],
      });
      return {
        payload: {
          marketplace,
          barcode,
          sourceCostItemId,
          targetCostItemId,
          quantity,
        },
        target: { type: "product_mapping", id: mapping.id },
        before,
        impact: this._assignmentImpact(mapping, {
          currentUnitCost: mapping.effective_unit_cost ?? source.unit_cost,
          targetUnitCost: targetPricing.unitCost,
          currentQuantity: mapping.quantity,
          targetQuantity: quantity,
          currentUnitDesi: source.unit_desi,
          targetUnitDesi: targetItem.unit_desi,
          product: mapping,
          recipe,
          sourceMapping: mapping,
        }),
        warnings:
          Number(targetItem.unit_desi) > 0 ? [] : ["TARGET_DESI_MISSING"],
      };
    }
    if (["REPLACE_COST_ITEM", "SPLIT_COST_MAPPINGS"].includes(type)) {
      const sourceCostItemId = positiveId(
        payload.sourceCostItemId,
        "sourceCostItemId",
      );
      const source = await this._costItem(queryable, sourceCostItemId, suffix);
      const mappings = await this._mappings(
        queryable,
        source.item_code,
        suffix,
      );
      let assignments;
      let targetCostItemId = null;
      if (type === "REPLACE_COST_ITEM") {
        targetCostItemId = positiveId(
          payload.targetCostItemId,
          "targetCostItemId",
        );
        assignments = mappings.map((row) => ({
          mappingId: Number(row.id),
          targetCostItemId,
        }));
      } else {
        if (!Array.isArray(payload.assignments) || !payload.assignments.length)
          throw new AppError(
            "Split assignments zorunludur",
            400,
            "VALIDATION_ERROR",
          );
        assignments = payload.assignments.map((row) => ({
          mappingId: positiveId(row.mappingId, "mappingId"),
          targetCostItemId: positiveId(
            row.targetCostItemId,
            "targetCostItemId",
          ),
        }));
        const expected = mappings
          .map((row) => Number(row.id))
          .sort((a, b) => a - b);
        const actual = assignments
          .map((row) => row.mappingId)
          .sort((a, b) => a - b);
        if (JSON.stringify(expected) !== JSON.stringify(actual))
          throw new AppError(
            "Split bütün mevcut mappingleri tam bir kez kapsamalıdır",
            409,
            "INCOMPLETE_SPLIT",
          );
      }
      const targetIds = [
        ...new Set(assignments.map((row) => row.targetCostItemId)),
      ];
      const targets = [];
      for (const id of targetIds)
        targets.push(await this._costItem(queryable, id, suffix));
      const aliases = await this._aliases(
        queryable,
        [source.item_code],
        [sourceCostItemId, ...targetIds],
        lock,
      );
      if (
        type === "REPLACE_COST_ITEM" &&
        aliases.some(
          (row) =>
            row.alias_code === source.item_code &&
            Number(row.canonical_cost_item_id) !== Number(targetCostItemId) &&
            row.status === "ACTIVE",
        )
      )
        throw new AppError(
          "Kaynak item_code başka canonical item için alias olarak kullanılıyor",
          409,
          "COST_ITEM_ALIAS_CONFLICT",
        );
      const assignmentDetails = assignments.map((assignment) => {
        const mapping = mappings.find(
          (row) => Number(row.id) === assignment.mappingId,
        );
        const targetItem = targets.find(
          (row) => Number(row.id) === assignment.targetCostItemId,
        );
        return {
          mappingId: assignment.mappingId,
          targetCostItemId: assignment.targetCostItemId,
          marketplace: mapping.marketplace,
          barcode: mapping.barcode,
          quantity: Number(mapping.quantity),
          currentCostItemCode: mapping.cost_item_code,
          targetCostItemCode: targetItem.item_code,
          currentLineCost: Number(mapping.quantity) * Number(source.unit_cost),
          targetLineCost:
            Number(mapping.quantity) * Number(targetItem.unit_cost),
        };
      });
      const before = this._snapshot({
        costItems: [source, ...targets],
        mappings,
        aliases,
      });
      return {
        payload: { sourceCostItemId, targetCostItemId, assignments },
        target: { type: "cost_item", id: sourceCostItemId },
        before,
        impact: {
          ...this._impact(mappings, source.unit_cost, null),
          assignments: assignmentDetails,
        },
        warnings: mappings.length ? [] : ["SOURCE_HAS_NO_MAPPINGS"],
      };
    }
    if (type === "REPLACE_SUPPLIER_OFFER") {
      const costItemId = positiveId(payload.costItemId, "costItemId");
      const oldSupplierOfferId = positiveId(
        payload.oldSupplierOfferId,
        "oldSupplierOfferId",
      );
      const newSupplierOfferId = positiveId(
        payload.newSupplierOfferId,
        "newSupplierOfferId",
      );
      const item = await this._costItem(queryable, costItemId, suffix);
      const oldOffer = await this._supplierOffer(
        queryable,
        oldSupplierOfferId,
        suffix,
      );
      const newOffer = await this._supplierOffer(
        queryable,
        newSupplierOfferId,
        suffix,
      );
      const relations = await this._supplierRelations(
        queryable,
        costItemId,
        suffix,
      );
      const mappings = await this._mappings(queryable, item.item_code, suffix);
      const legacyLinks = await this._legacyLinks(
        queryable,
        item.item_code,
        lock,
      );
      const selectedOld = relations.some(
        (row) =>
          Number(row.supplier_offer_id) === oldSupplierOfferId &&
          row.is_selected,
      );
      return {
        payload: { costItemId, oldSupplierOfferId, newSupplierOfferId },
        target: { type: "supplier_offer", id: oldSupplierOfferId },
        before: this._snapshot({
          costItems: [item],
          relations,
          mappings,
          offers: [oldOffer, newOffer],
          legacyLinks,
        }),
        impact: this._impact(
          mappings,
          item.unit_cost,
          selectedOld ? newOffer.current_price : item.unit_cost,
        ),
        selectedOld,
        warnings:
          newOffer.availability === "AVAILABLE"
            ? []
            : ["TARGET_OFFER_NOT_AVAILABLE"],
      };
    }
    if (["ARCHIVE_COST_ITEM", "HARD_DELETE_COST_ITEM"].includes(type)) {
      const costItemId = positiveId(payload.costItemId, "costItemId");
      const item = await this._costItem(queryable, costItemId, suffix);
      const mappings = await this._mappings(queryable, item.item_code, suffix);
      const eligibility = await this.hardDeleteEligibility(
        costItemId,
        queryable,
      );
      return {
        payload: { costItemId },
        target: { type: "cost_item", id: costItemId },
        before: this._snapshot({ costItems: [item], mappings }),
        impact: this._impact(mappings, item.unit_cost, item.unit_cost),
        eligibility,
        warnings: mappings.length ? ["COST_ITEM_HAS_MAPPINGS"] : [],
      };
    }
    if (["REPAIR_ORPHAN", "QUARANTINE_ORPHAN"].includes(type)) {
      const sourceTable = required(
        payload.sourceTable,
        "sourceTable",
      ).toUpperCase();
      if (!ORPHAN_TABLES.has(sourceTable))
        throw new AppError(
          "Orphan tablo türü geçersiz",
          400,
          "VALIDATION_ERROR",
        );
      const sourceRowId = positiveId(payload.sourceRowId, "sourceRowId");
      const table =
        sourceTable === "PRODUCT_COST_MAPPINGS"
          ? "product_cost_mappings"
          : "cost_item_file_links";
      const row = (
        await queryable.query(`SELECT * FROM ${table} WHERE id=$1${suffix}`, [
          sourceRowId,
        ])
      ).rows[0];
      if (!row)
        throw new AppError("Orphan kayıt bulunamadı", 404, "ORPHAN_NOT_FOUND");
      const exists = (
        await queryable.query("SELECT 1 FROM cost_items WHERE item_code=$1", [
          row.cost_item_code,
        ])
      ).rowCount;
      if (exists)
        throw new AppError("Kayıt orphan değildir", 409, "ROW_IS_NOT_ORPHAN");
      let targetItem = null;
      if (type === "REPAIR_ORPHAN")
        targetItem = await this._costItem(
          queryable,
          positiveId(payload.targetCostItemId, "targetCostItemId"),
          suffix,
        );
      const mappings = sourceTable === "PRODUCT_COST_MAPPINGS" ? [row] : [];
      return {
        payload: {
          sourceTable,
          sourceRowId,
          targetCostItemId: targetItem?.id || null,
        },
        target: { type: sourceTable.toLowerCase(), id: sourceRowId },
        before: this._snapshot({ mappings, orphan: { sourceTable, row } }),
        impact: this._impact(mappings, 0, targetItem?.unit_cost || 0),
        warnings: ["ORPHAN_RECORD"],
      };
    }
    throw new AppError(
      "Operasyon preview'u bulunamadı",
      400,
      "UNSUPPORTED_COST_OPERATION",
    );
  }

  async _execute(client, type, state, context) {
    if (type === "REPLACE_PRODUCT_COST_RECIPE")
      return this._replaceRecipe(client, state, context);
    if (type === "CREATE_MANUAL_COST")
      return this._createManualCost(client, state, context);
    if (type === "EDIT_MANUAL_COST") return this._editManualCost(client, state);
    if (["CHANGE_SELECTED_OFFER", "MANUAL_TO_LIVE"].includes(type))
      return this._changeSelected(
        client,
        state,
        context,
        type === "MANUAL_TO_LIVE",
      );
    if (type === "REASSIGN_PRODUCT_COST")
      return this._reassign(client, state, context);
    if (type === "ASSIGN_PRODUCT_COST") return this._assign(client, state);
    if (type === "REMOVE_PRODUCT_COST_COMPONENT")
      return this._removeComponent(client, state);
    if (type === "CREATE_COST_ITEM_FROM_OFFER_AND_ASSIGN")
      return this._createLiveCostAndAssign(client, state, context);
    if (["REPLACE_COST_ITEM", "SPLIT_COST_MAPPINGS"].includes(type))
      return this._moveMappings(client, state, {
        ...context,
        operationType: type,
      });
    if (type === "REPLACE_SUPPLIER_OFFER")
      return this._replaceSupplierOffer(client, state, context);
    if (type === "ARCHIVE_COST_ITEM")
      return this._archive(client, state, context);
    if (type === "HARD_DELETE_COST_ITEM")
      return this._hardDelete(client, state);
    if (type === "REPAIR_ORPHAN") return this._repairOrphan(client, state);
    if (type === "QUARANTINE_ORPHAN")
      return this._quarantineOrphan(client, state, context);
    throw new AppError(
      "Operasyon uygulanamıyor",
      400,
      "UNSUPPORTED_COST_OPERATION",
    );
  }

  async _createManualCost(client, state, context) {
    const payload = state.payload;
    const item = (
      await client.query(
        `INSERT INTO cost_items(
           item_code,item_name,unit_cost,unit_desi,unit,price_source,
           source_checked_at,manual_review_last_confirmed_at,
           manual_review_next_due_at,manual_review_status,note
         )VALUES($1,$2,$3,$4,'adet','OTHER',$5,$5,$5::timestamptz + INTERVAL '30 days','OK',$6)
         RETURNING *`,
        [
          payload.itemCode,
          payload.itemName,
          payload.unitCost,
          payload.unitDesi,
          payload.checkedAt,
          context.reason,
        ],
      )
    ).rows[0];
    const offer = (
      await client.query(
        `INSERT INTO file_market_items(
           source_key,product_name,normalized_name,current_price,supplier_code,
           availability,offer_type,physical_supplier_code,checked_at,raw_data
         )VALUES($1,$2,LOWER($2),$3,'OTHER','AVAILABLE','MANUAL',$4,$5,$6::jsonb)
         RETURNING *`,
        [
          `MANUAL:${payload.itemCode}`,
          payload.itemName,
          payload.unitCost,
          payload.physicalSupplierCode,
          payload.checkedAt,
          JSON.stringify({ actor: context.actor, reason: context.reason }),
        ],
      )
    ).rows[0];
    await client.query(
      `INSERT INTO cost_item_supplier_offers(
         cost_item_id,supplier_offer_id,status,is_selected,approved_by,approved_at,
         selected_by,selected_at,selection_reason
       )VALUES($1,$2,'APPROVED',TRUE,$3,NOW(),$3,NOW(),$4)`,
      [item.id, offer.id, context.actor, context.reason],
    );
    await this._syncLegacyLink(client, item.id, offer.id, context.actor);
    let mapping;
    if (payload.sourceCostItemId) {
      const source = await this._costItem(client, payload.sourceCostItemId);
      mapping = (
        await client.query(
          `UPDATE product_cost_mappings
           SET cost_item_code=$4,quantity=$5,updated_at=NOW()
           WHERE marketplace=$1 AND barcode=$2 AND cost_item_code=$3
           RETURNING *`,
          [
            payload.marketplace,
            payload.barcode,
            source.item_code,
            item.item_code,
            payload.quantity,
          ],
        )
      ).rows[0];
    } else {
      mapping = (
        await client.query(
          `INSERT INTO product_cost_mappings(
             marketplace,barcode,cost_item_code,quantity,updated_at
           )VALUES($1,$2,$3,$4,NOW()) RETURNING *`,
          [
            payload.marketplace,
            payload.barcode,
            item.item_code,
            payload.quantity,
          ],
        )
      ).rows[0];
    }
    const relations = await this._supplierRelations(client, item.id);
    return {
      after: this._snapshot({
        costItems: [item],
        relations,
        mappings: [mapping],
        offers: [offer],
        legacyLinks: await this._legacyLinks(client, item.item_code),
      }),
      affectedMappings: [mapping],
    };
  }

  async _createLiveCostAndAssign(client, state, context) {
    const payload = state.payload;
    const offer = await this._supplierOffer(client, payload.supplierOfferId);
    payload.itemCode = await this._availableCostItemCode(client, offer, true);
    const item = (
      await client.query(
        `INSERT INTO cost_items(
           item_code,item_name,unit_cost,unit_desi,unit,price_source,
           source_checked_at,note
         )VALUES($1,$2,$3,$4,'adet',$5,$6,$7)
         RETURNING *`,
        [
          payload.itemCode,
          payload.itemName,
          payload.unitCost,
          payload.unitDesi,
          offer.supplier_code,
          payload.sourceCheckedAt,
          context.reason,
        ],
      )
    ).rows[0];
    await client.query(
      `INSERT INTO cost_item_supplier_offers(
         cost_item_id,supplier_offer_id,status,is_selected,approved_by,approved_at,
         selected_by,selected_at,selection_reason
       )VALUES($1,$2,'APPROVED',TRUE,$3,NOW(),$3,NOW(),$4)`,
      [item.id, offer.id, context.actor, context.reason],
    );
    await this._syncLegacyLink(client, item.id, offer.id, context.actor);
    let mapping;
    if (payload.sourceCostItemId) {
      const source = await this._costItem(client, payload.sourceCostItemId);
      mapping = (
        await client.query(
          `UPDATE product_cost_mappings
           SET cost_item_code=$4,quantity=$5,effective_unit_cost=NULL,
               supplier_price_tier=NULL,updated_at=NOW()
           WHERE marketplace=$1 AND barcode=$2 AND cost_item_code=$3
           RETURNING *`,
          [
            payload.marketplace,
            payload.barcode,
            source.item_code,
            item.item_code,
            payload.quantity,
          ],
        )
      ).rows[0];
    } else {
      mapping = (
        await client.query(
          `INSERT INTO product_cost_mappings(
             marketplace,barcode,cost_item_code,quantity,updated_at
           )VALUES($1,$2,$3,$4,NOW()) RETURNING *`,
          [
            payload.marketplace,
            payload.barcode,
            item.item_code,
            payload.quantity,
          ],
        )
      ).rows[0];
    }
    await this._applyOfferPricing(client, item.id, offer);
    const mappings = await this._mappings(client, item.item_code);
    return {
      after: this._snapshot({
        costItems: [item],
        relations: await this._supplierRelations(client, item.id),
        mappings,
        offers: [offer],
        legacyLinks: await this._legacyLinks(client, item.item_code),
      }),
      affectedMappings: mappings.length ? mappings : [mapping],
    };
  }

  async _editManualCost(client, state) {
    const payload = state.payload;
    await client.query(
      `UPDATE file_market_items
       SET product_name=$2,normalized_name=LOWER($2),previous_price=current_price,
           current_price=$3,physical_supplier_code=$4,checked_at=$5,
           last_seen_at=$5,price_changed_at=CASE WHEN current_price<>$3 THEN NOW() ELSE price_changed_at END,
           updated_at=NOW() WHERE id=$1`,
      [
        payload.supplierOfferId,
        payload.itemName,
        payload.unitCost,
        payload.physicalSupplierCode,
        payload.checkedAt,
      ],
    );
    await client.query(
      `UPDATE cost_items
       SET item_name=$2,previous_unit_cost=unit_cost,unit_cost=$3,price_source='OTHER',
           source_checked_at=$4,manual_review_last_confirmed_at=$4,
           manual_review_next_due_at=$4::timestamptz + INTERVAL '30 days',
           manual_review_status='OK',updated_at=NOW() WHERE id=$1`,
      [
        payload.costItemId,
        payload.itemName,
        payload.unitCost,
        payload.checkedAt,
      ],
    );
    return {
      after: await this._currentSnapshot(client, state.before),
      affectedMappings: state.before.mappings,
    };
  }

  async _changeSelected(client, state, context, allowCreate) {
    const { costItemId, targetSupplierOfferId } = state.payload;
    let relation = (
      await client.query(
        `SELECT * FROM cost_item_supplier_offers
         WHERE cost_item_id=$1 AND supplier_offer_id=$2 FOR UPDATE`,
        [costItemId, targetSupplierOfferId],
      )
    ).rows[0];
    if (!relation && allowCreate)
      relation = (
        await client.query(
          `INSERT INTO cost_item_supplier_offers(
             cost_item_id,supplier_offer_id,status,is_selected,approved_by,approved_at
           )VALUES($1,$2,'APPROVED',FALSE,$3,NOW()) RETURNING *`,
          [costItemId, targetSupplierOfferId, context.actor],
        )
      ).rows[0];
    if (!relation || relation.status !== "APPROVED")
      throw new AppError(
        "Onaylı hedef offer ilişkisi yok",
        409,
        "SUPPLIER_OFFER_NOT_APPROVED",
      );
    if (allowCreate)
      await client.query(
        `UPDATE cost_item_supplier_offers relation
         SET status='ARCHIVED',is_selected=FALSE,updated_at=NOW()
         WHERE relation.cost_item_id=$1 AND relation.is_selected=TRUE
           AND EXISTS(
             SELECT 1 FROM file_market_items offer
             WHERE offer.id=relation.supplier_offer_id
               AND offer.offer_type='MANUAL'
           )`,
        [costItemId],
      );
    await client.query(
      `UPDATE cost_item_supplier_offers SET is_selected=FALSE,updated_at=NOW()
       WHERE cost_item_id=$1 AND is_selected=TRUE`,
      [costItemId],
    );
    await client.query(
      `UPDATE cost_item_supplier_offers
       SET is_selected=TRUE,selected_by=$3,selected_at=NOW(),
           selection_reason=$4,updated_at=NOW()
       WHERE cost_item_id=$1 AND supplier_offer_id=$2`,
      [costItemId, targetSupplierOfferId, context.actor, context.reason],
    );
    const offer = await this._supplierOffer(client, targetSupplierOfferId);
    await client.query(
      `UPDATE cost_items SET previous_unit_cost=unit_cost,unit_cost=$2,
         price_source=COALESCE($3,price_source),source_checked_at=COALESCE($4,NOW()),
         updated_at=NOW() WHERE id=$1`,
      [
        costItemId,
        offer.current_price,
        offer.supplier_code,
        offer.checked_at || offer.last_seen_at,
      ],
    );
    await this._applyOfferPricing(client, costItemId, offer);
    await this._syncLegacyLink(client, costItemId, offer.id, context.actor);
    return {
      after: await this._currentSnapshot(client, state.before),
      affectedMappings: state.before.mappings,
    };
  }

  async _reassign(client, state) {
    const {
      marketplace,
      barcode,
      sourceCostItemId,
      targetCostItemId,
      quantity,
    } = state.payload;
    const source = await this._costItem(client, sourceCostItemId);
    const target = await this._costItem(client, targetCostItemId);
    if (Number(source.id) !== Number(target.id)) {
      const conflict = await client.query(
        `SELECT id FROM product_cost_mappings
         WHERE marketplace=$1 AND barcode=$2 AND cost_item_code=$3`,
        [marketplace, barcode, target.item_code],
      );
      if (conflict.rowCount)
        throw new AppError(
          "Hedef mapping zaten mevcut",
          409,
          "TARGET_MAPPING_EXISTS",
        );
    }
    const mapping = (
      await client.query(
        `UPDATE product_cost_mappings
       SET cost_item_code=$4,quantity=$5,effective_unit_cost=NULL,
           supplier_price_tier=NULL,updated_at=NOW()
       WHERE marketplace=$1 AND barcode=$2 AND cost_item_code=$3 RETURNING *`,
        [marketplace, barcode, source.item_code, target.item_code, quantity],
      )
    ).rows[0];
    await this._applyMappingPricing(client, mapping.id, target, quantity);
    return {
      after: await this._currentSnapshot(client, state.before),
      affectedMappings: [{ marketplace, barcode }],
    };
  }

  async _assign(client, state) {
    const { marketplace, barcode, targetCostItemId, quantity } = state.payload;
    const target = await this._costItem(client, targetCostItemId);
    let mapping = (
      await client.query(
        `INSERT INTO product_cost_mappings(
           marketplace,barcode,cost_item_code,quantity,updated_at
         )VALUES($1,$2,$3,$4,NOW()) RETURNING *`,
        [marketplace, barcode, target.item_code, quantity],
      )
    ).rows[0];
    await this._applyMappingPricing(client, mapping.id, target, quantity);
    mapping = (
      await client.query("SELECT * FROM product_cost_mappings WHERE id=$1", [
        mapping.id,
      ])
    ).rows[0];
    return {
      after: this._snapshot({ costItems: [target], mappings: [mapping] }),
      affectedMappings: [mapping],
    };
  }

  async _removeComponent(client, state) {
    const { marketplace, barcode, mappingId } = state.payload;
    const removed = (
      await client.query(
        `DELETE FROM product_cost_mappings
         WHERE id=$1 AND marketplace=$2 AND barcode=$3 RETURNING *`,
        [mappingId, marketplace, barcode],
      )
    ).rows[0];
    if (!removed)
      throw new AppError(
        "Maliyet bileşeni önizlemeden sonra değişti",
        409,
        "STALE_PREVIEW",
      );
    const remaining = (
      await client.query(
        `SELECT * FROM product_cost_mappings
         WHERE marketplace=$1 AND barcode=$2 ORDER BY id`,
        [marketplace, barcode],
      )
    ).rows;
    if (!remaining.length)
      throw new AppError(
        "Son maliyet bileşeni kaldırılamaz",
        409,
        "LAST_PRODUCT_COST_COMPONENT",
      );
    return {
      after: this._snapshot({ mappings: remaining }),
      affectedMappings: [{ marketplace, barcode }],
    };
  }

  async _moveMappings(client, state, context) {
    const source = await this._costItem(client, state.payload.sourceCostItemId);
    const affected = [];
    for (const assignment of state.payload.assignments) {
      const mapping = state.before.mappings.find(
        (row) => Number(row.id) === assignment.mappingId,
      );
      const target = await this._costItem(client, assignment.targetCostItemId);
      const conflict = await client.query(
        `SELECT id FROM product_cost_mappings
         WHERE marketplace=$1 AND barcode=$2 AND cost_item_code=$3 AND id<>$4`,
        [mapping.marketplace, mapping.barcode, target.item_code, mapping.id],
      );
      if (conflict.rowCount)
        throw new AppError(
          "Hedef mapping zaten mevcut",
          409,
          "TARGET_MAPPING_EXISTS",
        );
      await client.query(
        `UPDATE product_cost_mappings SET cost_item_code=$2,updated_at=NOW()
         WHERE id=$1 AND cost_item_code=$3`,
        [mapping.id, target.item_code, source.item_code],
      );
      affected.push({
        marketplace: mapping.marketplace,
        barcode: mapping.barcode,
      });
    }
    const remaining = await client.query(
      "SELECT 1 FROM product_cost_mappings WHERE cost_item_code=$1 LIMIT 1",
      [source.item_code],
    );
    if (!remaining.rowCount)
      await client.query(
        `UPDATE cost_items SET lifecycle_status='ARCHIVED',archived_at=NOW(),
           archived_by=$2,archive_reason=$3,updated_at=NOW() WHERE id=$1`,
        [source.id, context.actor, context.reason],
      );
    if (!remaining.rowCount && context.operationType === "REPLACE_COST_ITEM") {
      const targetCostItemId = state.payload.targetCostItemId;
      await client.query(
        `INSERT INTO cost_item_aliases(
           alias_code,canonical_cost_item_id,status,actor,reason
         )VALUES($1,$2,'ACTIVE',$3,$4)
         ON CONFLICT(alias_code) DO UPDATE SET
           canonical_cost_item_id=$2,status='ACTIVE',actor=$3,reason=$4,
           updated_at=NOW()`,
        [source.item_code, targetCostItemId, context.actor, context.reason],
      );
    }
    return {
      after: await this._currentSnapshot(client, state.before),
      affectedMappings: affected,
    };
  }

  async _replaceSupplierOffer(client, state, context) {
    const { costItemId, oldSupplierOfferId, newSupplierOfferId } =
      state.payload;
    await client.query(
      `INSERT INTO supplier_offer_relations(
         from_supplier_offer_id,to_supplier_offer_id,relation_type,status,
         approved_at,approved_by,reason
       )VALUES($1,$2,'REPLACED_BY','APPROVED',NOW(),$3,$4)
       ON CONFLICT(from_supplier_offer_id,to_supplier_offer_id,relation_type)
       DO UPDATE SET status='APPROVED',approved_at=NOW(),approved_by=$3,
         reason=$4,reversed_at=NULL,reversed_by=NULL,reversal_reason=NULL,updated_at=NOW()`,
      [oldSupplierOfferId, newSupplierOfferId, context.actor, context.reason],
    );
    await client.query(
      `UPDATE cost_item_supplier_offers SET status='REPLACED',is_selected=FALSE,
         updated_at=NOW() WHERE cost_item_id=$1 AND supplier_offer_id=$2`,
      [costItemId, oldSupplierOfferId],
    );
    if (state.selectedOld) {
      await client.query(
        `INSERT INTO cost_item_supplier_offers(
           cost_item_id,supplier_offer_id,status,is_selected,approved_by,approved_at,
           selected_by,selected_at,selection_reason
         )VALUES($1,$2,'APPROVED',TRUE,$3,NOW(),$3,NOW(),$4)
         ON CONFLICT(cost_item_id,supplier_offer_id) DO UPDATE SET
           status='APPROVED',is_selected=TRUE,approved_by=$3,approved_at=NOW(),
           selected_by=$3,selected_at=NOW(),selection_reason=$4,updated_at=NOW()`,
        [costItemId, newSupplierOfferId, context.actor, context.reason],
      );
      const offer = await this._supplierOffer(client, newSupplierOfferId);
      await client.query(
        `UPDATE cost_items SET previous_unit_cost=unit_cost,unit_cost=$2,
           price_source=$3,source_checked_at=COALESCE($4,NOW()),updated_at=NOW()
         WHERE id=$1`,
        [
          costItemId,
          offer.current_price,
          offer.supplier_code,
          offer.checked_at || offer.last_seen_at,
        ],
      );
      await this._applyOfferPricing(client, costItemId, offer);
      await this._syncLegacyLink(
        client,
        costItemId,
        newSupplierOfferId,
        context.actor,
      );
    }
    return {
      after: await this._currentSnapshot(client, state.before),
      affectedMappings: state.selectedOld ? state.before.mappings : [],
    };
  }

  async _archive(client, state, context) {
    if (state.before.mappings.length)
      throw new AppError(
        "Mapping bulunan cost item archive edilemez",
        409,
        "COST_ITEM_IN_USE",
      );
    await client.query(
      `UPDATE cost_items SET lifecycle_status='ARCHIVED',archived_at=NOW(),
         archived_by=$2,archive_reason=$3,updated_at=NOW() WHERE id=$1`,
      [state.payload.costItemId, context.actor, context.reason],
    );
    return {
      after: await this._currentSnapshot(client, state.before),
      affectedMappings: [],
    };
  }

  async _hardDelete(client, state) {
    if (!state.eligibility.eligible)
      throw new AppError(
        "Cost item kalıcı silmeye uygun değil",
        409,
        "COST_ITEM_IN_USE",
        state.eligibility,
      );
    await client.query("DELETE FROM cost_items WHERE id=$1", [
      state.payload.costItemId,
    ]);
    return { after: { costItems: [], mappings: [] }, affectedMappings: [] };
  }

  async _repairOrphan(client, state) {
    const table =
      state.payload.sourceTable === "PRODUCT_COST_MAPPINGS"
        ? "product_cost_mappings"
        : "cost_item_file_links";
    const target = await this._costItem(client, state.payload.targetCostItemId);
    await client.query(
      `UPDATE ${table} SET cost_item_code=$2,updated_at=NOW() WHERE id=$1`,
      [state.payload.sourceRowId, target.item_code],
    );
    const affected =
      state.payload.sourceTable === "PRODUCT_COST_MAPPINGS"
        ? [
            {
              marketplace: state.before.orphan.row.marketplace,
              barcode: state.before.orphan.row.barcode,
            },
          ]
        : [];
    return {
      after: { repairedTo: target, orphan: state.before.orphan },
      affectedMappings: affected,
    };
  }

  async _quarantineOrphan(client, state, context) {
    await client.query(
      `INSERT INTO cost_integrity_quarantine(
         operation_id,source_table,source_row_id,row_snapshot
       )VALUES($1,$2,$3,$4::jsonb)`,
      [
        context.operationId,
        state.payload.sourceTable,
        state.payload.sourceRowId,
        JSON.stringify(state.before.orphan.row),
      ],
    );
    return {
      after: {
        quarantined: state.before.orphan,
        sourceRowPreserved: true,
      },
      affectedMappings: [],
    };
  }

  async _restoreSnapshot(client, snapshot, actor, reason, original) {
    const affected = [];
    const costItemIds = (snapshot?.costItems || []).map((item) =>
      Number(item.id),
    );
    if (costItemIds.length) {
      await client.query(
        `UPDATE cost_item_supplier_offers SET is_selected=FALSE,updated_at=NOW()
         WHERE cost_item_id=ANY($1::bigint[])`,
        [costItemIds],
      );
      const priorRelationIds = (snapshot?.relations || []).map((row) =>
        Number(row.id),
      );
      await client.query(
        `UPDATE cost_item_supplier_offers SET status='ARCHIVED',is_selected=FALSE,
           updated_at=NOW()
         WHERE cost_item_id=ANY($1::bigint[])
           AND NOT(id=ANY($2::bigint[]))`,
        [costItemIds, priorRelationIds.length ? priorRelationIds : [0]],
      );
    }
    for (const item of snapshot?.costItems || [])
      await client.query(
        `UPDATE cost_items SET item_name=$2,unit_cost=$3,previous_unit_cost=$4,
           unit_desi=$5,unit=$6,note=$7,price_source=$8,source_checked_at=$9,
           manual_review_last_confirmed_at=$10,manual_review_next_due_at=$11,
           manual_review_status=$12,manual_review_note=$13,lifecycle_status=$14,
           archived_at=$15,archived_by=$16,archive_reason=$17,updated_at=NOW()
         WHERE id=$1`,
        [
          item.id,
          item.item_name,
          item.unit_cost,
          item.previous_unit_cost,
          item.unit_desi,
          item.unit,
          item.note,
          item.price_source,
          item.source_checked_at,
          item.manual_review_last_confirmed_at,
          item.manual_review_next_due_at,
          item.manual_review_status,
          item.manual_review_note,
          item.lifecycle_status || "ACTIVE",
          item.archived_at,
          item.archived_by,
          item.archive_reason,
        ],
      );
    for (const offer of snapshot?.offers || [])
      await client.query(
        `UPDATE file_market_items
         SET product_name=$2,normalized_name=$3,current_price=$4,previous_price=$5,
             availability=$6,offer_type=$7,physical_supplier_code=$8,checked_at=$9,
             last_seen_at=$10,price_changed_at=$11,updated_at=NOW()
         WHERE id=$1`,
        [
          offer.id,
          offer.product_name,
          offer.normalized_name,
          offer.current_price,
          offer.previous_price,
          offer.availability,
          offer.offer_type,
          offer.physical_supplier_code,
          offer.checked_at,
          offer.last_seen_at,
          offer.price_changed_at,
        ],
      );
    for (const relation of snapshot?.relations || [])
      await client.query(
        `UPDATE cost_item_supplier_offers SET status=$2,is_selected=$3,
           approved_by=$4,approved_at=$5,selected_by=$6,selected_at=$7,
           selection_reason=$8,updated_at=NOW() WHERE id=$1`,
        [
          relation.id,
          relation.status,
          relation.is_selected,
          relation.approved_by,
          relation.approved_at,
          relation.selected_by,
          relation.selected_at,
          relation.selection_reason,
        ],
      );
    const itemCodes = (snapshot?.costItems || []).map((item) => item.item_code);
    if (itemCodes.length) {
      const priorLegacyIds = (snapshot?.legacyLinks || []).map((row) =>
        Number(row.id),
      );
      await client.query(
        `DELETE FROM cost_item_file_links
         WHERE cost_item_code=ANY($1::text[])
           AND NOT(id=ANY($2::bigint[]))`,
        [itemCodes, priorLegacyIds.length ? priorLegacyIds : [0]],
      );
    }
    for (const link of snapshot?.legacyLinks || [])
      await client.query(
        `INSERT INTO cost_item_file_links(
           id,cost_item_code,file_market_item_id,confidence,status,approved_by,
           approved_at,created_at,updated_at
         )VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT(cost_item_code) DO UPDATE SET
           file_market_item_id=$3,confidence=$4,status=$5,approved_by=$6,
           approved_at=$7,updated_at=NOW()`,
        [
          link.id,
          link.cost_item_code,
          link.file_market_item_id,
          link.confidence,
          link.status,
          link.approved_by,
          link.approved_at,
          link.created_at,
          link.updated_at,
        ],
      );
    if (original?.operation_type === "REPLACE_COST_ITEM") {
      const source = snapshot?.costItems?.find(
        (item) =>
          Number(item.id) ===
          Number(original.operation_payload?.sourceCostItemId),
      );
      if (source)
        await client.query(
          `UPDATE cost_item_aliases SET status='RETIRED',updated_at=NOW()
           WHERE alias_code=$1 AND status='ACTIVE'`,
          [source.item_code],
        );
    }
    for (const alias of snapshot?.aliases || [])
      await client.query(
        `UPDATE cost_item_aliases SET canonical_cost_item_id=$2,status=$3,
           actor=$4,reason=$5,updated_at=NOW() WHERE id=$1`,
        [
          alias.id,
          alias.canonical_cost_item_id,
          alias.status,
          alias.actor,
          alias.reason,
        ],
      );
    for (const mapping of snapshot?.mappings || []) {
      await client.query(
        `UPDATE product_cost_mappings SET cost_item_code=$2,quantity=$3,
           effective_unit_cost=$4,supplier_price_tier=$5,updated_at=NOW() WHERE id=$1`,
        [
          mapping.id,
          mapping.cost_item_code,
          mapping.quantity,
          mapping.effective_unit_cost,
          mapping.supplier_price_tier,
        ],
      );
      affected.push({
        marketplace: mapping.marketplace,
        barcode: mapping.barcode,
      });
    }
    if (snapshot?.orphan?.row) {
      const quarantine = (
        await client.query(
          `SELECT * FROM cost_integrity_quarantine
           WHERE source_table=$1 AND source_row_id=$2 AND status='QUARANTINED'
           FOR UPDATE`,
          [snapshot.orphan.sourceTable, snapshot.orphan.row.id],
        )
      ).rows[0];
      if (quarantine) {
        const row = snapshot.orphan.row;
        const table =
          snapshot.orphan.sourceTable === "PRODUCT_COST_MAPPINGS"
            ? "product_cost_mappings"
            : "cost_item_file_links";
        const sourceExists = await client.query(
          `SELECT 1 FROM ${table} WHERE id=$1`,
          [row.id],
        );
        if (
          !sourceExists.rowCount &&
          snapshot.orphan.sourceTable === "PRODUCT_COST_MAPPINGS"
        )
          await client.query(
            `INSERT INTO product_cost_mappings(
               id,marketplace,barcode,cost_item_code,quantity,effective_unit_cost,
               supplier_price_tier,updated_at
             )VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
            [
              row.id,
              row.marketplace,
              row.barcode,
              row.cost_item_code,
              row.quantity,
              row.effective_unit_cost,
              row.supplier_price_tier,
              row.updated_at,
            ],
          );
        else if (!sourceExists.rowCount)
          await client.query(
            `INSERT INTO cost_item_file_links(
               id,cost_item_code,file_market_item_id,confidence,status,approved_by,
               approved_at,created_at,updated_at
             )VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
            [
              row.id,
              row.cost_item_code,
              row.file_market_item_id,
              row.confidence,
              row.status,
              row.approved_by,
              row.approved_at,
              row.created_at,
              row.updated_at,
            ],
          );
        await client.query(
          `UPDATE cost_integrity_quarantine SET status='RESTORED',restored_at=NOW(),
             restored_by=$2,restore_reason=$3 WHERE id=$1`,
          [quarantine.id, actor, reason],
        );
      } else {
        const table =
          snapshot.orphan.sourceTable === "PRODUCT_COST_MAPPINGS"
            ? "product_cost_mappings"
            : "cost_item_file_links";
        await client.query(
          `UPDATE ${table} SET cost_item_code=$2,updated_at=NOW() WHERE id=$1`,
          [snapshot.orphan.row.id, snapshot.orphan.row.cost_item_code],
        );
      }
    }
    if (original?.operation_type === "REPLACE_SUPPLIER_OFFER") {
      const payload = original.operation_payload || {};
      await client.query(
        `UPDATE supplier_offer_relations
         SET status='REVERSED',reversed_at=NOW(),reversed_by=$3,
             reversal_reason=$4,updated_at=NOW()
         WHERE from_supplier_offer_id=$1 AND to_supplier_offer_id=$2
           AND relation_type='REPLACED_BY' AND status='APPROVED'`,
        [payload.oldSupplierOfferId, payload.newSupplierOfferId, actor, reason],
      );
    }
    return affected;
  }

  async _reverseManualCreate(client, original) {
    const before = original.before_snapshot || {};
    const after = original.after_snapshot || {};
    const createdItem = after.costItems?.[0];
    const createdOffer = after.offers?.[0];
    const affected = [];
    if (!createdItem || !createdOffer)
      throw new AppError(
        "Manuel maliyet oluşturma kaydı geri alınamıyor",
        409,
        "COST_OPERATION_NOT_REVERSIBLE",
      );
    for (const mapping of after.mappings || []) {
      const originalMapping = (before.mappings || []).find(
        (row) => Number(row.id) === Number(mapping.id),
      );
      if (originalMapping) {
        await client.query(
          `UPDATE product_cost_mappings SET cost_item_code=$2,quantity=$3,
             effective_unit_cost=$4,supplier_price_tier=$5,updated_at=NOW()
           WHERE id=$1`,
          [
            originalMapping.id,
            originalMapping.cost_item_code,
            originalMapping.quantity,
            originalMapping.effective_unit_cost,
            originalMapping.supplier_price_tier,
          ],
        );
        affected.push({
          marketplace: originalMapping.marketplace,
          barcode: originalMapping.barcode,
        });
      } else {
        await client.query(
          "DELETE FROM product_cost_mappings WHERE id=$1 AND cost_item_code=$2",
          [mapping.id, createdItem.item_code],
        );
        affected.push({
          marketplace: mapping.marketplace,
          barcode: mapping.barcode,
        });
      }
    }
    await client.query(
      "DELETE FROM cost_item_file_links WHERE cost_item_code=$1",
      [createdItem.item_code],
    );
    await client.query(
      "DELETE FROM cost_item_supplier_offers WHERE cost_item_id=$1",
      [createdItem.id],
    );
    await client.query("DELETE FROM file_market_items WHERE id=$1", [
      createdOffer.id,
    ]);
    await client.query("DELETE FROM cost_items WHERE id=$1", [createdItem.id]);
    return affected;
  }

  async _reverseLiveCostCreate(client, original) {
    const after = original.after_snapshot || {};
    const createdItem = after.costItems?.[0];
    const supplierOffer = after.offers?.[0];
    const createdMapping = after.mappings?.[0];
    if (!createdItem || !supplierOffer || !createdMapping)
      throw new AppError(
        "Canlı maliyet oluşturma kaydı geri alınamıyor",
        409,
        "COST_OPERATION_NOT_REVERSIBLE",
      );
    const currentItem = (
      await client.query("SELECT * FROM cost_items WHERE id=$1 FOR UPDATE", [
        createdItem.id,
      ])
    ).rows[0];
    if (!currentItem)
      throw new AppError(
        "Oluşturulan maliyet kalemi artık bulunamıyor",
        409,
        "COST_OPERATION_NOT_REVERSIBLE",
      );
    const mappings = (
      await client.query(
        "SELECT * FROM product_cost_mappings WHERE cost_item_code=$1 FOR UPDATE",
        [createdItem.item_code],
      )
    ).rows;
    const relations = (
      await client.query(
        "SELECT * FROM cost_item_supplier_offers WHERE cost_item_id=$1 FOR UPDATE",
        [createdItem.id],
      )
    ).rows;
    const legacyLinks = (
      await client.query(
        "SELECT * FROM cost_item_file_links WHERE cost_item_code=$1 FOR UPDATE",
        [createdItem.item_code],
      )
    ).rows;
    const dependencies = (
      await client.query(
        `SELECT
           (SELECT COUNT(*)::int FROM cost_item_aliases
             WHERE canonical_cost_item_id=$1) aliases,
           (SELECT COUNT(*)::int FROM supplier_cost_sync_events
             WHERE cost_item_code=$2) history,
           (SELECT COUNT(*)::int FROM cost_integrity_operations later
             WHERE later.id<>$3
               AND later.created_at>$4
               AND later.status IN('PLANNED','APPLIED','REVERSED')
               AND (
                 (later.target_type='cost_item' AND later.target_id=$1::text)
                 OR later.operation_payload->>'costItemId'=$1::text
                 OR later.operation_payload->>'sourceCostItemId'=$1::text
                 OR later.operation_payload->>'targetCostItemId'=$1::text
                 OR later.operation_payload @> jsonb_build_object('components',jsonb_build_array(jsonb_build_object('costItemId',$1::bigint)))
               )) later_operations`,
        [
          createdItem.id,
          createdItem.item_code,
          original.id,
          original.created_at,
        ],
      )
    ).rows[0];
    const sameTimestamp = (current, snapshot) =>
      (current == null && snapshot == null) ||
      new Date(current).getTime() === new Date(snapshot).getTime();
    const itemUnchanged =
      currentItem.item_name === createdItem.item_name &&
      Number(currentItem.unit_cost) === Number(createdItem.unit_cost) &&
      Number(currentItem.unit_desi || 0) ===
        Number(createdItem.unit_desi || 0) &&
      currentItem.unit === createdItem.unit &&
      currentItem.price_source === createdItem.price_source &&
      currentItem.note === createdItem.note &&
      Number(currentItem.previous_unit_cost || 0) ===
        Number(createdItem.previous_unit_cost || 0) &&
      sameTimestamp(
        currentItem.source_checked_at,
        createdItem.source_checked_at,
      ) &&
      currentItem.lifecycle_status === createdItem.lifecycle_status &&
      sameTimestamp(currentItem.archived_at, createdItem.archived_at) &&
      currentItem.archived_by === createdItem.archived_by &&
      currentItem.archive_reason === createdItem.archive_reason;
    const mappingUnchanged =
      mappings.length === 1 &&
      Number(mappings[0].id) === Number(createdMapping.id) &&
      mappings[0].marketplace === createdMapping.marketplace &&
      mappings[0].barcode === createdMapping.barcode &&
      Number(mappings[0].quantity) === Number(createdMapping.quantity);
    const relationUnchanged =
      relations.length === 1 &&
      Number(relations[0].supplier_offer_id) === Number(supplierOffer.id) &&
      relations[0].status === "APPROVED" &&
      relations[0].is_selected === true;
    const legacyUnchanged =
      legacyLinks.length === 1 &&
      Number(legacyLinks[0].file_market_item_id) === Number(supplierOffer.id) &&
      legacyLinks[0].status === "APPROVED";
    if (
      !itemUnchanged ||
      !mappingUnchanged ||
      !relationUnchanged ||
      !legacyUnchanged ||
      Number(dependencies.aliases) > 0 ||
      Number(dependencies.history) > 0 ||
      Number(dependencies.later_operations) > 0
    )
      throw new AppError(
        "Maliyet kalemi daha sonra kullanıldığı veya değiştirildiği için güvenle geri alınamaz",
        409,
        "COST_OPERATION_NOT_REVERSIBLE",
      );
    const originalMapping = original.before_snapshot?.mappings?.find(
      (row) => Number(row.id) === Number(createdMapping.id),
    );
    if (originalMapping)
      await client.query(
        `UPDATE product_cost_mappings SET cost_item_code=$2,quantity=$3,
           effective_unit_cost=$4,supplier_price_tier=$5,updated_at=NOW()
         WHERE id=$1`,
        [
          originalMapping.id,
          originalMapping.cost_item_code,
          originalMapping.quantity,
          originalMapping.effective_unit_cost,
          originalMapping.supplier_price_tier,
        ],
      );
    else
      await client.query("DELETE FROM product_cost_mappings WHERE id=$1", [
        createdMapping.id,
      ]);
    await client.query("DELETE FROM cost_item_file_links WHERE id=$1", [
      legacyLinks[0].id,
    ]);
    await client.query("DELETE FROM cost_item_supplier_offers WHERE id=$1", [
      relations[0].id,
    ]);
    await client.query("DELETE FROM cost_items WHERE id=$1", [createdItem.id]);
    return [
      {
        marketplace: createdMapping.marketplace,
        barcode: createdMapping.barcode,
      },
    ];
  }

  async _reverseAssignedMapping(client, original) {
    const payload = original.operation_payload || {};
    const created = original.after_snapshot?.mappings?.[0];
    if (!created)
      throw new AppError(
        "Mapping oluşturma işlemi geri alınamıyor",
        409,
        "COST_OPERATION_NOT_REVERSIBLE",
      );
    const current = (
      await client.query(
        "SELECT * FROM product_cost_mappings WHERE id=$1 FOR UPDATE",
        [created.id],
      )
    ).rows[0];
    if (
      !current ||
      current.marketplace !== created.marketplace ||
      current.barcode !== created.barcode ||
      current.cost_item_code !== created.cost_item_code ||
      Number(current.quantity) !== Number(created.quantity) ||
      Number(current.effective_unit_cost || 0) !==
        Number(created.effective_unit_cost || 0)
    )
      throw new AppError(
        "Maliyet bileşeni daha sonra değiştiği için güvenle geri alınamaz",
        409,
        "COST_OPERATION_NOT_REVERSIBLE",
      );
    await client.query("DELETE FROM product_cost_mappings WHERE id=$1", [
      created.id,
    ]);
    return [{ marketplace: payload.marketplace, barcode: payload.barcode }];
  }

  async _reverseRemovedComponent(client, original) {
    const payload = original.operation_payload || {};
    const removed = original.before_snapshot?.mappings?.find(
      (row) => Number(row.id) === Number(payload.mappingId),
    );
    if (!removed)
      throw new AppError(
        "Kaldırılan maliyet bileşeni geri alınamıyor",
        409,
        "COST_OPERATION_NOT_REVERSIBLE",
      );
    const conflict = await client.query(
      `SELECT id FROM product_cost_mappings
       WHERE id=$1 OR (marketplace=$2 AND barcode=$3 AND cost_item_code=$4)
       FOR UPDATE`,
      [
        removed.id,
        removed.marketplace,
        removed.barcode,
        removed.cost_item_code,
      ],
    );
    if (conflict.rowCount)
      throw new AppError(
        "Aynı maliyet bileşeni daha sonra yeniden eklendiği için geri alma güvenli değil",
        409,
        "COST_OPERATION_NOT_REVERSIBLE",
      );
    await client.query(
      `INSERT INTO product_cost_mappings(
         id,marketplace,barcode,cost_item_code,quantity,effective_unit_cost,
         supplier_price_tier,updated_at
       )VALUES($1,$2,$3,$4,$5,$6,$7,NOW())`,
      [
        removed.id,
        removed.marketplace,
        removed.barcode,
        removed.cost_item_code,
        removed.quantity,
        removed.effective_unit_cost,
        removed.supplier_price_tier,
      ],
    );
    return [{ marketplace: removed.marketplace, barcode: removed.barcode }];
  }

  async _reverseReassignedComponent(client, original) {
    const payload = original.operation_payload || {};
    const before = original.before_snapshot?.mappings?.find(
      (row) =>
        Number(row.cost_item_id) === Number(payload.sourceCostItemId) ||
        Number(row.id) === Number(original.target_id),
    );
    const after = original.after_snapshot?.mappings?.find(
      (row) => Number(row.id) === Number(before?.id),
    );
    if (!before || !after)
      throw new AppError(
        "Maliyet bileşeni değişikliği geri alınamıyor",
        409,
        "COST_OPERATION_NOT_REVERSIBLE",
      );
    const current = (
      await client.query(
        "SELECT * FROM product_cost_mappings WHERE id=$1 FOR UPDATE",
        [after.id],
      )
    ).rows[0];
    if (
      !current ||
      current.marketplace !== after.marketplace ||
      current.barcode !== after.barcode ||
      current.cost_item_code !== after.cost_item_code ||
      Number(current.quantity) !== Number(after.quantity) ||
      Number(current.effective_unit_cost || 0) !==
        Number(after.effective_unit_cost || 0)
    )
      throw new AppError(
        "Maliyet bileşeni daha sonra değiştiği için güvenle geri alınamaz",
        409,
        "COST_OPERATION_NOT_REVERSIBLE",
      );
    const duplicate = await client.query(
      `SELECT id FROM product_cost_mappings
       WHERE marketplace=$1 AND barcode=$2 AND cost_item_code=$3 AND id<>$4
       FOR UPDATE`,
      [before.marketplace, before.barcode, before.cost_item_code, before.id],
    );
    if (duplicate.rowCount)
      throw new AppError(
        "Önceki fiziki ürün daha sonra yeniden bağlandığı için geri alma güvenli değil",
        409,
        "COST_OPERATION_NOT_REVERSIBLE",
      );
    await client.query(
      `UPDATE product_cost_mappings SET cost_item_code=$2,quantity=$3,
         effective_unit_cost=$4,supplier_price_tier=$5,updated_at=NOW()
       WHERE id=$1`,
      [
        before.id,
        before.cost_item_code,
        before.quantity,
        before.effective_unit_cost,
        before.supplier_price_tier,
      ],
    );
    return [{ marketplace: before.marketplace, barcode: before.barcode }];
  }

  async _mappingPricing(queryable, item, quantity, lock = false) {
    const selectedOffer = (
      await queryable.query(
        `SELECT offer.*,relation.id AS selected_relation_id
         FROM cost_item_supplier_offers relation
         JOIN file_market_items offer ON offer.id=relation.supplier_offer_id
         WHERE relation.cost_item_id=$1 AND relation.status='APPROVED'
           AND relation.is_selected=TRUE
         ORDER BY relation.id DESC LIMIT 1${
           lock ? " FOR UPDATE OF relation,offer" : ""
         }`,
        [item.id],
      )
    ).rows[0];
    return this._resolvedMappingPricing(item, quantity, selectedOffer);
  }

  _resolvedMappingPricing(item, quantity, selectedOffer) {
    if (
      item.price_source === "GRATIS" &&
      (!selectedOffer ||
        selectedOffer.supplier_code !== "GRATIS" ||
        selectedOffer.availability !== "AVAILABLE" ||
        selectedOffer.raw_data?.historical_price_only ||
        !(Number(selectedOffer.current_price) > 0) ||
        Date.parse(selectedOffer.last_seen_at) <
          Date.now() - 30 * 24 * 60 * 60 * 1000)
    )
      return {
        unitCost: null,
        effectiveUnitCost: null,
        tier: null,
        offer: selectedOffer || null,
      };
    if (
      !selectedOffer ||
      !["BIZIM_MARKET", "GRATIS"].includes(selectedOffer.supplier_code)
    )
      return {
        unitCost: item.unit_cost == null ? null : Number(item.unit_cost),
        effectiveUnitCost: null,
        tier: null,
        offer: selectedOffer || null,
      };
    const selected =
      selectedOffer.supplier_code === "GRATIS"
        ? gratisPriceForQuantity(selectedOffer, quantity)
        : priceTierForQuantity(
            selectedOffer.current_price,
            selectedOffer.price_tiers || [],
            quantity,
          );
    return {
      unitCost: selected.tier
        ? Number(selected.unitPrice)
        : Number(item.unit_cost),
      effectiveUnitCost: selected.tier ? Number(selected.unitPrice) : null,
      tier: selected.tier || null,
      offer: selectedOffer,
    };
  }

  async _applyMappingPricing(client, mappingId, item, quantity) {
    const pricing = await this._mappingPricing(client, item, quantity, true);
    await client.query(
      `UPDATE product_cost_mappings
       SET effective_unit_cost=$2,supplier_price_tier=$3::jsonb,updated_at=NOW()
       WHERE id=$1`,
      [
        mappingId,
        pricing.effectiveUnitCost,
        pricing.tier ? JSON.stringify(pricing.tier) : null,
      ],
    );
  }

  async _applyOfferPricing(client, costItemId, offer) {
    const item = await this._costItem(client, costItemId);
    const mappings = await client.query(
      `SELECT id,quantity FROM product_cost_mappings
       WHERE cost_item_code=$1 FOR UPDATE`,
      [item.item_code],
    );
    for (const mapping of mappings.rows) {
      const selected =
        offer.supplier_code === "BIZIM_MARKET"
          ? priceTierForQuantity(
              offer.current_price,
              offer.price_tiers || [],
              mapping.quantity,
            )
          : offer.supplier_code === "GRATIS"
            ? gratisPriceForQuantity(offer, mapping.quantity)
            : { tier: null, unitPrice: Number(offer.current_price) };
      await client.query(
        `UPDATE product_cost_mappings
         SET effective_unit_cost=$2,supplier_price_tier=$3::jsonb,updated_at=NOW()
         WHERE id=$1`,
        [
          mapping.id,
          selected.tier ? selected.unitPrice : null,
          selected.tier ? JSON.stringify(selected.tier) : null,
        ],
      );
    }
  }

  async _syncLegacyLink(client, costItemId, supplierOfferId, actor) {
    const item = await this._costItem(client, costItemId);
    await client.query(
      `INSERT INTO cost_item_file_links(
         cost_item_code,file_market_item_id,confidence,status,approved_by,approved_at
       )VALUES($1,$2,1,'APPROVED',$3,NOW())
       ON CONFLICT(cost_item_code) DO UPDATE SET
         file_market_item_id=$2,confidence=1,status='APPROVED',approved_by=$3,
         approved_at=NOW(),updated_at=NOW()`,
      [item.item_code, supplierOfferId, actor],
    );
  }

  async _availableCostItemCode(queryable, offer, lock = false) {
    const baseCode = generatedCostCode(offer);
    const fallbackCode = uniqueCostCode(baseCode, offer);
    const rows = (
      await queryable.query(
        `SELECT item_code FROM cost_items
         WHERE item_code=ANY($1::text[])${lock ? " FOR UPDATE" : ""}`,
        [[baseCode, fallbackCode]],
      )
    ).rows;
    const occupied = new Set(rows.map((row) => row.item_code));
    if (!occupied.has(baseCode)) return baseCode;
    if (!occupied.has(fallbackCode)) return fallbackCode;
    throw new AppError(
      "Supplier offer için güvenli maliyet kodu ayrılamadı",
      409,
      "COST_ITEM_CODE_EXISTS",
    );
  }

  async _costItem(queryable, id, suffix = "") {
    const row = (
      await queryable.query(`SELECT * FROM cost_items WHERE id=$1${suffix}`, [
        id,
      ])
    ).rows[0];
    if (!row)
      throw new AppError("Cost item bulunamadı", 404, "COST_ITEM_NOT_FOUND");
    return row;
  }

  async _supplierOffer(queryable, id, suffix = "") {
    const row = (
      await queryable.query(
        `SELECT * FROM file_market_items WHERE id=$1${suffix}`,
        [id],
      )
    ).rows[0];
    if (!row)
      throw new AppError(
        "Supplier offer bulunamadı",
        404,
        "SUPPLIER_OFFER_NOT_FOUND",
      );
    return row;
  }

  async _supplierRelations(queryable, costItemId, suffix = "") {
    return (
      await queryable.query(
        `SELECT * FROM cost_item_supplier_offers
         WHERE cost_item_id=$1 ORDER BY id${suffix}`,
        [costItemId],
      )
    ).rows;
  }

  async _mappings(queryable, itemCode, suffix = "") {
    const lockClause = suffix ? " FOR UPDATE OF pcm" : "";
    return (
      await queryable.query(
        `SELECT pcm.*,p.product_name,p.is_active,p.archived
         FROM product_cost_mappings pcm
         LEFT JOIN products p ON p.marketplace=pcm.marketplace AND p.barcode=pcm.barcode
         WHERE pcm.cost_item_code=$1 ORDER BY pcm.marketplace,pcm.barcode,pcm.id${lockClause}`,
        [itemCode],
      )
    ).rows;
  }

  // The product row is the scope lock, including when no mapping exists yet.
  // Preview and apply share normalization; preview never creates canonical rows.
  async _recipeState(queryable, payload, lock = false) {
    const marketplace = normalizedMarketplace(payload.marketplace);
    const barcode = required(payload.barcode, "barcode");
    if (
      !Array.isArray(payload.components) ||
      !payload.components.length ||
      payload.components.length > 100 ||
      payload.components.some(
        (row) =>
          !row ||
          typeof row !== "object" ||
          Array.isArray(row) ||
          (row.costItemId != null && row.supplierOfferId != null),
      )
    )
      throw new AppError(
        "Recipe 1–100 bileşen içermelidir",
        400,
        "VALIDATION_ERROR",
      );
    const suffix = lock ? " FOR UPDATE" : "";
    const product = (
      await queryable.query(
        `SELECT * FROM products WHERE marketplace=$1 AND barcode=$2${suffix}`,
        [marketplace, barcode],
      )
    ).rows[0];
    if (!product)
      throw new AppError("Ürün bulunamadı", 404, "PRODUCT_NOT_FOUND");
    const mappings = (
      await queryable.query(
        `SELECT * FROM product_cost_mappings WHERE marketplace=$1 AND barcode=$2 ORDER BY id${suffix}`,
        [marketplace, barcode],
      )
    ).rows;
    const codes = [...new Set(mappings.map((row) => row.cost_item_code))];
    const targetIds = [
      ...new Set(
        payload.components
          .filter((row) => row.costItemId != null)
          .map((row) => positiveId(row.costItemId, "costItemId")),
      ),
    ];
    const items = (
      await queryable.query(
        `SELECT * FROM cost_items WHERE item_code=ANY($1::text[]) OR id=ANY($2::bigint[]) ORDER BY id${suffix}`,
        [codes, targetIds],
      )
    ).rows;
    const currentItems = items.filter((item) => codes.includes(item.item_code));
    if (currentItems.length !== codes.length)
      throw new AppError(
        "Önce orphan mapping incelemesi tamamlanmalıdır",
        409,
        "ORPHAN_MAPPING",
      );
    const selectedOffers = items.length
      ? (
          await queryable.query(
            `SELECT offer.*,relation.id AS selected_relation_id,relation.cost_item_id AS recipe_item_id
       FROM cost_item_supplier_offers relation
       JOIN file_market_items offer ON offer.id=relation.supplier_offer_id
       WHERE relation.cost_item_id=ANY($1::bigint[]) AND relation.status='APPROVED' AND relation.is_selected=TRUE
       ORDER BY relation.id${lock ? " FOR UPDATE OF relation,offer" : ""}`,
            [items.map((item) => item.id)],
          )
        ).rows
      : [];
    const offerByItem = new Map(
      selectedOffers.map(({ recipe_item_id, ...offer }) => [
        Number(recipe_item_id),
        offer,
      ]),
    );
    const currentSources = currentItems.map((item) => ({
      itemId: item.id,
      offer: offerByItem.get(Number(item.id)) || null,
    }));
    const components = [],
      proposed = [],
      dependencies = [],
      seen = new Set();
    for (const component of payload.components) {
      const quantity = positiveInteger(component.quantity, "quantity");
      let normalized, item, pricing, dependency, key;
      if (component.costItemId != null) {
        const costItemId = positiveId(component.costItemId, "costItemId");
        item = items.find((candidate) => Number(candidate.id) === costItemId);
        if (!item)
          throw new AppError(
            "Cost item bulunamadı",
            404,
            "COST_ITEM_NOT_FOUND",
          );
        if (item.lifecycle_status === "ARCHIVED")
          throw new AppError(
            "Arşivli maliyet kalemi seçilemez",
            409,
            "COST_ITEM_ARCHIVED",
          );
        pricing = this._resolvedMappingPricing(
          item,
          quantity,
          offerByItem.get(costItemId),
        );
        normalized = { costItemId, quantity };
        dependency = { item, offer: pricing.offer };
        key = `canonical:${costItemId}`;
      } else {
        const type =
          component.supplierOfferId != null
            ? "CREATE_COST_ITEM_FROM_OFFER_AND_ASSIGN"
            : "CREATE_MANUAL_COST";
        const state = await this._operationState(
          queryable,
          type,
          {
            ...component,
            marketplace,
            barcode,
            quantity,
            sourceCostItemId: null,
            addToRecipe: true,
          },
          lock,
        );
        normalized = { ...state.payload };
        delete normalized.marketplace;
        delete normalized.barcode;
        delete normalized.sourceCostItemId;
        delete normalized.addToRecipe;
        item = {
          item_name: normalized.itemName,
          unit_desi: normalized.unitDesi,
        };
        pricing = { unitCost: state.impact.targetUnitCost };
        dependency = { offers: state.before.offers };
        key =
          component.supplierOfferId != null
            ? `offer:${normalized.supplierOfferId}`
            : `manual:${normalized.itemCode}`;
      }
      if (seen.has(key))
        throw new AppError(
          "Bu fiziki ürün zaten bağlı. Adedini değiştirebilirsiniz.",
          409,
          "TARGET_MAPPING_EXISTS",
        );
      seen.add(key);
      components.push(normalized);
      dependencies.push(dependency);
      proposed.push({
        itemName: item.item_name,
        quantity,
        unitCost: pricing.unitCost == null ? null : Number(pricing.unitCost),
        unitDesi: Number(item.unit_desi || 0),
        lineCost:
          pricing.unitCost == null ? null : quantity * Number(pricing.unitCost),
      });
    }
    const current = mappings.map((row) => {
      const item = currentItems.find(
        (candidate) => candidate.item_code === row.cost_item_code,
      );
      const source = offerByItem.get(Number(item.id));
      const price =
        item.price_source === "GRATIS"
          ? this._resolvedMappingPricing(item, row.quantity, source).unitCost
          : (row.effective_unit_cost ?? item.unit_cost);
      return {
        itemName: item.item_name,
        quantity: Number(row.quantity),
        unitCost: price == null ? null : Number(price),
        unitDesi: Number(item.unit_desi || 0),
        lineCost: price == null ? null : Number(row.quantity) * Number(price),
      };
    });
    // Match CostEngine's NUMERIC arithmetic and CEIL; float accumulation can
    // otherwise push an exact integer desi total into the next shipping tier.
    const totals = async (rows) => {
      const result = (
        await queryable.query(
          `SELECT
        CASE WHEN COUNT(*) FILTER (WHERE value->>'unitCost' IS NULL)>0 THEN NULL
          ELSE COALESCE(SUM((value->>'quantity')::numeric*(value->>'unitCost')::numeric),0) END cost,
        COALESCE($2::numeric,CEIL(COALESCE(SUM((value->>'quantity')::numeric*(value->>'unitDesi')::numeric),0))) effective_desi
        FROM jsonb_array_elements($1::jsonb)`,
          [JSON.stringify(rows), product.manual_desi_override],
        )
      ).rows[0];
      return {
        cost: result.cost == null ? null : Number(result.cost),
        effectiveDesi: Number(result.effective_desi),
      };
    };
    // Only inputs are fingerprinted: periodic recalculation must not stale its own preview.
    const productInputs = Object.fromEntries(
      [
        "marketplace",
        "barcode",
        "manual_desi_override",
        "commission_rate",
        "service_fee",
        "target_profit",
      ].map((key) => [key, product[key]]),
    );
    return {
      payload: { marketplace, barcode, components },
      target: { type: "product_recipe", id: `${marketplace}:${barcode}` },
      before: {
        ...this._snapshot({ mappings, costItems: currentItems }),
        productInputs,
        currentSources,
        dependencies,
      },
      impact: {
        mappingCount: 1,
        byMarketplace: { [marketplace]: 1 },
        activeProductCount: product.is_active && !product.archived ? 1 : 0,
        marketplace,
        barcode,
        manualDesiOverride: product.manual_desi_override,
        currentRecipe: current,
        proposedRecipe: proposed,
        currentTotals: await totals(current),
        proposedTotals: await totals(proposed),
      },
      warnings: proposed.some((row) => row.unitDesi <= 0)
        ? ["TARGET_DESI_MISSING"]
        : [],
    };
  }

  async _replaceRecipe(client, state, context) {
    const { marketplace, barcode, components } = state.payload;
    await client.query(
      "DELETE FROM product_cost_mappings WHERE marketplace=$1 AND barcode=$2",
      [marketplace, barcode],
    );
    const existing = components
      .filter((component) => component.costItemId)
      .map((component) => {
        const dependency = state.before.dependencies.find(
          (row) => Number(row.item?.id) === component.costItemId,
        );
        const pricing = this._resolvedMappingPricing(
          dependency.item,
          component.quantity,
          dependency.offer,
        );
        return {
          item_code: dependency.item.item_code,
          quantity: component.quantity,
          effective_unit_cost: pricing.effectiveUnitCost,
          supplier_price_tier: pricing.tier,
        };
      });
    if (existing.length)
      await client.query(
        `INSERT INTO product_cost_mappings(marketplace,barcode,cost_item_code,quantity,effective_unit_cost,supplier_price_tier,updated_at)
       SELECT $1,$2,x.item_code,x.quantity,x.effective_unit_cost,x.supplier_price_tier,NOW()
       FROM jsonb_to_recordset($3::jsonb) AS x(item_code text,quantity numeric,effective_unit_cost numeric,supplier_price_tier jsonb)`,
        [marketplace, barcode, JSON.stringify(existing)],
      );
    const created = [];
    for (const component of components.filter((row) => !row.costItemId)) {
      const payload = { ...component, marketplace, barcode, addToRecipe: true };
      const result = component.supplierOfferId
        ? await this._createLiveCostAndAssign(client, { payload }, context)
        : await this._createManualCost(client, { payload }, context);
      created.push({
        snapshot: result.after,
        manual: !component.supplierOfferId,
      });
    }
    const mappings = (
      await client.query(
        "SELECT * FROM product_cost_mappings WHERE marketplace=$1 AND barcode=$2 ORDER BY id",
        [marketplace, barcode],
      )
    ).rows;
    const itemIds = (
      await client.query(
        `SELECT id,item_code FROM cost_items WHERE item_code=ANY($1::text[])`,
        [mappings.map((row) => row.cost_item_code)],
      )
    ).rows;
    const undoPayload = {
      marketplace,
      barcode,
      components: mappings.map((row) => ({
        costItemId: Number(
          itemIds.find((item) => item.item_code === row.cost_item_code).id,
        ),
        quantity: Number(row.quantity),
      })),
    };
    const undoState = await this._recipeState(client, undoPayload, true);
    return {
      after: {
        mappings,
        costItems: undoState.before.costItems,
        recipeTotals: state.impact.proposedTotals,
        created,
        undoPayload,
        undoFingerprint: fingerprint(undoState),
      },
      affectedMappings: [{ marketplace, barcode }],
    };
  }

  async _reverseRecipe(client, original) {
    const after = original.after_snapshot;
    const current = await this._recipeState(client, after.undoPayload, true);
    if (fingerprint(current) !== after.undoFingerprint)
      throw new AppError(
        "Recipe veya kaynakları daha sonra değişti",
        409,
        "COST_OPERATION_NOT_REVERSIBLE",
      );
    for (const item of original.before_snapshot.costItems) {
      const present = await this._costItem(client, item.id, " FOR UPDATE");
      const pricing = await this._mappingPricing(client, present, 1, true);
      const source = original.before_snapshot.currentSources.find(
        (row) => Number(row.itemId) === Number(item.id),
      );
      if (
        fingerprint(present) !== fingerprint(item) ||
        fingerprint(pricing.offer) !== fingerprint(source.offer)
      )
        throw new AppError(
          "Önceki recipe kaynağı daha sonra değişti",
          409,
          "COST_OPERATION_NOT_REVERSIBLE",
        );
    }
    // A later operation involving this product blocks undo even if values were restored.
    const later = await client.query(
      `SELECT id FROM cost_integrity_operations
      WHERE id>$1 AND status IN('APPLIED','REVERSED')
        AND operation_payload->>'marketplace'=$2 AND operation_payload->>'barcode'=$3`,
      [original.id, after.undoPayload.marketplace, after.undoPayload.barcode],
    );
    if (later.rowCount)
      throw new AppError(
        "Recipe üzerinde sonraki operasyon var",
        409,
        "COST_OPERATION_NOT_REVERSIBLE",
      );
    for (const entry of after.created) {
      // The established LIVE reversal checks all external uses and source dependencies.
      // Manual creations receive the same dependency checks before their existing cleanup.
      const synthetic = {
        ...original,
        after_snapshot: entry.snapshot,
        before_snapshot: { mappings: [] },
      };
      await this._reverseLiveCostCreate(client, synthetic);
      if (entry.manual)
        await client.query("DELETE FROM file_market_items WHERE id=$1", [
          entry.snapshot.offers[0].id,
        ]);
    }
    const { marketplace, barcode } = after.undoPayload;
    await client.query(
      "DELETE FROM product_cost_mappings WHERE marketplace=$1 AND barcode=$2",
      [marketplace, barcode],
    );
    for (const row of original.before_snapshot.mappings)
      await client.query(
        `INSERT INTO product_cost_mappings(id,marketplace,barcode,cost_item_code,quantity,effective_unit_cost,supplier_price_tier,updated_at)
       VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8)`,
        [
          row.id,
          row.marketplace,
          row.barcode,
          row.cost_item_code,
          row.quantity,
          row.effective_unit_cost,
          row.supplier_price_tier,
          row.updated_at,
        ],
      );
    return [{ marketplace, barcode }];
  }

  async _productRecipe(queryable, marketplace, barcode, lock = false) {
    return (
      await queryable.query(
        `SELECT pcm.*,ci.id AS cost_item_id,ci.item_name,ci.unit_cost,ci.unit_desi,
                p.product_name,p.is_active,p.archived,p.desi,p.manual_desi_override,
                p.packaging_profile_name,p.packaging_rule_source,p.packaging_cost
         FROM product_cost_mappings pcm
         JOIN cost_items ci ON ci.item_code=pcm.cost_item_code
         JOIN products p ON p.marketplace=pcm.marketplace AND p.barcode=pcm.barcode
         WHERE pcm.marketplace=$1 AND pcm.barcode=$2
         ORDER BY pcm.id${lock ? " FOR UPDATE OF pcm" : ""}`,
        [marketplace, barcode],
      )
    ).rows;
  }

  async _aliases(queryable, aliasCodes, canonicalIds, lock = false) {
    return (
      await queryable.query(
        `SELECT * FROM cost_item_aliases
         WHERE alias_code=ANY($1::text[])
            OR canonical_cost_item_id=ANY($2::bigint[])
         ORDER BY id${lock ? " FOR UPDATE" : ""}`,
        [
          aliasCodes.length ? aliasCodes : [""],
          canonicalIds.length ? canonicalIds : [0],
        ],
      )
    ).rows;
  }

  async _legacyLinks(queryable, itemCode, lock = false) {
    return (
      await queryable.query(
        `SELECT * FROM cost_item_file_links
         WHERE cost_item_code=$1 ORDER BY id${lock ? " FOR UPDATE" : ""}`,
        [itemCode],
      )
    ).rows;
  }

  _snapshot({
    costItems = [],
    relations = [],
    mappings = [],
    offers = [],
    aliases = [],
    legacyLinks = [],
    orphan = null,
  }) {
    return {
      costItems,
      relations,
      mappings,
      offers,
      aliases,
      legacyLinks,
      orphan,
    };
  }

  _impact(mappings, oldUnitCost, newUnitCost) {
    const byMarketplace = { TRENDYOL: 0, HEPSIBURADA: 0 };
    for (const mapping of mappings)
      byMarketplace[mapping.marketplace] =
        (byMarketplace[mapping.marketplace] || 0) + 1;
    return {
      mappingCount: mappings.length,
      byMarketplace,
      activeProductCount: mappings.filter(
        (row) => row.is_active && !row.archived,
      ).length,
      currentUnitCost: oldUnitCost === null ? null : Number(oldUnitCost),
      targetUnitCost: newUnitCost === null ? null : Number(newUnitCost),
      unitCostDelta:
        newUnitCost === null || oldUnitCost === null
          ? null
          : Number(newUnitCost) - Number(oldUnitCost),
      mappings: mappings.map((row) => ({
        id: Number(row.id),
        marketplace: row.marketplace,
        barcode: row.barcode,
        productName: row.product_name || null,
        quantity: Number(row.quantity),
        active: Boolean(row.is_active && !row.archived),
      })),
    };
  }

  _assignmentImpact(
    mapping,
    {
      currentUnitCost,
      targetUnitCost,
      currentQuantity,
      targetQuantity,
      currentUnitDesi,
      targetUnitDesi,
      product,
      recipe = [],
      sourceMapping = null,
    },
  ) {
    const normalizedCurrentQuantity =
      currentQuantity == null ? null : Number(currentQuantity);
    const normalizedTargetQuantity = Number(targetQuantity);
    const normalizedCurrentUnitCost =
      currentUnitCost == null ? null : Number(currentUnitCost);
    const normalizedTargetUnitCost = Number(targetUnitCost);
    const normalizedCurrentUnitDesi =
      currentUnitDesi == null ? null : Number(currentUnitDesi);
    const normalizedTargetUnitDesi = Number(targetUnitDesi || 0);
    const recipeCurrentCost = recipe.reduce(
      (total, row) =>
        total +
        Number(row.quantity) *
          Number(row.effective_unit_cost ?? row.unit_cost ?? 0),
      0,
    );
    const recipeCurrentDesi = recipe.reduce(
      (total, row) => total + Number(row.quantity) * Number(row.unit_desi || 0),
      0,
    );
    const sourceLineCost = sourceMapping
      ? Number(sourceMapping.quantity) *
        Number(
          sourceMapping.effective_unit_cost ?? sourceMapping.unit_cost ?? 0,
        )
      : 0;
    const sourceLineDesi = sourceMapping
      ? Number(sourceMapping.quantity) * Number(sourceMapping.unit_desi || 0)
      : 0;
    const targetLineCost = normalizedTargetQuantity * normalizedTargetUnitCost;
    const targetTotalDesi = normalizedTargetQuantity * normalizedTargetUnitDesi;
    const recipeTargetCost =
      recipeCurrentCost - sourceLineCost + targetLineCost;
    const recipeTargetDesi =
      recipeCurrentDesi - sourceLineDesi + targetTotalDesi;
    return {
      ...this._impact(
        [{ ...mapping, quantity: normalizedTargetQuantity }],
        normalizedCurrentUnitCost,
        normalizedTargetUnitCost,
      ),
      currentQuantity: normalizedCurrentQuantity,
      targetQuantity: normalizedTargetQuantity,
      currentLineCost:
        normalizedCurrentQuantity == null || normalizedCurrentUnitCost == null
          ? null
          : normalizedCurrentQuantity * normalizedCurrentUnitCost,
      targetLineCost,
      currentUnitDesi: normalizedCurrentUnitDesi,
      targetUnitDesi: normalizedTargetUnitDesi,
      currentTotalDesi:
        normalizedCurrentQuantity == null || normalizedCurrentUnitDesi == null
          ? null
          : normalizedCurrentQuantity * normalizedCurrentUnitDesi,
      targetTotalDesi,
      recipeCurrentCost,
      recipeTargetCost,
      recipeCurrentDesi,
      recipeTargetDesi,
      effectiveProductDesi:
        product?.manual_desi_override == null
          ? Number(product?.desi || 0)
          : Number(product.manual_desi_override),
      manualDesiOverride:
        product?.manual_desi_override == null
          ? null
          : Number(product.manual_desi_override),
      targetEffectiveProductDesi:
        product?.manual_desi_override == null
          ? Math.ceil(recipeTargetDesi)
          : Number(product.manual_desi_override),
      packagingProfileName: product?.packaging_profile_name || null,
      packagingRuleSource: product?.packaging_rule_source || null,
      packagingCost: Number(product?.packaging_cost || 0),
    };
  }

  async _currentSnapshot(client, before) {
    const costItems = [];
    for (const item of before.costItems || []) {
      const current = await client.query(
        "SELECT * FROM cost_items WHERE id=$1",
        [item.id],
      );
      if (current.rowCount) costItems.push(current.rows[0]);
    }
    const itemIds = costItems.map((item) => Number(item.id));
    const relations = itemIds.length
      ? (
          await client.query(
            `SELECT * FROM cost_item_supplier_offers
             WHERE cost_item_id=ANY($1::bigint[]) ORDER BY id`,
            [itemIds],
          )
        ).rows
      : [];
    const itemCodes = costItems.map((item) => item.item_code);
    const mappings = itemCodes.length
      ? (
          await client.query(
            `SELECT * FROM product_cost_mappings
             WHERE cost_item_code=ANY($1::text[]) ORDER BY id`,
            [itemCodes],
          )
        ).rows
      : [];
    const aliases =
      itemCodes.length || itemIds.length
        ? await this._aliases(client, itemCodes, itemIds)
        : [];
    const legacyLinks = itemCodes.length
      ? (
          await client.query(
            `SELECT * FROM cost_item_file_links
             WHERE cost_item_code=ANY($1::text[]) ORDER BY id`,
            [itemCodes],
          )
        ).rows
      : [];
    const offerIds = [
      ...new Set(
        [
          ...(before.offers || []).map((offer) => Number(offer.id)),
          ...relations.map((relation) => Number(relation.supplier_offer_id)),
        ].filter(Boolean),
      ),
    ];
    const offers = offerIds.length
      ? (
          await client.query(
            "SELECT * FROM file_market_items WHERE id=ANY($1::bigint[]) ORDER BY id",
            [offerIds],
          )
        ).rows
      : [];
    return { costItems, relations, mappings, offers, aliases, legacyLinks };
  }

  async _startOperation(client, input) {
    return (
      await client.query(
        `INSERT INTO cost_integrity_operations(
           batch_id,operation_type,actor,reason,target_type,target_id,status,
           idempotency_key,preview_fingerprint,operation_payload,reverses_operation_id
         )VALUES($1,$2,$3,$4,$5,$6,'PLANNED',$7,$8,$9::jsonb,$10)
         RETURNING *`,
        [
          crypto.randomUUID(),
          input.operationType,
          input.actor,
          input.reason,
          input.targetType,
          input.targetId === undefined ? null : String(input.targetId),
          input.idempotencyKey,
          input.previewFingerprint || null,
          JSON.stringify(input.payload || {}),
          input.reversesOperationId || null,
        ],
      )
    ).rows[0];
  }

  async _finishOperation(client, operationId, { before, after }) {
    return (
      await client.query(
        `UPDATE cost_integrity_operations
         SET before_snapshot=$2::jsonb,after_snapshot=$3::jsonb,status='APPLIED'
         WHERE id=$1 RETURNING *`,
        [
          operationId,
          JSON.stringify(before || null),
          JSON.stringify(after || null),
        ],
      )
    ).rows[0];
  }

  async _idempotentResult(client, key) {
    return (
      await client.query(
        `SELECT * FROM cost_integrity_operations
         WHERE idempotency_key=$1 AND status IN('PLANNED','APPLIED','REVERSED')
         LIMIT 1 FOR UPDATE`,
        [key],
      )
    ).rows[0];
  }

  async _lockIdempotency(client, key) {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [key]);
  }

  _assertFresh(actual, expected) {
    if (actual !== expected)
      throw new AppError(
        "Preview alındıktan sonra maliyet verisi değişti",
        409,
        "STALE_PREVIEW",
      );
  }

  async _recalculate(client, mappings) {
    if (!this.costEngine?.recalculate) return;
    const unique = new Map();
    for (const mapping of mappings || [])
      if (mapping?.marketplace && mapping?.barcode)
        unique.set(`${mapping.marketplace}:${mapping.barcode}`, mapping);
    for (const mapping of unique.values())
      await this.costEngine.recalculate(
        mapping.barcode,
        client,
        mapping.marketplace,
      );
  }
}

module.exports = { CostIntegrityService, fingerprint };
