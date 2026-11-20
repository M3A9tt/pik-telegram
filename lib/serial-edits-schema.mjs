export const serialEditsSchema = `
CREATE TABLE item_serial_edits (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  item_id uuid NOT NULL REFERENCES events(id),
  actor text NOT NULL REFERENCES members(id),
  previous_serial text,
  serial text NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX item_serial_edits_history ON item_serial_edits(item_id,id DESC);
`
