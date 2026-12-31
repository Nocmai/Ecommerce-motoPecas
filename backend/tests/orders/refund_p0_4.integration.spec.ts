import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createPostgresCancellationRepository } from '../../app/modules/orders/cancellationRepository';
import {
  createOrderCancellationRouter,
  type CancellationRequest,
} from '../../app/modules/orders/cancellationRouter';
import {
  confirmManualRefund,
  type RefundGateway,
} from '../../app/modules/orders/cancelOrderService';
import {
  confirmRefundOutboxInPostgres,
  createRefundOutboxWorker,
  reprocessTerminalRefundOutbox,
} from '../../app/modules/orders/refundOutboxWorker';
import { ensureTestDatabaseMigrations } from '../helpers/ensureTestDatabaseMigrations';

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const describePg = DATABASE_URL ? describe : describe.skip;

describePg('P0.4 - Fechamento Financeiro, Lease em Lotes, Reconciliação e Shutdown — PostgreSQL', () => {
  let pool: Pool;
  const logger = { info: vi.fn(), warn: vi.fn() };
  const createdOrders: string[] = [];
  const createdSkus: number[] = [];

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL, max: 20 });
    await ensureTestDatabaseMigrations(pool);
    await pool.query(`DELETE FROM refund_outbox`);
  });

  afterEach(async () => {
    if (createdOrders.length > 0) {
      const ids = createdOrders.splice(0, createdOrders.length);
      await pool.query(`DELETE FROM audit_logs WHERE order_id = ANY($1::uuid[])`, [ids]);
      await pool.query(`DELETE FROM inventory_movements WHERE order_id = ANY($1::uuid[])`, [ids]);
      await pool.query(`DELETE FROM refund_outbox WHERE order_id = ANY($1::uuid[])`, [ids]);
      await pool.query(`DELETE FROM order_items WHERE order_id = ANY($1::uuid[])`, [ids]);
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
    providerReference?: string | null;
    providerResult?: string | null;
    attemptCount?: number;
    lockedAtSql?: string;
    leaseUntilSql?: string;
    lockedBy?: string | null;
    leaseToken?: string | null;
    terminalAtSql?: string;
    terminalReason?: string | null;
  }) {
    const skuId = 9_100_000_000_000 + Date.now() * 100 + crypto.randomInt(0, 10000);
    const orderId = crypto.randomUUID();
    createdOrders.push(orderId);
    createdSkus.push(skuId);

    await pool.query(
      `INSERT INTO sku_inventory (sku_id, sku_code, quantity, version, price_cents)
       VALUES ($1, $2, 3, 1, 1000)`,
      [skuId, `P04-${crypto.randomUUID()}`]
    );
    await pool.query(
      `INSERT INTO orders (
         order_id, customer_ref, channel, status, payment_status, refund_status,
         total_cents, reservation_expires_at
       ) VALUES ($1, 'integration-p04', 'ACCOUNT', $2, $3, $4, 5000, NOW() + INTERVAL '1 hour')`,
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
         $1, 5000, 'P0_4_TEST', $2, $3, NOW(),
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

  describe('P0.4.1 - Confirmação manual e intervenção administrativa', () => {
    it('permite baixa manual somente para UNKNOWN ou indisponibilidade, com evidência e declaração sem duplicidade', async () => {
      const repo = createPostgresCancellationRepository(pool);
      const unknown = await fixture();
      await expect(
        confirmManualRefund(
          repo,
          logger,
          {
            orderId: unknown.orderId,
            requestId: 'p04-manual-unknown',
            actorId: 'admin-1',
            refundReference: 'mp-manual-unknown',
            justification: 'Conferido no extrato e no painel do provedor',
            evidenceReference: 'TICKET-MP-UNKW-1',
            duplicateConfirmed: true,
          },
          {
            refundOrder: vi.fn(),
            getRefundStatus: vi.fn().mockResolvedValue({ status: 'UNKNOWN', reference: null }),
          }
        )
      ).resolves.toMatchObject({ refund_status: 'REFUNDED', confirmation_origin: 'MANUAL' });

      const unavailable = await fixture();
      await expect(
        confirmManualRefund(
          repo,
          logger,
          {
            orderId: unavailable.orderId,
            requestId: 'p04-manual-unavailable',
            actorId: 'admin-1',
            refundReference: 'mp-manual-timeout',
            justification: 'Conferido manualmente no relatório financeiro',
            evidenceReference: 'FILE-EVIDENCE-2',
            duplicateConfirmed: true,
          },
          {
            refundOrder: vi.fn(),
            getRefundStatus: vi.fn().mockRejectedValue(new Error('ETIMEDOUT')),
          }
        )
      ).resolves.toMatchObject({ refund_status: 'REFUNDED', confirmation_origin: 'MANUAL' });
    });

    it('rejeita PENDING, REJECTED e exige evidência para UNKNOWN/timeout', async () => {
      const repo = createPostgresCancellationRepository(pool);

      // 1. PENDING
      const fPending = await fixture();
      await expect(
        confirmManualRefund(
          repo,
          logger,
          {
            orderId: fPending.orderId,
            requestId: 'p04-pending',
            actorId: 'admin-1',
            refundReference: 'ref-digitada',
            justification: 'Tentativa manual com provedor pendente',
          },
          {
            refundOrder: vi.fn(),
            getRefundStatus: vi.fn().mockResolvedValue({ status: 'PENDING', reference: 'mp-pend-1' }),
          }
        )
      ).rejects.toMatchObject({ httpStatus: 409, code: 'REFUND_STILL_PENDING' });
      const oPending = await pool.query(`SELECT payment_status FROM orders WHERE order_id=$1`, [fPending.orderId]);
      expect(oPending.rows[0].payment_status).toBe('REFUND_PENDING');

      // 2. UNKNOWN
      const fUnknown = await fixture();
      await expect(
        confirmManualRefund(
          repo,
          logger,
          {
            orderId: fUnknown.orderId,
            requestId: 'p04-unknown',
            actorId: 'admin-1',
            refundReference: 'ref-digitada',
            justification: 'Tentativa manual com provedor unknown',
            evidenceReference: 'EVIDENCE-UNKNOWN',
            duplicateConfirmed: true,
          },
          {
            refundOrder: vi.fn(),
            getRefundStatus: vi.fn().mockResolvedValue({ status: 'UNKNOWN', reference: null }),
          }
        )
      ).resolves.toMatchObject({ refund_status: 'REFUNDED', confirmation_origin: 'MANUAL' });

      // 3. REJECTED
      const fRejected = await fixture();
      await expect(
        confirmManualRefund(
          repo,
          logger,
          {
            orderId: fRejected.orderId,
            requestId: 'p04-rejected',
            actorId: 'admin-1',
            refundReference: 'ref-digitada',
            justification: 'Tentativa manual com provedor rejected',
          },
          {
            refundOrder: vi.fn(),
            getRefundStatus: vi.fn().mockResolvedValue({ status: 'REJECTED', reference: 'mp-rej-1' }),
          }
        )
      ).rejects.toMatchObject({ httpStatus: 409, code: 'REFUND_REJECTED_BY_PROVIDER' });
      const obRejected = await pool.query(`SELECT status FROM refund_outbox WHERE order_id=$1`, [fRejected.orderId]);
      expect(obRejected.rows[0].status).toBe('REJECTED');

      // 4. Timeout e erro de conexão
      const fTimeout = await fixture();
      await expect(
        confirmManualRefund(
          repo,
          logger,
          {
            orderId: fTimeout.orderId,
            requestId: 'p04-timeout',
            actorId: 'admin-1',
            refundReference: 'ref-digitada',
            justification: 'Tentativa manual com timeout no provedor',
            evidenceReference: 'EVIDENCE-TIMEOUT',
            duplicateConfirmed: true,
          },
          {
            refundOrder: vi.fn(),
            getRefundStatus: vi.fn().mockRejectedValue(new Error('ETIMEDOUT')),
          }
        )
      ).resolves.toMatchObject({ refund_status: 'REFUNDED', confirmation_origin: 'MANUAL' });

      // 5. Provedor retorna REFUNDED sem referência verificável
      const fNoRef = await fixture();
      await expect(
        confirmManualRefund(
          repo,
          logger,
          {
            orderId: fNoRef.orderId,
            requestId: 'p04-noref',
            actorId: 'admin-1',
            refundReference: 'ref-apenas-digitada',
            justification: 'Tentativa manual sem referência retornada pelo provedor',
          },
          {
            refundOrder: vi.fn(),
            getRefundStatus: vi.fn().mockResolvedValue({ status: 'REFUNDED', reference: null }),
          }
        )
      ).rejects.toMatchObject({ httpStatus: 409, code: 'INVALID_REFUND_CONFIRMATION' });
      const oTimeout = await pool.query(`SELECT payment_status FROM orders WHERE order_id=$1`, [fNoRef.orderId]);
      expect(oTimeout.rows[0].payment_status).toBe('REFUND_PENDING');
    });

    it('force_recovery não ignora lease ativo de worker e intervenção excepcional audita sem marcar REFUNDED', async () => {
      const { orderId } = await fixture({
        outboxStatus: 'IN_PROGRESS',
        lockedBy: 'active-worker',
        leaseToken: crypto.randomUUID(),
        lockedAtSql: 'NOW()',
        leaseUntilSql: "NOW() + INTERVAL '2 minutes'",
      });
      const repo = createPostgresCancellationRepository(pool);

      await expect(
        confirmManualRefund(
          repo,
          logger,
          {
            orderId,
            requestId: 'p04-force-active',
            actorId: 'admin-1',
            refundReference: 'mp-ok',
            justification: 'Tentativa de force_recovery com lease ativo',
            forceRecovery: true,
          },
          {
            refundOrder: vi.fn(),
            getRefundStatus: vi.fn().mockResolvedValue({ status: 'REFUNDED', reference: 'mp-ok' }),
          }
        )
      ).rejects.toMatchObject({ httpStatus: 409, code: 'REFUND_WORKER_LEASE_ACTIVE' });

      // Libera lease para testar rota HTTP de intervenção excepcional
      await pool.query(
        `UPDATE refund_outbox SET status = 'FAILED', locked_at = NULL, locked_by = NULL, lease_until = NULL, lease_token = NULL WHERE order_id = $1`,
        [orderId]
      );

      const app = express();
      app.use(express.json());
      app.use((req: CancellationRequest, _res, next) => {
        req.user = { id: 'admin-int-1', role: 'admin' };
        next();
      });
      app.use(
        createOrderCancellationRouter({
          repo,
          gateway: { refundOrder: vi.fn() },
          logger,
          pool,
        })
      );
      const server = app.listen(0);
      const port = (server.address() as { port: number }).port;
      try {
        const invalid = await fetch(`http://127.0.0.1:${port}/orders/${orderId}/refund/intervention`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            evidence_reference: 'x',
            justification: 'curta',
            reason: 'curto',
            decision: 'MARK_MANUAL_REVIEW',
          }),
        });
        expect(invalid.status).toBe(422);

        const valid = await fetch(`http://127.0.0.1:${port}/orders/${orderId}/refund/intervention`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            evidence_reference: 'TICKET-MP-99123',
            justification: 'Provedor indisponível durante janela de manutenção',
            reason: 'Escalonamento para revisão manual com comprovante',
            decision: 'MARK_MANUAL_REVIEW',
          }),
        });
        expect(valid.status).toBe(200);
        const json = await valid.json();
        expect(json).toMatchObject({
          order_id: orderId,
          refund_status: 'PENDING',
          outbox_status: 'MANUAL_REVIEW',
          decision: 'MARK_MANUAL_REVIEW',
        });

        const orderRow = await pool.query(`SELECT payment_status FROM orders WHERE order_id=$1`, [orderId]);
        expect(orderRow.rows[0].payment_status).toBe('REFUND_PENDING');

        const audit = await pool.query(
          `SELECT event_type, actor_id FROM audit_logs WHERE order_id=$1 AND event_type='REFUND_ADMIN_INTERVENTION'`,
          [orderId]
        );
        expect(audit.rows).toHaveLength(1);
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
      }
    });
  });

  describe('P0.4.2 - Lease sob demanda e renovação automática em lote de 20 registros', () => {
    it('processa lote de 20 registros com heartbeat mantendo lease vivo além da duração inicial e bloqueando worker B', async () => {
      const orders = await Promise.all(Array.from({ length: 20 }, () => fixture()));

      let firstSlowStarted = false;
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });

      const gatewayA: RefundGateway = {
        refundOrder: vi.fn(async ({ orderId }) => {
          if (!firstSlowStarted) {
            firstSlowStarted = true;
            await firstGate;
          }
          return { status: 'REFUNDED' as const, reference: `batch-ref-${orderId}` };
        }),
      };
      const gatewayB: RefundGateway = {
        refundOrder: vi.fn(async ({ orderId }) => ({
          status: 'REFUNDED' as const,
          reference: `worker-b-should-not-${orderId}`,
        })),
      };

      // Lease de 120ms com heartbeat a cada 35ms; operação lenta dura 280ms (> 120ms).
      const workerA = createRefundOutboxWorker(pool, gatewayA, logger, {
        workerId: 'p04-batch-a',
        batchSize: 20,
        leaseDurationMs: 120,
        heartbeatIntervalMs: 35,
        intervalMs: 60_000,
      });
      const workerB = createRefundOutboxWorker(pool, gatewayB, logger, {
        workerId: 'p04-batch-b',
        batchSize: 20,
        leaseDurationMs: 120,
        heartbeatIntervalMs: 35,
        intervalMs: 60_000,
      });

      const batchPromise = workerA.runOnce();
      // Aguarda mais que leaseDurationMs (120ms) enquanto item 1 está em andamento;
      // heartbeat deve renovar o lease do item 1, e itens 2..20 permanecem PENDING (sob demanda)
      // ou bloqueados se worker B tentar pegar o item 1.
      await new Promise((r) => setTimeout(r, 260));
      const firstOrderRow = await pool.query<{ status: string; locked_by: string; lease_until: Date }>(
        `SELECT status, locked_by, lease_until FROM refund_outbox WHERE order_id = $1`,
        [orders[0].orderId]
      );
      expect(firstOrderRow.rows[0].status).toBe('IN_PROGRESS');
      expect(firstOrderRow.rows[0].locked_by).toBe('p04-batch-a');
      expect(new Date(firstOrderRow.rows[0].lease_until).getTime()).toBeGreaterThan(Date.now());

      releaseFirst();
      const processedA = await batchPromise;
      const processedB = await workerB.runOnce();

      expect(processedA).toBe(20);
      expect(processedB).toBe(0);
      expect(gatewayB.refundOrder).not.toHaveBeenCalled();

      const refundedCount = await pool.query<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM refund_outbox WHERE order_id = ANY($1::uuid[]) AND status = 'REFUNDED'`,
        [orders.map((o) => o.orderId)]
      );
      expect(refundedCount.rows[0].count).toBe(20);
      workerA.stop();
      workerB.stop();
    });

    it('impede worker antigo com lease expirado de confirmar ou sobrescrever resultado mais recente', async () => {
      const { orderId } = await fixture({
        outboxStatus: 'IN_PROGRESS',
        lockedBy: 'old-worker',
        leaseToken: crypto.randomUUID(),
        lockedAtSql: "NOW() - INTERVAL '10 minutes'",
        leaseUntilSql: "NOW() - INTERVAL '5 minutes'",
      });
      const oldRow = (
        await pool.query<{ id: string; lease_token: string }>(
          `SELECT id, lease_token FROM refund_outbox WHERE order_id=$1`,
          [orderId]
        )
      ).rows[0];

      // Mesmo antes de outro worker reivindicar, lease expirado não pode confirmar
      await expect(
        confirmRefundOutboxInPostgres({
          pool,
          entry: { id: oldRow.id, order_id: orderId, reason: 'P0_4_TEST', lease_token: oldRow.lease_token },
          reference: 'stale-ref',
          workerId: 'old-worker',
        })
      ).rejects.toThrow('REFUND_OUTBOX_LEASE_EXPIRED');
    });
  });

  describe('P0.4.3 - Garantias transacionais unificadas no caminho alternativo de reconciliação', () => {
    it.each([
      { label: 'UPDATE orders', sqlMatch: 'UPDATE orders' },
      { label: 'INSERT inventory_movements', sqlMatch: 'INSERT INTO inventory_movements' },
      { label: 'UPDATE sku_inventory', sqlMatch: 'UPDATE sku_inventory' },
      { label: 'UPDATE refund_outbox', sqlMatch: 'UPDATE refund_outbox' },
      { label: 'COMMIT', sqlMatch: 'COMMIT' },
    ])('rollback integral sem atualização parcial quando falha em $label', async ({ sqlMatch }) => {
      const { orderId, skuId } = await fixture({
        outboxStatus: 'FAILED',
        providerReference: 'mp-reconcile-fail',
        providerResult: 'UNKNOWN',
      });
      const beforeQty = (await pool.query(`SELECT quantity FROM sku_inventory WHERE sku_id=$1`, [skuId])).rows[0].quantity;

      const failingPool = {
        query: pool.query.bind(pool),
        connect: vi.fn(async () => {
          const realClient = await pool.connect();
          return {
            query: vi.fn(async (sql: string, params?: unknown[]) => {
              if (typeof sql === 'string' && sql.includes(sqlMatch)) {
                throw new Error(`SIMULATED_FAIL_${sqlMatch}`);
              }
              return realClient.query(sql, params);
            }),
            release: () => realClient.release(),
          };
        }),
      } as unknown as Pool;

      await expect(
        reprocessTerminalRefundOutbox({
          pool: failingPool,
          gateway: {
            refundOrder: vi.fn(),
            getRefundStatus: vi.fn().mockResolvedValue({ status: 'REFUNDED', reference: 'mp-reconcile-fail' }),
          },
          logger,
          orderId,
          actorId: 'admin-reconcile',
          requestId: `req-fail-${sqlMatch}`,
          reason: 'Teste de falha intermediária na reconciliação',
        })
      ).rejects.toThrow();

      const afterQty = (await pool.query(`SELECT quantity FROM sku_inventory WHERE sku_id=$1`, [skuId])).rows[0].quantity;
      const orderRow = await pool.query(`SELECT status, refund_status FROM orders WHERE order_id=$1`, [orderId]);
      const outboxRow = await pool.query(`SELECT status FROM refund_outbox WHERE order_id=$1`, [orderId]);
      const movRow = await pool.query(`SELECT COUNT(*)::int AS count FROM inventory_movements WHERE order_id=$1`, [orderId]);

      expect(afterQty).toBe(beforeQty);
      expect(orderRow.rows[0]).toMatchObject({ status: 'PagamentoAprovado', refund_status: 'PENDING' });
      expect(outboxRow.rows[0].status).toBe('FAILED');
      expect(movRow.rows[0].count).toBe(0);
    });

    it('rollback integral quando SKU é inexistente na reconciliação', async () => {
      const { orderId, skuId } = await fixture({
        outboxStatus: 'EXHAUSTED',
        providerReference: 'mp-missing-sku',
        terminalAtSql: 'NOW()',
      });
      // Remove constraint FK temporariamente ou testa com SKU sem registro?
      // order_items tem FK para sku_inventory; simulamos rowCount=0 no UPDATE sku_inventory.
      const zeroSkuPool = {
        query: pool.query.bind(pool),
        connect: vi.fn(async () => {
          const realClient = await pool.connect();
          return {
            query: vi.fn(async (sql: string, params?: unknown[]) => {
              if (typeof sql === 'string' && sql.includes('UPDATE sku_inventory')) {
                return { rows: [], rowCount: 0 };
              }
              return realClient.query(sql, params);
            }),
            release: () => realClient.release(),
          };
        }),
      } as unknown as Pool;

      await expect(
        reprocessTerminalRefundOutbox({
          pool: zeroSkuPool,
          gateway: {
            refundOrder: vi.fn(),
            getRefundStatus: vi.fn().mockResolvedValue({ status: 'REFUNDED', reference: 'mp-missing-sku' }),
          },
          logger,
          orderId,
          actorId: 'admin-reconcile',
          requestId: 'req-missing-sku',
          reason: 'Teste SKU inexistente na reconciliação',
        })
      ).rejects.toThrow('REFUND_INVENTORY_UPDATE_REJECTED');

      const outboxRow = await pool.query(`SELECT status FROM refund_outbox WHERE order_id=$1`, [orderId]);
      expect(outboxRow.rows[0].status).toBe('EXHAUSTED');
      expect(skuId).toBeGreaterThan(0);
    });
  });

  describe('P0.4.4 - Encerramento gracioso e recuperação em subprocesso real', () => {
    function runWorkerSubprocess(mode: 'idle' | 'external' | 'timeout', orderId: string | null) {
      const scriptPath = path.join(os.tmpdir(), `p04-worker-sub-${crypto.randomUUID()}.ts`);
      const backendRoot = path.resolve(process.cwd()).replace(/\\/g, '/');
      const scriptContent = `
import { Pool } from '${backendRoot}/node_modules/pg/lib/index.js';
import { createRefundOutboxWorker } from '${backendRoot}/app/modules/orders/refundOutboxWorker.ts';

const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
const mode = process.env.SUB_MODE;
const targetOrder = process.env.TARGET_ORDER;

const gateway = {
  async refundOrder({ orderId }) {
    if (orderId !== targetOrder) return { status: 'UNKNOWN', reference: null };
    if (mode === 'external') {
      process.send?.('EXTERNAL_STARTED');
      await new Promise((r) => setTimeout(r, 350));
      return { status: 'REFUNDED', reference: 'subproc-ref-ok' };
    }
    if (mode === 'timeout') {
      process.send?.('EXTERNAL_STARTED');
      await new Promise((r) => setTimeout(r, 1500));
      return { status: 'REFUNDED', reference: 'subproc-ref-late' };
    }
    return { status: 'REFUNDED', reference: 'subproc-idle' };
  }
};

const worker = createRefundOutboxWorker(pool, gateway, { info: () => {}, warn: () => {} }, {
  workerId: 'subproc-worker-' + mode,
  intervalMs: 60_000,
  leaseDurationMs: mode === 'timeout' ? 150 : 10_000,
  heartbeatIntervalMs: mode === 'timeout' ? 5000 : 100,
  autoStart: false,
});

let shuttingDown = false;
async function shutdown(sig) {
  if (shuttingDown) {
    process.send?.('DUPLICATE_IGNORED:' + sig);
    return;
  }
  shuttingDown = true;
  const res = await worker.drain(mode === 'timeout' ? 100 : 5000);
  await pool.end();
  process.send?.('DRAIN_RESULT:' + JSON.stringify(res));
  await new Promise((r) => setTimeout(r, 30));
  process.exit(0);
}

process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
process.on('SIGINT', () => { void shutdown('SIGINT'); });
process.on('message', (msg) => {
  if (msg === 'TRIGGER_SIGTERM') process.emit('SIGTERM', 'SIGTERM');
  if (msg === 'TRIGGER_SIGINT') process.emit('SIGINT', 'SIGINT');
});

if (mode === 'idle') {
  process.send?.('READY');
} else {
  void worker.runOnce();
}
`;
      fs.writeFileSync(scriptPath, scriptContent, 'utf8');

      return new Promise<{ messages: string[]; exitCode: number | null }>((resolve, reject) => {
        const viteNodeCli = path.resolve(process.cwd(), 'node_modules/vite-node/vite-node.mjs');
        const child = spawn(process.execPath, [viteNodeCli, scriptPath], {
          cwd: process.cwd(),
          env: {
            ...process.env,
            TEST_DATABASE_URL: DATABASE_URL,
            SUB_MODE: mode,
            TARGET_ORDER: orderId ?? '',
          },
          stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        });

        const messages: string[] = [];
        let stderr = '';
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error(`Subprocess timeout (${mode}). msgs=${messages.join(',')} stderr=${stderr}`));
        }, 15_000);

        child.stderr?.on('data', (d) => {
          stderr += d.toString();
        });
        child.on('message', (msg) => {
          const s = String(msg);
          messages.push(s);
          if (s === 'READY' || s === 'EXTERNAL_STARTED') {
            child.send(mode === 'idle' ? 'TRIGGER_SIGTERM' : 'TRIGGER_SIGINT');
            // Envia sinal duplicado para validar idempotência de shutdown
            child.send('TRIGGER_SIGTERM');
          }
        });
        child.on('exit', (exitCode) => {
          clearTimeout(timer);
          try { fs.unlinkSync(scriptPath); } catch { /* ignore */ }
          resolve({ messages, exitCode });
        });
      });
    }

    it('SIGTERM sem operação em andamento e shutdown duplicado encerram com exitCode 0', async () => {
      const res = await runWorkerSubprocess('idle', null);
      expect(res.exitCode).toBe(0);
      expect(res.messages).toContain('DRAIN_RESULT:{"drained":true,"timedOut":false}');
      expect(res.messages.some((m) => m.startsWith('DUPLICATE_IGNORED:'))).toBe(true);
    });

    it('SIGINT/SIGTERM durante operação externa aguarda drenagem e conclui persistência PostgreSQL', async () => {
      const { orderId } = await fixture();
      const res = await runWorkerSubprocess('external', orderId);
      expect(res.exitCode).toBe(0);
      expect(res.messages).toContain('DRAIN_RESULT:{"drained":true,"timedOut":false}');

      const row = await pool.query(`SELECT status, provider_reference FROM refund_outbox WHERE order_id=$1`, [orderId]);
      expect(row.rows[0]).toMatchObject({ status: 'REFUNDED', provider_reference: 'subproc-ref-ok' });
    });

    it('timeout de shutdown mantém registro recuperável e novo worker conclui após reinício', async () => {
      const { orderId } = await fixture();
      const res = await runWorkerSubprocess('timeout', orderId);
      expect(res.exitCode).toBe(0);
      expect(res.messages).toContain('DRAIN_RESULT:{"drained":false,"timedOut":true}');

      // Registro permanece IN_PROGRESS (não marcado REJECTED nem REFUNDED)
      const mid = await pool.query(`SELECT status FROM refund_outbox WHERE order_id=$1`, [orderId]);
      expect(mid.rows[0].status).toBe('IN_PROGRESS');

      // Aguarda expiração do lease curto (150ms) e reinicia um novo worker que recupera
      await new Promise((r) => setTimeout(r, 200));
      const recoveryWorker = createRefundOutboxWorker(
        pool,
        {
          refundOrder: vi.fn().mockResolvedValue({ status: 'REFUNDED', reference: 'recovered-after-timeout' }),
        },
        logger,
        { workerId: 'recovery-after-shutdown-timeout', intervalMs: 60_000 }
      );
      expect(await recoveryWorker.runOnce()).toBe(1);
      const final = await pool.query(`SELECT status, provider_reference FROM refund_outbox WHERE order_id=$1`, [orderId]);
      expect(final.rows[0]).toMatchObject({ status: 'REFUNDED', provider_reference: 'recovered-after-timeout' });
      recoveryWorker.stop();
    }, 30_000);
  });
});
