import { randomUUID } from 'node:crypto';
import type { StructuredLogger } from '../../core/logging_json.js';
import type {
  ExchangeVoucherRecord,
  InspectionRepository,
  VoucherRedemptionRecord,
} from './inspectionRepository.js';

const VOUCHER_VALIDITY_DAYS = 90;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const ALLOWED_INSPECTION_STATES = new Set(['SolicitacaoTroca', 'EmConferencia']);

export class InspectionError extends Error {
  constructor(
    public readonly httpStatus: 400 | 403 | 404 | 409 | 422,
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'InspectionError';
  }
}

export interface ConfirmInspectionInput {
  returnId: string;
  hasDiscrepancy: boolean;
  discrepancyNotes?: string;
  requestId: string;
  now?: Date;
  actor: {
    id: string;
    role: 'atendente' | 'admin';
  };
}

export interface ConfirmInspectionOutput {
  inspection_id: string;
  order_id: string;
  return_id: string;
  order_status: 'EmAuditoria' | 'VoucherEmitido';
  voucher_blocked: boolean;
  voucher: ExchangeVoucherRecord | null;
}

export interface RedeemVoucherInput {
  code: string;
  amountCents: number;
  targetOrderId?: string | null;
  idempotencyKey?: string | null;
  requestId: string;
  now?: Date;
  actor: {
    id: string;
    role: 'cliente' | 'atendente' | 'admin';
  };
}

export interface RedeemVoucherOutput {
  voucher: ExchangeVoucherRecord;
  redemption: VoucherRedemptionRecord;
  idempotent_replay: boolean;
}

/**
 * Registra a conferência física de devolução/troca (US10).
 * - Se `hasDiscrepancy === true` (divergencia = true): bloqueia emissão do voucher e move o pedido para `EmAuditoria`.
 * - Se `hasDiscrepancy === false`: emite vale-troca único com validade de 90 dias e saldo residual.
 */
