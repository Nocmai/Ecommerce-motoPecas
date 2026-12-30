-- Liga o cadastro/consentimento imutável ao pedido que será reservado.
ALTER TABLE checkout_customer_consents
  ADD COLUMN IF NOT EXISTS full_name TEXT,
  ADD COLUMN IF NOT EXISTS order_id UUID REFERENCES orders (order_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_checkout_customer_consents_order_id
  ON checkout_customer_consents (order_id)
  WHERE order_id IS NOT NULL;
