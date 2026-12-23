-- Workflow records only. Chains are authoritative for every financial fact.
CREATE TABLE IF NOT EXISTS transfers (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  env           text NOT NULL CHECK (env IN ('testnet', 'mainnet')),
  direction     text NOT NULL CHECK (direction IN ('to_stellar', 'to_base')),
  burn_tx       text NOT NULL,
  base_address  text NOT NULL,
  stellar_address text NOT NULL,
  state         text NOT NULL DEFAULT 'BURN_PENDING',
  nonce         text,
  amount        numeric,
  fee           numeric,
  message       text,
  attestation   text,
  mint_tx       text,
  mint_submitted_at timestamptz,
  error         text,
  attempts      int NOT NULL DEFAULT 0,
  run_after     timestamptz NOT NULL DEFAULT now(),
  locked_until  timestamptz,
  lock_token    uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  -- Scoped to the owner so that nobody can occupy another wallet's burn hash.
  UNIQUE (env, burn_tx, base_address, stellar_address)
);
-- A CCTP nonce is only recorded once its message has passed validation.
CREATE UNIQUE INDEX IF NOT EXISTS transfers_nonce ON transfers (env, direction, nonce) WHERE nonce IS NOT NULL;

CREATE TABLE IF NOT EXISTS transfer_events (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  transfer_id uuid NOT NULL REFERENCES transfers (id),
  at          timestamptz NOT NULL DEFAULT now(),
  state       text NOT NULL,
  detail      text
);
