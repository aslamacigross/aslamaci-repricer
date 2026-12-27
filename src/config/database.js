const { transactionFor } = require("../utils/transaction");
const { Pool } = require("pg");
const { env } = require("./env");
const { observeDatabase } = require("../observability/request-metrics");

const rawPool = new Pool({
  connectionString: env.databaseUrl || undefined,
  ssl: env.nodeEnv === "production" ? { rejectUnauthorized: false } : false,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
});
const pool = observeDatabase(rawPool);

const withTransaction = transactionFor(pool);

module.exports = { pool, withTransaction };
