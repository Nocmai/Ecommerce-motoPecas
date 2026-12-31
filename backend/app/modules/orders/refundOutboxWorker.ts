import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  CancellationError,
  type RefundGateway,
  type StructuredLogger,
} from './cancelOrderService.js';
import { consolidateRefundStatus } from './refundStatusConsolidation.js';

export type RefundOutboxStatus =
  | 'PENDING'
  | 'IN_PROGRESS'
  | 'REFUNDED'
  | 'FAILED'
  | 'REJECTED'
  | 'EXHAUSTED'
  | 'MANUAL_REVIEW';

export interface RefundOutboxEntry {
  id: string;
  order_id: string;
  payment_intent_id: string | null;
  amount_cents: number;
  reason: string;
  provider_reference: string | null;
  provider_result: 'REFUNDED' | 'PENDING' | 'REJECTED' | 'UNKNOWN' | null;
  attempt_count: number;
  idempotency_key: string;
  confirmation_origin: 'AUTOMATIC' | 'MANUAL' | null;
  confirmed_by: string | null;
  lease_token: string | null;
}

export interface ReprocessTerminalInput {
  orderId: string;
  actorId: string;
  requestId: string;
  reason?: string;
}

export interface ReprocessTerminalResult {
  reprocessed: boolean;
  alreadyConfirmed?: boolean;
  orderId: string;
  previousStatus?: string;
  currentStatus?: string;
  refundReference?: string | null;
}

export interface DrainResult {
  drained: boolean;
  timedOut: boolean;
}

export interface RefundOutboxWorkerHandle {
  start(): void;
  runOnce(): Promise<number>;
  stop(): void;
  drain(timeoutMs?: number): Promise<DrainResult>;
  waitForIdle(): Promise<void>;
  reprocessTerminal(params: ReprocessTerminalInput): Promise<boolean>;
}

export interface RefundOutboxWorkerOptions {
  intervalMs?: number;
  batchSize?: number;
  staleAfterMs?: number;
  leaseDurationMs?: number;
  heartbeatIntervalMs?: number;
  shutdownTimeoutMs?: number;
  autoStart?: boolean;
  maxAttempts?: number;
  workerId?: string;
}

function backoffMs(attemptCount: number): number {
  const exponent = Math.min(Math.max(attemptCount - 1, 0), 8);
  return Math.min(30_000 * (2 ** exponent), 30 * 60 * 1000);
}

function isRetryablePgError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  return code === '40P01' || code === '40001';
}

async function sleepMs(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function runWithTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
  maxRetries = 3
): Promise<T> {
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
      if (isRetryablePgError(error) && attempt < maxRetries) {
        await sleepMs(15 + Math.floor(Math.random() * 25));
        continue;
      }
      throw error;
    } finally {
      client.release();
    }
  }
}

export interface ExecuteConfirmedRefundParams {
  orderId: string;
  outboxId: string;
  reason: string;
  reference: string;
  actorId: string;
  requestId: string;
  mode: 'WORKER' | 'REPROCESS_RECONCILED';
  leaseToken?: string | null;
  reprocessReason?: string;
}

/**
 * Execução transacional única compartilhada pelo fluxo principal do worker e pelo
 * caminho alternativo de reconciliação, garantindo ordem canônica de bloqueio e
 * validação estrita de todas as operações SQL.
 */
