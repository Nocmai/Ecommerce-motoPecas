/** Acesso PostgreSQL a intenções de pagamento e confirmação transacional de webhooks. */
import { Pool, PoolClient } from 'pg';

export interface PaymentIntentRow {
  paymentIntentId: string;
  orderId: string;
  method: 'PIX' | 'CARD_INSTALLMENT';
  amountCents: number;
  installments: number;
  status: 'PENDING' | 'PAID' | 'EXPIRED' | 'FAILED';
  expiresAt: string | null;
}

export interface PayableOrder {
  amountCents: number;
}

export class CheckoutPaymentsRepository {
  constructor(private readonly pool: Pool) {}

  async findPayableOrder(orderId: string, actorId: string): Promise<PayableOrder | null> {
    const result = await this.pool.query<{ amountCents: number }>(
      `SELECT o.total_cents AS "amountCents"
       FROM orders o
       WHERE o.order_id = $1::uuid
         AND o.customer_ref = $2
         AND o.status = 'AguardandoPagamento'
       LIMIT 1`,
      [orderId, actorId]
    );

    const row = result.rows[0];
    return row ? { amountCents: Number(row.amountCents) } : null;
  }

  async createIntent(input: {
    orderId: string;
    method: 'PIX' | 'CARD_INSTALLMENT';
    amountCents: number;
    installments: number;
    expiresAt: string | null;
    status: 'PENDING';
    paidAt: null;
  }): Promise<PaymentIntentRow> {
    const result = await this.pool.query(
      `INSERT INTO payment_intents (
         order_id, method, amount_cents, installments, status, expires_at, paid_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING
         payment_intent_id AS "paymentIntentId",
         order_id AS "orderId",
         method,
         amount_cents AS "amountCents",
         installments,
         status,
         expires_at AS "expiresAt"`,
      [
        input.orderId,
        input.method,
        input.amountCents,
        input.installments,
        input.status,
        input.expiresAt,
        input.paidAt,
      ]
    );

    return result.rows[0] as PaymentIntentRow;
  }

  async findIntent(paymentIntentId: string): Promise<PaymentIntentRow | null> {
    const result = await this.pool.query(
      `SELECT
         payment_intent_id AS "paymentIntentId",
         order_id AS "orderId",
         method,
         amount_cents AS "amountCents",
         installments,
         status,
         expires_at AS "expiresAt"
       FROM payment_intents
       WHERE payment_intent_id = $1::uuid
       LIMIT 1`,
      [paymentIntentId]
    );
    return (result.rows[0] as PaymentIntentRow | undefined) ?? null;
  }

  async updateIntentStatus(
    paymentIntentId: string,
    status: 'PENDING' | 'PAID' | 'FAILED',
    providerPaymentId?: string
  ): Promise<PaymentIntentRow> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const owner = await client.query<{ order_id: string }>(
        `SELECT order_id
         FROM payment_intents
         WHERE payment_intent_id = $1::uuid`,
        [paymentIntentId]
      );
      if (!owner.rows[0]) throw new Error('PAYMENT_INTENT_NOT_FOUND');
      const orderResult = await client.query<{ status: string; payment_status: string }>(
        `SELECT status, payment_status
         FROM orders
         WHERE order_id = $1::uuid
         FOR UPDATE`,
        [owner.rows[0].order_id]
      );
      if (!orderResult.rows[0]) throw new Error('PAYMENT_ORDER_NOT_FOUND');

