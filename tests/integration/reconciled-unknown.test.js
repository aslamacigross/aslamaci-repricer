const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createPglitePool } = require("../helpers/pglite-pool");
const {
  ActionRepository,
} = require("../../src/repositories/action.repository");
const { ActionService } = require("../../src/services/action.service");
const {
  HepsiburadaActionService,
} = require("../../src/services/hepsiburada-action.service");
const { recoveryStatus } = require("../../src/domain/action-recovery-status");

let db, actions, transaction, sends;
const UNKNOWN = recoveryStatus.status;
async function rows() {
  return (await db.query("SELECT * FROM repricer_actions ORDER BY id")).rows;
}
test.before(async () => {
  db = await createPglitePool();
  // Existing base-table fixture DDL only: never execute the new migration draft.
  const core = fs.readFileSync(
    path.join(
      __dirname,
      "../../src/db/migrations/002_operations_and_learning.up.sql",
    ),
    "utf8",
  );
  await db.query(
    core.match(
      /CREATE TABLE IF NOT EXISTS repricer_actions \([\s\S]*?\n\);/,
    )[0],
  );
  await db.query(`
    ALTER TABLE repricer_actions ADD COLUMN target_rank INT;
    ALTER TABLE repricer_actions ADD COLUMN reverts_action_id BIGINT;
    ALTER TABLE repricer_actions ADD COLUMN market_price_before NUMERIC;
    ALTER TABLE repricer_actions ADD COLUMN market_price_checked_at TIMESTAMPTZ;
    ALTER TABLE repricer_actions ADD COLUMN batch_checked_at TIMESTAMPTZ;
    ALTER TABLE repricer_actions ADD COLUMN verification_error TEXT;
    CREATE TABLE price_change_outcomes(action_id BIGINT,result TEXT,elapsed_minutes INT,checked_at TIMESTAMPTZ);
    CREATE TABLE products(marketplace TEXT,barcode TEXT,buybox_price NUMERIC,rank INT,calculated_net_profit NUMERIC,
      id BIGSERIAL, merchant_sku TEXT,hb_sku TEXT,listing_id TEXT,marketplace_product_id TEXT,catalog_gtin TEXT,
      my_price NUMERIC,list_price NUMERIC,last_price_change_at TIMESTAMPTZ);
  `);
  transaction = async (work) => {
    await db.query("BEGIN");
    try {
      const result = await work(db);
      await db.query("COMMIT");
      return result;
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    }
  };
  actions = new ActionRepository(db, transaction);
});
test.after(async () => db.end());
test.beforeEach(async () => {
  sends = 0;
  await db.query(
    "TRUNCATE repricer_actions,products,price_change_outcomes RESTART IDENTITY",
  );
  await db.query(`
    INSERT INTO repricer_actions(marketplace,barcode,old_price,proposed_price,
      action,status,idempotency_key,rank_before,expires_at)
    VALUES('TRENDYOL','ABC',100,105,'FIYAT_ARTIR','RECONCILED_UNKNOWN','old-ty',1,NOW()+INTERVAL '1 hour'),
          ('HEPSIBURADA','ABC',200,205,'FIYAT_ARTIR','RECONCILED_UNKNOWN','old-hb',1,NOW()+INTERVAL '1 hour'),
          ('TRENDYOL','OTHER',300,305,'FIYAT_ARTIR','APPROVED','other',1,NOW()+INTERVAL '1 hour');
    INSERT INTO products VALUES('TRENDYOL','ABC',100,1,10),('HEPSIBURADA','ABC',200,1,20);
  `);
});
test("UNKNOWN contract is terminal, neither successful nor failed, and never sendable", () => {
  assert.equal(recoveryStatus.externalSubmissionOutcome, "UNKNOWN");
  assert.equal(recoveryStatus.terminal, true);
  for (const key of [
    "sendable",
    "retryable",
    "countsAsSuccess",
    "countsAsFailure",
  ])
    assert.equal(recoveryStatus[key], false);
});
test("API list/get/filter expose explicit UNKNOWN, not EXPIRED or SUCCESS", async () => {
  const listed = await actions.list({
    marketplace: "TRENDYOL",
    status: UNKNOWN,
  });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].display_status, UNKNOWN);
  assert.equal(listed[0].external_submission_outcome, "UNKNOWN");
  assert.equal((await actions.get(1)).reconciliation_terminal, true);
  assert.equal(
    await actions.count({ marketplace: "HEPSIBURADA", status: UNKNOWN }),
    1,
  );
});
test("UNKNOWN does not block fresh action generation or enter send queues", async () => {
  assert.equal(await actions.findOpen("ABC", db, null, "TRENDYOL"), undefined);
  assert.deepEqual(await actions.openAutomationActions("TRENDYOL"), []);
  assert.deepEqual(await actions.pendingVerifications(200, 1, "TRENDYOL"), []);
  assert.equal((await actions.todayStats("ABC", "TRENDYOL")).action_count, 0);
});
for (const status of [
  "PENDING",
  "APPROVED",
  "SENDING",
  "AWAITING_RESULT",
  "SUCCESS",
  "FAILED",
]) {
  test(`late writer cannot overwrite UNKNOWN with ${status}`, async () => {
    const before = await rows();
    await assert.rejects(
      actions.updateStatus(1, status, { batchId: "late-response" }),
      { code: "ACTION_STATE_CHANGED" },
    );
    assert.deepEqual(await rows(), before);
  });
}
test("late preflight is rejected without modifying another marketplace or SKU", async () => {
  const before = await rows();
  await assert.rejects(actions.recordMarketPreflight(1, 105), {
    code: "ACTION_STATE_CHANGED",
  });
  assert.deepEqual(await rows(), before);
});
test("generic status writer cannot perform a reconciliation", async () => {
  const before = await rows();
  await assert.rejects(actions.updateStatus(3, UNKNOWN), {
    code: "RECONCILIATION_PROTOCOL_REQUIRED",
  });
  await assert.rejects(actions.create({ status: UNKNOWN }), {
    code: "RECONCILIATION_PROTOCOL_REQUIRED",
  });
  assert.deepEqual(await rows(), before);
});
test("idempotency collision cannot turn a closed UNKNOWN into a sendable request", async () => {
  const before = await rows();
  await assert.rejects(
    actions.create({
      barcode: "ABC",
      marketplace: "TRENDYOL",
      old_price: 100,
      proposed_price: 105,
      action: "FIYAT_ARTIR",
      idempotency_key: "old-ty",
    }),
    { code: "ACTION_STATE_CHANGED" },
  );
  assert.deepEqual(await rows(), before);
});
test("normal new action is separate, and never reuses old target automatically", async () => {
  const next = await actions.create({
    marketplace: "TRENDYOL",
    barcode: "ABC",
    old_price: 110,
    proposed_price: 150,
    action: "MIN_FIYATA_TOPARLA",
    idempotency_key: "new-preview-key",
  });
  assert.equal(next.status, "PENDING");
  assert.equal(Number(next.proposed_price), 150);
  assert.equal((await actions.get(1)).status, UNKNOWN);
});
test("TY and HB executors reject UNKNOWN before any external POST", async () => {
  const before = await rows();
  const services = [
    new ActionService({
      actions,
      withTransaction: transaction,
      trendyol: { updatePrices: async () => sends++ },
    }),
    new HepsiburadaActionService({
      actions,
      withTransaction: transaction,
      hepsiburada: { submitPriceUpdate: async () => sends++ },
    }),
  ];
  for (let i = 0; i < services.length; i++)
    await assert.rejects(services[i].apply(i + 1, "operator"), {
      code: "DUPLICATE_APPLY",
    });
  assert.equal(sends, 0);
  assert.deepEqual(await rows(), before);
});
test("approval, rejection, edit and reversal cannot resurrect UNKNOWN", async () => {
  const before = await rows();
  const service = new ActionService({ actions, withTransaction: transaction });
  await assert.rejects(service.approve(1, "operator"), {
    code: "INVALID_ACTION_STATE",
  });
  await assert.rejects(service.reject(1, "operator"), {
    code: "INVALID_ACTION_STATE",
  });
  await assert.rejects(
    service.editAndApprove(1, { proposedPrice: 150 }, "operator"),
  );
  await assert.rejects(service.requestRevert(1, "operator"), {
    code: "ACTION_NOT_REVERSIBLE",
  });
  assert.deepEqual(await rows(), before);
});
test("ambiguous reversal stays an existing attempt; auto-recovery never replays it", async () => {
  await db.query("UPDATE repricer_actions SET reverts_action_id=20 WHERE id=1");
  assert.equal((await actions.findReversal(20)).status, UNKNOWN);
  assert.equal(await actions.createBuyboxRecovery({ id: 1 }), null);
});
test("late verification cannot mark UNKNOWN as SUCCESS or FAILED", async () => {
  const before = await rows();
  await assert.rejects(
    actions.confirmApplied(1, {
      marketProduct: { salePrice: 105 },
      batchResponse: {},
    }),
  );
  assert.equal(
    await actions.markVerificationFailed(1, "late error", {}),
    null,
  );
  assert.deepEqual(await rows(), before);
});
test("stale outcome worker cannot write results for terminal UNKNOWN", async () => {
  const before = await rows();
  await assert.rejects(
    actions.recordOutcome({ id: 1, status: "SUCCESS" }, {}),
    { code: "ACTION_STATE_CHANGED" },
  );
  assert.deepEqual(await rows(), before);
  assert.equal(
    (await db.query("SELECT COUNT(*)::int AS count FROM price_change_outcomes"))
      .rows[0].count,
    0,
  );
});
test("normal AWAITING_RESULT remains eligible for existing verification", async () => {
  await actions.updateStatus(3, "AWAITING_RESULT", { batchId: "normal" });
  assert.equal(
    (await actions.pendingVerifications(200, 3, "TRENDYOL")).length,
    1,
  );
  assert.equal((await actions.get(1)).status, UNKNOWN);
});
