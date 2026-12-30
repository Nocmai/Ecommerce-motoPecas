-- Registra vencimento da retirada e estados financeiros de estorno pendente/concluído.
ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS pickup_deadline_at TIMESTAMPTZ;

ALTER TABLE orders
  DROP CONSTRAINT IF EXISTS orders_payment_status_check;

ALTER TABLE orders
  ADD CONSTRAINT orders_payment_status_check
  CHECK (payment_status IN ('PENDING', 'PAID', 'REFUND_PENDING', 'REFUNDED'));

CREATE INDEX IF NOT EXISTS idx_orders_pickup_deadline
  ON orders (pickup_deadline_at)
  WHERE status = 'PendenteRetirada'
    AND refund_status IS DISTINCT FROM 'PENDING';
