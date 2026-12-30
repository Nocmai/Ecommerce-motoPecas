-- US17: Armazena o ID do pagamento no provedor externo (Mercado Pago) para suportar estornos via API.
ALTER TABLE payment_intents
  ADD COLUMN IF NOT EXISTS provider_payment_id TEXT NULL;

CREATE INDEX IF NOT EXISTS idx_payment_intents_order_provider
  ON payment_intents (order_id, created_at DESC);
