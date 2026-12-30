-- Outbox financeiro para estornos iniciados pelo cancelamento.
-- A confirmação externa nunca é responsável pela atomicidade do estado local.
CREATE TABLE IF NOT EXISTS refund_outbox (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  reason TEXT NOT NULL,
  status VARCHAR(24) NOT NULL
    CHECK (status IN ('PENDING', 'IN_PROGRESS', 'REFUNDED', 'FAILED')),
  provider_reference VARCHAR(128),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  last_attempt_at TIMESTAMPTZ,
  last_error TEXT,
  idempotency_key VARCHAR(128) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_refund_outbox_order UNIQUE (order_id),
  CONSTRAINT uq_refund_outbox_idempotency UNIQUE (idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_refund_outbox_pending
  ON refund_outbox (status, updated_at)
  WHERE status IN ('PENDING', 'IN_PROGRESS', 'FAILED');
