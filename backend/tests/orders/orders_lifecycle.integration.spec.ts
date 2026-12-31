import crypto from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CheckoutPaymentsRepository } from '../../app/modules/checkout/us06a_payments_repository';
import { createPostgresOrdersCheckoutRepository } from '../../app/modules/checkout/router';
import {
  createPostgresExpirationRepository,
} from '../../app/modules/jobs/expirationRepository';
import { expireReservationsService } from '../../app/modules/jobs/expireReservationsService';
import {
  confirmManualRefund,
  cancelOrderService,
  RefundGatewayUnavailableError,
} from '../../app/modules/orders/cancelOrderService';
import { createPostgresCancellationRepository } from '../../app/modules/orders/cancellationRepository';
import { confirmPickupService } from '../../app/modules/orders/confirmPickupService';
import { createPostgresPickupRepository } from '../../app/modules/orders/pickupRepository';
import { createRefundOutboxWorker } from '../../app/modules/orders/refundOutboxWorker';
import { consolidateRefundStatus } from '../../app/modules/orders/refundStatusConsolidation';
import { ensureTestDatabaseMigrations } from '../helpers/ensureTestDatabaseMigrations';

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const describePg = DATABASE_URL ? describe : describe.skip;

describePg('Order lifecycle safety — PostgreSQL descartável', () => {
  let pool: Pool;
  let payments: CheckoutPaymentsRepository;
  let skuSequence = 0;
  const logger = { info: () => undefined, warn: () => undefined };

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL });
    await ensureTestDatabaseMigrations(pool);
    payments = new CheckoutPaymentsRepository(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  async function createFixture(input: {
    fulfillmentMode?: 'FRETE_NACIONAL' | 'MOTOBOY' | 'BALCAO';
    status?: string;
    paymentStatus?: 'PENDING' | 'PAID' | 'REFUND_PENDING' | 'REFUNDED';
    refundStatus?: string | null;
    stockQuantity?: number;
    itemQuantity?: number;
    reservationExpiresAt?: string | null;
    pickupDeadlineAt?: string | null;
    intentStatus?: 'PENDING' | 'PAID' | 'EXPIRED' | 'FAILED';
    intentExpiresAt?: string | null;
  } = {}) {
    const skuId = 8_000_000_000_000 + Date.now() * 100 + skuSequence++;
    const skuCode = `LIFECYCLE-${crypto.randomUUID()}`;
    const itemQuantity = input.itemQuantity ?? 1;
    const paymentIntentId = crypto.randomUUID();

    await pool.query(
      `INSERT INTO sku_inventory (sku_id, sku_code, quantity, version, price_cents)
       VALUES ($1, $2, $3, 1, 1000)`,
      [skuId, skuCode, input.stockQuantity ?? 0]
    );

    const orders = createPostgresOrdersCheckoutRepository(pool);
    const created = await orders.createOrderWithConsent({
      requestId: `setup-${crypto.randomUUID()}`,
      customerId: null,
      actorRole: 'visitante',
      fullName: 'Cliente de integração',
      cpfNormalized: '12345678909',
      cpfValidated: true,
      emailNormalized: 'integration@example.test',
      phoneNormalized: '62999990000',
      address: {
        street: 'Rua de Teste',
        number: '1',
        neighborhood: 'Centro',
        city: 'Goiânia',
        state: 'GO',
        zip_code: '74000000',
      },
      consentVersion: 'integration-v1',
      consentTimestamp: new Date().toISOString(),
      fulfillmentMode: input.fulfillmentMode ?? 'MOTOBOY',
      items: [{ sku_variant_id: String(skuId), quantity: itemQuantity }],
    });

    const actualOrderId = created.orderId;

    await pool.query(
      `INSERT INTO order_items (order_id, sku_id, quantity)
       VALUES ($1::uuid, $2, $3)`,
      [actualOrderId, skuId, itemQuantity]
    );
    await pool.query(
      `UPDATE orders
       SET status = $2,
           payment_status = $3,
           refund_status = $4,
           total_cents = $5,
           reservation_expires_at = $6::timestamptz,
           pickup_deadline_at = $7::timestamptz
       WHERE order_id = $1::uuid`,
      [
        actualOrderId,
        input.status ?? 'AguardandoPagamento',
        input.paymentStatus ?? 'PENDING',
        input.refundStatus ?? null,
        itemQuantity * 1000,
        input.reservationExpiresAt === undefined
          ? new Date(Date.now() + 30 * 60_000).toISOString()
          : input.reservationExpiresAt,
        input.pickupDeadlineAt ?? null,
      ]
    );
    await pool.query(
      `INSERT INTO payment_intents (
         payment_intent_id, order_id, method, amount_cents, installments, status, expires_at
       )
       VALUES ($1::uuid, $2::uuid, 'PIX', $3, 1, $4, $5::timestamptz)`,
      [
        paymentIntentId,
        actualOrderId,
        itemQuantity * 1000,
        input.intentStatus ?? 'PENDING',
        input.intentExpiresAt === undefined
          ? new Date(Date.now() + 30 * 60_000).toISOString()
          : input.intentExpiresAt,
      ]
    );

    return { orderId: actualOrderId, paymentIntentId, skuId };
  }

  async function stockQuantity(skuId: number): Promise<number> {
    const result = await pool.query<{ quantity: number }>(
      'SELECT quantity FROM sku_inventory WHERE sku_id = $1',
      [skuId]
    );
    return Number(result.rows[0].quantity);
  }

  it('paga pedido padrão e percorre retirada BALCAO até Entregue, gravando delivered_at', async () => {
    const standard = await createFixture({
      status: 'PendentePix',
      fulfillmentMode: 'MOTOBOY',
    });
    const paidStandard = await payments.confirmPixWebhookIdempotent({
      eventId: `standard-${crypto.randomUUID()}`,
      paymentIntentId: standard.paymentIntentId,
      payloadHash: 'a'.repeat(64),
    });
    expect(paidStandard.status).toBe('PAID');
    const standardOrder = await pool.query<{ status: string; payment_status: string }>(
      'SELECT status, payment_status FROM orders WHERE order_id = $1::uuid',
      [standard.orderId]
    );
    expect(standardOrder.rows[0]).toEqual({
      status: 'PagamentoAprovado',
      payment_status: 'PAID',
    });

    const pickup = await createFixture({ fulfillmentMode: 'BALCAO' });
    const paidPickup = await payments.confirmPixWebhookIdempotent({
      eventId: `pickup-${crypto.randomUUID()}`,
      paymentIntentId: pickup.paymentIntentId,
      payloadHash: 'b'.repeat(64),
    });
    expect(paidPickup.status).toBe('PAID');

    const pendingPickup = await pool.query<{ status: string; deadline: Date }>(
      `SELECT status, pickup_deadline_at AS deadline
       FROM orders
       WHERE order_id = $1::uuid`,
      [pickup.orderId]
    );
    expect(pendingPickup.rows[0].status).toBe('PendenteRetirada');
    expect(pendingPickup.rows[0].deadline).not.toBeNull();

    const pickupRepo = createPostgresPickupRepository(pool);
    await confirmPickupService({
      requestId: `separate-${crypto.randomUUID()}`,
      orderId: pickup.orderId,
      actorId: 'integration-admin',
      actorRole: 'admin',
      paymentSettled: true,
      targetState: 'EmSeparacao',
    }, pickupRepo, logger);
    await confirmPickupService({
      requestId: `deliver-${crypto.randomUUID()}`,
      orderId: pickup.orderId,
      actorId: 'integration-admin',
      actorRole: 'admin',
      paymentSettled: true,
      targetState: 'Entregue',
    }, pickupRepo, logger);

    const delivered = await pool.query<{ status: string; delivered_at: Date | null }>(
      `SELECT status, delivered_at
       FROM orders
       WHERE order_id = $1::uuid`,
      [pickup.orderId]
    );
    expect(delivered.rows[0].status).toBe('Entregue');
    expect(delivered.rows[0].delivered_at).toBeInstanceOf(Date);
    expect(await stockQuantity(pickup.skuId)).toBe(0);
  });

  it('expira reserva não paga uma vez, cancela o pedido e expira a intenção', async () => {
    const expired = new Date(Date.now() - 60_000).toISOString();
    const fixture = await createFixture({
      reservationExpiresAt: expired,
      intentExpiresAt: expired,
    });
    const repository = createPostgresExpirationRepository(pool);

    const first = await expireReservationsService({}, repository, logger);
    const second = await expireReservationsService({}, repository, logger);
    const order = await pool.query<{ status: string; payment_status: string }>(
      'SELECT status, payment_status FROM orders WHERE order_id = $1::uuid',
      [fixture.orderId]
    );
    const intent = await pool.query<{ status: string }>(
      'SELECT status FROM payment_intents WHERE payment_intent_id = $1::uuid',
      [fixture.paymentIntentId]
    );

    expect(first.canceledOrderIds).toContain(fixture.orderId);
    expect(second.canceledOrderIds).not.toContain(fixture.orderId);
    expect(order.rows[0]).toEqual({ status: 'Cancelado', payment_status: 'PENDING' });
    expect(intent.rows[0].status).toBe('EXPIRED');
    expect(await stockQuantity(fixture.skuId)).toBe(1);
  });

  it('cancela e expira BALCAO PendenteRetirada não pago sem estorno, restaurando estoque uma vez', async () => {
    const expired = new Date(Date.now() - 60_000).toISOString();
    const cancelFixture = await createFixture({
      fulfillmentMode: 'BALCAO',
      status: 'PendenteRetirada',
      paymentStatus: 'PENDING',
      reservationExpiresAt: expired,
      intentExpiresAt: expired,
    });
    const cancellations = createPostgresCancellationRepository(pool);
    let refundCalls = 0;
    const noRefundGateway = {
      refundOrder: async () => {
        refundCalls += 1;
        throw new RefundGatewayUnavailableError();
      },
    };
    const cancelInput = {
      orderId: cancelFixture.orderId,
      requestId: `cancel-pickup-unpaid-${crypto.randomUUID()}`,
      actor: { id: null, role: 'admin' as const },
    };
    const canceled = await cancelOrderService(cancellations, noRefundGateway, logger, cancelInput);
    const replay = await cancelOrderService(cancellations, noRefundGateway, logger, cancelInput);
    expect(canceled).toMatchObject({
      status: 'Cancelado',
      refund_status: 'NOT_REQUIRED',
      inventory_restored: true,
    });
    expect(replay.inventory_restored).toBe(false);
    expect(refundCalls).toBe(0);
    expect(await stockQuantity(cancelFixture.skuId)).toBe(1);

    const expireFixture = await createFixture({
      fulfillmentMode: 'BALCAO',
      status: 'PendenteRetirada',
      paymentStatus: 'PENDING',
      reservationExpiresAt: expired,
      intentExpiresAt: expired,
    });
    const expiration = createPostgresExpirationRepository(pool);
    const first = await expireReservationsService({}, expiration, logger);
    const second = await expireReservationsService({}, expiration, logger);
    const expiredOrder = await pool.query<{ status: string; payment_status: string }>(
      'SELECT status, payment_status FROM orders WHERE order_id = $1::uuid',
      [expireFixture.orderId]
    );
    const expiredIntent = await pool.query<{ status: string }>(
      'SELECT status FROM payment_intents WHERE payment_intent_id = $1::uuid',
      [expireFixture.paymentIntentId]
    );
    expect(first.canceledOrderIds).toContain(expireFixture.orderId);
    expect(second.canceledOrderIds).not.toContain(expireFixture.orderId);
    expect(expiredOrder.rows[0]).toEqual({ status: 'Cancelado', payment_status: 'PENDING' });
    expect(expiredIntent.rows[0].status).toBe('EXPIRED');
    expect(await stockQuantity(expireFixture.skuId)).toBe(1);
  });

  it('vence retirada paga para resolução manual e repõe estoque somente após referência real', async () => {
    const fixture = await createFixture({
      fulfillmentMode: 'BALCAO',
      status: 'PendenteRetirada',
      paymentStatus: 'PAID',
      intentStatus: 'PAID',
      pickupDeadlineAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const expiration = createPostgresExpirationRepository(pool);
    const result = await expireReservationsService({}, expiration, logger);
    const pending = await pool.query<{ status: string; payment_status: string; refund_status: string }>(
      `SELECT status, payment_status, refund_status
       FROM orders WHERE order_id = $1::uuid`,
      [fixture.orderId]
    );
    expect(result.refundPendingOrderIds).toContain(fixture.orderId);
    expect(pending.rows[0]).toEqual({
      status: 'PendenteRetirada',
      payment_status: 'REFUND_PENDING',
      refund_status: 'PENDING',
    });
    expect(await stockQuantity(fixture.skuId)).toBe(0);

    const cancellations = createPostgresCancellationRepository(pool);
    const cancellationPending = await cancelOrderService(
      cancellations,
      { refundOrder: async () => { throw new RefundGatewayUnavailableError(); } },
      logger,
      {
        orderId: fixture.orderId,
        requestId: `cancel-pickup-${crypto.randomUUID()}`,
        actor: { id: null, role: 'admin' },
      }
    );
    expect(cancellationPending.status).toBe('PendenteRetirada');
    expect(cancellationPending.refund_status).toBe('PENDING');
    expect(await stockQuantity(fixture.skuId)).toBe(0);

    const manualRefund = {
      orderId: fixture.orderId,
      requestId: `refund-${crypto.randomUUID()}`,
      actorId: 'integration-admin',
      refundReference: `external-${crypto.randomUUID()}`,
      justification: 'Estorno manual confirmado em teste de ciclo de vida',
    };
    const verifiedGateway = {
      refundOrder: async () => ({ status: 'REFUNDED' as const, reference: manualRefund.refundReference }),
      getRefundStatus: async () => ({ status: 'REFUNDED' as const, reference: manualRefund.refundReference }),
    };
    const confirmed = await confirmManualRefund(cancellations, logger, manualRefund, verifiedGateway);
    await expect(confirmManualRefund(cancellations, logger, manualRefund, verifiedGateway)).rejects.toMatchObject({
      httpStatus: 409,
      code: 'REFUND_ALREADY_CONFIRMED',
    });
    expect(confirmed.inventory_restored).toBe(true);
    expect(await stockQuantity(fixture.skuId)).toBe(1);
  });

  it('worker processa outbox real e duas instâncias não processam o mesmo estorno', async () => {
    await pool.query('DELETE FROM refund_outbox');
    const fixture = await createFixture({
      status: 'PendenteRetirada',
      fulfillmentMode: 'BALCAO',
      paymentStatus: 'PAID',
    });
    const cancellations = createPostgresCancellationRepository(pool);
    const gateway = {
      refundOrder: async () => ({
        status: 'REFUNDED' as const,
        reference: `provider-refund-${crypto.randomUUID()}`,
      }),
    };
    await cancelOrderService(cancellations, gateway, logger, {
      orderId: fixture.orderId,
      requestId: `cancel-worker-${crypto.randomUUID()}`,
      actor: { id: null, role: 'admin' },
    });

    const workerA = createRefundOutboxWorker(pool, gateway, logger, {
      intervalMs: 60_000,
      workerId: 'worker-a',
      batchSize: 1,
    });
    const workerB = createRefundOutboxWorker(pool, gateway, logger, {
      intervalMs: 60_000,
      workerId: 'worker-b',
      batchSize: 1,
    });
    const [a, b] = await Promise.all([workerA.runOnce(), workerB.runOnce()]);
    const processed = a + b;
    expect(processed).toBe(1);

    const row = await pool.query<{ status: string; refund_status: string }>(
      `SELECT r.status, o.refund_status
       FROM refund_outbox r
       JOIN orders o ON o.order_id = r.order_id
       WHERE r.order_id = $1::uuid`,
      [fixture.orderId]
    );
    expect(row.rows[0]).toEqual({ status: 'REFUNDED', refund_status: 'REFUNDED' });
    workerA.stop();
    workerB.stop();
  });

  it('não cancela pedido pago enquanto o estorno estiver pendente', async () => {
    const fixture = await createFixture({
      status: 'EmSeparacao',
      paymentStatus: 'PAID',
      reservationExpiresAt: null,
    });
    const cancellations = createPostgresCancellationRepository(pool);
    const pending = await cancelOrderService(
      cancellations,
      {
        refundOrder: async () => ({ status: 'PENDING', reference: 'provider-refund-pending' }),
      },
      logger,
      {
        orderId: fixture.orderId,
        requestId: `cancel-paid-${crypto.randomUUID()}`,
        actor: { id: null, role: 'admin' },
      }
    );
    expect(pending.status).toBe('EmSeparacao');
    expect(pending.refund_status).toBe('PENDING');
    expect(pending.inventory_restored).toBe(false);
    expect(await stockQuantity(fixture.skuId)).toBe(0);

    const refPaid = `external-${crypto.randomUUID()}`;
    await confirmManualRefund(cancellations, logger, {
      orderId: fixture.orderId,
      requestId: `refund-paid-${crypto.randomUUID()}`,
      actorId: 'integration-admin',
      refundReference: refPaid,
      justification: 'Estorno manual confirmado em teste de ciclo de vida',
    }, {
      refundOrder: async () => ({ status: 'REFUNDED', reference: refPaid }),
      getRefundStatus: async () => ({ status: 'REFUNDED', reference: refPaid }),
    });
    expect(await stockQuantity(fixture.skuId)).toBe(1);
  });

  it('cancelamento pago persiste outbox e não depende da chamada HTTP', async () => {
    const fixture = await createFixture({
      status: 'PendenteRetirada',
      fulfillmentMode: 'BALCAO',
      paymentStatus: 'PAID',
    });
    const cancellations = createPostgresCancellationRepository(pool);
    const gateway = {
      refundOrder: async () => ({
        status: 'PENDING' as const,
        reference: 'pending',
      }),
    };
    const input = {
      orderId: fixture.orderId,
      requestId: `cancel-confirmed-${crypto.randomUUID()}`,
      actor: { id: null, role: 'admin' as const },
    };

    const first = await cancelOrderService(cancellations, gateway, logger, input);
    const second = await cancelOrderService(cancellations, gateway, logger, input);
    const order = await pool.query<{ status: string; payment_status: string; refund_status: string }>(
      `SELECT status, payment_status, refund_status
       FROM orders WHERE order_id = $1::uuid`,
      [fixture.orderId]
    );

    expect(first.refund_status).toBe('PENDING');
    expect(second.refund_status).toBe('PENDING');
    expect(order.rows[0]).toEqual({
      status: 'PendenteRetirada',
      payment_status: 'REFUND_PENDING',
      refund_status: 'PENDING',
    });
    expect(await stockQuantity(fixture.skuId)).toBe(0);
  });

  it('cancela pedido PAID usando o intent que quitou e não um duplicado já estornado', async () => {
    const fixture = await createFixture({
      status: 'PagamentoAprovado',
      fulfillmentMode: 'MOTOBOY',
      paymentStatus: 'PAID',
      stockQuantity: 1,
      intentStatus: 'PAID',
    });

    const duplicateIntentId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO payment_intents (
         payment_intent_id, order_id, method, amount_cents, installments,
         status, expires_at, provider_payment_id
       ) VALUES ($1::uuid, $2::uuid, 'PIX', 1000, 1, 'PAID', NULL, $3)`,
      [duplicateIntentId, fixture.orderId, `provider-${duplicateIntentId}`]
    );
    await pool.query(
      `UPDATE orders SET settled_payment_intent_id = $2::uuid
       WHERE order_id = $1::uuid`,
      [fixture.orderId, fixture.paymentIntentId]
    );
    await pool.query(
      `UPDATE payment_intents SET provider_payment_id = $2
       WHERE payment_intent_id = $1::uuid`,
      [fixture.paymentIntentId, `provider-${fixture.paymentIntentId}`]
    );
    await pool.query(
      `INSERT INTO refund_outbox (
         order_id, amount_cents, reason, status, idempotency_key,
         payment_intent_id, provider_reference, terminal_at
       ) VALUES (
         $1::uuid, 1000, 'LATE_PAYMENT_DUPLICATE', 'REFUNDED',
         $2, $3::uuid, $4, NOW()
       )`,
      [
        fixture.orderId,
        `duplicate-refunded-${duplicateIntentId}`,
        duplicateIntentId,
        `refund-${duplicateIntentId}`,
      ]
    );

    const sentIntents: Array<string | null | undefined> = [];
    const cancellations = createPostgresCancellationRepository(pool);
    await cancelOrderService(cancellations, {
      refundOrder: async ({ paymentIntentId }) => {
        return { status: 'PENDING', reference: `refund-${paymentIntentId}` };
      },
    }, logger, {
      orderId: fixture.orderId,
      requestId: `cancel-settled-${crypto.randomUUID()}`,
      actor: { id: 'admin-1', role: 'admin' },
    });

    const pendingOutboxes = await pool.query<{ payment_intent_id: string | null; reason: string }>(
      `SELECT payment_intent_id, reason
       FROM refund_outbox
       WHERE order_id = $1::uuid
         AND status = 'PENDING'`,
      [fixture.orderId]
    );
    expect(pendingOutboxes.rows).toEqual([
      expect.objectContaining({
        payment_intent_id: fixture.paymentIntentId,
      }),
    ]);

    const worker = createRefundOutboxWorker(pool, {
      refundOrder: async ({ orderId, paymentIntentId }) => {
        if (orderId === fixture.orderId) sentIntents.push(paymentIntentId);
        return { status: 'PENDING', reference: `refund-${paymentIntentId}` };
      },
    }, logger, { intervalMs: 60_000, workerId: `cancel-settled-${crypto.randomUUID()}` });
    await worker.runOnce();
    worker.stop();

    expect(sentIntents).toEqual([fixture.paymentIntentId]);
    expect(await stockQuantity(fixture.skuId)).toBe(1);

    const outboxes = await pool.query<{
      payment_intent_id: string | null;
      status: string;
    }>(
      `SELECT payment_intent_id, status
       FROM refund_outbox
       WHERE order_id = $1::uuid
       ORDER BY created_at`,
      [fixture.orderId]
    );
    expect(
      outboxes.rows.some((row) => row.payment_intent_id === fixture.paymentIntentId)
    ).toBe(true);
  });

  it('não confunde duplicado pendente com intent que quitou ao cancelar', async () => {
    const fixture = await createFixture({
      status: 'PagamentoAprovado',
      fulfillmentMode: 'MOTOBOY',
      paymentStatus: 'PAID',
      stockQuantity: 1,
      intentStatus: 'PAID',
    });
    await pool.query(
      `UPDATE orders SET settled_payment_intent_id = $2::uuid
       WHERE order_id = $1::uuid`,
      [fixture.orderId, fixture.paymentIntentId]
    );

    const pendingDuplicateId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO payment_intents (
         payment_intent_id, order_id, method, amount_cents, installments,
         status, expires_at
       ) VALUES ($1::uuid, $2::uuid, 'PIX', 1000, 1, 'PENDING', NOW() + INTERVAL '30 minutes')`,
      [pendingDuplicateId, fixture.orderId]
    );

    const sentIntents: Array<string | null | undefined> = [];
    await cancelOrderService(createPostgresCancellationRepository(pool), {
      refundOrder: async ({ paymentIntentId }) => {
        return { status: 'PENDING', reference: `refund-${paymentIntentId}` };
      },
    }, logger, {
      orderId: fixture.orderId,
      requestId: `cancel-pending-duplicate-${crypto.randomUUID()}`,
      actor: { id: 'admin-1', role: 'admin' },
    });

    const worker = createRefundOutboxWorker(pool, {
      refundOrder: async ({ orderId, paymentIntentId }) => {
        if (orderId === fixture.orderId) sentIntents.push(paymentIntentId);
        return { status: 'PENDING', reference: `refund-${paymentIntentId}` };
      },
    }, logger, { intervalMs: 60_000, workerId: `cancel-pending-${crypto.randomUUID()}` });
    await worker.runOnce();
    worker.stop();

    expect(sentIntents).toEqual([fixture.paymentIntentId]);
  });

  it('mantém refund_status PENDING enquanto existir outbox REJECTED, EXHAUSTED ou MANUAL_REVIEW', async () => {
    for (const terminalStatus of ['REJECTED', 'EXHAUSTED', 'MANUAL_REVIEW'] as const) {
      const fixture = await createFixture({
        status: 'PendentePix',
        fulfillmentMode: 'MOTOBOY',
        paymentStatus: 'PAID',
        refundStatus: 'PENDING',
        stockQuantity: 1,
        intentStatus: 'PAID',
      });

      const refundedIntentId = crypto.randomUUID();
      const terminalIntentId = crypto.randomUUID();
      for (const intentId of [refundedIntentId, terminalIntentId]) {
        await pool.query(
          `INSERT INTO payment_intents (
             payment_intent_id, order_id, method, amount_cents, installments, status, expires_at
           ) VALUES ($1::uuid, $2::uuid, 'PIX', 1000, 1, 'PAID', NULL)`,
          [intentId, fixture.orderId]
        );
      }
      await pool.query(
        `INSERT INTO refund_outbox (
           order_id, amount_cents, reason, status, idempotency_key,
           payment_intent_id, terminal_at
         ) VALUES
           ($1::uuid, 1000, 'LATE_PAYMENT_DUPLICATE', 'REFUNDED', $2, $3::uuid, NOW()),
           ($1::uuid, 1000, 'LATE_PAYMENT_DUPLICATE', $4, $5, $6::uuid, NOW())`,
        [
          fixture.orderId,
          `refunded-${refundedIntentId}`,
          refundedIntentId,
          terminalStatus,
          `terminal-${terminalIntentId}`,
          terminalIntentId,
        ]
      );

      const worker = createRefundOutboxWorker(
        pool,
        {
          refundOrder: async ({ paymentIntentId }) => ({
            status: 'REFUNDED',
            reference: `refund-${paymentIntentId}`,
          }),
        },
        logger,
        { intervalMs: 60_000, workerId: `terminal-status-${crypto.randomUUID()}` }
      );
      await worker.runOnce();
      worker.stop();

      const order = await pool.query<{ refund_status: string }>(
        `SELECT refund_status FROM orders WHERE order_id = $1::uuid`,
        [fixture.orderId]
      );
      expect(order.rows[0].refund_status).toBe('PENDING');
    }
  });

  it('matriz terminal: rejeição, exaustão e revisão manual nunca tornam refund_status REFUNDED', async () => {
    for (const terminalStatus of ['REJECTED', 'EXHAUSTED', 'MANUAL_REVIEW'] as const) {
      const fixture = await createFixture({
        status: 'Cancelado',
        fulfillmentMode: 'MOTOBOY',
        paymentStatus: 'REFUND_PENDING',
        refundStatus: 'PENDING',
        stockQuantity: 1,
        intentStatus: 'PAID',
      });
      await pool.query(
        `UPDATE orders SET settled_payment_intent_id = $2::uuid
         WHERE order_id = $1::uuid`,
        [fixture.orderId, fixture.paymentIntentId]
      );

      const duplicateIntentId = crypto.randomUUID();
      await pool.query(
        `INSERT INTO payment_intents (
           payment_intent_id, order_id, method, amount_cents, installments, status, expires_at
         ) VALUES ($1::uuid, $2::uuid, 'PIX', 1000, 1, 'PAID', NULL)`,
        [duplicateIntentId, fixture.orderId]
      );
      await pool.query(
        `INSERT INTO refund_outbox (
           order_id, amount_cents, reason, status, idempotency_key,
           payment_intent_id, terminal_at
         ) VALUES
           ($1::uuid, 1000, 'CUSTOMER_REQUESTED_CANCELLATION', 'REFUNDED', $2, $3::uuid, NOW()),
           ($1::uuid, 1000, 'LATE_PAYMENT_DUPLICATE', $4, $5, $6::uuid, NOW())`,
        [
          fixture.orderId,
          `terminal-settled-${fixture.paymentIntentId}`,
          fixture.paymentIntentId,
          terminalStatus,
          `terminal-duplicate-${duplicateIntentId}`,
          duplicateIntentId,
        ]
      );

      await consolidateRefundStatus(pool, fixture.orderId);
      const row = await pool.query<{ refund_status: string; payment_status: string }>(
        `SELECT refund_status, payment_status
         FROM orders WHERE order_id = $1::uuid`,
        [fixture.orderId]
      );
      expect(row.rows[0]).toEqual({
        refund_status: 'PENDING',
        payment_status: 'REFUND_PENDING',
      });
      expect(await stockQuantity(fixture.skuId)).toBe(1);
    }
  });

  it('matriz: pedido ativo/cancelado mantém PENDING até todos os estornos e reenvia duplicado com chave estável', async () => {
    for (const orderStatus of ['PagamentoAprovado', 'Cancelado'] as const) {
      const fixture = await createFixture({
        status: orderStatus,
        fulfillmentMode: 'MOTOBOY',
        paymentStatus: orderStatus === 'Cancelado' ? 'REFUND_PENDING' : 'PAID',
        refundStatus: 'PENDING',
        stockQuantity: 1,
        intentStatus: 'PAID',
      });
      await pool.query(
        `UPDATE orders SET settled_payment_intent_id = $2::uuid
         WHERE order_id = $1::uuid`,
        [fixture.orderId, fixture.paymentIntentId]
      );

      const duplicateIntentId = crypto.randomUUID();
      await pool.query(
        `INSERT INTO payment_intents (
           payment_intent_id, order_id, method, amount_cents, installments, status, expires_at
         ) VALUES ($1::uuid, $2::uuid, 'PIX', 1000, 1, 'PAID', NULL)`,
        [duplicateIntentId, fixture.orderId]
      );
      await pool.query(
        `INSERT INTO refund_outbox (
           order_id, amount_cents, reason, status, idempotency_key,
           payment_intent_id, provider_reference
         ) VALUES
           ($1::uuid, 1000, 'CUSTOMER_REQUESTED_CANCELLATION', 'REFUNDED', $2, $3::uuid, $4),
           ($1::uuid, 1000, 'LATE_PAYMENT_DUPLICATE', 'FAILED', $5, $6::uuid, NULL)`,
        [
          fixture.orderId,
          `settled-refund-${fixture.paymentIntentId}`,
          fixture.paymentIntentId,
          `settled-provider-${fixture.paymentIntentId}`,
          `duplicate-refund-${duplicateIntentId}`,
          duplicateIntentId,
        ]
      );

      const orderAfterFailure = await pool.query<{ refund_status: string }>(
        `SELECT refund_status FROM orders WHERE order_id = $1::uuid`,
        [fixture.orderId]
      );
      expect(orderAfterFailure.rows[0].refund_status).toBe('PENDING');

      let duplicateCalls = 0;
      const keys: string[] = [];
      const gateway = {
        refundOrder: async ({ paymentIntentId, requestId }: {
          paymentIntentId?: string | null;
          requestId: string;
        }) => {
          if (paymentIntentId === duplicateIntentId) {
            duplicateCalls += 1;
            keys.push(requestId);
            if (duplicateCalls === 1) throw new Error('503 temporário');
            return { status: 'REFUNDED' as const, reference: `duplicate-provider-${duplicateIntentId}` };
          }
          return { status: 'REFUNDED' as const, reference: `settled-provider-${paymentIntentId}` };
        },
      };
      const worker = createRefundOutboxWorker(
        pool,
        gateway,
        logger,
        { intervalMs: 60_000, workerId: `matrix-${crypto.randomUUID()}`, maxAttempts: 3 }
      );
      await worker.runOnce();

      await pool.query(
        `UPDATE refund_outbox SET next_attempt_at = NOW(), status = 'PENDING'
         WHERE order_id = $1::uuid AND payment_intent_id = $2::uuid`,
        [fixture.orderId, duplicateIntentId]
      );
      await worker.runOnce();
      worker.stop();

      const finalOrder = await pool.query<{ status: string; refund_status: string }>(
        `SELECT status, refund_status FROM orders WHERE order_id = $1::uuid`,
        [fixture.orderId]
      );
      expect(finalOrder.rows[0].refund_status).toBe('REFUNDED');
      expect(finalOrder.rows[0].status).toBe(orderStatus);
      expect(duplicateCalls).toBe(2);
      expect(keys.length).toBe(2);
      expect(new Set(keys).size).toBe(1);

      const outboxes = await pool.query<{ status: string }>(
        `SELECT status FROM refund_outbox
         WHERE order_id = $1::uuid
         ORDER BY payment_intent_id`,
        [fixture.orderId]
      );
      expect(outboxes.rows.map((row) => row.status)).toEqual(['REFUNDED', 'REFUNDED']);
      expect(await stockQuantity(fixture.skuId)).toBe(1);
    }
  });

  it('baixa manual indica qual intent duplicado está sendo encerrado', async () => {
    const fixture = await createFixture({
      status: 'PendentePix',
      fulfillmentMode: 'MOTOBOY',
      paymentStatus: 'PAID',
      refundStatus: 'PENDING',
      stockQuantity: 1,
      intentStatus: 'PAID',
    });
    const firstIntentId = crypto.randomUUID();
    const secondIntentId = crypto.randomUUID();
    for (const intentId of [firstIntentId, secondIntentId]) {
      await pool.query(
        `INSERT INTO payment_intents (
           payment_intent_id, order_id, method, amount_cents, installments, status, expires_at
         ) VALUES ($1::uuid, $2::uuid, 'PIX', 1000, 1, 'PAID', NULL)`,
        [intentId, fixture.orderId]
      );
    }
    await pool.query(
      `INSERT INTO refund_outbox (
         order_id, amount_cents, reason, status, idempotency_key, payment_intent_id
       ) VALUES
         ($1::uuid, 1000, 'LATE_PAYMENT_DUPLICATE', 'PENDING', $2, $3::uuid),
         ($1::uuid, 1000, 'LATE_PAYMENT_DUPLICATE', 'PENDING', $4, $5::uuid)`,
      [
        fixture.orderId,
        `manual-first-${firstIntentId}`,
        firstIntentId,
        `manual-second-${secondIntentId}`,
        secondIntentId,
      ]
    );

    await confirmManualRefund(createPostgresCancellationRepository(pool), logger, {
      orderId: fixture.orderId,
      requestId: `manual-intent-${crypto.randomUUID()}`,
      actorId: 'integration-admin',
      refundReference: `manual-refund-${firstIntentId}`,
      justification: 'Baixa manual do primeiro intent duplicado',
      evidenceReference: `ticket-${firstIntentId}`,
      duplicateConfirmed: true,
      paymentIntentId: firstIntentId,
    }, {
      refundOrder: async () => ({ status: 'REFUNDED', reference: `manual-refund-${firstIntentId}` }),
      getRefundStatus: async ({ paymentIntentId }) => ({
        status: 'REFUNDED',
        reference: `manual-refund-${paymentIntentId}`,
      }),
    });

    const outboxes = await pool.query<{ payment_intent_id: string; status: string }>(
      `SELECT payment_intent_id, status
       FROM refund_outbox
       WHERE order_id = $1::uuid
       ORDER BY payment_intent_id`,
      [fixture.orderId]
    );
    expect(outboxes.rows.find((row) => row.payment_intent_id === firstIntentId)?.status)
      .toBe('REFUNDED');
    expect(outboxes.rows.find((row) => row.payment_intent_id === secondIntentId)?.status)
      .toBe('PENDING');
    const order = await pool.query<{ status: string; payment_status: string; refund_status: string }>(
      `SELECT status, payment_status, refund_status
       FROM orders WHERE order_id = $1::uuid`,
      [fixture.orderId]
    );
    expect(order.rows[0]).toEqual({
      status: 'PendentePix',
      payment_status: 'PAID',
      refund_status: 'PENDING',
    });
  });

  it('encaminha dois ou três Pix duplicados de um pedido PAID não entregue sem cancelar ou devolver estoque', async () => {
    const fixture = await createFixture({
      status: 'PendentePix',
      fulfillmentMode: 'MOTOBOY',
      paymentStatus: 'PAID',
      refundStatus: null,
      stockQuantity: 1,
      intentStatus: 'PAID',
    });

    const duplicateIntentIds: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const intentId = crypto.randomUUID();
      duplicateIntentIds.push(intentId);
      await pool.query(
        `INSERT INTO payment_intents (
           payment_intent_id, order_id, method, amount_cents, installments, status, expires_at
         ) VALUES ($1::uuid, $2::uuid, 'PIX', 1000, 1, 'PENDING', NOW() + INTERVAL '30 minutes')`,
        [intentId, fixture.orderId]
      );
      await pool.query(
        `UPDATE payment_intents
         SET provider_payment_id = $2
         WHERE payment_intent_id = $1::uuid`,
        [intentId, `provider-${intentId}`]
      );

      const eventId = `paid-duplicate-${crypto.randomUUID()}`;
      const result = await payments.confirmPixWebhookIdempotent({
        eventId,
        paymentIntentId: intentId,
        payloadHash: crypto.createHash('sha256').update(eventId).digest('hex'),
      });
      expect(result.status).toBe('REFUND_PENDING');
    }

    const order = await pool.query<{
      status: string;
      payment_status: string;
      refund_status: string | null;
    }>(
      `SELECT status, payment_status, refund_status
       FROM orders WHERE order_id = $1::uuid`,
      [fixture.orderId]
    );
    expect(order.rows[0]).toEqual({
      status: 'PendentePix',
      payment_status: 'PAID',
      refund_status: 'PENDING',
    });
    expect(await stockQuantity(fixture.skuId)).toBe(1);

    const outboxes = await pool.query<{
      payment_intent_id: string;
      amount_cents: number;
      status: string;
    }>(
      `SELECT payment_intent_id, amount_cents, status
       FROM refund_outbox
       WHERE order_id = $1::uuid
       ORDER BY created_at`,
      [fixture.orderId]
    );
    expect(outboxes.rows).toHaveLength(3);
    expect(outboxes.rows.map((row) => row.payment_intent_id).sort()).toEqual(
      [...duplicateIntentIds].sort()
    );
    expect(outboxes.rows.every((row) => row.amount_cents === 1000)).toBe(true);

    const manualIntentId = outboxes.rows[0].payment_intent_id;
    await confirmManualRefund(createPostgresCancellationRepository(pool), logger, {
      orderId: fixture.orderId,
      requestId: `manual-paid-duplicate-${crypto.randomUUID()}`,
      actorId: 'integration-admin',
      refundReference: `manual-${manualIntentId}`,
      justification: 'Baixa manual do Pix duplicado confirmado no extrato',
      evidenceReference: `ticket-${manualIntentId}`,
      duplicateConfirmed: true,
    }, {
      refundOrder: async () => ({ status: 'REFUNDED', reference: `manual-${manualIntentId}` }),
      getRefundStatus: async ({ paymentIntentId }) => ({
        status: 'REFUNDED',
        reference: `manual-${paymentIntentId}`,
      }),
    });

    const worker = createRefundOutboxWorker(
      pool,
      {
        refundOrder: async ({ paymentIntentId }) => ({
          status: 'REFUNDED',
          reference: `automatic-${paymentIntentId}`,
        }),
      },
      logger,
      { intervalMs: 60_000, workerId: `paid-duplicate-worker-${crypto.randomUUID()}`, batchSize: 10 }
    );
    await worker.runOnce();
    await worker.runOnce();
    worker.stop();

    const remaining = await pool.query<{ status: string }>(
      `SELECT status FROM refund_outbox
       WHERE order_id = $1::uuid
       ORDER BY created_at`,
      [fixture.orderId]
    );
    expect(remaining.rows.map((row) => row.status)).toEqual(['REFUNDED', 'REFUNDED', 'REFUNDED']);

    const closedOrder = await pool.query<{
      status: string;
      payment_status: string;
      refund_status: string | null;
    }>(
      `SELECT status, payment_status, refund_status
       FROM orders WHERE order_id = $1::uuid`,
      [fixture.orderId]
    );
    expect(closedOrder.rows[0]).toEqual({
      status: 'PendentePix',
      payment_status: 'PAID',
      refund_status: 'REFUNDED',
    });
    expect(await stockQuantity(fixture.skuId)).toBe(1);
  });

  it('encaminha Pix online duplicado após quitação e entrega no balcão sem cancelar ou devolver estoque', async () => {
    for (const method of ['CARD', 'PIX', 'CASH'] as const) {
      const fixture = await createFixture({
        status: 'Entregue',
        fulfillmentMode: 'BALCAO',
        paymentStatus: 'PAID',
        refundStatus: null,
        stockQuantity: 1,
        intentStatus: 'PENDING',
      });
      await pool.query(
        `INSERT INTO manual_pickup_payments (
           order_id, payment_method, amount_paid_cents, transaction_reference,
           origin, actor_id, confirmed_by_request_id
         ) VALUES ($1::uuid, $2, $3, $4, 'MANUAL_COUNTER', 'attendant', $5)`,
        [
          fixture.orderId,
          method,
          1000,
          `counter-${crypto.randomUUID()}`,
          `counter-confirm-${crypto.randomUUID()}`,
        ]
      );

      const eventId = `late-delivered-${crypto.randomUUID()}`;
      const first = await payments.confirmPixWebhookIdempotent({
        eventId,
        paymentIntentId: fixture.paymentIntentId,
        payloadHash: crypto.createHash('sha256').update(eventId).digest('hex'),
      });
      const repeated = await payments.confirmPixWebhookIdempotent({
        eventId,
        paymentIntentId: fixture.paymentIntentId,
        payloadHash: crypto.createHash('sha256').update(eventId).digest('hex'),
      });

      expect(first.status).toBe('REFUND_PENDING');
      expect(repeated).toEqual({ duplicate: true, status: 'ALREADY_PROCESSED' });

      const order = await pool.query<{
        status: string;
        payment_status: string;
        refund_status: string | null;
      }>(
        `SELECT status, payment_status, refund_status
         FROM orders WHERE order_id = $1::uuid`,
        [fixture.orderId]
      );
      const outbox = await pool.query<{
        amount_cents: number;
        payment_intent_id: string;
        status: string;
      }>(
        `SELECT amount_cents, payment_intent_id, status
         FROM refund_outbox WHERE order_id = $1::uuid`,
        [fixture.orderId]
      );
      expect(order.rows[0]).toEqual({
        status: 'Entregue',
        payment_status: 'PAID',
        refund_status: 'PENDING',
      });
      expect(outbox.rows).toHaveLength(1);
      expect(outbox.rows[0]).toEqual({
        amount_cents: 1000,
        payment_intent_id: fixture.paymentIntentId,
        status: 'PENDING',
      });
      expect(await stockQuantity(fixture.skuId)).toBe(1);

      if (method === 'CARD') {
        const worker = createRefundOutboxWorker(
          pool,
          {
            refundOrder: async () => ({
              status: 'REFUNDED',
              reference: `automatic-${fixture.paymentIntentId}`,
            }),
          },
          logger,
          { intervalMs: 60_000, workerId: `late-card-${crypto.randomUUID()}` }
        );
        await worker.runOnce();
        worker.stop();
      } else {
        const reference = `manual-${method}-${fixture.paymentIntentId}`;
        await confirmManualRefund(createPostgresCancellationRepository(pool), logger, {
          orderId: fixture.orderId,
          requestId: `manual-late-${crypto.randomUUID()}`,
          actorId: 'integration-admin',
          refundReference: reference,
          justification: `Estorno manual confirmado para pagamento duplicado ${method}`,
          evidenceReference: `ticket-${method}-${fixture.paymentIntentId}`,
          duplicateConfirmed: true,
        }, {
          refundOrder: async () => ({ status: 'REFUNDED', reference }),
          getRefundStatus: async () => ({ status: 'REFUNDED', reference }),
        });
      }

      const closedOrder = await pool.query<{
        status: string;
        payment_status: string;
        refund_status: string | null;
      }>(
        `SELECT status, payment_status, refund_status
         FROM orders WHERE order_id = $1::uuid`,
        [fixture.orderId]
      );
      const closedOutbox = await pool.query<{ status: string }>(
        `SELECT status FROM refund_outbox WHERE order_id = $1::uuid`,
        [fixture.orderId]
      );
      expect(closedOrder.rows[0]).toEqual({
        status: 'Entregue',
        payment_status: 'PAID',
        refund_status: 'REFUNDED',
      });
      expect(closedOutbox.rows[0].status).toBe('REFUNDED');
      expect(await stockQuantity(fixture.skuId)).toBe(1);
    }
  });

  it('Pix tardio não reativa intenção expirada nem cancela/libera estoque novamente', async () => {
    const fixture = await createFixture({
      status: 'Cancelado',
      paymentStatus: 'PENDING',
      stockQuantity: 3,
      reservationExpiresAt: null,
      intentStatus: 'EXPIRED',
      intentExpiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const result = await payments.confirmPixWebhookIdempotent({
      eventId: `late-${crypto.randomUUID()}`,
      paymentIntentId: fixture.paymentIntentId,
      payloadHash: 'c'.repeat(64),
    });

    const order = await pool.query<{ status: string; payment_status: string; refund_status: string }>(
      `SELECT status, payment_status, refund_status
       FROM orders WHERE order_id = $1::uuid`,
      [fixture.orderId]
    );
    const intent = await pool.query<{ status: string }>(
      'SELECT status FROM payment_intents WHERE payment_intent_id = $1::uuid',
      [fixture.paymentIntentId]
    );
    expect(result.status).toBe('REFUND_PENDING');
    expect(order.rows[0]).toEqual({
      status: 'Cancelado',
      payment_status: 'REFUND_PENDING',
      refund_status: 'PENDING',
    });
    expect(intent.rows[0].status).toBe('EXPIRED');
    expect(await stockQuantity(fixture.skuId)).toBe(3);

    const refLate = `external-${crypto.randomUUID()}`;
    await confirmManualRefund(createPostgresCancellationRepository(pool), logger, {
      orderId: fixture.orderId,
      requestId: `refund-late-${crypto.randomUUID()}`,
      actorId: 'integration-admin',
      refundReference: refLate,
      justification: 'Estorno manual confirmado para Pix tardio',
    }, {
      refundOrder: async () => ({ status: 'REFUNDED', reference: refLate }),
      getRefundStatus: async () => ({ status: 'REFUNDED', reference: refLate }),
    });
    expect(await stockQuantity(fixture.skuId)).toBe(3);
  });

  it('serializa webhook Pix tardio e job de expiração sem dupla reposição', async () => {
    const expired = new Date(Date.now() - 60_000).toISOString();
    const fixture = await createFixture({
      reservationExpiresAt: expired,
      intentExpiresAt: expired,
    });
    const expiration = createPostgresExpirationRepository(pool);

    const [webhook, job] = await Promise.all([
      payments.confirmPixWebhookIdempotent({
        eventId: `race-${crypto.randomUUID()}`,
        paymentIntentId: fixture.paymentIntentId,
        payloadHash: 'd'.repeat(64),
      }),
      expireReservationsService({}, expiration, logger),
    ]);

    const order = await pool.query<{
      status: string;
      payment_status: string;
      refund_status: string;
    }>(
      `SELECT status, payment_status, refund_status
       FROM orders WHERE order_id = $1::uuid`,
      [fixture.orderId]
    );
    const intent = await pool.query<{ status: string }>(
      'SELECT status FROM payment_intents WHERE payment_intent_id = $1::uuid',
      [fixture.paymentIntentId]
    );
    expect(webhook.status).toBe('REFUND_PENDING');
    expect(intent.rows[0].status).toBe('EXPIRED');
    expect(order.rows[0].payment_status).toBe('REFUND_PENDING');
    expect(order.rows[0].refund_status).toBe('PENDING');

    const stockBeforeManualRefund = await stockQuantity(fixture.skuId);
    if (order.rows[0].status === 'Cancelado') {
      expect(stockBeforeManualRefund).toBe(1);
      expect(job.canceledOrderIds).toContain(fixture.orderId);
    } else {
      expect(order.rows[0].status).toBe('AguardandoPagamento');
      expect(stockBeforeManualRefund).toBe(0);
    }

    const refRace = `external-${crypto.randomUUID()}`;
    await confirmManualRefund(createPostgresCancellationRepository(pool), logger, {
      orderId: fixture.orderId,
      requestId: `refund-race-${crypto.randomUUID()}`,
      actorId: 'integration-admin',
      refundReference: refRace,
      justification: 'Estorno manual confirmado após corrida Pix/expiração',
    }, {
      refundOrder: async () => ({ status: 'REFUNDED', reference: refRace }),
      getRefundStatus: async () => ({ status: 'REFUNDED', reference: refRace }),
    });
    expect(await stockQuantity(fixture.skuId)).toBe(1);
  });
});
