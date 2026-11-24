CREATE INDEX events_serial_suffix ON events (right(serial, 7), batch_id)
  WHERE kind='unit' AND serial IS NOT NULL;
CREATE INDEX defect_positions_serial_suffix ON defect_position_serials (counter_id, right(serial, 7));
