/**
 * Camada de acesso a dados para expiração automática de reservas (US07).
 * Opera com cliente dedicado por transação ACID e bloqueio FOR UPDATE SKIP LOCKED
 * para impedir processamento duplicado entre múltiplas instâncias do agendador.
 */

export type ExpirableOrderStatus =
  | "PendentePix"
  | "PendenteCartao"
  | "AguardandoPagamento"
  | "PendenteRetirada";

export interface ExpiredOrderItem {
  skuId: string;
  quantity: number;
}

export interface ExpiredOrderRecord {
  orderId: string;
  status: ExpirableOrderStatus;
  reservationExpiresAt?: Date | string | null;
  paymentStatus?: 'PENDING' | 'PAID' | 'REFUND_PENDING' | 'REFUNDED';
  items: ExpiredOrderItem[];
}

export interface ExpirationAuditEntry {
  requestId: string;
  actorId: string;
  actorRole: "system" | "admin";
  orderId: string;
  eventType: string;
  beforeState: string;
  afterState: string;
  metadata?: Record<string, unknown>;
}

export interface JobRunRecord {
  jobRunId: string;
  jobName: string;
  expiredCount: number;
  durationMs: number;
  status: "COMPLETED" | "FAILED";
  startedAt: string;
  finishedAt: string;
  errorMessage?: string | null;
}

export interface PgQueryable {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[]
  ): Promise<{ rows: T[]; rowCount?: number | null }>;
}

export interface PgPoolLike extends PgQueryable {
  connect?: () => Promise<PgQueryable & { release: () => void }>;
}

