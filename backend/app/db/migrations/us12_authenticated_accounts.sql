-- Cria contas autenticadas e sessões armazenando somente hashes dos segredos.
CREATE TABLE auth_accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email VARCHAR(254) NOT NULL UNIQUE,
  display_name VARCHAR(120) NOT NULL,
  role VARCHAR(16) NOT NULL CHECK (role IN ('cliente', 'atendente', 'admin')),
  password_hash TEXT NOT NULL,
  disabled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (email = LOWER(email))
);

CREATE UNIQUE INDEX auth_accounts_single_admin_idx
  ON auth_accounts ((role))
  WHERE role = 'admin';

CREATE TABLE auth_sessions (
  session_hash CHAR(64) PRIMARY KEY,
  account_id UUID NOT NULL REFERENCES auth_accounts(id) ON DELETE CASCADE,
  csrf_hash CHAR(64) NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ
);

CREATE INDEX auth_sessions_active_account_idx
  ON auth_sessions (account_id, expires_at)
  WHERE revoked_at IS NULL;
