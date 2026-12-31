const { exactFloorRepair } = require("../domain/recovery-floor");
const { createHash } = require("node:crypto");
const { provenUnsent } = require("./independent-unsent");
const { env } = require("../config/env");
const { AppError } = require("../utils/errors");
const {
  matchesOwnListing,
} = require("../domain/hepsiburada-merchant-identity");
const { commissionCash } = require("../domain/hepsiburada-commission-cash");
const {
  calculateNetProfit,
  selectShippingCost,
  toMoneyMinor,
} = require("../domain/pricing");
const digest = (x) =>
  createHash("sha256").update(JSON.stringify(x)).digest("hex");
const eq = (a, b) =>
  Number(a) > 0 && Number(b) > 0 && toMoneyMinor(a) === toMoneyMinor(b);
const hold = (value, code) => {
  if (!value) throw new AppError(code, 409, code);
};
const HB = "HEPSIBURADA";
const name = (s) =>
  "r4c_review_" + digest([s.marketplace, s.barcode, s.merchant, s.actionId]);
const decisionKey = (s, last, fp) =>
  digest(["R4C_1", "MIN_FIYATA_TOPARLA", name(s), last, fp]);
const minute = 60000;
const observationWindow = (marketplace) =>
  (marketplace === HB ? 20 : 5) * minute;
