-- Equora credit accounts. The chain is the authority for balances, limits and permissions; these rows
-- index what the owner made, hold each grant's sealed delegate key, and keep payment receipts. Idempotent.

CREATE TABLE IF NOT EXISTS credit_accounts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  env         text NOT NULL CHECK (env IN ('testnet', 'mainnet')),
  owner       text NOT NULL,
  contract    text NOT NULL,
  name        text NOT NULL,
  deploy_tx   text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (env, contract)
);
CREATE INDEX IF NOT EXISTS credit_accounts_owner ON credit_accounts (env, owner);

CREATE TABLE IF NOT EXISTS account_grants (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id    uuid NOT NULL REFERENCES credit_accounts (id),
  label         text NOT NULL,
  delegate      text NOT NULL UNIQUE,
  -- AES-256-GCM under SIGNER_ENCRYPTION_KEY. Never returned by any API.
  sealed_secret text NOT NULL,
  status        text NOT NULL CHECK (status IN ('pending', 'active', 'revoked')),
  grant_id      int,
  create_tx     text,
  revoke_tx     text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, grant_id)
);

CREATE TABLE IF NOT EXISTS recipients (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  env         text NOT NULL,
  owner       text NOT NULL,
  label       text NOT NULL,
  address     text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (env, owner, address)
);

