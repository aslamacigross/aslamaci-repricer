const test = require("node:test");
const assert = require("node:assert/strict");
const { migrate } = require("../../src/db/migrate");
const { createDisposablePostgres } = require("../helpers/disposable-postgres");
const { createPglitePool } = require("../helpers/pglite-pool");
const { preview, transition } = require("../../scripts/controlled-ty-2027");
const {
  JAN,
  FEB,
  CARRY,
  quoteParcel,
} = require("../../src/domain/trendyol-tariff");
const {
  calculateMinimumPrice,
  calculateNetProfit,
} = require("../../src/domain/pricing");
const {
  tariffSQL,
  inspectTarget,
} = require("../../src/domain/candidate-economics");
const { CostEngineService } = require("../../src/services/cost-engine.service");
const { CostRepository } = require("../../src/repositories/cost.repository");
const { ShippingService } = require("../../src/services/shipping.service");
const old = require("../../data/trendyol-shipping-2026-10-05.json");
const TY = "TRENDYOL";
const steps = [
  { orderedAt: "2027-01-01", inTransitAt: JAN },
  { orderedAt: "2027-01-31", inTransitAt: FEB },
  { orderedAt: FEB, inTransitAt: FEB },
];
test("TY tariff cutover, SQL, preview, missing rate, stale approval, rollback and HB isolation", async () => {
  const db = process.env.ASLAMACI_DISPOSABLE_PG_ROOT
    ? await createDisposablePostgres()
    : await createPglitePool();
  try {
    await migrate("up", db);
    const tx = async (fn) => {
      const c = await db.connect();
      try {
        await c.query("BEGIN");
        const result = await fn(c);
        await c.query("COMMIT");
        return result;
      } catch (e) {
        await c.query("ROLLBACK");
        throw e;
      } finally {
        c.release();
      }
    };
    const q = async (s, v) => (await db.query(s, v)).rows;
    const hdr = async () =>
      q(
        "select id,source_version from shipping_tariff_imports where marketplace='TRENDYOL' order by id",
      );
    const go = (plan, way = "apply") =>
      tx((c) => transition(c, plan, way, "test-ty27"));
    await q(
      `INSERT INTO system_settings(key,value) VALUES('service_fee_trendyol','13'),('default_carrier_trendyol','"TEX"') ON CONFLICT (key) DO UPDATE SET value=excluded.value`,
    );
    const rows = old.rows.flatMap(([d, ...v]) =>
      v.flatMap((n, i) => (n == null ? [] : [{ d, c: old.carriers[i], n }])),
    );
    assert.equal(rows.length, 3709);
    await q(
      `INSERT INTO shipping_costs(marketplace,carrier,desi_kg,cost_ex_vat,cost_inc_vat,vat_rate)
    SELECT 'TRENDYOL',c,d,n,round(n*1.2,2),20 FROM jsonb_to_recordset($1) t(c text,d integer,n numeric)`,
      [JSON.stringify(rows)],
    );
    await q(
      "INSERT INTO shipping_costs(marketplace,carrier,desi_kg,cost_ex_vat,cost_inc_vat,vat_rate) VALUES ('TRENDYOL','CEVA Tedarik',1,12,14.40,20),('HEPSIBURADA','hepsiJET',1,81.99,98.39,20)",
    );
    await q(
      "INSERT INTO products(marketplace,barcode,product_name,commission_rate,my_price,service_fee,target_profit,is_active) VALUES ('HEPSIBURADA','x1','shared',17,350,10.50,150,true)",
    );
    const other = () =>
      q(`SELECT (SELECT to_jsonb(p) FROM products p WHERE marketplace='HEPSIBURADA' AND barcode='x1') p,
   (SELECT jsonb_agg(to_jsonb(s) ORDER BY id) FROM shipping_costs s WHERE marketplace='HEPSIBURADA' OR carrier='CEVA Tedarik') s`);
    const beforeHB = await other();
    await q(
      "INSERT INTO packaging_rules(marketplace,min_desi,max_desi,packaging_cost,profile_name,rule_scope,priority,active) VALUES('TRENDYOL',0,500,3,'TY27','DESI',100,TRUE)",
    );
    await q(
      `INSERT INTO cost_items(item_code,item_name,unit_cost,unit_desi) SELECT 'c'||n,'unit',120,d FROM unnest(array[1,3,5,9,9.001,10,10.01,100]) WITH ORDINALITY AS x(d,n)`,
    );
    await q(`INSERT INTO products(marketplace,barcode,product_name,commission_rate,my_price,service_fee,target_profit,is_active)
   SELECT 'TRENDYOL','x'||row_number() over(),'one',17,p,13,t,true
   FROM unnest(array[199.99,200,249.99,250,349.99,350,399.99,400])p
   CROSS JOIN unnest(array[60,70,100,150,200,300])t CROSS JOIN generate_series(1,8)`);
    await q(`INSERT INTO product_cost_mappings(marketplace,barcode,cost_item_code,quantity)
    SELECT marketplace,barcode,'c'||(1+(substring(barcode,2)::int-1)%8),1 FROM products WHERE marketplace='TRENDYOL'`);
    const engine = new CostEngineService(db);
    const previewShipping = new ShippingService(new CostRepository(db));
    const list = () =>
      q(
        `SELECT p.*,${tariffSQL} FROM products p WHERE marketplace=$1 ORDER BY barcode`,
        [TY],
      );
    const observer = async () =>
      [...(await list())].map(
        ({
          id,
          barcode,
          service_fee,
          min_price,
          calculated_net_profit,
          calculated_shipping_cost,
          tariff_version,
        }) => [
          id,
          barcode,
          service_fee,
          min_price,
          calculated_net_profit,
          calculated_shipping_cost,
          tariff_version,
        ],
      );
    await engine.recalculate(null, db, TY);
    const base = await observer(),
      prior = await hdr(),
      history = [];
    let prev = (await list())[0];
    const first = await preview(db, steps[0]);
    await assert.rejects(
      tx(async (c) => {
        await transition(c, first, "apply", "dry");
        throw Error("deliberate abort");
      }),
      /deliberate abort/,
    );
    assert.deepEqual(await observer(), base);
    assert.deepEqual(await hdr(), prior);
    for (let i = 0; i < steps.length; i++) {
      const plan = await preview(db, steps[i]);
      const version = [JAN, CARRY, FEB][i];
      const res = await go(plan);
      history.push(plan);
      assert.equal(res.refreshed, 384);
      assert.equal(res.changed, i ? 0 : 3709);
      assert.deepEqual(await go(plan), {
        changed: 0,
        refreshed: 0,
        noop: true,
      });
      const now = await list();
      const oldProof = inspectTarget(prev, {}, 500);
      const newProof = inspectTarget(now[0], {}, 500);
      assert.notEqual(oldProof.fingerprint, newProof.fingerprint);
      if (i === 0)
        assert(
          inspectTarget(
            {
              ...prev,
              tariff_version: version,
              standard_shipping: now[0].standard_shipping,
            },
            {},
            500,
          ).failures.includes("TARIFF_CHANGED"),
        );
      prev = now[0];
      for (const p of now) {
        const p0 = +p.my_price;
        const cost = quoteParcel({
          ...steps[i],
          priorServiceFee: 13,
          leadDays: 2,
          carrier: "TEX",
          desi: p.desi,
          amount: p0,
        });
        assert.equal(p.tariff_version, version);
        assert.equal(+p.calculated_shipping_cost, cost.shipping);
        assert.equal(+p.service_fee, cost.serviceFee);
        assert.equal(p.data_complete, true);
        const arg = {
          marketplace: TY,
          commissionRate: 17,
          tariffVersion: version,
          desi: +p.desi,
          carrier: "TEX",
          salePrice: p0,
          shippingCost: +p.standard_shipping,
          packagingCost: 3,
          productCost: 120,
          serviceFee: +p.service_fee,
          targetProfit: +p.target_profit,
        };
        assert.equal(+p.min_price, calculateMinimumPrice(arg));
        assert.equal(+p.calculated_net_profit, calculateNetProfit(arg));
        assert.deepEqual(inspectTarget(p, {}, +p.min_price).failures, []);
      }
      const px = await previewShipping.preview({
        carrier: "TEX",
        sale_price: 350,
        desi: 1,
      });
      assert.equal(px.shippingCost, i === 2 ? 128.5 : 133.88);
      assert.equal(px.shippingSource, i === 2 ? "TABLO_2" : "DESI");
      assert.deepEqual(await other(), beforeHB);
    }
    await assert.rejects(
      tx(async (c) => {
        await c.query(
          "UPDATE shipping_costs SET cost_inc_vat=98.34 WHERE marketplace='TRENDYOL' AND carrier='TEX' AND desi_kg=1",
        );
        await engine.recalculate("x1", c, TY);
        const firstRow = (
          await c.query(
            `SELECT p.*, ${tariffSQL} FROM products p WHERE p.marketplace=$1 AND barcode='x1'`,
            [TY],
          )
        ).rows[0];
        assert.equal(firstRow.data_complete, false);
        assert(
          inspectTarget(firstRow, {}, 500).failures.includes("COST_INCOMPLETE"),
        );
        throw Error("stale rate check");
      }),
      /stale rate check/,
    );
    await q(
      "UPDATE products SET service_fee=19 WHERE marketplace='TRENDYOL' AND barcode='x1'",
    );
    await assert.rejects(
      go(history.at(-1), "rollback"),
      /changed since preview/,
    );
    await q(
      "UPDATE products SET service_fee=16.79 WHERE marketplace='TRENDYOL' AND barcode='x1'",
    );
    for (const plan of history.reverse()) {
      await go(plan, "rollback");
      assert((await go(plan, "rollback")).noop);
    }
    assert.deepEqual(await observer(), base);
    assert.deepEqual(await other(), beforeHB);
    assert.deepEqual(await hdr(), prior);
    const [log] = await q(
      "SELECT count(*)::int n FROM audit_logs WHERE actor='test-ty27' AND entity_type='shipping_tariff'",
    );
    assert.equal(log.n, 6);
    await q(
      "UPDATE shipping_costs SET cost_inc_vat=999 WHERE marketplace='TRENDYOL' AND carrier='TEX' AND desi_kg=1",
    );
    await assert.rejects(go(first), /changed since preview/);
    await assert.rejects(preview(db, steps[0]), /Unexpected TY base rates/);
  } finally {
    await db.end();
  }
});
