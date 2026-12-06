const { setTimeout: sleep } = require("node:timers/promises");
const { env } = require("../config/env");
const { merchantId } = require("../domain/hepsiburada-merchant-identity");
const {
  VERSION,
  exact,
  hash,
  economicProfile,
  profileFingerprint,
} = require("../domain/hepsiburada-economic-evidence");
const { AppError } = require("../utils/errors");

const BATCH_LIMIT = 3;
const GET_CACHE_MS = 60000;
const MIN_DELAY_MS = 350;

function requireEvidence(ok, code) {
  if (!ok) throw new AppError(code, 409, code);
}
function invalidated(profile, code) {
  return {
    ...profile,
    state: "STALE",
    comparison: null,
    pricingAuthorized: false,
    blockers: [
      ...(profile.blockers || []),
      { field: "lifecycle", state: "STALE", code },
    ],
  };
}

class HepsiburadaEconomicEvidenceService {
  #flight = null;
  #reads = new Map();
  #nextReadAt = 0;
  #cooldownUntil = 0;

  constructor({
    db,
    hepsiburada,
    floor,
    config = () => env,
    now = Date.now,
    wait = sleep,
    jitter = () => Math.floor(Math.random() * 101),
  }) {
    Object.assign(this, { db, hepsiburada, floor, config, now, wait, jitter });
  }

