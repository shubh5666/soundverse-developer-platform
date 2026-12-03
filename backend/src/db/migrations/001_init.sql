-- Soundverse API platform schema. PostgreSQL is the source of truth for access,
-- metering, idempotency, persistent jobs, and webhook deliveries.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

DO $$ BEGIN
  CREATE TYPE api_key_mode AS ENUM ('test', 'live');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE generation_status AS ENUM ('queued', 'running', 'succeeded', 'failed', 'canceled');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE reservation_status AS ENUM ('reserved', 'settled', 'released');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE ledger_entry_type AS ENUM ('reservation', 'settlement', 'release', 'overage');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE rate_window_type AS ENUM ('hour', 'day');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE webhook_delivery_status AS ENUM ('queued', 'delivering', 'retrying', 'succeeded', 'failed');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TABLE IF NOT EXISTS plans (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  monthly_credits INTEGER NOT NULL CHECK (monthly_credits >= 0),
  parallel_generations INTEGER NOT NULL CHECK (parallel_generations > 0),
  requests_per_hour INTEGER NOT NULL CHECK (requests_per_hour > 0),
  requests_per_day INTEGER NOT NULL CHECK (requests_per_day > 0),
  allowed_licenses TEXT[] NOT NULL CHECK (cardinality(allowed_licenses) > 0),
  allow_overage BOOLEAN NOT NULL DEFAULT FALSE,
  test_keys_only BOOLEAN NOT NULL DEFAULT FALSE,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 160),
  plan_id TEXT NOT NULL REFERENCES plans(id),
  active_generation_count INTEGER NOT NULL DEFAULT 0 CHECK (active_generation_count >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  email TEXT NOT NULL CHECK (char_length(email) BETWEEN 3 AND 320),
  password_hash TEXT NOT NULL,
  display_name TEXT NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 160),
  email_verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_unique ON users (LOWER(email));

CREATE TABLE IF NOT EXISTS email_verification_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash CHAR(64) NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (expires_at > created_at)
);
CREATE INDEX IF NOT EXISTS email_verification_tokens_user_idx
  ON email_verification_tokens (user_id, expires_at DESC);

