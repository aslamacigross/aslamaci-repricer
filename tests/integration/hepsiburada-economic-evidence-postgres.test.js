const assert = require("node:assert/strict");
const test = require("node:test");
const { createDisposablePostgres } = require("../helpers/disposable-postgres");
const { cashFixture } = require("../helpers/hepsiburada-cash-fixture");
const { migrate } = require("../../src/db/migrate");
const { CostEngineService } = require("../../src/services/cost-engine.service");
const {
  evidenceFromResponse,
} = require("../../src/domain/hepsiburada-commission-evidence");
const {
  HepsiburadaFloorRecoveryService,
} = require("../../src/services/hepsiburada-floor-recovery.service");
const {
  HepsiburadaCashEconomyService,
} = require("../../src/services/hepsiburada-cash-economy.service");
const {
  HepsiburadaEconomicEvidenceService,
} = require("../../src/services/hepsiburada-economic-evidence.service");

const scope = {
  marketplace: "HEPSIBURADA",
  merchantId: "fixture-merchant",
  merchantSku: "HARRASCEYLON2",
  hbSku: "HBCV0000H9KXKJ",
};
const at = Date.parse("2026-11-18T00:00:00Z");
const iso = (n) => new Date(n).toISOString();
const sha = "e".repeat(64);
let db, clock, cfg, listing, quote, gets;

test.before(async () => {
  if (!process.env.ASLAMACI_DISPOSABLE_PG_ROOT) return;
  db = await createDisposablePostgres();
  await migrate("up", db);
});
test.after(async () => db?.end());
test.beforeEach(async () => {
  if (!db) return;
  clock = at;
  gets = [];
  listing = {
    merchantId: scope.merchantId,
    merchantSku: scope.merchantSku,
    hepsiburadaSku: scope.hbSku,
    price: 729.99,
    pricings: [
      {
        startDate: iso(at - 1000),
        endDate: iso(at + 600000),
        finalPrice: 656.99,
        debtor: "Hepsiburada",
      },
    ],
  };
  quote = () =>
    evidenceFromResponse(
      [{ sku: scope.hbSku, commissionRate: 17 }],
      scope,
      clock,
    );
  cfg = {
    hepsiburadaMerchantId: scope.merchantId,
    hepsiburadaCashEconomyMode: "OFF",
    hepsiburadaCashAllowlist: "[]",
    hepsiburadaCashContract: {
      ...cashFixture().contract,
      expenseEvidence: {
        ...scope,
        source: "HB_REVIEWED_EXPENSE_PROFILE",
        revision: "expense-1",
        checkedAt: iso(at),
        otherCostsKnown: true,
        otherVerifiedCosts: 0,
      },
      pricingBaseEvidence: [
        {
          ...scope,
          source: "HB_REVIEWED_SKU_BASE",
          revision: "campaign-1",
          rule: "LISTING_PRICE_REVIEWED_CAMPAIGN",
          campaignReference: "fixture-harras",
          documentSha256: sha,
          checkedAt: iso(at),
          validFrom: iso(at - 1000),
          validUntil: iso(at + 600000),
          listingPrice: 729.99,
          buyerRevenue: 656.99,
          hbFundedDiscount: 73,
          sellerFundedDiscount: 0,
        },
      ],
      supplierAvailabilityEvidence: [
        {
          ...scope,
          offerId: "1",
          source: "REVIEWED_SUPPLIER_AVAILABILITY",
          revision: "availability-1",
          documentSha256: sha,
          unitPrice: 225,
          availableQuantity: 2,
          checkedAt: iso(at),
          validUntil: iso(at + 86400000),
        },
      ],
    },
  };
  const client = await db.connect();
  try {
    await client.query(`
      TRUNCATE products,cost_items,file_market_items,packaging_rules RESTART IDENTITY CASCADE;
      DELETE FROM shipping_costs; DELETE FROM shipping_barems; DELETE FROM system_settings;
      INSERT INTO system_settings(key,value) VALUES('default_carrier_hepsiburada','"hepsiJET"');
      INSERT INTO shipping_costs(marketplace,carrier,desi_kg,cost_ex_vat,cost_inc_vat)
        VALUES('HEPSIBURADA','hepsiJET',1,78.5,94.2);
      INSERT INTO packaging_rules(id,marketplace,rule_scope,match_value,packaging_cost,min_desi,max_desi,active)
        VALUES(1,'HEPSIBURADA','BARCODE','HARRASCEYLON2',5,0,100,TRUE);
      INSERT INTO products(marketplace,barcode,merchant_sku,hb_sku,my_price,min_price,commission_rate,desi,calculated_product_cost,
        calculated_shipping_cost,packaging_cost,packaging_rule_id,service_fee,target_profit,data_complete)
        VALUES('HEPSIBURADA','HARRASCEYLON2','HARRASCEYLON2','HBCV0000H9KXKJ',729.99,737.82,17,1,450,94.20,5,1,13.19,50,TRUE),
              ('TRENDYOL','HARRASCEYLON2','TY-HARRAS',NULL,1000,500,17,1,1,1,1,NULL,13,50,TRUE);
      INSERT INTO cost_items(item_code,item_name,unit_cost,unit_desi,price_source,source_checked_at)
        VALUES('TEA','Tea',225,0.5,'FILE_MARKET','2026-11-18T00:00:00Z');
      INSERT INTO product_cost_mappings(marketplace,barcode,cost_item_code,quantity)
        VALUES('HEPSIBURADA','HARRASCEYLON2','TEA',2);
      INSERT INTO file_market_items(source_key,product_name,normalized_name,current_price,supplier_code,availability,offer_type,checked_at,last_seen_at,raw_data)
        VALUES('fixture:tea','Tea','tea',225,'FILE_MARKET','AVAILABLE','LIVE','2026-11-18T00:00:00Z',
          '2026-11-18T00:00:00Z','{"provider":"file-market-api","product_price":225,"max_amount":3}');
      INSERT INTO cost_item_supplier_offers(cost_item_id,supplier_offer_id,status,is_selected,approved_by,approved_at,selected_by,selected_at,selection_reason)
        VALUES(1,1,'APPROVED',TRUE,'fixture',NOW(),'fixture',NOW(),'fixture');
    `);
  } finally {
    client.release();
  }
});
const pg = { skip: !process.env.ASLAMACI_DISPOSABLE_PG_ROOT };
const state = async () =>
  (
    await db.query(`
  SELECT marketplace,hb_cash_economics,min_price,calculated_net_profit,data_complete,updated_at
  FROM products ORDER BY marketplace`)
  ).rows;
