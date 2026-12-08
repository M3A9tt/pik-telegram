ALTER TABLE bulk_requests DROP CONSTRAINT bulk_requests_kind_check;
ALTER TABLE bulk_requests ADD CONSTRAINT bulk_requests_kind_check
  CHECK (kind IN ('counters','batches','corrections','pallets'));
