-- P0: quitação presencial PIX/cartão e evidência de baixa manual de estorno.

CREATE TABLE IF NOT EXISTS manual_pickup_payments (
  payment_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL UNIQUE REFERENCES orders(order_id),
  payment_method VARCHAR(8) NOT NULL CHECK (payment_method IN ('PIX', 'CARD', 'CASH')),
  amount_paid_cents INTEGER NOT NULL CHECK (amount_paid_cents >= 0),
  transaction_reference VARCHAR(128),
  origin VARCHAR(32) NOT NULL DEFAULT 'MANUAL_COUNTER',
  actor_id VARCHAR(128) NOT NULL,
  confirmed_by_request_id VARCHAR(128) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_manual_pickup_transaction_reference UNIQUE (transaction_reference)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_manual_pickup_payment_transaction
  ON manual_pickup_payments (transaction_reference)
  WHERE transaction_reference IS NOT NULL;

ALTER TABLE refund_outbox
  ADD COLUMN IF NOT EXISTS manual_evidence_reference VARCHAR(128),
  ADD COLUMN IF NOT EXISTS manual_duplicate_confirmed BOOLEAN;
