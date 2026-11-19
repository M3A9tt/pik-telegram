CREATE INDEX events_actor_activity ON events(actor, recorded_at DESC, id DESC);
CREATE INDEX corrections_actor_activity ON count_corrections(editor, recorded_at DESC, id DESC);
CREATE INDEX shifts_actor_activity ON shift_actions(actor, happened_at DESC, id DESC);
CREATE INDEX events_batch_last_unit ON events(batch_id, tapped_at DESC, seq DESC) WHERE kind = 'unit';
