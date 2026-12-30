-- Migração aditiva para US07 (Expiração Automática de Reservas — 30 minutos).
-- Preserva integralmente o esquema e consultas legadas de US05a, US05b, US06a e US06b.

-- Permite definir explicitamente o instante de expiração da reserva (fallback: created_at + 30 min).
ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS reservation_expires_at TIMESTAMPTZ;

-- Histórico persistente de execuções de jobs agendados (observabilidade e auditoria).
CREATE TABLE IF NOT EXISTS job_runs (
  job_run_id UUID PRIMARY KEY,
  job_name VARCHAR(64) NOT NULL,
  expired_count INTEGER NOT NULL CHECK (expired_count >= 0),
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  status VARCHAR(24) NOT NULL CHECK (status IN ('RUNNING', 'COMPLETED', 'FAILED')),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  error_message TEXT
);

-- Índice parcial para acelerar a varredura do job sem impactar pedidos finalizados.
CREATE INDEX IF NOT EXISTS idx_orders_expirable_status
  ON orders (status, created_at)
  WHERE status IN ('PendentePix', 'PendenteCartao', 'AguardandoPagamento');

CREATE INDEX IF NOT EXISTS idx_job_runs_name_started_at
  ON job_runs (job_name, started_at DESC);
