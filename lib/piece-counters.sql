ALTER TABLE counters ALTER COLUMN target DROP NOT NULL;
ALTER TABLE batches ALTER COLUMN target DROP NOT NULL;
ALTER TABLE batches ADD CONSTRAINT closed_batch_requires_target CHECK (target IS NOT NULL OR closed_at IS NULL);
