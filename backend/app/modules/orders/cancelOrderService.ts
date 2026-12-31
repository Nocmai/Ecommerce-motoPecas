import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type {
  CancellationAuditEntry,
  CancellationRepository,
} from './cancellationRepository.js';
import { consolidateRefundStatus } from './refundStatusConsolidation.js';

const CANCELLABLE_ORDER_STATES = new Set([
  'PendentePix',
  'PendenteCartao',
  'AguardandoPagamento',
  'PagamentoAprovado',
  'EmSeparacao',
  'PendenteRetirada',
]);

export interface RefundGateway {
  refundOrder(params: {
    orderId: string;
    amountCents: number;
    reason: string;
    requestId: string;
    paymentIntentId?: string | null;
  }): Promise<{ status: 'REFUNDED' | 'PENDING' | 'REJECTED' | 'UNKNOWN'; reference: string | null }>;
  getRefundStatus?(params: {
    orderId: string;
    reference?: string | null;
    paymentIntentId: string | null;
  }): Promise<{ status: 'REFUNDED' | 'PENDING' | 'REJECTED' | 'UNKNOWN'; reference: string | null }>;
}

export class RefundGatewayUnavailableError extends Error {
  constructor() {
    super('Provedor de estorno não configurado.');
    this.name = 'RefundGatewayUnavailableError';
  }
}

export interface StructuredLogger {
  info(payload: Record<string, unknown>): void;
  warn(payload: Record<string, unknown>): void;
}

export class CancellationError extends Error {
  constructor(
    public readonly httpStatus: 400 | 401 | 403 | 404 | 409 | 503,
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'CancellationError';
  }
}

export interface CancelOrderInput {
  orderId: string;
  requestId: string;
  reason?: string;
  actor: {
    id: string | null;
    role: 'cliente' | 'visitante' | 'atendente' | 'admin';
    guestToken?: string;
    guestOtp?: string;
  };
}

export interface CancelOrderOutput {
  order_id: string;
  status: string;
  refund_status: 'NOT_REQUIRED' | 'PENDING' | 'REFUNDED';
  refund_reference: string | null;
  inventory_restored: boolean;
  total_cents?: number;
}

export interface ConfirmManualRefundInput {
  orderId: string;
  requestId: string;
  actorId: string;
  refundReference: string;
  justification?: string;
  evidenceReference?: string;
  duplicateConfirmed?: boolean;
  forceRecovery?: boolean;
  paymentIntentId?: string;
}

export interface ConfirmManualRefundOutput {
  order_id: string;
  status: string;
  refund_status: 'PENDING' | 'REFUNDED';
  refund_reference: string;
  inventory_restored: boolean;
  confirmation_origin: 'MANUAL';
  provider_verified: boolean;
}

export interface ManualRefundInterventionInput {
  orderId: string;
  requestId: string;
  actorId: string;
  evidenceReference: string;
  justification: string;
  reason: string;
  decision: 'KEEP_PENDING_RECONCILIATION' | 'MARK_MANUAL_REVIEW';
}

