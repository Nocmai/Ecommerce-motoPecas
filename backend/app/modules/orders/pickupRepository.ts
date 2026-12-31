/**
 * Camada de acesso a dados para confirmação de retirada e quitação no balcão (US06b / RN-01).
 * Utiliza chave canônica order_id e operações parametrizadas para evitar SQL injection.
 */

export type FulfillmentMode = "FRETE_NACIONAL" | "MOTOBOY" | "BALCAO";

export type OrderStatus =
  | "Carrinho"
  | "Checkout"
  | "AguardandoPagamento"
  | "PendentePix"
  | "PendenteCartao"
  | "PendenteRetirada"
  | "PagamentoAprovado"
  | "EmSeparacao"
  | "Entregue"
  | "Cancelado";

export interface PickupOrderItem {
  skuId: string;
  quantity: number;
}

export interface PickupOrderRecord {
  orderId: string;
  status: OrderStatus;
  fulfillmentMode: FulfillmentMode;
  totalCents: number;
  paymentStatus: 'PENDING' | 'PAID' | 'REFUND_PENDING' | 'REFUNDED';
  reservationExpiresAt?: Date | string | null;
  items: PickupOrderItem[];
}

export interface AuditLogEntry {
  requestId: string;
  actorId: string;
  actorRole: "atendente" | "admin";
  orderId: string;
  eventType: string;
  beforeState: string;
  afterState: string;
  metadata?: Record<string, unknown>;
}

export interface PgQueryable {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[]
  ): Promise<{ rows: T[]; rowCount?: number | null }>;
}

/** Interface mínima compatível com pg.Pool para checkout de conexão dedicada por transação. */
export interface PgPoolLike extends PgQueryable {
  connect?: () => Promise<PgQueryable & { release: () => void }>;
}

export interface PgTransactionClient extends PgQueryable {
  begin(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

export interface PickupRepository {
  withTransaction<T>(fn: (tx: PgTransactionClient) => Promise<T>): Promise<T>;
  findOrderForUpdate(tx: PgTransactionClient, orderId: string): Promise<PickupOrderRecord | null>;
  recordManualPayment?(
    tx: PgTransactionClient,
    payment: {
      orderId: string;
      paymentMethod: "PIX" | "CARD" | "CASH";
      amountPaidCents: number;
      transactionReference: string | null;
      actorId: string;
      requestId: string;
    }
  ): Promise<boolean>;
  findTrustedPaymentIntent?(
    tx: PgTransactionClient,
    orderId: string,
    method: "PIX" | "CARD"
  ): Promise<{
    status: "PENDING" | "PAID" | "EXPIRED" | "FAILED";
    amountCents: number;
    providerPaymentId: string | null;
  } | null>;
  debitStockOnPickup(tx: PgTransactionClient, skuId: string, quantity: number): Promise<boolean>;
  updateOrderStatus(
    tx: PgTransactionClient,
    orderId: string,
    nextStatus: "EmSeparacao" | "Entregue"
  ): Promise<void>;
  insertAuditLog(tx: PgTransactionClient, entry: AuditLogEntry): Promise<void>;
}

/**
 * Implementação PostgreSQL do repositório de retirada no balcão (US06b / RN-01).
 * Utiliza cliente dedicado em transações ACID quando recebe um pg.Pool e grava
 * eventos estruturados compatíveis com colunas JSONB de `audit_logs`.
 */
export function createPostgresPickupRepository(pool: PgPoolLike): PickupRepository {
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

    async findOrderForUpdate(tx, orderId) {
      const orderResult = await tx.query<{
        order_id: string;
        status: OrderStatus;
        fulfillment_mode: FulfillmentMode;
        total_cents: number | string;
        payment_status: 'PENDING' | 'PAID' | 'REFUND_PENDING' | 'REFUNDED';
        reservation_expires_at: Date | string | null;
      }>(
        `SELECT order_id, status, fulfillment_mode, total_cents, payment_status, reservation_expires_at
         FROM orders
         WHERE order_id = $1
         FOR UPDATE`,
        [orderId]
      );

      const orderRow = orderResult.rows[0];
      if (!orderRow) {
        return null;
      }

      // Ordenação determinística por sku_id evita deadlocks em retiradas simultâneas.
      const itemsResult = await tx.query<{ sku_id: string | number; quantity: number }>(
        `SELECT sku_id, quantity
         FROM order_items
         WHERE order_id = $1
         ORDER BY sku_id ASC`,
        [orderId]
      );

      return {
        orderId: orderRow.order_id,
        status: orderRow.status,
        fulfillmentMode: orderRow.fulfillment_mode,
        totalCents: Number(orderRow.total_cents),
        paymentStatus: orderRow.payment_status,
        reservationExpiresAt: orderRow.reservation_expires_at,
        items: itemsResult.rows.map((item) => ({
          skuId: String(item.sku_id),
          quantity: Number(item.quantity),
        })),
      };
    },

    async findTrustedPaymentIntent(tx, orderId, method) {
      const result = await tx.query<{
        status: "PENDING" | "PAID" | "EXPIRED" | "FAILED";
        amount_cents: number | string;
        provider_payment_id: string | null;
      }>(
        `SELECT status, amount_cents, provider_payment_id
         FROM payment_intents
         WHERE order_id = $1
           AND method = $2
         ORDER BY created_at DESC
         LIMIT 1`,
        [orderId, method === "CARD" ? "CARD_INSTALLMENT" : "PIX"]
      );
      const row = result.rows[0];
      if (!row) return null;
      return {
        status: row.status,
        amountCents: Number(row.amount_cents),
        providerPaymentId: row.provider_payment_id,
      };
    },

    async recordManualPayment(tx, payment) {
      const result = await tx.query(
        `INSERT INTO manual_pickup_payments (
           order_id, payment_method, amount_paid_cents, transaction_reference,
           origin, actor_id, confirmed_by_request_id
         ) VALUES ($1::uuid, $2, $3, $4, 'MANUAL_COUNTER', $5, $6)
         ON CONFLICT DO NOTHING
         RETURNING payment_id`,
        [
          payment.orderId,
          payment.paymentMethod,
          payment.amountPaidCents,
          payment.transactionReference,
          payment.actorId,
          payment.requestId,
        ]
      );
      return (result.rowCount ?? 0) === 1;
    },

    async debitStockOnPickup(tx, skuId, quantity) {
      // Baixa atômica em sku_inventory com invariante de saldo não negativo (RNF-01) na entrega física.
      const res = await tx.query(
        `UPDATE sku_inventory
         SET quantity = quantity - $2,
             version = version + 1,
             updated_at = NOW()
         WHERE sku_id = $1
           AND quantity >= $2`,
        [skuId, quantity]
      );
      return (res.rowCount ?? 0) > 0;
    },

    async updateOrderStatus(tx, orderId, nextStatus) {
      await tx.query(
        `UPDATE orders
         SET status = $2::varchar,
             payment_status = 'PAID',
             reservation_expires_at = NULL,
             pickup_deadline_at = NULL,
             delivered_at = CASE
               WHEN $2::varchar = 'Entregue' THEN COALESCE(delivered_at, NOW())
               ELSE delivered_at
             END,
             updated_at = NOW()
         WHERE order_id = $1`,
        [orderId, nextStatus]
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
  };
}
