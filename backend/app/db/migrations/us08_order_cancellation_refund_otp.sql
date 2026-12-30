-- Adiciona colunas de cancelamento, estorno e autenticação de visitante (token/OTP) na US08.
-- Mantém compatibilidade com pedidos já encerrados pela US07 (RESERVATION_EXPIRED_30M).
ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancelled_reason TEXT,
  ADD COLUMN IF NOT EXISTS refund_status VARCHAR(24)
    CHECK (refund_status IN ('NOT_REQUIRED', 'PENDING', 'REFUNDED', 'FAILED')),
  ADD COLUMN IF NOT EXISTS refund_reference VARCHAR(128),
  ADD COLUMN IF NOT EXISTS guest_cancel_token_hash TEXT,
  ADD COLUMN IF NOT EXISTS guest_otp_hash TEXT,
  ADD COLUMN IF NOT EXISTS guest_otp_expires_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_orders_refund_status
  ON orders (refund_status)
  WHERE refund_status IN ('PENDING', 'FAILED');
