const test = require("node:test");
const assert = require("node:assert/strict");
const { migrate } = require("../../src/db/migrate");
const { createDisposablePostgres } = require("../helpers/disposable-postgres");
const { createPglitePool } = require("../helpers/pglite-pool");
const { preview, transition } = require("../../scripts/controlled-ty-2027");
const {
  JAN,
  GUARD,
  FEB,
  CARRY,
  quoteParcel,
  standardCharge,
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
const real = [
  { orderedAt: "2027-01-01", inTransitAt: JAN },
  { orderedAt: "2027-01-31", inTransitAt: FEB },
  { orderedAt: FEB, inTransitAt: FEB },
];
test("TY tariff cutover, SQL, preview, missing rate, stale approval, rollback and HB isolation", () =>
  verifyCutover(false));
test("TY explicit pre-handover projection uses unchanged tariff data and the same safety checks", () =>
  verifyCutover(true));
test("TY isolated listing projection survives rollback, a different worker and the official cutover", () =>
  verifyCutover(false, true));
async function verifyCutover(protect, scoped = false) {
  const steps = protect
    ? [{ ...real[0], projection: "JANUARY_HANDOVER" }, ...real]
    : real;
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
    if (scoped)
      return await verifyScope({
        db,
        tx,
        q,
        list,
        engine,
        go,
        observer,
        other,
        beforeHB,
      });
    const base = await observer(),
      prior = await hdr(),
      history = [];
    let prev = (await list())[0];
    if (protect)
      for (const d of [
        { projection: "typo" },
        { orderedAt: "2026-12-31" },
        { orderedAt: JAN },
        { inTransitAt: "2027-01-03" },
        { inTransitAt: FEB },
      ])
        await assert.rejects(preview(db, { ...steps[0], ...d }), /projection/);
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
      const version = (protect ? [GUARD, JAN, CARRY, FEB] : [JAN, CARRY, FEB])[
        i
      ];
      const res = await go(plan);
      history.push(plan);
      assert.equal(res.refreshed, 384);
      assert.equal(res.changed, version === JAN ? 3709 : 0);
      assert.deepEqual(await go(plan), {
        changed: 0,
        refreshed: 0,
        noop: true,
      });
      const now = await list();
      if (version === GUARD) {
        const { standardSQL } = require("../../src/domain/shipping-policy");
        let positives = 0;
        for (const carrier of old.carriers) {
          const data = await q(
            `select sc.desi_kg,sc.cost_inc_vat,${standardSQL(carrier, version)} as calc
             from shipping_costs sc where sc.marketplace='TRENDYOL' and sc.carrier=$1 and sc.desi_kg>0`,
            [carrier],
          );
          for (const t of data) {
            const a = +t.cost_inc_vat;
            assert.equal(
              +t.calc,
              standardCharge(a, carrier, +t.desi_kg, version),
            );
            assert(+t.calc >= a);
            positives++;
          }
        }
        assert(positives > 3600);
        assert.equal(
          (await preview(db, real[0])).before.rates.length,
          first.before.rates.length,
        );
        assert.deepEqual(
          (await preview(db, real[0])).before.rates,
          first.before.rates,
        );
        assert.equal(+now.find((p) => +p.desi === 1).standard_shipping, 98.34);
        await assert.rejects(
          tx(async (c) => {
            await c.query(
              "update shipping_costs set cost_inc_vat=133.88 where marketplace='TRENDYOL' and carrier='TEX' and desi_kg=1",
            );
            await engine.recalculate(null, c, TY);
            const deferred = await c.query(
              "select data_complete from products where marketplace='TRENDYOL' and ceil(desi)=1",
            );
            assert(
              deferred.rows.length > 0 &&
                deferred.rows.every((r) => !r.data_complete),
            );
            throw Error("partial load stopped");
          }),
          /partial load stopped/,
        );
      }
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
      assert.equal(px.shippingCost, version === FEB ? 128.5 : 133.88);
      assert.equal(px.shippingSource, version === FEB ? "TABLO_2" : "DESI");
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
    assert.equal(log.n, steps.length * 2);
    await q(
      "UPDATE shipping_costs SET cost_inc_vat=999 WHERE marketplace='TRENDYOL' AND carrier='TEX' AND desi_kg=1",
    );
    await assert.rejects(go(first), /changed since preview/);
    await assert.rejects(preview(db, steps[0]), /Unexpected TY base rates/);
  } finally {
    await db.end();
  }
}

