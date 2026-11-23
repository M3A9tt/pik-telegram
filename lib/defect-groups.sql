ALTER TABLE count_corrections
  ADD COLUMN operation_parent uuid REFERENCES count_corrections(id),
  ADD COLUMN operation_summary jsonb;
ALTER TABLE bulk_requests DROP CONSTRAINT bulk_requests_kind_check;
ALTER TABLE bulk_requests ADD CONSTRAINT bulk_requests_kind_check
  CHECK (kind IN ('counters','batches','corrections'));
