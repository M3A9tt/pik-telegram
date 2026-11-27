CREATE TABLE workshop_subscribers (
  member_id text PRIMARY KEY REFERENCES members(id),
  subscribed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE workshop_deliveries (
  day date NOT NULL,
  hour integer NOT NULL CHECK (hour IN (11,13,16,18)),
  member_id text NOT NULL REFERENCES members(id),
  state text NOT NULL CHECK (state IN ('sending','sent','retry','uncertain','blocked')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (day,hour,member_id)
);
