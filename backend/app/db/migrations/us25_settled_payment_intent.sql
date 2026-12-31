-- Grava o payment intent que efetivamente quitou o pedido.
ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS settled_payment_intent_id UUID;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'fk_orders_settled_payment_intent'
      AND conrelid = 'orders'::regclass
  ) THEN
    ALTER TABLE orders
      ADD CONSTRAINT fk_orders_settled_payment_intent
      FOREIGN KEY (settled_payment_intent_id)
      REFERENCES payment_intents(payment_intent_id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_orders_settled_payment_intent
  ON orders(settled_payment_intent_id);

-- Backfill conservador: para pedidos antigos já pagos, usa o primeiro intent PAID.
UPDATE orders o
SET settled_payment_intent_id = (
  SELECT pi.payment_intent_id
  FROM payment_intents pi
  WHERE pi.order_id = o.order_id
    AND pi.status = 'PAID'
  ORDER BY pi.paid_at ASC NULLS LAST, pi.created_at ASC
  LIMIT 1
)
WHERE o.payment_status = 'PAID'
  AND o.settled_payment_intent_id IS NULL;