export async function executeConfirmedRefundTransaction(
  client: PoolClient,
  params: ExecuteConfirmedRefundParams
): Promise<'CONFIRMED' | 'ALREADY_CONFIRMED'> {
  const reference = params.reference.trim();
  if (!reference) {
    throw new Error('REFUND_MISSING_PROVIDER_REFERENCE');
  }

  // Ordem canônica de bloqueio: orders -> refund_outbox -> inventory_movements/sku_inventory -> audit_logs
  const orderResult = await client.query<{
    status: string;
    payment_status: string;
    refund_status: string | null;
  }>(
    `SELECT status, payment_status, refund_status
     FROM orders
     WHERE order_id = $1::uuid
     FOR UPDATE`,
    [params.orderId]
  );
  const order = orderResult.rows[0];
  if (!order) {
    throw new Error('REFUND_ORDER_NOT_FOUND');
  }

  const outboxResult = await client.query<{
    id: string;
    status: RefundOutboxStatus;
    payment_intent_id: string | null;
    reason: string;
    confirmation_origin: string | null;
    locked_by: string | null;
    lease_token: string | null;
    lease_until: Date | string | null;
    terminal_at: Date | string | null;
  }>(
    `SELECT id, status, payment_intent_id, reason, confirmation_origin, locked_by, lease_token, lease_until, terminal_at
     FROM refund_outbox
     WHERE id = $1::uuid
     FOR UPDATE`,
    [params.outboxId]
  );
  const outbox = outboxResult.rows[0];
  if (!outbox) {
    throw new Error('REFUND_OUTBOX_NOT_FOUND');
  }
  if (outbox.status === 'REFUNDED') {
    return 'ALREADY_CONFIRMED';
  }

  if (params.mode === 'WORKER') {
    if (
      outbox.status !== 'IN_PROGRESS' ||
      outbox.locked_by !== params.actorId ||
      (params.leaseToken !== undefined &&
        params.leaseToken !== null &&
        outbox.lease_token !== params.leaseToken)
    ) {
      throw new Error('REFUND_OUTBOX_LOCK_MISMATCH');
    }
    if (outbox.lease_until && new Date(outbox.lease_until).getTime() <= Date.now()) {
      throw new Error('REFUND_OUTBOX_LEASE_EXPIRED');
    }
  } else {
    if (outbox.status === 'IN_PROGRESS' && outbox.lease_until && new Date(outbox.lease_until).getTime() > Date.now()) {
      throw new Error('REFUND_OUTBOX_LOCK_MISMATCH');
    }
  }

  const isPaidDuplicate =
    outbox.payment_intent_id !== null &&
    outbox.reason === 'LATE_PAYMENT_DUPLICATE';
  const orderUpdate = isPaidDuplicate
    ? await client.query(
        `UPDATE orders
         SET payment_status = CASE
               WHEN status = 'Cancelado' THEN 'REFUND_PENDING'
               ELSE 'PAID'
             END,
             updated_at = NOW()
         WHERE order_id = $1::uuid
           AND refund_status = 'PENDING'`,
        [params.orderId]
      )
    : await client.query(
        `UPDATE orders
         SET status = 'Cancelado',
             cancelled_at = COALESCE(cancelled_at, NOW()),
             cancelled_reason = COALESCE(cancelled_reason, $2),
             payment_status = 'REFUND_PENDING',
             refund_status = 'PENDING',
             reservation_expires_at = NULL,
             pickup_deadline_at = NULL,
             updated_at = NOW()
         WHERE order_id = $1::uuid
           AND status IN ('PendentePix','PendenteCartao','AguardandoPagamento',
                          'PagamentoAprovado','EmSeparacao','PendenteRetirada','Cancelado')`,
        [params.orderId, params.reason]
      );
  if ((orderUpdate.rowCount ?? 0) !== 1) {
    throw new Error('REFUND_ORDER_UPDATE_REJECTED');
  }

  if (!isPaidDuplicate) {
    const items = await client.query<{ sku_id: string; quantity: number }>(
      `SELECT sku_id, quantity FROM order_items WHERE order_id = $1::uuid`,
      [params.orderId]
    );
    for (const item of [...items.rows].sort((a, b) =>
      String(a.sku_id).localeCompare(String(b.sku_id), undefined, { numeric: true })
    )) {
    // Distingue movimentação já existente de falha real antes de inserir.
    const existingMovement = await client.query<{ id: string }>(
      `SELECT id
       FROM inventory_movements
       WHERE order_id = $1::uuid
         AND sku_id = $2::bigint
         AND origin_type IN ('MANUAL_REFUND', 'AUTOMATIC_REFUND', 'CANCELLATION')
       LIMIT 1`,
      [params.orderId, item.sku_id]
    );
    if ((existingMovement.rowCount ?? 0) > 0) {
      continue;
    }

    const movement = await client.query(
      `INSERT INTO inventory_movements (
         origin_type, origin_id, sku_id, quantity, order_id
       ) VALUES ('AUTOMATIC_REFUND', $1, $2::bigint, $3, $4::uuid)
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [params.outboxId, item.sku_id, item.quantity, params.orderId]
    );
    if ((movement.rowCount ?? 0) === 1) {
      const invUpdate = await client.query(
        `UPDATE sku_inventory
         SET quantity = quantity + $1, version = version + 1, updated_at = NOW()
         WHERE sku_id = $2::bigint`,
        [item.quantity, item.sku_id]
      );
      if ((invUpdate.rowCount ?? 0) !== 1) {
        throw new Error('REFUND_INVENTORY_UPDATE_REJECTED');
      }
    }
  }
  }

  if (params.mode === 'WORKER') {
    const outboxUpdate = await client.query(
      `UPDATE refund_outbox
       SET status = 'REFUNDED',
           provider_reference = $2,
           provider_result = 'REFUNDED',
           confirmation_origin = 'AUTOMATIC',
           confirmed_by = $3,
           processed_at = NOW(),
           terminal_at = NOW(),
           terminal_reason = NULL,
           last_error = NULL,
           locked_at = NULL,
           locked_by = NULL,
           lease_until = NULL,
           lease_token = NULL,
           updated_at = NOW()
       WHERE id = $1::uuid
         AND status = 'IN_PROGRESS'
         AND locked_by = $3
         AND ($4::uuid IS NULL OR lease_token = $4::uuid)
         AND (lease_until IS NULL OR lease_until > NOW())
         AND terminal_at IS NULL`,
      [params.outboxId, reference, params.actorId, params.leaseToken ?? null]
    );
    if ((outboxUpdate.rowCount ?? 0) !== 1) {
      throw new Error('REFUND_OUTBOX_UPDATE_REJECTED');
    }
  } else {
    const outboxUpdate = await client.query(
      `UPDATE refund_outbox
       SET status = 'REFUNDED',
           provider_reference = $2,
           provider_result = 'REFUNDED',
           confirmation_origin = 'AUTOMATIC',
           confirmed_by = $3,
           reprocess_authorized_at = NOW(),
           reprocess_authorized_by = $3,
           reprocess_request_id = $4,
           reprocess_reason = $5,
           processed_at = NOW(),
           terminal_at = NOW(),
           terminal_reason = NULL,
           last_error = NULL,
           locked_at = NULL,
           locked_by = NULL,
           lease_until = NULL,
           lease_token = NULL,
           updated_at = NOW()
       WHERE id = $1::uuid
         AND status <> 'REFUNDED'`,
      [
        params.outboxId,
        reference,
        params.actorId,
        params.requestId,
        params.reprocessReason ?? 'ADMIN_RECONCILED_CONFIRMATION',
      ]
    );
    if ((outboxUpdate.rowCount ?? 0) !== 1) {
      throw new Error('REFUND_OUTBOX_UPDATE_REJECTED');
    }
  }

  const consolidatedStatus = await consolidateRefundStatus(client, params.orderId);

  const auditInsert = await client.query(
    `INSERT INTO audit_logs (
       request_id, actor_id, actor_role, order_id, event_type, before_state, after_state
     ) VALUES ($1, $2, 'admin', $3::uuid, 'ORDER_REFUND_CONFIRMED',
               $4::jsonb, $5::jsonb)`,
    [
      params.requestId,
      params.actorId,
      params.orderId,
      JSON.stringify({ status: order.status, outbox_status: outbox.status }),
      JSON.stringify({
        status: order.status,
        refund_status: consolidatedStatus,
        refund_reference: reference,
        confirmation_origin: 'AUTOMATIC',
        reprocessed: params.mode === 'REPROCESS_RECONCILED',
      }),
    ]
  );
  if ((auditInsert.rowCount ?? 0) !== 1) {
    throw new Error('REFUND_AUDIT_INSERT_REJECTED');
  }

  return 'CONFIRMED';
}

export async function confirmRefundOutboxInPostgres(params: {
  pool: Pool;
  entry: Pick<RefundOutboxEntry, 'id' | 'order_id' | 'reason' | 'lease_token'>;
  reference: string;
  workerId: string;
}): Promise<'CONFIRMED' | 'ALREADY_CONFIRMED'> {
  const { pool, entry, reference, workerId } = params;
  return runWithTransaction(pool, (client) =>
    executeConfirmedRefundTransaction(client, {
      orderId: entry.order_id,
      outboxId: entry.id,
      reason: entry.reason,
      reference,
      actorId: workerId,
      requestId: `refund-worker-${entry.id}`,
      mode: 'WORKER',
      leaseToken: entry.lease_token,
    })
  );
}

export async function reprocessTerminalRefundOutbox(params: {
  pool: Pool;
  gateway: RefundGateway;
  logger: StructuredLogger;
  orderId: string;
  actorId: string;
  requestId: string;
  reason: string;
}): Promise<ReprocessTerminalResult> {
  const { pool, gateway, logger, orderId, actorId, requestId, reason } = params;
  const trimmedReason = reason.trim();
  if (trimmedReason.length < 5) {
    throw new CancellationError(
      400,
      'INVALID_REPROCESS_REASON',
      'Justificativa obrigatória com pelo menos 5 caracteres para reprocessamento.'
    );
  }

  // Leitura inicial sem lock para consultar o provedor fora da transação PostgreSQL.
  const precheck = await pool.query<{
    id: string;
    order_id: string;
    reason: string;
    status: RefundOutboxStatus;
    provider_reference: string | null;
    provider_result: string | null;
    payment_intent_id: string | null;
    terminal_at: string | null;
  }>(
    `SELECT id, order_id, reason, status, provider_reference, provider_result, payment_intent_id, terminal_at
     FROM refund_outbox
     WHERE order_id = $1::uuid`,
    [orderId]
  );

  const current = precheck.rows[0];
  if (!current) {
    throw new CancellationError(404, 'REFUND_OUTBOX_NOT_FOUND', 'Registro de estorno não encontrado.');
  }
  if (current.status === 'REFUNDED') {
    throw new CancellationError(
      409,
      'REFUND_ALREADY_CONFIRMED',
      'Estorno já confirmado não pode ser reprocessado.'
    );
  }

  const reprocessableStatuses = new Set<RefundOutboxStatus>([
    'FAILED',
    'REJECTED',
    'EXHAUSTED',
    'MANUAL_REVIEW',
  ]);
  if (!current.terminal_at && !reprocessableStatuses.has(current.status)) {
    throw new CancellationError(
      409,
      'REFUND_NOT_TERMINAL',
      'Estorno ativo não está elegível para reprocessamento administrativo.'
    );
  }

  // Se houver referência conhecida ou resultado ambíguo, consultar o provedor antes de reenfileirar.
  if ((current.provider_reference || current.provider_result === 'UNKNOWN') && gateway.getRefundStatus) {
    let reconciled:
      | Awaited<ReturnType<NonNullable<RefundGateway['getRefundStatus']>>>
      | null = null;
    try {
      reconciled = await gateway.getRefundStatus({
        orderId,
        reference: current.provider_reference,
        paymentIntentId: current.payment_intent_id,
      });
      logger.info({
        request_id: requestId,
        actor_id: actorId,
        actor_role: 'admin',
        order_id: orderId,
        event_type: 'REFUND_REPROCESS_PROVIDER_CHECK',
        provider_status: reconciled.status,
        provider_reference: reconciled.reference ?? current.provider_reference,
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      logger.warn({
        request_id: requestId,
        actor_id: actorId,
        actor_role: 'admin',
        order_id: orderId,
        event_type: 'REFUND_REPROCESS_PROVIDER_CHECK_FAILED',
        message: error instanceof Error ? error.name : 'PROVIDER_CHECK_FAILED',
        timestamp: new Date().toISOString(),
      });
    }

    const resolvedReference = reconciled ? (reconciled.reference ?? current.provider_reference) : null;
    if (reconciled?.status === 'REFUNDED' && resolvedReference) {
      await runWithTransaction(pool, (client) =>
        executeConfirmedRefundTransaction(client, {
          orderId,
          outboxId: current.id,
          reason: current.reason,
          reference: resolvedReference,
          actorId,
          requestId,
          mode: 'REPROCESS_RECONCILED',
          reprocessReason: trimmedReason,
        })
      );

      return {
        reprocessed: false,
        alreadyConfirmed: true,
        orderId,
        previousStatus: current.status,
        currentStatus: 'REFUNDED',
        refundReference: resolvedReference,
      };
    }
  }

  return runWithTransaction(pool, async (client) => {
    const orderResult = await client.query<{ status: string }>(
      `SELECT status FROM orders WHERE order_id = $1::uuid FOR UPDATE`,
      [orderId]
    );
    if (!orderResult.rows[0]) {
      throw new CancellationError(404, 'ORDER_NOT_FOUND', 'Pedido não encontrado.');
    }

    const outboxResult = await client.query<{
      id: string;
      status: RefundOutboxStatus;
      terminal_at: string | null;
      provider_reference: string | null;
    }>(
      `SELECT id, status, terminal_at, provider_reference
       FROM refund_outbox
       WHERE order_id = $1::uuid
       FOR UPDATE`,
      [orderId]
    );
    const outbox = outboxResult.rows[0];
    if (!outbox) {
      throw new CancellationError(404, 'REFUND_OUTBOX_NOT_FOUND', 'Registro de estorno não encontrado.');
    }
    if (outbox.status === 'REFUNDED') {
      throw new CancellationError(
        409,
        'REFUND_ALREADY_CONFIRMED',
        'Estorno já confirmado não pode ser reprocessado.'
      );
    }

    const updateResult = await client.query(
      `UPDATE refund_outbox
       SET status = 'PENDING',
           attempt_count = 0,
           terminal_at = NULL,
           terminal_reason = NULL,
           reprocess_authorized_at = NOW(),
           reprocess_authorized_by = $2,
           reprocess_request_id = $3,
           reprocess_reason = $4,
           next_attempt_at = NOW(),
           locked_at = NULL,
           locked_by = NULL,
           lease_until = NULL,
           lease_token = NULL,
           provider_result = CASE WHEN provider_reference IS NULL THEN 'UNKNOWN' ELSE provider_result END,
           last_error = NULL,
           updated_at = NOW()
       WHERE order_id = $1::uuid
         AND status IN ('FAILED', 'REJECTED', 'EXHAUSTED', 'MANUAL_REVIEW')`,
      [orderId, actorId, requestId, trimmedReason]
    );
    if ((updateResult.rowCount ?? 0) !== 1) {
      throw new CancellationError(
        409,
        'REFUND_NOT_TERMINAL',
        'Estorno não está em estado elegível para reprocessamento.'
      );
    }

    await client.query(
      `UPDATE orders
       SET payment_status = 'REFUND_PENDING',
           refund_status = 'PENDING',
           updated_at = NOW()
       WHERE order_id = $1::uuid
         AND payment_status <> 'REFUNDED'`,
      [orderId]
    );

    await client.query(
      `INSERT INTO audit_logs (
         request_id, actor_id, actor_role, order_id, event_type, before_state, after_state
       ) VALUES ($1, $2, 'admin', $3::uuid, 'REFUND_REPROCESS_AUTHORIZED', $4::jsonb, $5::jsonb)`,
      [
        requestId,
        actorId,
        orderId,
        JSON.stringify({ status: outbox.status, terminal_at: outbox.terminal_at }),
        JSON.stringify({
          status: 'PENDING',
          attempt_count: 0,
          reason: trimmedReason,
          authorized_by: actorId,
        }),
      ]
    );

    logger.info({
      request_id: requestId,
      actor_id: actorId,
      actor_role: 'admin',
      order_id: orderId,
      event_type: 'REFUND_REPROCESS_AUTHORIZED',
      before_state: outbox.status,
      after_state: 'PENDING',
      timestamp: new Date().toISOString(),
    });

    return {
      reprocessed: true,
      orderId,
      previousStatus: outbox.status,
      currentStatus: 'PENDING',
      refundReference: outbox.provider_reference,
    };
  });
}

export function createRefundOutboxWorker(
  pool: Pool,
  gateway: RefundGateway,
  logger: StructuredLogger,
  options: RefundOutboxWorkerOptions = {}
): RefundOutboxWorkerHandle {
  const intervalMs = options.intervalMs ?? 15_000;
  const batchSize = options.batchSize ?? 20;
  const staleAfterMs = options.staleAfterMs ?? 5 * 60 * 1000;
  const leaseDurationMs = options.leaseDurationMs ?? staleAfterMs;
  const heartbeatIntervalMs =
    options.heartbeatIntervalMs ?? Math.max(50, Math.floor(leaseDurationMs / 3));
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? 10_000;
  const maxAttempts = options.maxAttempts ?? 12;
  const workerId = options.workerId ?? `refund-worker-${randomUUID()}`;

  let timer: ReturnType<typeof setInterval> | null = null;
  let activeRunPromise: Promise<number> | null = null;
  let stopped = false;
  let draining = false;

  async function claimNextEntry(): Promise<RefundOutboxEntry | null> {
    if (stopped || draining) return null;

    return runWithTransaction(pool, async (client) => {
      // Encerra registros IN_PROGRESS com lease expirado que já esgotaram o limite de tentativas.
      await client.query(
        `UPDATE refund_outbox
         SET status = 'EXHAUSTED',
             terminal_at = NOW(),
             terminal_reason = 'MAX_ATTEMPTS_EXHAUSTED',
             locked_at = NULL,
             locked_by = NULL,
             lease_until = NULL,
             lease_token = NULL,
             updated_at = NOW()
         WHERE status = 'IN_PROGRESS'
           AND terminal_at IS NULL
           AND attempt_count >= $1
           AND (
             (lease_until IS NOT NULL AND lease_until <= NOW())
             OR (lease_until IS NULL AND (locked_at IS NULL OR locked_at <= NOW() - ($2::int * INTERVAL '1 millisecond')))
           )`,
        [maxAttempts, staleAfterMs]
      );

      // Reivindicação sob demanda (1 item por vez) evita expiração de lease em fila longa.
      const result = await client.query<RefundOutboxEntry>(
        `SELECT id, order_id, payment_intent_id, amount_cents, reason, provider_reference, provider_result,
                attempt_count, idempotency_key, confirmation_origin, confirmed_by, lease_token
         FROM refund_outbox
         WHERE terminal_at IS NULL
           AND attempt_count < $1
           AND (
             (status IN ('PENDING', 'FAILED') AND next_attempt_at <= NOW())
             OR (
               status = 'IN_PROGRESS'
               AND (
                 (lease_until IS NOT NULL AND lease_until <= NOW())
                 OR (lease_until IS NULL AND (locked_at IS NULL OR locked_at <= NOW() - ($2::int * INTERVAL '1 millisecond')))
               )
             )
           )
         ORDER BY updated_at ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED`,
        [maxAttempts, staleAfterMs]
      );

      const entry = result.rows[0];
      if (!entry) return null;

      const leaseToken = randomUUID();
      const updated = await client.query(
        `UPDATE refund_outbox
         SET status = 'IN_PROGRESS',
             locked_at = NOW(),
             lease_until = NOW() + ($4::int * INTERVAL '1 millisecond'),
             locked_by = $2,
             lease_token = $5::uuid,
             last_attempt_at = NOW(),
             attempt_count = attempt_count + 1,
             updated_at = NOW()
         WHERE id = $1::uuid
           AND terminal_at IS NULL
           AND attempt_count < $3
           AND (
             status IN ('PENDING', 'FAILED')
             OR (
               status = 'IN_PROGRESS'
               AND (
                 (lease_until IS NOT NULL AND lease_until <= NOW())
                 OR (lease_until IS NULL AND (locked_at IS NULL OR locked_at <= NOW() - ($6::int * INTERVAL '1 millisecond')))
               )
             )
           )`,
        [entry.id, workerId, maxAttempts, leaseDurationMs, leaseToken, staleAfterMs]
      );

      if ((updated.rowCount ?? 0) !== 1) {
        return null;
      }

      return {
        ...entry,
        attempt_count: entry.attempt_count + 1,
        lease_token: leaseToken,
      };
    });
  }

  async function renewEntryLease(entry: RefundOutboxEntry): Promise<boolean> {
    if (!entry.lease_token) return false;
    const result = await pool.query(
      `UPDATE refund_outbox
       SET lease_until = NOW() + ($4::int * INTERVAL '1 millisecond'),
           updated_at = NOW()
       WHERE id = $1::uuid
         AND status = 'IN_PROGRESS'
         AND locked_by = $2
         AND lease_token = $3::uuid
         AND terminal_at IS NULL
         AND (lease_until IS NULL OR lease_until > NOW())`,
      [entry.id, workerId, entry.lease_token, leaseDurationMs]
    );
    return (result.rowCount ?? 0) === 1;
  }

  function startLeaseHeartbeat(entry: RefundOutboxEntry): {
    stopHeartbeat: () => void;
    wasLeaseLost: () => boolean;
  } {
    let leaseLost = false;
    let active = true;
    const hb = setInterval(() => {
      if (!active) return;
      void renewEntryLease(entry)
        .then((renewed) => {
          if (!renewed) {
            leaseLost = true;
            active = false;
            clearInterval(hb);
            logger.warn({
              request_id: `refund-worker-${entry.id}`,
              actor_id: workerId,
              actor_role: 'system',
              order_id: entry.order_id,
              event_type: 'REFUND_LEASE_LOST',
              timestamp: new Date().toISOString(),
            });
          }
        })
        .catch((err) => {
          logger.warn({
            request_id: `refund-worker-${entry.id}`,
            actor_id: workerId,
            actor_role: 'system',
            order_id: entry.order_id,
            event_type: 'REFUND_LEASE_HEARTBEAT_FAILED',
            message: err instanceof Error ? err.name : 'HEARTBEAT_FAILED',
            timestamp: new Date().toISOString(),
          });
        });
    }, heartbeatIntervalMs);
    hb.unref();

    return {
      stopHeartbeat: () => {
        active = false;
        clearInterval(hb);
      },
      wasLeaseLost: () => leaseLost,
    };
  }

  async function persistReference(
    entry: RefundOutboxEntry,
    reference: string | null,
    providerResult: 'REFUNDED' | 'PENDING' | 'REJECTED' | 'UNKNOWN' = 'PENDING'
  ): Promise<void> {
    if (!reference) return;
    await runWithTransaction(pool, async (client) => {
      const updated = await client.query(
        `UPDATE refund_outbox
         SET provider_reference = $2,
             provider_result = CASE
               WHEN $5 = 'REFUNDED' THEN 'REFUNDED'
               ELSE COALESCE(provider_result, $5)
             END,
             last_error = NULL,
             updated_at = NOW()
         WHERE id = $1::uuid
           AND status = 'IN_PROGRESS'
           AND terminal_at IS NULL
           AND locked_by = $3
           AND ($4::uuid IS NULL OR lease_token = $4::uuid)
           AND (lease_until IS NULL OR lease_until > NOW())`,
        [entry.id, reference, workerId, entry.lease_token, providerResult]
      );
      if ((updated.rowCount ?? 0) !== 1) {
        throw new Error('REFUND_OUTBOX_LOCK_MISMATCH');
      }
    });
  }

  async function confirmInPostgres(entry: RefundOutboxEntry, reference: string): Promise<void> {
    await confirmRefundOutboxInPostgres({
      pool,
      entry,
      reference,
      workerId,
    });
  }

  async function failInPostgres(
    entry: RefundOutboxEntry,
    errorMessage: string,
    providerResult: 'PENDING' | 'REJECTED' | 'UNKNOWN',
    options?: { forceManualReview?: boolean; terminalReason?: string }
  ): Promise<void> {
    await runWithTransaction(pool, async (client) => {
      const isRejected = providerResult === 'REJECTED';
      const isManualReview = Boolean(options?.forceManualReview);
      const exhausted = !isRejected && !isManualReview && entry.attempt_count >= maxAttempts;
      const isTerminal = isRejected || isManualReview || exhausted;

      const nextStatus: RefundOutboxStatus = isRejected
        ? 'REJECTED'
        : isManualReview
          ? 'MANUAL_REVIEW'
          : exhausted
            ? 'EXHAUSTED'
            : 'FAILED';

      const terminalReason = isRejected
        ? 'PROVIDER_REJECTED'
        : isManualReview
          ? options?.terminalReason ?? 'MANUAL_REVIEW_REQUIRED'
          : exhausted
            ? 'MAX_ATTEMPTS_EXHAUSTED'
            : null;

      const updateResult = await client.query(
        `UPDATE refund_outbox
         SET status = $2,
             provider_result = $3,
             next_attempt_at = CASE
               WHEN $4 THEN next_attempt_at
               ELSE NOW() + ($5::int * INTERVAL '1 millisecond')
             END,
             terminal_at = CASE WHEN $4 THEN NOW() ELSE NULL END,
             terminal_reason = $6,
             locked_at = NULL,
             locked_by = NULL,
             lease_until = NULL,
             lease_token = NULL,
             last_error = $7,
             updated_at = NOW()
         WHERE id = $1::uuid
           AND status = 'IN_PROGRESS'
           AND locked_by = $8
           AND ($9::uuid IS NULL OR lease_token = $9::uuid)
           AND (lease_until IS NULL OR lease_until > NOW())
           AND terminal_at IS NULL`,
        [
          entry.id,
          nextStatus,
          providerResult,
          isTerminal,
          backoffMs(entry.attempt_count),
          terminalReason,
          errorMessage.slice(0, 500),
          workerId,
          entry.lease_token,
        ]
      );

      if ((updateResult.rowCount ?? 0) !== 1) {
        throw new Error('REFUND_OUTBOX_LOCK_MISMATCH');
      }
      await consolidateRefundStatus(client, entry.order_id);

      if (isTerminal) {
        logger.warn({
          request_id: `refund-worker-${entry.id}`,
          actor_id: workerId,
          actor_role: 'system',
          order_id: entry.order_id,
          event_type:
            nextStatus === 'REJECTED'
              ? 'REFUND_OUTBOX_REJECTED'
              : nextStatus === 'MANUAL_REVIEW'
                ? 'REFUND_OUTBOX_MANUAL_REVIEW'
                : 'REFUND_OUTBOX_ATTEMPTS_EXHAUSTED',
          attempt_count: entry.attempt_count,
          max_attempts: maxAttempts,
          terminal_reason: terminalReason,
          timestamp: new Date().toISOString(),
        });
      }
    });
  }

  async function handleReconciledStatus(
    entry: RefundOutboxEntry,
    reconciled: { status: 'REFUNDED' | 'PENDING' | 'REJECTED' | 'UNKNOWN'; reference: string | null },
    fallbackReference: string | null
  ): Promise<void> {
    const resolvedReference = reconciled.reference ?? fallbackReference;
    if (resolvedReference) {
      await persistReference(entry, resolvedReference, reconciled.status);
    }

    if (reconciled.status === 'REFUNDED') {
      if (!resolvedReference) {
        await failInPostgres(entry, 'REFUND_CONFIRMED_WITHOUT_REFERENCE', 'UNKNOWN', {
          forceManualReview: true,
          terminalReason: 'MISSING_PROVIDER_REFERENCE',
        });
        return;
      }
      await confirmInPostgres(entry, resolvedReference);
      return;
    }

    if (reconciled.status === 'REJECTED') {
      await failInPostgres(entry, 'REFUND_REJECTED_BY_PROVIDER', 'REJECTED');
      return;
    }

    if (reconciled.status === 'PENDING') {
      await failInPostgres(entry, 'REFUND_STILL_PENDING', 'PENDING');
      return;
    }

    await failInPostgres(entry, 'REFUND_RESULT_UNKNOWN', 'UNKNOWN');
  }

  async function processEntry(entry: RefundOutboxEntry): Promise<void> {
    if (entry.confirmation_origin === 'MANUAL') return;

    const heartbeat = startLeaseHeartbeat(entry);
    try {
      // Se já existe confirmação prévia persistida (ex: falha no PostgreSQL após confirmação externa), concluir localmente.
      if (entry.provider_result === 'REFUNDED' && entry.provider_reference) {
        await confirmInPostgres(entry, entry.provider_reference);
        return;
      }

      // Se já existe referência ou resultado anterior desconhecido, reconciliar antes de emitir novo estorno.
      if ((entry.provider_reference || entry.provider_result === 'UNKNOWN') && gateway.getRefundStatus) {
        try {
          const reconciled = await gateway.getRefundStatus({
            orderId: entry.order_id,
            reference: entry.provider_reference,
            paymentIntentId: entry.payment_intent_id,
          });
          logger.info({
            request_id: `refund-worker-${entry.id}`,
            actor_id: workerId,
            actor_role: 'system',
            order_id: entry.order_id,
            event_type: 'REFUND_RECONCILIATION_QUERIED',
            provider_status: reconciled.status,
            provider_reference: reconciled.reference ?? entry.provider_reference,
            timestamp: new Date().toISOString(),
          });

          if (entry.provider_reference || reconciled.status !== 'UNKNOWN') {
            await handleReconciledStatus(entry, reconciled, entry.provider_reference);
            return;
          }
          if (reconciled.status === 'UNKNOWN') {
            const retried = await gateway.refundOrder({
              orderId: entry.order_id,
              amountCents: entry.amount_cents,
              reason: entry.reason,
              requestId: entry.idempotency_key,
              paymentIntentId: entry.payment_intent_id,
            });
            if (retried.status === 'REFUNDED' && retried.reference) {
              await persistReference(entry, retried.reference, 'REFUNDED');
              await confirmInPostgres(entry, retried.reference);
            } else if (retried.status === 'REJECTED') {
              await failInPostgres(entry, 'REFUND_REJECTED_BY_PROVIDER', 'REJECTED');
            } else {
              await failInPostgres(
                entry,
                retried.status === 'UNKNOWN' ? 'REFUND_RESULT_UNKNOWN' : 'REFUND_RESPONSE_PENDING',
                retried.status === 'UNKNOWN' ? 'UNKNOWN' : 'PENDING'
              );
            }
            return;
          }
        } catch (error) {
          await failInPostgres(
            entry,
            error instanceof Error ? error.name : 'REFUND_RECONCILIATION_FAILED',
            'UNKNOWN'
          ).catch(() => undefined);
          return;
        }
      } else if (entry.provider_reference && !gateway.getRefundStatus) {
        logger.warn({
          request_id: `refund-worker-${entry.id}`,
          actor_id: workerId,
          actor_role: 'system',
          order_id: entry.order_id,
          event_type: 'REFUND_RECONCILIATION_UNSUPPORTED',
          provider_reference: entry.provider_reference,
          timestamp: new Date().toISOString(),
        });
        await failInPostgres(entry, 'RECONCILIATION_NOT_SUPPORTED', 'UNKNOWN', {
          forceManualReview: true,
          terminalReason: 'RECONCILIATION_UNSUPPORTED',
        }).catch(() => undefined);
        return;
      }

      // Não iniciar nova chamada externa após início do encerramento gracioso.
      if (stopped || draining || heartbeat.wasLeaseLost()) {
        return;
      }

      let gatewayReference = entry.provider_reference;
      let gatewayConfirmed = false;

      let effectivePaymentIntentId = entry.payment_intent_id;
      if (!effectivePaymentIntentId && typeof pool.query === 'function') {
        const settled = await pool.query<{ payment_intent_id: string | null }>(
          `SELECT COALESCE(
             o.settled_payment_intent_id,
             (
               SELECT pi.payment_intent_id
               FROM payment_intents pi
               WHERE pi.order_id = o.order_id
                 AND pi.status = 'PAID'
               ORDER BY pi.paid_at ASC NULLS LAST, pi.created_at ASC
               LIMIT 1
             )
           ) AS payment_intent_id
           FROM orders o
           WHERE o.order_id = $1::uuid
             AND o.payment_status IN ('PAID', 'REFUND_PENDING')`,
          [entry.order_id]
        );
        effectivePaymentIntentId = settled.rows[0]?.payment_intent_id ?? null;
      }

      try {
        const result = await gateway.refundOrder({
          orderId: entry.order_id,
          amountCents: entry.amount_cents,
          reason: entry.reason,
          requestId: entry.idempotency_key,
          paymentIntentId: effectivePaymentIntentId,
        });
        gatewayReference = result.reference ?? gatewayReference;
        if (gatewayReference) {
          await persistReference(entry, gatewayReference, result.status);
        }

        if (result.status === 'REFUNDED' && gatewayReference) {
          gatewayConfirmed = true;
          await confirmInPostgres(entry, gatewayReference);
        } else if (result.status === 'REJECTED') {
          await failInPostgres(entry, 'REFUND_REJECTED_BY_PROVIDER', 'REJECTED');
        } else if (gateway.getRefundStatus) {
          const reconciled = await gateway.getRefundStatus({
            orderId: entry.order_id,
            reference: gatewayReference,
            paymentIntentId: effectivePaymentIntentId,
          });
          logger.info({
            request_id: `refund-worker-${entry.id}`,
            actor_id: workerId,
            actor_role: 'system',
            order_id: entry.order_id,
            event_type: 'REFUND_RECONCILIATION_QUERIED',
            provider_status: reconciled.status,
            provider_reference: reconciled.reference ?? gatewayReference,
            timestamp: new Date().toISOString(),
          });
          await handleReconciledStatus(entry, reconciled, gatewayReference);
        } else {
          await failInPostgres(
            entry,
            result.status === 'UNKNOWN' ? 'REFUND_RESULT_UNKNOWN' : 'REFUND_RESPONSE_PENDING',
            result.status === 'UNKNOWN' ? 'UNKNOWN' : 'PENDING'
          );
        }
      } catch (error) {
        if (
          gatewayConfirmed &&
          error instanceof Error &&
          (error.message === 'REFUND_OUTBOX_LOCK_MISMATCH' ||
            error.message === 'REFUND_OUTBOX_LEASE_EXPIRED')
        ) {
          return;
        }

        if (gateway.getRefundStatus && !gatewayConfirmed && !heartbeat.wasLeaseLost()) {
          try {
            const reconciled = await gateway.getRefundStatus({
              orderId: entry.order_id,
              reference: gatewayReference,
              paymentIntentId: effectivePaymentIntentId,
            });
            if (reconciled.status === 'UNKNOWN') {
              const retried = await gateway.refundOrder({
                orderId: entry.order_id,
                amountCents: entry.amount_cents,
                reason: entry.reason,
                requestId: entry.idempotency_key,
                paymentIntentId: effectivePaymentIntentId,
              });
              if (retried.status === 'REFUNDED' && retried.reference) {
                await persistReference(entry, retried.reference, 'REFUNDED');
                await confirmInPostgres(entry, retried.reference);
              } else if (retried.status === 'REJECTED') {
                await failInPostgres(entry, 'REFUND_REJECTED_BY_PROVIDER', 'REJECTED');
              } else {
                await failInPostgres(
                  entry,
                  retried.status === 'UNKNOWN' ? 'REFUND_RESULT_UNKNOWN' : 'REFUND_RESPONSE_PENDING',
                  retried.status === 'UNKNOWN' ? 'UNKNOWN' : 'PENDING'
                );
              }
              return;
            }
            logger.info({
              request_id: `refund-worker-${entry.id}`,
              actor_id: workerId,
              actor_role: 'system',
              order_id: entry.order_id,
              event_type: 'REFUND_RECONCILIATION_AFTER_ERROR',
              provider_status: reconciled.status,
              provider_reference: reconciled.reference ?? gatewayReference,
              timestamp: new Date().toISOString(),
            });
            await handleReconciledStatus(entry, reconciled, gatewayReference);
            return;
          } catch {
            // Timeout ou falha na consulta mantém o registro recuperável como UNKNOWN.
          }
        }

        await failInPostgres(
          entry,
          error instanceof Error ? error.name : 'REFUND_GATEWAY_FAILED',
          'UNKNOWN'
        ).catch(() => undefined);
      }
    } finally {
      heartbeat.stopHeartbeat();
    }
  }

  async function executeBatch(): Promise<number> {
    let processedCount = 0;
    for (let i = 0; i < batchSize; i += 1) {
      if (stopped || draining) break;
      const entry = await claimNextEntry();
      if (!entry) break;
      processedCount += 1;
      await processEntry(entry);
    }
    return processedCount;
  }

  async function runOnce(): Promise<number> {
    if (activeRunPromise || stopped || draining) return 0;

    const promise = executeBatch()
      .catch((error) => {
        logger.warn({
          request_id: `refund-worker-${workerId}`,
          actor_id: 'refund-worker',
          actor_role: 'system',
          order_id: null,
          event_type: 'REFUND_OUTBOX_WORKER_FAILED',
          message: error instanceof Error ? error.name : 'WORKER_FAILED',
          timestamp: new Date().toISOString(),
        });
        return 0;
      })
      .finally(() => {
        if (activeRunPromise === promise) {
          activeRunPromise = null;
        }
      });

    activeRunPromise = promise;
    return promise;
  }

  function start(): void {
    if (stopped || draining || timer) return;
    timer = setInterval(() => {
      void runOnce();
    }, intervalMs);
    timer.unref();
  }

  function stop(): void {
    stopped = true;
    draining = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  async function waitForIdle(): Promise<void> {
    if (activeRunPromise) {
      await activeRunPromise;
    }
  }

  async function drain(timeoutMs = shutdownTimeoutMs): Promise<DrainResult> {
    stop();
    const pending = activeRunPromise;
    if (!pending) {
      return { drained: true, timedOut: false };
    }

    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<'TIMEOUT'>((resolve) => {
      timeoutHandle = setTimeout(() => resolve('TIMEOUT'), timeoutMs);
      timeoutHandle.unref();
    });

    const outcome = await Promise.race([
      pending.then(() => 'DRAINED' as const),
      timeoutPromise,
    ]);
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
    }

    if (outcome === 'TIMEOUT') {
      logger.warn({
        request_id: `refund-worker-${workerId}`,
        actor_id: workerId,
        actor_role: 'system',
        order_id: null,
        event_type: 'REFUND_OUTBOX_DRAIN_TIMEOUT',
        timeout_ms: timeoutMs,
        timestamp: new Date().toISOString(),
      });
      return { drained: false, timedOut: true };
    }

    return { drained: true, timedOut: false };
  }

  async function reprocessTerminal(params: ReprocessTerminalInput): Promise<boolean> {
    const result = await reprocessTerminalRefundOutbox({
      pool,
      gateway,
      logger,
      orderId: params.orderId,
      actorId: params.actorId,
      requestId: params.requestId,
      reason: params.reason ?? 'ADMIN_REPROCESS_AUTHORIZED',
    });
    return result.reprocessed;
  }

  if (options.autoStart !== false) {
    start();
  }

  return {
    start,
    runOnce,
    stop,
    drain,
    waitForIdle,
    reprocessTerminal,
  };
}
