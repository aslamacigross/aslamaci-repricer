SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- PostgreSQL rejects SET NOT NULL if any real unknowns exist. The runner rolls
-- back all statements in this migration and retains both data and ledger.
ALTER TABLE file_market_items ALTER COLUMN current_price SET NOT NULL;
ALTER TABLE cost_items ALTER COLUMN unit_cost SET NOT NULL;
ALTER TABLE file_market_items DROP CONSTRAINT supplier_price_required_except_gratis;
ALTER TABLE cost_items DROP CONSTRAINT cost_required_except_gratis;
