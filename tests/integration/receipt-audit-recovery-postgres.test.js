const test = require("node:test");
const assert = require("node:assert/strict");
const { migrate } = require("../../src/db/migrate");
const { createDisposablePostgres } = require("../helpers/disposable-postgres");
const { AuditRepository } = require("../../src/repositories/audit.repository");
const {
  SendingRecoveryService,
} = require("../../src/services/sending-recovery.service");
const {
  PriceDispatchGate,
} = require("../../src/services/price-dispatch-gate.service");

test(
  "exact receipt audit recovery is atomic, idempotent and never repairs an unknown send",
  {
    skip: process.env.ASLAMACI_HB_DATABASE !== "postgres",
  },
  async () => {
    const db = await createDisposablePostgres();
    try {
      await migrate("up", db);
      const withTransaction = async (work) => {
        const client = await db.connect();
        try {
          await client.query("BEGIN");
          const result = await work(client);
          await client.query("COMMIT");
          return result;
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
      };
      const gate = new PriceDispatchGate(db, withTransaction);
      const audit = new AuditRepository(db);
      const recovery = new SendingRecoveryService({
        db,
        withTransaction,
        audit,
      });
      await db.query(`
      INSERT INTO products(marketplace,barcode) VALUES('TRENDYOL','SKU'), ('HEPSIBURADA','SKU');
      INSERT INTO repricer_actions(id,marketplace,barcode,idempotency_key,action,old_price,proposed_price,status,batch_id,sent_at,api_response)
      VALUES (10,'TRENDYOL','SKU','fixture-10','DECREASE',100,99,'AWAITING_RESULT','ty-ref',NOW(),
        '{"auditPending":true,"dispatchReceipt":{"actionId":"10","batchId":"ty-ref","outcome":"ACCEPTED","actor":"scheduler","before":"SENDING","after":"AWAITING_RESULT","recordedAt":"2026-12-19T00:00:00.000Z"}}'),
        (11,'HEPSIBURADA','SKU','fixture-11','DECREASE',100,99,'SENDING',NULL,NULL,'{"dispatch":{"outcome":"UNKNOWN"},"hbUploadScope":"test"}')
    `);
      const input = {
        actionId: 10,
        marketplace: "TRENDYOL",
        batchId: "ty-ref",
        operator: "test-operator",
      };
      const read = async () =>
        (await db.query("SELECT * FROM repricer_actions ORDER BY id")).rows;
      const [before, unknown] = await read();
      await assert.rejects(recovery.recoverReceiptAudit(input), {
        code: "RECOVERY_NOT_QUIESCENT",
      });
      await gate.setClosed(true);
      await assert.rejects(
        recovery.recoverReceiptAudit({ ...input, batchId: "other" }),
        { code: "RECOVERY_RECEIPT_UNVERIFIED" },
      );
      await assert.rejects(
        recovery.recoverReceiptAudit({
          ...input,
          actionId: 11,
          marketplace: "HEPSIBURADA",
        }),
        { code: "RECOVERY_RECEIPT_UNVERIFIED" },
      );

      const failed = new SendingRecoveryService({
        db,
        withTransaction,
        audit: {
          async record(entry, client) {
            await audit.record(entry, client);
            throw new Error("audit failure");
          },
        },
      });
      await assert.rejects(failed.recoverReceiptAudit(input), /audit failure/);
      assert.deepEqual(await read(), [before, unknown]);
      assert.equal(
        (await db.query("SELECT count(*) FROM audit_logs")).rows[0].count,
        "0",
      );

      const finished = await Promise.all([
        recovery.recoverReceiptAudit(input),
        recovery.recoverReceiptAudit(input),
      ]);
      assert.equal(finished.filter((row) => row.repaired).length, 1);
      const [after, stillUnknown] = await read();
      delete before.api_response.auditPending;
      assert.deepEqual(after, before);
      assert.deepEqual(stillUnknown, unknown);
      const entries = (
        await db.query("SELECT action,entity_id FROM audit_logs")
      ).rows;
      assert.deepEqual(entries, [
        { action: "PRICE_DISPATCH_AUDIT_RECOVERED", entity_id: "10" },
      ]);
    } finally {
      await db.end();
    }
  },
);