// Activation requires an inventory attestation from a completed worker drain.
// Merely finding a stale SENDING row never adds it to that scope.
class IndependentDispatch {
  constructor({
    actions,
    repricer,
    gate,
    audit,
    trendyol,
    hepsiburada,
    config = () => env,
    now = Date.now,
  }) {
    Object.assign(this, {
      actions,
      repricer,
      gate,
      audit,
      trendyol,
      hepsiburada,
      config,
      now,
    });
  }
  scopes(m) {
    const c = this.config(),
      rows = c.independentReviewScopes;
    if (!Array.isArray(rows) || !rows.every((s) => s && typeof s === "object"))
      return [];
    const merchant = String(
      (m === HB ? c.hepsiburadaMerchantId : c.trendyolSupplierId) || "",
    );
    return rows.filter(
      (s) =>
        s.marketplace === m &&
        merchant &&
        s.merchant === merchant &&
        s.barcode &&
        Number.isSafeInteger(s.actionId) &&
        s.actionId > 0 &&
        typeof s.drainedWorkerEvidence === "string" &&
        s.drainedWorkerEvidence.trim() &&
        s.closedHandler === true &&
        s.version === "R4C_1" &&
        s.rollbackOwnerClear === true,
    );
  }
  async state(c, s) {
    const k = name(s);
    await c.query(
      "INSERT INTO system_settings(key,value) VALUES ($1,'{}') ON CONFLICT DO NOTHING",
      [k],
    );
    return (
      await c.query(
        "SELECT value FROM system_settings WHERE key=$1 FOR UPDATE",
        [k],
      )
    ).rows[0].value;
  }
  async save(c, s, state) {
    await c.query(
      "UPDATE system_settings SET value=$2::jsonb,updated_at=now() WHERE key=$1",
      [name(s), JSON.stringify(state)],
    );
  }
  async context(c, s, child = null, final = false) {
    const args = [s.marketplace, s.barcode];
    const [old] = (
      await c.query(
        "SELECT * FROM repricer_actions WHERE marketplace=$1 AND barcode=$2 AND id=$3 FOR UPDATE",
        [...args, s.actionId],
      )
    ).rows;
    hold(
      old?.status === "SENDING" &&
        !old.batch_id &&
        !old.sent_at &&
        !old.verified_at &&
        !old.api_response?.dispatchReceipt &&
        (!old.api_response?.dispatch?.outcome ||
          old.api_response.dispatch.outcome === "UNKNOWN") &&
        !old.api_response?.hbUploadScope &&
        !old.api_response?.auditPending &&
        !old.reverts_action_id,
      "HISTORY_CHANGED",
    );
    const gate = (
      await c.query(
        "SELECT value FROM system_settings WHERE key='price_dispatch_gate_v1' FOR UPDATE NOWAIT",
      )
    ).rows[0]?.value;
    hold(
      gate?.closed === false &&
        Array.isArray(gate.tickets) &&
        gate.tickets.every(
          (t) =>
            child &&
            String(child.id) === t.actionId &&
            t.marketplace === s.marketplace,
        ) &&
        (!child || gate.tickets.length === 1),
      "DISPATCH_BUSY",
    );
    // Older, expired and demonstrably unsubmitted approvals do not own a send.
    // Inspect every later action and retain every uncertain dispatch barrier.
    const more = (
      await c.query(
        `SELECT id,status,batch_id,verified_at,sent_at,api_response,safety_checks,reverts_action_id FROM repricer_actions
 WHERE marketplace=$1 AND barcode=$2 AND id<>$3
 AND (id>$3 OR status IN('SENDING','AWAITING_RESULT','SENT') OR api_response->>'auditPending'='true'
   OR (status IN('PENDING','APPROVED') AND (
      expires_at IS NULL OR expires_at >= NOW() OR market_price_checked_at IS NOT NULL
      OR batch_id IS NOT NULL OR sent_at IS NOT NULL OR verified_at IS NOT NULL
      OR api_response->'dispatch' IS NOT NULL OR api_response->'dispatchReceipt' IS NOT NULL
      OR api_response->'hbUploadScope' IS NOT NULL)))
 ORDER BY id DESC LIMIT 20`,
        [...args, s.actionId],
      )
    ).rows;
    hold(more.length < 20, "REVIEW_REQUIRED");
    for (const [i, a] of more.entries()) {
      if (String(a.id) === String(child?.id)) continue;
      if (
        a.status === "FAILED" &&
        s.marketplace === HB &&
        a.safety_checks?.independent
      ) {
        const intent = decisionKey(
          s,
          more[i + 1]?.id || null,
          a.safety_checks.independent.fp,
        );
        hold(
          await provenUnsent(c, {
            row: a,
            scope: s,
            intent,
            merchantScope: this.hepsiburada?.priceUploadMerchantScope?.(),
            reviewKey: i === 0 ? name(s) : null,
          }),
          "OTHER_OWNER_OR_DEBT",
        );
        // Preserve this id as "last": any new decision needs two observations,
        // its own fingerprint, fresh approval and a new key. Never retry it.
        continue;
      }
      const r = a.api_response?.dispatchReceipt;
      hold(
        a.status === "SUCCESS" &&
          a.safety_checks?.independent?.parent === s.actionId &&
          a.verified_at &&
          a.sent_at &&
          a.batch_id &&
          r?.outcome === "ACCEPTED" &&
          String(r.actionId) === String(a.id) &&
          a.batch_id === (s.marketplace === HB ? r.uploadId : r.batchId) &&
          !a.api_response?.auditPending &&
          !a.reverts_action_id,
        "OTHER_OWNER_OR_DEBT",
      );
    }
    if (child)
      hold(
        String(more[0]?.id) === String(child.id) &&
          more[0].status === (final ? "SENDING" : "APPROVED"),
        "CHILD_CONFLICT",
      );
    const last = more[child ? 1 : 0]?.id || null;
    await c.query(
      "SELECT barcode FROM products WHERE marketplace=$1 AND barcode=$2 FOR UPDATE",
      args,
    );
    await c.query(
      "SELECT barcode FROM product_settings WHERE marketplace=$1 AND barcode=$2 FOR UPDATE",
      args,
    );
    const [p] = await this.repricer.candidates(s.barcode, s.marketplace, c);
    hold(
      p?.mode === "AUTOMATIC" &&
        p.setting_auto_update &&
        p.auto_update &&
        p.is_active &&
        p.on_sale &&
        !p.archived &&
        !p.locked &&
        p.stock_quantity > 0 &&
        !p.blacklisted &&
        p.data_complete &&
        Number.isFinite(+p.my_price) &&
        p.my_price > 0 &&
        p.min_price > 0 &&
        p.calculated_product_cost > 0 &&
        p.commission_rate > 0 &&
        p.commission_rate < 100 &&
        p.desi > 0 &&
        p.packaging_cost != null &&
        p.service_fee != null &&
        p.target_profit != null,
      "NOT_ELIGIBLE",
    );
    for (const previous of more) {
      if (previous.status !== "FAILED") continue;
      const quote = previous.safety_checks.independent.quote;
      hold(
        quote.hbSku &&
          quote.hbSku === p.hb_sku &&
          quote.merchantSku &&
          quote.merchantSku === p.merchant_sku,
        "LISTING_IDENTITY",
      );
    }
    const global = await this.repricer.globalSettings(c);
    const age = this.now() - Date.parse(p.buybox_updated_at);
    hold(global.repricerEnabled && !global.dryRun, "REPRICER_DISABLED");
    // The scoped listing GET must also detect a late old POST when the
    // cached price is still at the floor and competitor data is absent.
    const competitive =
      p.buybox_price > 0 &&
      p.rank > 0 &&
      age >= 0 &&
      age <= global.buyboxMaxAgeMinutes * minute;
    await c.query(
      "SELECT c.item_code FROM cost_items c JOIN product_cost_mappings m ON m.cost_item_code=c.item_code WHERE m.marketplace=$1 AND m.barcode=$2 ORDER BY c.item_code FOR SHARE OF c NOWAIT",
      args,
    );
    const recipe = (
      await c.query(
        `SELECT m.id,m.cost_item_code,m.quantity,m.effective_unit_cost,c.unit_cost,c.unit_desi,c.updated_at FROM product_cost_mappings m LEFT JOIN cost_items c ON c.item_code=m.cost_item_code WHERE m.marketplace=$1 AND m.barcode=$2 ORDER BY m.id FOR SHARE OF m`,
        args,
      )
    ).rows;
    hold(
      recipe.length &&
        recipe.every(
          (x) =>
            x.unit_cost > 0 &&
            x.unit_desi > 0 &&
            x.quantity > 0 &&
            (x.effective_unit_cost ?? x.unit_cost) > 0,
        ) &&
        eq(
          recipe.reduce(
            (a, x) => a + x.quantity * (x.effective_unit_cost ?? x.unit_cost),
            0,
          ),
          p.calculated_product_cost,
        ),
      "RECIPE_CHANGED",
    );
    const carrier =
      (
        await c.query(
          "SELECT value FROM system_settings WHERE key IN ($1,'default_carrier') ORDER BY key DESC LIMIT 1",
          ["default_carrier_" + s.marketplace.toLowerCase()],
        )
      ).rows[0]?.value || env.defaultCarrier;
    const costs = (
      await c.query(
        "SELECT * FROM shipping_costs WHERE marketplace=$1 AND carrier=$2 AND desi_kg=$3",
        [s.marketplace, carrier, p.desi],
      )
    ).rows;
    hold(
      this.repricer.hbCashEconomy?.policy().mode !== "ENFORCE" ||
        s.marketplace !== HB,
      "CASH_OWNER",
    );
    const shipping = (salePrice) =>
      selectShippingCost({
        marketplace: s.marketplace,
        salePrice,
        desi: Number(p.desi),
        carrier,
        tariffVersion: p.tariff_version,
        costs,
      });
    hold(
      eq(shipping(+p.my_price), p.calculated_shipping_cost),
      "TARIFF_CHANGED",
    );
    hold(
      !(
        s.marketplace === HB &&
        this.repricer.hbCashEconomy?.policy().entries?.length
      ),
      "CASH_OWNER",
    );
    const [v] = await this.repricer.preview([s.barcode], s.marketplace, c);
    const fp = digest([
      name(s),
      s.drainedWorkerEvidence,
      old.idempotency_key,
      last,
      global,
      p.cash_settings,
      p.my_price,
      p.buybox_price,
      p.rank,
      p.second_price,
      p.third_price,
      p.min_price,
      p.stock_quantity,
      p.target_profit,
      p.calculated_product_cost,
      p.service_fee,
      p.packaging_cost,
      p.desi,
      p.commission_rate,
      p.active_seller_discount,
      p.special_commission_active,
      p.campaign_adjustment_updated_at,
      p.listing_id,
      p.hb_sku,
      p.merchant_sku,
      recipe,
      ...(p.tariff_version ? [p.tariff_version] : []),
      costs,

      v.action,
      v.proposedPrice,
      v.minPrice,
    ]);
    return { v, p, fp, shipping, last, competitive };
  }
  isRepair({ p, v }) {
    const minimum = Math.max(+p.min_price, +(p.minimum_price ?? 0));
    return (
      eq(minimum, v.minPrice) &&
      eq(p.my_price, v.oldPrice) &&
      exactFloorRepair(v.action, p.my_price, v.proposedPrice, minimum)
    );
  }
  checkTarget(s, { p, v, shipping, competitive }, quote) {
    hold(this.isRepair({ p, v }), "RECOVERY_FLOOR_ONLY");
    hold(
      competitive ||
        (v.safetyChecks.ownFloor &&
          v.action === "MIN_FIYATA_TOPARLA" &&
          p.my_price > 0 &&
          +p.my_price < v.minPrice &&
          eq(v.minPrice, v.proposedPrice)),
      "STALE_BUYBOX",
    );
    hold(
      v.action === "MIN_FIYATA_TOPARLA" &&
        v.safetyChecks.safe &&
        !v.safetyChecks.hbPilot &&
        !v.safetyChecks.hbCash &&
        !v.safetyChecks.hbFloorRecovery &&
        !v.blockedReasons.length &&
        v.proposedPrice >= Math.max(v.minPrice, +p.min_price) &&
        !eq(v.proposedPrice, p.my_price),
      "DECISION_UNSAFE",
    );
    const t = v.proposedPrice,
      cost = shipping(t);
    hold(cost > 0, "TARIFF_UNKNOWN");
    let profit = calculateNetProfit({
      salePrice: t,
      commissionRate: p.commission_rate,
      productCost: p.calculated_product_cost,
      shippingCost: cost,
      packagingCost: p.packaging_cost,
      serviceFee: p.service_fee,
    });
    if (s.marketplace === HB) {
      hold(
        quote?.source === "HEPSIBURADA_COMMISSION_API" &&
          quote.requestScope === "AUTHENTICATED_MERCHANT_GET" &&
          quote.merchantId === s.merchant &&
          quote.hbSku === p.hb_sku &&
          quote.merchantSku === p.merchant_sku &&
          ["EXCLUDED", "UNKNOWN"].includes(quote.vatBasis) &&
          quote.rate === +p.commission_rate &&
          (quote.quotedPrice == null || eq(quote.quotedPrice, p.my_price)) &&
          Date.parse(quote.checkedAt) <= this.now() &&
          this.now() - Date.parse(quote.checkedAt) < 5 * minute,
        "SKU_RATE_UNVERIFIED",
      );
      const fee = commissionCash({
        commissionBase: t,
        skuRate: quote.rate,
        vatRate: 20,
        vatBasis: "EXCLUDED",
        roundingProfile: "NET_THEN_VAT_2DP",
      });
      profit =
        t -
        fee.gross -
        p.calculated_product_cost -
        cost -
        p.packaging_cost -
        p.service_fee;
    }
    // Use the same cost base as normal AUTO safety checks. The historical
    // action is never authority to waive a user-defined return or margin.
    const base =
      +p.calculated_product_cost + +cost + +p.packaging_cost + +p.service_fee;
    const cents = toMoneyMinor(profit);
    hold(
      Number.isFinite(profit) &&
        base > 0 &&
        cents >=
          toMoneyMinor(Math.max(+p.target_profit, +p.minimum_profit_tl || 0)) &&
        cents * 100 >= (+p.minimum_profit_pct || 0) * toMoneyMinor(base) &&
        cents * 100 >= (+p.minimum_margin_pct || 0) * toMoneyMinor(t),
      "CASH_DEFICIT",
    );
  }
  async assertChild(c, action, final = false) {
    const proof = action.safety_checks.independent;
    const s = this.scopes(action.marketplace).find(
      (x) => x.actionId === proof.parent && x.barcode === action.barcode,
    );
    hold(
      s &&
        action.source === "AUTO" &&
        exactFloorRepair(
          action.action,
          action.old_price,
          action.proposed_price,
          action.min_price,
        ) &&
        action.approved_by === "system" &&
        !action.reverts_action_id &&
        action.idempotency_key === proof.intent &&
        this.now() >= proof.at &&
        this.now() - proof.at <= 5 * minute,
      "REVIEW_NOT_ACTIVE",
    );
    const z = await this.state(c, s);
    hold(
      String(z.child) === String(action.id) && z.intent === proof.intent,
      "REVIEW_OWNER",
    );
    const data = await this.context(c, s, action, final);
    hold(
      data.fp === proof.fp &&
        eq(data.v.proposedPrice, action.proposed_price) &&
        eq(data.p.my_price, action.old_price) &&
        action.action === data.v.action,
      "REVIEW_DRIFT",
    );
    this.checkTarget(s, data, proof.quote);
  }
  async run(m) {
    const scopes = this.scopes(m);
    if (!scopes.length) return;
    // One due observation per marketplace turn. Only a GET lease can expire.
    const keys = scopes.map(name);
    const state = new Map(
      (
        await this.actions.db.query(
          "SELECT key,value FROM system_settings WHERE key=ANY($1::text[])",
          [keys],
        )
      ).rows.map((x) => [x.key, x.value]),
    );
    // With several SKUs a strict round-robin can make *every* second
    // observation expire. Complete an existing pair in the same GET budget.
    // After creation fp is cleared, so the next SKU can use the next turn.
    const now = this.now();
    const due = scopes
      .map((scope) => {
        const { next = 0, count = 0, fp, seen } = state.get(name(scope)) || {};
        const age = now - seen;
        return {
          scope,
          next,
          count,
          pair: Boolean(fp && age >= minute && age <= observationWindow(m)),
        };
      })
      .filter(({ next, count }) => next <= now && count < 8)
      .sort((a, b) => Number(b.pair) - Number(a.pair) || a.next - b.next);
    if (!due.length) return;
    try {
      return await this.tick(due[0].scope);
    } catch (e) {
      return { status: e.code || "REVIEW_HELD" };
    }
  }
  async tick(s) {
    hold(
      this.scopes(s.marketplace).some((x) => name(s) === name(x)),
      "REVIEW_NOT_ACTIVE",
    );
    const tx = this.actions.withTransaction;
    const lease = await tx(async (c) => {
      const z = await this.state(c, s);
      if (z.next > this.now() || z.count >= 8) return null;
      const next = {
        ...z,
        count: (z.count || 0) + 1,
        next: this.now() + minute,
      };
      await this.save(c, s, next);
      return next;
    });
    if (!lease) return { status: "NOT_DUE" };
    const initial = await tx((c) => this.context(c, s));
    const { p } = initial;
    // Keep the limited own-listing watch after a verified child: the old
    // provider request can still land later. A watch never authorizes a send.
    if (!initial.last && !this.isRepair(initial))
      return { status: "RECOVERY_FLOOR_ONLY" };
    const hb = s.marketplace === HB;
    const listing = hb
      ? await this.hepsiburada.readListingForPrice({
          merchantSku: p.merchant_sku,
          requireExact: true,
          hbSku: p.hb_sku,
        })
      : await this.trendyol.getProductByBarcode(s.barcode);
    hold(
      hb
        ? matchesOwnListing(p, listing) &&
            !(
              p.listing_id &&
              listing.listingId &&
              p.listing_id !== listing.listingId
            ) &&
            [listing?.merchantId, listing?.sellerId].every(
              (x) => x == null || x === s.merchant,
            )
        : listing?.barcode === s.barcode,
      "LISTING_IDENTITY",
    );
    const observed = Number(
      hb
        ? (listing.price?.amount ??
            listing.price?.value ??
            listing.price ??
            listing.salePrice)
        : listing.salePrice,
    );
    hold(
      listing?.archived !== true &&
        listing?.approved !== false &&
        listing?.onSale !== false &&
        listing?.isSalable !== false &&
        (!hb ? listing.quantity > 0 : listing.availableStock > 0) &&
        observed > 0 &&
        Number.isFinite(observed),
      "LISTING_INVALID",
    );
    const quote =
      hb && eq(observed, p.my_price) && this.isRepair(initial)
        ? await this.hepsiburada.readCommissionForPrice({
            merchantSku: p.merchant_sku,
            hbSku: p.hb_sku,
          })
        : null;
    return tx(async (c) => {
      const z = await this.state(c, s);
      hold(
        z.count === lease.count && z.next > this.now(),
        "OBSERVATION_EXPIRED",
      );
      const data = await this.context(c, s),
        { v, fp, last } = data;
      hold(initial.fp === fp, "REVIEW_DRIFT");
      if (!eq(observed, p.my_price)) {
        hold(this.actions.costEngine, "NO_COST_REFRESH");
        await c.query(
          "UPDATE products SET my_price=$3,buybox_updated_at=NULL,updated_at=NOW() WHERE marketplace=$1 AND barcode=$2 AND my_price=$4",
          [s.marketplace, s.barcode, observed, p.my_price],
        );
        await this.actions.costEngine.recalculate(s.barcode, c, s.marketplace);
        await this.save(c, s, { ...z, fp: null });
        await this.audit.record(
          {
            actor: "system",
            action: "RECOVERY_LISTING_OBSERVED",
            entityType: "product",
            entityId: s.barcode,
            after: { observed, parent: s.actionId },
          },
          c,
        );
        return { status: "REASSESS_OWN_PRICE" };
      }
      this.checkTarget(s, data, quote);
      if (
        z.fp !== fp ||
        this.now() - z.seen > observationWindow(s.marketplace) ||
        this.now() - z.seen < minute
      ) {
        await this.save(c, s, { ...z, fp, seen: this.now() });
        return { status: "OBSERVE_AGAIN" };
      }
      const intent = decisionKey(s, last, fp);
      const input = this.repricer.generationInput(
        v,
        s.marketplace,
        "AUTO",
        intent,
      );
      input.safety_checks = {
        ...input.safety_checks,
        independent: {
          parent: s.actionId,
          fp,
          intent,
          at: this.now(),
          quote: quote
            ? {
                source: quote.source,
                requestScope: quote.requestScope,
                merchantId: quote.merchantId,
                merchantSku: quote.merchantSku,
                hbSku: quote.hbSku,
                rate: quote.rate,
                vatBasis: quote.vatBasis,
                checkedAt: quote.checkedAt,
                quotedPrice: quote.quotedPrice,
              }
            : null,
        },
      };
      const child = await this.actions.createForGeneration(input, c);
      hold(child, "IDEMPOTENT_DECISION");
      await this.actions.recordDecision(
        child.id,
        { barcode: s.barcode, strategy: v.strategy, parent: s.actionId },
        v,
        c,
      );
      await this.save(c, s, { ...z, child: child.id, intent, fp: null });
      await this.audit.record(
        {
          actor: "system",
          action: "INDEPENDENT_DECISION",
          entityType: "repricer_action",
          entityId: String(child.id),
          after: { parent: s.actionId, intent },
        },
        c,
      );
      return { status: "CREATED", id: child.id };
    });
  }
}
module.exports = { IndependentDispatch };
