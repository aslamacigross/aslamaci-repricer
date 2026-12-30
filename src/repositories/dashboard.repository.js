const knownEconomicsSql = (a) =>
  `${a}.data_complete IS TRUE AND ${a}.my_price>0 AND ${a}.commission_rate>0`;

const systemNumericSettingSql = (key) =>
  `(SELECT NULLIF(ss.value #>> '{}','null')::numeric FROM system_settings ss WHERE ss.key='${key}')`;

const productSettingNumericSql = (alias, key) =>
  `(SELECT ps.${key}
     FROM product_settings ps
     WHERE ps.marketplace=${alias}.marketplace AND ps.barcode=${alias}.barcode)`;

const learningNumericSql = (alias, key) =>
  `(SELECT rl.${key}
     FROM repricer_learning rl
     WHERE rl.marketplace=${alias}.marketplace AND rl.barcode=${alias}.barcode)`;

const strategyFactorSql = (alias) =>
  `(CASE COALESCE(
    (SELECT ps.strategy
     FROM product_settings ps
     WHERE ps.marketplace=${alias}.marketplace AND ps.barcode=${alias}.barcode),
    'Normal'
  )
    WHEN 'Temkinli' THEN 0.75
    WHEN 'Agresif' THEN 1.5
    WHEN 'Buybox Odaklı' THEN 1.25
    ELSE 1
  END)`;

const basePriceCutSql = (alias) =>
  `COALESCE(
    (SELECT ps.price_cut_tl
     FROM product_settings ps
     WHERE ps.marketplace=${alias}.marketplace AND ps.barcode=${alias}.barcode),
    ${systemNumericSettingSql("default_price_cut_tl")},
    5
  )`;

const effectivePriceCutSql = (alias) =>
  `LEAST(
    GREATEST(
      GREATEST(${basePriceCutSql(alias)}, COALESCE(${learningNumericSql(alias, "learned_price_cut_tl")},0))
        * ${strategyFactorSql(alias)},
      COALESCE(${productSettingNumericSql(alias, "min_undercut_tl")},0.1)
    ),
    COALESCE(${productSettingNumericSql(alias, "max_undercut_tl")},75)
  )`;

const sellableSql = (alias) =>
  `${alias}.is_active=TRUE AND ${alias}.stock_quantity>0`;

const buyboxDataValidSql = (alias) =>
  `${alias}.buybox_price>0 AND ${alias}.rank IS NOT NULL
    AND ${alias}.buybox_updated_at IS NOT NULL
    AND ${alias}.buybox_updated_at>=NOW()-INTERVAL '20 minutes'`;

const rankPriceConsistentSql = (alias) =>
  `(CASE
    WHEN ${alias}.rank=2 THEN ${alias}.second_price>0 AND ABS(${alias}.second_price-${alias}.my_price)<=0.01
    WHEN ${alias}.rank=3 THEN ${alias}.third_price>0 AND ABS(${alias}.third_price-${alias}.my_price)<=0.01
    ELSE TRUE
  END)`;

const buyboxActionableSql = (alias) =>
  `COALESCE(${alias}.has_multiple_seller,TRUE)=TRUE
    AND ${alias}.rank>1
    AND ${buyboxDataValidSql(alias)}
    AND ${alias}.data_complete=TRUE
    AND NOT (${alias}.my_price<${alias}.buybox_price AND NOT ${rankPriceConsistentSql(alias)})
    AND ${alias}.buybox_price>${alias}.min_price
    AND (
      ${alias}.min_price<=GREATEST(${alias}.buybox_price-${effectivePriceCutSql(alias)},0)
      OR (${rankPriceConsistentSql(alias)} AND ${alias}.min_price<${alias}.my_price)
    )`;

const buyboxUnavailableSql = (alias) =>
  `COALESCE(${alias}.has_multiple_seller,TRUE)=TRUE
    AND ${alias}.rank>1
    AND ${buyboxDataValidSql(alias)}
    AND NOT (${buyboxActionableSql(alias)})`;

