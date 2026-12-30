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