export async function confirmInspectionService(
  repo: InspectionRepository,
  logger: StructuredLogger,
  input: ConfirmInspectionInput
): Promise<ConfirmInspectionOutput> {
  const now = input.now ?? new Date();
  const notes = input.discrepancyNotes?.trim() || null;

  if (input.hasDiscrepancy && !notes) {
    logger.warn({
      request_id: input.requestId,
      actor_id: input.actor.id,
      actor_role: input.actor.role,
      order_id: null,
      event_type: 'INSPECTION_DISCREPANCY_NOTES_MISSING',
      before_state: null,
      after_state: null,
      return_id: input.returnId,
      timestamp: now.toISOString(),
    });
    throw new InspectionError(
      422,
      'DISCREPANCY_NOTES_REQUIRED',
      'Informe o laudo/observação de divergência para bloquear o pedido em auditoria.'
    );
  }

  return repo.withTransaction(async (client) => {
    const target = await repo.lockReturnAndOrder(client, input.returnId);
    if (!target) {
      throw new InspectionError(404, 'RETURN_NOT_FOUND', 'Solicitação de troca/devolução não encontrada.');
    }

    const existingInspection = repo.findInspectionByReturnId
      ? await repo.findInspectionByReturnId(client, target.return_id)
      : null;
    const existingVoucher = await repo.findVoucherByReturnId(client, target.return_id);

    // Idempotência para reenvio de conferência aprovada com voucher já emitido.
    if (existingVoucher || target.order_status === 'VoucherEmitido') {
      if (!input.hasDiscrepancy && existingVoucher) {
        return {
          inspection_id: existingInspection?.inspection_id ?? target.return_id,
          order_id: target.order_id,
          return_id: target.return_id,
          order_status: 'VoucherEmitido',
          voucher_blocked: false,
          voucher: existingVoucher,
        };
      }
      throw new InspectionError(
        409,
        'VOUCHER_ALREADY_ISSUED',
        'Vale-troca já foi emitido para esta solicitação.'
      );
    }

    // Impede emissão de vale-troca quando o pedido já está bloqueado em auditoria por divergência.
    if (target.order_status === 'EmAuditoria' || existingInspection?.has_discrepancy) {
      if (input.hasDiscrepancy && existingInspection?.has_discrepancy) {
        return {
          inspection_id: existingInspection.inspection_id,
          order_id: target.order_id,
          return_id: target.return_id,
          order_status: 'EmAuditoria',
          voucher_blocked: true,
          voucher: null,
        };
      }
      throw new InspectionError(
        409,
        'INSPECTION_LOCKED_IN_AUDIT',
        'Pedido bloqueado em EmAuditoria devido à divergência física.'
      );
    }

    if (
      !ALLOWED_INSPECTION_STATES.has(target.order_status) ||
      !ALLOWED_INSPECTION_STATES.has(target.return_status)
    ) {
      logger.warn({
        request_id: input.requestId,
        actor_id: input.actor.id,
        actor_role: input.actor.role,
        order_id: target.order_id,
        event_type: 'INSPECTION_REJECTED_STATE',
        before_state: { order_status: target.order_status, return_status: target.return_status },
        after_state: { order_status: target.order_status, return_status: target.return_status },
        timestamp: now.toISOString(),
      });
      throw new InspectionError(
        409,
        'INVALID_RETURN_STATE',
        `Pedido em estado ${target.order_status} não permite conferência física.`
      );
    }

    if (!input.hasDiscrepancy && (!Number.isFinite(target.total_cents) || target.total_cents <= 0)) {
      throw new InspectionError(
        422,
        'INVALID_VOUCHER_AMOUNT',
        'Valor do pedido inválido para emissão de vale-troca.'
      );
    }

    const inspectionId = randomUUID();
    await repo.insertInspection(client, {
      inspectionId,
      returnId: target.return_id,
      orderId: target.order_id,
      hasDiscrepancy: input.hasDiscrepancy,
      discrepancyNotes: notes,
      inspectedBy: input.actor.id,
      inspectorRole: input.actor.role,
    });

    if (input.hasDiscrepancy) {
      const transitioned = await repo.transitionOrderAndReturn(client, {
        orderId: target.order_id,
        returnId: target.return_id,
        orderStatus: 'EmAuditoria',
        returnStatus: 'EmConferencia',
      });
      if (!transitioned) {
        throw new InspectionError(409, 'INSPECTION_CONFLICT', 'Falha ao mover pedido para EmAuditoria.');
      }

      const beforeState = { order_status: target.order_status, return_status: target.return_status };
      const afterState = {
        order_status: 'EmAuditoria',
        return_status: 'EmConferencia',
        voucher_blocked: true,
        discrepancy_notes: notes,
      };

      await repo.appendAuditLog(client, {
        request_id: input.requestId,
        actor_id: input.actor.id,
        actor_role: input.actor.role,
        order_id: target.order_id,
        event_type: 'INSPECTION_DISCREPANCY_AUDIT_LOCK',
        before_state: beforeState,
        after_state: afterState,
      });

      logger.warn({
        request_id: input.requestId,
        actor_id: input.actor.id,
        actor_role: input.actor.role,
        order_id: target.order_id,
        event_type: 'INSPECTION_DISCREPANCY_AUDIT_LOCK',
        before_state: beforeState,
        after_state: afterState,
        inspection_id: inspectionId,
        timestamp: now.toISOString(),
      });

      return {
        inspection_id: inspectionId,
        order_id: target.order_id,
        return_id: target.return_id,
        order_status: 'EmAuditoria',
        voucher_blocked: true,
        voucher: null,
      };
    }

    const voucherId = randomUUID();
    const code = `VT-CMP-${target.order_id.slice(0, 8).toUpperCase()}-${voucherId
      .slice(0, 6)
      .toUpperCase()}`;
    const expiresAtIso = new Date(now.getTime() + VOUCHER_VALIDITY_DAYS * MS_PER_DAY).toISOString();

    const voucher = await repo.insertVoucher(client, {
      voucherId,
      code,
      orderId: target.order_id,
      returnId: target.return_id,
      amountCents: target.total_cents,
      expiresAtIso,
    });

    const transitioned = await repo.transitionOrderAndReturn(client, {
      orderId: target.order_id,
      returnId: target.return_id,
      orderStatus: 'VoucherEmitido',
      returnStatus: 'EmConferencia',
    });
    if (!transitioned) {
      throw new InspectionError(409, 'INSPECTION_CONFLICT', 'Falha ao atualizar status do pedido.');
    }

    const beforeState = { order_status: target.order_status, return_status: target.return_status };
    const afterState = {
      order_status: 'VoucherEmitido',
      return_status: 'EmConferencia',
      voucher_code: voucher.code,
      remaining_amount_cents: voucher.remaining_amount_cents,
      expires_at: voucher.expires_at,
    };

    await repo.appendAuditLog(client, {
      request_id: input.requestId,
      actor_id: input.actor.id,
      actor_role: input.actor.role,
      order_id: target.order_id,
      event_type: 'INSPECTION_APPROVED_VOUCHER_ISSUED',
      before_state: beforeState,
      after_state: afterState,
    });

    logger.info({
      request_id: input.requestId,
      actor_id: input.actor.id,
      actor_role: input.actor.role,
      order_id: target.order_id,
      event_type: 'INSPECTION_APPROVED_VOUCHER_ISSUED',
      before_state: beforeState,
      after_state: afterState,
      voucher_code: voucher.code,
      timestamp: now.toISOString(),
    });

    return {
      inspection_id: inspectionId,
      order_id: target.order_id,
      return_id: target.return_id,
      order_status: 'VoucherEmitido',
      voucher_blocked: false,
      voucher,
    };
  });
}

/**
 * Controla o uso parcial (ou integral) do saldo residual de um vale-troca emitido na US10.
 * Executa débito atômico em transação ACID mantendo saldo residual >= 0 (RNF-01) e logs RNF-02.
 */
