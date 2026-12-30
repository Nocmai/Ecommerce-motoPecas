-- Persiste intenções de pagamento e eventos de webhook para processamento idempotente.
CREATE TABLE IF NOT EXISTS payment_intents (
  payment_intent_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES orders(order_id),
  method VARCHAR(24) NOT NULL CHECK (method IN ('PIX', 'CARD_INSTALLMENT')),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  installments INTEGER NOT NULL DEFAULT 1 CHECK (installments BETWEEN 1 AND 12),
  status VARCHAR(24) NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'PAID', 'EXPIRED', 'FAILED')),
  expires_at TIMESTAMPTZ,
  paid_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS payment_webhook_events (
  event_id VARCHAR(128) PRIMARY KEY,
  payment_intent_id UUID REFERENCES payment_intents(payment_intent_id),
  provider VARCHAR(32) NOT NULL DEFAULT 'PIX_GATEWAY',
  payload_hash VARCHAR(128) NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_payment_intents_order_id
  ON payment_intents(order_id);
