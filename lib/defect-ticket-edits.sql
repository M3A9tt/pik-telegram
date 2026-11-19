CREATE TABLE defect_ticket_edits (
  defect_number bigint NOT NULL,
  unit integer NOT NULL CHECK (unit >= 0),
  revision integer NOT NULL CHECK (revision > 0),
  subject text,
  detail text,
  closed boolean NOT NULL,
  before_values jsonb NOT NULL,
  editor text NOT NULL REFERENCES members(id),
  edited_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (defect_number, unit, revision)
);
