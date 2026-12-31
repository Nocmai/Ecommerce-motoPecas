-- Permite um registro de estorno por payment intent duplicado em pedidos já PAID.
ALTER TABLE refund_outbox
  DROP CONSTRAINT IF EXISTS uq_refund_outbox_order;

CREATE UNIQUE INDEX IF NOT EXISTS uq_refund_outbox_cancellation_order
  ON refund_outbox(order_id)
  WHERE payment_intent_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_refund_outbox_payment_intent
  ON refund_outbox(payment_intent_id)
  WHERE payment_intent_id IS NOT NULL;
