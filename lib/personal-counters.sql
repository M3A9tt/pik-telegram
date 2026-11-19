ALTER TABLE counters ADD COLUMN owner_id text REFERENCES members(id);
CREATE INDEX counters_owner ON counters(owner_id) WHERE owner_id IS NOT NULL;
