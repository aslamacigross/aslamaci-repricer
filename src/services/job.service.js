const logger = require("../config/logger");
const { PRICE_JOBS, dispatchPaused } = require("./price-dispatch-gate.service");

function safeItemError(action, error) {
  const message = String(error?.message || "Fiyat aksiyonu uygulanamadı")
    .replace(/Basic\s+[A-Za-z0-9+/=]+/gi, "Basic [REDACTED]")
    .replace(
      /(authorization|api[-_ ]?key|secret|password|token)\s*[:=]\s*[^\s,;]+/gi,
      "$1=[REDACTED]",
    )
    .slice(0, 400);
  return {
    actionId: action?.id == null ? null : String(action.id),
    barcode: String(action?.barcode || ""),
    errorCode: String(error?.code || "AUTO_REPRICER_ACTION_FAILED"),
    message,
  };
}

function zonedParts(date, timeZone) {
  return Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: timeZone || "Europe/Istanbul",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(date)
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value]),
  );
}

function isJobDue(job, now = new Date()) {
  if (!job.enabled) return false;
  if (job.schedule_type !== "DAILY")
    return (
      !job.last_run_at ||
      new Date(job.last_run_at).getTime() +
        Number(job.schedule_minutes || 1) * 60000 <=
        now.getTime()
    );
  const current = zonedParts(now, job.schedule_timezone);
  const [hour, minute] = String(job.daily_at || "00:00")
    .split(":")
    .map(Number);
  const targetMinutes = hour * 60 + minute;
  const currentMinutes = Number(current.hour) * 60 + Number(current.minute);
  if (currentMinutes < targetMinutes) return false;
  if (!job.last_run_at) return true;
  const last = zonedParts(new Date(job.last_run_at), job.schedule_timezone);
  return (
    `${last.year}-${last.month}-${last.day}` !==
    `${current.year}-${current.month}-${current.day}`
  );
}

class JobService {
  constructor({ db, repository, handlers = {}, dispatchGate }) {
    this.db = db;
    this.dispatchGate = dispatchGate;
    this.repository = repository;
    this.handlers = handlers;
    this.registrations = new Map();
    this.timer = null;
  }
  register(name, handler, registration = null) {
    this.handlers[name] = handler;
    if (registration) this.registrations.set(name, { name, ...registration });
  }

  async ensureRegistrations() {
    const registered = [];
    for (const definition of this.registrations.values()) {
      const created = await this.repository.ensureDisabled(definition);
      registered.push({ name: definition.name, created: Boolean(created) });
    }
    return registered;
  }

  async run(name, metadata = {}) {
    if (
      metadata.source !== "scheduler" &&
      PRICE_JOBS.has(name) &&
      (await this.dispatchGate?.isPaused())
    )
      throw dispatchPaused();
    const handler = this.handlers[name];
    if (!handler) throw new Error(`Bilinmeyen job: ${name}`);
    const client = await this.db.connect();
    let locked = false,
      run;
    try {
      const lock = await client.query(
        "SELECT pg_try_advisory_lock(hashtext($1)) AS locked",
        [`aslamaci:${name}`],
      );
      locked = Boolean(lock.rows[0].locked);
      if (!locked)
        return {
          status: "SKIPPED",
          error: "Job zaten çalışıyor",
          processed: 0,
        };
      if (metadata.source === "scheduler") {
        const current = (
          await client.query("SELECT * FROM jobs WHERE name=$1", [name])
        ).rows[0];
        if (!current || !isJobDue(current))
          return {
            status: "SKIPPED",
            error: "Job lock beklerken başka bir çalışma tarafından tamamlandı",
            processed: 0,
          };
      }
      run = await this.repository.start(name, client);
      try {
        const result = await handler(metadata);
        if (
          metadata.source !== "scheduler" &&
          result?.metadata?.priceDispatchPaused
        )
          throw dispatchPaused();
        return await this.repository.finish(
          run.id,
          { status: "SUCCESS", ...result },
          client,
        );
      } catch (error) {
        const diagnostics = error?.jobDiagnostics || {};
        logger.error("job_failed", {
          job: name,
          message: error.message,
          diagnostics,
        });
        await this.repository.finish(
          run.id,
          { status: "FAILED", error: error.message, metadata: diagnostics },
          client,
        );
        throw error;
      }
    } finally {
      if (locked)
        await client.query("SELECT pg_advisory_unlock(hashtext($1))", [
          `aslamaci:${name}`,
        ]);
      client.release();
    }
  }

  async runDueJobs() {
    const due = (
      await this.db.query("SELECT * FROM jobs WHERE enabled=TRUE")
    ).rows.filter((job) => isJobDue(job));
    for (const job of due) {
      try {
        await this.run(job.name, { source: "scheduler" });
      } catch {
        // JobService.run already records and logs the failure.
      }
    }
    return { processed: due.length };
  }

  startScheduler() {
    if (this.timer) return;
    this.runDueJobs().catch((error) =>
      logger.error("scheduler_failed", { message: error.message }),
    );
    this.timer = setInterval(async () => {
      try {
        await this.runDueJobs();
      } catch (error) {
        logger.error("scheduler_failed", { message: error.message });
      }
    }, 60000);
    this.timer.unref?.();
  }
  stopScheduler() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

module.exports = { JobService, isJobDue, zonedParts, safeItemError };