      const lockedIntent = await client.query<{
        status: string;
        expires_at: Date | string | null;
        amount_cents: number;
      }>(
        `SELECT status, expires_at, amount_cents
         FROM payment_intents
         WHERE payment_intent_id = $1::uuid
         FOR UPDATE`,
        [paymentIntentId]
      );
      if (!lockedIntent.rows[0]) throw new Error('PAYMENT_INTENT_NOT_FOUND');
      if (status === 'PAID' && lockedIntent.rows[0].status === 'PAID') {
        const existing = await client.query(
          `SELECT
             payment_intent_id AS "paymentIntentId",
             order_id AS "orderId",
             method,
             amount_cents AS "amountCents",
             installments,
             status,
             expires_at AS "expiresAt"
           FROM payment_intents
           WHERE payment_intent_id = $1::uuid`,
          [paymentIntentId]
        );
        await client.query('COMMIT');
        const existingIntent = existing.rows[0] as PaymentIntentRow | undefined;
        if (!existingIntent) throw new Error('PAYMENT_INTENT_NOT_FOUND');
        return existingIntent;
      }

      const expirationTime =
        lockedIntent.rows[0].expires_at == null
          ? null
          : lockedIntent.rows[0].expires_at instanceof Date
            ? lockedIntent.rows[0].expires_at.getTime()
            : Date.parse(lockedIntent.rows[0].expires_at);

      const mayAcceptPayment =
        lockedIntent.rows[0].status === 'PENDING' &&
        (expirationTime === null || expirationTime >= Date.now()) &&
        ['PendentePix', 'PendenteCartao', 'AguardandoPagamento'].includes(orderResult.rows[0].status);

      if (status === 'PAID' && !mayAcceptPayment) {
        await this.markLatePaymentRefundPending(
          client,
          owner.rows[0].order_id,
          paymentIntentId,
          null,
          lockedIntent.rows[0].amount_cents,
          orderResult.rows[0].payment_status
        );
        const expired = await client.query(
          `UPDATE payment_intents
           SET status = CASE WHEN status = 'PENDING' THEN 'EXPIRED' ELSE status END,
               updated_at = NOW()
           WHERE payment_intent_id = $1::uuid
           RETURNING
             payment_intent_id AS "paymentIntentId",
             order_id AS "orderId",
             method,
             amount_cents AS "amountCents",
             installments,
             status,
             expires_at AS "expiresAt"`,
          [paymentIntentId]
        );
        const expiredIntent = expired.rows[0] as PaymentIntentRow | undefined;
        if (!expiredIntent) throw new Error('PAYMENT_INTENT_NOT_FOUND');
        await client.query('COMMIT');
        return expiredIntent;
      }

