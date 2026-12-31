-- Liga estornos de pagamento duplicado confirmado depois da quitação no balcão
-- ao payment intent atrasado, sem interferir no pedido já entregue e pago.
ALTER TABLE refund_outbox
  ADD COLUMN IF NOT EXISTS payment_intent_id UUID;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'fk_refund_outbox_payment_intent'
      AND conrelid = 'refund_outbox'::regclass
  ) THEN
    ALTER TABLE refund_outbox
      ADD CONSTRAINT fk_refund_outbox_payment_intent
      FOREIGN KEY (payment_intent_id)
      REFERENCES payment_intents(payment_intent_id);
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_refund_outbox_payment_intent
  ON refund_outbox(payment_intent_id)
  WHERE payment_intent_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_refund_outbox_payment_intent
  ON refund_outbox(payment_intent_id);
