const test = require("node:test");
const assert = require("node:assert/strict");
const { createDisposablePostgres } = require("../helpers/disposable-postgres");
const { createPglitePool } = require("../helpers/pglite-pool");
const { migrate } = require("../../src/db/migrate");
const {
  MappingAutomationRepository,
} = require("../../src/repositories/mapping-automation.repository");
const {
  MappingAutomationService,
} = require("../../src/services/mapping-automation.service");
const { productRow } = require("../../src/services/bim-market.service");

test("BİM catalog transaction preserves offer identity, unrelated costs, selector and mixed cross-channel recipes", async (t) => {
  const db =
    process.env.ASLAMACI_HB_DATABASE === "postgres"
      ? await createDisposablePostgres()
      : await createPglitePool();
  t.after(() => db.end());
  await migrate("up", db);
  const query = async (text, params) => (await db.query(text, params)).rows;
  const transaction = async (work) => {
    const c = await db.connect();
    try {
      await c.query("BEGIN");
      const result = await work(c);
      await c.query("COMMIT");
      return result;
    } catch (e) {
      await c.query("ROLLBACK");
      throw e;
    } finally {
      c.release();
    }
  };
  const repository = new MappingAutomationRepository(db, transaction);
  const importDate = "2026-12-29T01:11:21.456Z";
  function item(id, gtin, name, price, ref = price) {
    return productRow(
      {
        productID: id,
        name,
        attributes: [{ key: "sku", value: id + "-" + gtin }],
        isAvailable: true,
        price,
        originalPrice: ref,
      },
      { category: { id: "a", name: "Ev Bakım" }, observedAt: importDate },
    );
  }
  const linked = item("400", "8690526041018", "Örnek 1 kg", 12, 15);
  const unlinked = item("401", "96385074", "Katalog 750 ml", 17);
  const prior = async (source, link, offer = linked) => {
    const f = await query(
      `INSERT INTO file_market_items(source_key,product_name,normalized_name,current_price,supplier_code,raw_data,last_seen_at)
   VALUES ($1,$2,'örnek',10,'BIM',$3,'2026-12-23') RETURNING id`,
      [
        "bim-yemeksepeti:" + source,
        offer.product_name,
        { ...offer.raw_data, vendor_id: "fu9o", product_id: source },
      ],
    );
    for (const key of link)
      await query(
        "INSERT INTO cost_item_file_links(cost_item_code,file_market_item_id,status) VALUES($1,$2,'APPROVED')",
        [key, f[0].id],
      );
    return f[0].id;
  };
  await query(`INSERT INTO cost_items(item_code,item_name,unit_cost,unit_desi,price_source)
 VALUES('BASE','Örnek',10,1,'BIM'),('OVERRIDE','Özel',10,1,'BIM'),('MAN','Manuel',10,1,'MANUAL'),('ELSE','File',10,1,'FILE_MARKET'),('LATER','Daha yeni',10,1,'BIM'),('OTHER','Diğer',10,1,'BIM')`);
  await query(
    "UPDATE cost_items SET source_checked_at='2026-12-30' WHERE item_code='LATER'",
  );
  const old = await prior("1", [
    "BASE",
    "MAN",
    "OVERRIDE",
    "ELSE",
    "LATER",
    "OTHER",
  ]);
  await prior("2", [], item("402", "12345678", "Eksik kategori", 25));
  const different = (
    await query(
      `INSERT INTO file_market_items(source_key,product_name,normalized_name,current_price,supplier_code) VALUES('file-api:existing','File','file',10,'FILE_MARKET') RETURNING id`,
    )
  )[0].id;
  const select = async (code, id) =>
    query(
      `INSERT INTO cost_item_supplier_offers(cost_item_id,supplier_offer_id,status,is_selected,approved_by,approved_at,selected_by,selected_at,selection_reason) SELECT id,$1,'APPROVED',TRUE,'test',NOW(),'test',NOW(),'test' FROM cost_items WHERE item_code=$2`,
      [id, code],
    );
  await select("BASE", old);
  await select("OTHER", different);
  await query(`INSERT INTO products(marketplace,barcode,product_name,stock_quantity,my_price,commission_rate,is_active,data_status)
 VALUES ('TRENDYOL','A','Çoklu',2,450,17,true,'COMPLETE'),('HEPSIBURADA','A','Karma',3,550,15,true,'COMPLETE')`);
  await query(`INSERT INTO product_cost_mappings(marketplace,barcode,cost_item_code,quantity,effective_unit_cost)
 VALUES ('TRENDYOL','A','BASE',2,null),('HEPSIBURADA','A','BASE',4,null),('HEPSIBURADA','A','ELSE',1,null),('TRENDYOL','A','OVERRIDE',1,11)`);
  const all = async (table) => query("SELECT * FROM " + table + " ORDER BY id");
  const snapshot = async () =>
    Promise.all(
      [
        "file_market_items",
        "cost_items",
        "file_market_price_history",
        "supplier_cost_sync_events",
        "product_cost_mappings",
        "cost_item_file_links",
        "cost_item_supplier_offers",
      ].map(all),
    );
  const baseline = await snapshot();
  let fail = true;
  const updates = [];
  const svc = new MappingAutomationService({
    repository,
    costEngine: {
      async recalculate(barcode, c, market) {
        assert.equal(
          (
            await c.query(
              "SELECT unit_cost::int n FROM cost_items WHERE item_code='BASE'",
            )
          ).rows[0].n,
          15,
        );
        if (fail) throw Error("rollback");
        updates.push(market + ":" + barcode);
      },
    },
  });
  const sync = () =>
    svc.syncLiveSupplierItems("BIM", {
      livePriceRows: async () => ({
        rows: [linked, unlinked],
        fullSnapshot: true,
        stats: { categoriesFailed: 0 },
      }),
    });
  await assert.rejects(sync(), /rollback/);
  assert.deepEqual(await snapshot(), baseline);
  fail = false;
  const runs = db.realPostgres
    ? await Promise.all([sync(), sync()])
    : [await sync(), await sync()];
  assert.deepEqual(runs.map((x) => x.processed).sort(), [0, 2]);
  const applied = runs.find((x) => x.processed);
  assert.equal(applied.created, 1);
  assert.equal(applied.costCodesUpdated, 1);
  assert.equal(applied.recalculated, 2);
  assert.equal(applied.unavailable, 0);
  assert.deepEqual(updates.sort(), ["HEPSIBURADA:A", "TRENDYOL:A"]);
  const next = await snapshot();
  assert.deepEqual(next.slice(4), baseline.slice(4));
  assert.equal(next[0].length, baseline[0].length + 1);
  assert.deepEqual(
    next[0].filter((x) => x.id !== old && x.source_key !== unlinked.source_key),
    baseline[0].filter((x) => x.id !== old),
  );
  const updated = next[0].find((x) => x.id === old);
  assert.equal(updated.source_key, "bim-yemeksepeti:1");
  assert.equal(updated.raw_data.vendor_id, "lbps");
  assert.equal(+updated.current_price, 15);
  assert.equal(+updated.raw_data.store_price, 12);
  assert.equal(next[1].length, baseline[1].length);
  assert.deepEqual(
    next[1].filter((x) => x.item_code !== "BASE"),
    baseline[1].filter((x) => x.item_code !== "BASE"),
  );
  assert.equal(next[2].length, baseline[2].length + 2);
  assert.equal(next[3].length, baseline[3].length + 1);
  const pick = await svc.listSupplierItems("BIM", {
    view: "selector",
    search: "96385074",
    page: 1,
    limit: 20,
  });
  assert.equal(pick.total, 1);
  assert.equal(pick.items[0].selection_state, "UNLINKED_ELIGIBLE");
  assert.equal(pick.items[0].has_supplier_relation, false);
  assert.equal((await sync()).processed, 0);
  assert.deepEqual(await snapshot(), next);

  const later = (rows) =>
    svc.syncLiveSupplierItems("BIM", {
      livePriceRows: async () => ({
        rows,
        fullSnapshot: false,
        stats: { categoriesFailed: 1 },
      }),
    });
  const seen = { ...linked, observed_at: "2026-12-30T01:11:21.456Z" };
  const fresh = await later([seen]);
  assert.equal(fresh.processed, 1);
  assert.equal(fresh.recalculated, 0);
  assert.equal(fresh.costCodesUpdated, 0);
  assert.equal(fresh.created, 0);
  assert.equal(fresh.unavailable, 0);
  const end = await snapshot();
  assert.deepEqual(end.slice(2), next.slice(2));
  assert.equal(end[0].length, next[0].length);
  assert.equal(
    end[0].find((row) => row.id === old).raw_data.previous_vendor_id,
    "fu9o",
  );
  const wrongStore = {
    ...seen,
    observed_at: "2026-12-31T01:11:21.456Z",
    raw_data: { ...seen.raw_data, vendor_id: "fu9o", original_price: 20 },
  };
  assert.equal((await later([wrongStore])).processed, 0);
  assert.deepEqual(await snapshot(), end);
});
