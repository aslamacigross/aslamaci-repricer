const assert = require("node:assert/strict");
const test = require("node:test");
const {
  reconcileBimCatalog,
  bimLegacyConflict,
} = require("../../src/domain/bim-offer");
const {
  BimMarketService,
  productRow,
} = require("../../src/services/bim-market.service");
const {
  MappingAutomationService,
} = require("../../src/services/mapping-automation.service");
const category = { id: "a", name: "Meyve & Sebze" };
const context = { category, observedAt: "2026-12-29T01:23:45.321Z" };
const product = {
  productID: "300",
  name: "Örnek 5'li 1 kg",
  attributes: [
    { key: "sku", value: "100-8690526041018" },
    { key: "baseUnit", value: "kg" },
  ],
  isAvailable: true,
  price: 140,
  originalPrice: 170,
  activeCampaigns: [{ triggerQuantity: 3 }],
};
const offer = productRow(product, context);
const old = {
  ...productRow(
    { ...product, productID: "100", globalCatalogID: "old" },
    { ...context, vendorId: "fu9o" },
  ),
  linked: true,
  last_seen_at: new Date("2026-12-29T01:23:45.320Z"),
};
const change = (row, patch) => ({
  ...row,
  raw_data: {
    ...row.raw_data,
    attributes: { ...row.raw_data.attributes, ...patch },
  },
});
const fake = (items) => ({
  ok: true,
  json: async () => ({
    data: {
      categoryProductList: {
        categoryProducts: items.map((items) => ({ items })),
      },
    },
  }),
});
test("lbps entry retains fu9o key, article, barcode, regular price, context and millisecond freshness", () => {
  const r = reconcileBimCatalog([old], [offer]);
  assert.deepEqual([...r.verified], [old.source_key]);
  const [fresh] = r.observations;
  assert.equal(fresh.source_key, old.source_key);
  assert.equal(fresh.current_price, 170);
  assert.equal(fresh.raw_data.store_price, 140);
  assert.equal(fresh.raw_data.previous_vendor_id, "fu9o");
  assert.equal(fresh.raw_data.vendor_id, "lbps");
  assert.equal(fresh.raw_data.barcode, "8690526041018");
  assert.equal(fresh.raw_data.attributes.sku, product.attributes[0].value);
  assert.equal(
    reconcileBimCatalog(
      [{ ...fresh, last_seen_at: context.observedAt }],
      [offer],
    ).observations.length,
    0,
  );
});
test("unlinked catalog products can be discovered without a cost write, including PLU", () => {
  for (const [sku, ean] of [
    ["100-8690526041018", "8690526041018"],
    ["100-2910713", undefined],
    ["200-96385074", "96385074"],
  ]) {
    const r = reconcileBimCatalog([], [change(offer, { sku })]);
    assert.equal(r.verified.size, 0);
    assert.equal(r.observations.length, 1);
    assert.equal(r.observations[0].raw_data.barcode, ean);
  }
  const next = change(offer, { sku: "200-96385074" });
  const r = reconcileBimCatalog([old], [next]);
  assert.equal(r.observations[0].source_key, next.source_key);
  assert.equal(r.verified.size, 0);
});
test("conflicting identities, packs, dates, merged offers and ambiguous legacy rows never acquire authority", () => {
  for (const [before, offers, reason] of [
    [[old], [change(offer, { sku: 12 })], "IDENTITY"],
    [
      [old],
      [change(offer, { sku: "100-96385074" })],
      "ARTICLE_BARCODE_CHANGED",
    ],
    [[old], [change(offer, { sku: "101-8690526041018" })], "KEY_CONFLICT"],
    [[old], [change(offer, { baseUnit: "l" })], "PACK_CHANGED"],
    [[old], [{ ...offer, product_name: "Örnek 3'lü 700 g" }], "VARIANT"],
    [[{ ...old, availability: "MERGED" }], [offer], "VARIANT"],
    [[old, { ...old, source_key: "bim-yemeksepeti:101" }], [offer], "VARIANT"],
    [[old], [offer, { ...offer }], "DUPLICATE_ID"],
    [[old], [{ ...offer, observed_at: "invalid" }], "IDENTITY"],
    [
      [old],
      [{ ...offer, observed_at: "2025-12-11T00:00:00.000Z" }],
      "OLDER_OR_REPEAT",
    ],
    [
      [old],
      [{ ...offer, raw_data: { ...offer.raw_data, vendor_id: "fu9o" } }],
      "IDENTITY",
    ],
    [
      [old],
      [{ ...offer, raw_data: { ...offer.raw_data, original_price: null } }],
      "STANDARD_PRICE",
    ],
    [[old], [{ ...offer, current_price: 0 }], "STANDARD_PRICE"],
    [[old], [{ ...offer, current_price: 178 }], "STANDARD_PRICE"],
    [[old], [{ ...offer, source_key: "bim-yemeksepeti:other" }], "IDENTITY"],
    [
      [
        old,
        {
          ...change(old, { sku: "121-96385074" }),
          source_key: offer.source_key,
        },
      ],
      [offer],
      "KEY_CONFLICT",
    ],
  ]) {
    const result = reconcileBimCatalog(before, offers);
    assert.equal(result.verified.size, 0, reason);
    assert.equal(result.observations.length, 0, reason);
    assert.equal(result.held[0].reason, reason);
  }
  assert.equal(
    reconcileBimCatalog([old], [{ ...offer, availability: "UNAVAILABLE" }])
      .verified.size,
    0,
  );
  for (const price of [null, undefined, 0, -1, NaN, Infinity, true, "123 EUR"])
    assert.equal(productRow({ ...product, price }, context), null);
});
test("all real categories, all groups, duplicate appearances and non-destructive partial scans reach the live import path", async () => {
  const calls = [];
  const stale = { ...product, productID: "301" };
  const service = new BimMarketService({
    categories: [
      category,
      { id: "b", name: "Ev Bakım" },
      { id: "c", name: "Yılbaşı" },
    ],
    retries: 0,
    fetchImpl: async (_, opts) => {
      const { categoryId, vendorID } = JSON.parse(opts.body).variables;
      calls.push(categoryId);
      assert.equal(vendorID, "lbps");
      if (categoryId === "c") return fake([]);
      if (categoryId === "b")
        return fake([
          [product, { ...stale, price: 150 }],
          [{ ...product, productID: "302", price: null }],
        ]);
      return fake([[product], [stale]]);
    },
  });
  const api = new MappingAutomationService({
    repository: {
      importSupplierItems: async (code, rows, opts) => {
        assert.equal(code, "BIM");
        assert.equal(opts.replaceAvailability, false);
        assert.equal(opts.bimCatalog, true);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].raw_data.product_id, "300");
        return { items: [], bimCatalog: {}, affectedBarcodes: [] };
      },
    },
  });
  const r = await api.syncLiveSupplierItems("BIM", service);
  assert.deepEqual(calls, ["a", "b", "c"]);
  assert.equal(r.metadata.categoryGroupsScanned, 4);
  assert.equal(r.metadata.conflicts, 1);
  assert.equal(r.metadata.invalid, 1);
  assert.equal(r.metadata.categoriesFailed, 1);
});
test("provider refusal stops more calls even for partial lists", async () => {
  for (const status of [401, 403, 429]) {
    let hits = 0;
    const service = new BimMarketService({
      categories: [category, category, category],
      retries: 2,
      fetchImpl: async () =>
        ++hits === 1 ? fake([[product]]) : { ok: false, status },
    });
    const r = await service.livePriceRows({ catalog: true });
    assert.equal(hits, 2);
    assert.equal(r.fullSnapshot, false);
    assert.equal(r.rows.length, 1);
  }
});
test("only exact unresolved legacy sets are held and do not become price sources through a cheap alias", () => {
  for (const conflict of require("../../data/bim-lbps-conflicts.json")) {
    const r = change(
      { ...offer, source_key: conflict.sourceKey },
      { sku: conflict.article },
    );
    assert.equal(bimLegacyConflict(r, conflict.costCode), conflict.reason);
    assert.equal(bimLegacyConflict(r, "UNRELATED"), undefined);
  }
});
