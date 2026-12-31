import { Router, type Request, type Response, type NextFunction } from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';
import {
  cancelOrderService,
  CancellationError,
  confirmManualRefund,
  recordManualRefundIntervention,
  type RefundGateway,
  type StructuredLogger,
} from './cancelOrderService.js';
import type { CancellationRepository } from './cancellationRepository.js';
import {
  reprocessTerminalRefundOutbox,
  type ReprocessTerminalResult,
} from './refundOutboxWorker.js';

const cancelBodySchema = z.object({
  reason: z.string().trim().min(3).max(240).optional(),
  guest_token: z.string().trim().min(8).optional(),
  guest_otp: z.string().trim().min(4).max(12).optional(),
});
const manualRefundBodySchema = z.object({
  refund_reference: z.string().trim().min(1).max(128),
  justification: z.string().trim().min(5).max(500),
  evidence: z.string().trim().min(3).max(128).optional(),
  evidence_reference: z.string().trim().min(3).max(128).optional(),
  duplicate_confirmed: z.boolean().optional(),
  force_recovery: z.boolean().optional(),
  payment_intent_id: z.string().uuid().optional(),
});
const reprocessRefundBodySchema = z.object({
  reason: z.string().trim().min(5).max(500),
});
const manualInterventionBodySchema = z.object({
  evidence_reference: z.string().trim().min(3).max(128),
  justification: z.string().trim().min(5).max(500),
  reason: z.string().trim().min(5).max(500),
  decision: z.enum(['KEEP_PENDING_RECONCILIATION', 'MARK_MANUAL_REVIEW']),
});

export interface CancellationRequest extends Request {
  requestId?: string;
  user?: {
    id: string;
    role: 'cliente' | 'visitante' | 'atendente' | 'admin';
  };
}

/**
 * Rota REST da US08: POST /orders/:order_id/cancel
 * Aceita conta autenticada (dono/admin/atendente) ou visitante com token + OTP.
 */
