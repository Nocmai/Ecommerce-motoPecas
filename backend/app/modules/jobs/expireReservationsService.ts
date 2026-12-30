import crypto from "node:crypto";
import type { ExpirationRepository } from "./expirationRepository";

export const RESERVATION_EXPIRATION_JOB_NAME = "expire-pending-reservations";

export interface StructuredLogger {
  info(payload: Record<string, unknown>): void;
  warn(payload: Record<string, unknown>): void;
}

export interface ExpireReservationsInput {
  requestId?: string;
  actorId?: string;
  actorRole?: "system" | "admin";
  now?: Date;
  batchSize?: number;
}

export interface ExpireReservationsResult {
  jobRunId: string;
  jobName: string;
  expiredCount: number;
  durationMs: number;
  canceledOrderIds: string[];
  refundPendingOrderIds: string[];
}

/**
 * Executa a rotina de expiração automática de reservas (US07).
 * Transita pedidos em PendentePix, PendenteCartao ou AguardandoPagamento vencidos
 * (> 30 minutos) para Cancelado, restaura o saldo em sku_inventory e grava
 * job_run_id, expired_count e duration_ms em job_runs e logs JSON (RNF-02).
 */
export async function expireReservationsService(
  input: ExpireReservationsInput,
  repo: ExpirationRepository,
  logger: StructuredLogger
): Promise<ExpireReservationsResult> {
  const jobRunId = crypto.randomUUID();
  const requestId = input.requestId ?? jobRunId;
  const actorId = input.actorId ?? "scheduler";
  const actorRole = input.actorRole ?? "system";
  const startedAtMs = Date.now();
  const startedAtDate = input.now ?? new Date(startedAtMs);
  const cutoffIso = startedAtDate.toISOString();
  const batchSize = Math.min(Math.max(input.batchSize ?? 100, 1), 500);

  try {
    const outcome = await repo.withTransaction(async (tx) => {
      const expiredOrders = await repo.findExpiredOrdersForUpdate(tx, cutoffIso, batchSize);
      const canceled: string[] = [];
      const refundPending: string[] = [];

      for (const order of expiredOrders) {
        if (order.status === "PendenteRetirada" && order.paymentStatus === 'PAID') {
          const recorded = await repo.markPickupRefundPending(tx, order.orderId);
          if (!recorded) continue;

          await repo.insertAuditLog(tx, {
            requestId,
            actorId,
            actorRole,
            orderId: order.orderId,
            eventType: "PICKUP_EXPIRATION_REFUND_REQUIRED",
            beforeState: order.status,
            afterState: order.status,
            metadata: { payment_status: "REFUND_PENDING", inventory_restored: false },
          });
          logger.warn({
            request_id: requestId,
            actor_id: actorId,
            actor_role: actorRole,
            order_id: order.orderId,
            event_type: "PICKUP_EXPIRATION_REFUND_REQUIRED",
            before_state: order.status,
            after_state: order.status,
            timestamp: new Date().toISOString(),
          });
          refundPending.push(order.orderId);
          continue;
        }

        const transitioned = await repo.cancelOrderIfPending(tx, order.orderId);
        if (!transitioned) {
          // Pedido deixou de estar pendente concorrentemente (ex.: webhook aprovado); não devolve estoque.
          logger.warn({
            request_id: requestId,
            actor_id: actorId,
            actor_role: actorRole,
            order_id: order.orderId,
            event_type: "RESERVATION_EXPIRATION_SKIPPED",
            before_state: order.status,
            after_state: order.status,
            job_run_id: jobRunId,
            timestamp: new Date().toISOString(),
          });
          continue;
        }

        // Ordenação numérica crescente evita deadlocks quando pedidos compartilham os mesmos SKUs.
        const sortedItems = [...order.items].sort((a, b) =>
          a.skuId.localeCompare(b.skuId, undefined, { numeric: true })
        );

        const hasReservedStock = order.reservationExpiresAt != null;
        if (hasReservedStock) {
          for (const item of sortedItems) {
            await repo.restoreStock(tx, item.skuId, item.quantity);
          }
        }

        await repo.expirePendingPaymentIntents(tx, order.orderId);

        await repo.insertAuditLog(tx, {
          requestId,
          actorId,
          actorRole,
          orderId: order.orderId,
          eventType: "RESERVATION_EXPIRED",
          beforeState: order.status,
          afterState: "Cancelado",
          metadata: {
            job_run_id: jobRunId,
            restored_items: hasReservedStock ? sortedItems.length : 0,
          },
        });

        logger.info({
          request_id: requestId,
          actor_id: actorId,
          actor_role: actorRole,
          order_id: order.orderId,
          event_type: "RESERVATION_EXPIRED",
          before_state: order.status,
          after_state: "Cancelado",
          job_run_id: jobRunId,
          timestamp: new Date().toISOString(),
        });

        canceled.push(order.orderId);
      }

      return { canceled, refundPending };
    });
    const canceledOrderIds = outcome.canceled;
    const refundPendingOrderIds = outcome.refundPending;

    const durationMs = Math.max(0, Date.now() - startedAtMs);
    const finishedAtIso = new Date().toISOString();

    await repo.recordJobRun({
      jobRunId,
      jobName: RESERVATION_EXPIRATION_JOB_NAME,
      expiredCount: canceledOrderIds.length,
      durationMs,
      status: "COMPLETED",
      startedAt: startedAtDate.toISOString(),
      finishedAt: finishedAtIso,
      errorMessage: null,
    });

    logger.info({
      request_id: requestId,
      actor_id: actorId,
      actor_role: actorRole,
      order_id: null,
      event_type: "RESERVATION_EXPIRATION_JOB_COMPLETED",
      before_state: null,
      after_state: "COMPLETED",
      job_run_id: jobRunId,
      expired_count: canceledOrderIds.length,
      refund_pending_count: refundPendingOrderIds.length,
      duration_ms: durationMs,
      timestamp: finishedAtIso,
    });

    return {
      jobRunId,
      jobName: RESERVATION_EXPIRATION_JOB_NAME,
      expiredCount: canceledOrderIds.length,
      durationMs,
      canceledOrderIds,
      refundPendingOrderIds,
    };
  } catch (err) {
    const durationMs = Math.max(0, Date.now() - startedAtMs);
    const finishedAtIso = new Date().toISOString();
    const errorMessage = err instanceof Error ? err.message : "Falha ao executar job de expiração.";

    await repo
      .recordJobRun({
        jobRunId,
        jobName: RESERVATION_EXPIRATION_JOB_NAME,
        expiredCount: 0,
        durationMs,
        status: "FAILED",
        startedAt: startedAtDate.toISOString(),
        finishedAt: finishedAtIso,
        errorMessage,
      })
      .catch(() => undefined);

    logger.warn({
      request_id: requestId,
      actor_id: actorId,
      actor_role: actorRole,
      order_id: null,
      event_type: "RESERVATION_EXPIRATION_JOB_FAILED",
      before_state: null,
      after_state: "FAILED",
      job_run_id: jobRunId,
      expired_count: 0,
      duration_ms: durationMs,
      error_message: errorMessage,
      timestamp: finishedAtIso,
    });

    throw err;
  }
}