export interface ManualRefundInterventionOutput {
  order_id: string;
  refund_status: 'PENDING';
  outbox_status: 'FAILED' | 'MANUAL_REVIEW' | null;
  decision: 'KEEP_PENDING_RECONCILIATION' | 'MARK_MANUAL_REVIEW';
  evidence_reference: string;
  recorded_by: string;
  recorded_at: string;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function safeEquals(expectedHash: string | null, candidate?: string): boolean {
  if (!expectedHash || !candidate) {
    return false;
  }
  const actual = Buffer.from(sha256(candidate), 'hex');
  const expected = Buffer.from(expectedHash, 'hex');
  if (actual.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(actual, expected);
}

class AuditedCancellationRejection extends Error {
  constructor(
    public readonly cancellationError: CancellationError,
    public readonly auditEntry: CancellationAuditEntry
  ) {
    super(cancellationError.message);
  }
}

/**
 * Cancela um pedido antes do despacho (US08), validando conta ou token/OTP de visitante,
 * bloqueando pedidos já entregues (409 -> US09) e estornando no gateway com devolução de estoque.
 */
export async function cancelOrderService(
  repo: CancellationRepository,
  gateway: RefundGateway,
  logger: StructuredLogger,
  input: CancelOrderInput
): Promise<CancelOrderOutput> {
  const reason = input.reason?.trim() || 'CUSTOMER_REQUESTED_CANCELLATION';

  return repo.withTransaction<CancelOrderOutput>(async (client) => {
    const order = await repo.lockOrderForCancellation(client, input.orderId);
    if (!order) {
      throw new CancellationError(404, 'ORDER_NOT_FOUND', 'Pedido não encontrado.');
    }

    // Validação de identidade/posse: conta própria, admin/atendente ou token/OTP de visitante.
    if (input.actor.role === 'visitante') {
      const otpExpired =
        !order.guest_otp_expires_at || Date.parse(order.guest_otp_expires_at) <= Date.now();
      const validToken = safeEquals(order.guest_cancel_token_hash, input.actor.guestToken);
      const validOtp = !otpExpired && safeEquals(order.guest_otp_hash, input.actor.guestOtp);

      if (!validToken || !validOtp) {
        throw new AuditedCancellationRejection(new CancellationError(
          403,
          'INVALID_GUEST_TOKEN_OR_OTP',
          'Token ou código OTP de visitante inválido ou expirado.'
        ), {
          request_id: input.requestId,
          actor_id: null,
          actor_role: 'visitante',
          order_id: order.order_id,
          event_type: 'ORDER_CANCEL_REJECTED',
          before_state: { status: order.status },
          after_state: { code: 'INVALID_GUEST_TOKEN_OR_OTP' },
        });
      }
    } else if (input.actor.role === 'cliente') {
      const isOwner =
        Boolean(input.actor.id) &&
        (order.user_id === input.actor.id || order.customer_ref === input.actor.id);
      if (!isOwner) {
        throw new CancellationError(403, 'FORBIDDEN_ORDER_OWNER', 'Acesso negado ao pedido.');
      }
    }

    // Pedido já entregue não cancela: deve seguir para troca/devolução (US09).
    if (order.status === 'Entregue') {
      throw new AuditedCancellationRejection(new CancellationError(
        409,
        'ORDER_ALREADY_DELIVERED',
        'Pedido já entregue; abra solicitação de troca ou devolução (US09).'
      ), {
        request_id: input.requestId,
        actor_id: input.actor.id,
        actor_role: input.actor.role,
        order_id: order.order_id,
        event_type: 'ORDER_CANCEL_REJECTED',
        before_state: { status: 'Entregue' },
        after_state: { code: 'ORDER_ALREADY_DELIVERED', next_story: 'US09' },
      });
    }

    // Idempotência com US07/cancelamentos prévios: não devolve estoque duas vezes.
    if (order.status === 'Cancelado') {
      return {
        order_id: order.order_id,
        status: 'Cancelado',
        refund_status:
          order.refund_status === 'REFUNDED' || order.refund_status === 'PENDING'
            ? order.refund_status
            : 'NOT_REQUIRED',
        refund_reference: order.refund_reference,
        inventory_restored: false,
      };
    }

    if (!CANCELLABLE_ORDER_STATES.has(order.status)) {
      throw new AuditedCancellationRejection(new CancellationError(
        409,
        'ORDER_STATE_CONFLICT',
        'Pedido não pode ser cancelado no estado atual.'
      ), {
        request_id: input.requestId,
        actor_id: input.actor.id,
        actor_role: input.actor.role,
        order_id: order.order_id,
        event_type: 'ORDER_CANCEL_REJECTED',
        before_state: { status: order.status },
        after_state: { code: 'ORDER_STATE_CONFLICT' },
      });
    }

    const requiresRefund =
      order.status === 'PendenteRetirada'
        ? order.payment_status === 'PAID' || order.payment_status === 'REFUND_PENDING'
        : order.payment_status === 'PAID' ||
          order.payment_status === 'REFUND_PENDING' ||
          ['PagamentoAprovado', 'EmSeparacao'].includes(order.status);
    const restoreReservedInventory =
      order.reservation_expires_at != null || requiresRefund;
    let refundStatus: 'NOT_REQUIRED' | 'PENDING' | 'REFUNDED' = 'NOT_REQUIRED';
    let refundReference: string | null = null;

    if (requiresRefund) {
      // Persistir o estado pendente e o outbox antes de qualquer chamada externa.
      // A chamada ao gateway acontece somente após o COMMIT da transação local.
      const settledPaymentIntentId = repo.findSettledPaymentIntent
        ? await repo.findSettledPaymentIntent(client, order.order_id)
        : null;
      if (repo.markRefundPending) {
        const recorded = await repo.markRefundPending(client, {
          orderId: order.order_id,
          refundReference: null,
        });
        if (!recorded) {
          throw new CancellationError(409, 'ORDER_STATE_CONFLICT', 'Conflito ao registrar estorno pendente.');
        }
        if (repo.enqueueRefundOutbox) {
          await repo.enqueueRefundOutbox(client, {
            orderId: order.order_id,
            amountCents: order.total_cents,
            reason,
            idempotencyKey: settledPaymentIntentId
              ? `refund-${settledPaymentIntentId}`
              : `refund-${order.order_id}`,
            paymentIntentId: settledPaymentIntentId,
          });
        }
        await repo.appendAuditLog(client, {
          request_id: input.requestId,
          actor_id: input.actor.id,
          actor_role: input.actor.role,
          order_id: order.order_id,
          event_type: 'ORDER_REFUND_PENDING',
          before_state: { status: order.status, payment_status: order.payment_status },
          after_state: { status: order.status, payment_status: 'REFUND_PENDING' },
        });
        return {
          order_id: order.order_id,
          status: order.status,
          refund_status: 'PENDING',
          refund_reference: null,
          inventory_restored: false,
          total_cents: order.total_cents,
        };
      }

      let refund: Awaited<ReturnType<RefundGateway['refundOrder']>>;
      try {
        refund = await gateway.refundOrder({
          orderId: order.order_id,
          amountCents: order.total_cents,
          reason,
          requestId: input.requestId,
          paymentIntentId: settledPaymentIntentId,
        });
      } catch (err) {
        if (!(err instanceof RefundGatewayUnavailableError)) throw err;
        refund = { status: 'PENDING', reference: '' };
      }

      if (refund.status !== 'REFUNDED') {
        const refundReference = refund.reference?.trim() || null;
        const recorded = await repo.markRefundPending(client, {
          orderId: order.order_id,
          refundReference,
        });
        if (!recorded) {
          throw new CancellationError(409, 'ORDER_STATE_CONFLICT', 'Conflito ao registrar estorno pendente.');
        }
        await repo.appendAuditLog(client, {
          request_id: input.requestId,
          actor_id: input.actor.id,
          actor_role: input.actor.role,
          order_id: order.order_id,
          event_type: 'ORDER_REFUND_PENDING',
          before_state: { status: order.status, payment_status: order.payment_status },
          after_state: { status: order.status, payment_status: 'REFUND_PENDING' },
        });
        logger.warn({
          request_id: input.requestId,
          actor_id: input.actor.id,
          actor_role: input.actor.role,
          order_id: order.order_id,
          event_type: 'ORDER_REFUND_PENDING',
          before_state: order.status,
          after_state: order.status,
          timestamp: new Date().toISOString(),
        });
        return {
          order_id: order.order_id,
          status: order.status,
          refund_status: 'PENDING',
          refund_reference: refundReference,
          inventory_restored: false,
        };
      }

      if (!refund.reference) {
        throw new CancellationError(503, 'INVALID_REFUND_CONFIRMATION', 'Estorno confirmado sem referência.');
      }
      refundStatus = refund.status;
      refundReference = refund.reference;
    }

    const updated = await repo.markOrderCancelled(client, {
      orderId: order.order_id,
      reason,
      refundStatus,
      refundReference,
    });

    if (!updated) {
      throw new CancellationError(409, 'ORDER_STATE_CONFLICT', 'Conflito de estado ao cancelar.');
    }

    // Pedidos em PagamentoAprovado/EmSeparacao tiveram baixa efetiva e exigem devolução.
    let inventoryRestored = false;
    if (restoreReservedInventory) {
      await repo.restoreInventoryItems(client, order.items, {
        type: 'CANCELLATION',
        id: `cancellation-${order.order_id}`,
        orderId: order.order_id,
      });
      inventoryRestored = true;
    }

    await repo.appendAuditLog(client, {
      request_id: input.requestId,
      actor_id: input.actor.id,
      actor_role: input.actor.role,
      order_id: order.order_id,
      event_type: 'ORDER_CANCELLED',
      before_state: { status: order.status, refund_status: order.refund_status },
      after_state: {
        status: 'Cancelado',
        refund_status: refundStatus,
        refund_reference: refundReference,
        inventory_restored: inventoryRestored,
      },
    });

    logger.info({
      request_id: input.requestId,
      actor_id: input.actor.id,
      actor_role: input.actor.role,
      order_id: order.order_id,
      event_type: 'ORDER_CANCELLED',
      before_state: order.status,
      after_state: 'Cancelado',
      refund_status: refundStatus,
      timestamp: new Date().toISOString(),
    });

    return {
      order_id: order.order_id,
      status: 'Cancelado',
      refund_status: refundStatus,
      refund_reference: refundReference,
      inventory_restored: inventoryRestored,
    };
    }).catch(async (error) => {
      if (error instanceof AuditedCancellationRejection) {
        await repo.withTransaction((client) => repo.appendAuditLog(client, error.auditEntry));
        throw error.cancellationError;
      }
      throw error;
    });
}

export async function confirmManualRefund(
  repo: CancellationRepository,
  logger: StructuredLogger,
  input: ConfirmManualRefundInput,
  gateway?: RefundGateway
): Promise<ConfirmManualRefundOutput> {
  const justification = input.justification?.trim();
  if (!justification || justification.length < 5) {
    throw new CancellationError(
      400,
      'INVALID_REFUND_JUSTIFICATION',
      'Justificativa obrigatória com pelo menos 5 caracteres para confirmação manual.'
    );
  }

  const requestedReference = input.refundReference.trim();
  if (!requestedReference) {
    throw new CancellationError(
      400,
      'INVALID_REFUND_CONFIRMATION',
      'Referência externa do estorno é obrigatória.'
    );
  }

  const outboxPre = repo.findRefundOutboxByOrderId
    ? await repo.findRefundOutboxByOrderId(input.orderId, input.paymentIntentId)
    : null;

  await repo.withTransaction(async (client) => {
    const order = await repo.lockOrderForCancellation(client, input.orderId);
    if (!order) {
      throw new CancellationError(404, 'ORDER_NOT_FOUND', 'Pedido não encontrado.');
    }
    if (
      (order.status === 'Cancelado' && order.payment_status === 'REFUNDED') ||
      order.refund_status === 'REFUNDED' ||
      outboxPre?.status === 'REFUNDED'
    ) {
      throw new CancellationError(
        409,
        'REFUND_ALREADY_CONFIRMED',
        'Estorno já confirmado anteriormente; não é permitido confirmar novamente.'
      );
    }
    const outbox = repo.lockRefundOutboxForOrder
      ? await repo.lockRefundOutboxForOrder(client, input.orderId, input.paymentIntentId)
      : null;
    if (outbox?.status === 'IN_PROGRESS') {
      const nowMs = Date.now();
      const hasActiveLease = outbox.lease_until
        ? new Date(outbox.lease_until).getTime() > nowMs
        : outbox.locked_at
          ? nowMs - new Date(outbox.locked_at).getTime() < 5 * 60 * 1000
          : false;
      if (hasActiveLease) {
        throw new CancellationError(
          409,
          'REFUND_WORKER_LEASE_ACTIVE',
          'Estorno está em processamento automático por um worker com lease ativo.'
        );
      }
    }
  });

  // Consulta o provedor fora da transação PostgreSQL; falha de comunicação não permite confirmar REFUNDED.
  let reconciled: Awaited<ReturnType<NonNullable<RefundGateway['getRefundStatus']>>>;
  if (!gateway?.getRefundStatus) {
    reconciled = { status: 'UNKNOWN', reference: null };
  } else {
    try {
      reconciled = await gateway.getRefundStatus({
        orderId: input.orderId,
        reference: outboxPre?.provider_reference ?? requestedReference,
        paymentIntentId: input.paymentIntentId ?? outboxPre?.payment_intent_id ?? null,
      });
    } catch (error) {
      logger.warn({
        request_id: input.requestId,
        actor_id: input.actorId,
        actor_role: 'admin',
        order_id: input.orderId,
        event_type: 'REFUND_MANUAL_CHECK_FAILED',
        message: error instanceof Error ? error.name : 'PROVIDER_UNAVAILABLE',
        timestamp: new Date().toISOString(),
      });
      reconciled = { status: 'UNKNOWN', reference: null };
    }
  }

  if (reconciled.status === 'PENDING') {
    await repo.withTransaction(async (client) => {
      const order = await repo.lockOrderForCancellation(client, input.orderId);
      if (!order) {
        throw new CancellationError(404, 'ORDER_NOT_FOUND', 'Pedido não encontrado.');
      }
      const outbox = repo.lockRefundOutboxForOrder
        ? await repo.lockRefundOutboxForOrder(client, input.orderId, input.paymentIntentId)
        : null;
      if (outbox && repo.recordRefundOutboxProviderCheck) {
        await repo.recordRefundOutboxProviderCheck(client, {
          orderId: order.order_id,
          providerReference: reconciled.reference ?? outbox.provider_reference,
          providerResult: 'PENDING',
          errorMessage: 'REFUND_STILL_PENDING',
        });
      }
    });
    throw new CancellationError(
      409,
      'REFUND_STILL_PENDING',
      'O estorno ainda está pendente no provedor e não pode ser confirmado como concluído.'
    );
  }

  if (reconciled.status === 'UNKNOWN') {
    // A baixa manual é permitida abaixo somente após evidência e declaração explícita.
  }

  if (reconciled.status === 'REJECTED') {
    await repo.withTransaction(async (client) => {
      const order = await repo.lockOrderForCancellation(client, input.orderId);
      if (!order) {
        throw new CancellationError(404, 'ORDER_NOT_FOUND', 'Pedido não encontrado.');
      }
      const outbox = repo.lockRefundOutboxForOrder
        ? await repo.lockRefundOutboxForOrder(client, input.orderId, input.paymentIntentId)
        : null;
      if (outbox && repo.recordRefundOutboxProviderCheck) {
        await repo.recordRefundOutboxProviderCheck(client, {
          orderId: order.order_id,
          providerReference: reconciled.reference ?? outbox.provider_reference,
          providerResult: 'REJECTED',
          markRejected: true,
          errorMessage: 'REFUND_REJECTED_BY_PROVIDER',
        });
      }
      await consolidateRefundStatus(client, order.order_id);
    });
    throw new CancellationError(
      409,
      'REFUND_REJECTED_BY_PROVIDER',
      'O provedor de pagamento rejeitou o estorno informado.'
    );
  }

  const manualAmbiguous = reconciled.status === 'UNKNOWN';
  const evidenceReference = input.evidenceReference?.trim();
  if (manualAmbiguous) {
    if (!evidenceReference || evidenceReference.length < 3) {
      throw new CancellationError(
        400,
        'REFUND_MANUAL_EVIDENCE_REQUIRED',
        'Baixa manual exige evidência da conferência do estorno.'
      );
    }
    if (input.duplicateConfirmed !== true) {
      throw new CancellationError(
        400,
        'REFUND_DUPLICATE_CONFIRMATION_REQUIRED',
        'Baixa manual exige declaração explícita de que o estorno não está duplicado.'
      );
    }
  }

  const verifiedReference = reconciled.status === 'REFUNDED'
    ? (reconciled.reference?.trim() || outboxPre?.provider_reference?.trim() || '')
    : (reconciled.reference?.trim() || outboxPre?.provider_reference?.trim() || requestedReference);
  if (!verifiedReference) {
    throw new CancellationError(
      409,
      'INVALID_REFUND_CONFIRMATION',
      'O provedor não retornou referência externa verificável para o estorno.'
    );
  }

  return repo.withTransaction(async (client) => {
    // Ordem canônica de bloqueio: orders -> refund_outbox -> inventory_movements/sku_inventory
    const order = await repo.lockOrderForCancellation(client, input.orderId);
    if (!order) {
      throw new CancellationError(404, 'ORDER_NOT_FOUND', 'Pedido não encontrado.');
    }

    const outbox = repo.lockRefundOutboxForOrder
      ? await repo.lockRefundOutboxForOrder(client, input.orderId, input.paymentIntentId)
      : null;

    if (
      (order.status === 'Cancelado' && order.payment_status === 'REFUNDED') ||
      outbox?.status === 'REFUNDED'
    ) {
      throw new CancellationError(
        409,
        'REFUND_ALREADY_CONFIRMED',
        'Estorno já confirmado anteriormente; não é permitido confirmar novamente.'
      );
    }

    if (outbox && outbox.status === 'IN_PROGRESS') {
      const nowMs = Date.now();
      const hasActiveLease = outbox.lease_until
        ? new Date(outbox.lease_until).getTime() > nowMs
        : outbox.locked_at
          ? nowMs - new Date(outbox.locked_at).getTime() < 5 * 60 * 1000
          : false;
      // force_recovery nunca pode ignorar um lease ativo de worker.
      if (hasActiveLease) {
        throw new CancellationError(
          409,
          'REFUND_WORKER_LEASE_ACTIVE',
          'Estorno está em processamento automático por um worker com lease ativo.'
        );
      }
    }

    if (
      order.refund_status !== 'PENDING' ||
      !(
        order.payment_status === 'REFUND_PENDING' ||
        (order.payment_status === 'PAID' && outbox?.payment_intent_id != null)
      )
    ) {
      throw new CancellationError(
        409,
        'REFUND_NOT_PENDING',
        'O pedido não possui estorno pendente para confirmação.'
      );
    }

    const updated = await repo.markRefundConfirmed(client, {
      orderId: order.order_id,
      refundReference: verifiedReference,
      ...(outbox?.id ? { outboxId: outbox.id } : {}),
    });
    if (!updated) {
      throw new CancellationError(409, 'ORDER_STATE_CONFLICT', 'Conflito ao confirmar o estorno.');
    }

    const recoveryLeaseToken = input.forceRecovery ? randomUUID() : undefined;
    if ((outbox || !repo.lockRefundOutboxForOrder) && repo.confirmRefundOutboxManually) {
      const outboxClosed = await repo.confirmRefundOutboxManually(client, {
        orderId: order.order_id,
        refundReference: verifiedReference,
        confirmedBy: input.actorId,
        requestId: input.requestId,
        justification,
        evidenceReference,
        duplicateConfirmed: input.duplicateConfirmed,
        recoveryLeaseToken,
        ...(outbox?.id ? { outboxId: outbox.id } : {}),
      });
      if (!outboxClosed) {
        throw new CancellationError(409, 'ORDER_STATE_CONFLICT', 'Outbox já processado ou com lease ativo.');
      }
    }
    await consolidateRefundStatus(client, order.order_id);

    const inventoryRestored =
      outbox?.reason !== 'LATE_PAYMENT_DUPLICATE' &&
      order.status !== 'Entregue' &&
      order.status !== 'Cancelado' &&
      (order.reservation_expires_at != null ||
        ['PagamentoAprovado', 'EmSeparacao', 'PendenteRetirada'].includes(order.status));
    if (inventoryRestored) {
      await repo.restoreInventoryItems(client, order.items, {
        type: 'MANUAL_REFUND',
        id: `manual-refund-${order.order_id}`,
        orderId: order.order_id,
      });
    }

    const confirmedAt = new Date().toISOString();
    await repo.appendAuditLog(client, {
      request_id: input.requestId,
      actor_id: input.actorId,
      actor_role: 'admin',
      order_id: order.order_id,
      event_type: 'ORDER_REFUND_CONFIRMED',
      before_state: {
        status: order.status,
        payment_status: 'REFUND_PENDING',
        outbox_status: outbox?.status ?? null,
      },
      after_state: {
        status: outbox?.reason === 'LATE_PAYMENT_DUPLICATE' ? order.status : (order.status === 'Entregue' ? 'Entregue' : 'Cancelado'),
        payment_status: outbox?.reason === 'LATE_PAYMENT_DUPLICATE'
          ? 'PAID'
          : (order.status === 'Entregue' ? 'PAID' : 'REFUNDED'),
        refund_reference: verifiedReference,
        confirmation_origin: 'MANUAL',
        confirmed_by: input.actorId,
        confirmed_at: confirmedAt,
        justification,
        evidence_reference: evidenceReference ?? null,
        duplicate_confirmed: input.duplicateConfirmed ?? false,
        provider_verified: !manualAmbiguous,
        force_recovery: Boolean(input.forceRecovery),
      },
    });

    logger.info({
      request_id: input.requestId,
      actor_id: input.actorId,
      actor_role: 'admin',
      order_id: order.order_id,
      event_type: 'ORDER_REFUND_CONFIRMED',
      before_state: order.status,
      after_state: 'Cancelado',
      confirmation_origin: 'MANUAL',
      provider_verified: !manualAmbiguous,
      inventory_restored: inventoryRestored,
      timestamp: confirmedAt,
    });

    return {
      order_id: order.order_id,
      status: outbox?.reason === 'LATE_PAYMENT_DUPLICATE' ? order.status : 'Cancelado',
      refund_status: outbox?.reason === 'LATE_PAYMENT_DUPLICATE'
        ? (await repo.findRefundOutboxByOrderId?.(order.order_id))?.status === 'REFUNDED'
          ? 'REFUNDED'
          : 'PENDING'
        : 'REFUNDED',
      refund_reference: verifiedReference,
      inventory_restored: inventoryRestored,
      confirmation_origin: 'MANUAL',
      provider_verified: !manualAmbiguous,
    };
  });
}

/**
 * Registra intervenção administrativa excepcional quando o provedor não está disponível ou
 * retorna resultado ambíguo, sem promover o pedido a REFUNDED sem comprovação financeira.
 */
export async function recordManualRefundIntervention(
  repo: CancellationRepository,
  logger: StructuredLogger,
  input: ManualRefundInterventionInput
): Promise<ManualRefundInterventionOutput> {
  const justification = input.justification.trim();
  const reason = input.reason.trim();
  const evidenceReference = input.evidenceReference.trim();

  if (justification.length < 5) {
    throw new CancellationError(400, 'INVALID_REFUND_JUSTIFICATION', 'Justificativa obrigatória com pelo menos 5 caracteres.');
  }
  if (reason.length < 5) {
    throw new CancellationError(400, 'INVALID_INTERVENTION_REASON', 'Motivo da intervenção obrigatório com pelo menos 5 caracteres.');
  }
  if (evidenceReference.length < 3) {
    throw new CancellationError(400, 'INVALID_INTERVENTION_EVIDENCE', 'Evidência ou referência verificável obrigatória.');
  }

  return repo.withTransaction(async (client) => {
    const order = await repo.lockOrderForCancellation(client, input.orderId);
    if (!order) {
      throw new CancellationError(404, 'ORDER_NOT_FOUND', 'Pedido não encontrado.');
    }

    const outbox = repo.lockRefundOutboxForOrder
      ? await repo.lockRefundOutboxForOrder(client, input.orderId)
      : null;

    if (
      (order.status === 'Cancelado' && order.payment_status === 'REFUNDED') ||
      outbox?.status === 'REFUNDED'
    ) {
      throw new CancellationError(409, 'REFUND_ALREADY_CONFIRMED', 'Estorno já confirmado anteriormente.');
    }

    if (outbox && outbox.status === 'IN_PROGRESS') {
      const nowMs = Date.now();
      const hasActiveLease = outbox.lease_until
        ? new Date(outbox.lease_until).getTime() > nowMs
        : outbox.locked_at
          ? nowMs - new Date(outbox.locked_at).getTime() < 5 * 60 * 1000
          : false;
      if (hasActiveLease) {
        throw new CancellationError(409, 'REFUND_WORKER_LEASE_ACTIVE', 'Estorno em processamento por worker ativo.');
      }
    }

    if (order.payment_status !== 'REFUND_PENDING') {
      throw new CancellationError(409, 'REFUND_NOT_PENDING', 'O pedido não possui estorno pendente.');
    }

    let nextOutboxStatus: 'FAILED' | 'MANUAL_REVIEW' | null = null;
    if (outbox && repo.recordManualIntervention) {
      const updated = await repo.recordManualIntervention(client, {
        orderId: order.order_id,
        actorId: input.actorId,
        evidenceReference,
        justification,
        decision: input.decision,
      });
      if (!updated) {
        throw new CancellationError(409, 'ORDER_STATE_CONFLICT', 'Não foi possível registrar intervenção no Outbox.');
      }
      nextOutboxStatus = input.decision === 'MARK_MANUAL_REVIEW' ? 'MANUAL_REVIEW' : 'FAILED';
    }
    await consolidateRefundStatus(client, order.order_id);

    const recordedAt = new Date().toISOString();
    await repo.appendAuditLog(client, {
      request_id: input.requestId,
      actor_id: input.actorId,
      actor_role: 'admin',
      order_id: order.order_id,
      event_type: 'REFUND_ADMIN_INTERVENTION',
      before_state: {
        order_status: order.status,
        payment_status: order.payment_status,
        outbox_status: outbox?.status ?? null,
      },
      after_state: {
        order_status: order.status,
        payment_status: 'REFUND_PENDING',
        outbox_status: nextOutboxStatus,
        decision: input.decision,
        reason,
        justification,
        evidence_reference: evidenceReference,
        recorded_by: input.actorId,
        recorded_at: recordedAt,
      },
    });

    logger.info({
      request_id: input.requestId,
      actor_id: input.actorId,
      actor_role: 'admin',
      order_id: order.order_id,
      event_type: 'REFUND_ADMIN_INTERVENTION',
      decision: input.decision,
      timestamp: recordedAt,
    });

    return {
      order_id: order.order_id,
      refund_status: 'PENDING',
      outbox_status: nextOutboxStatus,
      decision: input.decision,
      evidence_reference: evidenceReference,
      recorded_by: input.actorId,
      recorded_at: recordedAt,
    };
  });
}
