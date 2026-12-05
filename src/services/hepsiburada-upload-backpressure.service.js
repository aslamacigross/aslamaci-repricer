const { createHash, randomUUID } = require("node:crypto");
const { AppError } = require("../utils/errors");

// HB Listing Integration documents five concurrent pending listing updates.
// This is the ceiling for this provider contract, not a request/minute rate.
const PENDING_LIMIT = 5;
const POLL_INTERVAL_MS = 30000;
const POST_RATE_LIMIT_FALLBACK_MS = 600000;

function priceUploadProvenance(error) {
  const evidence = error?.uploadProvenance;
  if (!evidence) return undefined;
  return {
    endpoint: "price-uploads",
    status: Number.isInteger(evidence.status) ? evidence.status : null,
    retryAfterMs: Number.isFinite(evidence.retryAfterMs)
      ? evidence.retryAfterMs
      : null,
    correlationId: /^[a-zA-Z0-9._:-]{1,128}$/.test(evidence.correlationId || "")
      ? evidence.correlationId
      : null,
  };
}

function retryDelay(error, fallback) {
  return Math.max(
    POLL_INTERVAL_MS,
    typeof error.retryAfterMs === "number" &&
      Number.isFinite(error.retryAfterMs)
      ? error.retryAfterMs
      : fallback,
  );
}

class HepsiburadaUploadBackpressure {
  constructor(withTransaction, merchantScope) {
    this.withTransaction = withTransaction;
    this.key = `hb_price_upload_v1:${createHash("sha256")
      .update(merchantScope)
      .digest("hex")}`;
  }

  async #lock(client) {
    await client.query(
      "INSERT INTO system_settings(key,value) VALUES($1,'{}'::jsonb) ON CONFLICT(key) DO NOTHING",
      [this.key],
    );
    const {
      rows: [{ value }],
    } = await client.query(
      "SELECT value FROM system_settings WHERE key=$1 FOR UPDATE",
      [this.key],
    );
    const {
      rows: [{ now }],
    } = await client.query(
      "SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::float8 AS now",
    );
    return { state: { polls: {}, ...value }, now };
  }

  async #save(client, state) {
    await client.query(
      "UPDATE system_settings SET value=$2::jsonb,updated_at=NOW() WHERE key=$1",
      [this.key, JSON.stringify(state)],
    );
  }

  async #open(client) {
    return (
      await client.query(
        `SELECT id,status,batch_id,api_response->'dispatchReceipt'->>'uploadId' AS receipt_id
         FROM repricer_actions
         WHERE marketplace='HEPSIBURADA' AND (
           (status='SENDING' AND api_response->>'hbUploadScope'=$1) OR
           (status='AWAITING_RESULT' AND
            (api_response->>'hbUploadScope' IS NULL OR api_response->>'hbUploadScope'=$1))
         )`,
        [this.key],
      )
    ).rows;
  }

  #prune(state, actions) {
    const active = new Set(
      actions
        .filter((row) => row.batch_id && row.batch_id === row.receipt_id)
        .map((row) => `id:${row.batch_id}`),
    );
    for (const key of Object.keys(state.polls)) {
      if (!active.has(key)) delete state.polls[key];
    }
  }

  // The caller holds the action row and writes its SENDING/scope marker in
  // this same transaction. Later reservations cannot overtake that write.
  async reserve(client) {
    const { state, now } = await this.#lock(client);
    const actions = await this.#open(client);
    this.#prune(state, actions);
    const occupied = new Set();
    for (const row of actions) {
      const batchKey = `id:${row.batch_id}`;
      if (
        row.status === "AWAITING_RESULT" &&
        row.batch_id &&
        row.batch_id === row.receipt_id
      ) {
        if (!state.polls[batchKey]?.terminal) occupied.add(batchKey);
      } else {
        occupied.add(`action:${row.id}`);
      }
    }
    if (occupied.size >= PENDING_LIMIT || state.postAfter > now) {
      const error = new AppError(
        "Hepsiburada yükleme kapasitesi dolu veya bekleme süresi etkin. Fiyat gönderimi başlatılmadı.",
        429,
        "HB_UPLOAD_CAPACITY_DEFERRED",
      );
      error.retryAfterMs = Math.max(
        POLL_INTERVAL_MS,
        (state.postAfter || 0) - now,
      );
      throw error;
    }
    await this.#save(client, state);
  }

  async recordRateLimit(error) {
    await this.withTransaction(async (client) => {
      const { state, now } = await this.#lock(client);
      state.postAfter = Math.max(
        state.postAfter || 0,
        now + retryDelay(error, POST_RATE_LIMIT_FALLBACK_MS),
      );
      state.lastPostLimit = priceUploadProvenance(error);
      await this.#save(client, state);
    });
  }

  async poll(action, read) {
    const batchId = String(action.batch_id);
    const key = `id:${batchId}`;
    if (String(action.api_response?.dispatchReceipt?.uploadId) !== batchId)
      return read();

    const lease = await this.withTransaction(async (client) => {
      const { state, now } = await this.#lock(client);
      const open = await this.#open(client);
      this.#prune(state, open);
      if (
        !open.some(
          (row) => row.batch_id === batchId && row.receipt_id === batchId,
        )
      )
        return {};
      const current = state.polls[key];
      if (current?.terminal) return { status: current.terminal };
      if (current?.after > now || state.readAfter > now) return {};
      const token = randomUUID();
      state.polls[key] = { token, after: now + POLL_INTERVAL_MS };
      await this.#save(client, state);
      return { token };
    });
    if (!lease.token)
      return { id: batchId, status: lease.status || "Processing" };

    let result;
    let error;
    try {
      result = await read();
      const returnedId = result?.id ?? result?.data?.id;
      if (returnedId != null && String(returnedId) !== batchId)
        throw new AppError(
          "HB makbuz kimliği uyuşmuyor",
          502,
          "HB_UPLOAD_ID_MISMATCH",
        );
    } catch (caught) {
      error = caught;
    }
    await this.withTransaction(async (client) => {
      const { state, now } = await this.#lock(client);
      if (state.polls[key]?.token !== lease.token) return;
      const status = String(
        result?.status ?? result?.data?.status ?? "",
      ).toUpperCase();
      const terminal =
        !error &&
        (["DONE", "COMPLETED", "SUCCESS", "SUCCEEDED"].includes(status)
          ? status
          : ["FAILED", "ERROR", "REJECTED", "CANCELLED"].includes(status)
            ? status
            : null);
      state.polls[key] = {
        after: now + POLL_INTERVAL_MS,
        ...(terminal ? { terminal } : {}),
      };
      if (error?.status === 429) {
        state.readAfter = Math.max(
          state.readAfter || 0,
          now + retryDelay(error, POLL_INTERVAL_MS),
        );
        state.lastReadLimit = priceUploadProvenance(error);
      }
      await this.#save(client, state);
    });
    if (error) throw error;
    return result;
  }
}

module.exports = { HepsiburadaUploadBackpressure, priceUploadProvenance };
