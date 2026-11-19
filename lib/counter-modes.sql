ALTER TABLE counters ADD COLUMN mode text NOT NULL DEFAULT 'batch';
ALTER TABLE batches ADD COLUMN mode text NOT NULL DEFAULT 'batch';
UPDATE counters SET mode = 'piece' WHERE target IS NULL;
UPDATE batches SET mode = 'piece' WHERE target IS NULL;
ALTER TABLE counters ADD CONSTRAINT valid_counter_mode CHECK (
  mode IN ('piece','set','batch') AND (mode = 'batch') = (target IS NOT NULL)
);
ALTER TABLE batches ADD CONSTRAINT valid_batch_mode CHECK (
  mode IN ('piece','set','batch') AND (mode = 'batch') = (target IS NOT NULL)
);
ALTER TABLE batches ADD COLUMN deleted_at timestamptz;
ALTER TABLE batches ADD COLUMN mode_version integer NOT NULL DEFAULT 0;
DROP INDEX one_open_batch;
CREATE UNIQUE INDEX one_open_batch ON batches(counter_id) WHERE closed_at IS NULL AND deleted_at IS NULL;
ALTER TABLE count_corrections ADD COLUMN action text NOT NULL DEFAULT 'edit'
  CHECK (action IN ('edit','mode','delete'));
