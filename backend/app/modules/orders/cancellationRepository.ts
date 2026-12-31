import type { Pool, PoolClient } from 'pg';

export interface OrderForCancellation {
  order_id: string;
  user_id: string | null;
  customer_ref?: string | null;
  status: string;
  payment_status: 'PENDING' | 'PAID' | 'REFUND_PENDING' | 'REFUNDED';
  reservation_expires_at?: Date | string | null;
  total_cents: number;
  refund_status: string | null;
  refund_reference: string | null;
  settled_payment_intent_id: string | null;
  guest_cancel_token_hash: string | null;
  guest_otp_hash: string | null;
  guest_otp_expires_at: string | null;
  items: Array<{ sku_id: string; quantity: number }>;
}

export interface CancellationAuditEntry {
  request_id: string;
  actor_id: string | null;
  actor_role: 'cliente' | 'visitante' | 'atendente' | 'admin';
  order_id: string;
  event_type:
    | 'ORDER_CANCELLED'
    | 'ORDER_CANCEL_REJECTED'
    | 'ORDER_REFUND_PENDING'
    | 'ORDER_REFUND_CONFIRMED'
    | 'REFUND_ADMIN_INTERVENTION'
    | 'REFUND_MANUAL_CHECK_FAILED';
  before_state: Record<string, unknown>;
  after_state: Record<string, unknown>;
}

export interface CancellationRepository {
  withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T>;
  findSettledPaymentIntent?(
    client: PoolClient,
    orderId: string
  ): Promise<string | null>;
  lockOrderForCancellation(client: PoolClient, orderId: string): Promise<OrderForCancellation | null>;
  restoreInventoryItems(
    client: PoolClient,
    items: Array<{ sku_id: string; quantity: number }>,
    origin?: { type: 'MANUAL_REFUND' | 'AUTOMATIC_REFUND' | 'CANCELLATION'; id: string; orderId: string }
  ): Promise<void>;
  markOrderCancelled(
    client: PoolClient,
    params: {
      orderId: string;
      outboxId?: string | null;
      reason: string;
      refundStatus: 'NOT_REQUIRED' | 'PENDING' | 'REFUNDED' | 'FAILED';
      refundReference: string | null;
    }
  ): Promise<boolean>;
  markRefundPending(
    client: PoolClient,
    params: { orderId: string; refundReference: string | null }
  ): Promise<boolean>;
  markRefundConfirmed(
    client: PoolClient,
    params: { orderId: string; refundReference: string; outboxId?: string | null }
  ): Promise<boolean>;
  confirmRefundOutboxManually?(
    client: PoolClient,
    params: {
      orderId: string;
      outboxId?: string | null;
      refundReference: string;
      confirmedBy: string;
      requestId: string;
      justification?: string;
      evidenceReference?: string;
      duplicateConfirmed?: boolean;
      recoveryLeaseToken?: string;
    }
  ): Promise<boolean>;
  recordRefundOutboxProviderCheck?(
    client: PoolClient,
    params: {
      orderId: string;
      providerReference: string | null;
      providerResult: 'PENDING' | 'REJECTED' | 'UNKNOWN';
      markRejected?: boolean;
      errorMessage?: string;
    }
  ): Promise<void>;
  recordManualIntervention?(
    client: PoolClient,
    params: {
      orderId: string;
      actorId: string;
      evidenceReference: string;
      justification: string;
      decision: 'KEEP_PENDING_RECONCILIATION' | 'MARK_MANUAL_REVIEW';
    }
  ): Promise<boolean>;
  findRefundOutboxByOrderId?(
    orderId: string,
    paymentIntentId?: string | null
  ): Promise<{
    id: string;
    payment_intent_id: string | null;
    reason: string;
    status: string;
    provider_reference: string | null;
    locked_by: string | null;
    locked_at: Date | string | null;
    lease_until: Date | string | null;
    terminal_at: Date | string | null;
    confirmation_origin: string | null;
  } | null>;
  lockRefundOutboxForOrder?(
    client: PoolClient,
    orderId: string,
    paymentIntentId?: string | null
  ): Promise<{
    id: string;
    payment_intent_id: string | null;
    reason: string;
    status: string;
    provider_reference: string | null;
    locked_by: string | null;
    locked_at: Date | string | null;
    lease_until: Date | string | null;
    terminal_at: Date | string | null;
    confirmation_origin: string | null;
  } | null>;
  appendAuditLog(client: PoolClient, entry: CancellationAuditEntry): Promise<void>;
  enqueueRefundOutbox?(
    client: PoolClient,
    params: {
      orderId: string;
      amountCents: number;
      reason: string;
      idempotencyKey: string;
      paymentIntentId?: string | null;
    }
  ): Promise<void>;
  recordRefundOutboxAttempt?(
    params: {
      orderId: string;
      status: 'PENDING' | 'IN_PROGRESS' | 'REFUNDED' | 'FAILED';
      providerReference: string | null;
      error: string | null;
    }
  ): Promise<void>;
}