const buyboxReasonCodeSql = (alias) =>
  `CASE
    WHEN COALESCE(${alias}.has_multiple_seller,FALSE)=FALSE THEN 'SOLE_SELLER'
    WHEN ${alias}.rank IS NULL OR ${alias}.buybox_price<=0 THEN 'BUYBOX_MISSING'
    WHEN ${alias}.buybox_updated_at IS NULL OR ${alias}.buybox_updated_at<NOW()-INTERVAL '20 minutes' THEN 'BUYBOX_STALE'
    WHEN ${alias}.is_active<>TRUE THEN 'PRODUCT_INACTIVE'
    WHEN ${alias}.stock_quantity<=0 THEN 'OUT_OF_STOCK'
    WHEN ${alias}.data_complete<>TRUE THEN 'COST_INCOMPLETE'
    WHEN COALESCE(${alias}.auto_update,FALSE)<>TRUE THEN 'AUTO_UPDATE_DISABLED'
    WHEN ${alias}.rank>1 AND ${alias}.my_price<${alias}.buybox_price AND NOT ${rankPriceConsistentSql(alias)} THEN 'RANK_PRICE_INCONSISTENT'
    WHEN ${alias}.rank>1 AND ${alias}.buybox_price<=${alias}.min_price THEN 'MIN_PRICE_LIMIT'
    WHEN ${alias}.rank>1 AND NOT (${buyboxActionableSql(alias)}) THEN 'MIN_PRICE_LIMIT'
    ELSE NULL
  END`;

class DashboardRepository {
  constructor(db) {
    this.db = db;
    this.cache = new Map();
    this.loading = new Map();
  }

  async get({ fresh = false, marketplace = "TRENDYOL" } = {}) {
    const normalizedMarketplace = String(
      marketplace || "TRENDYOL",
    ).toUpperCase();
    const cached = this.cache.get(normalizedMarketplace);
    if (!fresh && cached && Date.now() < cached.expiresAt) return cached.data;
    if (!fresh && this.loading.has(normalizedMarketplace))
      return this.loading.get(normalizedMarketplace);

    const pending = this.readSummary(normalizedMarketplace);
    this.loading.set(normalizedMarketplace, pending);
    try {
      const data = await pending;
      if (this.loading.get(normalizedMarketplace) === pending)
        this.cache.set(normalizedMarketplace, {
          data,
          expiresAt: Date.now() + 60000,
        });
      return data;
    } finally {
      if (this.loading.get(normalizedMarketplace) === pending)
        this.loading.delete(normalizedMarketplace);
    }
  }

