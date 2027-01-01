const {
  tariffPeriod,
  tariffVersionSQL,
  GUARD,
  scopedSQL,
  expectedRates,
} = require("../domain/trendyol-tariff");
const { bandSQL, standardSQL } = require("../domain/shipping-policy");
const { blockedGratisCostSql } = require("../domain/gratis-purchasing");
const { AppError } = require("../utils/errors");
const { env } = require("../config/env");

class CostEngineService {
  constructor(db, { hbCashEconomy = null } = {}) {
    this.db = db;
    this.hbCashEconomy = hbCashEconomy;
  }

  async recalculate(
    barcode,
    queryable = this.db,
    marketplace = "TRENDYOL",
    providerReads = null,
  ) {
    queryable = queryable || this.db;
    if (
      Array.isArray(barcode) &&
      (!barcode.length ||
        queryable === this.db ||
        barcode.some((x) => typeof x !== "string" || !x.trim()))
    ) {
      throw new AppError(
        "Ürün grubu yalnız işlem içinde hesaplanabilir",
        400,
        "INVALID_COST_BATCH",
      );
    }
    const normalizedMarketplace = String(
      marketplace || "TRENDYOL",
    ).toUpperCase();
    // Keep legacy recomputation and cash cache/scalars atomic. Never publish an
    // intermediate net-only floor to another connection during ENFORCE refresh.
    // Callers already owning a transaction pass their client and keep ownership.
    if (
      normalizedMarketplace === "HEPSIBURADA" &&
      this.hbCashEconomy?.policy().mode !== "OFF" &&
      this.hbCashEconomy &&
      queryable === this.db
    ) {
      const policy = this.hbCashEconomy.policy();
      const scopedRows = policy.entries.length
        ? (
            await this.db.query(
              "SELECT marketplace,barcode,merchant_sku,hb_sku FROM products WHERE marketplace='HEPSIBURADA' AND ($1::text IS NULL OR barcode=$1) AND merchant_sku=ANY($2::text[])",
              [barcode || null, policy.entries.map((e) => e.merchantSku)],
            )
          ).rows.filter((p) => this.hbCashEconomy.scope(p, policy))
        : [];
      const reads = await this.hbCashEconomy.preload(scopedRows);
      const client = await this.db.connect();
      try {
        await client.query("BEGIN");
        const result = await this.recalculate(
          barcode,
          client,
          marketplace,
          reads,
        );
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    }
    if (
      normalizedMarketplace === "HEPSIBURADA" &&
      this.hbCashEconomy?.policy().entries.length
    ) {
      const schema = await queryable.query(
        "SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='products' AND column_name='hb_cash_economics'",
      );
      if (!schema.rows.length)
        throw new AppError(
          "HB cash draft schema has not been approved/applied",
          409,
          "HB_CASH_SCHEMA_REQUIRED",
        );
    }
    const stored = (
      await queryable.query(
        `SELECT key,value FROM system_settings
         WHERE key IN(
           'default_carrier','service_fee',
           'default_carrier_trendyol','default_carrier_hepsiburada',
           'service_fee_trendyol','service_fee_hepsiburada'
         )${normalizedMarketplace === "TRENDYOL" ? ` UNION ALL SELECT 'ty_dates',to_jsonb(${tariffVersionSQL})` : ""}`,
      )
    ).rows;
    const settings = Object.fromEntries(
      stored.map((row) => [row.key, row.value]),
    );
    const calendar = tariffPeriod(
      normalizedMarketplace === "TRENDYOL" ? settings.ty_dates : null,
    );
    const { version, lower, upper } = calendar;
    const params = [
      settings[`default_carrier_${normalizedMarketplace.toLowerCase()}`] ||
        settings.default_carrier ||
        env.defaultCarrier,
      calendar.serviceFee ??
        Number(
          settings[`service_fee_${normalizedMarketplace.toLowerCase()}`] ??
            settings.service_fee ??
            env.defaultServiceFee,
        ),
      normalizedMarketplace,
    ];
    const feeSQL =
      calendar.serviceFee != null
        ? "$2::numeric"
        : "COALESCE(p.service_fee,$2)";
    // Locate the selected identity in the UPDATE statement itself. A
    // connection cannot carry a prior wave's list over the pool boundary.
    const mayProject = normalizedMarketplace === "TRENDYOL" && !version;
    const choose = (build) =>
      mayProject
        ? `CASE WHEN ${scopedSQL} THEN ${build(GUARD)} ELSE ${build(null)} END`
        : build(version);
    const baseSQL = choose((v) => standardSQL(params[0], v));
    const stillCurrent =
      normalizedMarketplace === "TRENDYOL"
        ? `AND ${tariffVersionSQL} IS NOT DISTINCT FROM ${version ? "'" + version + "'::text" : "NULL::text"}`
        : "";
    // A stale standard rate invalidates band pricing as well, including cheap
    // parcels where the wrong base would otherwise be invisible until a raise.
    const standardRates = expectedRates(mayProject ? GUARD : version);
    const grossMatches = Object.hasOwn(standardRates, params[0])
      ? `x.cost_inc_vat=(ARRAY[${standardRates[params[0]]
          .slice(1)
          .map((v) => (v == null ? "NULL" : v.toFixed(2)))
          .join(",")}]::numeric[])[x.desi_kg::int]`
      : "FALSE";
    const verifiedBase = mayProject
      ? `AND (NOT (${scopedSQL}) OR ${grossMatches})`
      : version
        ? `AND ${grossMatches}`
        : "";
    // Concurrent writes can change the price, recipe and target while UPDATE
    // waits on a row lock. Reject the old input revision. Re-read only the
    // conflicting keys with a fresh statement snapshot, bounded under churn.
    const result = { rows: [], rowCount: 0 };
    let retry;
    for (let attempt = 0; attempt < 3; attempt++) {
      const filter =
        retry || Array.isArray(barcode)
          ? "AND p.barcode=ANY($4::text[])"
          : barcode
            ? "AND p.barcode=$4"
            : "";
      const refreshed = await queryable.query(
        `
      WITH mapping_totals AS (
        SELECT pcm.marketplace,pcm.barcode,
          ROUND(SUM(pcm.quantity*COALESCE(pcm.effective_unit_cost,ci.unit_cost)),2) product_cost,
          SUM(pcm.quantity*COALESCE(ci.unit_desi,0)) total_desi,
          COUNT(*) FILTER(WHERE ci.item_code IS NULL OR pcm.quantity<=0) orphan_count,
          COUNT(*) FILTER(WHERE ci.item_code IS NOT NULL AND (ci.unit_cost IS NULL OR ci.unit_cost<=0 OR COALESCE(ci.unit_desi,0)<=0)) incomplete_cost_count,
          COUNT(*) mapping_count
        FROM product_cost_mappings pcm LEFT JOIN cost_items ci ON ci.item_code=pcm.cost_item_code
        WHERE pcm.marketplace=$3 ${filter.replace("p.barcode", "pcm.barcode")} GROUP BY pcm.marketplace,pcm.barcode
      ), calculated AS (
        SELECT p.marketplace,p.barcode,p.xmin AS input_version,COALESCE(mt.product_cost,0) product_cost,
          CEIL(COALESCE(p.manual_desi_override,mt.total_desi,0)) total_desi,
          ${baseSQL} standard_shipping,
          CASE WHEN p.marketplace='TRENDYOL' AND sc.cost_inc_vat>0 AND sc.desi_kg BETWEEN 1 AND 10 THEN ${choose((v) => bandSQL(0, v))} END AS low_rate,
          CASE WHEN p.marketplace='TRENDYOL' AND sc.cost_inc_vat>0 AND sc.desi_kg BETWEEN 1 AND 10 THEN ${choose((v) => bandSQL(1, v))} END AS mid_rate,
          COALESCE(pr.packaging_cost,0) packaging_cost,
          pr.id packaging_rule_id,pr.profile_name packaging_profile_name,
          pr.rule_scope packaging_rule_source,
          COALESCE(mt.orphan_count,0) orphan_count,COALESCE(mt.mapping_count,0) mapping_count,
          COALESCE(mt.incomplete_cost_count,0) incomplete_cost_count,
          (pr.id IS NOT NULL) packaging_rule_found,
          ${blockedGratisCostSql("p")} supplier_cost_unknown
        FROM products p LEFT JOIN mapping_totals mt ON mt.marketplace=p.marketplace AND mt.barcode=p.barcode
        LEFT JOIN LATERAL(
          SELECT * FROM shipping_costs x
          WHERE x.marketplace=p.marketplace AND x.carrier=$1
            AND x.desi_kg=CEIL(COALESCE(p.manual_desi_override,mt.total_desi,0)) ${verifiedBase} LIMIT 1
        ) sc ON TRUE
        LEFT JOIN LATERAL(
          SELECT * FROM packaging_rules x WHERE(
              x.marketplace=p.marketplace OR
              (p.marketplace='HEPSIBURADA' AND x.marketplace='TRENDYOL')
            )
            AND COALESCE(x.active,TRUE)=TRUE AND(
              (x.rule_scope='BARCODE' AND UPPER(x.match_value)=UPPER(p.barcode)) OR
              (x.rule_scope='PRODUCT_NAME' AND p.product_name ILIKE '%'||x.match_value||'%') OR
              (x.rule_scope='CATEGORY' AND p.category_name ILIKE '%'||x.match_value||'%') OR
              (x.rule_scope='BRAND' AND p.brand ILIKE '%'||x.match_value||'%') OR
              (x.rule_scope='DESI' AND CEIL(COALESCE(p.manual_desi_override,mt.total_desi,0)) BETWEEN x.min_desi AND x.max_desi)
            )
          ORDER BY CASE x.rule_scope WHEN 'BARCODE' THEN 5 WHEN 'PRODUCT_NAME' THEN 4
            WHEN 'CATEGORY' THEN 3 WHEN 'BRAND' THEN 2 ELSE 1 END DESC,
            x.priority DESC,
            CASE WHEN x.marketplace=p.marketplace THEN 1 ELSE 0 END DESC,
            x.id DESC LIMIT 1
        ) pr ON TRUE
        WHERE p.marketplace=$3 ${filter}
      ), economics AS (
        SELECT c.*,p.marketplace='HEPSIBURADA' AS hb,
          ROUND(p.my_price*p.commission_rate/100,2) AS net,
          COALESCE(CASE WHEN p.my_price>=0 AND p.my_price<${lower} THEN low_rate WHEN p.my_price>=${lower} AND p.my_price<${upper} THEN mid_rate END,standard_shipping) shipping_cost,
          (c.product_cost+c.standard_shipping+c.packaging_cost+${feeSQL}+COALESCE(p.target_profit,0)) AS required,
          (1-p.commission_rate*0.012) AS margin, p.commission_rate AS sku_rate
        FROM calculated c JOIN products p USING(marketplace,barcode)
      ), priced AS (
        SELECT e.*,CASE WHEN supplier_cost_unknown OR mapping_count=0 OR incomplete_cost_count>0
          OR orphan_count>0 OR product_cost<=0 OR total_desi<=0 OR standard_shipping<=0
          OR NOT packaging_rule_found OR packaging_cost<0 THEN NULL
          WHEN hb AND sku_rate>0 AND margin>0 THEN (
          SELECT MIN(price) FROM (
           SELECT price,ROUND(price*sku_rate/100,2) AS fee
           FROM generate_series(CEIL((required-0.01)*100/margin)/100,
                                 CEIL((required+0.01)*100/margin)/100,0.01) AS price
          ) candidates WHERE price-fee-ROUND(fee*0.20,2)>=required
        ) WHEN NOT hb AND sku_rate>0 AND sku_rate<100 AND standard_shipping>0 AND total_desi>0 THEN (
          SELECT MIN(candidate) FROM (
            SELECT fee, ceiling_price, GREATEST(floor_price,
              (FLOOR(((required-standard_shipping+fee)*100-0.5)*100/(100-sku_rate))+1)/100) AS candidate
            FROM (VALUES (0.01,${(lower - 0.01).toFixed(2)},low_rate),(${lower},${(upper - 0.01).toFixed(2)},mid_rate),
              (CASE WHEN low_rate IS NULL THEN 0.01 ELSE ${upper} END,NULL,standard_shipping)) windows(floor_price,ceiling_price,fee)
            WHERE fee IS NOT NULL
          ) trials WHERE (ceiling_price IS NULL OR candidate<=ceiling_price)
            AND candidate-ROUND(candidate*sku_rate/100,2)>=required-standard_shipping+fee
        ) END AS cash_minimum
        FROM economics e
      ), applied AS (
      UPDATE products p SET
        calculated_product_cost=CASE WHEN c.supplier_cost_unknown THEN NULL ELSE c.product_cost END,desi=c.total_desi,calculated_shipping_cost=c.shipping_cost,
        packaging_cost=c.packaging_cost,service_fee=${feeSQL},
        packaging_rule_id=c.packaging_rule_id,
        packaging_profile_name=c.packaging_profile_name,
        packaging_rule_source=c.packaging_rule_source,
        calculated_total_cost=CASE WHEN NOT c.supplier_cost_unknown THEN c.product_cost+c.shipping_cost+c.packaging_cost+${feeSQL}+COALESCE(p.target_profit,0) END,
        calculated_min_price=CASE WHEN c.supplier_cost_unknown THEN NULL ELSE c.cash_minimum END,
        min_price=CASE WHEN c.supplier_cost_unknown THEN NULL ELSE c.cash_minimum END,
        calculated_net_profit=CASE WHEN c.cash_minimum IS NULL OR p.my_price IS NULL OR p.my_price<=0 THEN NULL WHEN p.commission_rate>0 THEN ROUND(p.my_price-(CASE WHEN c.hb THEN c.net+ROUND(c.net*0.20,2) ELSE c.net END)-c.product_cost-c.shipping_cost-c.packaging_cost-${feeSQL},2) ELSE 0 END,
        calculated_net_margin=CASE WHEN c.cash_minimum IS NULL OR p.my_price IS NULL OR p.my_price<=0 THEN NULL WHEN p.my_price>0 AND p.commission_rate>0 THEN ROUND(((p.my_price-(CASE WHEN c.hb THEN c.net+ROUND(c.net*0.20,2) ELSE c.net END)-c.product_cost-c.shipping_cost-c.packaging_cost-${feeSQL})/p.my_price)*100,2) ELSE 0 END,
        needs_cost_mapping=(c.mapping_count=0 OR c.product_cost<=0 OR c.orphan_count>0 OR c.incomplete_cost_count>0),
        data_complete=(NOT c.supplier_cost_unknown AND c.product_cost>0 AND c.total_desi>0 AND c.shipping_cost>0 AND c.packaging_rule_found AND ${feeSQL}>=0 AND p.commission_rate>0 AND (c.cash_minimum>0 AND c.cash_minimum IS NOT NULL) AND c.orphan_count=0 AND c.incomplete_cost_count=0 AND c.mapping_count>0),
        data_status=CASE
          WHEN c.mapping_count=0 THEN 'MAPPING_MISSING' WHEN c.orphan_count>0 THEN 'ORPHAN_MAPPING'
          WHEN c.supplier_cost_unknown THEN 'SUPPLIER_COST_UNKNOWN'
          WHEN c.incomplete_cost_count>0 THEN 'COST_ITEM_INCOMPLETE'
          WHEN p.commission_rate IS NULL OR p.commission_rate<=0 OR p.commission_rate>=100 OR (c.hb AND c.margin<=0) THEN 'COMMISSION_MISSING'
          WHEN c.total_desi<=0 THEN 'DESI_MISSING' WHEN c.shipping_cost<=0 THEN 'SHIPPING_MISSING'
          WHEN NOT c.packaging_rule_found THEN 'PACKAGING_MISSING' ELSE 'COMPLETE' END,
        updated_at=NOW()
      FROM priced c WHERE p.marketplace=c.marketplace AND p.barcode=c.barcode AND p.xmin=c.input_version ${stillCurrent} RETURNING p.barcode,p.data_complete,p.min_price,to_jsonb(p)->>'merchant_sku' AS merchant_sku,to_jsonb(p)->>'hb_sku' AS hb_sku,to_jsonb(p)->'hb_cash_economics' AS hb_cash_economics
      )
      SELECT c.barcode,a.data_complete,a.min_price,a.merchant_sku,a.hb_sku,a.hb_cash_economics,
             a.barcode IS NULL AS conflicted
        FROM priced c LEFT JOIN applied a ON a.barcode=c.barcode
    `,
        retry || barcode ? [...params, retry || barcode] : params,
      );
      retry = [];
      for (const item of refreshed.rows) {
        if (item.conflicted) retry.push(item.barcode);
        else result.rows.push(item);
      }
      result.rowCount += refreshed.rowCount - retry.length;
      if (!retry.length) break;
      if (attempt === 2)
        throw new AppError(
          "Hesap sırasında ürün değişti",
          409,
          "ECONOMICS_REFRESH_CONFLICT",
        );
    }
    let economicComparisons;
    if (normalizedMarketplace === "HEPSIBURADA" && this.hbCashEconomy) {
      const policy = this.hbCashEconomy.policy();
      const codes = result.rows
        .filter(
          (row) =>
            this.hbCashEconomy.scope(
              { ...row, marketplace: normalizedMarketplace },
              policy,
            ) || row.hb_cash_economics?.applied,
        )
        .map((row) => row.barcode);
      if (codes.length) {
        const rows = (
          await queryable.query(
            `SELECT p.*,row_to_json(ps) AS settings FROM products p LEFT JOIN product_settings ps ON ps.marketplace=p.marketplace AND ps.barcode=p.barcode WHERE p.marketplace='HEPSIBURADA' AND p.barcode=ANY($1::text[]) ORDER BY p.barcode`,
            [codes],
          )
        ).rows;
        economicComparisons = await this.hbCashEconomy.refresh(
          rows,
          queryable,
          providerReads,
        );
      }
    }
    return {
      processed: result.rowCount,
      items: result.rows.map(({ barcode, data_complete, min_price }) => {
        const e = economicComparisons?.find((x) => x.barcode === barcode);
        return {
          barcode,
          data_complete:
            e?.mode === "ENFORCE" && e.blockers ? false : data_complete,
          min_price:
            e?.mode === "ENFORCE" && e.blockers
              ? null
              : e?.applied
                ? e.minimum
                : min_price,
        };
      }),
      ...(economicComparisons ? { economicComparisons } : {}),
    };
  }
}

module.exports = { CostEngineService };