CREATE TABLE IF NOT EXISTS payment_requests (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id      uuid NOT NULL REFERENCES credit_accounts (id),
  grant_row       uuid NOT NULL REFERENCES account_grants (id),
  idempotency_key text NOT NULL,
  requested_by    text NOT NULL CHECK (requested_by IN ('owner', 'agent')),
  recipient       text NOT NULL,
  amount          numeric(39, 0) NOT NULL CHECK (amount > 0),
  memo            text,
  status          text NOT NULL CHECK (status IN ('created', 'refused', 'signing', 'submitted', 'confirmed', 'failed', 'unknown')),
  reason          text,
  tx_hash         text,
  sequence        numeric(20, 0),
  ledger          int,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS payment_requests_account ON payment_requests (account_id, created_at DESC);
-- Requests an agent drafts in chat wait for the owner (awaiting_owner) and may be declined (cancelled).
ALTER TABLE payment_requests DROP CONSTRAINT IF EXISTS payment_requests_status_check;
ALTER TABLE payment_requests ADD CONSTRAINT payment_requests_status_check
  CHECK (status IN ('created', 'awaiting_owner', 'cancelled', 'refused', 'signing', 'submitted', 'confirmed', 'failed', 'unknown'));

-- Agent runs and every tool call they made: names, a digest of validated arguments, a short public
-- summary and timing. Never prompts' secrets, keys or session tokens.
CREATE TABLE IF NOT EXISTS agent_runs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  env         text NOT NULL,
  owner       text NOT NULL,
  run_key     text NOT NULL,
  model       text NOT NULL,
  status      text NOT NULL DEFAULT 'running',
  error       text,
  ms          int,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS tool_events (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id      uuid NOT NULL REFERENCES agent_runs (id),
  tool        text NOT NULL,
  args_digest text NOT NULL,
  ok          boolean NOT NULL,
  summary     text,
  ms          int NOT NULL,
  at          timestamptz NOT NULL DEFAULT now()
);

-- A payment that passes every rule but finds too little cash waits as needs_funds. Its funding
-- proposal compares routes for the owner. It never represents funds, a loan or an approval.
ALTER TABLE payment_requests DROP CONSTRAINT IF EXISTS payment_requests_status_check;
ALTER TABLE payment_requests ADD CONSTRAINT payment_requests_status_check
  CHECK (status IN ('created', 'awaiting_owner', 'needs_funds', 'cancelled', 'refused', 'signing', 'submitted', 'confirmed', 'failed', 'unknown'));
CREATE TABLE IF NOT EXISTS funding_proposals (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  uuid NOT NULL REFERENCES credit_accounts (id),
  payment_id  uuid NOT NULL REFERENCES payment_requests (id),
  shortfall   numeric(39, 0) NOT NULL CHECK (shortfall > 0),
  routes      jsonb NOT NULL,
  status      text NOT NULL CHECK (status IN ('open', 'funded', 'declined', 'expired')),
  chosen      text,
  fund_tx     text,
  expires_at  timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS funding_proposals_open ON funding_proposals (payment_id) WHERE status = 'open';

-- The risk monitor's findings per owner: deterministic, no model involved. A finding is resolved when
-- a later check that read its source successfully no longer reports it; a failed read never resolves.
CREATE TABLE IF NOT EXISTS risk_findings (
  env          text NOT NULL CHECK (env IN ('testnet', 'mainnet')),
  owner        text NOT NULL,
  key          text NOT NULL,
  severity     text NOT NULL CHECK (severity IN ('danger', 'caution', 'info')),
  code         text NOT NULL,
  title        text NOT NULL,
  detail       text NOT NULL,
  source       jsonb NOT NULL,
  action       jsonb,
  first_seen   timestamptz NOT NULL DEFAULT now(),
  last_seen    timestamptz NOT NULL DEFAULT now(),
  resolved_at  timestamptz,
  PRIMARY KEY (env, owner, key)
);
CREATE TABLE IF NOT EXISTS monitor_runs (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  env        text NOT NULL,
  owner      text NOT NULL,
  by         text NOT NULL CHECK (by IN ('worker', 'owner')),
  sources    jsonb NOT NULL,
  findings   int NOT NULL,
  recovered  jsonb NOT NULL,
  ms         int NOT NULL,
  at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS monitor_runs_owner ON monitor_runs (env, owner, at DESC);

-- A Stellar wallet and a Base wallet proven together at sign-in (both signed the same challenge).
-- Lets the background monitor watch that owner's Base loan and CCTP transfers too.
CREATE TABLE IF NOT EXISTS owner_links (
  env        text NOT NULL CHECK (env IN ('testnet', 'mainnet')),
  stellar    text NOT NULL,
  base       text NOT NULL,
  linked_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (env, stellar, base)
);

-- Liquidity intents: a mirror of on-chain obligations. The contract holds the authoritative state,
-- reservation and settlement; these rows index who asked, the exact terms the digest commits to, and
-- every confirmed transaction. A purpose label only, never raw invoice text.
CREATE TABLE IF NOT EXISTS liquidity_intents (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id      uuid NOT NULL REFERENCES credit_accounts (id),
  grant_row       uuid REFERENCES account_grants (id),
  idempotency_key text NOT NULL,
  requested_by    text NOT NULL CHECK (requested_by IN ('owner', 'agent')),
  recipient       text NOT NULL,
  amount          numeric(39, 0) NOT NULL CHECK (amount > 0),
  purpose         text,
  digest          text NOT NULL,
  expires_at      bigint NOT NULL,
  intent_id       numeric(20, 0),
  status          text NOT NULL CHECK (status IN ('draft', 'open', 'settling', 'settled', 'canceled', 'released', 'unknown', 'abandoned')),
  reason          text,
  open_tx         text,
  settle_tx       text,
  close_tx        text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, idempotency_key),
  UNIQUE (account_id, digest),
  UNIQUE (account_id, intent_id)
);
CREATE INDEX IF NOT EXISTS liquidity_intents_account ON liquidity_intents (account_id, created_at DESC);

-- Each confirmed transaction that touched an intent, read back from chain. One row per hash and kind.
CREATE TABLE IF NOT EXISTS intent_receipts (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  intent_row  uuid NOT NULL REFERENCES liquidity_intents (id),
  kind        text NOT NULL CHECK (kind IN ('open', 'reserve', 'deposit', 'settle', 'cancel', 'release')),
  tx_hash     text NOT NULL,
  amount      numeric(39, 0),
  ledger      int,
  by          text NOT NULL,
  plan_id     uuid,
  at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tx_hash, kind)
);

-- Immutable funding quotes. A new revision for every material change; approval records the owner's
-- choice of option, never a signature or a loan.
CREATE TABLE IF NOT EXISTS funding_plans (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  intent_row  uuid NOT NULL REFERENCES liquidity_intents (id),
  revision    int NOT NULL,
  hash        text NOT NULL,
  quote       jsonb NOT NULL,
  status      text NOT NULL CHECK (status IN ('quoted', 'approved', 'completed', 'superseded', 'declined')),
  chosen      text,
  expires_at  timestamptz NOT NULL,
  approved_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (intent_row, revision)
);
