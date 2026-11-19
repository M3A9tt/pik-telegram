ALTER TABLE batches DROP CONSTRAINT good_within_target;
ALTER TABLE batches ADD CONSTRAINT good_within_open_target CHECK (closed_at IS NOT NULL OR good <= target);

ALTER TABLE members ADD COLUMN count_edit_until timestamptz;
ALTER TABLE members ADD CONSTRAINT count_edit_operator_only CHECK (count_edit_until IS NULL OR role = 'operator');

CREATE TABLE count_corrections (
  id uuid PRIMARY KEY,
  batch_id uuid NOT NULL REFERENCES batches(id),
  editor text NOT NULL REFERENCES members(id),
  shift_id uuid NOT NULL REFERENCES shifts(id),
  counter_name text NOT NULL,
  reason text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  before_values jsonb NOT NULL,
  after_values jsonb NOT NULL
);
CREATE INDEX count_corrections_shift ON count_corrections(shift_id, recorded_at DESC);
CREATE INDEX count_corrections_batch ON count_corrections(batch_id);

CREATE TABLE count_correction_entries (
  correction_id uuid NOT NULL REFERENCES count_corrections(id),
  source_id uuid NOT NULL,
  actor text NOT NULL REFERENCES members(id),
  source_at timestamptz NOT NULL,
  good_delta integer NOT NULL,
  defects_delta integer NOT NULL,
  PRIMARY KEY (correction_id, source_id),
  CHECK (good_delta <> 0 OR defects_delta <> 0)
);
CREATE INDEX count_correction_source ON count_correction_entries(source_id);