function service(overrides = {}) {
  const hepsiburada = {
    readListingForPrice: async (params) => {
      gets.push("listing");
      assert.equal(params.requireExact, true);
      return listing;
    },
    readCommissionForPrice: async () => {
      gets.push("commission");
      return quote();
    },
    submitPriceUpdate: () => assert.fail("unexpected provider POST"),
    ...overrides,
  };
  const floor = new HepsiburadaFloorRecoveryService({
    db,
    hepsiburada,
    now: () => clock,
  });
  return new HepsiburadaEconomicEvidenceService({
    db,
    hepsiburada,
    floor,
    config: () => cfg,
    now: () => clock,
    wait: async (n) => {
      clock += n;
    },
    jitter: () => 10,
  });
}

test(
  "cash profile reconciles the historical sponsor, preserves TY and writes only the 044 namespace",
  pg,
  async () => {
    const e = service();
    const before = await state();
    const preview = (await e.collect([scope]))[0];
    assert.deepEqual(await state(), before);
    assert.equal(preview.state, "VERIFIED");
    assert.equal(preview.coverage.commission.vatBasis, "UNKNOWN");
    assert.equal(preview.coverage.commissionCash.gross, 148.92);
    assert.equal(preview.coverage.cost.amount, 450);
    assert.equal(preview.coverage.campaign.financing, "HB");
    assert.equal(preview.comparison.contribution, 18.68);
    assert.ok(preview.comparison.minimum > 729.99);
    assert.equal(preview.pricingAuthorized, false);
    await db.query(
      "UPDATE products SET hb_cash_economics='{\"existing\":true}'::jsonb WHERE marketplace='HEPSIBURADA'",
    );
    const stored = (await e.collect([scope], { persist: true }))[0];
    assert.deepEqual(gets, ["listing", "commission"]);
    assert.deepEqual(await e.read(scope), stored);
    const after = await state();
    assert.equal(after[0].hb_cash_economics.existing, true);
    const [{ hb_cash_economics: _a, ...hbA }, tyA] = after;
    const [{ hb_cash_economics: _b, ...hbB }, tyB] = before;
    assert.deepEqual(hbA, hbB);
    assert.deepEqual(tyA, tyB);
    const cash = new HepsiburadaCashEconomyService({ db, config: () => cfg });
    assert.equal(cash.policy().mode, "OFF");
    assert.deepEqual(cash.policy().entries, []);
    await new CostEngineService(db, { hbCashEconomy: cash }).recalculate(
      "HARRASCEYLON2",
      db,
      "HEPSIBURADA",
    );
    assert.equal(
      (await state())[0].hb_cash_economics.r3aEvidence.fingerprint,
      stored.fingerprint,
    );
  },
);

