const contract = require("../../shared/sending-recovery-status.json");
const { AppError } = require("../utils/errors");

function describeRecoveryStatus(action) {
  if (!action || action.status !== contract.status) return action;
  return {
    ...action,
    external_submission_outcome: contract.externalSubmissionOutcome,
    reconciliation_terminal: true,
  };
}

function rejectGenericReconciliation(status) {
  if (status === contract.status)
    throw new AppError(
      "Uzlaştırma için sahiplik, receipt ve atomik audit protokolü gerekli",
      409,
      "RECONCILIATION_PROTOCOL_REQUIRED",
    );
}

function requireWriteResult(result) {
  if (!result.rows[0])
    throw new AppError(
      "Aksiyon değişti veya terminal uzlaştırma ile kapatılmış",
      409,
      "ACTION_STATE_CHANGED",
    );
  return result.rows[0];
}

module.exports = {
  recoveryStatus: contract,
  describeRecoveryStatus,
  rejectGenericReconciliation,
  requireWriteResult,
};
