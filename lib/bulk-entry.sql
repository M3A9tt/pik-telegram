ALTER TABLE events ADD COLUMN defect_subject text, ADD COLUMN defect_detail text;
ALTER TABLE count_corrections ADD COLUMN defect_subject text, ADD COLUMN defect_detail text;

CREATE TABLE bulk_requests (
  id uuid PRIMARY KEY,
  actor text NOT NULL REFERENCES members(id),
  kind text NOT NULL CHECK (kind IN ('counters','batches')),
  input jsonb NOT NULL,
  result jsonb NOT NULL
);
