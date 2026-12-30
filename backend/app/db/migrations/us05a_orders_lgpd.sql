-- Registra o aceite LGPD imutável associado ao pedido, incluindo versão e horário.
ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS cpf_validated BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS consent_version VARCHAR(32) NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS consent_timestamp TIMESTAMPTZ;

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