  // Each market reads all indicators on one connection. Do not let a parallel
  // bitmap/hash plan exhaust shared memory while price jobs need the pool.
  async readSummary(marketplace) {
    if (!this.db.connect) return this.loadIndicators(this.db, marketplace);
    const client = await this.db.connect();
    let discard = false;
    try {
      await client.query("BEGIN READ ONLY");
      await client.query("SET LOCAL max_parallel_workers_per_gather = 0");
      const data = await this.loadIndicators(client, marketplace);
      await client.query("COMMIT");
      return data;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        discard = true;
      }
      throw error;
    } finally {
      client.release(discard);
    }
  }

  async loadIndicators(client, normalizedMarketplace) {
    const [
      kpis,
      categories,
      actions,
      buybox,
      strategies,
      learnedSteps,
      profit,
      risk,
      jobs,
      error,
      settings,
    ] = [
      await client.query(
        `SELECT
        COUNT(*)::int total_products,
        COUNT(*) FILTER(WHERE is_active)::int active_products,
        COUNT(*) FILTER(WHERE stock_quantity>0)::int stocked_products,
        COUNT(*) FILTER(WHERE is_active=TRUE AND stock_quantity>0 AND data_complete)::int complete_products,
        COUNT(*) FILTER(WHERE is_active=TRUE AND stock_quantity>0 AND (data_status='MAPPING_MISSING' OR NOT EXISTS(
          SELECT 1 FROM product_cost_mappings pcm
          WHERE pcm.marketplace=products.marketplace AND pcm.barcode=products.barcode
        )))::int missing_mapping,
        COUNT(*) FILTER(WHERE is_active=TRUE AND stock_quantity>0 AND needs_cost_mapping AND data_status<>'MAPPING_MISSING')::int cost_data_issue,
        COUNT(*) FILTER(WHERE is_active=TRUE AND stock_quantity>0 AND (commission_rate IS NULL OR commission_rate<=0))::int missing_commission,
        COUNT(*) FILTER(WHERE is_active=TRUE AND stock_quantity>0 AND calculated_shipping_cost<=0)::int missing_shipping,
        COUNT(*) FILTER(WHERE is_active=TRUE AND stock_quantity>0 AND calculated_net_profit<0 AND ${knownEconomicsSql("products")})::int loss_products,
        COUNT(*) FILTER(WHERE is_active=TRUE AND stock_quantity>0 AND min_price>0 AND my_price<min_price AND ${knownEconomicsSql("products")})::int below_minimum,
        COUNT(*) FILTER(WHERE ${sellableSql("products")} AND COALESCE(has_multiple_seller,FALSE)=FALSE)::int buybox_single_seller,
        COUNT(*) FILTER(WHERE ${sellableSql("products")} AND COALESCE(has_multiple_seller,TRUE)=TRUE AND rank=1 AND ${buyboxDataValidSql("products")})::int buybox_owned,
        COUNT(*) FILTER(WHERE ${sellableSql("products")} AND ${buyboxActionableSql("products")})::int buybox_available,
        COUNT(*) FILTER(WHERE ${sellableSql("products")} AND ${buyboxUnavailableSql("products")})::int buybox_unavailable,
        COUNT(*) FILTER(WHERE ${sellableSql("products")} AND COALESCE(has_multiple_seller,TRUE)=TRUE AND (rank IS NULL OR buybox_price<=0 OR buybox_updated_at IS NULL OR buybox_updated_at<NOW()-INTERVAL '20 minutes'))::int stale_buybox,
        COUNT(*) FILTER(WHERE is_active=TRUE AND stock_quantity>0 AND auto_update)::int auto_update_enabled,
        ROUND((AVG(calculated_net_margin) FILTER(WHERE ${knownEconomicsSql("products")}))::numeric,2) average_margin,
        (SELECT COUNT(*)::int FROM repricer_actions WHERE marketplace=$1 AND updated_at>NOW()-INTERVAL '24 hours' AND status='RECONCILED_UNKNOWN') reconciled_unknown_actions_24h
        FROM products WHERE marketplace=$1`,
        [normalizedMarketplace],
      ),
      await client.query(
        `SELECT COALESCE(NULLIF(TRIM(category_name),''),'Kategori Yok') name,COUNT(*)::int count,
        ROUND((AVG(calculated_net_margin) FILTER(WHERE ${knownEconomicsSql("products")}))::numeric,2) margin
        FROM products
        WHERE marketplace=$1 AND is_active=TRUE AND stock_quantity>0
        GROUP BY COALESCE(NULLIF(TRIM(category_name),''),'Kategori Yok')
        ORDER BY count DESC LIMIT 12`,
        [normalizedMarketplace],
      ),
      await client.query(
        `SELECT DATE(created_at) AS "day",COUNT(*)::int count,
        COUNT(*) FILTER(WHERE status IN('SUCCESS','SENT','DRY_RUN'))::int successful,
        COUNT(*) FILTER(WHERE status='FAILED')::int failed,
        COUNT(*) FILTER(WHERE created_at>NOW()-INTERVAL '24 hours')::int recent,
        COUNT(*) FILTER(WHERE status IN('SUCCESS','SENT','AWAITING_RESULT','DRY_RUN')
          AND created_at>NOW()-INTERVAL '24 hours')::int recent_ok,
        COUNT(*) FILTER(WHERE status='FAILED' AND created_at>NOW()-INTERVAL '24 hours')::int recent_failed
        FROM repricer_actions WHERE marketplace=$1 AND created_at>NOW()-INTERVAL '14 days'
        GROUP BY DATE(created_at) ORDER BY day`,
        [normalizedMarketplace],
      ),
      await client.query(
        `SELECT DATE(checked_at) AS "day",
        COUNT(*) FILTER(WHERE buybox_won=TRUE)::int won,
        COUNT(*) FILTER(WHERE buybox_lost=TRUE)::int lost,
        COUNT(*) FILTER(WHERE target_achieved=TRUE)::int target_achieved
        FROM price_change_outcomes WHERE marketplace=$1 AND checked_at>NOW()-INTERVAL '14 days'
        GROUP BY DATE(checked_at) ORDER BY day`,
        [normalizedMarketplace],
      ),
      await client.query(
        `SELECT COALESCE(ra.strategy,'Belirsiz') name,
        COUNT(*)::int attempts,
        COUNT(*) FILTER(WHERE rr.target_achieved=TRUE)::int successes,
        ROUND(100.0*COUNT(*) FILTER(WHERE rr.target_achieved=TRUE)/NULLIF(COUNT(*),0),2) success_rate
        FROM repricer_results rr
        JOIN (SELECT id,strategy FROM repricer_actions WHERE marketplace=$1 ORDER BY id) ra
          ON ra.id=rr.action_id
        WHERE rr.checked_at>NOW()-INTERVAL '90 days'
          AND rr.result IS DISTINCT FROM 'OBSERVATION_MISSING'
        GROUP BY ra.strategy ORDER BY attempts DESC`,
        [normalizedMarketplace],
      ),
      await client.query(
        `SELECT CASE
          WHEN learned_price_cut_tl<=0.50 THEN '0-0,50 TL'
          WHEN learned_price_cut_tl<=1 THEN '0,51-1 TL'
          WHEN learned_price_cut_tl<=2 THEN '1,01-2 TL'
          ELSE '2 TL üzeri' END name,
        COUNT(*)::int count
        FROM repricer_learning WHERE marketplace=$1
        GROUP BY 1 ORDER BY MIN(learned_price_cut_tl)`,
        [normalizedMarketplace],
      ),
      await client.query(
        `SELECT barcode,product_name,calculated_net_profit value,calculated_net_margin margin
        FROM products WHERE marketplace=$1 AND is_active=TRUE AND stock_quantity>0
          AND calculated_net_profit IS NOT NULL AND ${knownEconomicsSql("products")}
        ORDER BY calculated_net_profit DESC LIMIT 7`,
        [normalizedMarketplace],
      ),
      await client.query(
        `SELECT barcode,product_name,calculated_net_profit value,calculated_net_margin margin,
        CASE WHEN my_price<min_price THEN 'Minimum fiyat altı' WHEN calculated_net_profit<0 THEN 'Zarar' ELSE 'Düşük marj' END reason
        FROM products WHERE marketplace=$1 AND is_active=TRUE AND stock_quantity>0
          AND ${knownEconomicsSql("products")}
          AND (my_price<min_price OR calculated_net_profit<0 OR calculated_net_margin<5)
        ORDER BY calculated_net_margin ASC LIMIT 7`,
        [normalizedMarketplace],
      ),
      await client.query(
        `SELECT DISTINCT ON(job_name) job_name,status AS last_status,
           started_at AS last_started_at,finished_at AS last_finished_at,error
           FROM job_runs ORDER BY job_name,started_at DESC`,
      ),
      await client.query(
        `SELECT message,created_at FROM integration_logs WHERE level='ERROR' ORDER BY created_at DESC LIMIT 1`,
      ),
      await client.query(
        `SELECT key,value FROM system_settings
         WHERE key IN('global_dry_run','global_repricer_enabled','maintenance_mode')`,
      ),
    ];
    // The rolling 24h slice is wholly contained in the 14d scan. Only the
    // rolling widget counts AWAITING_RESULT. Reconciliation uses updated_at.
    const totals = {
      actions_24h: 0,
      successful_actions_24h: 0,
      failed_actions_24h: 0,
    };
    const daily = actions.rows.map(
      ({ recent, recent_ok, recent_failed, ...day }) => {
        totals.actions_24h += recent;
        totals.successful_actions_24h += recent_ok;
        totals.failed_actions_24h += recent_failed;
        return day;
      },
    );
    return {
      kpis: { ...kpis.rows[0], ...totals },
      charts: {
        categories: categories.rows,
        actions: daily,
        buybox: buybox.rows,
        strategies: strategies.rows,
        learnedSteps: learnedSteps.rows,
      },
      topProfit: profit.rows,
      topRisk: risk.rows,
      jobs: jobs.rows,
      lastError: error.rows[0] || null,
      settings: Object.fromEntries(
        settings.rows.map((row) => [row.key, row.value]),
      ),
    };
  }

  async refresh(marketplace = "TRENDYOL") {
    const normalizedMarketplace = String(
      marketplace || "TRENDYOL",
    ).toUpperCase();
    const data = await this.get({
      fresh: true,
      marketplace: normalizedMarketplace,
    });
    await this.db.query(
      `INSERT INTO dashboard_cache(cache_key,payload,refreshed_at)
       VALUES($1,$2::jsonb,NOW())
       ON CONFLICT(cache_key)DO UPDATE SET payload=EXCLUDED.payload,refreshed_at=NOW()`,
      [`main:${normalizedMarketplace}`, JSON.stringify(data)],
    );
    return { processed: 1, successful: 1, failed: 0 };
  }

  async metricDetails(metric, { limit = 100, marketplace = "TRENDYOL" } = {}) {
    const cappedLimit = Math.min(Math.max(Number(limit) || 100, 1), 200);
    const normalizedMarketplace = String(
      marketplace || "TRENDYOL",
    ).toUpperCase();
    const sellableProduct = sellableSql("p");
    const productMetrics = {
      total_products: "TRUE",
      active_products: "p.is_active=TRUE",
      complete_products: `${sellableProduct} AND p.data_complete=TRUE`,
      missing_mapping: `${sellableProduct} AND (p.data_status='MAPPING_MISSING' OR NOT EXISTS(
        SELECT 1 FROM product_cost_mappings pcm
        WHERE pcm.marketplace=p.marketplace AND pcm.barcode=p.barcode
      ))`,
      cost_data_issue: `${sellableProduct} AND p.needs_cost_mapping=TRUE AND p.data_status<>'MAPPING_MISSING'`,
      missing_commission: `${sellableProduct} AND (p.commission_rate IS NULL OR p.commission_rate<=0)`,
      missing_shipping: `${sellableProduct} AND p.calculated_shipping_cost<=0`,
      loss_products: `${sellableProduct} AND p.calculated_net_profit<0 AND ${knownEconomicsSql("p")}`,
      below_minimum: `${sellableProduct} AND p.min_price>0 AND p.my_price<p.min_price AND ${knownEconomicsSql("p")}`,
      buybox_single_seller: `${sellableProduct} AND COALESCE(p.has_multiple_seller,FALSE)=FALSE`,
      buybox_owned: `${sellableProduct} AND COALESCE(p.has_multiple_seller,TRUE)=TRUE AND p.rank=1 AND ${buyboxDataValidSql("p")}`,
      buybox_available: `${sellableProduct} AND ${buyboxActionableSql("p")}`,
      buybox_unavailable: `${sellableProduct} AND ${buyboxUnavailableSql("p")}`,
      stale_buybox: `${sellableProduct} AND COALESCE(p.has_multiple_seller,TRUE)=TRUE AND (p.rank IS NULL OR p.buybox_price<=0 OR p.buybox_updated_at IS NULL OR p.buybox_updated_at<NOW()-INTERVAL '20 minutes')`,
      auto_update_enabled: `${sellableProduct} AND p.auto_update=TRUE`,
    };
    const actionMetrics = {
      actions_24h: "ra.created_at>NOW()-INTERVAL '24 hours'",
      successful_actions_24h:
        "ra.created_at>NOW()-INTERVAL '24 hours' AND ra.status IN('SUCCESS','SENT','AWAITING_RESULT','DRY_RUN')",
      failed_actions_24h:
        "ra.created_at>NOW()-INTERVAL '24 hours' AND ra.status='FAILED'",
    };
    if (productMetrics[metric]) {
      const data = await this.db.query(
        `SELECT p.barcode,p.product_name,p.brand,p.category_name,p.is_active,
          p.stock_quantity,p.my_price,p.buybox_price,p.second_price,p.third_price,
          p.rank,p.has_multiple_seller,p.min_price,
          p.calculated_net_profit,p.calculated_net_margin,p.data_status,p.data_complete,
          p.auto_update,p.buybox_updated_at,p.needs_cost_mapping,
          p.calculated_product_cost,p.desi,p.calculated_shipping_cost,
          p.packaging_cost,p.service_fee,p.commission_rate,
          COALESCE(mt.mapping_count,0)::int AS mapping_count,
          ${buyboxReasonCodeSql("p")} AS buybox_reason_code,
          CASE
            WHEN COALESCE(mt.mapping_count,0)=0 THEN 'Mapping reçetesi yok'
            WHEN p.calculated_product_cost<=0 THEN 'Ürün maliyeti hesaplanmadı'
            WHEN COALESCE(p.desi,0)<=0 THEN 'Desi eksik'
            WHEN COALESCE(p.calculated_shipping_cost,0)<=0 THEN 'Kargo maliyeti eksik'
            WHEN p.commission_rate IS NULL OR p.commission_rate<=0 THEN 'Komisyon eksik'
            WHEN p.data_status='COMPLETE' THEN 'Tamam'
            ELSE p.data_status
          END AS data_issue_label
         FROM products p
         LEFT JOIN (
           SELECT marketplace,barcode,COUNT(*)::int AS mapping_count
           FROM product_cost_mappings
           GROUP BY marketplace,barcode
         ) mt ON mt.marketplace=p.marketplace AND mt.barcode=p.barcode
         WHERE p.marketplace=$1 AND ${productMetrics[metric]}
         ORDER BY
          CASE WHEN p.is_active THEN 0 ELSE 1 END,
          p.product_name NULLS LAST
         LIMIT $2`,
        [normalizedMarketplace, cappedLimit],
      );
      return { type: "products", limit: cappedLimit, items: data.rows };
    }
    if (actionMetrics[metric]) {
      const data = await this.db.query(
        `SELECT ra.id,ra.created_at,ra.barcode,ra.product_name,ra.action,
          ra.status,ra.old_price,ra.proposed_price,ra.min_price,ra.reason,
          ra.source,ra.strategy
         FROM repricer_actions ra
         WHERE ra.marketplace=$1 AND ${actionMetrics[metric]}
         ORDER BY ra.created_at DESC
         LIMIT $2`,
        [normalizedMarketplace, cappedLimit],
      );
      return { type: "actions", limit: cappedLimit, items: data.rows };
    }
    return null;
  }
}

module.exports = { DashboardRepository };
