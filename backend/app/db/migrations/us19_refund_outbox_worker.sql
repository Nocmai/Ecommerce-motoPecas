-- Campos operacionais do worker do outbox financeiro de estornos.
ALTER TABLE refund_outbox
  ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ADD COLUMN IF NOT EXISTS locked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS locked_by TEXT,
  ADD COLUMN IF NOT EXISTS processed_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_refund_outbox_claim
  ON refund_outbox (status, next_attempt_at, updated_at)
  WHERE status IN ('PENDING', 'IN_PROGRESS', 'FAILED');