CREATE TABLE IF NOT EXISTS dashboard_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_jti UUID NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (expires_at > created_at)
);
CREATE INDEX IF NOT EXISTS dashboard_sessions_active_idx
  ON dashboard_sessions (user_id, expires_at DESC) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS api_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
  mode api_key_mode NOT NULL,
  key_prefix TEXT NOT NULL UNIQUE CHECK (char_length(key_prefix) BETWEEN 8 AND 100),
  secret_hash TEXT NOT NULL,
  scopes TEXT[] NOT NULL CHECK (cardinality(scopes) > 0),
  rotated_from_id UUID REFERENCES api_keys(id) ON DELETE SET NULL,
  revoked_at TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS api_keys_active_prefix_idx
  ON api_keys (key_prefix) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS api_keys_account_idx
  ON api_keys (account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS audit_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID REFERENCES accounts(id) ON DELETE SET NULL,
  actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  event_type TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS audit_events_account_created_idx
  ON audit_events (account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS generations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  public_id TEXT NOT NULL UNIQUE CHECK (public_id ~ '^gen_[A-Za-z0-9_-]+$'),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  api_key_id UUID NOT NULL REFERENCES api_keys(id) ON DELETE RESTRICT,
  plan_id_at_creation TEXT NOT NULL REFERENCES plans(id),
  status generation_status NOT NULL DEFAULT 'queued',
  prompt TEXT NOT NULL CHECK (char_length(prompt) BETWEEN 1 AND 4100),
  requested_duration_sec INTEGER NOT NULL CHECK (requested_duration_sec BETWEEN 3 AND 600),
  license TEXT NOT NULL,
  instrumental BOOLEAN NOT NULL DEFAULT FALSE,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  requested_credits INTEGER NOT NULL DEFAULT 0 CHECK (requested_credits >= 0),
  is_test_job BOOLEAN NOT NULL DEFAULT FALSE,
  provider_name TEXT,
  provider_job_id TEXT,
  provider_attempts INTEGER NOT NULL DEFAULT 0 CHECK (provider_attempts >= 0),
  worker_lease_token UUID,
  worker_lease_expires_at TIMESTAMPTZ,
  cancel_requested_at TIMESTAMPTZ,
  capacity_released_at TIMESTAMPTZ,
  output_object_key TEXT,
  output_duration_sec NUMERIC(10, 3),
  output_format TEXT,
  error_code TEXT,
  error_message TEXT,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (
    (status IN ('queued', 'running') AND completed_at IS NULL)
    OR status IN ('succeeded', 'failed', 'canceled')
  )
);
CREATE INDEX IF NOT EXISTS generations_account_created_idx
  ON generations (account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS generations_account_status_created_idx
  ON generations (account_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS generations_claim_idx
  ON generations (created_at ASC)
  WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS generations_expired_lease_idx
  ON generations (worker_lease_expires_at ASC)
  WHERE status = 'running';

CREATE TABLE IF NOT EXISTS usage_periods (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  period_start DATE NOT NULL,
  included_credits INTEGER NOT NULL CHECK (included_credits >= 0),
  reserved_credits INTEGER NOT NULL DEFAULT 0 CHECK (reserved_credits >= 0),
  settled_credits INTEGER NOT NULL DEFAULT 0 CHECK (settled_credits >= 0),
  overage_credits INTEGER NOT NULL DEFAULT 0 CHECK (overage_credits >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_id, period_start),
  CHECK (date_trunc('month', period_start::timestamp)::date = period_start)
);

CREATE TABLE IF NOT EXISTS usage_reservations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  usage_period_id UUID NOT NULL REFERENCES usage_periods(id) ON DELETE RESTRICT,
  generation_id UUID NOT NULL UNIQUE REFERENCES generations(id) ON DELETE RESTRICT,
  credits INTEGER NOT NULL CHECK (credits >= 0),
  is_overage BOOLEAN NOT NULL DEFAULT FALSE,
  status reservation_status NOT NULL DEFAULT 'reserved',
  settled_at TIMESTAMPTZ,
  released_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (
    (status = 'reserved' AND settled_at IS NULL AND released_at IS NULL)
    OR (status = 'settled' AND settled_at IS NOT NULL AND released_at IS NULL)
    OR (status = 'released' AND released_at IS NOT NULL AND settled_at IS NULL)
  )
);
CREATE INDEX IF NOT EXISTS usage_reservations_period_status_idx
  ON usage_reservations (usage_period_id, status);

CREATE TABLE IF NOT EXISTS usage_ledger (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  usage_period_id UUID NOT NULL REFERENCES usage_periods(id) ON DELETE RESTRICT,
  reservation_id UUID REFERENCES usage_reservations(id) ON DELETE RESTRICT,
  generation_id UUID REFERENCES generations(id) ON DELETE RESTRICT,
  api_key_id UUID REFERENCES api_keys(id) ON DELETE RESTRICT,
  entry_type ledger_entry_type NOT NULL,
  credits_delta INTEGER NOT NULL,
  note TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (
    (entry_type = 'reservation' AND credits_delta <= 0)
    OR (entry_type = 'settlement' AND credits_delta = 0)
    OR (entry_type = 'release' AND credits_delta >= 0)
    OR (entry_type = 'overage' AND credits_delta <= 0)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS usage_ledger_reservation_entry_unique
  ON usage_ledger (reservation_id, entry_type)
  WHERE reservation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS usage_ledger_account_created_idx
  ON usage_ledger (account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS usage_ledger_api_key_created_idx
  ON usage_ledger (api_key_id, created_at DESC);

CREATE TABLE IF NOT EXISTS rate_limit_counters (
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  window_type rate_window_type NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0 CHECK (request_count >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (account_id, window_type, window_start)
);

CREATE TABLE IF NOT EXISTS idempotency_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  key_hash CHAR(64) NOT NULL,
  request_hash CHAR(64) NOT NULL,
  generation_id UUID NOT NULL UNIQUE REFERENCES generations(id) ON DELETE RESTRICT,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_id, key_hash),
  CHECK (expires_at > created_at)
);
CREATE INDEX IF NOT EXISTS idempotency_records_expiry_idx
  ON idempotency_records (expires_at);

CREATE TABLE IF NOT EXISTS webhook_endpoints (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  url TEXT NOT NULL CHECK (char_length(url) <= 2048),
  description TEXT,
  signing_secret_encrypted TEXT NOT NULL,
  validated_ips INET[] NOT NULL DEFAULT ARRAY[]::INET[],
  disabled_at TIMESTAMPTZ,
  last_success_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_id, url)
);
CREATE INDEX IF NOT EXISTS webhook_endpoints_account_idx
  ON webhook_endpoints (account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  endpoint_id UUID NOT NULL REFERENCES webhook_endpoints(id) ON DELETE CASCADE,
  generation_id UUID NOT NULL REFERENCES generations(id) ON DELETE RESTRICT,
  event_type TEXT NOT NULL CHECK (event_type IN ('generation.succeeded', 'generation.failed')),
  status webhook_delivery_status NOT NULL DEFAULT 'queued',
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  lease_token UUID,
  lease_expires_at TIMESTAMPTZ,
  delivery_id UUID NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  payload JSONB NOT NULL,
  payload_hash CHAR(64) NOT NULL,
  last_response_status INTEGER,
  last_error TEXT,
  delivered_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (endpoint_id, generation_id, event_type)
);
CREATE INDEX IF NOT EXISTS webhook_deliveries_claim_idx
  ON webhook_deliveries (next_attempt_at ASC)
  WHERE status IN ('queued', 'retrying');
CREATE INDEX IF NOT EXISTS webhook_deliveries_expired_lease_idx
  ON webhook_deliveries (lease_expires_at ASC)
  WHERE status = 'delivering';

CREATE OR REPLACE FUNCTION prevent_append_only_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS usage_ledger_append_only ON usage_ledger;
CREATE TRIGGER usage_ledger_append_only
  BEFORE UPDATE OR DELETE ON usage_ledger
  FOR EACH ROW EXECUTE FUNCTION prevent_append_only_mutation();

DROP TRIGGER IF EXISTS audit_events_append_only ON audit_events;
CREATE TRIGGER audit_events_append_only
  BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION prevent_append_only_mutation();

DROP TRIGGER IF EXISTS plans_set_updated_at ON plans;
CREATE TRIGGER plans_set_updated_at BEFORE UPDATE ON plans
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
DROP TRIGGER IF EXISTS accounts_set_updated_at ON accounts;
CREATE TRIGGER accounts_set_updated_at BEFORE UPDATE ON accounts
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
DROP TRIGGER IF EXISTS users_set_updated_at ON users;
CREATE TRIGGER users_set_updated_at BEFORE UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
DROP TRIGGER IF EXISTS api_keys_set_updated_at ON api_keys;
CREATE TRIGGER api_keys_set_updated_at BEFORE UPDATE ON api_keys
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
DROP TRIGGER IF EXISTS generations_set_updated_at ON generations;
CREATE TRIGGER generations_set_updated_at BEFORE UPDATE ON generations
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
DROP TRIGGER IF EXISTS usage_periods_set_updated_at ON usage_periods;
CREATE TRIGGER usage_periods_set_updated_at BEFORE UPDATE ON usage_periods
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
DROP TRIGGER IF EXISTS webhook_endpoints_set_updated_at ON webhook_endpoints;
CREATE TRIGGER webhook_endpoints_set_updated_at BEFORE UPDATE ON webhook_endpoints
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
DROP TRIGGER IF EXISTS webhook_deliveries_set_updated_at ON webhook_deliveries;
CREATE TRIGGER webhook_deliveries_set_updated_at BEFORE UPDATE ON webhook_deliveries
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

INSERT INTO plans (
  id, display_name, monthly_credits, parallel_generations, requests_per_hour,
  requests_per_day, allowed_licenses, allow_overage, test_keys_only
) VALUES
  ('sandbox', 'Sandbox', 0, 1, 60, 500, ARRAY['royalty_free'], FALSE, TRUE),
  ('starter', 'Starter', 200, 3, 300, 3000, ARRAY['royalty_free', 'sync'], FALSE, FALSE),
  ('growth', 'Growth', 2000, 10, 2000, 30000, ARRAY['royalty_free', 'sync', 'full_ownership'], TRUE, FALSE)
ON CONFLICT (id) DO NOTHING;