      const result = await client.query(
        `UPDATE payment_intents
         SET status = $2,
             paid_at = CASE WHEN $2 = 'PAID' THEN NOW() ELSE NULL END,
             provider_payment_id = COALESCE($3, provider_payment_id),
             updated_at = NOW()
         WHERE payment_intent_id = $1::uuid
           AND status = 'PENDING'
         RETURNING
           payment_intent_id AS "paymentIntentId",
           order_id AS "orderId",
           method,
           amount_cents AS "amountCents",
           installments,
           status,
           expires_at AS "expiresAt"`,
        [paymentIntentId, status, providerPaymentId ?? null]
      );
      const intent = result.rows[0] as PaymentIntentRow | undefined;
      if (!intent) throw new Error('PAYMENT_INTENT_NOT_FOUND');
      if (status === 'PAID') {
        const updatedOrder = await this.markOrderPaid(client, intent.orderId, paymentIntentId);
        if (!updatedOrder) throw new Error('PAYMENT_ORDER_NOT_PAYABLE');
      }
      await client.query('COMMIT');
      return intent;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async confirmPixWebhookIdempotent(input: {
    eventId: string;
    paymentIntentId: string;
    payloadHash: string;
  }): Promise<{ duplicate: boolean; status: string }> {
    const client: PoolClient = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const eventInsert = await client.query(
        `INSERT INTO payment_webhook_events (event_id, payment_intent_id, payload_hash)
         VALUES ($1, $2, $3)
         ON CONFLICT (event_id) DO NOTHING
         RETURNING event_id`,
        [input.eventId, input.paymentIntentId, input.payloadHash]
      );

      if (eventInsert.rowCount === 0) {
        await client.query('COMMIT');
        return { duplicate: true, status: 'ALREADY_PROCESSED' };
      }

      const owner = await client.query<{ order_id: string }>(
        `SELECT order_id
         FROM payment_intents
         WHERE payment_intent_id = $1::uuid`,
        [input.paymentIntentId]
      );
      if (!owner.rows[0]) {
        await client.query('ROLLBACK');
        throw new Error('PAYMENT_INTENT_NOT_FOUND');
      }

      const lockedOrder = await client.query<{ status: string; payment_status: string }>(
        `SELECT status, payment_status
         FROM orders
         WHERE order_id = $1::uuid
         FOR UPDATE`,
        [owner.rows[0].order_id]
      );
      if (!lockedOrder.rows[0]) {
        await client.query('ROLLBACK');
        throw new Error('PAYMENT_ORDER_NOT_FOUND');
      }

      const locked = await client.query<{
        status: string;
        expires_at: Date | string | null;
        order_id: string;
        amount_cents: number;
      }>(
        `SELECT status, expires_at, order_id, amount_cents
         FROM payment_intents
         WHERE payment_intent_id = $1::uuid
         FOR UPDATE`,
        [input.paymentIntentId]
      );

      if (locked.rowCount === 0) {
        await client.query('ROLLBACK');
        throw new Error('PAYMENT_INTENT_NOT_FOUND');
      }

      const row = locked.rows[0];
      if (row.status === 'PAID') {
        await client.query('COMMIT');
        return { duplicate: false, status: 'PAID' };
      }

      const expiredAt =
        row.expires_at == null
          ? null
          : row.expires_at instanceof Date
            ? row.expires_at.getTime()
            : Date.parse(row.expires_at);
      const orderCanBePaid = [
        'PendentePix',
        'PendenteCartao',
        'AguardandoPagamento',
      ].includes(lockedOrder.rows[0].status);
      if (
        lockedOrder.rows[0].payment_status === 'PAID' ||
        row.status !== 'PENDING' ||
        (expiredAt !== null && expiredAt < Date.now()) ||
        !orderCanBePaid
      ) {
        await client.query(
          `UPDATE payment_intents
           SET status = CASE WHEN status = 'PENDING' THEN 'EXPIRED' ELSE status END,
               updated_at = NOW()
           WHERE payment_intent_id = $1::uuid`,
          [input.paymentIntentId]
        );
        await this.markLatePaymentRefundPending(
          client,
          row.order_id,
          input.paymentIntentId,
          input.eventId,
          locked.rows[0].amount_cents,
          lockedOrder.rows[0].payment_status
        );
        await client.query('COMMIT');
        return { duplicate: false, status: 'REFUND_PENDING' };
      }

      const paid = await client.query(
        `UPDATE payment_intents
         SET status = 'PAID', paid_at = NOW(), updated_at = NOW()
         WHERE payment_intent_id = $1::uuid
           AND status = 'PENDING'`,
        [input.paymentIntentId]
      );
      if (paid.rowCount !== 1) {
        await client.query('ROLLBACK');
        throw new Error('PAYMENT_INTENT_STATE_CONFLICT');
      }
      const orderUpdated = await this.markOrderPaid(client, row.order_id, input.paymentIntentId);
      if (!orderUpdated) {
        await client.query('ROLLBACK');
        throw new Error('PAYMENT_ORDER_NOT_PAYABLE');
      }

      await client.query('COMMIT');
      return { duplicate: false, status: 'PAID' };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  private async markLatePaymentRefundPending(
    client: PoolClient,
    orderId: string,
    paymentIntentId: string,
    eventId: string | null,
    amountCents: number,
    orderPaymentStatus: string
  ): Promise<void> {
    if (orderPaymentStatus === 'PAID') {
      await client.query(
        `UPDATE orders
         SET refund_status = 'PENDING',
             updated_at = NOW()
         WHERE order_id = $1::uuid
           AND payment_status = 'PAID'
           AND status <> 'Cancelado'`,
        [orderId]
      );

      await client.query(
        `INSERT INTO refund_outbox (
           order_id, amount_cents, reason, status, idempotency_key, payment_intent_id
         )
         VALUES (
           $1::uuid, $2, 'LATE_PAYMENT_DUPLICATE', 'PENDING',
           $3, $4::uuid
         )
         ON CONFLICT (payment_intent_id) WHERE payment_intent_id IS NOT NULL DO UPDATE
         SET amount_cents = EXCLUDED.amount_cents,
             status = CASE WHEN refund_outbox.status = 'REFUNDED' THEN refund_outbox.status ELSE 'PENDING' END,
             updated_at = NOW()`,
        [
          orderId,
          amountCents,
          `late-refund-${paymentIntentId}`,
          paymentIntentId,
        ]
      );

      await this.insertLatePaymentAudit(
        client,
        orderId,
        paymentIntentId,
        eventId,
        'LATE_PAID_DELIVERY_REFUND_REQUIRED'
      );
      return;
    }

    const updated = await client.query(
      `UPDATE orders
       SET payment_status = 'REFUND_PENDING',
           refund_status = 'PENDING',
           refund_reference = NULL,
           updated_at = NOW()
       WHERE order_id = $1::uuid`,
      [orderId]
    );
    if (updated.rowCount !== 1) return;

    await this.insertLatePaymentAudit(
      client,
      orderId,
      paymentIntentId,
      eventId,
      'LATE_PAYMENT_REFUND_REQUIRED'
    );
  }

  private async insertLatePaymentAudit(
    client: PoolClient,
    orderId: string,
    paymentIntentId: string,
    eventId: string | null,
    eventType: 'LATE_PAYMENT_REFUND_REQUIRED' | 'LATE_PAID_DELIVERY_REFUND_REQUIRED'
  ): Promise<void> {
    const auditRequestId =
      eventId && eventId.length <= 64 ? eventId : `late-${paymentIntentId}`.slice(0, 64);
    await client.query(
      `INSERT INTO audit_logs (
         request_id, actor_id, actor_role, order_id, event_type,
         before_state, after_state, metadata
       ) VALUES ($1, 'payment-webhook', 'system', $2::uuid, $3,
                 jsonb_build_object('payment_intent_id', $4::text),
                 jsonb_build_object('payment_status', 'REFUND_PENDING'),
                 jsonb_build_object('event_id', $5::text))`,
      [auditRequestId, orderId, eventType, paymentIntentId, eventId]
    );
  }

  private async markOrderPaid(
    client: PoolClient,
    orderId: string,
    paymentIntentId: string
  ): Promise<boolean> {
    const result = await client.query(
      `UPDATE orders
       SET payment_status = 'PAID',
           settled_payment_intent_id = COALESCE(settled_payment_intent_id, $2::uuid),
           status = CASE
             WHEN fulfillment_mode = 'BALCAO' AND status = 'AguardandoPagamento'
               THEN 'PendenteRetirada'
             WHEN status IN ('PendentePix', 'PendenteCartao', 'AguardandoPagamento')
               THEN 'PagamentoAprovado'
             ELSE status
           END,
           pickup_deadline_at = CASE
             WHEN fulfillment_mode = 'BALCAO'
               AND status IN ('PendentePix', 'PendenteCartao', 'AguardandoPagamento')
               THEN NOW() + INTERVAL '48 hours'
             ELSE pickup_deadline_at
           END,
           updated_at = NOW()
       WHERE order_id = $1::uuid
         AND status IN ('PendentePix', 'PendenteCartao', 'AguardandoPagamento')
         AND payment_status = 'PENDING'`,
      [orderId, paymentIntentId]
    );
    return result.rowCount === 1;
  }
}
