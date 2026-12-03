ALTER TABLE webhook_endpoints
  ADD COLUMN IF NOT EXISTS events TEXT[] NOT NULL DEFAULT ARRAY['generation.succeeded', 'generation.failed'];

ALTER TABLE webhook_endpoints
  DROP CONSTRAINT IF EXISTS webhook_endpoints_events_check;

ALTER TABLE webhook_endpoints
  ADD CONSTRAINT webhook_endpoints_events_check
  CHECK (cardinality(events) > 0 AND events <@ ARRAY['generation.succeeded', 'generation.failed']::TEXT[]);
