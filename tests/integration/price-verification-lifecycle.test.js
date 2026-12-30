const test = require("node:test");
const assert = require("node:assert/strict");
const { migrate } = require("../../src/db/migrate");
const { createPglitePool } = require("../helpers/pglite-pool");
const { createDisposablePostgres } = require("../helpers/disposable-postgres");
const {
  ActionRepository,
} = require("../../src/repositories/action.repository");
const {
  ProductRepository,
} = require("../../src/repositories/product.repository");
const {
  SettingsRepository,
} = require("../../src/repositories/settings.repository");
const { RepricerService } = require("../../src/services/repricer.service");
const { ActionService } = require("../../src/services/action.service");
const {
  HepsiburadaActionService,
} = require("../../src/services/hepsiburada-action.service");
const { LearningService } = require("../../src/services/learning.service");
const {
  PriceDispatchGate,
} = require("../../src/services/price-dispatch-gate.service");
const { SyncService } = require("../../src/services/sync.service");
const {
  HepsiburadaUploadBackpressure,
} = require("../../src/services/hepsiburada-upload-backpressure.service");

let db,
  raw,
  actions,
  products,
  repricer,
  approval,
  gate,
  executors,
  learning,
  provider,
  posts,
  events;
const realNow = Date.now;
let transactions = Promise.resolve();
test.before(async () => {
  raw =
    process.env.ASLAMACI_HB_DATABASE === "postgres"
      ? await createDisposablePostgres()
      : await createPglitePool();
  await migrate("up", raw);
  db = raw.realPostgres
    ? raw
    : {
        query: raw.query,
        async connect() {
          const previous = transactions;
          let release;
          transactions = new Promise((resolve) => {
            release = resolve;
          });
          await previous;
          return { query: raw.query, release };
        },
      };
  if (raw.realPostgres)
    console.log(
      "VERIFICATION DB:",
      (await db.query("SELECT version() v")).rows[0].v,
    );
});
test.after(async () => raw?.end());
test.beforeEach(async () => {
  await db.query(`TRUNCATE price_war_log,products,product_settings,repricer_actions,repricer_learning RESTART IDENTITY CASCADE;
    DELETE FROM system_settings;
    DELETE FROM product_cost_mappings WHERE barcode='VERIFY' AND cost_item_code='RC';
    DELETE FROM packaging_rules WHERE id IN (80001,80002);
    DELETE FROM shipping_costs;
    INSERT INTO system_settings(key,value) VALUES('default_carrier','"VERIFY-CARRIER"');
    INSERT INTO shipping_costs(marketplace,carrier,desi_kg,cost_ex_vat,cost_inc_vat) VALUES
      ('TRENDYOL','VERIFY-CARRIER',1,118.30,141.96),('HEPSIBURADA','VERIFY-CARRIER',1,118.30,141.96);

    INSERT INTO system_settings(key,value) VALUES('global_dry_run','false'),('global_repricer_enabled','true'),
    ('global_max_price_change_pct','0'),('global_unlimited_increase','true');`);
  for (const marketplace of ["TRENDYOL", "HEPSIBURADA"]) {
    await db.query(
      `INSERT INTO products(marketplace,barcode,merchant_sku,hb_sku,product_name,my_price,list_price,min_price,
      calculated_product_cost,calculated_shipping_cost,calculated_net_profit,commission_rate,desi,packaging_cost,
      service_fee,target_profit,is_active,on_sale,approved,stock_quantity,auto_update,data_complete,buybox_price,
      second_price,third_price,rank,buybox_updated_at)
      VALUES($1,'VERIFY','VERIFY','HB-VERIFY','Isolated verification',944,944,805,448,141.96,155,17,1,25,
      13.19,40,TRUE,TRUE,TRUE,10,TRUE,TRUE,940,944,960,2,NOW())`,
      [marketplace],
    );
    await db.query(
      `INSERT INTO product_settings(marketplace,barcode,mode,strategy,auto_update,minimum_profit_tl,
      daily_action_limit,min_change_interval_minutes,price_cut_tl,max_single_change_pct,max_daily_change_pct)
      VALUES($1,'VERIFY','AUTOMATIC','Normal',TRUE,40,1000,0,0.1,0,0)`,
      [marketplace],
    );
  }
  actions = new ActionRepository(db);
  products = new ProductRepository(db);
  gate = new PriceDispatchGate(db, actions.withTransaction);
  repricer = new RepricerService({
    db,
    actions,
    settings: new SettingsRepository(db),
  });
  posts = { TRENDYOL: 0, HEPSIBURADA: 0 };
  events = [];
  provider = {};
  const audit = {
    record: async (event) => events.push(event),
    integration: async (event) => events.push(event),
  };
  for (const marketplace of Object.keys(posts)) {
    provider[marketplace] = {
      status: "PENDING",
      price: 944,
      missing: false,
      error: false,
      auditError: false,
      postError: false,
      noReceipt: false,
    };
  }
  const ty = provider.TRENDYOL;
  const trendyol = {
    getProductByBarcode: async () => {
      await ty.beforeRead?.();
      await ty.onRead?.();
      return ty.missing
        ? null
        : {
            barcode: ty.wrongIdentity ? "OTHER" : "VERIFY",
            salePrice: ty.price,
            listPrice: ty.price,
            quantity: 10,
          };
    },
    updatePrices: async () => {
      posts.TRENDYOL++;
      await ty.beforeResponse?.();
      if (ty.postError) throw new Error("mock response lost");
      return ty.noReceipt ? {} : { batchRequestId: `TY-${posts.TRENDYOL}` };
    },
    getBatchResult: async (batchId) => {
      if (ty.error) throw new Error("mock GET unavailable");
      return {
        batchRequestId: batchId,
        items:
          ty.status === "UNKNOWN"
            ? []
            : [
                {
                  requestItem: { barcode: "VERIFY" },
                  status: ty.status === "PENDING" ? "IN_PROGRESS" : ty.status,
                  failureReasons: ["mock rejected"],
                },
              ],
      };
    },
  };
  approval = new ActionService({
    db,
    dispatchGate: gate,
    actions,
    products,
    repricer,
    withTransaction: actions.withTransaction,
    trendyol,
    audit: {
      ...audit,
      record: async (event) => {
        if (ty.auditError && event.action === "PRICE_ACTION_SENT")
          throw new Error("mock audit unavailable");
        return audit.record(event);
      },
    },
  });
  const hb = provider.HEPSIBURADA;
  const hbExecutor = new HepsiburadaActionService({
    dispatchGate: gate,
    actions,
    products,
    repricer,
    withTransaction: actions.withTransaction,
    hepsiburada: {
      livePriceUpdatesEnabled: () => true,
      readListingForPrice: async () => {
        await hb.beforeRead?.();
        await hb.onRead?.();
        return hb.missing
          ? null
          : {
              merchantSku: hb.wrongIdentity ? "OTHER" : "VERIFY",
              hbSku: "HB-VERIFY",
              price: hb.price,
              availableStock: 10,
            };
      },
      submitPriceUpdate: async () => {
        posts.HEPSIBURADA++;
        await hb.beforeResponse?.();
        if (hb.postError)
          throw hb.postError instanceof Error
            ? hb.postError
            : new Error("mock response lost");
        return {
          uploadId: `HB-${posts.HEPSIBURADA}`,
          response: { status: "Accepted" },
        };
      },
      getListingUploadStatus: async () => {
        if (hb.error) throw new Error("mock GET unavailable");
        return {
          status:
            hb.status === "PENDING"
              ? "Processing"
              : hb.status === "SUCCESS"
                ? "Done"
                : hb.status,
        };
      },
    },
    audit: {
      ...audit,
      record: async (event) => {
        if (hb.auditError && event.action === "HB_PRICE_ACTION_SENT")
          throw new Error("mock audit unavailable");
        return audit.record(event);
      },
    },
  });
  executors = { TRENDYOL: approval, HEPSIBURADA: hbExecutor };
  const sync = new SyncService({ db, trendyol });
  learning = {};
  for (const marketplace of Object.keys(posts))
    learning[marketplace] = new LearningService({
      actions,
      marketplace,
      audit,
      sync: {
        verifyPriceAction: (action) =>
          marketplace === "TRENDYOL"
            ? sync.verifyPriceAction(action)
            : hbExecutor.verifyPriceAction(action),
        buybox: async () => ({ updatedBarcodes: ["VERIFY"], failed: 0 }),
      },
    });
});
async function generate(marketplace, future = false) {
  const now = realNow;
  try {
    Date.now = realNow;
    // The next ordinary validity bucket gives a NEW idempotency key for the SAME target.
    if (future) Date.now = () => now() + 16 * 60000;
    return await repricer.generate({
      barcode: "VERIFY",
      marketplace,
      source: "AUTO",
    });
  } finally {
    Date.now = realNow;
  }
}
async function floorSetup(m, price = 498.99) {
  await db.query(
    "UPDATE shipping_costs SET cost_inc_vat=47.18 WHERE marketplace=$1",
    [m],
  );
  await db.query(
    `UPDATE products SET my_price=$2,min_price=580.89,calculated_min_price=580.89,
    calculated_product_cost=300,calculated_shipping_cost=47.18,packaging_cost=25,service_fee=10,
    target_profit=80,rank=NULL,buybox_price=NULL,buybox_updated_at=NULL
    WHERE marketplace=$1`,
    [m, price],
  );
  provider[m].price = price;
}
for (const m of ["TRENDYOL", "HEPSIBURADA"]) {
  for (const revised of [1100, 960, 900]) {
    test(
      m + ": authorized 981 must not survive a minimum revision to " + revised,
      async () => {
        await db.query(
          "UPDATE products SET min_price=981 WHERE marketplace=$1",
          [m],
        );
        const {
          items: [action],
        } = await generate(m);
        assert.equal(+action.proposed_price, 981);
        await approval.approve(action.id, "old-economics");
        await db.query(
          "UPDATE products SET min_price=$2 WHERE marketplace=$1",
          [m, revised],
        );
        await assert.rejects(
          executors[m].apply(action.id, "worker"),
          (e) => /STALE_PREVIEW/.test(e.message) || e.code === "STALE_PREVIEW",
        );
        assert.equal(posts[m], 0);
      },
    );
  }
}

for (const m of ["TRENDYOL", "HEPSIBURADA"]) {
  test(
    m +
      ": own listing and exact floor suffice without competitor data, also for a cent",
    async () => {
      await floorSetup(m);
      const [v] = await repricer.preview(["VERIFY"], m, db, {
        showExecutionBlockers: true,
      });
      assert.equal(v.proposedPrice, 580.89);
      assert.equal(v.action, "MIN_FIYATA_TOPARLA");
      assert.deepEqual(v.blockedReasons, []);
      assert.ok(v.safetyChecks.ownFloor);
      await floorSetup(m, 580.88);
      assert.equal(
        (await repricer.preview(["VERIFY"], m))[0].safetyChecks.safe,
        true,
      );
      await floorSetup(m);
      const first = await submitted(m);
      assert.equal(+first.proposed_price, 580.89);
      assert.equal(first.status, "AWAITING_RESULT");
      assert.equal((await generate(m, true)).created, 0);
      assert.equal(posts[m], 1);
    },
  );
  test(
    m +
      ": missing competitor never drives a probe, decrease, MANUAL or incomplete floor",
    async () => {
      for (const price of [650, 580.89]) {
        await floorSetup(m, price);
        await db.query(
          "UPDATE products SET rank=1,second_price=900 WHERE marketplace=$1",
          [m],
        );
        const [v] = await repricer.preview(["VERIFY"], m);
        assert.equal(v.action, "KORU");
        assert.equal((await generate(m)).created, 0);
      }
      for (const set of [
        "my_price=0",
        "calculated_product_cost=NULL,data_complete=false",
        "commission_rate=0",
        "target_profit=300",
        "calculated_shipping_cost=0",
        "auto_update=false",
      ]) {
        await floorSetup(m);
        await db.query(
          "UPDATE products SET auto_update=true,commission_rate=17,data_complete=true WHERE marketplace=$1",
          [m],
        );
        await db.query("UPDATE products SET " + set + " WHERE marketplace=$1", [
          m,
        ]);
        assert.equal((await generate(m)).created, 0, set);
      }
      await db.query(
        "UPDATE products SET auto_update=true WHERE marketplace=$1",
        [m],
      );
      await db.query(
        "UPDATE product_settings SET mode='MANUAL' WHERE marketplace=$1",
        [m],
      );
      assert.equal((await generate(m)).created, 0);
      assert.equal(posts[m], 0);
    },
  );
  for (const drift of ["identity", "listing", "cost", "minimum", "policy"]) {
    test(
      m + ": isolated floor cannot submit after " + drift + " drift",
      async () => {
        await floorSetup(m);
        const x = (await generate(m)).items[0];
        await approval.approve(x.id, "isolated-test");
        if (drift === "identity") provider[m].wrongIdentity = true;
        if (drift === "listing") provider[m].price = 650;
        if (drift === "cost")
          provider[m].onRead = () =>
            db.query(
              "UPDATE products SET calculated_product_cost=420 WHERE marketplace=$1",
              [m],
            );
        if (drift === "minimum")
          await db.query(
            "UPDATE products SET min_price=625 WHERE marketplace=$1",
            [m],
          );
        if (drift === "policy")
          await db.query(
            "UPDATE product_settings SET mode='MANUAL' WHERE marketplace=$1",
            [m],
          );
        await assert.rejects(() => executors[m].apply(x.id, "isolated-test"));
        assert.equal(posts[m], 0);
      },
    );
  }
}
for (const m of ["TRENDYOL", "HEPSIBURADA"]) {
  for (const revised of [1100, 960, 900]) {
    test(
      m + ": authorized 981 must not survive a minimum revision to " + revised,
      async () => {
        await db.query(
          "UPDATE products SET min_price=981 WHERE marketplace=$1",
          [m],
        );
        const {
          items: [action],
        } = await generate(m);
        assert.equal(+action.proposed_price, 981);
        await approval.approve(action.id, "old-economics");
        await db.query(
          "UPDATE products SET min_price=$2 WHERE marketplace=$1",
          [m, revised],
        );
        await assert.rejects(
          executors[m].apply(action.id, "worker"),
          (e) => /STALE_PREVIEW/.test(e.message) || e.code === "STALE_PREVIEW",
        );
        assert.equal(posts[m], 0);
      },
    );
  }
}

for (const m of ["TRENDYOL", "HEPSIBURADA"]) {
  test(
    m +
      ": an ordinary rank-1 increase cannot become an implicit partial recovery",
    async () => {
      await db.query(
        "UPDATE products SET rank=1,buybox_price=my_price,second_price=1090 WHERE marketplace=$1",
        [m],
      );
      const {
        items: [a],
      } = await generate(m);
      assert.equal(a.action, "FIYAT_ARTIR");
      assert.ok(+a.proposed_price > 944 && +a.proposed_price < 1100);
      await approval.approve(a.id, "old-economics");
      await db.query(
        "UPDATE products SET min_price=1100 WHERE marketplace=$1",
        [m],
      );
      await assert.rejects(executors[m].apply(a.id, "worker"), /STALE_PREVIEW/);
      assert.equal(posts[m], 0);
    },
  );
  test(m + ": an unchanged approved floor is sent once", async () => {
    await db.query("UPDATE products SET min_price=981 WHERE marketplace=$1", [
      m,
    ]);
    const a = await submitted(m);
    assert.equal(+a.proposed_price, 981);
    assert.equal(posts[m], 1);
    await assert.rejects(executors[m].apply(a.id, "worker"), {
      code: "DUPLICATE_APPLY",
    });
    assert.equal(posts[m], 1);
  });
  test(
    m +
      ": a higher SKU override invalidates an earlier floor approval before GET",
    async () => {
      await db.query("UPDATE products SET min_price=981 WHERE marketplace=$1", [
        m,
      ]);
      const {
        items: [a],
      } = await generate(m);
      await approval.approve(a.id, "old-economics");
      await db.query(
        "UPDATE product_settings SET minimum_price=1100 WHERE marketplace=$1",
        [m],
      );
      let reads = 0;
      provider[m].onRead = () => {
        reads++;
      };
      await assert.rejects(executors[m].apply(a.id, "worker"), /STALE_PREVIEW/);
      assert.equal(reads, 0);
      assert.equal(posts[m], 0);
      const after = await actions.get(a.id);
      assert.equal(after.status, "APPROVED");
      assert.equal(after.sent_at, null);
      assert.equal(after.batch_id, null);
    },
  );
  test(
    m + ": an edited upward price must not use an outdated floor",
    async () => {
      await db.query("UPDATE products SET min_price=981 WHERE marketplace=$1", [
        m,
      ]);
      const {
        items: [a],
      } = await generate(m);
      await approval.editAndApprove(a.id, { proposedPrice: 990 }, "operator");
      await db.query(
        "UPDATE products SET min_price=1100,calculated_product_cost=700 WHERE marketplace=$1",
        [m],
      );
      await assert.rejects(executors[m].apply(a.id, "worker"), /STALE_PREVIEW/);
      assert.equal(posts[m], 0);
    },
  );
  test(
    m +
      ": floor revision during own listing GET cancels the already claimed increase",
    async () => {
      await db.query("UPDATE products SET min_price=981 WHERE marketplace=$1", [
        m,
      ]);
      const {
        items: [a],
      } = await generate(m);
      await approval.approve(a.id, "old-economics");
      provider[m].onRead = () =>
        db.query("UPDATE products SET min_price=1100 WHERE marketplace=$1", [
          m,
        ]);
      await assert.rejects(executors[m].apply(a.id, "worker"), {
        code: "PRICE_EVIDENCE_CHANGED",
      });
      assert.equal((await actions.get(a.id)).status, "STALE");
      assert.equal(posts[m], 0);
    },
  );
}

for (const reason of ["FAILED", "STALE"]) {
  test(
    "TY pre-dispatch " +
      reason +
      " commits only with its audit on the same client",
    async () => {
      const {
        items: [a],
      } = await generate("TRENDYOL");
      await approval.approve(a.id, "audit-test");
      const {
        AuditRepository,
      } = require("../../src/repositories/audit.repository");
      const records = new AuditRepository(db);
      let called = false;
      approval.audit.record = async (entry, client) => {
        assert.equal(entry.action, "PRICE_ACTION_" + reason);
        await records.record(entry, client);
        called = true;
        throw new Error("injected atomic write interruption");
      };
      if (reason === "FAILED") provider.TRENDYOL.missing = true;
      else provider.TRENDYOL.price = 999;
      await assert.rejects(
        approval.apply(a.id, "isolated-test"),
        /injected atomic/,
      );
      assert.equal(called, true);
      const state = await actions.get(a.id);
      assert.equal(state.status, "SENDING");
      assert.equal(state.sent_at, null);
      assert.equal(state.batch_id, null);
      assert.equal(posts.TRENDYOL, 0);
      const audit = await db.query(
        "SELECT id FROM audit_logs WHERE entity_type='repricer_action' AND entity_id=$1 AND action=$2",
        [String(a.id), "PRICE_ACTION_" + reason],
      );
      assert.equal(audit.rows.length, 0);
      await assert.rejects(approval.apply(a.id, "no-replay"));
      assert.equal(posts.TRENDYOL, 0);
    },
  );
  test(
    "TY pre-dispatch " +
      reason +
      " uses the held connection even when a second checkout would time out",
    async () => {
      const {
        items: [a],
      } = await generate("TRENDYOL");
      await approval.approve(a.id, "audit-test");
      const {
        AuditRepository,
      } = require("../../src/repositories/audit.repository");
      const records = new AuditRepository({
        query: async () => {
          throw new Error("timeout exceeded when trying to connect");
        },
      });
      approval.audit.record = records.record.bind(records);
      if (reason === "FAILED") provider.TRENDYOL.missing = true;
      else provider.TRENDYOL.price = 999;
      await assert.rejects(approval.apply(a.id, "isolated-test"), {
        code:
          reason === "FAILED"
            ? "MARKET_PRODUCT_NOT_FOUND"
            : "MARKET_PRICE_MISMATCH",
      });
      assert.equal((await actions.get(a.id)).status, reason);
      const audit = await db.query(
        "SELECT id FROM audit_logs WHERE entity_type='repricer_action' AND entity_id=$1 AND action=$2",
        [String(a.id), "PRICE_ACTION_" + reason],
      );
      assert.equal(audit.rows.length, 1);
      await db.query("DELETE FROM audit_logs WHERE id=$1", [audit.rows[0].id]);
      assert.equal(posts.TRENDYOL, 0);
    },
  );
}

