const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { createDisposablePostgres } = require("../helpers/disposable-postgres");
const { createPglitePool } = require("../helpers/pglite-pool");
const {
  SendingRecoveryService,
  CANDIDATE_AGE_MS,
} = require("../../src/services/sending-recovery.service");
const { createApp } = require("../../src/app");
const { createContainer } = require("../../src/container");
const {
  AuthService,
  hashPassword,
} = require("../../src/services/auth.service");

const NOW = Date.parse("2026-11-10T10:00:00Z");
let db, service, marketCalls, marketReader;
async function snapshot() {
  return (
    await db.query(
      "SELECT row_to_json(a) a FROM repricer_actions a ORDER BY id",
    )
  ).rows;
}
test.before(async () => {
  db =
    process.env.ASLAMACI_HB_DATABASE === "postgres"
      ? await createDisposablePostgres()
      : await createPglitePool();
  await db.query(`
    CREATE TABLE repricer_actions(
      id BIGINT PRIMARY KEY,marketplace TEXT,barcode TEXT,status TEXT,
      created_at TIMESTAMPTZ,updated_at TIMESTAMPTZ,sent_at TIMESTAMPTZ,
      market_price_checked_at TIMESTAMPTZ,batch_checked_at TIMESTAMPTZ,
      expires_at TIMESTAMPTZ,batch_id TEXT,proposed_price NUMERIC,
      verified_at TIMESTAMPTZ,idempotency_key TEXT);
    ALTER TABLE repricer_actions ADD COLUMN api_response JSONB;
    CREATE TABLE system_settings(key TEXT PRIMARY KEY,value JSONB);
    CREATE TABLE products(
      marketplace TEXT,barcode TEXT,my_price NUMERIC,min_price NUMERIC,
      calculated_product_cost NUMERIC,calculated_net_profit NUMERIC,
      stock_quantity INT,is_active BOOLEAN,locked BOOLEAN,auto_update BOOLEAN,
      merchant_sku TEXT,hb_sku TEXT,marketplace_product_id TEXT,
      PRIMARY KEY(marketplace,barcode));
    CREATE TABLE product_settings(
      marketplace TEXT,barcode TEXT,mode TEXT,auto_update BOOLEAN);
  `);
});
test.after(async () => db.end());
test.beforeEach(async () => {
  await db.query(
    "TRUNCATE repricer_actions,products,product_settings,system_settings",
  );
  for (const m of ["TRENDYOL", "HEPSIBURADA"]) {
    await db.query(
      "INSERT INTO products(marketplace,barcode,my_price,min_price,calculated_product_cost,calculated_net_profit,stock_quantity,is_active,locked,auto_update) VALUES($1,'ABC',100,150,90,-10,2,true,false,false)",
      [m],
    );
    await db.query(
      "INSERT INTO product_settings VALUES($1,'ABC','MANUAL',false)",
      [m],
    );
  }
  await db.query(
    "INSERT INTO repricer_actions VALUES(1,'TRENDYOL','ABC','SENDING',$1,$1,NULL,NULL,NULL,NULL,NULL,105,NULL,'original-key'),(2,'HEPSIBURADA','ABC','SENDING',$1,$1,NULL,NULL,NULL,NULL,NULL,205,NULL,'hb-key')",
    [new Date(NOW - 3 * CANDIDATE_AGE_MS)],
  );
  marketCalls = [];
  marketReader = async (marketplace, product) => {
    marketCalls.push([marketplace, product.barcode]);
    return 100;
  };
  service = new SendingRecoveryService({
    db: {
      query: async (sql, params) => {
        assert.match(sql.trim(), /^SELECT\b/);
        assert.doesNotMatch(
          sql,
          /FOR UPDATE|INSERT INTO|DELETE FROM|UPDATE products/i,
        );
        return db.query(sql, params);
      },
    },
    now: () => NOW,
    readMarketPrice: (...args) => marketReader(...args),
  });
});

