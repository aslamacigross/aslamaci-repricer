const assert = require("node:assert/strict");
const test = require("node:test");
const { mappedBimRows } = require("../../src/domain/bim-offer");
const name = "Örnek 300 ml 2'li",
  sku = "1234567-1234567890123";
const old = {
  product_name: name,
  source_key: "bim-yemeksepeti:old",
  raw_data: { attributes: { sku } },
  last_seen_at: "2026-11-01T00:00:00Z",
};
const offer = {
  source_key: "bim-yemeksepeti:new",
  product_name: name,
  observed_at: "2026-12-27T00:00:00Z",
  availability: "AVAILABLE",
  current_price: 35.5,
  raw_data: {
    provider: "yemeksepeti-bim-graphql",
    vendor_id: "lbps",
    product_id: "new",
    attributes: { sku },
    original_price: 42,
    active_campaigns: [{}],
  },
};
test("BIM store migration binds to approved source, uses the standard quote and keeps the offer", () => {
  const [r] = mappedBimRows([old], [offer, offer]);
  assert.equal(r.current_price, 42);
  assert.equal(r.raw_data.store_price, 35.5);
  assert.equal(r.source_key, old.source_key);
  assert.equal(r.raw_data.product_id, "new");
  assert.deepEqual(
    mappedBimRows([{ ...old, last_seen_at: r.observed_at }], [offer]),
    [],
  );
});
test("BIM no name-only, variant, duplicate conflict, guessed price or stale reuse", () => {
  const change = (raw) => ({ raw_data: { ...offer.raw_data, ...raw } });
  for (const patch of [
    change({ attributes: { sku: "1234567-1234567890124" } }),
    { product_name: "Örnek 300 ml" },
    change({ original_price: null }),
    change({ original_price: 0 }),
    { current_price: 0 },
    { availability: "UNAVAILABLE" },
    { observed_at: old.last_seen_at },
    change({ original_price: 34 }),
  ]) {
    assert.deepEqual(mappedBimRows([old], [{ ...offer, ...patch }]), []);
  }
  assert.deepEqual(
    mappedBimRows(
      [old],
      [offer, { ...offer, ...change({ product_id: "third" }) }],
    ),
    [],
  );
  assert.deepEqual(
    mappedBimRows(
      [old],
      [offer, { ...offer, ...change({ original_price: 77 }) }],
    ),
    [],
  );
});