async function submitted(marketplace, age = 61) {
  const generated = await generate(marketplace);
  assert.equal(generated.created, 1, JSON.stringify(generated));
  const action = generated.items[0];
  await approval.approve(action.id, "isolated-test");
  await executors[marketplace].apply(action.id, "isolated-test");
  await db.query(
    "UPDATE repricer_actions SET sent_at=NOW()-($2::text||' minutes')::interval WHERE id=$1",
    [action.id, String(age)],
  );
  return actions.get(action.id);
}
for (const marketplace of ["HEPSIBURADA", "TRENDYOL"]) {
  for (const age of [61, 180])
    test(`${marketplace}: Processing ${age}m blocks a new key/target and late completion verifies original`, async () => {
      const first = await submitted(marketplace, age);
      await db.query("UPDATE products SET rank=1 WHERE marketplace=$1", [
        marketplace,
      ]);
      const summary = await learning[marketplace].checkOutcomes(60);
      const state = await actions.get(first.id);
      const next = await generate(marketplace, true);
      if (next.created) {
        await approval.approve(next.items[0].id, "isolated-test");
        await executors[marketplace].apply(next.items[0].id, "isolated-test");
      }
      console.log(
        JSON.stringify({
          marketplace,
          age,
          firstId: first.id,
          status: state.status,
          openId: (await actions.findOpen("VERIFY", db, null, marketplace))?.id,
          nextCreated: next.created,
          mockPosts: posts[marketplace],
          summary,
        }),
      );
      assert.equal(state.status, "AWAITING_RESULT");
      assert.equal(next.created, 0);
      assert.equal(posts[marketplace], 1);
      assert.equal(summary.processed, 0); // Buybox win cannot verify application.
      assert.equal(
        (await actions.findOpen("VERIFY", db, null, marketplace)).id,
        first.id,
      );
      assert.match(state.verification_error, /RECONCILIATION_REQUIRED/);
      // A different target/new key action inserted by a separate worker cannot POST either.
      const second = await actions.create({
        ...first,
        status: "APPROVED",
        proposed_price: Number(first.proposed_price) - 1,
        idempotency_key: `new-key-${marketplace}-${age}`,
        expires_at: new Date(Date.now() + 60000),
      });
      await assert.rejects(
        executors[marketplace].apply(second.id, "isolated-test"),
        (e) => e.code === "OPEN_ACTION_EXISTS",
      );
      assert.equal(posts[marketplace], 1);
      provider[marketplace].status = "SUCCESS";
      provider[marketplace].price = Number(first.proposed_price);
      await learning[marketplace].verifyPendingActions(first.id);
      assert.equal((await actions.get(first.id)).status, "SUCCESS");
      assert.ok((await actions.get(first.id)).verified_at);
      assert.equal((await actions.get(second.id)).status, "APPROVED");
      assert.equal(posts[marketplace], 1);
    });
  for (const kind of ["UNKNOWN", "missing", "mismatch", "error"])
    test(`${marketplace}: ${kind} stays open with receipt at 180m`, async () => {
      const first = await submitted(marketplace, 180);
      if (kind === "UNKNOWN") provider[marketplace].status = "UNKNOWN";
      else {
        provider[marketplace].status = "SUCCESS";
        if (kind === "missing" || kind === "error")
          provider[marketplace][kind] = true;
      }
      await learning[marketplace].verifyPendingActions();
      const saved = await actions.get(first.id);
      assert.equal(saved.status, "AWAITING_RESULT");
      assert.equal(saved.batch_id, first.batch_id);
      assert.deepEqual(
        saved.api_response.submission,
        first.api_response.submission,
      );
      assert.equal(posts[marketplace], 1);
      assert.equal(
        (await actions.findOpen("VERIFY", db, null, marketplace)).id,
        first.id,
      );
    });
  test(`${marketplace}: definitive provider rejection closes with evidence`, async () => {
    const first = await submitted(marketplace);
    provider[marketplace].status = "FAILED";
    await learning[marketplace].verifyPendingActions();
    const saved = await actions.get(first.id);
    assert.equal(saved.status, "FAILED");
    assert.ok(saved.api_response.verification.batch);
    assert.equal(saved.batch_id, first.batch_id);
    assert.equal(
      await actions.findOpen("VERIFY", db, null, marketplace),
      undefined,
    );
  });
  for (const rank of [1, 2])
    test(`${marketplace}: verified application and 60m Buybox rank ${rank} are separate`, async () => {
      const first = await submitted(marketplace);
      provider[marketplace].status = "SUCCESS";
      provider[marketplace].price = Number(first.proposed_price);
      await db.query("UPDATE products SET rank=$2 WHERE marketplace=$1", [
        marketplace,
        rank,
      ]);
      const result = await learning[marketplace].checkOutcomes(60);
      assert.equal(result.processed, 1);
      const saved = await actions.get(first.id);
      assert.equal(saved.status, "SUCCESS");
      assert.ok(saved.verified_at);
      const outcomes = (
        await db.query(
          "SELECT result FROM price_change_outcomes WHERE action_id=$1",
          [first.id],
        )
      ).rows;
      assert.equal(
        outcomes[0].result,
        rank === 1 ? "BUYBOX_WON" : "TARGET_RANK_MISSED",
      );
    });
  test(`${marketplace}: accepted upload survives audit failure, timeout and eventual verification`, async () => {
    provider[marketplace].auditError = true;
    const first = await submitted(marketplace);
    assert.equal(first.status, "AWAITING_RESULT");
    assert.equal(first.api_response.auditPending, true);
    await learning[marketplace].verifyPendingActions();
    assert.equal((await actions.get(first.id)).api_response.auditPending, true);
    provider[marketplace].status = "SUCCESS";
    provider[marketplace].price = Number(first.proposed_price);
    await learning[marketplace].verifyPendingActions();
    assert.equal((await actions.get(first.id)).status, "SUCCESS");
    assert.equal((await actions.get(first.id)).api_response.auditPending, true);
    assert.equal(posts[marketplace], 1);
  });
  test(`${marketplace}: two verifier connections confirm once and stale failure cannot overwrite`, async () => {
    const first = await submitted(marketplace);
    provider[marketplace].status = "SUCCESS";
    provider[marketplace].price = Number(first.proposed_price);
    await Promise.all([
      learning[marketplace].verifyPendingActions(),
      learning[marketplace].verifyPendingActions(),
    ]);
    assert.equal((await actions.get(first.id)).status, "SUCCESS");
    assert.equal(
      (
        await db.query(
          "SELECT count(*)::int n FROM price_war_log WHERE marketplace=$1 AND barcode='VERIFY'",
          [marketplace],
        )
      ).rows[0].n,
      1,
    );
    await actions.markVerificationFailed(
      first.id,
      "stale failure",
      { status: "FAILED" },
      first.batch_id,
    );
    assert.equal((await actions.get(first.id)).status, "SUCCESS");
  });
  test(`${marketplace}: old SENDING is excluded from verification and outcome jobs`, async () => {
    const generated = await generate(marketplace);
    const first = generated.items[0];
    await actions.updateStatus(first.id, "SENDING");
    await db.query(
      "UPDATE repricer_actions SET sent_at=NOW()-INTERVAL '3 days' WHERE id=$1",
      [first.id],
    );
    await learning[marketplace].checkOutcomes(60);
    assert.equal((await actions.get(first.id)).status, "SENDING");
    assert.equal(posts[marketplace], 0);
  });
}

