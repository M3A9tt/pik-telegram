CREATE TABLE shifts (
  id uuid PRIMARY KEY,
  actor text NOT NULL REFERENCES members(id),
  name text NOT NULL,
  job text NOT NULL,
  started_at timestamptz NOT NULL,
  ended_at timestamptz CHECK (ended_at >= started_at)
);
CREATE UNIQUE INDEX shifts_one_active ON shifts(actor) WHERE ended_at IS NULL;
CREATE INDEX shifts_actor_history ON shifts(actor, started_at DESC);
CREATE INDEX shifts_history ON shifts(started_at DESC);

CREATE TABLE shift_breaks (
  id uuid PRIMARY KEY,
  shift_id uuid NOT NULL REFERENCES shifts(id),
  started_at timestamptz NOT NULL,
  ended_at timestamptz CHECK (ended_at >= started_at)
);
CREATE UNIQUE INDEX shift_breaks_one_active ON shift_breaks(shift_id) WHERE ended_at IS NULL;
CREATE INDEX shift_breaks_history ON shift_breaks(shift_id, started_at);

CREATE TABLE shift_actions (
  id uuid PRIMARY KEY,
  actor text NOT NULL REFERENCES members(id),
  kind text NOT NULL CHECK (kind IN ('start', 'pause', 'resume', 'end')),
  happened_at timestamptz NOT NULL,
  seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE
);
CREATE INDEX shift_actions_latest ON shift_actions(actor, seq DESC);
