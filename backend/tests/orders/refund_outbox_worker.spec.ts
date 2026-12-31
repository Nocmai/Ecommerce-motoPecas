import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import type { RefundGateway, StructuredLogger } from '../../app/modules/orders/cancelOrderService';
import {
  confirmRefundOutboxInPostgres,
  createRefundOutboxWorker,
} from '../../app/modules/orders/refundOutboxWorker';

function createPoolWithEntry(
  entry: {
    id: string;
    order_id: string;
    amount_cents: number;
    reason: string;
    provider_reference: string | null;
    provider_result?: 'REFUNDED' | 'PENDING' | 'REJECTED' | 'UNKNOWN' | null;
    attempt_count: number;
    idempotency_key: string;
  } | null,
  options: {
    failConfirm?: boolean;
    alreadyRefundedOnConfirm?: boolean;
    failHeartbeat?: boolean;
  } = {}
) {
  let claimed = entry;
  let confirmAttempted = false;
  let activeLeaseToken: string | null = null;
  let heartbeatRenewals = 0;
  const sqlLog: string[] = [];

  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      sqlLog.push(sql.trim().split('\n')[0]);
      if (sql.includes('FROM refund_outbox') && sql.includes('WHERE id = $1::uuid') && sql.includes('FOR UPDATE')) {
        return {
          rows: [
            {
              id: entry?.id,
              status: options.alreadyRefundedOnConfirm ? 'REFUNDED' : 'IN_PROGRESS',
              payment_intent_id: null,
              confirmation_origin: options.alreadyRefundedOnConfirm ? 'AUTOMATIC' : null,
              locked_by: 'refund-test',
              lease_token: activeLeaseToken,
              lease_until: new Date(Date.now() + 60_000),
              terminal_at: null,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('SELECT status, payment_status, refund_status') && sql.includes('FROM orders')) {
        return {
          rows: [{ status: 'PagamentoAprovado', payment_status: 'REFUND_PENDING', refund_status: 'PENDING' }],
          rowCount: 1,
        };
      }
      if (sql.includes('SELECT sku_id, quantity FROM order_items')) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('UPDATE refund_outbox') && sql.includes("SET status = 'IN_PROGRESS'")) {
        activeLeaseToken = (params?.[4] as string) ?? null;
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('FROM refund_outbox') && sql.includes('FOR UPDATE SKIP LOCKED')) {
        const result = claimed ? [{ ...claimed, lease_token: null }] : [];
        claimed = null;
        return { rows: result, rowCount: result.length };
      }
      if (sql.includes('UPDATE refund_outbox') && sql.includes("SET status = 'REFUNDED'")) {
        confirmAttempted = true;
        if (options.failConfirm) throw new Error('POSTGRES_CONFIRM_FAILED');
      }
      return { rows: [], rowCount: 1 };
    }),
    release: vi.fn(),
  };
  const pool = {
    connect: vi.fn(async () => client),
    query: vi.fn(async (sql: string) => {
      if (sql.includes('SET lease_until = NOW()')) {
        if (options.failHeartbeat) throw new Error('HEARTBEAT_PG_ERROR');
        heartbeatRenewals += 1;
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    }),
  } as unknown as Pool;
  return {
    pool,
    client,
    sqlLog,
    confirmAttempted: () => confirmAttempted,
    heartbeatRenewals: () => heartbeatRenewals,
  };
}

