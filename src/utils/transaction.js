// A post-commit callback cannot roll back the completed transaction. It
// receives a runner on the same client, not an open transaction.
function transactionFor(pool) {
  return async function withTransaction(work, afterCommit) {
    const client = await pool.connect();
    let discard = false;
    const run = async (task) => {
      try {
        await client.query("BEGIN");
        const result = await task(client);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // Never return an uncertain transaction to the next pool consumer.
          discard = true;
        }
        throw error;
      }
    };
    try {
      const result = await run(work);
      if (afterCommit) await afterCommit(run);
      return result;
    } finally {
      client.release(discard);
    }
  };
}

module.exports = { transactionFor };