export function createOrderCancellationRouter(deps: {
  repo: CancellationRepository;
  gateway: RefundGateway;
  logger: StructuredLogger;
  pool?: Pool;
  reprocessRefund?: (params: {
    orderId: string;
    actorId: string;
    requestId: string;
    reason: string;
  }) => Promise<ReprocessTerminalResult>;
}): Router {
  const router = Router();

  router.post(
    '/orders/:order_id/refund/confirm',
    async (req: CancellationRequest, res: Response, next: NextFunction): Promise<void> => {
      try {
        const requestId = req.requestId ?? String(req.header('x-request-id') ?? 'missing-req-id');
        res.setHeader('X-Request-Id', requestId);
        if (!req.user?.id) {
          res.status(401).json({ code: 'UNAUTHORIZED', message: 'Autenticação obrigatória.' });
          return;
        }
        if (req.user.role !== 'admin') {
          res.status(403).json({ code: 'FORBIDDEN', message: 'Somente admin pode registrar estorno manual.' });
          return;
        }

        const parsedBody = manualRefundBodySchema.safeParse(req.body ?? {});
        if (!parsedBody.success) {
          res.status(422).json({
            code: 'INVALID_REFUND_CONFIRMATION',
            message: 'Informe a referência real do estorno.',
            details: parsedBody.error.flatten(),
          });
          return;
        }

        const result = await confirmManualRefund(
          deps.repo,
          deps.logger,
          {
            orderId: req.params.order_id,
            requestId,
            actorId: req.user.id,
            refundReference: parsedBody.data.refund_reference,
            justification: parsedBody.data.justification,
            evidenceReference: parsedBody.data.evidence ?? parsedBody.data.evidence_reference,
            duplicateConfirmed: parsedBody.data.duplicate_confirmed,
            forceRecovery: parsedBody.data.force_recovery,
            paymentIntentId: parsedBody.data.payment_intent_id,
          },
          deps.gateway
        );
        res.status(200).json(result);
      } catch (err) {
        if (err instanceof CancellationError) {
          res.status(err.httpStatus).json({
            code: err.code,
            message: err.message,
            request_id: req.requestId,
          });
          return;
        }
        next(err);
      }
    }
  );

  router.post(
    '/orders/:order_id/refund/intervention',
    async (req: CancellationRequest, res: Response, next: NextFunction): Promise<void> => {
      try {
        const requestId = req.requestId ?? String(req.header('x-request-id') ?? 'missing-req-id');
        res.setHeader('X-Request-Id', requestId);
        if (!req.user?.id) {
          res.status(401).json({ code: 'UNAUTHORIZED', message: 'Autenticação obrigatória.' });
          return;
        }
        if (req.user.role !== 'admin') {
          res.status(403).json({
            code: 'FORBIDDEN',
            message: 'Somente admin pode registrar intervenção excepcional de estorno.',
          });
          return;
        }

        const parsedBody = manualInterventionBodySchema.safeParse(req.body ?? {});
        if (!parsedBody.success) {
          res.status(422).json({
            code: 'INVALID_INTERVENTION_PAYLOAD',
            message: 'Informe evidência, motivo, justificativa e decisão válidos.',
            details: parsedBody.error.flatten(),
          });
          return;
        }

        const result = await recordManualRefundIntervention(deps.repo, deps.logger, {
          orderId: req.params.order_id,
          requestId,
          actorId: req.user.id,
          evidenceReference: parsedBody.data.evidence_reference,
          justification: parsedBody.data.justification,
          reason: parsedBody.data.reason,
          decision: parsedBody.data.decision,
        });
        res.status(200).json(result);
      } catch (err) {
        if (err instanceof CancellationError) {
          res.status(err.httpStatus).json({
            code: err.code,
            message: err.message,
            request_id: req.requestId,
          });
          return;
        }
        next(err);
      }
    }
  );

  router.post(
    '/orders/:order_id/refund/reprocess',
    async (req: CancellationRequest, res: Response, next: NextFunction): Promise<void> => {
      try {
        const requestId = req.requestId ?? String(req.header('x-request-id') ?? 'missing-req-id');
        res.setHeader('X-Request-Id', requestId);
        if (!req.user?.id) {
          res.status(401).json({ code: 'UNAUTHORIZED', message: 'Autenticação obrigatória.' });
          return;
        }
        if (req.user.role !== 'admin') {
          res.status(403).json({
            code: 'FORBIDDEN',
            message: 'Somente admin pode autorizar reprocessamento de estorno.',
          });
          return;
        }

        const parsedBody = reprocessRefundBodySchema.safeParse(req.body ?? {});
        if (!parsedBody.success) {
          res.status(422).json({
            code: 'INVALID_REPROCESS_PAYLOAD',
            message: 'Informe uma justificativa válida (mínimo 5 caracteres).',
            details: parsedBody.error.flatten(),
          });
          return;
        }

        const handler = deps.reprocessRefund
          ? deps.reprocessRefund
          : deps.pool
            ? (p: { orderId: string; actorId: string; requestId: string; reason: string }) =>
                reprocessTerminalRefundOutbox({
                  pool: deps.pool!,
                  gateway: deps.gateway,
                  logger: deps.logger,
                  ...p,
                })
            : null;

        if (!handler) {
          res.status(503).json({
            code: 'REPROCESS_UNAVAILABLE',
            message: 'Serviço de reprocessamento não configurado.',
            request_id: requestId,
          });
          return;
        }

        const result = await handler({
          orderId: req.params.order_id,
          actorId: req.user.id,
          requestId,
          reason: parsedBody.data.reason,
        });
        res.status(200).json(result);
      } catch (err) {
        if (err instanceof CancellationError) {
          res.status(err.httpStatus).json({
            code: err.code,
            message: err.message,
            request_id: req.requestId,
          });
          return;
        }
        next(err);
      }
    }
  );

  router.post(
    '/orders/:order_id/cancel',
    async (req: CancellationRequest, res: Response, next: NextFunction): Promise<void> => {
      try {
        const requestId = req.requestId ?? String(req.header('x-request-id') ?? 'missing-req-id');
        res.setHeader('X-Request-Id', requestId);

        const parsedBody = cancelBodySchema.safeParse(req.body ?? {});
        if (!parsedBody.success) {
          res.status(422).json({
            code: 'INVALID_CANCELLATION_PAYLOAD',
            message: 'Dados de cancelamento inválidos.',
            details: parsedBody.error.flatten(),
          });
          return;
        }

        const role = req.user?.role ?? 'visitante';
        const guestToken = parsedBody.data.guest_token ?? req.header('x-guest-cancel-token') ?? undefined;
        const guestOtp = parsedBody.data.guest_otp ?? req.header('x-guest-otp') ?? undefined;

        if (!req.user?.id && (!guestToken || !guestOtp)) {
          res.status(401).json({
            code: 'UNAUTHORIZED',
            message: 'Autenticação por conta ou token/OTP de visitante é obrigatória.',
          });
          return;
        }

        const output = await cancelOrderService(deps.repo, deps.gateway, deps.logger, {
          orderId: req.params.order_id,
          requestId,
          reason: parsedBody.data.reason,
          actor: {
            id: req.user?.id ?? null,
            role,
            guestToken,
            guestOtp,
          },
        });

        res.status(output.status === 'Cancelado' ? 200 : 202).json(output);
      } catch (err) {
        if (err instanceof CancellationError) {
          res.status(err.httpStatus).json({
            code: err.code,
            message: err.message,
            request_id: req.requestId,
          });
          return;
        }
        next(err);
      }
    }
  );

  return router;
}