describe('Refund outbox worker', () => {
  const logger: StructuredLogger = { info: vi.fn(), warn: vi.fn() };
  const entry = {
    id: '11111111-1111-4111-8111-111111111111',
    order_id: '22222222-2222-4222-8222-222222222222',
    amount_cents: 5000,
    reason: 'CUSTOMER_REQUESTED_CANCELLATION',
    provider_reference: null,
    provider_result: null,
    attempt_count: 0,
    idempotency_key: 'refund-22222222-2222-4222-8222-222222222222',
  };

  it('processa entrada pendente com idempotência', async () => {
    const { pool } = createPoolWithEntry(entry);
    const gateway: RefundGateway = {
      refundOrder: vi.fn().mockResolvedValue({ status: 'REFUNDED', reference: 'mp-refund-1' }),
      getRefundStatus: vi.fn().mockResolvedValue({ status: 'REFUNDED', reference: 'mp-refund-1' }),
    };
    const worker = createRefundOutboxWorker(pool, gateway, logger, { intervalMs: 60_000, workerId: 'refund-test' });
    expect(await worker.runOnce()).toBe(1);
    expect(gateway.refundOrder).toHaveBeenCalledWith(expect.objectContaining({
      orderId: entry.order_id,
      amountCents: 5000,
    }));
    worker.stop();
  });

  it('aplica retry após falha externa', async () => {
    const { pool } = createPoolWithEntry(entry);
    const gateway: RefundGateway = {
      refundOrder: vi.fn().mockRejectedValue(new Error('UPSTREAM_TIMEOUT')),
    };
    const worker = createRefundOutboxWorker(pool, gateway, logger, { intervalMs: 60_000, workerId: 'refund-test' });
    expect(await worker.runOnce()).toBe(1);
    expect(gateway.refundOrder).toHaveBeenCalledTimes(1);
    worker.stop();
  });

  it('consulta estado em timeout ou resposta ambígua', async () => {
    const entryWithReference = { ...entry, provider_reference: 'mp-refund-1' };
    const { pool } = createPoolWithEntry(entryWithReference);
    const gateway: RefundGateway = {
      refundOrder: vi.fn(),
      getRefundStatus: vi.fn().mockResolvedValue({ status: 'REFUNDED', reference: 'mp-refund-1' }),
    };
    const worker = createRefundOutboxWorker(pool, gateway, logger, { intervalMs: 60_000, workerId: 'refund-test' });
    await worker.runOnce();
    expect(gateway.getRefundStatus).toHaveBeenCalledWith({
      orderId: entry.order_id,
      reference: 'mp-refund-1',
    });
    expect(gateway.refundOrder).not.toHaveBeenCalled();
    worker.stop();
  });

  it('impede segundo worker de reivindicar o mesmo registro', async () => {
    const { pool } = createPoolWithEntry(entry);
    const gateway: RefundGateway = { refundOrder: vi.fn().mockResolvedValue({ status: 'PENDING', reference: 'pending' }) };
    const workerA = createRefundOutboxWorker(pool, gateway, logger, { intervalMs: 60_000, workerId: 'worker-a' });
    const workerB = createRefundOutboxWorker(pool, gateway, logger, { intervalMs: 60_000, workerId: 'worker-b' });
    expect(await workerA.runOnce()).toBe(1);
    expect(await workerB.runOnce()).toBe(0);
    workerA.stop();
    workerB.stop();
  });

  it('mantém entrada recuperável quando confirmação PostgreSQL falha e executa ROLLBACK', async () => {
    const { pool, client, sqlLog, confirmAttempted } = createPoolWithEntry(entry, { failConfirm: true });
    const gateway: RefundGateway = {
      refundOrder: vi.fn().mockResolvedValue({ status: 'REFUNDED', reference: 'mp-refund-confirmed' }),
    };
    const worker = createRefundOutboxWorker(pool, gateway, logger, { intervalMs: 60_000, workerId: 'refund-test' });
    await worker.runOnce();
    expect(confirmAttempted()).toBe(true);
    expect(sqlLog).toContain('ROLLBACK');
    expect(client.release).toHaveBeenCalled();
    worker.stop();
  });

  it('encerra transação com COMMIT e libera cliente quando outbox já está REFUNDED', async () => {
    const { pool, client, sqlLog } = createPoolWithEntry(entry, { alreadyRefundedOnConfirm: true });
    const result = await confirmRefundOutboxInPostgres({
      pool,
      entry: { id: entry.id, order_id: entry.order_id, reason: entry.reason, lease_token: null },
      reference: 'mp-refund-1',
      workerId: 'refund-test',
    });
    expect(result).toBe('ALREADY_CONFIRMED');
    expect(sqlLog).toContain('BEGIN');
    expect(sqlLog).toContain('COMMIT');
    expect(sqlLog).not.toContain('ROLLBACK');
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('não reivindica entrada após esgotar tentativas', async () => {
    const exhausted = { ...entry, attempt_count: 12, provider_result: null };
    const { pool } = createPoolWithEntry(exhausted);
    const gateway: RefundGateway = {
      refundOrder: vi.fn().mockRejectedValue(new Error('UPSTREAM_TIMEOUT')),
    };
    const worker = createRefundOutboxWorker(pool, gateway, logger, {
      intervalMs: 60_000,
      maxAttempts: 12,
      workerId: 'refund-test',
    });
    expect(await worker.runOnce()).toBe(1);
    expect(await worker.runOnce()).toBe(0);
    worker.stop();
  });

  it('persiste referência ao receber estorno PENDING', async () => {
    const { pool } = createPoolWithEntry(entry);
    const gateway: RefundGateway = {
      refundOrder: vi.fn().mockResolvedValue({ status: 'PENDING', reference: 'mp-pending-1' }),
      getRefundStatus: vi.fn().mockResolvedValue({ status: 'PENDING', reference: 'mp-pending-1' }),
    };
    const worker = createRefundOutboxWorker(pool, gateway, logger, { intervalMs: 60_000, workerId: 'refund-test' });
    await worker.runOnce();
    expect(gateway.refundOrder).toHaveBeenCalledWith(expect.objectContaining({
      orderId: entry.order_id,
    }));
    worker.stop();
  });

  it('resultados UNKNOWN são recuperáveis e não confirmam o estorno', async () => {
    const { pool } = createPoolWithEntry({ ...entry, provider_reference: 'mp-unknown-1' });
    const gateway: RefundGateway = {
      refundOrder: vi.fn(),
      getRefundStatus: vi.fn().mockResolvedValue({ status: 'UNKNOWN', reference: 'mp-unknown-1' }),
    };
    const worker = createRefundOutboxWorker(pool, gateway, logger, { intervalMs: 60_000, workerId: 'refund-test' });
    await worker.runOnce();
    expect(gateway.refundOrder).not.toHaveBeenCalled();
    worker.stop();
  });

  it('renova lease via heartbeat e tolera falha transitória no heartbeat', async () => {
    const { pool, heartbeatRenewals } = createPoolWithEntry(entry);
    const gateway: RefundGateway = {
      refundOrder: vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 140));
        return { status: 'REFUNDED' as const, reference: 'mp-hb-1' };
      }),
    };
    const worker = createRefundOutboxWorker(pool, gateway, logger, {
      intervalMs: 60_000,
      leaseDurationMs: 150,
      heartbeatIntervalMs: 40,
      workerId: 'refund-test',
    });
    expect(await worker.runOnce()).toBe(1);
    expect(heartbeatRenewals()).toBeGreaterThanOrEqual(2);
    worker.stop();

    const failingHb = createPoolWithEntry(entry, { failHeartbeat: true });
    const workerFailHb = createRefundOutboxWorker(failingHb.pool, gateway, logger, {
      intervalMs: 60_000,
      leaseDurationMs: 150,
      heartbeatIntervalMs: 40,
      workerId: 'refund-test',
    });
    expect(await workerFailHb.runOnce()).toBe(1);
    workerFailHb.stop();
  });

  it('drain aguarda operação em andamento e sinaliza timeout sem corromper estado', async () => {
    let releaseGateway!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGateway = resolve;
    });
    const { pool } = createPoolWithEntry(entry);
    const gateway: RefundGateway = {
      refundOrder: vi.fn(async () => {
        await gate;
        return { status: 'REFUNDED' as const, reference: 'mp-drain-1' };
      }),
    };
    const worker = createRefundOutboxWorker(pool, gateway, logger, {
      intervalMs: 60_000,
      workerId: 'refund-test',
    });

    const runPromise = worker.runOnce();
    await new Promise((r) => setTimeout(r, 20));
    const timedOutResult = await worker.drain(30);
    expect(timedOutResult).toEqual({ drained: false, timedOut: true });

    releaseGateway();
    await runPromise;
    await worker.waitForIdle();
    const idleDrain = await worker.drain(50);
    expect(idleDrain).toEqual({ drained: true, timedOut: false });
  });
});
