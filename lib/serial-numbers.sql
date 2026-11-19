ALTER TABLE events ADD COLUMN serial text;
CREATE INDEX events_count_serial ON events(upper(serial),batch_id) WHERE kind='unit' AND serial IS NOT NULL;
