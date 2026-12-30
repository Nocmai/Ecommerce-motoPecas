ALTER TABLE refund_outbox
  ADD COLUMN IF NOT EXISTS terminal_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS terminal_reason TEXT,
  ADD COLUMN IF NOT EXISTS confirmation_origin VARCHAR(16),
  ADD COLUMN IF NOT EXISTS confirmed_by VARCHAR(128),
  ADD COLUMN IF NOT EXISTS reprocess_authorized_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reprocess_authorized_by VARCHAR(128),
  ADD COLUMN IF NOT EXISTS reprocess_request_id VARCHAR(128),
  ADD COLUMN IF NOT EXISTS provider_result VARCHAR(16);

ALTER TABLE refund_outbox DROP CONSTRAINT IF EXISTS refund_outbox_status_check;
ALTER TABLE refund_outbox
  ADD CONSTRAINT refund_outbox_status_check
  CHECK (status IN ('PENDING', 'IN_PROGRESS', 'REFUNDED', 'FAILED', 'REJECTED'));

ALTER TABLE refund_outbox
  ADD CONSTRAINT refund_outbox_confirmation_origin_check
  CHECK (confirmation_origin IS NULL OR confirmation_origin IN ('AUTOMATIC', 'MANUAL'));

CREATE TABLE IF NOT EXISTS inventory_movements (
  id BIGSERIAL PRIMARY KEY,
  origin_type VARCHAR(32) NOT NULL,
  origin_id TEXT NOT NULL,
  sku_id BIGINT NOT NULL REFERENCES sku_inventory(sku_id),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  order_id UUID NOT NULL REFERENCES orders(order_id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (origin_type, origin_id, sku_id)
);

CREATE INDEX IF NOT EXISTS idx_refund_outbox_claim_p0
  ON refund_outbox (status, terminal_at, next_attempt_at, updated_at)
  WHERE status IN ('PENDING', 'IN_PROGRESS', 'FAILED');