test(
  "supplier availability remains advisory for read-only economics",
  pg,
  async () => {
    delete cfg.hepsiburadaCashContract.supplierAvailabilityEvidence;
    const e = service();
    const preview = (await e.collect([scope]))[0];
    assert.equal(preview.state, "VERIFIED");
    assert.equal(preview.coverage.suppliers[0].availability, "UNKNOWN");
    assert.equal(preview.coverage.suppliers[0].quantityProof, null);
    assert.equal(preview.comparison.contribution, 18.68);
    assert.equal(preview.pricingAuthorized, false);
    await db.query(
      "UPDATE file_market_items SET availability='UNAVAILABLE', raw_data=raw_data || '{\"max_amount\":1}'",
    );
    const flagged = (await service().collect([scope]))[0];
    assert.equal(flagged.coverage.suppliers[0].availability, "CONFLICT");
    assert.equal(flagged.state, "VERIFIED");
    assert.equal(flagged.comparison.contribution, 18.68);
    await db.query("UPDATE file_market_items SET current_price=224");
    const changed = (await service().collect([scope]))[0];
    assert.equal(changed.comparison, null);
    assert.ok(
      changed.blockers.some(
        (blocker) => blocker.code === "HB_FLOOR_SOURCE_PRICE_MISMATCH",
      ),
    );
  },
);

test(
  "seller and co-funded campaigns record lower contribution and leave the future price floor unknown",
  pg,
  async () => {
    const profile = cfg.hepsiburadaCashContract.pricingBaseEvidence[0];
    profile.hbFundedDiscount = 0;
    profile.sellerFundedDiscount = 73;
    const [seller] = await service().collect([scope]);
    assert.equal(seller.coverage.campaign.financing, "SELLER");
    assert.deepEqual(seller.comparison, {
      contribution: -54.32,
      minimum: null,
      minimumShipping: null,
    });
    profile.hbFundedDiscount = 50;
    profile.sellerFundedDiscount = 23;
    const [shared] = await service().collect([scope]);
    assert.equal(shared.coverage.campaign.financing, "SHARED");
    assert.equal(shared.comparison.contribution, -4.32);
    assert.equal(shared.currentPrice.sellerRevenue, 706.99);
    assert.equal(shared.state, "UNKNOWN");
    assert.equal(shared.pricingAuthorized, false);
  },
);

test(
  "historical supplier prices, wrong identity, conflicting VAT and altered campaigns fail closed",
  pg,
  async () => {
    await db.query(
      "UPDATE file_market_items SET raw_data=raw_data || '{\"historical_price_only\":true}'",
    );
    const [historical] = await service().collect([scope]);
    assert.equal(historical.comparison, null);
    assert.ok(
      historical.blockers.some((b) => b.code === "HB_FLOOR_SOURCE_UNVERIFIED"),
    );
    await db.query(
      "UPDATE file_market_items SET raw_data=raw_data - 'historical_price_only'",
    );
    listing.merchantId = "wrong-merchant";
    const [wrong] = await service().collect([scope]);
    assert.equal(wrong.state, "CONFLICT");
    listing.merchantId = scope.merchantId;
    const originalStart = listing.pricings[0].startDate;
    listing.pricings[0].startDate = originalStart.slice(0, -1);
    const [ambiguousTime] = await service().collect([scope]);
    assert.equal(
      ambiguousTime.coverage.campaignObservation.state,
      "UNREADABLE",
    );
    assert.equal(ambiguousTime.coverage.campaign.state, "UNKNOWN");
    assert.equal(ambiguousTime.comparison, null);
    listing.pricings[0].startDate = originalStart;
    listing.pricings[0].finalPrice = 699.99;
    quote = () =>
      evidenceFromResponse(
        [{ sku: scope.hbSku, commissionRate: 17, commissionVatIncluded: true }],
        scope,
        clock,
      );
    const [conflict] = await service().collect([scope]);
    assert.equal(conflict.state, "CONFLICT");
    assert.ok(conflict.blockers.some((b) => b.code === "HB_CASH_VAT_CONFLICT"));
    assert.ok(
      conflict.blockers.some(
        (b) => b.field === "campaign" && b.state === "CONFLICT",
      ),
    );
    assert.equal(conflict.pricingAuthorized, false);
  },
);

