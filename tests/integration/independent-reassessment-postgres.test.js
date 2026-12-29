const test = require("node:test");
const assert = require("node:assert/strict");
const {
  independentReview,
} = require("../../src/services/independent-reassessment");
const { createDisposablePostgres } = require("../helpers/disposable-postgres");
const { createHash } = require("node:crypto");
const pg = { skip: process.env.ASLAMACI_HB_DATABASE !== "postgres" };
const scope = (s) =>
  createHash("sha256")
    .update(JSON.stringify([s.marketplace, s.barcode, s.merchant, s.actionId]))
    .digest("hex");
async function setup(t) {
  const db = await createDisposablePostgres();
  t.after(() => db.end());
  await db.query(
    "CREATE TABLE review_replay(scope text primary key,rev int not null, body jsonb not null)",
  );
  const store = {
    get: async (k) =>
      (await db.query("SELECT body FROM review_replay WHERE scope=$1", [k]))
        .rows[0]?.body,
    cas: async (k, v, b) =>
      (v === 0
        ? await db.query(
            "INSERT INTO review_replay VALUES ($1,1,$2) ON CONFLICT DO NOTHING",
            [k, b],
          )
        : await db.query(
            "UPDATE review_replay SET rev=rev+1,body=$3 WHERE scope=$1 AND rev=$2",
            [k, v, b],
          )
      ).rowCount === 1,
  };
  const s = {
    marketplace: "TRENDYOL",
    merchant: "test",
    barcode: "a",
    actionId: 42,
  };
  let time = 100000,
    gets = 0;
  const state = {
    gateOpen: true,
    ticketCount: 0,
    handlers: 0,
    locks: 0,
    auditDebt: 0,
    pendingVerification: 0,
    history: "SENDING_NO_RECEIPT",
    openCount: 1,
    ownershipClear: true,
    mode: "AUTOMATIC",
    manualApprovalRequired: false,
    buyboxFresh: true,
    policyGranted: true,
    costsComplete: true,
    tariffValidated: true,
    dispatchEligibleExceptHistory: true,
    fingerprint: "recipe-1",
    v3OwnerClear: true,
    available: true,
    cooldown: false,
    unknownReservations: 0,
    ownPrice: 550,
    minimum: 600,
    required: 50,
    targetContribution: 50,
    actionId: 42,
    target: 600,
    historicalTarget: 550,
  };
  const proof = async (x) => ({ ...state, checkedAt: time, scope: scope(x) });
  const observe = async (x) => {
    gets++;
    const p = await proof(x);
    return {
      reason: "UNRESOLVED_POST",
      authorized: false,
      capacityReserved: false,
      observation: {
        fingerprint: p.fingerprint,
        scope: p.scope,
        price: p.ownPrice,
        at: time,
      },
      independent: {
        kind:
          p.ownPrice < p.minimum
            ? "MIN_FIYATA_TOPARLA"
            : p.ownPrice < p.target
              ? "FIYAT_ARTIR"
              : "FIYAT_DUSUR",
        target: p.target,
        from: p.ownPrice,
        observedAt: time,
        required: p.required,
        profit: p.targetContribution,
        minimum: p.minimum,
        historicalTarget: p.historicalTarget,
        fingerprint: p.fingerprint,
      },
    };
  };
  const worker = (opts) =>
    independentReview({
      store,
      proof,
      observe,
      now: () => time,
      intervalMs: 60000,
      maxAgeMs: 125000,
      budget: 6,
      ...opts,
    });
  return {
    worker,
    state,
    s,
    advance: () => (time += 60000),
    time: () => time,
    gets: () => gets,
    observe,
    db,
  };
}
test(
  "550 UNKNOWN -> fresh 600 -> receipt, verification -> late 550 -> new AUTO 600, no replay",
  pg,
  async (t) => {
    const { worker, s, state, advance, time, gets } = await setup(t);
    const gen = () => worker().tick(s);
    assert.equal((await gen()).reason, "OBSERVE_AGAIN");
    assert.equal((await gen()).reason, "COOLDOWN");
    advance();
    const pair = await Promise.all([gen(), gen()]);
    const proposals = pair.filter((x) => x.intent);
    assert.equal(proposals.length, 1);
    assert.equal(gets(), 2);
    const first = proposals[0];
    assert.equal(first.authorized, false);
    assert.equal(first.intent.target, 600);
    assert.equal(first.intent.approval, null);
    const ev = {
      intent: first.intent.id,
      scope: scope(s),
      at: time(),
      batch: "new-1",
    };
    assert.equal((await gen()).reason, "RESERVED");
    assert.equal(
      (
        await worker().record(s, {
          ...ev,
          kind: "RECEIPT",
          audit: false,
          accepted: true,
        })
      ).reason,
      "EVIDENCE_MISSING",
    );
    assert.equal(
      (
        await worker().record(s, {
          ...ev,
          kind: "RECEIPT",
          audit: true,
          accepted: true,
        })
      ).reason,
      "AWAITING",
    );
    assert.equal((await gen()).reason, "AWAITING");
    const v = {
      ...ev,
      kind: "VERIFIED",
      price: 600,
      terminal: true,
      authenticated: true,
    };
    assert.equal(
      (await worker().record(s, { ...v, batch: "old" })).reason,
      "EVIDENCE_MISSING",
    );
    state.ownPrice = 600;
    assert.equal((await worker().record(s, v)).reason, "WATCH");
    advance();
    assert.equal((await gen()).reason, "NO_INDEPENDENT_DECISION");
    state.ownPrice = 550;
    advance();
    assert.equal((await gen()).reason, "OBSERVE_AGAIN");
    advance();
    const next = await gen();
    assert.notEqual(first.intent.id, next.intent.id);
    assert.equal(next.intent.target, 600);
    assert.equal(
      (
        await worker().record(s, {
          ...ev,
          kind: "UNKNOWN",
          intent: next.intent.id,
        })
      ).reason,
      "SECOND_UNKNOWN",
    );
    for (let i = 0; i < 15; i++) {
      advance();
      assert.equal((await gen()).reason, "SECOND_UNKNOWN");
    }
    assert.equal(gets(), 5);
  },
);
test(
  "target scope, old high, changed costs, manual marketplace move, approval, verification, debt, V3, HB throttle",
  pg,
  async (t) => {
    const { s, state, worker, observe, advance, gets } = await setup(t);
    for (const field of [
      { mode: "MANUAL" },
      { ownershipClear: false },
      { v3OwnerClear: false },
      { ticketCount: 1 },
      { handlers: 1 },
      { locks: 1 },
      { auditDebt: 1 },
      { history: "RECEIPTED" },
      { pendingVerification: 1 },
      { openCount: 2 },
      { policyGranted: false },
      { gateOpen: false },
      { manualApprovalRequired: true },
      { costsComplete: false },
      { buyboxFresh: false, target: 601 },
      { tariffValidated: false },
      { available: false },
      { cooldown: true },
      { unknownReservations: 1 },
    ]) {
      const before = { ...state };
      Object.assign(state, field);
      assert.equal(
        (await worker().tick({ ...s, marketplace: "HEPSIBURADA" })).reason,
        "SAFETY_HOLD",
      );
      Object.assign(state, before);
    }
    assert.equal(gets(), 0);
    assert.equal(
      (
        await worker({
          observe: async (x) => {
            const r = await observe(x);
            state.fingerprint = "newCost";
            return r;
          },
        }).tick(s)
      ).reason,
      "REVALIDATE",
    );
    advance();
    state.minimum = 610;
    assert.equal((await worker().tick(s)).reason, "NO_INDEPENDENT_DECISION");
    advance();
    state.target = 620;
    state.required = 300;
    assert.equal((await worker().tick(s)).reason, "NO_INDEPENDENT_DECISION");
    state.required = 50;
    advance();
    assert.equal((await worker().tick(s)).reason, "NO_INDEPENDENT_DECISION");
    state.target = 610;
    advance();
    assert.equal((await worker().tick(s)).reason, "OBSERVE_AGAIN");
    state.ownPrice = 820;
    state.target = 700;
    advance();
    assert.equal((await worker().tick(s)).reason, "NO_INDEPENDENT_DECISION");
    advance();
    const next = await worker().tick(s);
    assert.ok(!next.intent);
    assert.equal(next.reason, "OBSERVATION_BUDGET");
    assert.equal(
      (await worker().tick({ ...s, actionId: 43 })).reason,
      "OTHER_UNKNOWN",
    );
  },
);
test(
  "floor-only scope blocks acquisition, rank one and profit even with fresh competition",
  pg,
  async (t) => {
    const { s, state, advance, worker } = await setup(t);
    state.ownPrice = 630;
    for (const [barcode, target] of [
      ["ACQUIRE", 610],
      ["RANK_ONE", 635],
      ["PROFIT", 650],
    ]) {
      state.target = target;
      const x = { ...s, barcode };
      await worker().tick(x);
      advance();
      const pending = await worker().tick(x);
      assert.equal(pending.reason, "NO_INDEPENDENT_DECISION");
      assert.ok(!pending.intent);
      assert.equal(pending.history, "UNKNOWN");
    }
    // A new floor decision may legitimately equal the old request.
    state.historicalTarget = 650;
    state.minimum = 650;
    assert.equal((await worker().tick(s)).reason, "OBSERVE_AGAIN");
    advance();
    assert.equal((await worker().tick(s)).intent.target, 650);
    state.target = 630;
    const noChange = { ...s, barcode: "NO_CHANGE" };
    for (let i = 0; i < 6; i++) {
      assert.equal(
        (await worker().tick(noChange)).reason,
        "NO_INDEPENDENT_DECISION",
      );
      advance();
    }
    assert.equal((await worker().tick(noChange)).reason, "OBSERVATION_BUDGET");
  },
);
test(
  "real PostgreSQL preview and scoped GET detect a late 550 after verified 600, untouched SENDING",
  pg,
  async (t) => {
    const { s, state, worker, time, advance, db } = await setup(t);
    const { migrate } = require("../../src/db/migrate");
    const {
      reviewFloor,
    } = require("../../src/services/floor-reassessment.service");
    const { RepricerService } = require("../../src/services/repricer.service");
    const {
      SettingsRepository,
    } = require("../../src/repositories/settings.repository");
    const {
      ActionRepository,
    } = require("../../src/repositories/action.repository");
    await migrate("up", db);
    await db.query(`
 INSERT INTO system_settings(key,value) VALUES ('global_dry_run','false'),('global_repricer_enabled','true'),('global_max_price_change_pct','0'),('global_max_daily_decrease_pct','0'),('price_dispatch_gate_v1','{"closed":false,"tickets":[]}') ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value;
 INSERT INTO products(marketplace,barcode,product_name,my_price,min_price,buybox_price,rank,buybox_updated_at,commission_rate,is_active,on_sale,auto_update,data_complete,stock_quantity,calculated_product_cost,calculated_shipping_cost,packaging_cost,service_fee,target_profit)
 VALUES ('TRENDYOL','a','rehearsal',550,600,550,1,NOW(),10,true,true,true,true,5,450,30,5,5,50);
 UPDATE products SET desi=2;
 INSERT INTO system_settings(key,value) VALUES ('default_carrier_trendyol','"SAFE"') ON CONFLICT(key) DO UPDATE SET value=excluded.value;
 INSERT INTO shipping_costs(marketplace,carrier,desi_kg,cost_ex_vat,cost_inc_vat) VALUES ('TRENDYOL','SAFE',2,25.0,30);
 INSERT INTO cost_items(item_code,item_name,unit_cost,unit_desi) VALUES('part','fixture',225,1);
 INSERT INTO product_cost_mappings(marketplace,barcode,cost_item_code,quantity) VALUES('TRENDYOL','a','part',2);
 INSERT INTO product_settings(marketplace,barcode,mode,auto_update,strategy,minimum_profit_tl,max_single_change_pct) VALUES('TRENDYOL','a','AUTOMATIC',true,'Normal',50,0);
 INSERT INTO repricer_actions(id,marketplace,barcode,old_price,proposed_price,action,status,idempotency_key,expires_at)
 VALUES(42,'TRENDYOL','a',560,550,'FIYAT_DUSUR','SENDING','past',NOW()-INTERVAL '2 days')`);
    const repricer = new RepricerService({
      db,
      actions: new ActionRepository(db),
      settings: new SettingsRepository(db),
    });
    let listing = 550;
    const observe = async (x) =>
      reviewFloor({
        ...x,
        db,
        repricer,
        maxObservationAgeMs: 125000,
        now: time,
        readOwnListing: async (id) => ({
          ...id,
          authenticated: true,
          price: listing,
          at: time(),
        }),
      });
    const establish = async () => {
      const r = await observe(s);
      state.fingerprint = r.observation.fingerprint;
    };
    const gen = () => worker({ observe }).tick(s);
    await establish();
    assert.equal((await gen()).reason, "OBSERVE_AGAIN");
    advance();
    const first = await gen();
    assert.equal(first.intent.target, 600);
    const base = {
      intent: first.intent.id,
      scope: scope(s),
      at: time(),
      batch: "new",
    };
    assert.equal(
      (
        await worker().record(s, {
          ...base,
          kind: "RECEIPT",
          accepted: true,
          audit: true,
        })
      ).reason,
      "AWAITING",
    );
    listing = 600;
    assert.equal(
      (
        await worker().record(s, {
          ...base,
          kind: "VERIFIED",
          price: listing,
          terminal: true,
          authenticated: true,
        })
      ).reason,
      "WATCH",
    );
    await db.query("UPDATE products SET my_price=600 WHERE barcode='a'");
    state.ownPrice = 600;
    await establish();
    listing = 550;
    const late = time();
    advance();
    const event = await gen();
    assert.equal(event.reason, "REFRESH_SKU_AND_BUYBOX");
    assert.equal(event.refresh.observed, 550);
    assert.equal(event.refresh.at - late, 60000);
    // The test harness mimics a successful, scoped price and Buybox refresh.
    await db.query(
      "UPDATE products SET my_price=$1,buybox_updated_at=NOW() WHERE marketplace=$2 AND barcode=$3 AND my_price=$4",
      [
        event.refresh.observed,
        event.refresh.marketplace,
        event.refresh.barcode,
        event.refresh.previous,
      ],
    );
    state.ownPrice = 550;
    await establish();
    advance();
    assert.equal((await gen()).reason, "OBSERVE_AGAIN");
    advance();
    const second = await gen();
    assert.equal(second.intent.target, 600);
    assert.notEqual(second.intent.id, first.intent.id);
    assert.equal(second.authorized, false);
    assert.deepEqual(
      (
        await db.query(
          "select status,batch_id,verified_at from repricer_actions",
        )
      ).rows,
      [{ status: "SENDING", batch_id: null, verified_at: null }],
    );
  },
);