export async function redeemExchangeVoucherService(
  repo: InspectionRepository,
  logger: StructuredLogger,
  input: RedeemVoucherInput
): Promise<RedeemVoucherOutput> {
  if (!repo.findVoucherByCodeForUpdate || !repo.applyVoucherRedemption) {
    throw new InspectionError(
      400,
      'VOUCHER_REDEMPTION_NOT_SUPPORTED',
      'Repositório não suporta resgate parcial de vale-troca.'
    );
  }

  if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
    throw new InspectionError(
      422,
      'INVALID_REDEEM_AMOUNT',
      'Valor de utilização do vale-troca deve ser inteiro positivo em centavos.'
    );
  }

  const now = input.now ?? new Date();
  const normalizedCode = input.code.trim().toUpperCase();

  const outcome = await repo.withTransaction<
    { ok: true; data: RedeemVoucherOutput } | { ok: false; error: InspectionError }
  >(async (client) => {
    const voucher = await repo.findVoucherByCodeForUpdate!(client, normalizedCode);
    if (!voucher) {
      throw new InspectionError(404, 'VOUCHER_NOT_FOUND', 'Vale-troca não encontrado.');
    }

    if (input.actor.role === 'cliente' && voucher.owner_id !== input.actor.id) {
      throw new InspectionError(404, 'VOUCHER_NOT_FOUND', 'Vale-troca não encontrado.');
    }

    if (input.idempotencyKey && repo.findRedemptionByIdempotencyKey) {
      const existing = await repo.findRedemptionByIdempotencyKey(client, input.idempotencyKey);
      if (
        existing &&
        (existing.voucher_id !== voucher.voucher_id ||
          existing.amount_cents !== input.amountCents ||
          existing.target_order_id !== (input.targetOrderId ?? null))
      ) {
        throw new InspectionError(
          409,
          'IDEMPOTENCY_KEY_REUSED',
          'A chave de idempotência já foi usada com conteúdo diferente.'
        );
      }
      if (existing) {
        return {
          ok: true,
          data: {
            voucher,
            redemption: existing,
            idempotent_replay: true,
          },
        };
      }
    }

    if (voucher.status === 'BLOCKED') {
      throw new InspectionError(409, 'VOUCHER_BLOCKED', 'Vale-troca bloqueado em auditoria.');
    }

    if (voucher.status === 'EXPIRED' || Date.parse(voucher.expires_at) <= now.getTime()) {
      if (voucher.status === 'ACTIVE' && repo.markVoucherExpired) {
        await repo.markVoucherExpired(client, voucher.voucher_id);
      }
      return {
        ok: false,
        error: new InspectionError(422, 'VOUCHER_EXPIRED', 'Vale-troca expirado.'),
      };
    }

    if (voucher.status === 'EXHAUSTED' || voucher.remaining_amount_cents <= 0) {
      throw new InspectionError(409, 'VOUCHER_EXHAUSTED', 'Saldo do vale-troca já esgotado.');
    }

    if (input.amountCents > voucher.remaining_amount_cents) {
      throw new InspectionError(
        409,
        'INSUFFICIENT_VOUCHER_BALANCE',
        `Saldo residual insuficiente (${voucher.remaining_amount_cents} centavos disponíveis).`
      );
    }

    const remainingAfter = voucher.remaining_amount_cents - input.amountCents;
    const nextStatus: 'ACTIVE' | 'EXHAUSTED' = remainingAfter === 0 ? 'EXHAUSTED' : 'ACTIVE';
    const redemptionId = randomUUID();

    const applied = await repo.applyVoucherRedemption!(client, {
      redemptionId,
      voucherId: voucher.voucher_id,
      targetOrderId: input.targetOrderId ?? null,
      amountCents: input.amountCents,
      nextStatus,
      idempotencyKey: input.idempotencyKey ?? null,
      redeemedBy: input.actor.id,
    });

    if (!applied) {
      throw new InspectionError(
        409,
        'INSUFFICIENT_VOUCHER_BALANCE',
        'Conflito ao debitar saldo residual do vale-troca.'
      );
    }

    const eventType = nextStatus === 'EXHAUSTED' ? 'VOUCHER_EXHAUSTED' : 'VOUCHER_PARTIALLY_REDEEMED';
    const beforeState = {
      voucher_code: voucher.code,
      status: voucher.status,
      remaining_amount_cents: voucher.remaining_amount_cents,
    };
    const afterState = {
      voucher_code: applied.voucher.code,
      status: applied.voucher.status,
      remaining_amount_cents: applied.voucher.remaining_amount_cents,
      redeemed_cents: input.amountCents,
    };

    await repo.appendAuditLog(client, {
      request_id: input.requestId,
      actor_id: input.actor.id,
      actor_role: input.actor.role,
      order_id: voucher.order_id,
      event_type: eventType,
      before_state: beforeState,
      after_state: afterState,
    });

    logger.info({
      request_id: input.requestId,
      actor_id: input.actor.id,
      actor_role: input.actor.role,
      order_id: voucher.order_id,
      event_type: eventType,
      before_state: beforeState,
      after_state: afterState,
      timestamp: now.toISOString(),
    });

    return {
      ok: true,
      data: {
        voucher: applied.voucher,
        redemption: applied.redemption,
        idempotent_replay: false,
      },
    };
  });

  if (!outcome.ok) {
    throw outcome.error;
  }

  return outcome.data;
}
