CREATE TABLE IF NOT EXISTS pallets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  counter_id uuid NOT NULL REFERENCES counters(id),
  created_by text NOT NULL REFERENCES members(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  released_at timestamptz,
  released_by text REFERENCES members(id)
);

CREATE TABLE IF NOT EXISTS pallet_items (
  pallet_id uuid NOT NULL REFERENCES pallets(id),
  item_id uuid NOT NULL,
  record_number bigint NOT NULL,
  serial_at_pack text,
  released_at timestamptz,
  PRIMARY KEY (pallet_id, item_id)
);
-- Keep membership history if the event is undone. One active pallet per recorded item.
CREATE UNIQUE INDEX IF NOT EXISTS pallet_items_active_item ON pallet_items(item_id) WHERE released_at IS NULL;
CREATE INDEX IF NOT EXISTS pallets_active_counter ON pallets(counter_id, number DESC) WHERE released_at IS NULL;
