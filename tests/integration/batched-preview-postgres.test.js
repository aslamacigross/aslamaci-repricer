const test = require("node:test"),
  assert = require("node:assert/strict");
const { migrate } = require("../../src/db/migrate");
const { createDisposablePostgres } = require("../helpers/disposable-postgres");
const {
  ActionRepository,
} = require("../../src/repositories/action.repository");
const {
  ProductRepository,
} = require("../../src/repositories/product.repository");
test(
  "Batch matches single reads across sources, UTC counts, Istanbul send day and markets; enrichment follows page boundary",
  { skip: process.env.ASLAMACI_HB_DATABASE !== "postgres" },
  async () => {
    const db = await createDisposablePostgres();
    try {
      await migrate("up", db);
      const actions = new ActionRepository(db),
        products = new ProductRepository(db);
      await db.query(
        `insert into products(marketplace,barcode,product_name)select m,b,'Kahve' from unnest(array['TRENDYOL','HEPSIBURADA'])m cross join unnest(array['one','two','three'])b`,
      );
      await db.query(`insert into repricer_actions(marketplace,barcode,status,action,source,old_price,proposed_price,idempotency_key,created_at,sent_at)
 select m,'one',s,'FIYAT_ARTIR',src,100+i,200,m||s||src||i::text,
 current_date + i*interval '1 second',
 (date_trunc('day',now() at time zone 'Europe/Istanbul') at time zone 'Europe/Istanbul') + i*interval '1 second'
 from unnest(array['TRENDYOL','HEPSIBURADA'])m cross join unnest(array['AUTO','WEB','JOB'])src cross join unnest(array['PENDING','APPROVED','SENDING','SENT','SUCCESS','REVERTED','AWAITING_RESULT','FAILED','STALE'])s cross join generate_series(-1,1)i
 where m='TRENDYOL' or (s='SUCCESS' and src='WEB')`);
      for (const m of ["TRENDYOL", "HEPSIBURADA"]) {
        const by = await actions.todayStatsForBarcodes(
          ["one", "one", "two"],
          m,
        );
        assert.equal(by.size, 2);
        for (const b of by.keys())
          assert.deepEqual(by.get(b), await actions.todayStats(b, m));
        assert.equal(by.get("one").action_count, m === "TRENDYOL" ? 18 : 2);
        assert.equal(
          Number(by.get("one").automatic_day_start_price),
          m === "TRENDYOL" ? 100 : 0,
        );
        const o = { marketplace: m, search: "Kahve", limit: 1 };
        const page = await products.list(o);
        assert.equal(page.items[0].barcode, "one");
        assert.equal(page.items[0].last_action, "FIYAT_ARTIR");
        assert.equal(
          (await products.list({ ...o, page: 2 })).items[0].barcode,
          "three",
        );
        assert.equal(
          (await products.list({ ...o, page: 3 })).items[0].last_action,
          null,
        );
      }
    } finally {
      await db.end();
    }
  },
);