async function verifyScope({
  db,
  tx,
  q,
  list,
  engine,
  go,
  observer,
  other,
  beforeHB,
}) {
  const dates = { orderedAt: "2027-01-01", inTransitAt: JAN };
  const quote = async () => preview(db, dates);
  const current = await quote();
  const members = (await list()).slice(0, 20);
  const specify = (rows) =>
    rows.map(({ id, marketplace, barcode, target_profit }) => ({
      id: String(id),
      marketplace,
      barcode,
      goal: +target_profit,
    }));
  // Prepare an explicit local cohort. Include special goals, one HB barcode twin and several bands.
  const keys = specify(members);
  const k0 = keys[0];
  await q(
    "UPDATE products SET approved=TRUE,auto_update=TRUE,stock_quantity=10,on_sale=TRUE WHERE marketplace=$1",
    [TY],
  );
  await q(
    "INSERT INTO product_settings(marketplace,barcode,mode,auto_update,minimum_profit_tl) SELECT marketplace,barcode,'AUTOMATIC',TRUE,target_profit FROM products WHERE marketplace=$1 ON CONFLICT(marketplace,barcode) WHERE barcode IS NOT NULL DO UPDATE SET auto_update=TRUE,mode='AUTOMATIC',minimum_profit_tl=excluded.minimum_profit_tl",
    [TY],
  );
  const base = await observer();
  const entries = new Map(base.map((x) => [x[1], x]));
  const {
    previewWave,
    transitionWave,
  } = require("../../scripts/ty-projection-wave");
  const inspect = (n, k) => previewWave(db, dates, n, k);
  const apply = (manifest, dir = "apply") =>
    tx((c) => transitionWave(c, manifest, dir, "test-scope"));
  const ledger = async () =>
    q(
      "SELECT action,entity_id FROM audit_logs WHERE entity_type='ty_projection' ORDER BY id",
    );
  const b1 = keys.slice(0, 5);
  const one = await inspect(1, b1);
  for (const invalid of [
    [],
    [k0, k0],
    [{ ...k0, barcode: "*" }],
    [{ ...k0, id: "99999999" }],
    [{ ...k0, goal: 10 }],
    [{ ...k0, marketplace: "HEPSIBURADA" }],
  ]) {
    await assert.rejects(inspect(1, invalid));
  }
  await assert.rejects(
    previewWave(db, { orderedAt: JAN, inTransitAt: JAN }, 1, b1),
  );
  await assert.rejects(apply({ ...one, newHash: "x" }));
  await assert.rejects(
    apply({ ...one, dates: { ...dates, orderedAt: "2027-01-02" } }),
  );
  await assert.rejects(
    tx(async (c) => {
      await transitionWave(c, one, "apply", "crash-before-commit");
      throw Error("injected failure");
    }),
    /injected failure/,
  );
  assert.deepEqual(await observer(), base);
  assert.equal((await ledger()).length, 0);
  if (db.realPostgres) {
    // A process dies after it has edited its own transaction, before COMMIT.
    const terminated = await db.connect();
    try {
      await terminated.query("BEGIN");
      await transitionWave(terminated, one, "apply", "disconnected");
      assert.deepEqual(await observer(), base);
      assert.equal((await ledger()).length, 0);
    } finally {
      terminated.release(true);
    }
    assert.deepEqual(await observer(), base);
  }
  const actual = [],
    activated = new Set();
  for (let wave = 1; wave <= 4; wave++) {
    const step = keys.slice((wave - 1) * 5, wave * 5);
    const ready = wave === 1 ? one : await inspect(wave, step);
    actual.push(ready);
    assert.equal((await apply(ready)).refreshed, step.length);
    for (const e of step) activated.add(e.barcode);
    assert.ok((await apply(ready)).noop);
    assert.equal((await ledger()).length, wave);
    // A distinct service instance must read the committed set, including after a bulk cost sync.
    if (db.realPostgres) {
      const pooled = await db.connect();
      let otherPID;
      try {
        const observerConnection = await db.connect();
        try {
          assert.notEqual(observerConnection.processID, pooled.processID);
          otherPID = observerConnection.processID;
          const rows = (
            await observerConnection.query(
              `SELECT ${tariffSQL} FROM products p WHERE p.marketplace=$1 AND p.barcode=$2`,
              [TY, k0.barcode],
            )
          ).rows;
          assert.equal(rows[0].tariff_version, GUARD);
        } finally {
          observerConnection.release(true);
        }
      } finally {
        pooled.release(true);
      }
      const resumed = await db.connect();
      try {
        assert.notEqual(resumed.processID, otherPID);
        const set =
          new (require("../../src/repositories/settings.repository").SettingsRepository)(
            resumed,
          );
        const { projectionKey } = require("../../src/domain/trendyol-tariff");
        assert(!Object.hasOwn(await set.getAll(), projectionKey));
        assert(!(await set.list()).some((item) => item.key === projectionKey));
      } finally {
        resumed.release();
      }
    }
    const nextService = new CostEngineService(db);
    await nextService.recalculate(null, db, TY);
    const data = await list();
    for (const r of data) {
      const active = activated.has(r.barcode);
      assert.equal(r.tariff_version, active ? GUARD : null);
      if (!active) continue;
      const original = members.find((i) => i.id === r.id);
      assert.equal(+r.target_profit, +original.target_profit);
      const at = inspectTarget(r, r, +r.min_price);
      assert.deepEqual(at.failures, []);
      assert.notEqual(
        at.fingerprint,
        inspectTarget(original, original, +r.min_price).fingerprint,
      );
      const shelf = inspectTarget(r, r, +r.my_price);
      assert.equal(shelf.profit, +r.calculated_net_profit);
      assert.equal(shelf.shipping, +r.calculated_shipping_cost);
      assert.ok(
        +r.calculated_shipping_cost >= +original.calculated_shipping_cost,
      );
    }
    for (const row of await observer())
      if (!activated.has(row[1])) assert.deepEqual(row, entries.get(row[1]));
    assert.deepEqual(await other(), beforeHB);
    await assert.rejects(go(current));
    await assert.rejects(
      preview(db, { ...dates, projection: "JANUARY_HANDOVER" }),
    );
    await assert.rejects(inspect(wave + 1, b1));
  }
  assert.equal(activated.size, 20);
  const first = await quote();
  const interim = await observer();
  await go(first);
  assert.ok((await list()).every((r) => r.tariff_version === JAN));
  await assert.rejects(apply(actual.at(-1), "rollback"));
  await go(first, "rollback");
  assert.deepEqual(await observer(), interim);
  await assert.rejects(apply(one, "rollback"));
  for (const v of actual.reverse()) {
    assert.equal((await apply(v, "rollback")).refreshed, 5);
    assert.ok((await apply(v, "rollback")).noop);
  }
  assert.equal((await ledger()).length, 8);
  assert.deepEqual(await observer(), base);
  await assert.rejects(
    tx(async (c) => {
      await c.query(
        "UPDATE products SET my_price=my_price+1 WHERE barcode=$1 AND marketplace=$2",
        [k0.barcode, TY],
      );
      await transitionWave(c, one, "apply", "test");
    }),
    /Re-preview changed economics|Recalculate first/,
  );
  await assert.rejects(
    tx(async (c) => {
      await c.query(
        "UPDATE product_settings SET mode='MANUAL' WHERE barcode=$1 AND marketplace=$2",
        [k0.barcode, TY],
      );
      await transitionWave(c, one, "apply", "test");
    }),
    /Protected listing/,
  );
  await assert.rejects(
    tx(async (c) => {
      await c.query(
        "INSERT INTO repricer_actions(marketplace,barcode,old_price,proposed_price,action,idempotency_key,status) VALUES($1,$2,100,105,'FIYAT_ARTIR','test-pending','SENDING')",
        [TY, k0.barcode],
      );
      await transitionWave(c, one, "apply", "test");
    }),
    /Open action/,
  );
  assert.equal((await ledger()).length, 8);
  assert.deepEqual(await observer(), base);
  assert.deepEqual(await other(), beforeHB);
  assert.equal(
    (await q("SELECT COUNT(*)::int n FROM repricer_actions"))[0].n,
    0,
  );
  // Capacity may require several disjoint transactions inside one economic
  // wave. A stale planner cannot append, roll back a newer slice or skip ahead.
  const secondKeys = keys.slice(5, 10);
  const thirdKeys = keys.slice(10, 15);
  const fourthKeys = keys.slice(15);
  await assert.rejects(inspect(2, secondKeys), /Out of sequence/);
  const staleFirst = await inspect(1, secondKeys);
  await apply(one);
  await assert.rejects(apply(staleFirst), /Selection changed/);
  await assert.rejects(inspect(3, thirdKeys), /Out of sequence/);
  const second = await inspect(1, secondKeys);
  await assert.rejects(inspect(1, b1), /Identity repeated/);
  assert.equal((await apply(second)).refreshed, 5);
  assert.ok((await apply(second)).noop);
  await assert.rejects(apply(one, "rollback"), /Selection changed/);
  const third = await inspect(2, thirdKeys);
  assert.equal((await apply(third)).refreshed, 5);
  await assert.rejects(inspect(1, fourthKeys), /Out of sequence/);
  const fourth = await inspect(2, fourthKeys);
  await apply(fourth);
  await assert.rejects(apply(second, "rollback"), /Selection changed/);
  await assert.rejects(apply({ ...fourth, wave: 3 }, "rollback"));
  for (const slice of [fourth, third, second, one]) {
    assert.equal((await apply(slice, "rollback")).refreshed, 5);
    assert.ok((await apply(slice, "rollback")).noop);
  }
  assert.deepEqual(await observer(), base);
  assert.deepEqual(await other(), beforeHB);
  assert.equal((await ledger()).length, 16);
  // Reversion may only remove the operator's membership, never restore old
  // earnings targets, a sale price, stock or automation mode.
  await apply(one);
  await q(
    "UPDATE product_settings SET mode='MANUAL',minimum_profit_tl=300 WHERE barcode=$1 AND marketplace=$2",
    [k0.barcode, TY],
  );
  await q(
    "UPDATE products SET target_profit=300,my_price=743.67,stock_quantity=0 WHERE barcode=$1 AND marketplace=$2",
    [k0.barcode, TY],
  );
  await apply(one, "rollback");
  const changed = (await list()).find((r) => r.barcode === k0.barcode);
  assert.equal(+changed.my_price, 743.67);
  assert.equal(+changed.target_profit, 300);
  assert.equal(+changed.stock_quantity, 0);
  assert.equal(changed.tariff_version, null);
  assert.equal(
    +changed.calculated_net_profit,
    inspectTarget(changed, changed, 743.67).profit,
  );
  const [pref] = await q(
    "SELECT mode,minimum_profit_tl FROM product_settings WHERE barcode=$1 AND marketplace=$2",
    [k0.barcode, TY],
  );
  assert.equal(pref.mode, "MANUAL");
  assert.equal(+pref.minimum_profit_tl, 300);
}
