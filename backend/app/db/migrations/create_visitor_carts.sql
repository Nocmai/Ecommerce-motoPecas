CREATE TABLE IF NOT EXISTS visitor_carts (
  session_id VARCHAR(256) PRIMARY KEY,
  account_id UUID REFERENCES auth_accounts(id) ON DELETE CASCADE,
  items JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS visitor_carts_account_id_idx
  ON visitor_carts (account_id)
  WHERE account_id IS NOT NULL;