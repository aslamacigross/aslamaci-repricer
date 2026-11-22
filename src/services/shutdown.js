const logger = require("../config/logger");

function createShutdown({
  server,
  pool,
  jobService,
  dispatchGate,
  timeoutMs = 50_000,
  exit = (code) => process.exit(code),
}) {
  let stopping = false;
  return async function shutdown(signal) {
    if (stopping) return;
    stopping = true;
    const dispatchDrain = dispatchGate.stopLocal();
    jobService.stopScheduler();
    logger.info("server_stopping", { signal });
    const deadline = setTimeout(() => {
      logger.error("shutdown_drain_timeout", {
        activePriceDispatches: dispatchGate.activeCount(),
      });
      exit(1);
    }, timeoutMs);
    try {
      const httpDrain = new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      server.closeIdleConnections?.();
      await Promise.all([dispatchDrain, httpDrain]);
      await pool.end();
      clearTimeout(deadline);
      exit(0);
    } catch {
      // Preserve the drain deadline on HTTP close errors. Do not close the
      // database under a provider call still persisting its receipt.
      await dispatchDrain;
      clearTimeout(deadline);
      exit(1);
    }
  };
}

module.exports = { createShutdown };
