const { pool, withTransaction } = require("../src/config/database");
const { AuditRepository } = require("../src/repositories/audit.repository");
const {
  SendingRecoveryService,
} = require("../src/services/sending-recovery.service");

async function main([
  marketplace,
  actionId,
  batchId,
  operator,
  confirmation,
  ...rest
]) {
  if (confirmation !== "--confirm-exact-receipt-audit-only" || rest.length)
    throw new Error(
      "Usage: recover-price-dispatch-audit.js MARKETPLACE ACTION_ID BATCH_ID OPERATOR --confirm-exact-receipt-audit-only",
    );

  const recovery = new SendingRecoveryService({
    db: pool,
    withTransaction,
    audit: new AuditRepository(pool),
  });
  return recovery.recoverReceiptAudit({
    marketplace,
    actionId,
    batchId,
    operator,
  });
}

main(process.argv.slice(2))
  .then((result) => console.log(JSON.stringify(result)))
  .catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
