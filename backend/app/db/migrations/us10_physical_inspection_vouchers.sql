-- Estrutura de conferência física e vale-troca da US10 (RN-02).
-- Emite vale-troca com validade (90 dias) e controle de saldo residual para uso parcial,
-- ou bloqueia a emissão movendo o pedido para EmAuditoria quando houver divergência física.

-- Garante compatibilidade aditiva das colunas consultadas/atualizadas pelo fluxo de pós-venda.
ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS total_cents INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE TABLE IF NOT EXISTS return_inspections (
  inspection_id UUID PRIMARY KEY,
  return_id UUID NOT NULL REFERENCES return_requests (return_id),
  order_id UUID NOT NULL REFERENCES orders (order_id),
  has_discrepancy BOOLEAN NOT NULL DEFAULT FALSE,
  discrepancy_notes TEXT,
  inspected_by TEXT NOT NULL,
  inspector_role VARCHAR(24) NOT NULL CHECK (inspector_role IN ('atendente', 'admin')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_return_inspections_return_id UNIQUE (return_id)
);

CREATE TABLE IF NOT EXISTS exchange_vouchers (
  voucher_id UUID PRIMARY KEY,
  code VARCHAR(64) NOT NULL UNIQUE,
  order_id UUID NOT NULL REFERENCES orders (order_id),
  return_id UUID NOT NULL REFERENCES return_requests (return_id),
  initial_amount_cents INTEGER NOT NULL CHECK (initial_amount_cents > 0),
  remaining_amount_cents INTEGER NOT NULL CHECK (
    remaining_amount_cents >= 0 AND remaining_amount_cents <= initial_amount_cents
  ),
  expires_at TIMESTAMPTZ NOT NULL,
  status VARCHAR(16) NOT NULL CHECK (status IN ('ACTIVE', 'EXHAUSTED', 'EXPIRED', 'BLOCKED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Trilha de utilizações parciais do vale-troca para controle auditável de saldo residual.
CREATE TABLE IF NOT EXISTS voucher_redemptions (
  redemption_id UUID PRIMARY KEY,
  voucher_id UUID NOT NULL REFERENCES exchange_vouchers (voucher_id),
  target_order_id UUID REFERENCES orders (order_id),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  remaining_after_cents INTEGER NOT NULL CHECK (remaining_after_cents >= 0),
  idempotency_key VARCHAR(128) UNIQUE,
  redeemed_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_exchange_vouchers_order_id
  ON exchange_vouchers (order_id);

CREATE INDEX IF NOT EXISTS idx_return_inspections_order_id
  ON return_inspections (order_id);

CREATE INDEX IF NOT EXISTS idx_voucher_redemptions_voucher_id
  ON voucher_redemptions (voucher_id, created_at DESC);