test("recent SENDING is not eligible and does not read marketplace", async () => {
  await db.query("UPDATE repricer_actions SET updated_at=$1 WHERE id=1", [
    new Date(NOW - 1000),
  ]);
  const result = await service.preview({ actionId: 1 });
  assert.equal(result.classification, "RECENT_SEND");
  assert.equal(result.candidate, false);
  assert.equal(marketCalls.length, 0);
});
test("recent preflight protects old action from age-only classification", async () => {
  await db.query(
    "UPDATE repricer_actions SET market_price_checked_at=$1 WHERE id=1",
    [new Date(NOW)],
  );
  assert.equal((await service.preview({ actionId: 1 })).candidate, false);
});
test("old SENDING is candidate; missing receipt remains UNKNOWN", async () => {
  const before = await snapshot();
  const p = await service.preview({ actionId: 1 });
  assert.equal(p.candidate, true);
  assert.equal(p.missingBatch, true);
  assert.equal(p.missingSentAt, true);
  assert.equal(p.externalSubmissionOutcome, "UNKNOWN");
  assert.equal(p.canReconcile, false);
  assert.deepEqual(await snapshot(), before);
});
test("matching old target market price is NOT proof of successful POST", async () => {
  marketReader = async () => 105;
  const p = await service.preview({ actionId: 1 });
  assert.equal(p.market.price, 105);
  assert.equal(p.externalSubmissionOutcome, "UNKNOWN");
  assert.ok(p.blockers.includes("EXECUTOR_OWNERSHIP_SCHEMA_REQUIRED"));
});
test("batch receipt alone never terminalizes action", async () => {
  await db.query(
    "UPDATE repricer_actions SET batch_id='receipt',sent_at=updated_at WHERE id=1",
  );
  const p = await service.preview({ actionId: 1 });
  assert.equal(p.missingBatch, false);
  assert.equal(p.externalSubmissionOutcome, "UNKNOWN");
  assert.equal((await snapshot())[0].a.status, "SENDING");
});
for (const status of ["SUCCESS", "FAILED", "AWAITING_RESULT", "REJECTED"]) {
  test(`already ${status}: no second recovery or external request`, async () => {
    await db.query("UPDATE repricer_actions SET status=$1 WHERE id=1", [
      status,
    ]);
    assert.equal(
      (await service.preview({ actionId: 1 })).classification,
      "NOT_SENDING",
    );
    assert.equal(marketCalls.length, 0);
  });
}
test("concurrent executor transition during GET rejects preview", async () => {
  marketReader = async () => {
    await db.query(
      "UPDATE repricer_actions SET status='AWAITING_RESULT',batch_id='new' WHERE id=1",
    );
    return 100;
  };
  await assert.rejects(service.preview({ actionId: 1 }), {
    code: "STALE_PREVIEW",
  });
  assert.equal((await snapshot())[0].a.status, "AWAITING_RESULT");
});
test("concurrent product price change rejects preview", async () => {
  marketReader = async () => {
    await db.query(
      "UPDATE products SET my_price=101 WHERE marketplace='TRENDYOL'",
    );
    return 101;
  };
  await assert.rejects(service.preview({ actionId: 1 }), {
    code: "STALE_PREVIEW",
  });
});
test("repeated requests have stable fingerprint and no writes", async () => {
  const before = await snapshot();
  const a = await service.preview({ actionId: 1 });
  const b = await service.preview({
    actionId: 1,
    stateFingerprint: a.stateFingerprint,
  });
  assert.equal(a.previewFingerprint, b.previewFingerprint);
  assert.deepEqual(await snapshot(), before);
});
test("stale submitted fingerprint rejected before network request", async () => {
  const a = await service.preview({ actionId: 1 });
  await db.query("UPDATE repricer_actions SET batch_id='changed' WHERE id=1");
  marketCalls = [];
  await assert.rejects(
    service.preview({ actionId: 1, stateFingerprint: a.stateFingerprint }),
    { code: "STALE_PREVIEW" },
  );
  assert.equal(marketCalls.length, 0);
});
for (const actionId of [0, -1, 1.5, "bad", undefined, true, {}, "1e3"]) {
  test(`invalid ID ${actionId}: no side effects`, async () => {
    await assert.rejects(service.preview({ actionId }), {
      code: "VALIDATION_ERROR",
    });
    assert.equal(marketCalls.length, 0);
  });
}
test("missing ID and wrong marketplace do not cross scope", async () => {
  await assert.rejects(service.preview({ actionId: 999 }), {
    code: "ACTION_NOT_FOUND",
  });
  await assert.rejects(
    service.preview({ actionId: 1, marketplace: "HEPSIBURADA" }),
    { code: "ACTION_NOT_FOUND" },
  );
  const before = await snapshot();
  await service.preview({ actionId: 2, marketplace: "HEPSIBURADA" });
  assert.deepEqual(marketCalls, [["HEPSIBURADA", "ABC"]]);
  assert.deepEqual(await snapshot(), before);
});
test("market error leaves every action unchanged without leaking raw error", async () => {
  const before = await snapshot();
  marketReader = async () => {
    throw Error("secret credential in provider error");
  };
  const p = await service.preview({ actionId: 1 });
  assert.equal(p.market.status, "UNAVAILABLE");
  assert.ok(!JSON.stringify(p).includes("secret credential"));
  assert.deepEqual(await snapshot(), before);
});
test("minimum-under-price never resends old target or enables mutation", async () => {
  const p = await service.preview({ actionId: 1 });
  assert.equal(p.oldTargetWillBeResent, false);
  assert.equal(p.mutationEnabled, false);
  assert.equal(Number(p.currentProduct.min_price), 150);
  assert.equal(typeof service.apply, "undefined");
});
test("another open action arriving during preview is stale", async () => {
  marketReader = async () => {
    await db.query(
      "INSERT INTO repricer_actions(id,marketplace,barcode,status) VALUES(3,'TRENDYOL','ABC','SENDING')",
    );
    return 100;
  };
  await assert.rejects(service.preview({ actionId: 1 }), {
    code: "STALE_PREVIEW",
  });
});
test("parallel previews cannot mutate or duplicate recovery state", async () => {
  const before = await snapshot();
  const results = await Promise.all([
    service.preview({ actionId: 1 }),
    service.preview({ actionId: 1 }),
  ]);
  assert.equal(results[0].previewFingerprint, results[1].previewFingerprint);
  assert.ok(results.every((p) => !p.canReconcile && !p.mutationEnabled));
  assert.deepEqual(await snapshot(), before);
});
test("future timestamps are review-required, not stale sending", async () => {
  await db.query("UPDATE repricer_actions SET updated_at=$1 WHERE id=1", [
    new Date(NOW + 60000),
  ]);
  const p = await service.preview({ actionId: 1 });
  assert.equal(p.classification, "TIMESTAMP_REVIEW_REQUIRED");
  assert.equal(marketCalls.length, 0);
});
test("candidate threshold cannot be lowered by request input", async () => {
  await db.query("UPDATE repricer_actions SET updated_at=$1 WHERE id=1", [
    new Date(NOW - 30 * 60000),
  ]);
  const p = await service.preview({
    actionId: 1,
    thresholdMs: 1,
    enabled: true,
  });
  assert.equal(p.candidate, false);
  assert.equal(p.mutationEnabled, false);
});
test("active automation and missing product are explicit blockers", async () => {
  await db.query(
    "UPDATE products SET auto_update=true WHERE marketplace='TRENDYOL'",
  );
  assert.ok(
    (await service.preview({ actionId: 1 })).blockers.includes(
      "SKU_AUTOMATION_NOT_GUARDED",
    ),
  );
  await db.query("DELETE FROM products WHERE marketplace='TRENDYOL'");
  assert.ok(
    (await service.preview({ actionId: 1 })).blockers.includes(
      "PRODUCT_NOT_FOUND",
    ),
  );
});
test("list is bounded, paginated and exact-scope; no network request", async () => {
  await db.query(
    "INSERT INTO repricer_actions(id,marketplace,barcode,status) VALUES(3,'TRENDYOL','86O50O7117229','SENDING')",
  );
  const first = await service.list({ limit: 1 });
  assert.equal(first.items.length, 1);
  assert.equal(first.hasMore, true);
  const second = await service.list({
    afterId: first.nextAfterId,
    barcode: "86O50O7117229",
  });
  assert.equal(second.items[0].actionId, "3");
  assert.equal(second.items[0].classification, "TIMESTAMP_REVIEW_REQUIRED");
  assert.equal(
    (await service.list({ marketplace: "HEPSIBURADA" })).items.length,
    1,
  );
  await assert.rejects(service.list({ marketplace: "OZON" }), {
    code: "VALIDATION_ERROR",
  });
  assert.equal(marketCalls.length, 0);
});
test("authenticated API requires CSRF for preview; no apply route exists", async () => {
  const auth = new AuthService({
    username: "admin",
    passwordHash: hashPassword("test-password"),
    secret: "x".repeat(32),
  });
  const app = createApp(
    createContainer({
      db,
      auth,
      sendingRecovery: service,
      settings: { getAll: async () => ({}) },
      audit: { record: async () => {} },
    }),
  );
  await request(app).get("/api/repricer/sending-recovery").expect(401);
  const agent = request.agent(app);
  const login = await agent
    .post("/api/auth/login")
    .send({ username: "admin", password: "test-password" })
    .expect(200);
  await agent
    .get("/api/repricer/sending-recovery?marketplace=TRENDYOL")
    .expect(200);
  await agent
    .post("/api/repricer/sending-recovery/preview")
    .send({ actionId: 1 })
    .expect(403);
  const p = await agent
    .post("/api/repricer/sending-recovery/preview")
    .set("X-CSRF-Token", login.body.csrfToken)
    .send({ actionId: 1 })
    .expect(200);
  assert.equal(p.body.data.canReconcile, false);
  await agent
    .post("/api/repricer/sending-recovery/apply")
    .set("X-CSRF-Token", login.body.csrfToken)
    .send({ actionId: 1 })
    .expect(404);
});

