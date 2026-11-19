CREATE TABLE IF NOT EXISTS members (
  id text PRIMARY KEY,
  name text NOT NULL,
  job text NOT NULL,
  role text NOT NULL CHECK (role IN ('admin', 'operator', 'viewer')),
  active boolean NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS invites (
  key text PRIMARY KEY,
  role text NOT NULL CHECK (role IN ('admin', 'operator', 'viewer')),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '7 days'),
  used_by text REFERENCES members(id)
);

CREATE TABLE IF NOT EXISTS counters (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  target integer NOT NULL CHECK (target BETWEEN 1 AND 1000000)
);

CREATE TABLE IF NOT EXISTS batches (
  id uuid PRIMARY KEY,
  counter_id uuid NOT NULL REFERENCES counters(id),
  number integer NOT NULL CHECK (number > 0),
  label text NOT NULL DEFAULT '',
  target integer NOT NULL CHECK (target BETWEEN 1 AND 1000000),
  closed_at timestamptz,
  closed_by text REFERENCES members(id),
  closer_name text,
  closer_job text,
  UNIQUE (counter_id, number)
);
CREATE UNIQUE INDEX IF NOT EXISTS one_open_batch ON batches(counter_id) WHERE closed_at IS NULL;

CREATE TABLE IF NOT EXISTS events (
  id uuid PRIMARY KEY,
  batch_id uuid NOT NULL REFERENCES batches(id),
  actor text NOT NULL REFERENCES members(id),
  kind text NOT NULL CHECK (kind IN ('unit', 'defect', 'close')),
  item_id uuid REFERENCES events(id),
  tapped_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  CHECK ((kind = 'defect') = (item_id IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS one_defect_per_item ON events(item_id) WHERE kind = 'defect';
CREATE UNIQUE INDEX IF NOT EXISTS one_close_per_batch ON events(batch_id) WHERE kind = 'close';
CREATE INDEX IF NOT EXISTS events_batch_actor ON events(batch_id, actor, kind, seq DESC);
CREATE INDEX IF NOT EXISTS events_recorded ON events(recorded_at);
