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
-- A bridge receipt is the mint on Stellar of the owner's own USDC sent for an intent's plan.
ALTER TABLE intent_receipts DROP CONSTRAINT IF EXISTS intent_receipts_kind_check;
ALTER TABLE intent_receipts ADD CONSTRAINT intent_receipts_kind_check CHECK (kind IN ('open', 'reserve', 'deposit', 'settle', 'cancel', 'release', 'bridge'));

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

-- CCTP transfers sent to fund an intent's approved plan: the owner's own USDC from Base or Solana. The
-- transfer itself is tracked (and verified) by the bridge worker; this row only ties it to the plan.
CREATE TABLE IF NOT EXISTS intent_bridges (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  intent_row  uuid NOT NULL REFERENCES liquidity_intents (id),
  plan_id     uuid NOT NULL REFERENCES funding_plans (id),
  transfer_id uuid NOT NULL UNIQUE,
  direction   text NOT NULL CHECK (direction IN ('to_stellar', 'sol_to_stellar')),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS intent_bridges_intent ON intent_bridges (intent_row);

-- ----- Autonomous treasury agent -----
-- The owner's operating mandate for the agent: application rules only (targets, caps, freshness). The
-- chain-enforced part is the grant. Each revision is signed by the owner's Stellar wallet (SEP-53).
CREATE TABLE IF NOT EXISTS agent_policies (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  uuid NOT NULL REFERENCES credit_accounts (id),
  revision    int NOT NULL,
  policy      jsonb NOT NULL,
  message     text NOT NULL,
  signature   text,
  status      text NOT NULL CHECK (status IN ('draft', 'active', 'superseded')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  approved_at timestamptz,
  UNIQUE (account_id, revision)
);

-- Owner-approved obligations: one-off or a fixed amount every N days, to one grant recipient.
CREATE TABLE IF NOT EXISTS obligations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id      uuid NOT NULL REFERENCES credit_accounts (id),
  grant_row       uuid NOT NULL REFERENCES account_grants (id),
  label           text NOT NULL,
  recipient       text NOT NULL,
  amount          numeric(39, 0) NOT NULL CHECK (amount > 0),
  first_due_at    timestamptz NOT NULL,
  interval_days   int CHECK (interval_days IS NULL OR interval_days BETWEEN 1 AND 31),
  max_occurrences int NOT NULL CHECK (max_occurrences BETWEEN 1 AND 52),
  -- The agent opens each occurrence this long before it is due, and it must settle by due + grace.
  lead_minutes    int NOT NULL,
  grace_minutes   int NOT NULL,
  message         text NOT NULL,
  signature       text,
  status          text NOT NULL CHECK (status IN ('draft', 'active', 'paused', 'ended')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  approved_at     timestamptz
);
CREATE INDEX IF NOT EXISTS obligations_account ON obligations (account_id, status);

-- One row per due date. The key is a hash of (env, account, obligation, revision, due instant): the same
-- occurrence can never open two intents, whatever retries, restarts or duplicate triggers happen.
CREATE TABLE IF NOT EXISTS obligation_occurrences (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  obligation_id  uuid NOT NULL REFERENCES obligations (id),
  seq            int NOT NULL,
  due_at         timestamptz NOT NULL,
  occurrence_key text NOT NULL UNIQUE,
  intent_row     uuid REFERENCES liquidity_intents (id),
  status         text NOT NULL CHECK (status IN ('scheduled', 'open', 'settled', 'closed', 'blocked', 'skipped')),
  reason         text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (obligation_id, seq)
);

-- Variable bills: the signed amount is a cap, and the owner signs each occurrence's exact amount before
-- it opens. Fixed bills keep amount NULL here and pay the obligation's amount.
ALTER TABLE obligations ADD COLUMN IF NOT EXISTS variable boolean NOT NULL DEFAULT false;
ALTER TABLE obligation_occurrences ADD COLUMN IF NOT EXISTS amount numeric(39, 0) CHECK (amount IS NULL OR amount > 0);
ALTER TABLE obligation_occurrences ADD COLUMN IF NOT EXISTS amount_message text;
ALTER TABLE obligation_occurrences ADD COLUMN IF NOT EXISTS amount_signature text;
ALTER TABLE obligation_occurrences ADD COLUMN IF NOT EXISTS amount_set_at timestamptz;

-- The agent's switch, schedule and lease per account. The lease fence increases on every claim, so a
-- run that lost its lease cannot write over a newer one.
CREATE TABLE IF NOT EXISTS agent_state (
  account_id       uuid PRIMARY KEY REFERENCES credit_accounts (id),
  enabled          boolean NOT NULL DEFAULT false,
  next_run_at      timestamptz,
  wake_reason      text,
  last_run_at      timestamptz,
  last_outcome     text,
  lease_holder     text,
  lease_fence      bigint NOT NULL DEFAULT 0,
  lease_expires_at timestamptz
);

-- Every agent cycle: what woke it, what it saw, each step it took and how it ended.
CREATE TABLE IF NOT EXISTS treasury_runs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  uuid NOT NULL REFERENCES credit_accounts (id),
  trigger     text NOT NULL,
  fence       bigint NOT NULL,
  outcome     text,
  snapshot    jsonb,
  steps       jsonb NOT NULL DEFAULT '[]',
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  ms          int
);
CREATE INDEX IF NOT EXISTS treasury_runs_account ON treasury_runs (account_id, started_at DESC);

-- Exact funding proposals the agent raised for the owner. Approving one uses the plan's own endpoint.
CREATE TABLE IF NOT EXISTS agent_approvals (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  uuid NOT NULL REFERENCES credit_accounts (id),
  intent_row  uuid NOT NULL REFERENCES liquidity_intents (id),
  plan_id     uuid NOT NULL UNIQUE REFERENCES funding_plans (id),
  status      text NOT NULL CHECK (status IN ('open', 'approved', 'rejected', 'superseded', 'closed')),
  summary     jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);
CREATE INDEX IF NOT EXISTS agent_approvals_account ON agent_approvals (account_id, status);

-- Agent alerts, one row per subject: the key is kind + subject + revision or status, so a repeat
-- only bumps last_at and seen. A condition that clears is resolved; if it returns it reopens.
CREATE TABLE IF NOT EXISTS agent_alerts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  uuid NOT NULL REFERENCES credit_accounts (id),
  key         text NOT NULL,
  kind        text NOT NULL,
  severity    text NOT NULL CHECK (severity IN ('info', 'warning', 'danger')),
  title       text NOT NULL,
  detail      text NOT NULL,
  first_at    timestamptz NOT NULL DEFAULT now(),
  last_at     timestamptz NOT NULL DEFAULT now(),
  seen        integer NOT NULL DEFAULT 1,
  resolved_at timestamptz,
  UNIQUE (account_id, key)
);
CREATE INDEX IF NOT EXISTS agent_alerts_open ON agent_alerts (account_id) WHERE resolved_at IS NULL;

-- One deterministic in-app report per account per UTC day.
CREATE TABLE IF NOT EXISTS treasury_reports (
  account_id  uuid NOT NULL REFERENCES credit_accounts (id),
  day         date NOT NULL,
  report      jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, day)
);

-- Contract-event index. One checkpoint per network: the last ledger fully read for every account
-- contract. Events are stored once by their RPC id; steps signed outside the app become receipts.
CREATE TABLE IF NOT EXISTS chain_cursors (
  env        text NOT NULL,
  scope      text NOT NULL,
  ledger     integer NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (env, scope)
);
CREATE TABLE IF NOT EXISTS chain_events (
  env         text NOT NULL,
  id          text NOT NULL,
  contract    text NOT NULL,
  ledger      integer NOT NULL,
  tx_hash     text NOT NULL,
  name        text NOT NULL,
  intent_id   numeric(20, 0),
  data        jsonb NOT NULL,
  observed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (env, id)
);
CREATE INDEX IF NOT EXISTS chain_events_contract ON chain_events (env, contract, ledger);
