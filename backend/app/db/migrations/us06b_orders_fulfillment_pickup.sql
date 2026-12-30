-- Migração aditiva para US06b (Confirmação de Retirada e Pagamento no Balcão — RN-01).
-- Preserva integralmente o esquema e consultas legadas de US05a, US05b e US06a.

-- Garante que as colunas de consentimento LGPD existam antes do trigger de imutabilidade.
ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS cpf_validated BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS consent_version VARCHAR(32) NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS consent_timestamp TIMESTAMPTZ;

-- Consolida a modalidade de entrega/retirada na tabela orders (RN-01).
-- DEFAULT 'BALCAO' garante compatibilidade aditiva com registros criados antes desta migração.
ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS fulfillment_mode VARCHAR(24) NOT NULL DEFAULT 'BALCAO';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chk_orders_fulfillment_mode'
      AND conrelid = 'orders'::regclass
  ) THEN
    ALTER TABLE orders
      ADD CONSTRAINT chk_orders_fulfillment_mode
      CHECK (fulfillment_mode IN ('FRETE_NACIONAL', 'MOTOBOY', 'BALCAO'));
  END IF;
END;
$$;

-- Garante idempotência da trilha de imutabilidade LGPD (trg_orders_consent_immutable).
CREATE OR REPLACE FUNCTION prevent_order_consent_mutation()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.consent_timestamp IS DISTINCT FROM OLD.consent_timestamp
     OR NEW.consent_version IS DISTINCT FROM OLD.consent_version THEN
    RAISE EXCEPTION 'consent_version and consent_timestamp are immutable after creation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_orders_consent_immutable ON orders;
CREATE TRIGGER trg_orders_consent_immutable
BEFORE UPDATE ON orders
FOR EACH ROW
EXECUTE FUNCTION prevent_order_consent_mutation();

-- Consolida presença da coluna actor_id em audit_logs (RNF-02) sem alterar linhas existentes.
ALTER TABLE audit_logs
  ADD COLUMN IF NOT EXISTS actor_id VARCHAR(128) NOT NULL DEFAULT 'system';

-- Verifica explicitamente a existência da chave canônica order_id em orders.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_name = 'orders'
      AND column_name = 'order_id'
  ) THEN
    RAISE EXCEPTION 'A coluna canônica orders.order_id deve existir antes da migração US06b.';
  END IF;
END;
$$;

-- Índices para acelerar consulta da fila de retirada no balcão e rastreabilidade por pedido.
CREATE INDEX IF NOT EXISTS idx_orders_fulfillment_status
  ON orders (fulfillment_mode, status);

CREATE INDEX IF NOT EXISTS idx_audit_logs_order_id
  ON audit_logs (order_id);
