-- HB cash schema candidate; deployment runs this file: separate release approval required.
-- 043 remains reserved for parked recovery; runner orders full filenames, not contiguous integers.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
ALTER TABLE products ADD COLUMN IF NOT EXISTS hb_cash_economics JSONB;
-- Nullable, no default/backfill/index or price/policy/stock/mapping changes.
