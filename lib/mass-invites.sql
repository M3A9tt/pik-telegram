ALTER TABLE invites ADD COLUMN approval_required boolean NOT NULL DEFAULT false;
ALTER TABLE invites ALTER COLUMN role DROP NOT NULL;
ALTER TABLE invites ADD CONSTRAINT invite_kind_fields CHECK (
  (approval_required AND role IS NULL AND used_by IS NULL)
  OR (NOT approval_required AND role IS NOT NULL)
);

CREATE TABLE join_requests (
  id text PRIMARY KEY,
  invite_key text NOT NULL REFERENCES invites(key),
  name text NOT NULL,
  job text NOT NULL,
  telegram_name text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  submitted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  reviewed_by text REFERENCES members(id),
  reviewed_at timestamptz,
  CHECK ((status = 'pending' AND reviewed_by IS NULL AND reviewed_at IS NULL)
    OR (status <> 'pending' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL))
);
CREATE INDEX join_requests_pending ON join_requests(submitted_at) WHERE status='pending';
