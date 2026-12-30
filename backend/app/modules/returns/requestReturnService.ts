import { randomUUID } from 'node:crypto';
import type { StructuredLogger } from '../../core/logging_json.js';
import type {
  ReturnAuditEntry,
  ReturnRequestType,
  ReturnsRepository,
} from './returnsRepository.js';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export class ReturnRequestError extends Error {
  constructor(
    public readonly httpStatus: 400 | 403 | 404 | 409 | 422,
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'ReturnRequestError';
  }
}

export interface RequestReturnInput {
  orderId: string;
  requestType: ReturnRequestType;
  reason: string;
  requestId: string;
  now?: Date;
  actor: {
    id: string | null;
    role: 'cliente' | 'visitante' | 'atendente' | 'admin';
  };
}

export interface RequestReturnOutput {
  return_id: string;
  order_id: string;
  request_type: ReturnRequestType;
  status: 'SolicitacaoTroca';
  tracking_code: string;
  deadline_at: string;
  idempotent_replay: boolean;
}

class AuditedReturnRejection extends Error {
  constructor(
    public readonly returnError: ReturnRequestError,
    public readonly auditEntry: ReturnAuditEntry
  ) {
    super(returnError.message);
  }
}

/**
 * Abre solicitação de devolução (até 7 dias) ou troca (até 30 dias) após entrega (US09 / RN-02).
 * Em caso de prazo expirado, retorna HTTP 422 com `RETURN_WINDOW_EXPIRED` e `deadline_at`.
 */
export async function requestReturnService(
  repo: ReturnsRepository,
  logger: StructuredLogger,
  input: RequestReturnInput
): Promise<RequestReturnOutput> {
  const now = input.now ?? new Date();
  const windowDays: 7 | 30 = input.requestType === 'DEVOLUCAO' ? 7 : 30;
  const reason = input.reason.trim();

  return repo.withTransaction<RequestReturnOutput>(async (client) => {
    const order = await repo.lockOrderForReturn(client, input.orderId);
    if (!order) {
      throw new ReturnRequestError(404, 'ORDER_NOT_FOUND', 'Pedido não encontrado.');
    }

    // Garante que conta de cliente só abra solicitação para o próprio pedido (user_id ou customer_ref).
    const isOwner =
      Boolean(input.actor.id) &&
      (order.user_id === input.actor.id || order.customer_ref === input.actor.id);
    if (input.actor.role === 'cliente' && !isOwner) {
      throw new ReturnRequestError(403, 'FORBIDDEN_ORDER_OWNER', 'Acesso negado ao pedido.');
    }

    // Idempotência para reenvio da mesma solicitação em aberto.
    const existing = await repo.findExistingReturnByOrderAndType(
      client,
      order.order_id,
      input.requestType
    );
    if (existing) {
      return {
        return_id: existing.return_id,
        order_id: existing.order_id,
        request_type: existing.request_type,
        status: existing.status,
        tracking_code: existing.tracking_code,
        deadline_at: existing.deadline_at,
        idempotent_replay: true,
      };
    }

    if (order.status !== 'Entregue' || !order.delivered_at) {
      throw new AuditedReturnRejection(new ReturnRequestError(
        409,
        'ORDER_NOT_DELIVERED',
        'Apenas pedidos entregues podem abrir solicitação de troca ou devolução.'
      ), {
        request_id: input.requestId,
        actor_id: input.actor.id,
        actor_role: input.actor.role,
        order_id: order.order_id,
        event_type: 'RETURN_REQUEST_REJECTED',
        before_state: { status: order.status },
        after_state: { code: 'ORDER_NOT_DELIVERED' },
      });
    }

    const deliveredMs = Date.parse(order.delivered_at);
    const deadlineMs = deliveredMs + windowDays * MS_PER_DAY;
    const deadlineAtIso = new Date(deadlineMs).toISOString();

    if (now.getTime() > deadlineMs) {
      throw new AuditedReturnRejection(new ReturnRequestError(
        422,
        'RETURN_WINDOW_EXPIRED',
        `Prazo legal expirado para ${input.requestType === 'DEVOLUCAO' ? 'devolução (7 dias)' : 'troca (30 dias)'}.`,
        { deadline_at: deadlineAtIso, window_days: windowDays }
      ), {
        request_id: input.requestId,
        actor_id: input.actor.id,
        actor_role: input.actor.role,
        order_id: order.order_id,
        event_type: 'RETURN_WINDOW_EXPIRED',
        before_state: { status: order.status, delivered_at: order.delivered_at },
        after_state: {
          code: 'RETURN_WINDOW_EXPIRED',
          request_type: input.requestType,
          window_days: windowDays,
          deadline_at: deadlineAtIso,
        },
      });
    }

    const returnId = randomUUID();
    const prefix = input.requestType === 'DEVOLUCAO' ? 'DEV' : 'TRC';
    const trackingCode = `CMP-${prefix}-${order.order_id.slice(0, 8).toUpperCase()}-${now
      .getUTCFullYear()
      .toString()}${String(now.getUTCMonth() + 1).padStart(2, '0')}`;

    const record = await repo.insertReturnRequest(client, {
      returnId,
      orderId: order.order_id,
      requestType: input.requestType,
      reason,
      trackingCode,
      windowDaysLimit: windowDays,
      deadlineAtIso,
      actorId: input.actor.id,
      actorRole: input.actor.role,
    });

    const transitioned = await repo.transitionOrderToReturn(client, order.order_id);
    if (!transitioned) {
      throw new ReturnRequestError(409, 'ORDER_STATE_CONFLICT', 'Conflito ao atualizar pedido.');
    }

    await repo.appendAuditLog(client, {
      request_id: input.requestId,
      actor_id: input.actor.id,
      actor_role: input.actor.role,
      order_id: order.order_id,
      event_type: 'RETURN_REQUEST_CREATED',
      before_state: { status: 'Entregue' },
      after_state: {
        status: 'SolicitacaoTroca',
        return_id: record.return_id,
        request_type: record.request_type,
        tracking_code: record.tracking_code,
        deadline_at: deadlineAtIso,
      },
    });

    logger.info({
      request_id: input.requestId,
      actor_id: input.actor.id,
      actor_role: input.actor.role,
      order_id: order.order_id,
      event_type: 'RETURN_REQUEST_CREATED',
      return_id: record.return_id,
      tracking_code: record.tracking_code,
      deadline_at: deadlineAtIso,
      timestamp: now.toISOString(),
    });

    return {
      return_id: record.return_id,
      order_id: record.order_id,
      request_type: record.request_type,
      status: 'SolicitacaoTroca',
      tracking_code: record.tracking_code,
      deadline_at: deadlineAtIso,
      idempotent_replay: false,
    };
  }).catch(async (error) => {
    if (error instanceof AuditedReturnRejection) {
      await repo.withTransaction((client) => repo.appendAuditLog(client, error.auditEntry));
      throw error.returnError;
    }
    throw error;
  });
}
