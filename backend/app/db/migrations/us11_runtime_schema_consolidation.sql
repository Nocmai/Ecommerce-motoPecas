-- Consolidação aditiva de esquema para execução completa em runtime (US01–US10).
-- Preserva integralmente as tabelas e consultas existentes de todas as histórias.

-- Metadados de catálogo/compatibilidade em sku_inventory para servir GET /api/catalog via PostgreSQL.
ALTER TABLE sku_inventory
  ADD COLUMN IF NOT EXISTS name VARCHAR(180) NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS price_cents INTEGER NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  ADD COLUMN IF NOT EXISTS vehicle_brand VARCHAR(64),
  ADD COLUMN IF NOT EXISTS vehicle_model VARCHAR(64),
  ADD COLUMN IF NOT EXISTS vehicle_year INTEGER,
  ADD COLUMN IF NOT EXISTS is_universal BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS warehouse_location VARCHAR(32);

-- Garante presença de user_id e updated_at em orders para US08 (cancelamento) e US09 (logística reversa).
ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS user_id TEXT,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- Permite auditoria de tentativas de visitante anônimo sem violar NOT NULL em actor_id.
ALTER TABLE audit_logs
  ALTER COLUMN actor_id DROP NOT NULL;

-- Garante tabela de consentimentos LGPD standalone caso o controlador us05a_controller seja utilizado.
CREATE TABLE IF NOT EXISTS checkout_customer_consents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id TEXT,
  cpf_normalized VARCHAR(11) NOT NULL,
  email_normalized TEXT NOT NULL,
  phone_normalized VARCHAR(16) NOT NULL,
  address_json JSONB NOT NULL,
  consent_version VARCHAR(32) NOT NULL,
  consent_timestamp TIMESTAMPTZ NOT NULL,
  request_id VARCHAR(64) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Controle de migrações aplicadas.
CREATE TABLE IF NOT EXISTS schema_migrations (
  filename VARCHAR(128) PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