/**
 * Repositório PostgreSQL da US08 com conexão dedicada e bloqueio de linha (FOR UPDATE)
 * para impedir cancelamento duplo ou corrida com estorno/expiração da US07.
 */
export function createPostgresCancellationRepository(pool: Pool): CancellationRepository {
  return {
    async withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
      const maxRetries = 3;
      for (let attempt = 0; ; attempt += 1) {
        const client = await pool.connect();
        let inTransaction = false;
        try {
          await client.query('BEGIN');
          inTransaction = true;
          const result = await fn(client);
          await client.query('COMMIT');
          inTransaction = false;
          return result;
        } catch (error) {
          if (inTransaction) {
            await client.query('ROLLBACK').catch(() => undefined);
            inTransaction = false;
          }
          const code =
            error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
          if ((code === '40P01' || code === '40001') && attempt < maxRetries) {
            await new Promise((resolve) =>
              setTimeout(resolve, 15 + Math.floor(Math.random() * 25))
            );
            continue;
          }
          throw error;
        } finally {
          client.release();
        }
      }
    },

    async lockOrderForCancellation(
      client: PoolClient,
      orderId: string
    ): Promise<OrderForCancellation | null> {
      const orderResult = await client.query<{
        order_id: string;
        user_id: string | null;
        customer_ref: string | null;
        status: string;
        payment_status: 'PENDING' | 'PAID' | 'REFUND_PENDING' | 'REFUNDED';
        reservation_expires_at: Date | string | null;
        total_cents: number;
        refund_status: string | null;
        refund_reference: string | null;
        settled_payment_intent_id: string | null;
        guest_cancel_token_hash: string | null;
        guest_otp_hash: string | null;
        guest_otp_expires_at: string | null;
      }>(
        `SELECT
           order_id,
           user_id,
           customer_ref,
           status,
           payment_status,
           reservation_expires_at,
           total_cents,
           refund_status,
           refund_reference,
           settled_payment_intent_id,
           guest_cancel_token_hash,
           guest_otp_hash,
           guest_otp_expires_at
         FROM orders
         WHERE order_id = $1::uuid
         FOR UPDATE`,
        [orderId]
      );

      const orderRow = orderResult.rows[0];
      if (!orderRow) {
        return null;
      }

      const itemsResult = await client.query<{ sku_id: string; quantity: number }>(
        `SELECT sku_id, quantity
         FROM order_items
         WHERE order_id = $1::uuid`,
        [orderId]
      );

      return {
        ...orderRow,
        total_cents: Number(orderRow.total_cents),
        items: itemsResult.rows.map((r) => ({ sku_id: r.sku_id, quantity: Number(r.quantity) })),
      };
    },

    async restoreInventoryItems(
      client: PoolClient,
      items: Array<{ sku_id: string; quantity: number }>,
      origin?: { type: 'MANUAL_REFUND' | 'AUTOMATIC_REFUND' | 'CANCELLATION'; id: string; orderId: string }
    ): Promise<void> {
      // Ordenação lexicográfica/numérica determinística reduz risco de deadlock em lotes.
      const sorted = [...items].sort((a, b) => a.sku_id.localeCompare(b.sku_id, undefined, { numeric: true }));

      for (const item of sorted) {
        if (origin) {
          const movement = await client.query(
            `INSERT INTO inventory_movements (
               origin_type, origin_id, sku_id, quantity, order_id
             ) VALUES ($1, $2, $3::bigint, $4, $5::uuid)
             ON CONFLICT DO NOTHING
             RETURNING id`,
            [origin.type, origin.id, item.sku_id, item.quantity, origin.orderId]
          );
          if ((movement.rowCount ?? 0) !== 1) continue;
        }
        const invUpdate = await client.query(
          `UPDATE sku_inventory
           SET quantity = quantity + $1,
               version = version + 1,
               updated_at = NOW()
           WHERE sku_id = $2`,
          [item.quantity, item.sku_id]
        );
        if ((invUpdate.rowCount ?? 0) !== 1) {
          throw new Error('REFUND_INVENTORY_UPDATE_REJECTED');
        }
      }
    },

    async markOrderCancelled(
      client: PoolClient,
      params: {
        orderId: string;
        reason: string;
        refundStatus: 'NOT_REQUIRED' | 'PENDING' | 'REFUNDED' | 'FAILED';
        refundReference: string | null;
      }
    ): Promise<boolean> {
      const result = await client.query(
        `UPDATE orders
         SET status = 'Cancelado',
             cancelled_at = NOW(),
             cancelled_reason = $2,
             refund_status = $3,
             refund_reference = $4,
             payment_status = CASE WHEN $3 = 'REFUNDED' THEN 'REFUNDED' ELSE payment_status END,
             reservation_expires_at = NULL,
             pickup_deadline_at = NULL,
             updated_at = NOW()
         WHERE order_id = $1::uuid
           AND status IN (
             'PendentePix', 'PendenteCartao', 'AguardandoPagamento',
             'PagamentoAprovado', 'EmSeparacao', 'PendenteRetirada'
           )
           AND (
             status IN ('PendentePix', 'PendenteCartao', 'AguardandoPagamento')
             OR ($3 = 'NOT_REQUIRED' AND status = 'PendenteRetirada' AND payment_status = 'PENDING')
             OR ($3 = 'REFUNDED' AND NULLIF(BTRIM($4), '') IS NOT NULL)
           )`,
        [params.orderId, params.reason, params.refundStatus, params.refundReference]
      );

      return (result.rowCount ?? 0) === 1;
    },

    async findSettledPaymentIntent(client, orderId) {
      const result = await client.query<{ settled_payment_intent_id: string | null }>(
        `SELECT settled_payment_intent_id
         FROM orders
         WHERE order_id = $1::uuid
         FOR UPDATE`,
        [orderId]
      );
      if (result.rows[0]?.settled_payment_intent_id) {
        return result.rows[0].settled_payment_intent_id;
      }
      const fallback = await client.query<{ payment_intent_id: string }>(
        `SELECT payment_intent_id
         FROM payment_intents
         WHERE order_id = $1::uuid
           AND status = 'PAID'
         ORDER BY paid_at ASC NULLS LAST, created_at ASC
         LIMIT 1`,
        [orderId]
      );
      return fallback.rows[0]?.payment_intent_id ?? null;
    },

    async markRefundPending(client, params) {
      const result = await client.query(
        `UPDATE orders
         SET payment_status = 'REFUND_PENDING',
             refund_status = 'PENDING',
             refund_reference = $2,
             updated_at = NOW()
         WHERE order_id = $1::uuid
           AND status <> 'Entregue'
           AND status <> 'Cancelado'
           AND payment_status IN ('PAID', 'REFUND_PENDING')`,
        [params.orderId, params.refundReference]
      );
      return (result.rowCount ?? 0) === 1;
    },

    async markRefundConfirmed(client, params) {
      const duplicate = await client.query(
        `UPDATE orders
         SET payment_status = CASE WHEN status = 'Cancelado' THEN 'REFUND_PENDING' ELSE 'PAID' END,
             updated_at = NOW()
         WHERE order_id = $1::uuid
           AND EXISTS (
             SELECT 1
             FROM refund_outbox
             WHERE refund_outbox.order_id = orders.order_id
               AND refund_outbox.payment_intent_id IS NOT NULL
               AND refund_outbox.reason = 'LATE_PAYMENT_DUPLICATE'
               AND ($2::uuid IS NULL OR refund_outbox.id = $2::uuid)
           )`,
        [params.orderId, params.outboxId ?? null]
      );
      if ((duplicate.rowCount ?? 0) === 1) return true;

      const result = await client.query(
        `UPDATE orders
         SET status = 'Cancelado',
             cancelled_at = COALESCE(cancelled_at, NOW()),
             cancelled_reason = COALESCE(cancelled_reason, 'MANUAL_REFUND_CONFIRMED'),
             payment_status = 'REFUND_PENDING',
             refund_status = 'PENDING',
             reservation_expires_at = NULL,
             pickup_deadline_at = NULL,
             updated_at = NOW()
         WHERE order_id = $1::uuid
           AND payment_status = 'REFUND_PENDING'
           AND refund_status = 'PENDING'
           AND status IN (
             'PendentePix', 'PendenteCartao', 'AguardandoPagamento',
             'PagamentoAprovado', 'EmSeparacao', 'PendenteRetirada', 'Cancelado'
           )`,
        [params.orderId]
      );
      return (result.rowCount ?? 0) === 1;
    },

    async findRefundOutboxByOrderId(orderId: string, paymentIntentId?: string | null) {
      const result = await pool.query<{
        id: string;
        payment_intent_id: string | null;
        reason: string;
        status: string;
        provider_reference: string | null;
        locked_by: string | null;
        locked_at: Date | string | null;
        lease_until: Date | string | null;
        terminal_at: Date | string | null;
        confirmation_origin: string | null;
      }>(
        `SELECT id, payment_intent_id, reason, status, provider_reference, locked_by, locked_at, lease_until, terminal_at, confirmation_origin
         FROM refund_outbox
         WHERE order_id = $1::uuid
           AND ($2::uuid IS NULL OR payment_intent_id = $2::uuid)
         ORDER BY
           CASE WHEN status = 'REFUNDED' THEN 1 ELSE 0 END,
           created_at ASC
         LIMIT 1`,
        [orderId, paymentIntentId ?? null]
      );
      return result.rows[0] ?? null;
    },

    async lockRefundOutboxForOrder(
      client: PoolClient,
      orderId: string,
      paymentIntentId?: string | null
    ) {
      const result = await client.query<{
        id: string;
        payment_intent_id: string | null;
        reason: string;
        status: string;
        provider_reference: string | null;
        locked_by: string | null;
        locked_at: Date | string | null;
        lease_until: Date | string | null;
        terminal_at: Date | string | null;
        confirmation_origin: string | null;
      }>(
        `SELECT id, payment_intent_id, reason, status, provider_reference, locked_by, locked_at, lease_until, terminal_at, confirmation_origin
         FROM refund_outbox
         WHERE order_id = $1::uuid
           AND ($2::uuid IS NULL OR payment_intent_id = $2::uuid)
         ORDER BY
           CASE WHEN status = 'REFUNDED' THEN 1 ELSE 0 END,
           created_at ASC
         LIMIT 1
         FOR UPDATE`,
        [orderId, paymentIntentId ?? null]
      );
      return result.rows[0] ?? null;
    },

    async confirmRefundOutboxManually(client, params) {
      const result = await client.query(
        `UPDATE refund_outbox
         SET status = 'REFUNDED',
             provider_reference = $2,
             provider_result = 'REFUNDED',
             confirmation_origin = 'MANUAL',
             confirmed_by = $3,
             manual_justification = $4,
             manual_evidence_reference = $5,
             manual_duplicate_confirmed = $6,
             processed_at = NOW(),
             terminal_at = NOW(),
             terminal_reason = NULL,
             last_error = NULL,
             locked_at = NULL,
             locked_by = NULL,
             lease_until = NULL,
             lease_token = NULL,
             updated_at = NOW()
         WHERE id = COALESCE($7::uuid,
           (SELECT id FROM refund_outbox
            WHERE order_id = $1::uuid
            ORDER BY created_at ASC
            LIMIT 1))
           AND status IN ('PENDING', 'IN_PROGRESS', 'FAILED', 'REJECTED', 'EXHAUSTED', 'MANUAL_REVIEW')
           AND status <> 'REFUNDED'
           AND (
             status <> 'IN_PROGRESS'
             OR lease_until IS NULL
             OR lease_until <= NOW()
           )`,
        [
          params.orderId,
          params.refundReference,
          params.confirmedBy,
          params.justification ?? null,
          params.evidenceReference ?? null,
          params.duplicateConfirmed ?? false,
          params.outboxId ?? null,
        ]
      );
      return (result.rowCount ?? 0) === 1;
    },

    async recordRefundOutboxProviderCheck(client, params) {
      if (params.markRejected) {
        await client.query(
          `UPDATE refund_outbox
           SET status = 'REJECTED',
               provider_reference = COALESCE($2, provider_reference),
               provider_result = 'REJECTED',
               terminal_at = NOW(),
               terminal_reason = 'PROVIDER_REJECTED',
               last_error = $3,
               locked_at = NULL,
               locked_by = NULL,
               lease_until = NULL,
               lease_token = NULL,
               updated_at = NOW()
           WHERE order_id = $1::uuid
             AND status <> 'REFUNDED'
             AND (status <> 'IN_PROGRESS' OR lease_until IS NULL OR lease_until <= NOW())`,
          [params.orderId, params.providerReference, params.errorMessage ?? 'REFUND_REJECTED_BY_PROVIDER']
        );
        return;
      }

      await client.query(
        `UPDATE refund_outbox
         SET provider_reference = COALESCE($2, provider_reference),
             provider_result = $3,
             last_error = COALESCE($4, last_error),
             updated_at = NOW()
         WHERE order_id = $1::uuid
           AND status <> 'REFUNDED'
           AND (status <> 'IN_PROGRESS' OR lease_until IS NULL OR lease_until <= NOW())`,
        [params.orderId, params.providerReference, params.providerResult, params.errorMessage ?? null]
      );
    },

    async recordManualIntervention(client, params) {
      const nextStatus = params.decision === 'MARK_MANUAL_REVIEW' ? 'MANUAL_REVIEW' : 'FAILED';
      const result = await client.query(
        `UPDATE refund_outbox
         SET status = $2::varchar,
             provider_reference = COALESCE(provider_reference, $3),
             manual_justification = $4,
             confirmed_by = $5,
             terminal_at = CASE WHEN $2::varchar = 'MANUAL_REVIEW' THEN NOW() ELSE NULL END,
             terminal_reason = CASE WHEN $2::varchar = 'MANUAL_REVIEW' THEN 'ADMIN_INTERVENTION_REVIEW' ELSE NULL END,
             locked_at = NULL,
             locked_by = NULL,
             lease_until = NULL,
             lease_token = NULL,
             updated_at = NOW()
         WHERE order_id = $1::uuid
           AND status <> 'REFUNDED'
           AND (status <> 'IN_PROGRESS' OR lease_until IS NULL OR lease_until <= NOW())`,
        [params.orderId, nextStatus, params.evidenceReference, params.justification, params.actorId]
      );
      return (result.rowCount ?? 0) === 1;
    },

    async appendAuditLog(client: PoolClient, entry: CancellationAuditEntry): Promise<void> {
      await client.query(
        `INSERT INTO audit_logs (
           request_id,
           actor_id,
           actor_role,
           order_id,
           event_type,
           before_state,
           after_state
         )
         VALUES ($1, $2, $3, $4::uuid, $5, $6::jsonb, $7::jsonb)`,
        [
          entry.request_id,
          entry.actor_id,
          entry.actor_role,
          entry.order_id,
          entry.event_type,
          JSON.stringify(entry.before_state),
          JSON.stringify(entry.after_state),
        ]
      );
    },

    async enqueueRefundOutbox(client, params) {
      if (!params.paymentIntentId) {
        await client.query(
          `INSERT INTO refund_outbox (
             order_id, amount_cents, reason, status, idempotency_key
           )
           VALUES ($1::uuid, $2, $3, 'PENDING', $4)
           ON CONFLICT (order_id) WHERE payment_intent_id IS NULL DO UPDATE
           SET amount_cents = EXCLUDED.amount_cents,
               reason = EXCLUDED.reason,
               updated_at = NOW()`,
          [params.orderId, params.amountCents, params.reason, params.idempotencyKey]
        );
        return;
      }
      await client.query(
        `INSERT INTO refund_outbox (
           order_id, amount_cents, reason, status, idempotency_key, payment_intent_id
         )
         VALUES ($1::uuid, $2, $3, 'PENDING', $4, $5::uuid)
         ON CONFLICT (payment_intent_id) WHERE payment_intent_id IS NOT NULL DO UPDATE
         SET amount_cents = EXCLUDED.amount_cents,
             reason = EXCLUDED.reason,
             updated_at = NOW()`,
        [
          params.orderId,
          params.amountCents,
          params.reason,
          params.idempotencyKey,
          params.paymentIntentId ?? null,
        ]
      );
    },

    async recordRefundOutboxAttempt(params) {
      await pool.query(
        `UPDATE refund_outbox
         SET status = $2,
             provider_reference = COALESCE($3, provider_reference),
             attempt_count = attempt_count + 1,
             last_attempt_at = NOW(),
             last_error = $4,
             updated_at = NOW()
         WHERE order_id = $1::uuid`,
        [params.orderId, params.status, params.providerReference, params.error]
      );
    },
  };
}