test("durable ticket and receipt state stay distinct for the same SKU across marketplaces", async () => {
  await db.query(
    "UPDATE repricer_actions SET status='AWAITING_RESULT',batch_id='HB-9',api_response=$1::jsonb WHERE id=2",
    [
      JSON.stringify({
        dispatchReceipt: { uploadId: "HB-9" },
        auditPending: true,
      }),
    ],
  );
  await db.query(
    "INSERT INTO system_settings VALUES('price_dispatch_gate_v1',$1::jsonb)",
    [
      JSON.stringify({
        closed: false,
        tickets: [
          { actionId: "1", marketplace: "TRENDYOL", phase: "dispatching" },
        ],
      }),
    ],
  );
  const ty = (await service.list({ marketplace: "TRENDYOL" })).items[0];
  const hb = (
    await service.list({
      marketplace: "HEPSIBURADA",
      status: "AWAITING_RESULT",
    })
  ).items[0];
  assert.equal(ty.activeTicket, true);
  assert.equal(ty.receiptState, "MISSING");
  assert.equal(hb.activeTicket, false);
  assert.equal(hb.receiptState, "MATCHED");
  assert.equal(hb.auditPending, true);
  const preview = await service.preview({
    actionId: 1,
    marketplace: "TRENDYOL",
  });
  assert.ok(preview.blockers.includes("DURABLE_DISPATCH_TICKET"));
  assert.equal(marketCalls.length, 0);
  assert.equal((await snapshot()).length, 2);
});
