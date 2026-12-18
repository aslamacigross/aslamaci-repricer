SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE file_market_items ALTER COLUMN current_price DROP NOT NULL;
ALTER TABLE file_market_items ADD CONSTRAINT supplier_price_required_except_gratis
  CHECK (current_price IS NOT NULL OR
    (supplier_code IS NOT DISTINCT FROM 'GRATIS' AND source_key LIKE 'gratis-api:%')) NOT VALID;

ALTER TABLE cost_items ALTER COLUMN unit_cost DROP NOT NULL;
ALTER TABLE cost_items ADD CONSTRAINT cost_required_except_gratis
  CHECK (unit_cost IS NOT NULL OR price_source IS NOT DISTINCT FROM 'GRATIS') NOT VALID;