test(
  "a rate quoted for the current listing cannot establish a different-price commission rate",
  pg,
  async () => {
    const providerQuote = quote;
    quote = () => ({ ...providerQuote(), quotedPrice: 730 });
    const [conflict] = await service().collect([scope]);
    assert.equal(conflict.state, "CONFLICT");
    assert.equal(conflict.comparison, null);
    assert.equal(conflict.currentPrice, null);
    assert.ok(
      conflict.blockers.some(
        (b) => b.code === "HB_R3A_COMMISSION_PRICE_MISMATCH",
      ),
    );

    quote = () => ({ ...providerQuote(), quotedPrice: 729.99 });
    const [observed] = await service().collect([scope]);
    assert.equal(observed.comparison.contribution, 18.68);
    assert.equal(observed.comparison.minimum, null);
    assert.equal(observed.currentPrice.cashContribution, 18.68);
    assert.equal(observed.currentPrice.contributionAtQuotedRate, 43.5);
    assert.equal(observed.currentPrice.pricingAuthorized, false);
    assert.equal(observed.expiresAt, observed.checkedAt);
    assert.ok(
      Date.parse(observed.currentPrice.expiresAt) >
        Date.parse(observed.checkedAt),
    );
    assert.ok(
      observed.blockers.some(
        (b) => b.code === "HB_R3A_TARGET_COMMISSION_UNVERIFIED",
      ),
    );
    assert.equal(observed.pricingAuthorized, false);
  },
);

test(
  "cached evidence expires at the earliest observation and invalidates on current cost or policy changes",
  pg,
  async () => {
    const e = service();
    await e.collect([scope], { persist: true });
    await db.query("UPDATE file_market_items SET current_price=226 WHERE id=1");
    assert.equal((await e.read(scope)).state, "STALE");
    await db.query("UPDATE file_market_items SET current_price=225 WHERE id=1");
    const revision = cfg.hepsiburadaCashContract.revision;
    cfg.hepsiburadaCashContract.revision = "rotated";
    assert.equal((await e.read(scope)).state, "STALE");
    cfg.hepsiburadaCashContract.revision = revision;
    clock = at + 300000;
    const stale = await e.read(scope);
    assert.equal(stale.state, "STALE");
    assert.equal(stale.comparison, null);
  },
);

test(
  "collector releases the read transaction before request and CAS rejects older concurrent results",
  pg,
  async () => {
    let observe, unblock;
    const entered = new Promise((resolve) => {
      observe = resolve;
    });
    const waiting = new Promise((resolve) => {
      unblock = resolve;
    });
    const slow = service({
      readListingForPrice: async () => {
        observe();
        await waiting;
        return listing;
      },
    });
    const pending = slow.collect([scope], { persist: true });
    assert.equal(slow.collect([scope], { persist: true }), pending);
    await entered;
    const fast = service();
    const updated = (await fast.collect([scope], { persist: true }))[0];
    unblock();
    await assert.rejects(pending, { code: "HB_R3A_CACHE_CHANGED" });
    assert.deepEqual(await fast.read(scope), updated);
  },
);

test(
  "concurrent dependency change rejects commit and 429 stops the rest of the provider reads",
  pg,
  async () => {
    const stale = service({
      readListingForPrice: async () => {
        await db.query(
          "UPDATE cost_items SET unit_cost=230 WHERE item_code='TEA'",
        );
        return listing;
      },
    });
    await assert.rejects(stale.collect([scope], { persist: true }), {
      code: "HB_R3A_INPUTS_CHANGED",
    });
    assert.equal((await state())[0].hb_cash_economics, null);
    let called = 0;
    const limited = service({
      readListingForPrice: async () => {
        called++;
        throw Object.assign(new Error("provider throttled"), {
          status: 429,
          retryAfterMs: 90000,
        });
      },
    });
    const [first] = await limited.collect([scope]);
    assert.ok(
      first.blockers.some((b) => b.code === "HB_R3A_PROVIDER_RATE_LIMIT"),
    );
    const [second] = await limited.collect([scope]);
    assert.ok(
      second.blockers.some((b) => b.code === "HB_R3A_PROVIDER_COOLDOWN"),
    );
    assert.equal(called, 1);
    assert.deepEqual(gets, ["commission"]);
    assert.throws(
      () => limited.collect([{ ...scope, marketplace: "TRENDYOL" }]),
      { code: "HB_R3A_SCOPE_INVALID" },
    );
    assert.throws(() => limited.collect([scope, scope, scope, scope]), {
      code: "HB_R3A_BATCH_LIMIT",
    });
  },
);
