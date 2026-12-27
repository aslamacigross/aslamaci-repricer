const { randomUUID } = require("node:crypto");
const logger = require("../config/logger");
const { AppError } = require("../utils/errors");

const KEY = "price_dispatch_gate_v1";
const INITIAL = { closed: false, tickets: [] };
const PRICE_JOBS = new Set([
  "run-auto-repricer",
  "run-auto-hepsiburada-repricer",
]);

function dispatchPaused() {
  return new AppError(
    "Fiyat gönderimi yayın geçişi için geçici olarak durduruldu. Daha sonra yeniden deneyin.",
    503,
    "PRICE_DISPATCH_PAUSED",
  );
}

class PriceDispatchGate {
  #active = new Set();
  #authorized = new WeakMap();
  #stopping = false;

  constructor(db, withTransaction) {
    this.db = db;
    this.withTransaction = withTransaction;
    this.owner = randomUUID();
    this.deployment = process.env.RAILWAY_DEPLOYMENT_ID || null;
  }

  async #change(change, beforeCommit, transact = this.withTransaction) {
    return transact(async (client) => {
      await client.query(
        "INSERT INTO system_settings(key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO NOTHING",
        [KEY, JSON.stringify(INITIAL)],
      );
      const { rows } = await client.query(
        "SELECT value FROM system_settings WHERE key=$1 FOR UPDATE",
        [KEY],
      );
      const state = rows[0].value;
      const next = await change(state, client);
      await client.query(
        "UPDATE system_settings SET value=$2::jsonb, updated_at=NOW() WHERE key=$1",
        [KEY, JSON.stringify(next)],
      );
      beforeCommit?.();
      return next;
    });
  }

  async status() {
    const { rows } = await this.db.query(
      "SELECT value FROM system_settings WHERE key=$1",
      [KEY],
    );
    const { closed, tickets } = rows[0]?.value ?? INITIAL;
    return { closed, quiescent: closed && tickets.length === 0, tickets };
  }

  async isPaused() {
    return this.#stopping || (await this.status()).closed;
  }

  async setClosed(closed) {
    await this.#change((state) => {
      if (!closed && state.tickets.length)
        throw new Error("Açık gönderim kayıtları varken gate açılamaz");
      return { ...state, closed };
    });
    return this.status();
  }

  run(actionId, marketplace, apply) {
    if (this.#stopping) throw dispatchPaused();
    const work = this.#run(actionId, marketplace, apply);
    this.#active.add(work);
    const remove = () => this.#active.delete(work);
    work.then(remove, remove);
    return work;
  }

  async #run(actionId, marketplace, apply) {
    const ticket = {
      id: randomUUID(),
      actionId: String(actionId),
      marketplace,
      owner: this.owner,
      deployment: this.deployment,
      admittedAt: new Date().toISOString(),
      phase: "preparing",
    };
    await this.#change((state) => {
      if (state.closed || this.#stopping) throw dispatchPaused();
      return { ...state, tickets: [...state.tickets, ticket] };
    });
    const owns = (item) =>
      item.id === ticket.id &&
      item.owner === ticket.owner &&
      item.marketplace === ticket.marketplace &&
      item.actionId === ticket.actionId &&
      item.deployment === ticket.deployment;
    let persistenceUncertain = false;
    let finished = false;
    // Only this invocation can finish its own ticket, once. For a durable
    // receipt, reuse the released transaction's client before it goes back
    // to the pool. No connection is held while waiting for the provider.
    const finish = async (transact) => {
      if (finished) return;
      finished = true;
      try {
        await this.#change(
          (state) => {
            const current = state.tickets.find(owns);
            if (
              !current ||
              !["preparing", "authorized"].includes(current.phase)
            )
              throw dispatchPaused();
            if (persistenceUncertain) {
              current.phase = "requires_reconciliation";
              return state;
            }
            return {
              ...state,
              tickets: state.tickets.filter((item) => item !== current),
            };
          },
          undefined,
          transact,
        );
      } catch (error) {
        // A failed close must not undo a receipt or manufacture quiescence.
        logger.error("price_dispatch_ticket_cleanup_failed", {
          ticketId: ticket.id,
          actionId: ticket.actionId,
          owner: ticket.owner,
          code: error.code || error.name,
        });
      }
    };
    try {
      return await apply(async (send, authorize) => {
        let response;
        try {
          await this.#change(
            async (state, client) => {
              const current = state.tickets.find(owns);
              if (current?.phase !== "preparing")
                throw new AppError(
                  "Gönderim kaydı başka bir işlemde",
                  409,
                  "ACTION_STATE_CHANGED",
                );
              if (state.closed || this.#stopping) throw dispatchPaused();
              if (authorize) await authorize(client);
              current.phase = "authorized";
              return state;
            },
            () => {
              if (this.#stopping) throw dispatchPaused();
              const permit = {};
              this.#authorized.set(permit, marketplace);
              // Invoke the transport before releasing the gate row. Never
              // await its response while holding the row or its connection.
              try {
                response = Promise.resolve(send(permit)).then(
                  (value) => ({ value }),
                  (error) => ({ failed: true, error }),
                );
              } finally {
                this.#authorized.delete(permit);
              }
            },
          );
        } catch (error) {
          if (!response) throw error;
          // The request started before the gate transaction lost its result.
          // Drain it and preserve its actual provider evidence.
          persistenceUncertain = true;
        }
        const result = await response;
        if (result.failed) throw result.error;
        return result.value;
      }, finish);
    } catch (error) {
      persistenceUncertain ||= [
        "HB_SUBMISSION_PERSISTENCE_UNCERTAIN",
        "TY_SUBMISSION_PERSISTENCE_UNCERTAIN",
      ].includes(error.code);
      throw error;
    } finally {
      await finish();
    }
  }

  consume(permit, marketplace) {
    if (this.#authorized.get(permit) !== marketplace) throw dispatchPaused();
    this.#authorized.delete(permit);
  }

  stopLocal() {
    this.#stopping = true;
    return Promise.allSettled([...this.#active]);
  }

  activeCount() {
    return this.#active.size;
  }

  // This is an operator-controlled recovery after independently proving the
  // issuing worker has stopped. No expiry or implicit recovery is safe here.
  async retireStoppedWorkerTicket(ticketId, owner) {
    await this.#change(async (state, client) => {
      const ticket = state.tickets.find(({ id }) => id === ticketId);
      if (!state.closed || !ticket || ticket.owner !== owner)
        throw new Error(
          "Kapalı gate ve doğrulanmış ticket/worker eşleşmesi gerekli",
        );
      if (ticket.phase !== "preparing") {
        const { rows } = await client.query(
          "SELECT status, batch_id, api_response FROM repricer_actions WHERE id=$1 AND marketplace=$2",
          [ticket.actionId, ticket.marketplace],
        );
        const action = rows[0];
        const protectedAction =
          action?.status === "SENDING" ||
          (["AWAITING_RESULT", "SUCCESS", "FAILED"].includes(action?.status) &&
            action.batch_id &&
            action.api_response?.dispatchReceipt &&
            !action.api_response.auditPending);
        if (!protectedAction)
          throw new Error(
            "Aksiyon için güvenli SENDING veya makbuz kanıtı gerekli",
          );
      }
      return {
        ...state,
        tickets: state.tickets.filter(({ id }) => id !== ticketId),
      };
    });
    return this.status();
  }
}

module.exports = {
  PriceDispatchGate,
  PRICE_JOBS,
  dispatchPaused,
  PRICE_DISPATCH_GATE_KEY: KEY,
};