  #policy() {
    const config = this.config();
    const merchant = merchantId(config.hepsiburadaMerchantId);
    let contract;
    try {
      contract =
        typeof config.hepsiburadaCashContract === "string"
          ? JSON.parse(config.hepsiburadaCashContract)
          : structuredClone(config.hepsiburadaCashContract ?? null);
    } catch {
      throw new AppError("HB_R3A_REVIEW_INVALID", 409, "HB_R3A_REVIEW_INVALID");
    }
    requireEvidence(
      merchant &&
        (contract === null ||
          (typeof contract === "object" && !Array.isArray(contract))),
      "HB_R3A_REVIEW_INVALID",
    );
    return {
      merchant,
      contract,
      revision: hash({ version: VERSION, merchant, contract }),
    };
  }

  #scope(scope, policy) {
    requireEvidence(
      scope?.marketplace === "HEPSIBURADA" &&
        scope.merchantId === policy.merchant &&
        exact(scope.merchantSku) &&
        exact(scope.hbSku),
      "HB_R3A_SCOPE_INVALID",
    );
    return {
      merchantId: policy.merchant,
      merchantSku: scope.merchantSku,
      hbSku: scope.hbSku,
    };
  }

  async #transaction(write, work) {
    const client = await this.db.connect();
    try {
      await client.query(
        write
          ? "BEGIN ISOLATION LEVEL REPEATABLE READ"
          : "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
      );
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async #local(scope, client, lock = false) {
    const { rows } = await client.query(
      `
      SELECT p.*,row_to_json(ps) AS settings FROM products p
      LEFT JOIN product_settings ps ON ps.marketplace=p.marketplace AND ps.barcode=p.barcode
      WHERE p.marketplace='HEPSIBURADA' AND p.merchant_sku=$1 AND p.hb_sku=$2
      ORDER BY p.barcode LIMIT 2 ${lock ? "FOR UPDATE OF p" : ""}
    `,
      [scope.merchantSku, scope.hbSku],
    );
    requireEvidence(rows.length === 1, "HB_R3A_PRODUCT_AMBIGUOUS_OR_MISSING");
    const product = rows[0];
    const batch = await this.floor.loadBatch([product], client);
    // Hash economic dependencies, excluding the derived cache and open actions.
    // No raw supplier payload is persisted in the profile.
    const fingerprint = hash({
      scope,
      product: Object.fromEntries(
        [
          "barcode",
          "my_price",
          "commission_rate",
          "data_complete",
          "desi",
          "manual_desi_override",
          "calculated_product_cost",
          "calculated_shipping_cost",
          "packaging_rule_id",
          "packaging_cost",
          "service_fee",
          "target_profit",
        ].map((k) => [k, product[k]]),
      ),
      settings: product.settings,
      mappings: batch.mappings,
      barems: batch.barems,
      rates: batch.rates,
      carrier: batch.carrier,
      fee: batch.minimumServiceFee,
      expenses: batch.expenses,
    });
    return {
      product,
      batch,
      fingerprint,
      previous: product.hb_cash_economics?.r3aEvidence ?? null,
    };
  }

  async #request(call) {
    if (this.#cooldownUntil > this.now())
      return { code: "HB_R3A_PROVIDER_COOLDOWN" };
    const delay = this.#nextReadAt - this.now();
    if (delay > 0) await this.wait(delay);
    this.#nextReadAt =
      this.now() + MIN_DELAY_MS + Math.min(100, Math.max(0, this.jitter()));
    try {
      return { data: await call(), at: new Date(this.now()).toISOString() };
    } catch (error) {
      if (Number(error.status) === 429 || error.code === "HTTP_429") {
        this.#cooldownUntil =
          this.now() +
          Math.max(
            30000,
            Number.isFinite(error.retryAfterMs) ? error.retryAfterMs : 60000,
          );
        this.#reads.clear();
        return { code: "HB_R3A_PROVIDER_RATE_LIMIT" };
      }
      const known = [
        "HB_R3A_LISTING_AMBIGUOUS",
        "HB_FLOOR_COMMISSION_AMBIGUOUS",
        "HB_FLOOR_COMMISSION_IDENTITY_UNVERIFIED",
        "HB_FLOOR_COMMISSION_UNVERIFIED",
        "HB_FLOOR_COMMISSION_VAT_UNVERIFIED",
      ];
      return {
        code: known.includes(error.code)
          ? error.code
          : "HB_R3A_PROVIDER_UNAVAILABLE",
      };
    }
  }

  async #remote(scope, policy) {
    const key = hash({ scope, policyRevision: policy.revision });
    const cached = this.#reads.get(key);
    if (this.#cooldownUntil <= this.now() && cached?.until > this.now())
      return cached.data;
    const listing = await this.#request(() =>
      this.hepsiburada.readListingForPrice({
        merchantSku: scope.merchantSku,
        hbSku: scope.hbSku,
        requireExact: true,
      }),
    );
    const quote = await this.#request(() =>
      this.hepsiburada.readCommissionForPrice(scope),
    );
    const data = {
      listing: listing.data,
      listingCheckedAt: listing.at,
      listingError: listing.code,
      quote: quote.data,
      quoteError: quote.code,
    };
    if (data.listing && data.quote) {
      if (this.#reads.size >= 12)
        this.#reads.delete(this.#reads.keys().next().value);
      this.#reads.set(key, {
        data,
        until: Date.parse(listing.at) + GET_CACHE_MS,
      });
    }
    return data;
  }

  // Explicit internal invocation. Startup and pricing do not call this service.
  // Preview performs no writes; an opted-in refresh changes the JSON only.
  collect(scopes, { persist = false } = {}) {
    const policy = this.#policy();
    requireEvidence(
      Array.isArray(scopes) &&
        scopes.length > 0 &&
        scopes.length <= BATCH_LIMIT,
      "HB_R3A_BATCH_LIMIT",
    );
    const entries = scopes.map((scope) => this.#scope(scope, policy));
    requireEvidence(
      new Set(entries.map(hash)).size === entries.length,
      "HB_R3A_DUPLICATE_SCOPE",
    );
    const key = hash({ entries, revision: policy.revision, persist });
    if (this.#flight) {
      requireEvidence(this.#flight.key === key, "HB_R3A_COLLECTION_BUSY");
      return this.#flight.promise;
    }
    const promise = this.#collect(entries, policy, persist).finally(() => {
      this.#flight = null;
    });
    this.#flight = { key, promise };
    return promise;
  }

  async #collect(entries, policy, persist) {
    const results = [];
    for (const scope of entries) {
      const before = await this.#transaction(false, (client) =>
        this.#local(scope, client),
      );
      // All network waits finish before requesting any write transaction.
      const remote = await this.#remote(scope, policy);
      try {
        results.push(
          await this.#transaction(persist, async (client) => {
            const current = await this.#local(scope, client, persist);
            requireEvidence(
              this.#policy().revision === policy.revision,
              "HB_R3A_POLICY_CHANGED",
            );
            requireEvidence(
              current.fingerprint === before.fingerprint,
              "HB_R3A_INPUTS_CHANGED",
            );
            const profile = economicProfile({
              ...current,
              scope,
              policy,
              remote,
              floor: this.floor,
              localFingerprint: current.fingerprint,
              now: this.now(),
            });
            if (!persist) return profile;
            const changed = await client.query(
              `
            UPDATE products SET hb_cash_economics=jsonb_set(
              COALESCE(hb_cash_economics,'{}'::jsonb),'{r3aEvidence}',$4::jsonb
            ) WHERE marketplace='HEPSIBURADA' AND barcode=$1 AND merchant_sku=$2 AND hb_sku=$3
              AND (hb_cash_economics->'r3aEvidence') IS NOT DISTINCT FROM $5::jsonb
          `,
              [
                current.product.barcode,
                scope.merchantSku,
                scope.hbSku,
                JSON.stringify(profile),
                before.previous === null
                  ? null
                  : JSON.stringify(before.previous),
              ],
            );
            requireEvidence(changed.rowCount === 1, "HB_R3A_CACHE_CHANGED");
            return profile;
          }),
        );
      } catch (error) {
        if (error.code !== "40001") throw error;
        throw new AppError("HB_R3A_CACHE_CHANGED", 409, "HB_R3A_CACHE_CHANGED");
      }
    }
    return results;
  }

  async read(scope) {
    const policy = this.#policy();
    const identity = this.#scope(scope, policy);
    return this.#transaction(false, async (client) => {
      const current = await this.#local(identity, client);
      const saved = current.previous;
      if (!saved) return null;
      if (
        saved.version !== VERSION ||
        saved.policyRevision !== policy.revision ||
        saved.localFingerprint !== current.fingerprint ||
        hash(saved.identity) !==
          hash({ marketplace: "HEPSIBURADA", ...identity }) ||
        saved.fingerprint !== profileFingerprint(saved)
      )
        return invalidated(saved, "HB_R3A_INPUTS_CHANGED");
      if (saved.state !== "VERIFIED")
        return { ...saved, pricingAuthorized: false, comparison: null };
      if (!(
        Date.parse(saved.checkedAt) <= this.now() &&
        this.now() < Date.parse(saved.expiresAt)
      ))
        return invalidated(saved, "HB_R3A_EVIDENCE_EXPIRED");
      return { ...saved, pricingAuthorized: false };
    });
  }
}

module.exports = { HepsiburadaEconomicEvidenceService };
