import crypto from 'node:crypto';
import express from 'express';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createPostgresCancellationRepository } from '../../app/modules/orders/cancellationRepository';
import {
  createOrderCancellationRouter,
  type CancellationRequest,
} from '../../app/modules/orders/cancellationRouter';
import {
  CancellationError,
  confirmManualRefund,
  type RefundGateway,
} from '../../app/modules/orders/cancelOrderService';
import {
  confirmRefundOutboxInPostgres,
  createRefundOutboxWorker,
} from '../../app/modules/orders/refundOutboxWorker';
import { ensureTestDatabaseMigrations } from '../helpers/ensureTestDatabaseMigrations';

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const describePg = DATABASE_URL ? describe : describe.skip;

function createBarrier(parties: number) {
  let count = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return async () => {
    count += 1;
    if (count >= parties) {
      release();
    }
    await gate;
  };
}

describePg('P0.3 - Estabilização do Refund Outbox, Concorrência e Integridade — PostgreSQL', () => {
  let pool: Pool;
  const logger = { info: vi.fn(), warn: vi.fn() };
  const createdOrders: string[] = [];
  const createdSkus: number[] = [];

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL, max: 15 });
    await ensureTestDatabaseMigrations(pool);
    // Limpa eventuais resíduos de execuções anteriores
    await pool.query(`DELETE FROM refund_outbox`);
  });

  afterEach(async () => {
    if (createdOrders.length > 0) {
      const ids = createdOrders.splice(0, createdOrders.length);
      await pool.query(`DELETE FROM audit_logs WHERE order_id = ANY($1::uuid[])`, [ids]);
      await pool.query(`DELETE FROM inventory_movements WHERE order_id = ANY($1::uuid[])`, [ids]);
      await pool.query(`DELETE FROM refund_outbox WHERE order_id = ANY($1::uuid[])`, [ids]);
      await pool.query(`DELETE FROM order_items WHERE order_id = ANY($1::uuid[])`, [ids]);
      await pool.query(`UPDATE orders SET settled_payment_intent_id = NULL WHERE order_id = ANY($1::uuid[])`, [ids]);
      await pool.query(`DELETE FROM payment_intents WHERE order_id = ANY($1::uuid[])`, [ids]);
      await pool.query(`DELETE FROM orders WHERE order_id = ANY($1::uuid[])`, [ids]);
    }
    if (createdSkus.length > 0) {
      const skus = createdSkus.splice(0, createdSkus.length);
      await pool.query(`DELETE FROM sku_inventory WHERE sku_id = ANY($1::bigint[])`, [skus]);
    }
  });

  afterAll(async () => pool.end());

  async function fixture(overrides?: {
    orderStatus?: string;
    paymentStatus?: string;
    refundStatus?: string;
    outboxStatus?: string;
    attemptCount?: number;
    providerReference?: string | null;
    providerResult?: string | null;
    lockedAtSql?: string;
    leaseUntilSql?: string;
    lockedBy?: string | null;
    leaseToken?: string | null;
    terminalAtSql?: string;
    terminalReason?: string | null;
  }) {
    const skuId = 9_000_000_000_000 + Date.now() * 100 + crypto.randomInt(0, 1000);
    const orderId = crypto.randomUUID();
    createdOrders.push(orderId);
    createdSkus.push(skuId);

    await pool.query(
      `INSERT INTO sku_inventory (sku_id, sku_code, quantity, version, price_cents)
       VALUES ($1, $2, 3, 1, 1000)`,
      [skuId, `P03-${crypto.randomUUID()}`]
    );
    await pool.query(
      `INSERT INTO orders (
         order_id, customer_ref, channel, status, payment_status, refund_status,
         total_cents, reservation_expires_at
       ) VALUES ($1, 'integration-p03', 'ACCOUNT', $2,
                 $3, $4, 5000, NOW() + INTERVAL '1 hour')`,
      [
        orderId,
        overrides?.orderStatus ?? 'PagamentoAprovado',
        overrides?.paymentStatus ?? 'REFUND_PENDING',
        overrides?.refundStatus ?? 'PENDING',
      ]
    );
    await pool.query(
      `INSERT INTO order_items (order_id, sku_id, quantity) VALUES ($1, $2, 1)`,
      [orderId, skuId]
    );
    await pool.query(
      `INSERT INTO refund_outbox (
         order_id, amount_cents, reason, status, idempotency_key, next_attempt_at,
         attempt_count, provider_reference, provider_result,
         locked_at, lease_until, locked_by, lease_token, terminal_at, terminal_reason
       ) VALUES (
         $1, 5000, 'P0_3_TEST', $2, $3, NOW(),
         $4, $5, $6,
         ${overrides?.lockedAtSql ?? 'NULL'},
         ${overrides?.leaseUntilSql ?? 'NULL'},
         $7, $8::uuid,
         ${overrides?.terminalAtSql ?? 'NULL'},
         $9
       )`,
      [
        orderId,
        overrides?.outboxStatus ?? 'PENDING',
        `refund-${orderId}`,
        overrides?.attemptCount ?? 0,
        overrides?.providerReference ?? null,
        overrides?.providerResult ?? null,
        overrides?.lockedBy ?? null,
        overrides?.leaseToken ?? null,
        overrides?.terminalReason ?? null,
      ]
    );
    return { orderId, skuId };
  }

  it('1. dois workers reivindicando o mesmo registro com barreira de sincronização', async () => {
    const { orderId } = await fixture();
    const barrier = createBarrier(2);
    const gateway: RefundGateway = {
      refundOrder: vi.fn().mockResolvedValue({ status: 'REFUNDED', reference: 'ext-sync-1' }),
    };
    const workerA = createRefundOutboxWorker(pool, gateway, logger, { workerId: 'p03-w1', intervalMs: 60_000 });
    const workerB = createRefundOutboxWorker(pool, gateway, logger, { workerId: 'p03-w2', intervalMs: 60_000 });

    const [claimedA, claimedB] = await Promise.all([
      barrier().then(() => workerA.runOnce()),
      barrier().then(() => workerB.runOnce()),
    ]);

    expect(claimedA + claimedB).toBe(1);
    expect(gateway.refundOrder).toHaveBeenCalledTimes(1);
    const outbox = await pool.query(`SELECT status, confirmation_origin FROM refund_outbox WHERE order_id=$1`, [orderId]);
    expect(outbox.rows[0]).toMatchObject({ status: 'REFUNDED', confirmation_origin: 'AUTOMATIC' });
    workerA.stop();
    workerB.stop();
  });

  it('2. worker antigo tentando atualizar após expiração do lease não sobrescreve worker novo', async () => {
    const { orderId } = await fixture();
    const oldLeaseToken = crypto.randomUUID();
    const outboxRow = (await pool.query<{ id: string }>(`SELECT id FROM refund_outbox WHERE order_id=$1`, [orderId])).rows[0];

    // Worker antigo reivindicou mas o lease expirou; worker novo reivindica e confirma.
    await pool.query(
      `UPDATE refund_outbox
       SET status = 'IN_PROGRESS', locked_by = 'old-worker', lease_token = $2::uuid,
           locked_at = NOW() - INTERVAL '10 minutes', lease_until = NOW() - INTERVAL '5 minutes',
           attempt_count = 1
       WHERE id = $1`,
      [outboxRow.id, oldLeaseToken]
    );

    const newGateway: RefundGateway = {
      refundOrder: vi.fn().mockResolvedValue({ status: 'REFUNDED', reference: 'new-worker-ref' }),
    };
    const newWorker = createRefundOutboxWorker(pool, newGateway, logger, {
      workerId: 'new-worker',
      intervalMs: 60_000,
    });
    expect(await newWorker.runOnce()).toBe(1);

    // Worker antigo tenta confirmar com seu lease_token antigo -> deve ser bloqueado.
    await expect(
      confirmRefundOutboxInPostgres({
        pool,
        entry: {
          id: outboxRow.id,
          order_id: orderId,
          reason: 'P0_3_TEST',
          lease_token: oldLeaseToken,
        },
        reference: 'old-worker-ref',
        workerId: 'old-worker',
      })
    ).resolves.toBe('ALREADY_CONFIRMED');

    const finalOutbox = await pool.query(
      `SELECT status, provider_reference, confirmed_by FROM refund_outbox WHERE order_id=$1`,
      [orderId]
    );
    expect(finalOutbox.rows[0]).toMatchObject({
      status: 'REFUNDED',
      provider_reference: 'new-worker-ref',
      confirmed_by: 'new-worker',
    });
    newWorker.stop();
  });

  it('3. worker novo reivindica registro IN_PROGRESS com lease expirado', async () => {
    const { orderId } = await fixture({
      outboxStatus: 'IN_PROGRESS',
      lockedBy: 'crashed-worker',
      leaseToken: crypto.randomUUID(),
      lockedAtSql: "NOW() - INTERVAL '10 minutes'",
      leaseUntilSql: "NOW() - INTERVAL '2 minutes'",
      attemptCount: 1,
    });

    const gateway: RefundGateway = {
      refundOrder: vi.fn().mockResolvedValue({ status: 'REFUNDED', reference: 'recovered-lease-ref' }),
    };
    const worker = createRefundOutboxWorker(pool, gateway, logger, { workerId: 'recovery-worker', intervalMs: 60_000 });
    expect(await worker.runOnce()).toBe(1);

    const row = await pool.query(`SELECT status, provider_reference, attempt_count FROM refund_outbox WHERE order_id=$1`, [orderId]);
    expect(row.rows[0]).toMatchObject({
      status: 'REFUNDED',
      provider_reference: 'recovered-lease-ref',
      attempt_count: 2,
    });
    worker.stop();
  });

  it('4. dois processos tentando confirmar manualmente o mesmo estorno não duplicam', async () => {
    const { orderId, skuId } = await fixture();
    const beforeQty = (await pool.query(`SELECT quantity FROM sku_inventory WHERE sku_id=$1`, [skuId])).rows[0].quantity;
    const repo = createPostgresCancellationRepository(pool);
    const barrier = createBarrier(2);

    const results = await Promise.allSettled([
      barrier().then(() =>
        confirmManualRefund(repo, logger, {
          orderId,
          requestId: 'p03-dup-1',
          actorId: 'admin-1',
          refundReference: 'manual-dup-1',
          justification: 'Confirmação manual concorrente 1',
        }, {
          refundOrder: vi.fn(),
          getRefundStatus: vi.fn().mockResolvedValue({ status: 'REFUNDED', reference: 'manual-dup-1' }),
        })
      ),
      barrier().then(() =>
        confirmManualRefund(repo, logger, {
          orderId,
          requestId: 'p03-dup-2',
          actorId: 'admin-2',
          refundReference: 'manual-dup-2',
          justification: 'Confirmação manual concorrente 2',
        }, {
          refundOrder: vi.fn(),
          getRefundStatus: vi.fn().mockResolvedValue({ status: 'REFUNDED', reference: 'manual-dup-2' }),
        })
      ),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const afterQty = (await pool.query(`SELECT quantity FROM sku_inventory WHERE sku_id=$1`, [skuId])).rows[0].quantity;
    expect(afterQty).toBe(beforeQty + 1);
  });

  it('5. confirmação manual simultânea com confirmação automática respeita lease ativo e não duplica', async () => {
    const { orderId, skuId } = await fixture();
    const beforeQty = (await pool.query(`SELECT quantity FROM sku_inventory WHERE sku_id=$1`, [skuId])).rows[0].quantity;
    const repo = createPostgresCancellationRepository(pool);

    let releaseGateway!: () => void;
    const gatewayGate = new Promise<void>((resolve) => {
      releaseGateway = resolve;
    });

    const gateway: RefundGateway = {
      refundOrder: vi.fn(async () => {
        await gatewayGate;
        return { status: 'REFUNDED' as const, reference: 'auto-race-ref' };
      }),
    };

    const worker = createRefundOutboxWorker(pool, gateway, logger, { workerId: 'p03-race-auto', intervalMs: 60_000 });
    const workerPromise = worker.runOnce();

    // Aguarda o worker reivindicar o lease ativo (IN_PROGRESS)
    for (let i = 0; i < 40; i += 1) {
      const check = await pool.query(`SELECT status FROM refund_outbox WHERE order_id=$1`, [orderId]);
      if (check.rows[0]?.status === 'IN_PROGRESS') break;
      await new Promise((r) => setTimeout(r, 15));
    }

    await expect(
      confirmManualRefund(repo, logger, {
        orderId,
        requestId: 'p03-manual-during-lease',
        actorId: 'admin-1',
        refundReference: 'manual-during-lease',
        justification: 'Tentativa manual durante lease ativo',
      }, {
        refundOrder: vi.fn(),
        getRefundStatus: vi.fn().mockResolvedValue({ status: 'REFUNDED', reference: 'manual-during-lease' }),
      })
    ).rejects.toMatchObject({ httpStatus: 409, code: 'REFUND_WORKER_LEASE_ACTIVE' });

    releaseGateway();
    await workerPromise;

    const afterQty = (await pool.query(`SELECT quantity FROM sku_inventory WHERE sku_id=$1`, [skuId])).rows[0].quantity;
    expect(afterQty).toBe(beforeQty + 1);
    const outbox = await pool.query(`SELECT status, confirmation_origin FROM refund_outbox WHERE order_id=$1`, [orderId]);
    expect(outbox.rows[0]).toMatchObject({ status: 'REFUNDED', confirmation_origin: 'AUTOMATIC' });
    worker.stop();
  });

  it('6. confirmação automática seguida de confirmação manual repetida é rejeitada com 409 sem duplicidade', async () => {
    const { orderId } = await fixture();
    const gateway: RefundGateway = {
      refundOrder: vi.fn().mockResolvedValue({ status: 'REFUNDED', reference: 'ext-1' }),
    };
    const worker = createRefundOutboxWorker(pool, gateway, logger, { workerId: 'p03-a', intervalMs: 60_000 });
    await worker.runOnce();

    const repo = createPostgresCancellationRepository(pool);
    await expect(
      confirmManualRefund(repo, logger, {
        orderId,
        requestId: 'p03-r1',
        actorId: 'admin-1',
        refundReference: 'ext-manual',
        justification: 'Tentativa manual após confirmação automática',
      }, {
        refundOrder: vi.fn(),
        getRefundStatus: vi.fn().mockResolvedValue({ status: 'REFUNDED', reference: 'ext-1' }),
      })
    ).rejects.toMatchObject({ httpStatus: 409, code: 'REFUND_ALREADY_CONFIRMED' });

    const outbox = await pool.query(`SELECT status, confirmation_origin, provider_reference FROM refund_outbox WHERE order_id=$1`, [orderId]);
    expect(outbox.rows[0]).toMatchObject({
      status: 'REFUNDED',
      confirmation_origin: 'AUTOMATIC',
      provider_reference: 'ext-1',
    });
    worker.stop();
  });

  it('7. confirmação manual seguida da execução do worker é ignorada', async () => {
    const { orderId } = await fixture();
    const repo = createPostgresCancellationRepository(pool);
    await confirmManualRefund(repo, logger, {
      orderId,
      requestId: 'p03-r2',
      actorId: 'admin-2',
      refundReference: 'manual-2',
      justification: 'Estorno efetuado manualmente no portal MP',
    }, {
      refundOrder: vi.fn(),
      getRefundStatus: vi.fn().mockResolvedValue({ status: 'REFUNDED', reference: 'manual-2' }),
    });
    const gateway: RefundGateway = {
      refundOrder: vi.fn().mockResolvedValue({ status: 'REFUNDED', reference: 'automatic-2' }),
    };
    const worker = createRefundOutboxWorker(pool, gateway, logger, { workerId: 'p03-b', intervalMs: 60_000 });
    expect(await worker.runOnce()).toBe(0);
    expect(gateway.refundOrder).not.toHaveBeenCalled();
    worker.stop();
  });

  it('8. limite máximo de tentativas transiciona para EXHAUSTED e bloqueia reivindicação', async () => {
    const { orderId } = await fixture({ attemptCount: 11 });
    const gateway: RefundGateway = {
      refundOrder: vi.fn().mockRejectedValue(new Error('UPSTREAM_TIMEOUT')),
    };
    const worker = createRefundOutboxWorker(pool, gateway, logger, {
      workerId: 'p03-limit',
      maxAttempts: 12,
      intervalMs: 60_000,
    });
    expect(await worker.runOnce()).toBe(1);
    const row = await pool.query(`SELECT status, terminal_reason, terminal_at FROM refund_outbox WHERE order_id=$1`, [orderId]);
    expect(row.rows[0]).toMatchObject({ status: 'EXHAUSTED', terminal_reason: 'MAX_ATTEMPTS_EXHAUSTED' });
    expect(row.rows[0].terminal_at).not.toBeNull();

    // Segunda execução não deve reivindicar registro EXHAUSTED
    expect(await worker.runOnce()).toBe(0);
    expect(gateway.refundOrder).toHaveBeenCalledTimes(1);
    worker.stop();
  });

  it('9. registro REJECTED definitivo é marcado como terminal e não sofre retry automático', async () => {
    const { orderId } = await fixture();
    const gateway: RefundGateway = {
      refundOrder: vi.fn().mockResolvedValue({ status: 'REJECTED', reference: 'mp-rej-1' }),
      getRefundStatus: vi.fn().mockResolvedValue({ status: 'REJECTED', reference: 'mp-rej-1' }),
    };
    const worker = createRefundOutboxWorker(pool, gateway, logger, { workerId: 'p03-rej', intervalMs: 60_000 });
    expect(await worker.runOnce()).toBe(1);

    const row = await pool.query(`SELECT status, terminal_reason, terminal_at FROM refund_outbox WHERE order_id=$1`, [orderId]);
    expect(row.rows[0]).toMatchObject({ status: 'REJECTED', terminal_reason: 'PROVIDER_REJECTED' });
    expect(row.rows[0].terminal_at).not.toBeNull();

    expect(await worker.runOnce()).toBe(0);
    expect(gateway.refundOrder).toHaveBeenCalledTimes(1);
    worker.stop();
  });

  it('10. reprocessamento administrativo autorizado via rota HTTP com RBAC e auditoria', async () => {
    const { orderId } = await fixture({
      outboxStatus: 'EXHAUSTED',
      attemptCount: 12,
      terminalAtSql: 'NOW()',
      terminalReason: 'MAX_ATTEMPTS_EXHAUSTED',
    });

    const app = express();
    app.use(express.json());
    app.use((req: CancellationRequest, _res, next) => {
      req.user = { id: 'admin-reproc-1', role: 'admin' };
      next();
    });
    app.use(
      createOrderCancellationRouter({
        repo: createPostgresCancellationRepository(pool),
        gateway: {
          refundOrder: vi.fn(),
          getRefundStatus: vi.fn().mockResolvedValue({ status: 'UNKNOWN', reference: null }),
        },
        logger,
        pool,
      })
    );

    const server = app.listen(0);
    const port = (server.address() as { port: number }).port;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/orders/${orderId}/refund/reprocess`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'Falha transitória corrigida após verificação com adquirente' }),
      });
      const json = await res.json();
      expect(res.status).toBe(200);
      expect(json).toMatchObject({
        reprocessed: true,
        orderId,
        previousStatus: 'EXHAUSTED',
        currentStatus: 'PENDING',
      });

      const outbox = await pool.query(
        `SELECT status, attempt_count, reprocess_authorized_by, reprocess_reason, terminal_at FROM refund_outbox WHERE order_id=$1`,
        [orderId]
      );
      expect(outbox.rows[0]).toMatchObject({
        status: 'PENDING',
        attempt_count: 0,
        reprocess_authorized_by: 'admin-reproc-1',
        reprocess_reason: 'Falha transitória corrigida após verificação com adquirente',
        terminal_at: null,
      });

      const audit = await pool.query(
        `SELECT event_type, actor_id FROM audit_logs WHERE order_id=$1 AND event_type='REFUND_REPROCESS_AUTHORIZED'`,
        [orderId]
      );
      expect(audit.rows).toHaveLength(1);
      expect(audit.rows[0].actor_id).toBe('admin-reproc-1');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('11. reprocessamento não autorizado retorna 401/403 sem alterar o outbox', async () => {
    const { orderId } = await fixture({
      outboxStatus: 'REJECTED',
      terminalAtSql: 'NOW()',
      terminalReason: 'PROVIDER_REJECTED',
    });

    const app = express();
    app.use(express.json());
    app.use((req: CancellationRequest, _res, next) => {
      const role = req.header('x-test-role');
      if (role) req.user = { id: 'user-1', role: role as 'cliente' | 'atendente' | 'admin' };
      next();
    });
    app.use(
      createOrderCancellationRouter({
        repo: createPostgresCancellationRepository(pool),
        gateway: { refundOrder: vi.fn() },
        logger,
        pool,
      })
    );

    const server = app.listen(0);
    const port = (server.address() as { port: number }).port;
    try {
      const unauth = await fetch(`http://127.0.0.1:${port}/orders/${orderId}/refund/reprocess`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'Tentativa sem autenticação' }),
      });
      expect(unauth.status).toBe(401);

      const forbidden = await fetch(`http://127.0.0.1:${port}/orders/${orderId}/refund/reprocess`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-role': 'atendente' },
        body: JSON.stringify({ reason: 'Tentativa como atendente' }),
      });
      expect(forbidden.status).toBe(403);

      const row = await pool.query(`SELECT status FROM refund_outbox WHERE order_id=$1`, [orderId]);
      expect(row.rows[0].status).toBe('REJECTED');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('12. pedido cancelado com dois Pix: duplicado 503 volta sem consultar o intent quitante', async () => {
    const { orderId, skuId } = await fixture({
      orderStatus: 'Cancelado',
      paymentStatus: 'REFUND_PENDING',
      refundStatus: 'PENDING',
    });
    const beforeQty = (await pool.query(
      `SELECT quantity FROM sku_inventory WHERE sku_id=$1`,
      [skuId]
    )).rows[0].quantity;

    const settledIntentId = crypto.randomUUID();
    const duplicateIntentId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO payment_intents (
         payment_intent_id, order_id, method, amount_cents, installments, status, expires_at
       ) VALUES
         ($1::uuid, $2::uuid, 'PIX', 5000, 1, 'PAID', NULL),
         ($3::uuid, $2::uuid, 'PIX', 5000, 1, 'PAID', NULL)`,
      [settledIntentId, orderId, duplicateIntentId]
    );
    await pool.query(
      `UPDATE orders SET settled_payment_intent_id = $2::uuid
       WHERE order_id = $1::uuid`,
      [orderId, settledIntentId]
    );
    await pool.query(
      `UPDATE refund_outbox
       SET reason = 'LATE_PAYMENT_DUPLICATE',
           payment_intent_id = $2::uuid,
           status = 'FAILED',
           provider_result = 'PENDING',
           next_attempt_at = NOW(),
           attempt_count = 1,
           terminal_at = NULL
       WHERE order_id = $1::uuid`,
      [orderId, duplicateIntentId]
    );
    await pool.query(
      `INSERT INTO refund_outbox (
         order_id, amount_cents, reason, status, idempotency_key,
         payment_intent_id, provider_reference, terminal_at
       ) VALUES (
         $1::uuid, 5000, 'CUSTOMER_REQUESTED_CANCELLATION', 'REFUNDED',
         $2, $3::uuid, $4, NOW()
       )`,
      [
        orderId,
        `settled-refund-${settledIntentId}`,
        settledIntentId,
        `settled-refund-${settledIntentId}`,
      ]
    );

    const duplicatePosts: Array<string | null | undefined> = [];
    const statusQueries: Array<string | null> = [];
    let duplicatePostCount = 0;
    const gateway: RefundGateway = {
      refundOrder: vi.fn(async ({ paymentIntentId }) => {
        duplicatePosts.push(paymentIntentId);
        duplicatePostCount += 1;
        if (duplicatePostCount === 1) {
          throw new Error('503');
        }
        return {
          status: 'REFUNDED' as const,
          reference: `duplicate-refund-${duplicateIntentId}`,
        };
      }),
      getRefundStatus: vi.fn(async ({ paymentIntentId }) => {
        statusQueries.push(paymentIntentId);
        return { status: 'UNKNOWN' as const, reference: null };
      }),
    };

    const worker = createRefundOutboxWorker(pool, gateway, logger, {
      workerId: 'duplicate-503-worker',
      intervalMs: 60_000,
      maxAttempts: 3,
    });
    await worker.runOnce();
    worker.stop();

    expect(duplicatePostCount).toBe(2);
    expect(duplicatePosts).toEqual([duplicateIntentId, duplicateIntentId]);
    expect(statusQueries).toEqual([duplicateIntentId]);
    expect(statusQueries).not.toContain(settledIntentId);

    const finalOutbox = await pool.query(
      `SELECT status, payment_intent_id, provider_reference
       FROM refund_outbox
       WHERE order_id=$1 AND payment_intent_id=$2::uuid`,
      [orderId, duplicateIntentId]
    );
    expect(finalOutbox.rows[0]).toMatchObject({
      status: 'REFUNDED',
      payment_intent_id: duplicateIntentId,
      provider_reference: `duplicate-refund-${duplicateIntentId}`,
    });

    const finalOrder = await pool.query(
      `SELECT status, refund_status FROM orders WHERE order_id=$1`,
      [orderId]
    );
    expect(finalOrder.rows[0]).toEqual({
      status: 'Cancelado',
      refund_status: 'REFUNDED',
    });

    const afterQty = (await pool.query(
      `SELECT quantity FROM sku_inventory WHERE sku_id=$1`,
      [skuId]
    )).rows[0].quantity;
    expect(afterQty).toBe(beforeQty);
  });

  it('13. recuperação após reinicialização do worker com registro IN_PROGRESS abandonado', async () => {
    const { orderId } = await fixture({
      outboxStatus: 'IN_PROGRESS',
      lockedBy: 'dead-process',
      leaseToken: crypto.randomUUID(),
      lockedAtSql: "NOW() - INTERVAL '15 minutes'",
      leaseUntilSql: "NOW() - INTERVAL '10 minutes'",
    });

    const gateway: RefundGateway = {
      refundOrder: vi.fn().mockResolvedValue({ status: 'REFUNDED', reference: 'restart-ok-1' }),
    };
    const worker = createRefundOutboxWorker(pool, gateway, logger, { workerId: 'restarted-worker', intervalMs: 60_000 });
    expect(await worker.runOnce()).toBe(1);

    const outbox = await pool.query(`SELECT status, provider_reference FROM refund_outbox WHERE order_id=$1`, [orderId]);
    expect(outbox.rows[0]).toMatchObject({ status: 'REFUNDED', provider_reference: 'restart-ok-1' });
    worker.stop();
  });

  it('14. timeout com resultado financeiro UNKNOWN mantém recuperável e reconcilia depois', async () => {
    const { orderId } = await fixture();
    const gateway1: RefundGateway = {
      refundOrder: vi.fn().mockRejectedValue(new Error('ETIMEDOUT')),
      getRefundStatus: vi.fn().mockResolvedValue({ status: 'UNKNOWN', reference: null }),
    };
    const worker1 = createRefundOutboxWorker(pool, gateway1, logger, { workerId: 'timeout-w1', intervalMs: 60_000 });
    await worker1.runOnce();
    worker1.stop();

    const mid = await pool.query(`SELECT status, provider_result, terminal_at FROM refund_outbox WHERE order_id=$1`, [orderId]);
    expect(mid.rows[0]).toMatchObject({ status: 'FAILED', provider_result: 'UNKNOWN', terminal_at: null });

    await pool.query(`UPDATE refund_outbox SET next_attempt_at = NOW() WHERE order_id=$1`, [orderId]);
    const gateway2: RefundGateway = {
      refundOrder: vi.fn(),
      getRefundStatus: vi.fn().mockResolvedValue({ status: 'REFUNDED', reference: 'mp-found-on-reconcile' }),
    };
    const worker2 = createRefundOutboxWorker(pool, gateway2, logger, { workerId: 'timeout-w2', intervalMs: 60_000 });
    await worker2.runOnce();
    worker2.stop();

    expect(gateway2.refundOrder).not.toHaveBeenCalled();
    const final = await pool.query(`SELECT status, provider_reference FROM refund_outbox WHERE order_id=$1`, [orderId]);
    expect(final.rows[0]).toMatchObject({ status: 'REFUNDED', provider_reference: 'mp-found-on-reconcile' });
  });

  it('15. referência externa é persistida enquanto o estorno permanece PENDING', async () => {
    const { orderId } = await fixture();
    const gateway: RefundGateway = {
      refundOrder: vi.fn().mockResolvedValue({ status: 'PENDING', reference: 'pending-p03-ref' }),
    };
    const worker = createRefundOutboxWorker(pool, gateway, logger, { workerId: 'p03-pending', intervalMs: 60_000 });
    await worker.runOnce();
    const row = await pool.query(`SELECT status, provider_reference, provider_result FROM refund_outbox WHERE order_id=$1`, [orderId]);
    expect(row.rows[0]).toMatchObject({
      status: 'FAILED',
      provider_reference: 'pending-p03-ref',
      provider_result: 'PENDING',
    });
    worker.stop();
  });

  it('16. dupla reposição de estoque é fisicamente bloqueada mesmo sob chamadas repetidas', async () => {
    const { orderId, skuId } = await fixture();
    const before = (await pool.query(`SELECT quantity FROM sku_inventory WHERE sku_id=$1`, [skuId])).rows[0].quantity;
    const repo = createPostgresCancellationRepository(pool);

    await repo.withTransaction(async (client) => {
      await repo.restoreInventoryItems(client, [{ sku_id: String(skuId), quantity: 1 }], {
        type: 'MANUAL_REFUND',
        id: `manual-refund-${orderId}`,
        orderId,
      });
      await repo.restoreInventoryItems(client, [{ sku_id: String(skuId), quantity: 1 }], {
        type: 'AUTOMATIC_REFUND',
        id: crypto.randomUUID(),
        orderId,
      });
    });

    const after = (await pool.query(`SELECT quantity FROM sku_inventory WHERE sku_id=$1`, [skuId])).rows[0].quantity;
    const movements = await pool.query(
      `SELECT COUNT(*)::int AS count FROM inventory_movements WHERE order_id=$1 AND sku_id=$2`,
      [orderId, skuId]
    );
    expect(after).toBe(before + 1);
    expect(movements.rows[0].count).toBe(1);
  });

  it('17. erro de banco durante confirmação do Outbox faz ROLLBACK integral sem atualizar estoque ou pedido', async () => {
    const { orderId, skuId } = await fixture({ orderStatus: 'Entregue' });
    const before = (await pool.query(`SELECT quantity FROM sku_inventory WHERE sku_id=$1`, [skuId])).rows[0].quantity;
    const gateway: RefundGateway = {
      refundOrder: vi.fn().mockResolvedValue({ status: 'REFUNDED', reference: 'blocked-order' }),
    };
    const worker = createRefundOutboxWorker(pool, gateway, logger, { workerId: 'p03-blocked', intervalMs: 60_000, maxAttempts: 2 });
    await worker.runOnce();
    const after = (await pool.query(`SELECT quantity FROM sku_inventory WHERE sku_id=$1`, [skuId])).rows[0].quantity;
    const outbox = await pool.query(`SELECT status FROM refund_outbox WHERE order_id=$1`, [orderId]);
    expect(after).toBe(before);
    expect(outbox.rows[0].status).not.toBe('REFUNDED');
    worker.stop();
  });

  it('18. encerramento correto das transações sem conexões idle in transaction após conflito/retorno antecipado', async () => {
    const { orderId } = await fixture({
      orderStatus: 'Cancelado',
      paymentStatus: 'REFUNDED',
      outboxStatus: 'REFUNDED',
      providerReference: 'already-done-tx',
    });
    const outboxRow = (await pool.query<{ id: string }>(`SELECT id FROM refund_outbox WHERE order_id=$1`, [orderId])).rows[0];

    // Retorno antecipado quando já está REFUNDED
    await expect(
      confirmRefundOutboxInPostgres({
        pool,
        entry: { id: outboxRow.id, order_id: orderId, reason: 'P0_3_TEST', lease_token: null },
        reference: 'already-done-tx',
        workerId: 'tx-check',
      })
    ).resolves.toBe('ALREADY_CONFIRMED');

    // Conflito quando lock não pertence ao worker
    await expect(
      confirmRefundOutboxInPostgres({
        pool,
        entry: { id: outboxRow.id, order_id: orderId, reason: 'P0_3_TEST', lease_token: crypto.randomUUID() },
        reference: 'x',
        workerId: 'tx-check',
      })
    ).resolves.toBe('ALREADY_CONFIRMED');

    const idleInTx = await pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count
       FROM pg_stat_activity
       WHERE datname = current_database()
         AND state = 'idle in transaction'
         AND pid <> pg_backend_pid()`
    );
    expect(idleInTx.rows[0].count).toBe(0);
  });

  it('19. recuperação de registros IN_PROGRESS abandonados que já atingiram o limite de tentativas para EXHAUSTED', async () => {
    const { orderId } = await fixture({
      outboxStatus: 'IN_PROGRESS',
      attemptCount: 12,
      lockedBy: 'dead-worker-max',
      leaseToken: crypto.randomUUID(),
      lockedAtSql: "NOW() - INTERVAL '10 minutes'",
      leaseUntilSql: "NOW() - INTERVAL '5 minutes'",
    });

    const gateway: RefundGateway = { refundOrder: vi.fn() };
    const worker = createRefundOutboxWorker(pool, gateway, logger, {
      workerId: 'cleanup-worker',
      maxAttempts: 12,
      intervalMs: 60_000,
    });
    expect(await worker.runOnce()).toBe(0);
    expect(gateway.refundOrder).not.toHaveBeenCalled();

    const row = await pool.query(`SELECT status, terminal_reason, terminal_at FROM refund_outbox WHERE order_id=$1`, [orderId]);
    expect(row.rows[0]).toMatchObject({ status: 'EXHAUSTED', terminal_reason: 'MAX_ATTEMPTS_EXHAUSTED' });
    expect(row.rows[0].terminal_at).not.toBeNull();
    worker.stop();
  });

  it('20. ausência de deadlock em operações concorrentes de confirmação manual e automática', async () => {
    const fixtures = await Promise.all([fixture(), fixture(), fixture(), fixture()]);
    const repo = createPostgresCancellationRepository(pool);
    const gateway: RefundGateway = {
      refundOrder: vi.fn(async ({ orderId }) => ({
        status: 'REFUNDED' as const,
        reference: `no-deadlock-${orderId}`,
      })),
    };

    const workerA = createRefundOutboxWorker(pool, gateway, logger, { workerId: 'dl-w1', intervalMs: 60_000 });
    const workerB = createRefundOutboxWorker(pool, gateway, logger, { workerId: 'dl-w2', intervalMs: 60_000 });

    const ops = [
      workerA.runOnce(),
      workerB.runOnce(),
      ...fixtures.map(({ orderId }, idx) =>
        confirmManualRefund(repo, logger, {
          orderId,
          requestId: `dl-manual-${idx}`,
          actorId: 'admin-dl',
          refundReference: `manual-dl-${idx}`,
          justification: 'Teste concorrente de ausência de deadlock',
        }, {
          refundOrder: vi.fn(),
          getRefundStatus: vi.fn().mockResolvedValue({ status: 'REFUNDED', reference: `manual-dl-${idx}` }),
        }).catch((err) => {
          if (err instanceof CancellationError) return err.code;
          throw err;
        })
      ),
    ];

    await expect(Promise.all(ops)).resolves.toBeDefined();

    for (const { orderId, skuId } of fixtures) {
      const outbox = await pool.query(`SELECT status FROM refund_outbox WHERE order_id=$1`, [orderId]);
      expect(outbox.rows[0].status).toBe('REFUNDED');
      const movements = await pool.query(
        `SELECT COUNT(*)::int AS count FROM inventory_movements WHERE order_id=$1 AND sku_id=$2`,
        [orderId, skuId]
      );
      expect(movements.rows[0].count).toBe(1);
    }

    workerA.stop();
    workerB.stop();
  });
});
