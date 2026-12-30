-- P0.3: Estabilização do Refund Outbox, lease token, máquina de estados completa,
-- justificativa obrigatória e unicidade de devolução de estoque por pedido/SKU.

ALTER TABLE refund_outbox
  ADD COLUMN IF NOT EXISTS lease_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS lease_token UUID,
  ADD COLUMN IF NOT EXISTS manual_justification TEXT,
  ADD COLUMN IF NOT EXISTS reprocess_reason TEXT;

ALTER TABLE refund_outbox DROP CONSTRAINT IF EXISTS refund_outbox_status_check;
ALTER TABLE refund_outbox
  ADD CONSTRAINT refund_outbox_status_check
  CHECK (status IN (
    'PENDING',
    'IN_PROGRESS',
    'REFUNDED',
    'FAILED',
    'REJECTED',
    'EXHAUSTED',
    'MANUAL_REVIEW'
  ));

-- Garante que um pedido não devolva o mesmo SKU mais de uma vez por estorno/cancelamento.
CREATE UNIQUE INDEX IF NOT EXISTS uq_inventory_movements_order_refund_sku
  ON inventory_movements (order_id, sku_id)
  WHERE origin_type IN ('MANUAL_REFUND', 'AUTOMATIC_REFUND', 'CANCELLATION');

-- Índice otimizado para reivindicação de lease pelo worker.
CREATE INDEX IF NOT EXISTS idx_refund_outbox_claim_lease
  ON refund_outbox (status, next_attempt_at, lease_until, updated_at)
  WHERE status IN ('PENDING', 'IN_PROGRESS', 'FAILED');
