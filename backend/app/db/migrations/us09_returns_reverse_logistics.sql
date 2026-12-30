-- Estrutura de logística reversa da US09 (RN-02): devolução até 7 dias ou troca até 30 dias após entrega.
-- Mantém idempotência e vínculo com orders(order_id) e audit_logs.
ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS return_requests (
  return_id UUID PRIMARY KEY,
  order_id UUID NOT NULL REFERENCES orders (order_id),
  request_type VARCHAR(16) NOT NULL CHECK (request_type IN ('DEVOLUCAO', 'TROCA')),
  status VARCHAR(24) NOT NULL CHECK (status IN ('SolicitacaoTroca', 'EmConferencia', 'Recusada')),
  reason TEXT NOT NULL,
  tracking_code VARCHAR(64) NOT NULL UNIQUE,
  window_days_limit INTEGER NOT NULL CHECK (window_days_limit IN (7, 30)),
  deadline_at TIMESTAMPTZ NOT NULL,
  actor_id TEXT,
  actor_role VARCHAR(24) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_return_requests_order_id
  ON return_requests (order_id);

CREATE INDEX IF NOT EXISTS idx_return_requests_status_created_at
  ON return_requests (status, created_at DESC);