for (const marketplace of ["HEPSIBURADA", "TRENDYOL"]) {
  test(`${marketplace}: two workers cannot resend the same action`, async () => {
    const first = (await generate(marketplace)).items[0];
    await approval.approve(first.id, "isolated-test");
    const results = await Promise.allSettled([
      executors[marketplace].apply(first.id, "worker-one"),
      executors[marketplace].apply(first.id, "worker-two"),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(posts[marketplace], 1);
    assert.equal((await actions.get(first.id)).status, "AWAITING_RESULT");
  });
  test(`${marketplace}: concurrent workers see existing SKU barrier for same and different targets`, async () => {
    const first = await submitted(marketplace);
    const generated = await Promise.all([
      generate(marketplace, true),
      generate(marketplace),
    ]);
    assert.ok(generated.every((g) => g.created === 0));
    const candidates = await Promise.all(
      [0, 1].map((delta) =>
        actions.create({
          ...first,
          status: "APPROVED",
          proposed_price: Number(first.proposed_price) - delta,
          idempotency_key: `worker-${marketplace}-${delta}`,
          expires_at: new Date(Date.now() + 60000),
        }),
      ),
    );
    const attempts = await Promise.allSettled(
      candidates.map((a) => executors[marketplace].apply(a.id, "worker")),
    );
    assert.ok(
      attempts.every(
        (r) =>
          r.status === "rejected" && r.reason.code === "OPEN_ACTION_EXISTS",
      ),
    );
    assert.equal(posts[marketplace], 1);
  });
  test(`${marketplace}: concurrent 60m outcome checks do not duplicate learning`, async () => {
    const first = await submitted(marketplace);
    provider[marketplace].status = "SUCCESS";
    provider[marketplace].price = Number(first.proposed_price);
    await learning[marketplace].verifyPendingActions();
    await Promise.all([
      learning[marketplace].checkOutcomes(60),
      learning[marketplace].checkOutcomes(60),
    ]);
    const rows = (
      await db.query("SELECT * FROM price_change_outcomes WHERE action_id=$1", [
        first.id,
      ])
    ).rows;
    assert.equal(rows.length, 1);
    const learned = (
      await db.query(
        "SELECT failed_attempts FROM repricer_learning WHERE marketplace=$1 AND barcode='VERIFY'",
        [marketplace],
      )
    ).rows[0];
    assert.equal(learned.failed_attempts, 1);
    assert.equal((await actions.get(first.id)).status, "SUCCESS");
  });
  test(`${marketplace}: stale batch observations cannot confirm, fail or annotate another receipt`, async () => {
    const first = await submitted(marketplace);
    assert.equal(
      await actions.markVerificationFailed(
        first.id,
        "wrong batch",
        {},
        "STALE-BATCH",
      ),
      null,
    );
    assert.equal(
      await actions.recordVerificationPending(
        first.id,
        { status: "PENDING", error: "wrong batch" },
        "STALE-BATCH",
      ),
      null,
    );
    await assert.rejects(
      actions.confirmApplied(first.id, {
        marketProduct: { salePrice: first.proposed_price },
        expectedBatchId: "STALE-BATCH",
      }),
    );
    assert.equal((await actions.get(first.id)).status, "AWAITING_RESULT");
    assert.equal((await actions.get(first.id)).batch_id, first.batch_id);
  });
  test(`${marketplace}: overdue warning is durable and does not spam each poll`, async () => {
    const first = await submitted(marketplace);
    await learning[marketplace].verifyPendingActions();
    await learning[marketplace].verifyPendingActions();
    assert.equal(
      events.filter(
        (e) => e.operation === "PRICE_VERIFICATION_RECONCILIATION_REQUIRED",
      ).length,
      1,
    );
    const saved = await actions.get(first.id);
    assert.ok(saved.batch_checked_at);
    assert.match(saved.verification_error, /RECONCILIATION_REQUIRED/);
    assert.equal(saved.sent_at.getTime(), first.sent_at.getTime());
    assert.deepEqual(
      saved.api_response.dispatchReceipt,
      first.api_response.dispatchReceipt,
    );
  });
}
for (const kind of ["postError", "noReceipt"])
  test(`TRENDYOL: ${kind} remains SENDING through automatic job error handling`, async () => {
    const { createContainer } = require("../../src/container");
    const callbacks = new Map();
    provider.TRENDYOL[kind] = true;
    createContainer({
      db,
      actions,
      products,
      repricer,
      actionService: approval,
      trendyol: approval.trendyol,
      hepsiburadaActionService: executors.HEPSIBURADA,
      hepsiburada: executors.HEPSIBURADA.hepsiburada,
      learning: learning.TRENDYOL,
      hepsiburadaLearning: learning.HEPSIBURADA,
      jobService: {
        register: (name, callback) => callbacks.set(name, callback),
      },
    });
    const result = await callbacks.get("run-auto-repricer")();
    assert.equal(result.failed, 1);
    const first = (
      await db.query(
        "SELECT * FROM repricer_actions WHERE marketplace='TRENDYOL'",
      )
    ).rows[0];
    assert.equal(first.status, "SENDING");
    assert.equal(first.api_response.dispatch.outcome, "UNKNOWN");
    await callbacks.get("run-auto-repricer")();
    assert.equal((await actions.get(first.id)).status, "SENDING");
    assert.equal(posts.TRENDYOL, 1);
  });

test("real PostgreSQL exposes independent sessions and verification respects a held row lock", async (t) => {
  if (!raw.realPostgres)
    return t.diagnostic(
      "PGlite functional run only; multi-session evidence is in test:verification:postgres",
    );
  const first = await submitted("TRENDYOL");
  const one = await db.connect(),
    two = await db.connect();
  try {
    const pidOne = (await one.query("SELECT pg_backend_pid() pid")).rows[0].pid;
    const pidTwo = (await two.query("SELECT pg_backend_pid() pid")).rows[0].pid;
    assert.notEqual(pidOne, pidTwo);
    await one.query("BEGIN");
    await one.query("SELECT id FROM repricer_actions WHERE id=$1 FOR UPDATE", [
      first.id,
    ]);
    await two.query("BEGIN");
    await two.query("SET LOCAL lock_timeout='100ms'");
    await assert.rejects(
      two.query("SELECT id FROM repricer_actions WHERE id=$1 FOR UPDATE", [
        first.id,
      ]),
      (e) => e.code === "55P03",
    );
    console.log(
      JSON.stringify({
        realPostgres: true,
        independentPids: [pidOne, pidTwo],
        rowLockConflict: "55P03",
        actionId: first.id,
      }),
    );
  } finally {
    await one.query("ROLLBACK");
    await two.query("ROLLBACK");
    one.release();
    two.release();
  }
  await learning.TRENDYOL.verifyPendingActions();
  assert.equal((await actions.get(first.id)).status, "AWAITING_RESULT");
});

for (const marketplace of ["HEPSIBURADA", "TRENDYOL"]) {
  test(`${marketplace}: Buybox LOST is learning failure, price application stays SUCCESS`, async () => {
    const first = await submitted(marketplace);
    await db.query("UPDATE repricer_actions SET rank_before=1 WHERE id=$1", [
      first.id,
    ]);
    provider[marketplace].status = "SUCCESS";
    provider[marketplace].price = Number(first.proposed_price);
    await learning[marketplace].checkOutcomes(60);
    const outcome = (
      await db.query(
        "SELECT result FROM price_change_outcomes WHERE action_id=$1",
        [first.id],
      )
    ).rows[0];
    assert.equal(outcome.result, "BUYBOX_LOST");
    assert.equal((await actions.get(first.id)).status, "SUCCESS");
  });
  test(`${marketplace}: recent pending stays open without overdue warning`, async () => {
    const first = await submitted(marketplace, 5);
    await learning[marketplace].verifyPendingActions();
    const saved = await actions.get(first.id);
    assert.equal(saved.status, "AWAITING_RESULT");
    assert.equal(saved.verification_error, null);
    assert.equal(events.filter((e) => e.level === "WARN").length, 0);
  });
}

test("overdue unresolved actions rotate rather than starve newer verification receipts", async () => {
  const first = await submitted("TRENDYOL", 180);
  const second = await actions.create({
    ...first,
    barcode: "NEXT",
    idempotency_key: "next-receipt",
  });
  await actions.updateStatus(second.id, "AWAITING_RESULT", {
    batchId: "NEXT-BATCH",
  });
  assert.equal(
    (await actions.pendingVerifications(1, null, "TRENDYOL"))[0].id,
    first.id,
  );
  await actions.recordVerificationPending(
    first.id,
    { status: "PENDING" },
    first.batch_id,
  );
  assert.equal(
    (await actions.pendingVerifications(1, null, "TRENDYOL"))[0].id,
    second.id,
  );
});

test("HEPSIBURADA: another merchantSku on the same hbSku is not proof of applied price", async () => {
  const first = await submitted("HEPSIBURADA");
  provider.HEPSIBURADA.status = "SUCCESS";
  provider.HEPSIBURADA.price = Number(first.proposed_price);
  provider.HEPSIBURADA.wrongIdentity = true;
  await learning.HEPSIBURADA.verifyPendingActions();
  const saved = await actions.get(first.id);
  console.log(
    JSON.stringify({
      marketplace: "HEPSIBURADA",
      identity: "OTHER merchantSku / same hbSku",
      state: saved.status,
      verified: Boolean(saved.verified_at),
      mockPosts: posts.HEPSIBURADA,
    }),
  );
  assert.equal(saved.status, "AWAITING_RESULT");
  assert.equal(saved.verified_at, null);
  provider.HEPSIBURADA.wrongIdentity = false;
  await learning.HEPSIBURADA.verifyPendingActions();
  assert.equal((await actions.get(first.id)).status, "SUCCESS");
});

for (const marketplace of ["HEPSIBURADA", "TRENDYOL"]) {
  for (const operation of ["approve", "reject"])
    test(`${marketplace}: stale ${operation} snapshot cannot reopen/close a dispatched action`, async () => {
      const first = (await generate(marketplace)).items[0];
      if (operation === "reject")
        await approval.approve(first.id, "isolated-test");
      const get = actions.get.bind(actions);
      let once = true;
      actions.get = async (...args) => {
        const snapshot = await get(...args);
        if (once && String(args[0]) === String(first.id)) {
          once = false;
          if (operation === "approve")
            await actions.updateStatus(first.id, "APPROVED");
          await executors[marketplace].apply(first.id, "other-worker");
        }
        return snapshot;
      };
      await assert.rejects(
        approval[operation](first.id, "stale-worker"),
        (e) => e.code === "INVALID_ACTION_STATE",
      );
      assert.equal((await get(first.id)).status, "AWAITING_RESULT");
      assert.equal(posts[marketplace], 1);
    });
}

test("job failure compare-and-set cannot overwrite a newer dispatch state", async () => {
  const first = await submitted("TRENDYOL");
  const update = await actions.updateStatus(first.id, "FAILED", {
    expectedStatus: "APPROVED",
    error: "stale worker",
  });
  assert.equal(update, undefined);
  assert.equal((await actions.get(first.id)).status, "AWAITING_RESULT");
});

function barrier() {
  let resolve;
  const ready = new Promise((done) => {
    resolve = done;
  });
  return { ready, resolve };
}

for (const marketplace of ["TRENDYOL", "HEPSIBURADA"]) {
  test(`${marketplace}: gate closure during final provider GET preserves human approval`, async () => {
    const action = (await generate(marketplace)).items[0];
    await approval.approve(action.id, "human");
    const approved = await actions.get(action.id);
    const entered = barrier(),
      release = barrier();
    provider[marketplace].beforeRead = async () => {
      entered.resolve();
      await release.ready;
    };
    const applying = executors[marketplace].apply(action.id, "system");
    const rejection = assert.rejects(applying, {
      code: "PRICE_DISPATCH_PAUSED",
    });
    await entered.ready;
    const otherWorker = new PriceDispatchGate(db, actions.withTransaction);
    const closed = await otherWorker.setClosed(true);
    assert.equal(closed.quiescent, false);
    assert.equal(closed.tickets[0].phase, "preparing");
    release.resolve();
    await rejection;
    assert.equal((await otherWorker.status()).quiescent, true);
    const saved = await actions.get(action.id);
    assert.equal(saved.status, "APPROVED");
    assert.equal(saved.approved_by, approved.approved_by);
    assert.deepEqual(saved.approved_at, approved.approved_at);
    assert.equal(posts[marketplace], 0);
  });

  test(`${marketplace}: close while POST runs drains receipt and permits verification while closed`, async () => {
    const action = (await generate(marketplace)).items[0];
    await approval.approve(action.id, "human");
    const entered = barrier(),
      release = barrier();
    provider[marketplace].beforeResponse = async () => {
      entered.resolve();
      await release.ready;
    };
    const applying = executors[marketplace].apply(action.id, "human");
    await entered.ready;
    const otherWorker = new PriceDispatchGate(db, actions.withTransaction);
    const closed = await otherWorker.setClosed(true);
    assert.equal(closed.quiescent, false);
    assert.equal(closed.tickets[0].phase, "authorized");
    await assert.rejects(executors[marketplace].apply(action.id, "other"), {
      code: "PRICE_DISPATCH_PAUSED",
    });
    await assert.rejects(otherWorker.setClosed(false));
    release.resolve();
    await applying;
    assert.equal((await otherWorker.status()).quiescent, true);
    const sent = await actions.get(action.id);
    assert.equal(sent.status, "AWAITING_RESULT");
    assert.equal(sent.api_response.dispatchReceipt.outcome, "ACCEPTED");
    provider[marketplace].price = Number(sent.proposed_price);
    provider[marketplace].status = "SUCCESS";
    await learning[marketplace].verifyPendingActions();
    assert.equal((await actions.get(action.id)).status, "SUCCESS");
    await otherWorker.setClosed(false);
    await assert.rejects(executors[marketplace].apply(action.id, "human"), {
      code: "DUPLICATE_APPLY",
    });
    assert.equal(posts[marketplace], 1);
  });

  test(`${marketplace}: accepted provider with unavailable receipt persistence leaves durable review ticket`, async () => {
    const action = (await generate(marketplace)).items[0];
    await approval.approve(action.id, "human");
    actions[
      marketplace === "TRENDYOL"
        ? "recordTrendyolSubmission"
        : "recordHbSubmission"
    ] = async () => {
      throw new Error("receipt unavailable");
    };
    await assert.rejects(executors[marketplace].apply(action.id, "human"), {
      code:
        marketplace === "TRENDYOL"
          ? "TY_SUBMISSION_PERSISTENCE_UNCERTAIN"
          : "HB_SUBMISSION_PERSISTENCE_UNCERTAIN",
    });
    const closed = await gate.setClosed(true);
    assert.equal(closed.quiescent, false);
    assert.equal(closed.tickets[0].phase, "requires_reconciliation");
    assert.equal((await actions.get(action.id)).status, "SENDING");
    assert.equal(posts[marketplace], 1);
    await assert.rejects(gate.setClosed(false));
  });
}

test("closed gate rejects HTTP apply and manual price jobs while scheduler verification and stock/order/supplier jobs remain available", async () => {
  const express = require("express");
  const request = require("supertest");
  const { createContainer } = require("../../src/container");
  const { repricerRoutes } = require("../../src/routes/repricer.routes");
  const { systemRoutes } = require("../../src/routes/system.routes");
  const {
    PriceDispatchGate,
  } = require("../../src/services/price-dispatch-gate.service");
  const { JobService } = require("../../src/services/job.service");
  const container = createContainer({
    db,
    withTransaction: actions.withTransaction,
    actions,
    products,
    repricer,
    actionService: approval,
    hepsiburadaActionService: executors.HEPSIBURADA,
    hepsiburada: executors.HEPSIBURADA.hepsiburada,
    trendyol: approval.trendyol,
    learning: learning.TRENDYOL,
    hepsiburadaLearning: learning.HEPSIBURADA,
  });
  const received = await submitted("HEPSIBURADA");
  provider.HEPSIBURADA.price = Number(received.proposed_price);
  provider.HEPSIBURADA.status = "SUCCESS";
  const action = (await generate("TRENDYOL")).items[0];
  await approval.approve(action.id, "human");
  await gate.setClosed(true);
  const app = express();
  app.use((req, res, next) => {
    req.user = { username: "human" };
    next();
  });
  app.use(express.json(), repricerRoutes(container), systemRoutes(container));
  app.use((error, req, res, next) => {
    void next;
    res.status(error.status ?? 500).json({ code: error.code });
  });
  const manualApply = await request(app)
    .post(`/actions/${action.id}/apply`)
    .expect(503);
  assert.equal(manualApply.body.code, "PRICE_DISPATCH_PAUSED");
  for (const marketplace of ["TRENDYOL", "HEPSIBURADA"]) {
    const auto = await request(app)
      .post("/repricer/run-auto")
      .send({ marketplace })
      .expect(503);
    assert.equal(auto.body.code, "PRICE_DISPATCH_PAUSED");
  }
  for (const name of ["run-auto-repricer", "run-auto-hepsiburada-repricer"]) {
    const manual = await request(app).post(`/jobs/${name}/run`).expect(503);
    assert.equal(manual.body.code, "PRICE_DISPATCH_PAUSED");
    const scheduler = await container.jobService.handlers[name]();
    assert.equal(scheduler.metadata.priceDispatchPaused, true);
  }
  assert.equal((await actions.get(received.id)).status, "SUCCESS");
  assert.equal(posts.TRENDYOL, 0);
  assert.equal(posts.HEPSIBURADA, 1);
  assert.equal((await actions.get(action.id)).status, "APPROVED");

  if (!raw.realPostgres) return;
  const unrelated = new JobService({
    db,
    dispatchGate: new PriceDispatchGate(db, actions.withTransaction),
    repository: container.jobs,
  });
  for (const name of ["sync-orders", "sync-stock", "sync-supplier"]) {
    unrelated.register(name, async () => ({ processed: 1 }));
    assert.equal(
      (await unrelated.run(name, { source: "web" })).status,
      "SUCCESS",
    );
  }
});

test("a container's live provider transports refuse calls without an executor permit", async () => {
  const { createContainer } = require("../../src/container");
  const container = createContainer({
    db,
    withTransaction: actions.withTransaction,
  });
  const ty = container.actionService.trendyol;
  const hb = container.hepsiburadaActionService.hepsiburada;
  ty.request = () => assert.fail("Trendyol transport called without a permit");
  hb.request = () => assert.fail("HB transport called without a permit");
  hb.assertLivePriceUpdateAllowed = () => {};
  await assert.rejects(ty.updatePrices([], { dryRun: false }), {
    code: "PRICE_DISPATCH_PAUSED",
  });
  await assert.rejects(hb.postListingUpload("price", []), {
    code: "PRICE_DISPATCH_PAUSED",
  });
});

for (const mode of ["graceful", "deadline", "SIGKILL"]) {
  test(
    `real process shutdown ${mode} keeps receipt or durable UNKNOWN barrier`,
    { skip: process.env.ASLAMACI_HB_DATABASE !== "postgres", timeout: 12000 },
    async (t) => {
      const { spawn } = require("node:child_process");
      const { once } = require("node:events");
      const action = (await generate("TRENDYOL")).items[0];
      await approval.approve(action.id, "human");
      const database = (await db.query("SELECT current_database() AS name"))
        .rows[0].name;
      const source = `
      const { once } = require("node:events");
      const { Pool } = require("pg");
      const { ActionRepository } = require("./src/repositories/action.repository");
      const { PriceDispatchGate } = require("./src/services/price-dispatch-gate.service");
      const { createShutdown } = require("./src/services/shutdown");
      const db = new Pool({ host: process.env.ASLAMACI_DISPOSABLE_PG_ROOT,
        port: Number(process.env.ASLAMACI_DISPOSABLE_PG_PORT), user: "pilot_test",
        database: process.env.PROBE_DATABASE });
      const actions = new ActionRepository(db);
      const gate = new PriceDispatchGate(db, actions.withTransaction);
      const server = require("node:http").createServer();
      server.listen(0, "127.0.0.1");
      const shutdown = createShutdown({server, pool: db, jobService: {stopScheduler(){}},
        dispatchGate: gate, timeoutMs: Number(process.env.PROBE_DEADLINE)});
      process.on("SIGTERM", () => {
        void shutdown("SIGTERM");
        process.send("draining");
      });
      void gate.run(process.env.PROBE_ACTION, "TRENDYOL", async (dispatch) => {
        await actions.updateStatus(process.env.PROBE_ACTION, "SENDING");
        await dispatch(async () => {
          const response = once(process, "message");
          process.send("post-started");
          await response;
        });
        await actions.withTransaction((client) => actions.recordTrendyolSubmission(
          process.env.PROBE_ACTION, "mock-receipt", "human",
          {dispatchReceipt: {outcome: "ACCEPTED"}}, client));
      });
    `;
      const child = spawn(process.execPath, ["-e", source], {
        env: {
          ...process.env,
          PROBE_DATABASE: database,
          PROBE_ACTION: String(action.id),
          PROBE_DEADLINE: mode === "deadline" ? "1000" : "8000",
        },
        stdio: ["ignore", "ignore", "inherit", "ipc"],
      });
      t.after(() => {
        if (child.exitCode === null && child.signalCode === null)
          child.kill("SIGKILL");
      });
      const exited = once(child, "exit");
      assert.equal((await once(child, "message"))[0], "post-started");
      const closed = await gate.setClosed(true);
      assert.equal(closed.quiescent, false);
      if (mode === "SIGKILL") {
        child.kill("SIGKILL");
        assert.deepEqual(await exited, [null, "SIGKILL"]);
      } else {
        const message = once(child, "message");
        child.kill("SIGTERM");
        assert.equal((await message)[0], "draining");
        if (mode === "graceful") child.send("mock-provider-accepted");
        assert.deepEqual(await exited, [mode === "deadline" ? 1 : 0, null]);
      }
      const saved = await actions.get(action.id);
      if (mode !== "graceful") {
        assert.equal(saved.status, "SENDING");
        assert.equal((await gate.status()).quiescent, false);
        await assert.rejects(gate.setClosed(false));
        const [ticket] = closed.tickets;
        await gate.retireStoppedWorkerTicket(ticket.id, ticket.owner);
        await gate.setClosed(false);
        await assert.rejects(approval.apply(action.id, "human"), {
          code: "DUPLICATE_APPLY",
        });
      } else {
        assert.equal(saved.status, "AWAITING_RESULT");
        assert.equal(saved.batch_id, "mock-receipt");
        assert.equal((await gate.status()).quiescent, true);
      }
    },
  );
}

test("HB 429 lets the provider call drain while the SKU remains blocked after reopening", async () => {
  const marketplace = "HEPSIBURADA";
  const action = (await generate(marketplace)).items[0];
  await approval.approve(action.id, "human");
  provider[marketplace].postError = Object.assign(new Error("HTTP 429"), {
    status: 429,
    code: "HTTP_429",
    retryAfterMs: 2500,
  });
  await assert.rejects(executors[marketplace].apply(action.id, "human"), {
    status: 429,
    code: "HB_SUBMISSION_OUTCOME_UNKNOWN",
    retryAfterMs: 2500,
  });
  assert.equal((await gate.setClosed(true)).quiescent, true);
  assert.equal(
    (await actions.get(action.id)).api_response.dispatch.code,
    "HTTP_429",
  );
  await gate.setClosed(false);
  await assert.rejects(executors[marketplace].apply(action.id, "human"), {
    code: "DUPLICATE_APPLY",
  });
  assert.equal(posts[marketplace], 1);
});

test("loss of the final gate transaction after POST starts waits for receipt and retains the ticket", async () => {
  const action = (await generate("TRENDYOL")).items[0];
  await approval.approve(action.id, "human");
  let transactionCount = 0;
  const worker = new PriceDispatchGate(db, (work) =>
    actions.withTransaction(async (client) => {
      const current = ++transactionCount;
      const value = await work(client);
      if (current === 2) throw new Error("simulated gate transaction rollback");
      return value;
    }),
  );
  approval.dispatchGate = worker;
  const entered = barrier(),
    unblock = barrier();
  provider.TRENDYOL.beforeResponse = async () => {
    entered.resolve();
    await unblock.ready;
  };
  const applying = approval.apply(action.id, "human");
  await entered.ready;
  const closed = await gate.setClosed(true);
  assert.equal(closed.quiescent, false);
  assert.equal(closed.tickets[0].phase, "preparing");
  unblock.resolve();
  await applying;
  assert.equal((await actions.get(action.id)).status, "AWAITING_RESULT");
  assert.equal(
    (await gate.status()).tickets[0].phase,
    "requires_reconciliation",
  );
  assert.equal(posts.TRENDYOL, 1);
});

async function capacityFixture(count) {
  const generated = await generate("HEPSIBURADA");
  const action = generated.items[0];
  await approval.approve(action.id, "human");
  const entries = await Promise.all(
    Array.from({ length: count }, (_, i) =>
      actions.create({
        ...action,
        barcode: `OTHER-${i}`,
        idempotency_key: `capacity-fixture-${i}`,
        status: "APPROVED",
      }),
    ),
  );
  return { action, entries };
}

async function registerFixtureReceipt(row, uploadId, scope) {
  return actions.updateStatus(row.id, "AWAITING_RESULT", {
    batchId: uploadId,
    apiResponse: {
      ...(scope ? { hbUploadScope: scope } : {}),
      dispatchReceipt: { uploadId },
    },
  });
}

test("HB capacity defers sixth action without a POST; terminal poll frees only provider capacity", async () => {
  const { action, entries } = await capacityFixture(6);
  const legacyUnknown = entries.pop();
  await actions.updateStatus(legacyUnknown.id, "SENDING", {
    apiResponse: { dispatch: { outcome: "UNKNOWN" } },
  });
  const executor = executors.HEPSIBURADA;
  const backpressure = new HepsiburadaUploadBackpressure(
    actions.withTransaction,
    "test:merchant",
  );
  executor.uploadBackpressure = backpressure;
  const receipts = await Promise.all(
    entries.map((row, i) => registerFixtureReceipt(row, `receipt-${i}`)),
  );
  const before = await actions.get(action.id);
  await assert.rejects(executor.apply(action.id, "human"), {
    code: "HB_UPLOAD_CAPACITY_DEFERRED",
    details: {
      limit: 5,
      occupied: 5,
      pendingUploads: 5,
      unreconciledReservations: 0,
      unknownReservations: 0,
      cooldownMs: 0,
    },
  });
  const deferred = await actions.get(action.id);
  assert.equal(deferred.status, "APPROVED");
  assert.equal(deferred.approved_at.getTime(), before.approved_at.getTime());
  assert.equal(deferred.sent_at, null);
  assert.equal(posts.HEPSIBURADA, 0);
  assert.deepEqual((await gate.status()).tickets, []);

  let polls = 0;
  const last = receipts.at(-1);
  const read = async () => {
    polls++;
    return { id: last.batch_id, status: "Done" };
  };
  await Promise.all([
    backpressure.poll(last, read),
    backpressure.poll(last, read),
  ]);
  assert.equal((await backpressure.poll(last, read)).status, "DONE");
  assert.equal(polls, 1);
  assert.equal((await actions.get(last.id)).status, "AWAITING_RESULT");
  const sent = await executor.apply(action.id, "human");
  assert.equal(sent.status, "AWAITING_RESULT");
  assert.equal(sent.api_response.hbUploadScope, backpressure.key);
  assert.equal(posts.HEPSIBURADA, 1);
  assert.equal((await actions.get(legacyUnknown.id)).status, "SENDING");
  assert.equal(
    (await actions.get(legacyUnknown.id)).api_response.hbUploadScope,
    undefined,
  );
});

test("deferred HB approval rechecks current economics, price and expiry", async () => {
  const { action, entries } = await capacityFixture(5);
  const executor = executors.HEPSIBURADA;
  const backpressure = new HepsiburadaUploadBackpressure(
    actions.withTransaction,
    "test:merchant",
  );
  executor.uploadBackpressure = backpressure;
  const receipts = await Promise.all(
    entries.map((row, i) => registerFixtureReceipt(row, `pending-${i}`)),
  );
  await assert.rejects(executor.apply(action.id, "human"), {
    code: "HB_UPLOAD_CAPACITY_DEFERRED",
  });
  const terminal = receipts.at(-1);
  await backpressure.poll(terminal, async () => ({
    id: terminal.batch_id,
    status: "Done",
  }));
  await db.query(
    "UPDATE products SET min_price=2000 WHERE marketplace='HEPSIBURADA' AND barcode='VERIFY'",
  );
  await assert.rejects(executor.apply(action.id, "human"), {
    code: "STALE_PREVIEW",
  });
  await db.query(
    "UPDATE products SET min_price=805 WHERE marketplace='HEPSIBURADA' AND barcode='VERIFY'",
  );
  await db.query(
    "UPDATE repricer_actions SET expires_at=NOW()-interval '1 minute' WHERE id=$1",
    [action.id],
  );
  await assert.rejects(executor.apply(action.id, "human"), {
    code: "ACTION_EXPIRED",
  });
  await db.query(
    "UPDATE repricer_actions SET expires_at=NOW()+interval '1 minute' WHERE id=$1",
    [action.id],
  );
  provider.HEPSIBURADA.price = 960;
  await assert.rejects(executor.apply(action.id, "human"), {
    code: "MARKET_PRICE_MISMATCH",
  });
  assert.equal((await actions.get(action.id)).status, "STALE");
  assert.equal(posts.HEPSIBURADA, 0);
  assert.deepEqual((await gate.status()).tickets, []);
});

test(
  "real PG: concurrent workers reserve five slots and retain unknown slots across workers",
  {
    skip: process.env.ASLAMACI_HB_DATABASE !== "postgres",
  },
  async () => {
    const { entries } = await capacityFixture(6);
    const claim = async (row, merchant) => {
      const process = new HepsiburadaUploadBackpressure(
        actions.withTransaction,
        merchant,
      );
      return actions.withTransaction(async (client) => {
        await client.query(
          "SELECT id FROM repricer_actions WHERE id=$1 FOR UPDATE",
          [row.id],
        );
        await process.reserve(client);
        return actions.updateStatus(
          row.id,
          "SENDING",
          {
            apiResponse: {
              hbUploadScope: process.key,
              dispatch: { outcome: "UNKNOWN" },
            },
          },
          client,
        );
      });
    };
    const results = await Promise.allSettled(
      entries.map((row) => claim(row, "test:merchant")),
    );
    assert.equal(
      results.filter((result) => result.status === "fulfilled").length,
      5,
    );
    const waitingIndex = results.findIndex(
      (result) => result.status === "rejected",
    );
    assert.equal(
      results[waitingIndex].reason.code,
      "HB_UPLOAD_CAPACITY_DEFERRED",
    );
    const waiting = entries[waitingIndex];
    await assert.rejects(claim(waiting, "test:merchant"), {
      code: "HB_UPLOAD_CAPACITY_DEFERRED",
      details: {
        limit: 5,
        occupied: 5,
        pendingUploads: 0,
        unreconciledReservations: 5,
        unknownReservations: 5,
        cooldownMs: 0,
      },
    });
    assert.equal((await actions.get(waiting.id)).status, "APPROVED");
    assert.equal(
      (await claim(waiting, "test:another-merchant")).status,
      "SENDING",
    );
  },
);

test("HB external 429 preserves UNKNOWN, redacted evidence and merchant cooldown", async () => {
  const { action, entries } = await capacityFixture(1);
  const executor = executors.HEPSIBURADA;
  const backpressure = new HepsiburadaUploadBackpressure(
    actions.withTransaction,
    "test:merchant",
  );
  executor.uploadBackpressure = backpressure;
  provider.HEPSIBURADA.postError = Object.assign(
    new Error("private response body"),
    {
      status: 429,
      code: "HTTP_429",
      retryAfterMs: 90000,
      uploadProvenance: {
        status: 429,
        retryAfterMs: 90000,
        correlationId: "hb-example-429",
        responseBody: "private response body",
      },
    },
  );
  await assert.rejects(executor.apply(action.id, "human"), {
    code: "HB_SUBMISSION_OUTCOME_UNKNOWN",
  });
  const stored = await actions.get(action.id);
  assert.equal(stored.status, "SENDING");
  assert.deepEqual(stored.api_response.dispatch.provenance, {
    endpoint: "price-uploads",
    status: 429,
    retryAfterMs: 90000,
    correlationId: "sha256:9cb37381d713209b60aa9356",
  });
  assert.ok(!JSON.stringify(events).includes("private response body"));
  assert.ok(!JSON.stringify(events).includes("hb-example-429"));
  const otherProcess = new HepsiburadaUploadBackpressure(
    actions.withTransaction,
    "test:merchant",
  );
  await assert.rejects(
    actions.withTransaction((client) => otherProcess.reserve(client)),
    {
      code: "HB_UPLOAD_CAPACITY_DEFERRED",
    },
  );
  assert.equal((await actions.get(entries[0].id)).status, "APPROVED");
  await assert.rejects(executor.apply(action.id, "human"), {
    code: "DUPLICATE_APPLY",
  });
  assert.equal(posts.HEPSIBURADA, 1);
  assert.deepEqual((await gate.status()).tickets, []);
});

test("a durable HB cooldown blocks an already reserved unsent action without blocking TY", async () => {
  const { action } = await capacityFixture(0);
  const executor = executors.HEPSIBURADA;
  executor.uploadBackpressure = new HepsiburadaUploadBackpressure(
    actions.withTransaction,
    "test:merchant",
  );
  const otherWorker = new HepsiburadaUploadBackpressure(
    actions.withTransaction,
    "test:merchant",
  );
  const before = await actions.get(action.id);
  provider.HEPSIBURADA.beforeRead = async () => {
    assert.equal((await actions.get(action.id)).status, "SENDING");
    await otherWorker.recordRateLimit({ retryAfterMs: 90000 });
  };
  await assert.rejects(executor.apply(action.id, "human"), (error) => {
    assert.equal(error.code, "HB_UPLOAD_CAPACITY_DEFERRED");
    assert.ok(error.details.cooldownMs > 0);
    return true;
  });
  const after = await actions.get(action.id);
  assert.equal(after.status, "APPROVED");
  assert.equal(after.approved_at.getTime(), before.approved_at.getTime());
  assert.equal(after.sent_at, null);
  assert.equal(posts.HEPSIBURADA, 0);
  assert.deepEqual((await gate.status()).tickets, []);

  const ty = (await generate("TRENDYOL")).items[0];
  await approval.approve(ty.id, "human");
  assert.equal(
    (await executors.TRENDYOL.apply(ty.id, "human")).status,
    "AWAITING_RESULT",
  );
  assert.equal(posts.TRENDYOL, 1);
});

test("HB final GET 429 releases an unstarted action without changing its approval", async () => {
  const { action } = await capacityFixture(0);
  const executor = executors.HEPSIBURADA;
  const before = await actions.get(action.id);
  executor.uploadBackpressure = new HepsiburadaUploadBackpressure(
    actions.withTransaction,
    "test:merchant",
  );
  provider.HEPSIBURADA.beforeRead = () => {
    throw Object.assign(new Error("read limit"), {
      status: 429,
      code: "HTTP_429",
    });
  };
  await assert.rejects(executor.apply(action.id, "human"), {
    code: "HB_UPLOAD_CAPACITY_DEFERRED",
  });
  const after = await actions.get(action.id);
  assert.equal(after.status, "APPROVED");
  assert.equal(after.approved_at.getTime(), before.approved_at.getTime());
  assert.equal(after.sent_at, null);
  assert.equal(posts.HEPSIBURADA, 0);
});

test("HB gate closes after capacity claim without sending or holding the slot", async () => {
  const { action, entries } = await capacityFixture(4);
  const executor = executors.HEPSIBURADA;
  const backpressure = new HepsiburadaUploadBackpressure(
    actions.withTransaction,
    "test:merchant",
  );
  executor.uploadBackpressure = backpressure;
  await Promise.all(
    entries.map((row, i) => registerFixtureReceipt(row, `receipt-${i}`)),
  );
  provider.HEPSIBURADA.beforeRead = () => gate.setClosed(true);
  await assert.rejects(executor.apply(action.id, "human"), {
    code: "PRICE_DISPATCH_PAUSED",
  });
  assert.equal((await actions.get(action.id)).status, "APPROVED");
  assert.equal(posts.HEPSIBURADA, 0);
  assert.equal((await gate.status()).quiescent, true);
  await gate.setClosed(false);
  await assert.doesNotReject(() =>
    actions.withTransaction((client) => backpressure.reserve(client)),
  );
});

test("R4D: repeated commercial decision never queues a completed action", async (t) => {
  // Verification now reads a real mapped item, even in an unchanged band.
  await db.query(`
   INSERT INTO cost_items(item_code,item_name,unit_cost,unit_desi)
    VALUES('RC','fixture',448,1) ON CONFLICT(item_code) DO UPDATE SET unit_cost=448,unit_desi=1;
   INSERT INTO product_cost_mappings(marketplace,barcode,cost_item_code,quantity)
    VALUES('TRENDYOL','VERIFY','RC',1);
   INSERT INTO packaging_rules(id,marketplace,rule_scope,match_value,packaging_cost,min_desi,max_desi,active)
    VALUES (80001,'TRENDYOL','BARCODE','VERIFY',25,0,10,true)`);
  const { createContainer } = require("../../src/container");
  const [sameDecision] = await repricer.preview("VERIFY", "TRENDYOL");
  t.mock.method(repricer, "preview", async () => [sameDecision]);
  const first = await submitted("TRENDYOL");
  provider.TRENDYOL.status = "SUCCESS";
  provider.TRENDYOL.price = Number(first.proposed_price);
  await learning.TRENDYOL.verifyPendingActions(first.id);
  const receipt = await actions.get(first.id);
  assert.equal(receipt.status, "SUCCESS");
  assert.ok(receipt.api_response.dispatchReceipt);

  const container = createContainer({
    db,
    actions,
    products,
    repricer,
    actionService: approval,
    learning: learning.TRENDYOL,
  });
  let queries = 0;
  const query = db.query.bind(db);
  const connect = db.connect.bind(db);
  t.mock.method(db, "query", (...args) => {
    queries++;
    return query(...args);
  });
  t.mock.method(db, "connect", async () => {
    const client = await connect();
    return {
      query: (...args) => {
        queries++;
        return client.query(...args);
      },
      release: () => client.release(),
    };
  });
  const apply = t.mock.method(approval, "apply");
  let jobErrors = 0;
  let queued = 0;
  for (let cycle = 0; cycle < 200; cycle++) {
    const result = await container.jobService.handlers["run-auto-repricer"]();
    jobErrors += result.metadata.itemErrors.length;
    queued += result.processed;
  }
  const measurement = {
    cycles: 200,
    queries,
    queued,
    applyCalls: apply.mock.callCount(),
    jobErrors,
    additionalMockPosts: posts.TRENDYOL - 1,
  };
  t.diagnostic(JSON.stringify(measurement));
  assert.equal(measurement.applyCalls, 0);
  assert.equal(queued, 0);
  assert.equal(jobErrors, 0);
  assert.equal(posts.TRENDYOL, 1);
  assert.deepEqual(
    (await actions.get(first.id)).api_response,
    receipt.api_response,
  );

  repricer.preview.mock.restore();
  await db.query(
    `UPDATE products SET buybox_price=930,rank=2,buybox_updated_at=NOW()
       WHERE marketplace='TRENDYOL' AND barcode='VERIFY'`,
  );
  const next = await container.jobService.handlers["run-auto-repricer"]();
  assert.equal(next.successful, 1, JSON.stringify(next));
  assert.equal(posts.TRENDYOL, 2);
  const current = await actions.findOpen("VERIFY", db, null, "TRENDYOL");
  assert.equal(current.status, "AWAITING_RESULT");
  assert.notEqual(current.idempotency_key, first.idempotency_key);
  assert.notEqual(current.proposed_price, first.proposed_price);
  assert.equal(posts.HEPSIBURADA, 0);
});

test("R4D: concurrent generation queues only the inserted action and stale apply stays guarded", async (t) => {
  if (!raw.realPostgres) return t.skip("requires separate PostgreSQL sessions");
  const [preview] = await repricer.preview("VERIFY", "TRENDYOL");
  t.mock.method(repricer, "preview", async () => [preview]);
  const findOpen = actions.findOpen.bind(actions);
  let checked = 0;
  let finishChecks;
  const bothChecked = new Promise((resolve) => {
    finishChecks = resolve;
  });
  const openCheck = t.mock.method(actions, "findOpen", async (...args) => {
    const existing = await findOpen(...args);
    if (++checked === 2) finishChecks();
    await bothChecked;
    return existing;
  });

  const generated = await Promise.all([
    generate("TRENDYOL"),
    generate("TRENDYOL"),
  ]);
  openCheck.mock.restore();
  const [newAction] = generated.flatMap((result) => result.items);
  assert.equal(
    generated.reduce((total, result) => total + result.created, 0),
    1,
  );
  assert.equal(
    generated.flatMap((result) => result.skippedItems)[0].reason,
    "IDEMPOTENT_DECISION",
  );
  const decisions = await db.query(
    "SELECT COUNT(*)::int AS count FROM repricer_decisions WHERE action_id=$1",
    [newAction.id],
  );
  assert.equal(decisions.rows[0].count, 1);
  await approval.approve(newAction.id, "isolated-test");
  const applied = await Promise.allSettled([
    approval.apply(newAction.id, "worker-a"),
    approval.apply(newAction.id, "worker-b"),
  ]);
  assert.equal(
    applied.filter((result) => result.status === "fulfilled").length,
    1,
  );
  const rejected = applied.find((result) => result.status === "rejected");
  assert.equal(rejected.reason.code, "DUPLICATE_APPLY");
  const stored = await actions.get(newAction.id);
  assert.equal(stored.status, "AWAITING_RESULT");
  assert.ok(stored.api_response.dispatchReceipt);
  assert.equal(posts.TRENDYOL, 1);
});
async function driftFixture(marketplace) {
  await db.query(
    "UPDATE shipping_costs SET cost_inc_vat=10 WHERE marketplace=$1",
    [marketplace],
  );
  await db.query(
    "UPDATE product_settings SET minimum_profit_tl=10 WHERE marketplace=$1",
    [marketplace],
  );

  await db.query(
    `UPDATE products SET my_price=100,list_price=100,min_price=105,
    calculated_product_cost=20,calculated_shipping_cost=10,
    calculated_net_profit=36,commission_rate=10,packaging_cost=1,
    service_fee=1,target_profit=10,buybox_price=100,rank=1,
    second_price=NULL,third_price=NULL
    WHERE marketplace=$1 AND barcode='VERIFY'`,
    [marketplace],
  );
  const { created, items } = await generate(marketplace);
  assert.equal(created, 1);
  assert.equal(Number(items[0].old_price), 100);
  assert.equal(Number(items[0].proposed_price), 105);
  await approval.approve(items[0].id, "fixture-human");
  return items[0];
}

for (const marketplace of ["TRENDYOL", "HEPSIBURADA"]) {
  test(`${marketplace}: cache drift releases unsent approval and freshly protects the floor`, async () => {
    const first = await driftFixture(marketplace);
    // Model the normal marketplace sync committing an external edit before apply.
    await db.query(
      "UPDATE products SET my_price=90,buybox_price=90 WHERE marketplace=$1",
      [marketplace],
    );
    provider[marketplace].price = 90;
    await assert.rejects(
      executors[marketplace].apply(first.id, "fixture-worker"),
      { code: "PRICE_MISMATCH" },
    );
    assert.equal((await actions.get(first.id)).status, "STALE");
    assert.equal((await actions.get(first.id)).batch_id, null);
    assert.equal(
      await actions.findOpen("VERIFY", db, null, marketplace),
      undefined,
    );
    assert.equal(posts[marketplace], 0);
    const next = await generate(marketplace);
    assert.equal(next.created, 1);
    assert.equal(next.items[0].status, "PENDING");
    assert.equal(next.items[0].approved_by, null);
    assert.equal(Number(next.items[0].old_price), 90);
    assert.equal(Number(next.items[0].proposed_price), 105);
  });

  for (const observed of [105, 110]) {
    test(`${marketplace}: final provider price ${observed} supersedes the old target without sending`, async () => {
      const first = await driftFixture(marketplace);
      provider[marketplace].price = observed;
      await assert.rejects(
        executors[marketplace].apply(first.id, "fixture-worker"),
        {
          code: "MARKET_PRICE_MISMATCH",
        },
      );
      const stale = await actions.get(first.id);
      assert.equal(stale.status, "STALE");
      assert.equal(Number(stale.market_price_before), observed);
      assert.equal(stale.verified_at, null);
      assert.equal(stale.sent_at, null);
      assert.equal(posts[marketplace], 0);
      await db.query(
        "UPDATE products SET my_price=$2,buybox_price=$2 WHERE marketplace=$1",
        [marketplace, observed],
      );
      assert.equal((await generate(marketplace)).created, 0);
    });
  }

  test(`${marketplace}: concurrent apply cannot dispatch stale or change ERP MANUAL policy`, async () => {
    const first = await driftFixture(marketplace);
    await db.query("UPDATE products SET my_price=90 WHERE marketplace=$1", [
      marketplace,
    ]);
    await db.query(
      "UPDATE product_settings SET mode='MANUAL',auto_update=false WHERE marketplace=$1",
      [marketplace],
    );
    const attempts = await Promise.allSettled([
      executors[marketplace].apply(first.id, "worker-a"),
      executors[marketplace].apply(first.id, "worker-b"),
    ]);
    assert.deepEqual(attempts.map((r) => r.reason.code).sort(), [
      "DUPLICATE_APPLY",
      "PRICE_MISMATCH",
    ]);
    assert.equal((await actions.get(first.id)).status, "STALE");
    assert.equal(posts[marketplace], 0);
    assert.equal(
      (await products.get("VERIFY", marketplace)).settings.mode,
      "MANUAL",
    );
    assert.equal((await generate(marketplace)).created, 0);
  });
}

for (const marketplace of ["TRENDYOL", "HEPSIBURADA"]) {
  test(`${marketplace}: losing Buybox after an external edit generates a different, freshly approved target`, async () => {
    const first = await driftFixture(marketplace);
    provider[marketplace].price = 110;
    await assert.rejects(
      executors[marketplace].apply(first.id, "fixture-worker"),
      {
        code: "MARKET_PRICE_MISMATCH",
      },
    );
    await db.query(
      `UPDATE products SET my_price=110,buybox_price=109,second_price=110,rank=2
      WHERE marketplace=$1`,
      [marketplace],
    );
    const next = await generate(marketplace);
    assert.equal(next.created, 1);
    assert.equal(next.items[0].approved_by, null);
    assert.equal(Number(next.items[0].old_price), 110);
    assert.equal(Number(next.items[0].proposed_price), 108.9);
    assert.equal(posts[marketplace], 0);
    await approval.approve(next.items[0].id, "new-approval");
    await executors[marketplace].apply(next.items[0].id, "fixture-worker");
    assert.equal(
      (await actions.get(next.items[0].id)).status,
      "AWAITING_RESULT",
    );
    assert.equal((await actions.get(first.id)).status, "STALE");
    assert.equal(posts[marketplace], 1);
  });

  test(`${marketplace}: fresh costs supersede the old economic target after cache drift`, async () => {
    const first = await driftFixture(marketplace);
    await db.query(
      `UPDATE products SET my_price=90,buybox_price=90,min_price=108,
      calculated_product_cost=65 WHERE marketplace=$1`,
      [marketplace],
    );
    provider[marketplace].price = 90;
    await assert.rejects(
      executors[marketplace].apply(first.id, "fixture-worker"),
      {
        code: "PRICE_MISMATCH",
      },
    );
    const next = await generate(marketplace);
    assert.equal(next.created, 1);
    assert.equal(Number(next.items[0].proposed_price), 108);
    assert.equal(posts[marketplace], 0);
  });
}

for (const marketplace of ["TRENDYOL", "HEPSIBURADA"]) {
  for (const [label, sql] of [
    [
      "cost",
      "UPDATE products SET calculated_product_cost=500,min_price=900 WHERE marketplace=$1",
    ],
    [
      "policy",
      "UPDATE product_settings SET mode='MANUAL',auto_update=false WHERE marketplace=$1",
    ],
  ]) {
    test(`${marketplace}: ${label} change during the final GET blocks dispatch`, async () => {
      const first = await driftFixture(marketplace);
      provider[marketplace].price = 100;
      provider[marketplace].onRead = () => db.query(sql, [marketplace]);
      await assert.rejects(
        executors[marketplace].apply(first.id, "fixture-worker"),
        {
          code: "PRICE_EVIDENCE_CHANGED",
        },
      );
      assert.equal((await actions.get(first.id)).status, "STALE");
      assert.equal(posts[marketplace], 0);
    });
  }
}

for (const marketplace of ["TRENDYOL", "HEPSIBURADA"]) {
  test(`${marketplace}: reuse exact final GET, preserve newer cache, and bound same-SKU observations`, async () => {
    const first = await driftFixture(marketplace);
    let reads = 0;
    let recomputes = 0;
    provider[marketplace].onRead = async () => {
      reads++;
    };
    actions.costEngine = {
      async recalculate(barcode, client, scope) {
        assert.equal(barcode, "VERIFY");
        assert.equal(scope, marketplace);
        const snapshot = await products.get(barcode, scope, client);
        assert.equal(Number(snapshot.my_price), 90);
        recomputes++;
      },
    };
    provider[marketplace].price = 90;
    await assert.rejects(executors[marketplace].apply(first.id, "worker"), {
      code: "MARKET_PRICE_MISMATCH",
    });
    const observation = await products.get("VERIFY", marketplace);
    assert.equal(Number(observation.my_price), 90);
    assert.equal(observation.buybox_updated_at, null);
    assert.equal(observation.last_price_change_at, null);
    assert.equal(
      Number(
        (await actions.get(first.id)).api_response.ownPriceObservation.price,
      ),
      90,
    );
    // R4B invalidates competitor data. The new, separately approved action
    // may now reach the floor without waiting for a Buybox refresh.
    const next = (await generate(marketplace)).items[0];
    assert.ok(next.safety_checks.ownFloor);
    assert.equal(Number(next.old_price), 90);
    assert.equal(Number(next.proposed_price), 105);
    assert.equal(next.approved_by, null);
    await approval.approve(next.id, "new-approval");
    provider[marketplace].price = 89;
    await assert.rejects(executors[marketplace].apply(next.id, "worker"), {
      code: "MARKET_PRICE_MISMATCH",
    });
    assert.equal(
      Number((await products.get("VERIFY", marketplace)).my_price),
      90,
    );
    assert.equal((await actions.get(next.id)).status, "STALE");
    assert.equal(posts[marketplace], 0);
    assert.equal(reads, 2);
    assert.equal(recomputes, 1);
  });
}

const {
  IndependentDispatch,
} = require("../../src/services/independent-dispatch");
async function receiptPackaging(m) {
  // This is the source for the existing 25 TL scalar. It must exist before
  // the initial verification, not just before the next independent read.
  await db.query(
    "INSERT INTO packaging_rules(id,marketplace,rule_scope,match_value,packaging_cost,min_desi,max_desi,active) VALUES (80001,$1,'BARCODE','VERIFY',25,0,10,true)",
    [m],
  );
}
async function recoverySetup(m = "TRENDYOL", historical = 550) {
  await gate.setClosed(false);
  await db.query(`DELETE FROM shipping_costs; DELETE FROM shipping_barems;
 DELETE FROM product_cost_mappings WHERE barcode='VERIFY';
 DELETE FROM packaging_rules WHERE id IN (80001,80002);
 UPDATE system_settings SET value='"SAFE"' WHERE key='default_carrier';
 INSERT INTO shipping_costs(marketplace,carrier,desi_kg,cost_ex_vat,cost_inc_vat)
 VALUES('TRENDYOL','SAFE',1,40,48),('HEPSIBURADA','SAFE',1,40,48);
 INSERT INTO cost_items(item_code,item_name,unit_cost,unit_desi) VALUES('RC','fixture',340,1) ON CONFLICT(item_code) DO UPDATE SET unit_cost=340, unit_desi=1;
 UPDATE products SET my_price=550,commission_rate=17,min_price=600,calculated_min_price=600,calculated_product_cost=340,calculated_shipping_cost=48,calculated_net_profit=35,buybox_price=587,second_price=590,rank=2,buybox_updated_at=now();`);
  await db.query(
    "insert into product_cost_mappings(marketplace,barcode,cost_item_code,quantity) values($1,'VERIFY','RC',1) ON CONFLICT DO NOTHING",
    [m],
  );
  const old = (
    await db.query(
      "insert into repricer_actions(marketplace,barcode,old_price,proposed_price,status,source,action,idempotency_key) values($1,'VERIFY',680,$2,'SENDING','AUTO','FIYAT_DUSUR','legacy') returning *",
      [m, historical],
    )
  ).rows[0];
  const scope = {
    marketplace: m,
    merchant: "test",
    barcode: "VERIFY",
    actionId: +old.id,
    version: "R4C_1",
    closedHandler: true,
    rollbackOwnerClear: true,
    drainedWorkerEvidence: "removed",
    netListingConfirmed: true,
  };
  let clock = realNow();
  const config = () => ({
    independentReviewScopes: [scope],
    trendyolSupplierId: "test",
    hepsiburadaMerchantId: "test",
  });
  const create = () =>
    new IndependentDispatch({
      actions,
      repricer,
      gate,
      audit: approval.audit,
      trendyol: approval.trendyol,
      hepsiburada: executors.HEPSIBURADA.hepsiburada,
      config,
      now: () => clock,
    });
  repricer.independent = create();
  provider[m].price = 550;
  const tick = () => repricer.independent.run(m);
  const advance = () => (clock += 60000);
  const generateNew = async () => {
    const r = await tick();
    assert.equal(r.status, "OBSERVE_AGAIN");
    advance();
    const action = await tick();
    assert.equal(action.status, "CREATED");
    await approval.approve(action.id, "system");
    return action.id;
  };
  return { scope, advance, tick, old, create, generateNew };
}
for (const m of ["TRENDYOL", "HEPSIBURADA"])
  for (const missing of [true, false])
    test(`R4C: ${m} restart, late 550 after verified 600, second independent 600, missing Buybox=${missing}`, async () => {
      const { advance, tick, old, create, generateNew } =
        await recoverySetup(m);
      if (m === "HEPSIBURADA") hbStage5Quote(m);
      await receiptPackaging(m);
      if (missing)
        await db.query(
          "UPDATE products SET rank=NULL,buybox_price=NULL,buybox_updated_at=NULL WHERE marketplace=$1",
          [m],
        );
      const id = await generateNew();
      await executors[m].apply(id, "system");
      assert.equal(posts[m], 1);
      assert.equal((await actions.get(id)).status, "AWAITING_RESULT");
      provider[m].status = "SUCCESS";
      provider[m].price = 600;
      await learning[m].verifyPendingActions(id);
      assert.equal((await actions.get(id)).status, "SUCCESS");
      repricer.independent = create();
      provider[m].price = 550;
      const {
        CostEngineService,
      } = require("../../src/services/cost-engine.service");
      actions.costEngine = new CostEngineService(db);
      assert.equal((await products.get("VERIFY", m)).data_complete, true);
      await db.query(
        "UPDATE products SET target_profit=$1 WHERE marketplace=$2",
        [m === "TRENDYOL" ? 71.81 : 51.41, m],
      );
      advance();
      assert.equal((await tick()).status, "REASSESS_OWN_PRICE");
      assert.equal((await products.get("VERIFY", m)).buybox_updated_at, null);
      assert.equal(+(await products.get("VERIFY", m)).min_price, 600);
      if (!missing)
        await db.query(
          "update products set buybox_updated_at=now() where marketplace=$1",
          [m],
        );
      advance();
      const second = await generateNew();
      assert.notEqual(id, second);
      assert.notEqual(
        (await actions.get(id)).idempotency_key,
        (await actions.get(second)).idempotency_key,
      );
      await executors[m].apply(second, "system");
      assert.equal(posts[m], 2);
      assert.equal(+(await actions.get(second)).proposed_price, 600);
      provider[m].status = "SUCCESS";
      provider[m].price = 600;
      await learning[m].verifyPendingActions(second);
      assert.equal((await actions.get(second)).status, "SUCCESS");
      assert.deepEqual(
        (await db.query("select * from repricer_actions where id=$1", [old.id]))
          .rows[0],
        old,
      );
    });
test("R4C: same target, concurrent workers and restart cannot mint two children", async () => {
  const { tick, old, advance, create, scope } = await recoverySetup(
    "TRENDYOL",
    600,
  );
  // Exercise the actual lease CAS even if a faster worker already moved next_due.
  const race = () => Promise.all([create().tick(scope), create().tick(scope)]);
  assert.deepEqual((await race()).map((x) => x.status).sort(), [
    "NOT_DUE",
    "OBSERVE_AGAIN",
  ]);
  advance();
  const [id] = (await race()).filter((x) => x.id).map((x) => x.id);
  assert.ok(id);
  await approval.approve(id, "system");
  provider.TRENDYOL.postError = true;
  await assert.rejects(approval.apply(id, "system"));
  assert.equal(posts.TRENDYOL, 1);
  advance();
  assert.equal((await tick()).status, "OTHER_OWNER_OR_DEBT");
  assert.equal((await actions.get(old.id)).status, "SENDING");
  assert.equal((await actions.get(id)).status, "SENDING");
});
for (const [name, sql] of Object.entries({
  lateReceipt:
    "update repricer_actions set batch_id='late' where status='SENDING'",
  auditDebt:
    "update repricer_actions set api_response='{\"auditPending\":true}' where status='SENDING'",
  cost: "update cost_items set unit_cost=999 where item_code='RC'",
  manual: "update product_settings set mode='MANUAL'",
  profit: "update product_settings set minimum_profit_tl=300",
}))
  test(
    "R4C: final authorization rejects " + name + " during provider GET",
    async () => {
      const { generateNew } = await recoverySetup();
      const id = await generateNew();
      provider.TRENDYOL.onRead = () => db.query(sql);
      await assert.rejects(approval.apply(id, "system"));
      assert.equal(posts.TRENDYOL, 0);
    },
  );
test("R4C: closed gate, exhausted observation budget and no scope cannot post", async () => {
  const { tick, advance, scope } = await recoverySetup();
  await gate.setClosed(true);
  for (let i = 0; i < 8; i++) {
    assert.equal((await tick()).status, "DISPATCH_BUSY");
    advance();
  }
  await gate.setClosed(false);
  assert.equal(await tick(), undefined);
  scope.closedHandler = false;
  assert.equal(await tick(), undefined);
  assert.equal(posts.TRENDYOL, 0);
});
test("R4C: HB current SKU quote covers a different target. R4A 429 creates no third intent", async () => {
  const m = "HEPSIBURADA";
  const { tick, advance, generateNew } = await recoverySetup(m);
  const executor = executors[m];
  executor.uploadBackpressure = new HepsiburadaUploadBackpressure(
    actions.withTransaction,
    "isolated",
  );
  await db.query(
    "UPDATE products SET rank=NULL,buybox_price=NULL,buybox_updated_at=NULL WHERE marketplace='HEPSIBURADA'",
  );
  let quotedPrice = 549;
  executor.hepsiburada.readCommissionForPrice = async () => ({
    merchantId: "test",
    merchantSku: "VERIFY",
    hbSku: "HB-VERIFY",
    rate: 17,
    quotedPrice,
    source: "HEPSIBURADA_COMMISSION_API",
    requestScope: "AUTHENTICATED_MERCHANT_GET",
    checkedAt: new Date(repricer.independent.now()).toISOString(),
    vatBasis: "EXCLUDED",
  });
  assert.equal((await tick()).status, "SKU_RATE_UNVERIFIED");
  advance();
  quotedPrice = 550;
  const id = await generateNew();
  provider[m].postError = Object.assign(new Error("mock 429"), {
    status: 429,
    code: "HTTP_429",
    retryAfterMs: 180000,
  });
  await assert.rejects(executor.apply(id, "system"));
  assert.equal(posts[m], 1);
  assert.equal((await actions.get(id)).status, "SENDING");
  advance();
  assert.equal((await tick()).status, "OTHER_OWNER_OR_DEBT");
  await assert.rejects(
    actions.withTransaction((c) => executor.uploadBackpressure.reserve(c)),
    { code: "HB_UPLOAD_CAPACITY_DEFERRED" },
  );
});

test("R4C: Harras 8695632365478 reference cost 225 × 4, ordinary PG queue and no historical replay", async () => {
  const m = "TRENDYOL";
  const { old, advance, tick } = await recoverySetup(m, 1055.05);
  const {
    CostEngineService,
  } = require("../../src/services/cost-engine.service");
  actions.costEngine = new CostEngineService(db);
  await db.query(`INSERT INTO packaging_rules(id,marketplace,rule_scope,match_value,packaging_cost,min_desi,max_desi,active)
 VALUES(80002,'TRENDYOL','BARCODE','VERIFY',5,0,10,true);
 UPDATE cost_items SET unit_desi=.5,unit_cost=225 WHERE item_code='RC';
 UPDATE product_cost_mappings SET quantity=4 WHERE marketplace='TRENDYOL' AND barcode='VERIFY';
 UPDATE shipping_costs SET desi_kg=2,cost_inc_vat=98.34 WHERE marketplace='TRENDYOL';
 UPDATE products SET my_price=1071.53,commission_rate=13,target_profit=55,service_fee=13,buybox_price=1071.53,rank=1,second_price=1300,third_price=1330 WHERE marketplace='TRENDYOL';
 UPDATE product_settings SET minimum_profit_tl=55 WHERE marketplace='TRENDYOL'`);
  provider[m].price = 1071.53;
  await actions.costEngine.recalculate("VERIFY", db, m);
  const product = await products.get("VERIFY", m);
  assert.deepEqual(
    [
      +product.calculated_product_cost,
      +product.min_price,
      +product.calculated_net_profit,
    ],
    [900, 1231.42, -84.11],
  );
  assert.equal((await tick()).status, "OBSERVE_AGAIN");
  advance();
  const ch = await tick();
  assert.equal(ch.status, "CREATED");
  const queue = await actions.openAutomationActions(m);
  assert.equal(queue.length, 1);
  assert.equal(queue[0].id, ch.id);
  assert.equal(+queue[0].proposed_price, 1231.42);
  assert.notEqual(old.id, ch.id);
  await approval.approve(ch.id, "system");
  await approval.apply(ch.id, "system");
  assert.equal(posts[m], 1);
  assert.equal((await actions.get(old.id)).status, "SENDING");
  assert.equal((await actions.get(ch.id)).status, "AWAITING_RESULT");
});

test("R4C: old expired approvals before UNKNOWN do not starve the owner query or grant replay", async () => {
  await db.query(`INSERT INTO repricer_actions(marketplace,barcode,old_price,proposed_price,status,source,action,idempotency_key,expires_at)
    SELECT 'TRENDYOL','VERIFY',650,590,CASE WHEN i%2=0 THEN 'APPROVED' ELSE 'PENDING' END,'AUTO','FIYAT_DUSUR','unused-'||i,now()-interval '1 day' FROM generate_series(1,26)i`);
  const { old, generateNew } = await recoverySetup();
  const id = await generateNew();
  await approval.apply(id, "system");
  assert.equal(posts.TRENDYOL, 1);
  assert.equal((await actions.get(old.id)).status, "SENDING");
  assert.equal(
    (
      await db.query(
        "SELECT count(*)::int AS n FROM repricer_actions WHERE id<$1 AND status IN('PENDING','APPROVED') AND batch_id IS NULL",
        [old.id],
      )
    ).rows[0].n,
    26,
  );
});
for (const evidence of [
  "expires_at=NULL",
  "market_price_checked_at=now()",
  "batch_id='receipt'",
  `api_response='{"dispatch":{"outcome":"UNKNOWN"}}'`,
  `api_response='{"auditPending":true}'`,
  `api_response='{"hbUploadScope":"reserved"}'`,
]) {
  test(
    "R4C: earlier approval with remaining evidence still fences " + evidence,
    async () => {
      await db.query(`INSERT INTO repricer_actions(marketplace,barcode,old_price,proposed_price,status,source,action,idempotency_key,expires_at)
    VALUES ('TRENDYOL','VERIFY',650,590,'APPROVED','AUTO','FIYAT_DUSUR','unused',now()-interval '1 day')`);
      await db.query("UPDATE repricer_actions SET " + evidence);
      const { tick } = await recoverySetup();
      assert.equal((await tick()).status, "OTHER_OWNER_OR_DEBT");
      assert.equal(posts.TRENDYOL, 0);
    },
  );
}

test("HB own floor requests exact identity and rejects contradictory merchant even at the expected price", async () => {
  const m = "HEPSIBURADA";
  await floorSetup(m);
  let requested = false;
  const api = executors[m].hepsiburada;
  api.priceUploadMerchantScope = () => "production:merchant";
  api.readListingForPrice = async (input) => {
    requested = input.requireExact;
    return {
      merchantId: "other",
      merchantSku: "VERIFY",
      hbSku: "HB-VERIFY",
      price: 498.99,
      availableStock: 10,
    };
  };
  await assert.rejects(submitted(m), { code: "MARKET_IDENTITY_MISMATCH" });
  assert.equal(requested, true);
  assert.equal(posts[m], 0);
});

for (const m of ["TRENDYOL", "HEPSIBURADA"]) {
  test(
    m +
      ": tariff drift invalidates single and bulk approval even with an unchanged floor",
    async () => {
      await db.query("UPDATE products SET min_price=981 WHERE marketplace=$1", [
        m,
      ]);
      const {
        items: [a],
      } = await generate(m);
      await db.query(
        "UPDATE shipping_costs SET cost_inc_vat=142 WHERE marketplace=$1",
        [m],
      );
      await assert.rejects(
        approval.approve(a.id, "old"),
        (e) => e.code === "STALE_PREVIEW",
      );
      await assert.rejects(
        approval.approveMany([a.id], "old"),
        (e) => e.code === "STALE_PREVIEW",
      );
      assert.equal(posts[m], 0);
    },
  );
  test(
    m +
      ": changed cost between approval and claim invalidates an otherwise affordable target",
    async () => {
      await db.query("UPDATE products SET min_price=981 WHERE marketplace=$1", [
        m,
      ]);
      const {
        items: [a],
      } = await generate(m);
      await approval.approve(a.id, "old");
      await db.query(
        "UPDATE products SET calculated_product_cost=449 WHERE marketplace=$1",
        [m],
      );
      await assert.rejects(
        executors[m].apply(a.id, "worker"),
        (e) => e.code === "STALE_PREVIEW" || /STALE_PREVIEW/.test(e.message),
      );
      assert.equal(posts[m], 0);
    },
  );
}
test("TY: manual edit cannot move a safe approved target up into a tariff hole", async () => {
  await db.query(`UPDATE shipping_costs SET carrier='TEX',cost_inc_vat=120 WHERE marketplace='TRENDYOL';
UPDATE system_settings SET value='"TEX"' WHERE key='default_carrier';
UPDATE products SET my_price=340,list_price=340,min_price=348.78,buybox_price=330,second_price=340,calculated_product_cost=120,packaging_cost=15,service_fee=10,target_profit=50,calculated_shipping_cost=94.49 WHERE marketplace='TRENDYOL'`);
  const {
    items: [a],
  } = await generate("TRENDYOL");
  assert.equal(+a.proposed_price, 348.78);
  await assert.rejects(
    approval.editAndApprove(a.id, { proposedPrice: 350 }, "operator"),
    (e) => e.code === "STALE_PREVIEW",
  );
  await approval.editAndApprove(a.id, { proposedPrice: 349.99 }, "operator");
  assert.equal(posts.TRENDYOL, 0);
});
for (const m of ["TRENDYOL", "HEPSIBURADA"]) {
  test(
    m +
      ": a policy switch to MANUAL blocks an earlier AUTO order even if its update field remains true",
    async () => {
      await db.query("UPDATE products SET min_price=981 WHERE marketplace=$1", [
        m,
      ]);
      const {
        items: [a],
      } = await generate(m);
      await approval.approve(a.id, "old");
      await db.query(
        "UPDATE product_settings SET mode='MANUAL' WHERE marketplace=$1",
        [m],
      );
      await assert.rejects(
        executors[m].apply(a.id, "worker"),
        (e) =>
          e.code === "SAFETY_BLOCKED" || /AUTO_UPDATE_DISABLED/.test(e.message),
      );
      assert.equal(posts[m], 0);
    },
  );
  test(
    m +
      ": a changed recipe during own GET fences the target even when cached cost has not moved",
    async () => {
      await db.query("UPDATE products SET min_price=981 WHERE marketplace=$1", [
        m,
      ]);
      const {
        items: [a],
      } = await generate(m);
      await approval.approve(a.id, "old");
      provider[m].onRead = async () => {
        await db.query(
          "INSERT INTO cost_items(item_code,item_name,unit_cost,unit_desi) VALUES('ALT-RECIPE','Proof',448,1) ON CONFLICT DO NOTHING",
        );
        await db.query(
          "INSERT INTO product_cost_mappings(marketplace,barcode,cost_item_code,quantity) VALUES($1,'VERIFY','ALT-RECIPE',1) ON CONFLICT DO NOTHING",
          [m],
        );
      };
      try {
        await assert.rejects(executors[m].apply(a.id, "worker"));
        assert.equal(posts[m], 0);
      } finally {
        await db.query(
          "DELETE FROM product_cost_mappings WHERE cost_item_code='ALT-RECIPE' AND marketplace=$1",
          [m],
        );
      }
    },
  );
}

// The ownership of a return must survive the queue, not just the outcome read.
async function returnProbe(m) {
  // A return is eligible only when the first verification read an actual
  // recipe and the box used in the 448 + 25 TL fixture. Scalars alone cannot
  // stand in for either input after the listing is verified.
  await receiptPackaging(m);
  await db.query(
    "INSERT INTO cost_items(item_code,item_name,unit_cost,unit_desi) VALUES('RC','fixture',448,1) ON CONFLICT(item_code) DO UPDATE SET unit_cost=448,unit_desi=1",
  );
  await db.query(
    "INSERT INTO product_cost_mappings(marketplace,barcode,cost_item_code,quantity) VALUES ($1,'VERIFY','RC',1)",
    [m],
  );
  await db.query(
    "UPDATE products SET rank=1,buybox_price=my_price,second_price=970,third_price=990 WHERE marketplace=$1",
    [m],
  );
  const a = await submitted(m, 6);
  assert.equal(a.action, "FIYAT_ARTIR");
  assert.equal(+a.rank_before, 1);
  assert.ok(+a.proposed_price > +a.old_price);
  provider[m].status = "SUCCESS";
  provider[m].price = +a.proposed_price;
  await learning[m].verifyPendingActions(a.id);
  const info = await actions.get(a.id);
  assert.equal(info.status, "SUCCESS");
  assert.equal(posts[m], 1);
  return info;
}

for (const m of ["TRENDYOL", "HEPSIBURADA"]) {
  const reportBoard = async (
    cols = "rank=2,buybox_price=948,second_price=my_price,buybox_updated_at=NOW()",
  ) => db.query(`UPDATE products SET ${cols} WHERE marketplace=$1`, [m]);
  const leader = () =>
    reportBoard(
      "rank=1,buybox_price=my_price,second_price=990,buybox_updated_at=NOW()",
    );
  const verifiedLoss = async () => {
    const origin = await returnProbe(m);
    await reportBoard();
    const child = await actions.createBuyboxRecovery(origin);
    assert.equal(String(child.reverts_action_id), String(origin.id));
    assert.equal(child.status, "PENDING");
    assert.equal(child.source, "AUTO");
    assert.equal(child.marketplace, m);
    assert.equal(+child.proposed_price, +origin.old_price);
    return { origin, child };
  };
  for (const [label, mutate] of [
    [
      "no own rank",
      () => reportBoard("rank=NULL,second_price=NULL,buybox_updated_at=NOW()"),
    ],
    [
      "missing winner",
      () => reportBoard("buybox_price=NULL,buybox_updated_at=NOW()"),
    ],
    [
      "before listing verification",
      () => reportBoard("buybox_updated_at=NOW()-interval '10 seconds'"),
    ],
    [
      "future clock",
      () => reportBoard("buybox_updated_at=NOW()+interval '5 minutes'"),
    ],
    ["only the previous winner is observed", leader],
    ["other offer price", () => reportBoard("my_price=my_price+2")],
    [
      "unconfirmed parent",
      (a) =>
        db.query("UPDATE repricer_actions SET verified_at=NULL WHERE id=$1", [
          a.id,
        ]),
    ],
    [
      "audit outstanding",
      (a) =>
        db.query(
          "UPDATE repricer_actions SET api_response=api_response||'{\"auditPending\":true}'::jsonb WHERE id=$1",
          [a.id],
        ),
    ],
    [
      "wrong receipt owner",
      (a) =>
        db.query(
          "UPDATE repricer_actions SET api_response=jsonb_set(api_response,'{dispatchReceipt,actionId}','0'::jsonb) WHERE id=$1",
          [a.id],
        ),
    ],
    [
      "no accepted receipt",
      (a) =>
        db.query(
          "UPDATE repricer_actions SET api_response=api_response-'dispatchReceipt' WHERE id=$1",
          [a.id],
        ),
    ],
    [
      "independent decision",
      (a) =>
        db.query(
          'UPDATE repricer_actions SET safety_checks=safety_checks||\'{"independent":{"id":1}}\'::jsonb WHERE id=$1',
          [a.id],
        ),
    ],
    [
      "floor action",
      (a) =>
        db.query(
          "UPDATE repricer_actions SET action='MIN_FIYATA_TOPARLA' WHERE id=$1",
          [a.id],
        ),
    ],
    [
      "edited by user",
      (a) =>
        db.query(
          "UPDATE repricer_actions SET source='MANUAL_EDIT' WHERE id=$1",
          [a.id],
        ),
    ],
    [
      "operator switches to manual",
      () =>
        db.query(
          "UPDATE product_settings SET mode='MANUAL' WHERE marketplace=$1",
          [m],
        ),
    ],
    [
      "superseding confirmed price",
      (a) =>
        actions.create({
          ...a,
          idempotency_key: "new-verified-owner",
          status: "SUCCESS",
        }),
    ],
    [
      "other marketplace change",
      () =>
        db.query(
          "UPDATE products SET rank=1,my_price=677 WHERE marketplace<>$1",
          [m],
        ),
    ],
    ...(m === "HEPSIBURADA"
      ? [
          [
            "conflicting seller",
            () =>
              reportBoard("buybox_error_code='HB_MERCHANT_IDENTITY_CONFLICT'"),
          ],
        ]
      : []),
  ]) {
    test("return evidence " + m + " initial " + label, async () => {
      const a = await returnProbe(m);
      await reportBoard();
      await mutate(a);
      const result = await actions.createBuyboxRecovery(a);
      if (label === "other marketplace change")
        assert.equal(result.status, "PENDING");
      else assert.equal(result, null);
      assert.equal(posts.TRENDYOL + posts.HEPSIBURADA, 1);
      assert.equal((await actions.get(a.id)).status, "SUCCESS");
    });
  }
  for (const w of ["no rank", "lost", "regained"]) {
    test("return evidence " + m + " at observation " + w, async () => {
      const a = await returnProbe(m);
      learning[m].sync.buybox = async () => {
        if (w === "no rank")
          await reportBoard(
            "rank=NULL,buybox_price=948,second_price=NULL,buybox_updated_at=NOW()",
          );
        else await reportBoard();
        return { updatedBarcodes: ["VERIFY"], failed: 0 };
      };
      const write = actions.recordOutcome.bind(actions);
      actions.recordOutcome = async (...args) => {
        const out = await write(...args);
        if (w === "regained") await leader();
        return out;
      };
      try {
        const s = await learning[m].checkOutcomes(5, a.id);
        assert.equal(s.recoveries, w === "lost" ? 1 : 0);
        const second = await learning[m].checkOutcomes(5, a.id);
        assert.equal(second.recoveries, 0);
        assert.equal(!!(await actions.findReversal(a.id)), w === "lost");
        assert.equal((await actions.get(a.id)).status, "SUCCESS");
        assert.equal(posts.TRENDYOL + posts.HEPSIBURADA, 1);
      } finally {
        actions.recordOutcome = write;
      }
    });
  }
  for (const phase of ["approval", "bulk approval", "apply", "final GET"]) {
    for (const kind of [
      "won again",
      "receipt removed",
      "new receipt same owner",
      "different owner",
    ]) {
      test("return evidence " + m + " " + phase + " " + kind, async () => {
        const { origin, child } = await verifiedLoss();
        const mutate = async () => {
          if (kind === "won again") return leader();
          if (kind === "receipt removed")
            return db.query(
              "UPDATE repricer_actions SET api_response=api_response-'dispatchReceipt' WHERE id=$1",
              [origin.id],
            );
          if (kind === "different owner")
            return actions.create({
              ...origin,
              idempotency_key: "superseding-owner",
              status: "SUCCESS",
            });
          const key = m === "TRENDYOL" ? "batchId" : "uploadId";
          return db.query(
            `UPDATE repricer_actions SET batch_id='CHANGED', api_response=jsonb_set(api_response,'{dispatchReceipt,${key}}','"CHANGED"'::jsonb) WHERE id=$1`,
            [origin.id],
          );
        };
        if (phase === "approval" || phase === "bulk approval") {
          await mutate();
          const commit =
            phase === "approval"
              ? approval.approve(child.id, "system")
              : approval.approveMany([child.id], "system");
          await assert.rejects(commit, { code: "STALE_PREVIEW" });
          assert.equal((await actions.get(child.id)).status, "PENDING");
        } else {
          await approval.approve(child.id, "system");
          if (phase === "apply") await mutate();
          else provider[m].onRead = mutate;
          await assert.rejects(executors[m].apply(child.id, "system"), {
            code:
              phase === "apply" ? "STALE_PREVIEW" : "PRICE_EVIDENCE_CHANGED",
          });
          const end = await actions.get(child.id);
          assert.equal(end.sent_at, null);
          assert.equal(end.batch_id, null);
          assert.ok(!end.api_response?.dispatchReceipt);
          if (phase === "final GET") assert.equal(end.status, "STALE");
        }
        assert.equal(posts.TRENDYOL + posts.HEPSIBURADA, 1);
        assert.equal((await actions.get(origin.id)).status, "SUCCESS");
      });
    }
  }
  test(
    "return evidence " + m + " legacy child needs new automatic evaluation",
    async () => {
      const { origin, child } = await verifiedLoss();
      await db.query(
        "UPDATE repricer_actions SET safety_checks=safety_checks-'returnOwner' WHERE id=$1",
        [child.id],
      );
      await assert.rejects(approval.approve(child.id, "system"), {
        code: "STALE_PREVIEW",
      });
      assert.equal((await actions.get(origin.id)).status, "SUCCESS");
      assert.equal(posts[m], 1);
    },
  );
  test(
    "return evidence " +
      m +
      " deliberate manual edit keeps the existing user path",
    async () => {
      const { origin, child } = await verifiedLoss();
      await leader();
      const updated = await approval.editAndApprove(
        child.id,
        { proposedPrice: +child.proposed_price, reason: "operator set price" },
        "explicit-operator",
      );
      assert.equal(updated.source, "MANUAL_EDIT");
      assert.equal(updated.status, "APPROVED");
      assert.equal((await actions.get(origin.id)).status, "SUCCESS");
      assert.equal(posts[m], 1);
    },
  );
  for (const during of [
    "expired",
    "child changed",
    "parent audit",
    "parent status",
    "claim changed",
    "rank removed",
    "hold",
    "different merchant",
  ]) {
    if (during === "different merchant" && m !== "HEPSIBURADA") continue;
    test("return evidence " + m + " application race " + during, async () => {
      const { origin, child } = await verifiedLoss();
      await db.query(
        "INSERT INTO system_settings(key,value) VALUES('buybox_max_age_minutes','1')",
      );
      await approval.approve(child.id, "system");
      provider[m].onRead = async () => {
        if (during === "expired") Date.now = () => realNow() + 65000;
        if (during === "child changed")
          await db.query(
            "UPDATE repricer_actions SET reverts_action_id=NULL WHERE id=$1",
            [child.id],
          );
        if (during === "parent audit")
          await db.query(
            "UPDATE repricer_actions SET api_response=api_response||'{\"auditPending\":true}'::jsonb WHERE id=$1",
            [origin.id],
          );
        if (during === "parent status")
          await db.query(
            "UPDATE repricer_actions SET status='REVERTED' WHERE id=$1",
            [origin.id],
          );
        if (during === "claim changed")
          await db.query(
            "UPDATE repricer_actions SET safety_checks=safety_checks-'returnOwner' WHERE id=$1",
            [child.id],
          );
        if (during === "rank removed")
          await reportBoard("rank=NULL,buybox_updated_at=NOW()");
        if (during === "hold")
          await db.query(
            "UPDATE product_settings SET mode='MANUAL' WHERE marketplace=$1",
            [m],
          );
        if (during === "different merchant")
          await reportBoard(
            "buybox_error_code='HB_MERCHANT_IDENTITY_CONFLICT'",
          );
      };
      try {
        await assert.rejects(executors[m].apply(child.id, "system"), {
          code: "PRICE_EVIDENCE_CHANGED",
        });
      } finally {
        Date.now = realNow;
      }
      const r = await actions.get(child.id);
      assert.equal(r.status, "STALE");
      assert.equal(r.sent_at, null);
      assert.ok(!r.api_response?.dispatchReceipt);
      assert.equal(
        (await actions.get(origin.id)).status,
        during === "parent status" ? "REVERTED" : "SUCCESS",
      );
      assert.equal(posts.TRENDYOL + posts.HEPSIBURADA, 1);
    });
  }
  test(
    "return evidence " +
      m +
      " after reobservation, one owner, one mock reversal",
    async () => {
      const { origin, child } = await verifiedLoss();
      await approval.approve(child.id, "system");
      await reportBoard();
      const results = await Promise.allSettled(
        [1, 2].map(() => executors[m].apply(child.id, "system")),
      );
      assert.equal(results.filter((s) => s.status === "fulfilled").length, 1);
      assert.equal(posts[m], 2);
      const sent = await actions.get(child.id);
      assert.ok(sent.batch_id);
      assert.notEqual(sent.batch_id, origin.batch_id);
      assert.equal((await actions.get(origin.id)).status, "SUCCESS");
      provider[m].status = "SUCCESS";
      provider[m].price = +child.proposed_price;
      await learning[m].verifyPendingActions(child.id);
      assert.equal((await actions.get(child.id)).status, "SUCCESS");
      assert.equal((await actions.get(origin.id)).status, "REVERTED");
      assert.equal(posts.TRENDYOL + posts.HEPSIBURADA, 2);
    },
  );
}

async function verifiedProbe(marketplace) {
  const parent = await actions.create({
    marketplace,
    barcode: "VERIFY",
    old_price: 940,
    proposed_price: 944,
    action: "FIYAT_ARTIR",
    status: "SUCCESS",
    source: "AUTO",
    strategy: "Normal",
    idempotency_key: "probe:" + marketplace,
    rank_before: 1,
    target_rank: 1,
    min_price: 805,
    // These stale probe values must not price the return trip.
    net_profit_before: 17,
    expected_profit: 21,
    expected_margin: 2.22,
  });
  await db.query(
    `UPDATE repricer_actions SET applied_price=944, sent_at=NOW()-interval '6 minutes',
     verified_at=NOW()-interval '5 minutes',batch_id='TEST-PROBE',
     api_response=jsonb_build_object('dispatchReceipt',jsonb_build_object(
       CASE marketplace WHEN 'TRENDYOL' THEN 'batchId' ELSE 'uploadId' END,'TEST-PROBE','actionId',id,'outcome','ACCEPTED')) WHERE id=$1`,
    [parent.id],
  );
  return actions.get(parent.id);
}
for (const m of ["TRENDYOL", "HEPSIBURADA"]) {
  test(
    m +
      ": lost Buybox values a single return at its own target through approval and executor",
    async () => {
      const parent = await verifiedProbe(m);
      const [a, b] = await Promise.all([
        actions.createBuyboxRecovery(parent),
        actions.createBuyboxRecovery(parent),
      ]);
      assert.equal(a.id, b.id);
      assert.equal(a.status, "PENDING");
      assert.equal(+a.proposed_price, 940);
      assert.equal(+a.reverts_action_id, +parent.id);
      await approval.approve(a.id, "isolated-test");
      assert.equal(+a.expected_profit, m === "TRENDYOL" ? 152.05 : 120.09);
      assert.equal(+a.expected_margin, m === "TRENDYOL" ? 16.18 : 12.78);
      assert.equal(+a.safety_checks.targetShipping, 141.96);
      assert.ok(a.safety_checks.economicFingerprint);
      await executors[m].apply(a.id, "isolated-test");
      const sent = await actions.get(a.id);
      assert.ok(sent.batch_id);
      assert.equal(posts[m], 1);
      assert.equal((await actions.get(parent.id)).status, "SUCCESS");
      assert.equal((await actions.createBuyboxRecovery(parent)).id, a.id);
      await assert.rejects(executors[m].apply(a.id, "again"), {
        code: "DUPLICATE_APPLY",
      });
      provider[m].status = "SUCCESS";
      provider[m].price = +a.proposed_price;
      await learning[m].verifyPendingActions(a.id);
      assert.equal((await actions.get(a.id)).status, "SUCCESS");
      const reverted = await actions.get(parent.id);
      assert.equal(reverted.status, "REVERTED");
      assert.equal(reverted.reverted_by_action_id, a.id);
      assert.equal(posts[m], 1);
    },
  );
  test(
    m +
      ": lost Buybox return cannot inherit approval after an economic revision",
    async () => {
      const parent = await verifiedProbe(m);
      const a = await actions.createBuyboxRecovery(parent);
      await db.query(
        "UPDATE products SET commission_rate=18 WHERE marketplace=$1",
        [m],
      );
      await assert.rejects(approval.approve(a.id, "isolated-test"), {
        code: "STALE_PREVIEW",
      });
      assert.equal(posts[m], 0);
    },
  );
  test(
    m +
      ": lost Buybox cannot generate with missing cost, insufficient profit or MANUAL",
    async () => {
      const parent = await verifiedProbe(m);
      await db.query(
        "UPDATE products SET data_complete=false WHERE marketplace=$1",
        [m],
      );
      assert.equal(await actions.createBuyboxRecovery(parent), null);
      await db.query(
        "UPDATE products SET data_complete=true,target_profit=300 WHERE marketplace=$1",
        [m],
      );
      assert.equal(await actions.createBuyboxRecovery(parent), null);
      await db.query(
        "UPDATE products SET target_profit=40 WHERE marketplace=$1",
        [m],
      );
      await db.query(
        "UPDATE product_settings SET mode='MANUAL' WHERE marketplace=$1",
        [m],
      );
      assert.equal(await actions.createBuyboxRecovery(parent), null);
      assert.equal(posts[m], 0);
    },
  );
  test(m + ": lost Buybox return honors a competing open action", async () => {
    const parent = await verifiedProbe(m);
    await actions.create({
      marketplace: m,
      barcode: "VERIFY",
      old_price: 944,
      proposed_price: 943,
      action: "FIYAT_DUSUR",
      status: "SENDING",
      idempotency_key: "in-flight",
    });
    assert.equal(await actions.createBuyboxRecovery(parent), null);
    assert.equal(posts[m], 0);
  });
}

// No provider I/O. The fault injection is at the pool checkout boundary.
for (const marketplace of ["TRENDYOL", "HEPSIBURADA"]) {
  test(
    marketplace +
      ": pool pressure never requires a second client for claim or final ordinary settings",
    async () => {
      const [action] = (await generate(marketplace)).items;
      await approval.approve(action.id, "human");
      const settings = repricer.settings;
      const read = settings.getAll.bind(settings);
      const clients = [];
      settings.getAll = async (connection) => {
        if (connection === db || !connection)
          throw new Error("timeout exceeded when trying to connect");
        clients.push(connection);
        return read(connection);
      };
      await executors[marketplace].apply(action.id, "worker");
      assert.equal(clients.length, 2);
      assert.equal(posts[marketplace], 1);
      assert.equal((await actions.get(action.id)).status, "AWAITING_RESULT");
    },
  );
  test(
    marketplace +
      ": pool pressure does not strand the caller ticket after the receipt commit",
    async () => {
      const [action] = (await generate(marketplace)).items;
      await approval.approve(action.id, "human");
      const record = actions.recordSubmission.bind(actions);
      let accepted = false;
      actions.recordSubmission = async (...args) => {
        const result = await record(...args);
        accepted = true;
        return result;
      };
      let extra = 0;
      const owner = new PriceDispatchGate(db, (work) => {
        if (accepted) {
          extra++;
          throw new Error("timeout exceeded when trying to connect");
        }
        return actions.withTransaction(work);
      });
      executors[marketplace].dispatchGate = owner;
      await executors[marketplace].apply(action.id, "worker");
      const saved = await actions.get(action.id);
      assert.ok(saved.batch_id);
      assert.equal(saved.status, "AWAITING_RESULT");
      assert.equal(extra, 0);
      assert.deepEqual((await gate.status()).tickets, []);
      assert.equal(posts[marketplace], 1);
    },
  );
  test(
    marketplace +
      ": pool pressure never authorizes a stale settings snapshot queued behind the gate",
    async () => {
      const [action] = (await generate(marketplace)).items;
      await approval.approve(action.id, "human");
      let count = 0;
      const owner = new PriceDispatchGate(db, (work) => {
        if (++count !== 2) return actions.withTransaction(work);
        return db
          .query(
            "UPDATE system_settings SET value='true' WHERE key='global_dry_run'",
          )
          .then(() => actions.withTransaction(work));
      });
      executors[marketplace].dispatchGate = owner;
      await assert.rejects(executors[marketplace].apply(action.id, "worker"), {
        code: "PRICE_EVIDENCE_CHANGED",
      });
      assert.equal((await actions.get(action.id)).status, "STALE");
      assert.equal(posts[marketplace], 0);
      assert.deepEqual((await gate.status()).tickets, []);
    },
  );
  test(
    marketplace +
      ": ticket owner change during POST preserves the new owner and the receipt",
    async () => {
      const [action] = (await generate(marketplace)).items;
      await approval.approve(action.id, "human");
      const response = barrier();
      provider[marketplace].beforeResponse = async () => {
        await response.ready;
        await db.query(
          `UPDATE system_settings SET value=jsonb_set(value,'{tickets,0,owner}','"other-instance"'::jsonb) WHERE key='price_dispatch_gate_v1'`,
        );
      };
      const applying = executors[marketplace].apply(action.id, "worker");
      response.resolve();
      await applying;
      const saved = await actions.get(action.id);
      assert.equal(saved.status, "AWAITING_RESULT");
      assert.ok(saved.api_response?.dispatchReceipt);
      const state = await gate.setClosed(true);
      assert.equal(state.quiescent, false);
      assert.equal(state.tickets[0].owner, "other-instance");
      await assert.rejects(gate.setClosed(false));
      assert.equal(posts[marketplace], 1);
    },
  );
  test(
    marketplace +
      ": ticket write failure after durable receipt never rolls back acceptance or repeats POST",
    async () => {
      const [action] = (await generate(marketplace)).items;
      await approval.approve(action.id, "human");
      const record = actions.recordSubmission.bind(actions);
      actions.recordSubmission = async (...args) => {
        const saved = await record(...args);
        // Database-side failure specific to ticket retirement. The receipt must
        // already be committed even when the final write is rejected.
        await args
          .at(-1)
          .query(
            `ALTER TABLE system_settings ADD CONSTRAINT test_keep_ticket CHECK (key<>'price_dispatch_gate_v1' OR jsonb_array_length(value->'tickets')>0)`,
          );
        return saved;
      };
      try {
        await executors[marketplace].apply(action.id, "worker");
        const saved = await actions.get(action.id);
        assert.equal(saved.status, "AWAITING_RESULT");
        assert.ok(saved.api_response?.dispatchReceipt);
        await db.query(
          "ALTER TABLE system_settings DROP CONSTRAINT test_keep_ticket",
        );
        const state = await gate.setClosed(true);
        assert.equal(state.quiescent, false);
        assert.equal(state.tickets.length, 1);
        assert.equal(state.tickets[0].owner, gate.owner);
        await assert.rejects(gate.setClosed(false));
        await assert.rejects(
          executors[marketplace].apply(action.id, "worker"),
          { code: "PRICE_DISPATCH_PAUSED" },
        );
        assert.equal(posts[marketplace], 1);
      } finally {
        await db.query(
          "ALTER TABLE system_settings DROP CONSTRAINT IF EXISTS test_keep_ticket",
        );
      }
    },
  );
}

for (const marketplace of ["TRENDYOL", "HEPSIBURADA"]) {
  test(
    marketplace +
      ": a late receipt obtained after the final GET wins over a queued dispatch",
    async () => {
      const [action] = (await generate(marketplace)).items;
      await approval.approve(action.id, "human");
      let n = 0;
      executors[marketplace].dispatchGate = new PriceDispatchGate(
        db,
        async (work) => {
          if (++n === 2)
            await actions.withTransaction((client) =>
              actions.recordSubmission(
                action.id,
                marketplace,
                "prior-confirmation",
                "prior-owner",
                { dispatchReceipt: { outcome: "ACCEPTED" } },
                client,
              ),
            );
          return actions.withTransaction(work);
        },
      );
      await assert.rejects(executors[marketplace].apply(action.id, "worker"), {
        code: "ACTION_STATE_CHANGED",
      });
      assert.equal(posts[marketplace], 0);
      assert.equal(
        (await actions.get(action.id)).batch_id,
        "prior-confirmation",
      );
      assert.equal((await actions.get(action.id)).status, "AWAITING_RESULT");
      await assert.rejects(executors[marketplace].apply(action.id, "worker"), {
        code: "DUPLICATE_APPLY",
      });
      assert.equal(posts[marketplace], 0);
    },
  );
}

for (const marketplace of ["TRENDYOL", "HEPSIBURADA"]) {
  for (const [name, query] of [
    [
      "cost",
      "UPDATE products SET calculated_product_cost=1400 WHERE marketplace=$1 AND barcode='VERIFY'",
    ],
    [
      "profit policy",
      "UPDATE product_settings SET minimum_profit_tl=730 WHERE marketplace=$1 AND barcode='VERIFY'",
    ],
    [
      "mode",
      "UPDATE product_settings SET mode='MANUAL' WHERE marketplace=$1 AND barcode='VERIFY'",
    ],
    [
      "tariff",
      "UPDATE shipping_costs SET cost_ex_vat=500,cost_inc_vat=600 WHERE marketplace=$1",
    ],
  ]) {
    test(
      marketplace + ": queued gate sees changed " + name + " after final GET",
      async () => {
        const [action] = (await generate(marketplace)).items;
        await approval.approve(action.id, "human");
        let count = 0;
        executors[marketplace].dispatchGate = new PriceDispatchGate(
          db,
          async (work) => {
            if (++count === 2)
              assert.equal((await db.query(query, [marketplace])).rowCount, 1);
            return actions.withTransaction(work);
          },
        );
        await assert.rejects(executors[marketplace].apply(action.id, "worker"));
        assert.ok(count >= 2);
        assert.equal((await actions.get(action.id)).status, "STALE");
        assert.equal(posts[marketplace], 0);
        assert.deepEqual((await gate.status()).tickets, []);
      },
    );
  }
}

// Run the real job wrappers, including stale approvals rejected before claim.
for (const m of ["TRENDYOL", "HEPSIBURADA"]) {
  const failName =
    m === "TRENDYOL" ? "PRICE_ACTION_FAILED" : "HB_PRICE_ACTION_FAILED";
  for (const stage of ["PENDING", "APPROVED", "audit down", "lost claim"]) {
    test(m + ": atomic journal for automation error at " + stage, async () => {
      const { createContainer } = require("../../src/container");
      const {
        AuditRepository,
      } = require("../../src/repositories/audit.repository");
      const journal = new AuditRepository(db);
      await db.query("DELETE FROM audit_logs");
      const [action] = (await generate(m)).items;
      const start = stage === "PENDING" ? "PENDING" : "APPROVED";
      if (start === "APPROVED") await approval.approve(action.id, "system");
      const event = journal.record.bind(journal);
      let attempts = 0;
      journal.record = async (entry, client) => {
        if (entry.action === failName) {
          attempts++;
          if (stage === "audit down")
            throw new Error("injected failure audit outage");
        }
        return event(entry, client);
      };
      approval.audit = journal;
      const callbacks = new Map();
      createContainer({
        db,
        actions,
        products,
        repricer,
        audit: journal,
        actionService: approval,
        trendyol: approval.trendyol,
        hepsiburadaActionService: executors.HEPSIBURADA,
        hepsiburada: executors.HEPSIBURADA.hepsiburada,
        learning: learning.TRENDYOL,
        hepsiburadaLearning: learning.HEPSIBURADA,
        jobService: { register: (name, fn) => callbacks.set(name, fn) },
      });
      repricer.generate = async () => ({ items: [], created: 0, skipped: 0 });
      await db.query(
        "UPDATE products SET calculated_product_cost=calculated_product_cost+40 WHERE marketplace=$1",
        [m],
      );
      const job = callbacks.get(
        m === "TRENDYOL"
          ? "run-auto-repricer"
          : "run-auto-hepsiburada-repricer",
      );
      if (stage === "lost claim") {
        const get = actions.get.bind(actions);
        actions.get = async (...args) => {
          const result = await get(...args);
          if (result.status === "APPROVED")
            await db.query(
              "UPDATE repricer_actions SET status='SENDING' WHERE id=$1",
              [action.id],
            );
          return result;
        };
      }
      if (stage === "audit down")
        await assert.rejects(job(), /injected failure audit outage/);
      else assert.equal((await job()).failed, 1);
      const expected =
        stage === "audit down"
          ? start
          : stage === "lost claim"
            ? "SENDING"
            : "FAILED";
      assert.equal((await actions.get(action.id)).status, expected);
      const { rowCount } = await db.query(
        "SELECT id FROM audit_logs WHERE entity_type='repricer_action' AND action=$1 AND entity_id=$2",
        [failName, String(action.id)],
      );
      assert.equal(rowCount, expected === "FAILED" ? 1 : 0);
      assert.equal(attempts, stage === "lost claim" ? 0 : 1);
      assert.equal(posts[m], 0);
    });
  }
  for (const kind of ["FAILED", "STALE"]) {
    test(
      m +
        ": atomic journal skips preflight " +
        kind +
        " if another transaction already recorded the receipt",
      async () => {
        const [a] = (await generate(m)).items;
        await approval.approve(a.id, "human");
        const real = actions.updateStatus.bind(actions);
        let interrupts = 0;
        actions.updateStatus = async (id, status, ...args) => {
          if (status === kind) {
            interrupts++;
            await actions.withTransaction((client) =>
              actions.recordSubmission(
                id,
                m,
                "earlier-acceptance",
                "other",
                { dispatchReceipt: { outcome: "ACCEPTED" } },
                client,
              ),
            );
          }
          return real(id, status, ...args);
        };
        if (kind === "FAILED") provider[m].missing = true;
        else provider[m].price = 999;
        await assert.rejects(executors[m].apply(a.id, "human"), {
          code:
            kind === "FAILED"
              ? "MARKET_PRODUCT_NOT_FOUND"
              : "MARKET_PRICE_MISMATCH",
        });
        assert.equal(interrupts, 1);
        const row = await actions.get(a.id);
        assert.equal(row.status, "AWAITING_RESULT");
        assert.equal(row.batch_id, "earlier-acceptance");
        assert.equal(
          events.filter((e) => e.action === failName.replace("FAILED", kind))
            .length,
          0,
        );
        assert.equal(posts[m], 0);
      },
    );
  }
  for (const result of ["SUCCESS", "FAILED"]) {
    test(
      m +
        ": atomic journal retains the receipt on verification " +
        result +
        " audit outage",
      async () => {
        const a = await submitted(m, 2);
        provider[m].status = result;
        provider[m].price = Number(a.proposed_price);
        const record = learning[m].audit.record;
        const eventName =
          result === "SUCCESS"
            ? "PRICE_ACTION_VERIFIED"
            : "PRICE_ACTION_VERIFICATION_FAILED";
        learning[m].audit.record = async () => {
          throw new Error("verification audit unavailable");
        };
        const failed = await learning[m].verifyPendingActions(a.id);
        assert.equal(failed.errors, 1);
        const state = await actions.get(a.id);
        assert.equal(state.status, "AWAITING_RESULT");
        assert.equal(state.batch_id, a.batch_id);
        assert.deepEqual(
          state.api_response.dispatchReceipt,
          a.api_response.dispatchReceipt,
        );
        assert.equal(state.verified_at, null);
        assert.equal(
          Number((await products.get(a.barcode, m)).my_price),
          Number(a.old_price),
        );
        learning[m].audit.record = record;
        await learning[m].verifyPendingActions(a.id);
        assert.equal((await actions.get(a.id)).status, result);
        assert.equal(events.filter((e) => e.action === eventName).length, 1);
        assert.equal(posts[m], 1);
      },
    );
  }
  test(
    m + ": atomic journal writes only one verification when readers overlap",
    async () => {
      const a = await submitted(m, 2);
      provider[m].status = "SUCCESS";
      provider[m].price = Number(a.proposed_price);
      const pending = actions.pendingVerifications.bind(actions);
      actions.pendingVerifications = async () => [a];
      try {
        await learning[m].verifyPendingActions(a.id);
        await learning[m].verifyPendingActions(a.id);
      } finally {
        actions.pendingVerifications = pending;
      }
      assert.equal((await actions.get(a.id)).status, "SUCCESS");
      assert.equal(
        events.filter((e) => e.action === "PRICE_ACTION_VERIFIED").length,
        1,
      );
      assert.equal(posts[m], 1);
    },
  );
}

for (const m of ["TRENDYOL", "HEPSIBURADA"]) {
  test(
    m + ": a racing receipt survives late provider error bookkeeping",
    async () => {
      const [a] = (await generate(m)).items;
      await approval.approve(a.id, "human");
      provider[m].postError = true;
      provider[m].beforeResponse = () =>
        actions.withTransaction((client) =>
          actions.recordSubmission(
            a.id,
            m,
            "already-received",
            "response",
            { dispatchReceipt: { outcome: "ACCEPTED" } },
            client,
          ),
        );
      await assert.rejects(executors[m].apply(a.id, "worker"), {
        code:
          m === "TRENDYOL"
            ? "TY_SUBMISSION_OUTCOME_UNKNOWN"
            : "HB_SUBMISSION_OUTCOME_UNKNOWN",
      });
      const saved = await actions.get(a.id);
      assert.equal(saved.status, "AWAITING_RESULT");
      assert.equal(saved.api_response.dispatchReceipt.outcome, "ACCEPTED");
      assert.equal(saved.batch_id, "already-received");
      assert.equal(
        events.some((e) => e.action === "HB_PRICE_SUBMISSION_UNKNOWN"),
        false,
      );
      assert.equal(posts[m], 1);
      await assert.rejects(executors[m].apply(a.id, "worker"), {
        code: "DUPLICATE_APPLY",
      });
      assert.equal(posts[m], 1);
    },
  );
}

// D1. Only the two authenticated human price entry paths may leave the
// shipping gap downwards. These use the real repositories and a mock seller.
async function bandCase({
  current = 360,
  cost = 120,
  desi = 3,
  target = 50,
  mode = "AUTOMATIC",
} = {}) {
  const {
    calculateMinimumPrice,
    calculateNetProfit,
  } = require("../../src/domain/pricing");
  const { priceShipping } = require("../../src/domain/shipping-policy");
  const x = {
    marketplace: "TRENDYOL",
    carrier: "TEX",
    desi,
    productCost: cost,
    commissionRate: 17,
    shippingCost: 120.24,
    packagingCost: 15,
    serviceFee: 10,
    targetProfit: target,
  };
  const minimum = calculateMinimumPrice(x);
  const ship = priceShipping({ ...x, salePrice: current });
  const profit = calculateNetProfit({
    ...x,
    shippingCost: ship,
    salePrice: current,
  });
  const auto = mode === "AUTOMATIC";
  await db.query(
    `UPDATE system_settings SET value='"TEX"' WHERE key='default_carrier'`,
  );
  await db.query(
    `UPDATE shipping_costs SET carrier='TEX',desi_kg=$1,cost_inc_vat=120.24 WHERE marketplace='TRENDYOL'`,
    [desi],
  );
  await db.query(
    `UPDATE products SET my_price=$1,list_price=$1,min_price=$2,buybox_price=$1::numeric-2,second_price=$1,calculated_product_cost=$3,desi=$4,packaging_cost=15,service_fee=10,target_profit=$5,calculated_shipping_cost=$6,calculated_net_profit=$7,auto_update=$8 WHERE marketplace='TRENDYOL'`,
    [current, minimum, cost, desi, target, ship, profit, auto],
  );
  await db.query(
    `UPDATE product_settings SET mode=$1,auto_update=$2,minimum_profit_tl=$3 WHERE marketplace='TRENDYOL'`,
    [mode, auto, target],
  );
  provider.TRENDYOL.price = current;
  return { minimum, profit };
}
const enterManual = (price, options = {}) =>
  repricer.manualAction("VERIFY", price, "operator", {
    marketplace: "TRENDYOL",
    ...options,
  });
const manualDeny = async (price, code, options) =>
  assert.rejects(
    enterManual(price, options),
    (e) => e.code === "SAFETY_BLOCKED" && e.message.includes(code),
  );

for (const mode of ["AUTOMATIC", "MANUAL"])
  test(
    "D1 explicit 360 to 349.99, target shipping, approval, receipt and verification in " +
      mode,
    async (t) => {
      const x = await bandCase({ mode });
      t.after(() =>
        db.query(`
        DELETE FROM product_cost_mappings WHERE cost_item_code='D1-ANON';
        DELETE FROM cost_items WHERE item_code='D1-ANON';
        DELETE FROM packaging_rules WHERE profile_name='D1Box'`),
      );
      const {
        CostEngineService,
      } = require("../../src/services/cost-engine.service");
      actions.costEngine = new CostEngineService(db);
      await db.query(`
        DELETE FROM packaging_rules WHERE profile_name='D1Box';
        INSERT INTO packaging_rules(marketplace,min_desi,max_desi,packaging_cost,profile_name,rule_scope,priority,active)
          VALUES('TRENDYOL',0,10,15,'D1Box','DESI',0,TRUE);
        INSERT INTO cost_items(item_code,item_name,unit_cost,unit_desi)
          VALUES('D1-ANON','Fixture',60,1.5) ON CONFLICT DO NOTHING;
        INSERT INTO product_cost_mappings(marketplace,barcode,cost_item_code,quantity)
          VALUES('TRENDYOL','VERIFY','D1-ANON',2)`);
      await actions.costEngine.recalculate("VERIFY", db, "TRENDYOL");
      assert.deepEqual(x, { minimum: 348.78, profit: 33.56 });
      const a = await enterManual(349.99);
      assert.equal(a.source, "MANUAL");
      assert.equal(a.status, "PENDING");
      assert.equal(+a.expected_profit, 51);
      assert.equal(a.safety_checks.targetShipping, 94.49);
      assert.equal(a.safety_checks.recovery, false);
      assert.equal((await enterManual(349.99)).id, a.id);
      await assert.rejects(approval.apply(a.id, "operator"), {
        code: "ACTION_NOT_APPROVED",
      });
      if (mode === "MANUAL") await approval.approveMany([a.id], "human");
      else await approval.approve(a.id, "human");
      await approval.apply(a.id, "worker");
      assert.equal((await actions.get(a.id)).status, "AWAITING_RESULT");
      provider.TRENDYOL.price = 349.99;
      provider.TRENDYOL.status = "SUCCESS";
      await learning.TRENDYOL.verifyPendingActions(a.id);
      const done = await actions.get(a.id);
      assert.ok(done.batch_id && done.verified_at);
      const refreshed = await products.get("VERIFY", "TRENDYOL");
      assert.equal(+refreshed.my_price, 349.99);
      assert.equal(+refreshed.calculated_shipping_cost, 94.49);
      assert.equal(+refreshed.calculated_net_profit, 51);
      assert.equal(+refreshed.min_price, 348.78);
      assert.equal(done.status, "SUCCESS");
      await assert.rejects(approval.apply(a.id, "operator"), {
        code: "DUPLICATE_APPLY",
      });
      assert.equal(posts.TRENDYOL, 1);
      assert.equal(posts.HEPSIBURADA, 0);
    },
  );
test("D1 350 and 348.77 remain unsafe, automatic strategy keeps the upper recovery even under operator approval", async () => {
  await bandCase();
  await manualDeny(350, "MIN_PROFIT_TL_VIOLATION");
  await manualDeny(348.77, "BELOW_MIN_PRICE");
  const [a] = (await generate("TRENDYOL")).items;
  assert.equal(a.action, "MIN_FIYATA_TOPARLA");
  assert.equal(+a.proposed_price, 379.81);
  await approval.approveMany([a.id], "operator");
  assert.equal((await actions.get(a.id)).source, "AUTO");
  assert.equal(posts.TRENDYOL, 0);
});
test("D1 edited AUTO recovery must use the new express target, not a stale upward bound", async () => {
  await bandCase();
  const [a] = (await generate("TRENDYOL")).items;
  assert.equal(+a.min_price, 379.81);
  await db.query(
    "UPDATE product_settings SET minimum_price=350 WHERE marketplace='TRENDYOL'",
  );
  await assert.rejects(
    approval.editAndApprove(a.id, { proposedPrice: 349.99 }, "human"),
    { code: "STALE_PREVIEW" },
  );
  await db.query(
    "UPDATE product_settings SET minimum_price=NULL WHERE marketplace='TRENDYOL'",
  );
  await assert.rejects(
    approval.editAndApprove(
      a.id,
      { proposedPrice: 350, source: "MANUAL" },
      "human",
    ),
    { code: "STALE_PREVIEW" },
  );
  const b = await approval.editAndApprove(
    a.id,
    { proposedPrice: 349.99, source: "AUTO" },
    "human",
  );
  assert.equal(b.source, "MANUAL_EDIT");
  assert.equal(+b.min_price, 348.78);
  assert.equal(+b.expected_profit, 51);
  assert.equal(b.safety_checks.targetShipping, 94.49);
  assert.equal(b.safety_checks.previousProposedPrice, 379.81);
  await approval.apply(a.id, "worker");
  assert.equal(posts.TRENDYOL, 1);
});
test("D1 199.99 versus 200 uses its own fee and preserves special target and per-action rules", async () => {
  await bandCase({ current: 205, cost: 35, target: 17.5 });
  await manualDeny(200, "MIN_PROFIT_TL_VIOLATION");
  const a = await enterManual(199.99);
  assert.equal(a.safety_checks.targetShipping, 88);
  assert.equal(+a.expected_profit, 17.99);
  await db.query(
    "UPDATE product_settings SET minimum_profit_tl=18 WHERE marketplace='TRENDYOL'",
  );
  await manualDeny(199.99, "MIN_PROFIT_TL_VIOLATION");
  await db.query(
    "UPDATE product_settings SET minimum_profit_tl=17.5,max_single_change_pct=1 WHERE marketplace='TRENDYOL'",
  );
  await manualDeny(199.99, "SINGLE_CHANGE_LIMIT");
});
test("D1 10 inclusive, 11 excluded and missing tariff not guessed", async () => {
  await bandCase({ desi: 10 });
  assert.equal((await enterManual(349.99)).safety_checks.targetShipping, 94.49);
  await bandCase({ desi: 11 });
  await manualDeny(349.99, "BELOW_MIN_PRICE");
  await db.query("DELETE FROM shipping_costs WHERE marketplace='TRENDYOL'");
  await manualDeny(349.99, "COST_INCOMPLETE");
});
test("D1 direction alone cannot block an explicitly entered profitable target from a current loss or capped upward recovery", async () => {
  await bandCase({ current: 355, cost: 156, target: 10 });
  await db.query(
    "UPDATE product_settings SET maximum_price=350 WHERE marketplace='TRENDYOL'",
  );
  const a = await enterManual(349.99);
  assert.ok(+a.net_profit_before < 0);
  assert.ok(+a.expected_profit >= 10);
  await approval.approve(a.id, "human");
  await approval.apply(a.id, "worker");
  assert.equal(posts.TRENDYOL, 1);
});
test("D1 unchanged band and HB explicit inputs keep ordinary limits and fees", async () => {
  await bandCase({ current: 399 });
  const a = await enterManual(385);
  assert.equal(a.safety_checks.targetShipping, 120.24);
  await manualDeny(397, "CHANGE_TOO_SMALL");
  await db.query(
    `UPDATE system_settings SET value='"VERIFY-CARRIER"' WHERE key='default_carrier'`,
  );
  await db.query(
    `UPDATE shipping_costs SET carrier='VERIFY-CARRIER' WHERE marketplace='TRENDYOL'`,
  );
  const b = await enterManual(930, { marketplace: "HEPSIBURADA" });
  assert.equal(b.safety_checks.targetShipping, 141.96);
  await manualDeny(740, "BELOW_MIN_PRICE", { marketplace: "HEPSIBURADA" });
  await assert.rejects(approval.approveMany([a.id, b.id], "human"), {
    code: "STALE_PREVIEW",
  });
  assert.equal((await actions.get(b.id)).status, "PENDING");
  await approval.approve(b.id, "human");
  await executors.HEPSIBURADA.apply(b.id, "worker");
  assert.equal(posts.HEPSIBURADA, 1);
  assert.equal(posts.TRENDYOL, 0);
});
test("D1 recovery and rollback never inherit the human exception", async () => {
  await bandCase();
  await manualDeny(349.99, "NO_SAFE_PRICE", {
    source: "ROLLBACK",
    revertsActionId: 22,
  });
  const a = await enterManual(349.99);
  await approval.approve(a.id, "operator");
  await db.query("UPDATE repricer_actions SET source='WEB' WHERE id=$1", [
    a.id,
  ]);
  await assert.rejects(
    approval.apply(a.id, "operator"),
    (e) => e.code === "SAFETY_BLOCKED" && e.message.includes("NO_SAFE_PRICE"),
  );
  assert.equal(posts.TRENDYOL, 0);
});
test("D1 rejects incomplete costs, changed snapshot before approval or after approval, even when still profitable", async () => {
  await bandCase();
  await db.query(
    "UPDATE products SET data_complete=false WHERE marketplace='TRENDYOL'",
  );
  await manualDeny(349.99, "COST_INCOMPLETE");
  await db.query(
    "UPDATE products SET data_complete=true,calculated_product_cost=0 WHERE marketplace='TRENDYOL'",
  );
  await manualDeny(349.99, "COST_INCOMPLETE");
  await bandCase();
  const a = await enterManual(349.99);
  await db.query(
    "UPDATE products SET calculated_product_cost=120.5 WHERE marketplace='TRENDYOL'",
  );
  await assert.rejects(approval.approve(a.id, "human"), {
    code: "STALE_PREVIEW",
  });
  await assert.rejects(approval.approveMany([a.id], "human"), {
    code: "STALE_PREVIEW",
  });
  await bandCase();
  await approval.approve(a.id, "human");
  await db.query(
    "UPDATE products SET calculated_product_cost=119 WHERE marketplace='TRENDYOL'",
  );
  await assert.rejects(
    approval.apply(a.id, "worker"),
    (e) => e.code === "STALE_PREVIEW" || e.message.includes("STALE_PREVIEW"),
  );
  assert.equal(posts.TRENDYOL, 0);
});
for (const guard of ["gate", "own", "tariff", "active"])
  test("D1 final check protects " + guard, async () => {
    await bandCase();
    const a = await enterManual(349.99);
    await approval.approve(a.id, "human");
    if (guard === "active")
      await actions.create({
        ...a,
        status: "SENDING",
        idempotency_key: "active-risk",
      });
    if (guard === "gate") await gate.setClosed(true);
    if (guard === "own") provider.TRENDYOL.price = 345;
    if (guard === "tariff")
      provider.TRENDYOL.onRead = () =>
        db.query(
          "UPDATE shipping_costs SET cost_inc_vat=119 WHERE marketplace='TRENDYOL'",
        );
    try {
      await assert.rejects(approval.apply(a.id, "worker"), {
        code: {
          active: "OPEN_ACTION_EXISTS",
          gate: "PRICE_DISPATCH_PAUSED",
          own: "MARKET_PRICE_MISMATCH",
          tariff: "PRICE_EVIDENCE_CHANGED",
        }[guard],
      });
      assert.equal(posts.TRENDYOL, 0);
    } finally {
      if (guard === "gate") await gate.setClosed(false);
    }
  });

test("D1 safe manual proposal cannot replace automatic authority through an unrelated setting, actor or recovery", async () => {
  await bandCase();
  const product = await products.get("VERIFY", "TRENDYOL");
  const { inspectTarget } = require("../../src/domain/candidate-economics");
  const { safetyCheck } = require("../../src/domain/repricer");
  const proposed = 349.99;
  const info = inspectTarget(product, product.settings, proposed);
  const request = {
    product,
    settings: product.settings,
    global: await repricer.globalSettings(),
    proposal: {
      action: "FIYAT_DUSUR",
      proposedPrice: proposed,
      expectedProfit: info.profit,
    },
    manual: true,
  };
  const lockedAction = {
    source: "MANUAL_EDIT",
    safety_checks: { economicFingerprint: info.fingerprint },
  };
  assert.equal(safetyCheck({ ...request, lockedAction }).safe, true);
  for (const change of [
    { settings: { ...product.settings, mode: "MANUAL" } },
    { manual: false, manualPriceEntry: true },
    { manualPriceEntry: true, automaticRecovery: true },
    {
      lockedAction: { ...lockedAction, source: "WEB" },
      manualPriceEntry: true,
    },
    { lockedAction: { ...lockedAction, source: "JOB" } },
    { lockedAction: { ...lockedAction, reverts_action_id: 1 } },
    ...["ownFloor", "independent"].map((k) => ({
      lockedAction: {
        ...lockedAction,
        safety_checks: { ...lockedAction.safety_checks, [k]: {} },
      },
    })),
  ])
    assert.ok(
      safetyCheck({ ...request, ...change }).failures.includes("NO_SAFE_PRICE"),
    );
});

// Integration boundary between R4C and the last, serialized dispatch check.
for (const m of ["TRENDYOL", "HEPSIBURADA"]) {
  for (const late of ["parent", "child", "policy"])
    test(
      "R4C queued gate: " + m + " rechecks " + late + " before submission",
      async () => {
        const { old, generateNew } = await recoverySetup(m);
        const executor = executors[m];
        if (m === "HEPSIBURADA") {
          executor.uploadBackpressure = new HepsiburadaUploadBackpressure(
            actions.withTransaction,
            "isolated",
          );
          executor.hepsiburada.readCommissionForPrice = async () => ({
            merchantId: "test",
            merchantSku: "VERIFY",
            hbSku: "HB-VERIFY",
            rate: 17,
            quotedPrice: 550,
            source: "HEPSIBURADA_COMMISSION_API",
            requestScope: "AUTHENTICATED_MERCHANT_GET",
            checkedAt: new Date(repricer.independent.now()).toISOString(),
            vatBasis: "EXCLUDED",
          });
        }
        const id = await generateNew();
        let n = 0;
        executor.dispatchGate = new PriceDispatchGate(db, async (work) => {
          if (++n === 2) {
            if (late === "policy") {
              await db.query(
                "UPDATE product_settings SET minimum_profit_tl=370 WHERE marketplace=$1 AND barcode='VERIFY'",
                [m],
              );
            } else {
              await actions.withTransaction((client) =>
                actions.recordSubmission(
                  late === "parent" ? old.id : id,
                  m,
                  "prior-confirmation",
                  "prior-owner",
                  { dispatchReceipt: { outcome: "ACCEPTED" } },
                  client,
                ),
              );
            }
          }
          return actions.withTransaction(work);
        });
        await assert.rejects(executor.apply(id, "system"), {
          code:
            late === "parent"
              ? "HISTORY_CHANGED"
              : late === "child"
                ? "ACTION_STATE_CHANGED"
                : "PRICE_EVIDENCE_CHANGED",
        });
        assert.ok(n >= 2);
        assert.equal(posts[m], 0);
        if (late !== "policy") {
          const receipt = await actions.get(late === "parent" ? old.id : id);
          assert.equal(receipt.batch_id, "prior-confirmation");
          assert.equal(receipt.status, "AWAITING_RESULT");
        }
        if (late !== "parent")
          assert.equal((await actions.get(old.id)).status, "SENDING");
        assert.deepEqual((await gate.status()).tickets, []);
      },
    );
}

// A review already owns the transaction while checking a rank-one probe.
// The probe must share the snapshot and must not borrow another connection.
for (const pending of [false, true])
  test(
    "R4C: rank-one profit is outside the floor-only scope, pending=" + pending,
    async () => {
      const { tick, advance } = await recoverySetup();
      await db.query(
        "UPDATE products SET my_price=900,calculated_net_profit=320,rank=1,buybox_price=900,second_price=945,third_price=956 WHERE marketplace='TRENDYOL'",
      );
      provider.TRENDYOL.price = 900;
      const first = await tick();
      assert.equal(first.status, "RECOVERY_FLOOR_ONLY");
      advance();
      if (pending)
        await db.query(
          "INSERT INTO repricer_actions(id,marketplace,barcode,old_price,proposed_price,status,source,action,rank_before,idempotency_key) VALUES(0,'TRENDYOL','VERIFY',880,900,'SUCCESS','AUTO','FIYAT_ARTIR',1,'earlier-probe')",
        );
      let borrowed = 0;
      actions.db = {
        query: (sql, args) => {
          if (sql.includes("SELECT ra.id,ra.status FROM repricer_actions ra")) {
            borrowed++;
            throw new Error("would require another pool client");
          }
          return db.query(sql, args);
        },
      };
      const second = await tick();
      assert.equal(borrowed, 0);
      assert.equal(second.status, "RECOVERY_FLOOR_ONLY");
      assert.equal(posts.TRENDYOL, 0);
    },
  );

// Stage 5. The only authority considered here is an independent upward
// decision at the current floor. These providers are in-memory fixtures.
function hbStage5Quote(m, current = 550) {
  const exec = executors[m];
  exec.uploadBackpressure = new HepsiburadaUploadBackpressure(
    actions.withTransaction,
    "isolated",
  );
  exec.hepsiburada.readCommissionForPrice = async () => ({
    merchantId: "test",
    merchantSku: "VERIFY",
    hbSku: "HB-VERIFY",
    rate: 17,
    quotedPrice: current,
    source: "HEPSIBURADA_COMMISSION_API",
    requestScope: "AUTHENTICATED_MERCHANT_GET",
    checkedAt: new Date(repricer.independent.now()).toISOString(),
    vatBasis: "EXCLUDED",
  });
}
for (const m of ["TRENDYOL", "HEPSIBURADA"]) {
  for (const [label, price, rank, bb] of [
    ["equal", 600, 2, 795],
    ["decrease", 810, 2, 765],
    ["retention", 810, 1, 810],
    ["higher after delayed POST", 960, 3, 781],
  ])
    test(
      "Stage 5 " + m + " holds " + label + " despite fresh Buybox",
      async () => {
        const { tick, advance, old } = await recoverySetup(m);
        if (m === "HEPSIBURADA") hbStage5Quote(m, price);
        await db.query(
          "UPDATE products SET my_price=$1,rank=$2,buybox_price=$3,second_price=880,third_price=902 WHERE marketplace=$4",
          [price, rank, bb, m],
        );
        let reads = 0;
        provider[m].price = price;
        provider[m].onRead = () => {
          reads++;
        };
        for (let i = 0; i < 3; i++) {
          assert.equal((await tick()).status, "RECOVERY_FLOOR_ONLY");
          advance();
        }
        assert.equal(reads, 0);
        assert.equal(posts[m], 0);
        assert.equal((await actions.openAutomationActions(m)).length, 0);
        assert.equal((await actions.get(old.id)).status, "SENDING");
      },
    );
  test(
    "Stage 5 " +
      m +
      " cannot edit, bulk approve or carry human permission into a recovery",
    async () => {
      const { tick, advance, old } = await recoverySetup(m);
      if (m === "HEPSIBURADA") hbStage5Quote(m);
      assert.equal((await tick()).status, "OBSERVE_AGAIN");
      advance();
      const { id } = await tick();
      assert.ok(id);
      for (const f of [
        () => approval.approve(id, "operator"),
        () => approval.approveMany([id], "operator"),
        () => approval.editAndApprove(id, { proposedPrice: 650 }, "operator"),
      ])
        await assert.rejects(f, { code: "REVIEW_OWNER" });
      const child = await actions.get(id);
      assert.equal(child.status, "PENDING");
      assert.equal(child.approved_by, null);
      assert.equal(+child.proposed_price, 600);
      assert.notEqual(child.idempotency_key, old.idempotency_key);
      assert.equal(posts[m], 0);
    },
  );
  test(
    "Stage 5 " +
      m +
      " higher own price at the last GET cannot trigger a decrease",
    async () => {
      const { generateNew, old } = await recoverySetup(m);
      if (m === "HEPSIBURADA") hbStage5Quote(m);
      const id = await generateNew();
      provider[m].price = 670;
      await assert.rejects(executors[m].apply(id, "system"), {
        code: "MARKET_PRICE_MISMATCH",
      });
      assert.equal(posts[m], 0);
      assert.equal((await actions.get(old.id)).status, "SENDING");
    },
  );
  test(
    "Stage 5 " + m + " changed minimum before claim cancels the old intent",
    async () => {
      const { generateNew, old } = await recoverySetup(m);
      if (m === "HEPSIBURADA") hbStage5Quote(m);
      const id = await generateNew();
      await db.query(
        "UPDATE products SET min_price=520,calculated_min_price=520 WHERE marketplace=$1",
        [m],
      );
      await assert.rejects(executors[m].apply(id, "system"));
      assert.equal(posts[m], 0);
      assert.equal((await actions.get(old.id)).status, "SENDING");
    },
  );
  test(
    "Stage 5 " +
      m +
      " no child from a missing recipe, invalid ownership or delayed receipt",
    async () => {
      const { advance, tick, old } = await recoverySetup(m);
      await db.query(
        "DELETE FROM product_cost_mappings WHERE barcode='VERIFY' AND marketplace=$1",
        [m],
      );
      assert.equal((await tick()).status, "RECIPE_CHANGED");
      await db.query(
        "INSERT INTO product_cost_mappings(marketplace,barcode,cost_item_code,quantity) VALUES($1,'VERIFY','RC',1)",
        [m],
      );
      advance();
      provider[m].wrongIdentity = true;
      assert.equal((await tick()).status, "LISTING_IDENTITY");
      advance();
      provider[m].wrongIdentity = false;
      if (m === "HEPSIBURADA") hbStage5Quote(m);
      assert.equal((await tick()).status, "OBSERVE_AGAIN");
      await db.query(
        "UPDATE repricer_actions SET batch_id='delayed' WHERE id=$1",
        [old.id],
      );
      advance();
      assert.equal((await tick()).status, "HISTORY_CHANGED");
      assert.equal((await actions.openAutomationActions(m)).length, 0);
      assert.equal(posts[m], 0);
    },
  );
  test(
    "Stage 5 " + m + " cannot use a different target or hide another sender",
    async () => {
      const { tick, advance, old } = await recoverySetup(m);
      if (m === "HEPSIBURADA") hbStage5Quote(m);
      assert.equal((await tick()).status, "OBSERVE_AGAIN");
      await db.query(
        "INSERT INTO repricer_actions(marketplace,barcode,old_price,proposed_price,status,source,action,idempotency_key) VALUES($1,'VERIFY',550,800,'SENDING','AUTO','FIYAT_ARTIR','another-owner')",
        [m],
      );
      advance();
      assert.equal((await tick()).status, "OTHER_OWNER_OR_DEBT");
      assert.equal((await actions.get(old.id)).status, "SENDING");
      assert.equal(posts[m], 0);
    },
  );
  test(
    "Stage 5 " +
      m +
      " a first successful scoped rise does not grant a competitive follow-up",
    async () => {
      const { generateNew, tick, advance, create, old } =
        await recoverySetup(m);
      if (m === "HEPSIBURADA") hbStage5Quote(m);
      await receiptPackaging(m);
      const id = await generateNew();
      await executors[m].apply(id, "system");
      const before = await actions.get(id);
      assert.ok(before.api_response.dispatchReceipt);
      assert.equal(before.status, "AWAITING_RESULT");
      advance();
      assert.equal((await tick()).status, "OTHER_OWNER_OR_DEBT");
      provider[m].status = "SUCCESS";
      provider[m].price = 600;
      await learning[m].verifyPendingActions(id);
      assert.equal((await actions.get(id)).status, "SUCCESS");
      repricer.independent = create();
      await db.query(
        "UPDATE products SET rank=1,buybox_price=600,second_price=680,third_price=690,buybox_updated_at=NOW() WHERE marketplace=$1",
        [m],
      );
      for (let i = 0; i < 2; i++) {
        advance();
        assert.equal((await tick()).status, "RECOVERY_FLOOR_ONLY");
      }
      assert.equal((await actions.get(old.id)).status, "SENDING");
      assert.equal((await actions.openAutomationActions(m)).length, 0);
      assert.equal(posts[m], 1);
    },
  );
}
test("Stage 5 HB requires the same listing on the last GET even with current competition", async () => {
  const m = "HEPSIBURADA";
  const { generateNew } = await recoverySetup(m);
  hbStage5Quote(m);
  const id = await generateNew();
  const hb = executors[m].hepsiburada;
  hb.readListingForPrice = async (input) => {
    assert.equal(input.requireExact, true);
    return {
      merchantSku: "OTHER",
      hbSku: "HB-VERIFY",
      price: 550,
      availableStock: 5,
    };
  };
  await assert.rejects(executors[m].apply(id, "system"), {
    code: "MARKET_IDENTITY_MISMATCH",
  });
  assert.equal(posts[m], 0);
});

for (const m of ["TRENDYOL", "HEPSIBURADA"]) {
  test(
    "Stage 5 " +
      m +
      " an explicit profit percentage also covers shipping, service and packaging",
    async () => {
      const { advance, tick, old } = await recoverySetup(m);
      if (m === "HEPSIBURADA") hbStage5Quote(m);
      await db.query(
        "UPDATE product_settings SET minimum_profit_pct=$2 WHERE marketplace=$1",
        [m, m === "TRENDYOL" ? 18 : 14],
      );
      for (let n = 0; n < 2; n++) {
        const result = await tick();
        assert.ok(
          ["RECOVERY_FLOOR_ONLY", "DECISION_UNSAFE", "CASH_DEFICIT"].includes(
            result.status,
          ),
          result.status,
        );
        advance();
      }
      assert.equal((await actions.get(old.id)).status, "SENDING");
      assert.equal((await actions.openAutomationActions(m)).length, 0);
      assert.equal(posts[m], 0);
    },
  );
}

test("Stage 5 HB finishes a due observation pair before the evidence expires across 18 scopes", async () => {
  const m = "HEPSIBURADA";
  const { scope, advance, tick, old } = await recoverySetup(m);
  hbStage5Quote(m);
  const worker = repricer.independent;
  const config = worker.config();
  const pending = Array.from({ length: 17 }, (_, n) => ({
    ...scope,
    actionId: scope.actionId + 1000 + n,
    barcode: "OTHER-" + n,
  }));
  worker.config = () => ({
    ...config,
    independentReviewScopes: [scope, ...pending],
  });
  const calls = [];
  const step = worker.tick.bind(worker);
  worker.tick = async (s) => {
    calls.push(s.barcode);
    return step(s);
  };
  assert.equal((await tick()).status, "OBSERVE_AGAIN");
  for (let i = 0; i < 11; i++) advance();
  const result = await tick();
  assert.deepEqual(calls, ["VERIFY", "VERIFY"]);
  assert.equal(result.status, "CREATED");
  assert.equal((await actions.get(result.id)).approved_by, null);
  assert.equal((await actions.get(old.id)).status, "SENDING");
  for (let i = 0; i < 11; i++) advance();
  await tick();
  assert.equal(calls[2], "OTHER-0");
  assert.equal(posts[m], 0);
});

for (const m of ["TRENDYOL", "HEPSIBURADA"]) {
  test(
    "Stage 5 " +
      m +
      " a delayed higher listing after verification is observed and cannot be repriced down",
    async () => {
      const { advance, tick, old, generateNew, create } = await recoverySetup(
        m,
        720,
      );
      if (m === "HEPSIBURADA") hbStage5Quote(m);
      await db.query(
        "UPDATE products SET rank=NULL,buybox_price=NULL,buybox_updated_at=NULL WHERE marketplace=$1",
        [m],
      );
      await receiptPackaging(m);
      const first = await generateNew();
      await executors[m].apply(first, "system");
      provider[m].price = 600;
      provider[m].status = "SUCCESS";
      await learning[m].verifyPendingActions(first);
      assert.equal((await actions.get(first)).status, "SUCCESS");
      repricer.independent = create();
      const {
        CostEngineService,
      } = require("../../src/services/cost-engine.service");
      actions.costEngine = new CostEngineService(db);
      provider[m].price = 720;
      advance();
      assert.equal((await tick()).status, "REASSESS_OWN_PRICE");
      const p = await products.get("VERIFY", m);
      assert.equal(+p.my_price, 720);
      assert.ok(+p.min_price > 0 && +p.min_price < 720);
      advance();
      assert.equal((await tick()).status, "RECOVERY_FLOOR_ONLY");
      assert.equal(posts[m], 1);
      assert.equal((await actions.openAutomationActions(m)).length, 0);
      assert.deepEqual(
        (await db.query("SELECT * FROM repricer_actions WHERE id=$1", [old.id]))
          .rows[0],
        old,
      );
    },
  );
}

// Reproduce two simultaneous gate tickets during the exact own-listing GET.
// A logged intention is not a provider submission.
async function busyChild() {
  const m = "HEPSIBURADA";
  const {
    AuditRepository,
  } = require("../../src/repositories/audit.repository");
  const audit = new AuditRepository(db);
  await db.query("DELETE FROM audit_logs WHERE entity_type='repricer_action'");
  approval.audit = audit;
  executors[m].audit = audit;
  const setup = await recoverySetup(m);
  hbStage5Quote(m);
  executors[m].hepsiburada.priceUploadMerchantScope = () => "isolated";
  const id = await setup.generateNew();
  let active, release, entered;
  const enteredPromise = new Promise((r) => {
    entered = r;
  });
  const released = new Promise((r) => {
    release = r;
  });
  provider[m].onRead = async () => {
    active = gate.run("other-worker", "TRENDYOL", async () => {
      entered();
      await released;
    });
    await enteredPromise;
  };
  try {
    await assert.rejects(executors[m].apply(id, "system"), {
      code: "DISPATCH_BUSY",
    });
  } finally {
    delete provider[m].onRead;
    release();
    await active;
  }
  const blocked = await actions.get(id);
  assert.equal(blocked.status, "FAILED");
  assert.equal(blocked.error, "DISPATCH_BUSY");
  assert.deepEqual(Object.keys(blocked.api_response), ["hbUploadScope"]);
  assert.equal(blocked.sent_at, null);
  assert.equal(posts[m], 0);
  return { ...setup, m, id, blocked };
}

test("Unsent HB: busy gate, restart and fresh independent decision without reusing a claim", async () => {
  const { advance, tick, old, create, id, m, blocked, scope } =
    await busyChild();
  repricer.independent = create();
  assert.equal((await gate.status()).tickets.length, 0);
  advance();
  const steps = await Promise.all([
    repricer.independent.tick(scope),
    create().tick(scope),
  ]);
  assert.deepEqual(steps.map((q) => q.status).sort(), [
    "NOT_DUE",
    "OBSERVE_AGAIN",
  ]);
  assert.equal(await tick(), undefined);
  advance();
  const answer = await tick();
  assert.equal(answer.status, "CREATED");
  const next = await actions.get(answer.id);
  assert.notEqual(next.id, blocked.id);
  assert.equal(next.status, "PENDING");
  assert.equal(next.approved_by, null);
  assert.notEqual(next.idempotency_key, blocked.idempotency_key);
  assert.equal(+next.proposed_price, 600);
  assert.equal(next.safety_checks.independent.parent, +old.id);
  assert.equal(posts[m], 0);
  await approval.approve(next.id, "system");
  await executors[m].apply(next.id, "system");
  assert.equal(posts[m], 1);
  assert.equal((await actions.get(next.id)).status, "AWAITING_RESULT");
  advance();
  assert.equal((await tick()).status, "OTHER_OWNER_OR_DEBT");
  provider[m].status = "SUCCESS";
  provider[m].price = 600;
  await learning[m].verifyPendingActions(next.id);
  assert.equal((await actions.get(next.id)).status, "SUCCESS");
  assert.deepEqual(await actions.get(id), blocked);
  assert.equal((await actions.get(old.id)).status, "SENDING");
  assert.equal(posts[m], 1);
});

const failedHold = {
  "batch without receipt":
    "update repricer_actions set batch_id='late' where id=$1",
  "receipt without batch":
    'update repricer_actions set api_response=api_response||\'{"dispatchReceipt":{"outcome":"ACCEPTED"}}\' where id=$1',
  "uncertain response":
    'update repricer_actions set api_response=api_response||\'{"dispatch":{"outcome":"UNKNOWN"}}\' where id=$1',
  "ambiguous empty receipt":
    "update repricer_actions set api_response=api_response||'{\"dispatchReceipt\":null}' where id=$1",
  verification: "update repricer_actions set verified_at=now() where id=$1",
  "sent time": "update repricer_actions set sent_at=now() where id=$1",
  "audit debt":
    "update repricer_actions set api_response=api_response||'{\"auditPending\":true}' where id=$1",
  "provider error": "update repricer_actions set error='TIMEOUT' where id=$1",
  "other account":
    'update repricer_actions set api_response=\'{"hbUploadScope":"OTHER"}\' where id=$1',
  reversal:
    "update repricer_actions set reverts_action_id=(select id from repricer_actions where status='SENDING' limit 1) where id=$1",
  "wrong key":
    "update repricer_actions set idempotency_key='OTHER' where id=$1",
  "other approval":
    "update repricer_actions set approved_by='someone' where id=$1",
  "final GET price was different":
    "update repricer_actions set market_price_before=old_price+1 where id=$1",
  "not an exact floor":
    "update repricer_actions set proposed_price=proposed_price+1 where id=$1",
  "missing failed audit":
    "delete from audit_logs where action='HB_PRICE_ACTION_FAILED' and entity_id=$1::text",
  "wrong failure code":
    "update audit_logs set after_data='{\"code\":\"NETWORK\"}' where action='HB_PRICE_ACTION_FAILED' and entity_id=$1::text",
  "generic catch is not evidence":
    'update audit_logs set after_data=\'{"status":"FAILED","code":"DISPATCH_BUSY"}\' where action=\'HB_PRICE_ACTION_FAILED\' and entity_id=$1::text',
  "audit with owner drift":
    "update audit_logs set actor='other' where action='HB_PRICE_DISPATCH_INTENT' and entity_id=$1::text",
  "approval audit drift":
    "update audit_logs set before_data='{}' where action='REPRICER_ACTION_APPROVED' and entity_id=$1::text",
  "missing intent":
    "delete from audit_logs where action='HB_PRICE_DISPATCH_INTENT' and entity_id=$1::text",
  "extra conflicting evidence":
    "insert into audit_logs(actor,action,entity_type,entity_id,created_at) select 'system','HB_PRICE_ACTION_SENT','repricer_action',id::text,created_at from repricer_actions where id=$1",
  "review taken by other owner":
    "update system_settings set value=value||'{\"intent\":\"other\"}' where value->>'child'=$1::text",
};
for (const [name, sql] of Object.entries(failedHold))
  test("Unsent HB: hold " + name, async () => {
    const { advance, tick, id, m } = await busyChild();
    assert.equal((await db.query(sql, [id])).rowCount, 1);
    let reads = 0;
    provider[m].onRead = async () => {
      reads++;
    };
    advance();
    const result = await tick();
    assert.equal(result?.status, "OTHER_OWNER_OR_DEBT");
    assert.equal(reads, 0);
    assert.equal(posts[m], 0);
  });

test("Unsent HB: old receipt arriving during the second read stops a new child", async () => {
  const { advance, tick, old, m } = await busyChild();
  advance();
  assert.equal((await tick()).status, "OBSERVE_AGAIN");
  advance();
  provider[m].onRead = () =>
    db.query("update repricer_actions set batch_id='old' where id=$1", [
      old.id,
    ]);
  assert.equal((await tick()).status, "HISTORY_CHANGED");
  assert.equal(posts[m], 0);
});
test("Unsent HB: current mapping and settings are required even after a proven non-send", async () => {
  const { advance, tick, m } = await busyChild();
  advance();
  assert.equal((await tick()).status, "OBSERVE_AGAIN");
  await db.query(
    "UPDATE product_settings SET mode='MANUAL' WHERE marketplace=$1",
    [m],
  );
  advance();
  assert.equal((await tick()).status, "NOT_ELIGIBLE");
  await db.query(
    "UPDATE product_settings SET mode='AUTOMATIC' WHERE marketplace=$1",
    [m],
  );
  await db.query(
    "UPDATE product_cost_mappings SET quantity=2 WHERE barcode='VERIFY'",
  );
  advance();
  assert.equal((await tick()).status, "RECIPE_CHANGED");
  assert.equal(posts[m], 0);
});
test("Unsent HB: a listing already back above the floor, no speculative price decrease", async () => {
  const { advance, tick, m } = await busyChild();
  await db.query(
    "UPDATE products SET my_price=650,buybox_price=650,rank=1 WHERE marketplace=$1",
    [m],
  );
  provider[m].price = 650;
  for (let i = 0; i < 2; i++) {
    advance();
    assert.equal((await tick()).status, "RECOVERY_FLOOR_ONLY");
  }
  assert.equal(posts[m], 0);
});
test("Unsent HB: observation budget is not reset and a closed gate stays closed", async () => {
  const { advance, tick, m } = await busyChild();
  await gate.setClosed(true);
  for (let i = 0; i < 6; i++) {
    advance();
    assert.equal((await tick()).status, "DISPATCH_BUSY");
  }
  await gate.setClosed(false);
  advance();
  assert.equal(await tick(), undefined);
  assert.equal(posts[m], 0);
});
test("Unsent HB: second UNKNOWN and subsequent restart stay blocked", async () => {
  const { advance, generateNew, m, old, create, tick } = await busyChild();
  advance();
  const next = await generateNew();
  provider[m].postError = true;
  await assert.rejects(executors[m].apply(next, "system"), {
    code: "HB_SUBMISSION_OUTCOME_UNKNOWN",
  });
  assert.equal((await actions.get(next)).status, "SENDING");
  repricer.independent = create();
  advance();
  assert.equal((await tick()).status, "OTHER_OWNER_OR_DEBT");
  assert.equal(posts[m], 1);
  assert.equal((await actions.get(old.id)).status, "SENDING");
});
test("Unsent HB: new child cannot pass an old late receipt at final confirmation", async () => {
  const { advance, id, generateNew, m } = await busyChild();
  advance();
  const next = await generateNew();
  provider[m].onRead = () =>
    db.query(
      'update repricer_actions set api_response=api_response||\'{"dispatchReceipt":{"outcome":"ACCEPTED"}}\' where id=$1',
      [id],
    );
  await assert.rejects(executors[m].apply(next, "system"), {
    code: "OTHER_OWNER_OR_DEBT",
  });
  assert.equal(posts[m], 0);
});

test("Unsent HB: a different product card cannot inherit the old scope", async () => {
  const { m, advance, tick } = await busyChild();
  await db.query("UPDATE products SET hb_sku='HB-OTHER' WHERE marketplace=$1", [
    m,
  ]);
  advance();
  assert.equal((await tick()).status, "LISTING_IDENTITY");
  assert.equal(posts[m], 0);
});
test("Unsent HB: changing economics invalidate both observations and increase only to the current floor", async () => {
  const { advance, tick, m, blocked } = await busyChild();
  advance();
  assert.equal((await tick()).status, "OBSERVE_AGAIN");
  await db.query(
    "UPDATE products SET min_price=650, calculated_min_price=650, target_profit=60 WHERE marketplace=$1",
    [m],
  );
  await db.query(
    "UPDATE product_settings SET minimum_profit_tl=60 WHERE marketplace=$1",
    [m],
  );
  advance();
  assert.equal((await tick()).status, "OBSERVE_AGAIN");
  advance();
  const next = await tick();
  assert.equal(next.status, "CREATED");
  const pending = await actions.get(next.id);
  assert.equal(pending.action, "MIN_FIYATA_TOPARLA");
  assert.equal(+pending.proposed_price, 650);
  assert.notEqual(pending.idempotency_key, blocked.idempotency_key);
  await approval.approve(next.id, "system");
  await executors[m].apply(next.id, "system");
  assert.equal(posts[m], 1);
});
test("Unsent HB: cooldown and reservation still apply at final dispatch", async () => {
  const { advance, generateNew, m } = await busyChild();
  advance();
  const next = await generateNew();
  provider[m].onRead = () =>
    executors[m].uploadBackpressure.recordRateLimit({ retryAfterMs: 90000 });
  await assert.rejects(executors[m].apply(next, "system"), {
    code: "HB_UPLOAD_CAPACITY_DEFERRED",
  });
  assert.equal(posts[m], 0);
});
test("Unsent HB: a new owner after a failed child blocks independent reassessment", async () => {
  const { advance, tick, m } = await busyChild();
  await db.query(
    "INSERT INTO repricer_actions(marketplace,barcode,old_price,proposed_price,status,source,action,idempotency_key) VALUES ($1,'VERIFY',550,600,'SENDING','AUTO','MIN_FIYATA_TOPARLA','second-owner')",
    [m],
  );
  advance();
  assert.equal((await tick()).status, "OTHER_OWNER_OR_DEBT");
  assert.equal(posts[m], 0);
});
test("Unsent HB: aborted failure audit leaves the in-flight reservation and blocks any new attempt", async () => {
  const {
    AuditRepository,
  } = require("../../src/repositories/audit.repository");
  const audit = new AuditRepository(db),
    m = "HEPSIBURADA";
  approval.audit = audit;
  const { advance, tick, generateNew } = await recoverySetup(m);
  hbStage5Quote(m);
  const exec = executors[m];
  exec.hepsiburada.priceUploadMerchantScope = () => "isolated";
  const id = await generateNew();
  exec.audit = {
    record: (entry, c) => {
      if (entry.action === "HB_PRICE_ACTION_FAILED")
        throw new Error("no audit");
      return audit.record(entry, c);
    },
  };
  provider[m].onRead = () => {
    throw Object.assign(new Error("DISPATCH_BUSY"), { code: "DISPATCH_BUSY" });
  };
  await assert.rejects(exec.apply(id, "system"), /no audit/);
  assert.equal((await actions.get(id)).status, "SENDING");
  advance();
  assert.equal((await tick()).status, "OTHER_OWNER_OR_DEBT");
  assert.equal(posts[m], 0);
});