export interface PgTransactionClient extends PgQueryable {
  begin(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

export interface ExpirationRepository {
  withTransaction<T>(fn: (tx: PgTransactionClient) => Promise<T>): Promise<T>;
  findExpiredOrdersForUpdate(
    tx: PgTransactionClient,
    cutoffIso: string,
    batchSize: number
  ): Promise<ExpiredOrderRecord[]>;
  cancelOrderIfPending(tx: PgTransactionClient, orderId: string): Promise<boolean>;
  markPickupRefundPending(tx: PgTransactionClient, orderId: string): Promise<boolean>;
  restoreStock(tx: PgTransactionClient, skuId: string, quantity: number): Promise<void>;
  expirePendingPaymentIntents(tx: PgTransactionClient, orderId: string): Promise<void>;
  insertAuditLog(tx: PgTransactionClient, entry: ExpirationAuditEntry): Promise<void>;
  recordJobRun(entry: JobRunRecord): Promise<void>;
  listRecentJobRuns(limit: number): Promise<JobRunRecord[]>;
}

/**
 * Implementação PostgreSQL do repositório de expiração de reservas (US07).
 */
export function createPostgresExpirationRepository(pool: PgPoolLike): ExpirationRepository {
  return {
    async withTransaction<T>(fn: (tx: PgTransactionClient) => Promise<T>): Promise<T> {
      const dedicatedClient = pool.connect ? await pool.connect() : null;
      const executor: PgQueryable = dedicatedClient ?? pool;

      const tx: PgTransactionClient = {
        query: (sql, params) => executor.query(sql, params),
        begin: async () => {
          await executor.query("BEGIN");
        },
        commit: async () => {
          await executor.query("COMMIT");
        },
        rollback: async () => {
          await executor.query("ROLLBACK");
        },
      };

      await tx.begin();
      try {
        const result = await fn(tx);
        await tx.commit();
        return result;
      } catch (error) {
        try {
          await tx.rollback();
        } catch {
          // Preserva o erro original caso o rollback falhe em conexão já abortada.
        }
        throw error;
      } finally {
        dedicatedClient?.release();
      }
    },

    async findExpiredOrdersForUpdate(tx, cutoffIso, batchSize) {
      // SKIP LOCKED evita contenção e dupla expiração em execuções paralelas do job.
      // Retiradas não pagas seguem os 30 min da reserva; as pagas usam o prazo de retirada.
      const orderResult = await tx.query<{
        order_id: string;
        status: ExpirableOrderStatus;
        reservation_expires_at: Date | string | null;
        payment_status: 'PENDING' | 'PAID' | 'REFUND_PENDING' | 'REFUNDED';
      }>(
        `SELECT order_id, status, reservation_expires_at, payment_status
         FROM orders
         WHERE (
             status IN ('PendentePix', 'PendenteCartao', 'AguardandoPagamento')
             AND payment_status = 'PENDING'
             AND COALESCE(reservation_expires_at, created_at + INTERVAL '30 minutes') <= $1::timestamptz
           )
           OR (
             status = 'PendenteRetirada'
             AND payment_status = 'PENDING'
             AND refund_status IS DISTINCT FROM 'PENDING'
             AND COALESCE(reservation_expires_at, created_at + INTERVAL '30 minutes') <= $1::timestamptz
           )
           OR (
             status = 'PendenteRetirada'
             AND payment_status = 'PAID'
             AND pickup_deadline_at <= $1::timestamptz
             AND refund_status IS DISTINCT FROM 'PENDING'
           )
         ORDER BY created_at ASC
         LIMIT $2
         FOR UPDATE SKIP LOCKED`,
        [cutoffIso, batchSize]
      );

      const records: ExpiredOrderRecord[] = [];
      for (const row of orderResult.rows) {
        const itemsResult = await tx.query<{ sku_id: string | number; quantity: number }>(
          `SELECT sku_id, quantity
           FROM order_items
           WHERE order_id = $1
           ORDER BY sku_id ASC`,
          [row.order_id]
        );

        records.push({
          orderId: row.order_id,
          status: row.status,
          reservationExpiresAt: row.reservation_expires_at,
          paymentStatus: row.payment_status,
          items: itemsResult.rows.map((item) => ({
            skuId: String(item.sku_id),
            quantity: Number(item.quantity),
          })),
        });
      }

      return records;
    },

    async cancelOrderIfPending(tx, orderId) {
      // Guarda condicional impede cancelar pedido recém-aprovado por webhook concorrente.
      const result = await tx.query(
        `UPDATE orders
         SET status = 'Cancelado',
             cancelled_at = NOW(),
             cancelled_reason = 'RESERVATION_EXPIRED',
             refund_status = 'NOT_REQUIRED',
             reservation_expires_at = NULL,
             pickup_deadline_at = NULL,
             updated_at = NOW()
         WHERE order_id = $1
           AND payment_status = 'PENDING'
           AND status IN ('PendentePix', 'PendenteCartao', 'AguardandoPagamento', 'PendenteRetirada')`,
        [orderId]
      );
      return (result.rowCount ?? 0) > 0;
    },

    async markPickupRefundPending(tx, orderId) {
      const result = await tx.query(
        `UPDATE orders
         SET payment_status = 'REFUND_PENDING',
             refund_status = 'PENDING',
             updated_at = NOW()
         WHERE order_id = $1
           AND status = 'PendenteRetirada'
           AND payment_status = 'PAID'
           AND refund_status IS DISTINCT FROM 'PENDING'`,
        [orderId]
      );
      return (result.rowCount ?? 0) === 1;
    },

    async restoreStock(tx, skuId, quantity) {
      // Restaura saldo e incrementa version para sinalizar atualização aos checkouts concorrentes (RNF-01).
      await tx.query(
        `UPDATE sku_inventory
         SET quantity = quantity + $2,
             version = version + 1,
             updated_at = NOW()
         WHERE sku_id = $1`,
        [skuId, quantity]
      );
    },

    async expirePendingPaymentIntents(tx, orderId) {
      await tx.query(
        `UPDATE payment_intents
         SET status = 'EXPIRED',
             updated_at = NOW()
         WHERE order_id = $1
           AND status = 'PENDING'`,
        [orderId]
      );
    },

    async insertAuditLog(tx, entry) {
      await tx.query(
        `INSERT INTO audit_logs (
           request_id,
           actor_id,
           actor_role,
           order_id,
           event_type,
           before_state,
           after_state,
           metadata,
           created_at
         ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::jsonb, NOW())`,
        [
          entry.requestId,
          entry.actorId,
          entry.actorRole,
          entry.orderId,
          entry.eventType,
          JSON.stringify({ status: entry.beforeState }),
          JSON.stringify({ status: entry.afterState }),
          JSON.stringify(entry.metadata ?? {}),
        ]
      );
    },

    async recordJobRun(entry) {
      await pool.query(
        `INSERT INTO job_runs (
           job_run_id,
           job_name,
           expired_count,
           duration_ms,
           status,
           started_at,
           finished_at,
           error_message
         ) VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7::timestamptz, $8)`,
        [
          entry.jobRunId,
          entry.jobName,
          entry.expiredCount,
          entry.durationMs,
          entry.status,
          entry.startedAt,
          entry.finishedAt,
          entry.errorMessage ?? null,
        ]
      );
    },

    async listRecentJobRuns(limit) {
      const result = await pool.query<{
        job_run_id: string;
        job_name: string;
        expired_count: number;
        duration_ms: number;
        status: "COMPLETED" | "FAILED";
        started_at: Date | string;
        finished_at: Date | string;
        error_message: string | null;
      }>(
        `SELECT
           job_run_id,
           job_name,
           expired_count,
           duration_ms,
           status,
           started_at,
           finished_at,
           error_message
         FROM job_runs
         ORDER BY started_at DESC
         LIMIT $1`,
        [limit]
      );

      return result.rows.map((row) => ({
        jobRunId: row.job_run_id,
        jobName: row.job_name,
        expiredCount: Number(row.expired_count),
        durationMs: Number(row.duration_ms),
        status: row.status,
        startedAt:
          row.started_at instanceof Date ? row.started_at.toISOString() : String(row.started_at),
        finishedAt:
          row.finished_at instanceof Date
            ? row.finished_at.toISOString()
            : String(row.finished_at),
        errorMessage: row.error_message,
      }));
    },
  };
}
