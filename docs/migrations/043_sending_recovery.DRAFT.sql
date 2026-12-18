-- DESIGN DRAFT ONLY. Not in src/db/migrations; never loaded at startup.
-- No migration runner, shared DB or live DB may execute this without approval.
-- 043 is provisional: recheck all branches immediately before reserving a number.
-- This schema alone does NOT implement executor fencing or authorize recovery.

-- Durable protocol enrollment/drain attestation. NULL = recovery prohibited.
CREATE TABLE repricer_recovery_protocol (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK(singleton),
  protocol_version INTEGER NOT NULL CHECK(protocol_version=1),
  legacy_workers_drained_at TIMESTAMPTZ,
  drain_confirmed_by TEXT,
  drain_reason TEXT,
  CHECK (
    (legacy_workers_drained_at IS NULL AND drain_confirmed_by IS NULL AND drain_reason IS NULL)
    OR (legacy_workers_drained_at IS NOT NULL AND
        drain_confirmed_by IS NOT NULL AND drain_reason IS NOT NULL AND
        length(trim(drain_confirmed_by))>0 AND length(trim(drain_reason))>=10)
  )
);
INSERT INTO repricer_recovery_protocol(singleton,protocol_version) VALUES(TRUE,1);

-- One durable attempt owner per action. An expired lease is a diagnostic signal,
-- NOT permission to replace a DISPATCH_AUTHORIZED owner or resend the old POST.
CREATE TABLE repricer_execution_owners (
  action_id BIGINT PRIMARY KEY REFERENCES repricer_actions(id) ON DELETE RESTRICT,
  worker_instance UUID NOT NULL,
  owner_token UUID NOT NULL UNIQUE,
  protocol_version INTEGER NOT NULL CHECK(protocol_version=1),
  deployment_id TEXT NOT NULL,
  phase TEXT NOT NULL CHECK(phase IN(
    'CLAIMED','DISPATCH_AUTHORIZED','RESPONSE_RECORDED','ABANDONED_UNKNOWN','RETIRED'
  )),
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  lease_expires_at TIMESTAMPTZ NOT NULL,
  dispatch_authorized_at TIMESTAMPTZ,
  retired_at TIMESTAMPTZ,
  CHECK(lease_expires_at>claimed_at),
  CHECK(phase<>'DISPATCH_AUTHORIZED' OR dispatch_authorized_at IS NOT NULL)
);

-- Separate durable receipt/idempotency identity: no JSON-only hidden lock/state.
-- The future implementation must write receipt, action transition and audit
-- together under the shared executor protocol in ONE transaction.
CREATE TABLE repricer_reconciliation_receipts (
  id BIGSERIAL PRIMARY KEY,
  action_id BIGINT NOT NULL UNIQUE REFERENCES repricer_actions(id) ON DELETE RESTRICT,
  idempotency_key TEXT NOT NULL UNIQUE CHECK(length(trim(idempotency_key))>0),
  marketplace TEXT NOT NULL CHECK(marketplace IN('TRENDYOL','HEPSIBURADA')),
  barcode TEXT NOT NULL,
  actor TEXT NOT NULL CHECK(length(trim(actor))>0),
  reason TEXT NOT NULL CHECK(length(trim(reason))>=10),
  external_outcome TEXT NOT NULL CHECK(external_outcome='UNKNOWN'),
  preview_fingerprint TEXT NOT NULL,
  observed_market_price NUMERIC(14,2) NOT NULL CHECK(observed_market_price>0),
  observed_at TIMESTAMPTZ NOT NULL,
  before_snapshot JSONB NOT NULL,
  after_snapshot JSONB NOT NULL,
  audit_id BIGINT NOT NULL UNIQUE REFERENCES audit_logs(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Intentionally no UPDATE of existing actions, no mass closure, no new jobs,
-- and no down migration that could discard UNKNOWN outcome/audit evidence.
