import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { resolveRequestId } from '../../core/request_id.js';
import { requireRole, type AppRole } from '../../core/rbac.js';
import type { StructuredLogger } from '../../core/logging_json.js';
import {
  confirmInspectionService,
  InspectionError,
  redeemExchangeVoucherService,
} from './confirmInspectionService.js';
import type { InspectionRepository } from './inspectionRepository.js';

const uuidSchema = z.string().uuid();

const confirmInspectionSchema = z
  .object({
    has_discrepancy: z.boolean().optional(),
    divergencia: z.boolean().optional(),
    discrepancy_notes: z.string().trim().max(1000).optional(),
  })
  .refine((data) => data.has_discrepancy !== undefined || data.divergencia !== undefined, {
    message: 'Informe has_discrepancy ou divergencia como booleano.',
  });

const redeemVoucherSchema = z.object({
  amount_cents: z.number().int().positive(),
  target_order_id: z.string().uuid().optional().nullable(),
  idempotency_key: z.string().trim().min(4).max(128).optional().nullable(),
});

export interface InspectionRequest extends Request {
  requestId?: string;
  user?: {
    id: string;
    role: AppRole;
  };
}

/**
 * Rota REST da US10:
 * - POST /returns/:return_id/inspection-confirm (RBAC: atendente, admin)
 * - GET  /vouchers/:code (RBAC: cliente, atendente, admin)
 * - POST /vouchers/:code/redeem (RBAC: cliente, atendente, admin)
 */
export function createInspectionRouter(deps: {
  repo: InspectionRepository;
  logger: StructuredLogger;
}): Router {
  const router = Router();
  const staffGuard = requireRole(['atendente', 'admin']);
  const voucherGuard = requireRole(['cliente', 'atendente', 'admin']);

  router.post(
    '/returns/:return_id/inspection-confirm',
    staffGuard,
    async (req: InspectionRequest, res: Response, next: NextFunction): Promise<void> => {
      try {
        const requestId = resolveRequestId(req);
        res.setHeader('X-Request-Id', requestId);

        if (!req.user?.id || (req.user.role !== 'atendente' && req.user.role !== 'admin')) {
          deps.logger.warn({
            request_id: requestId,
            actor_id: req.user?.id ?? null,
            actor_role: req.user?.role ?? null,
            order_id: null,
            event_type: 'INSPECTION_RBAC_DENIED',
            before_state: null,
            after_state: null,
            return_id: req.params.return_id ?? null,
            timestamp: new Date().toISOString(),
          });
          res.status(403).json({
            code: 'FORBIDDEN',
            message: 'Apenas atendente ou admin podem confirmar conferência física.',
            request_id: requestId,
          });
          return;
        }

        const parsedId = uuidSchema.safeParse(req.params.return_id);
        if (!parsedId.success) {
          res.status(422).json({
            code: 'INVALID_RETURN_ID',
            message: 'return_id deve ser um UUID válido.',
            request_id: requestId,
          });
          return;
        }

        const parsed = confirmInspectionSchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          res.status(422).json({
            code: 'INVALID_INSPECTION_PAYLOAD',
            message: 'Payload de conferência física inválido.',
            details: parsed.error.flatten(),
            request_id: requestId,
          });
          return;
        }

        const hasDiscrepancy = parsed.data.has_discrepancy ?? parsed.data.divergencia!;

        const output = await confirmInspectionService(deps.repo, deps.logger, {
          returnId: parsedId.data,
          hasDiscrepancy,
          discrepancyNotes: parsed.data.discrepancy_notes,
          requestId,
          actor: {
            id: req.user.id,
            role: req.user.role,
          },
        });

        res.status(200).json({ ...output, request_id: requestId });
      } catch (err) {
        if (err instanceof InspectionError) {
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

  router.get(
    '/vouchers/:code',
    voucherGuard,
    async (req: InspectionRequest, res: Response, next: NextFunction): Promise<void> => {
      try {
        const requestId = resolveRequestId(req);
        res.setHeader('X-Request-Id', requestId);

        if (!deps.repo.findVoucherByCode) {
          res.status(501).json({
            code: 'VOUCHER_LOOKUP_NOT_SUPPORTED',
            message: 'Consulta de vale-troca não configurada.',
            request_id: requestId,
          });
          return;
        }

        const code = String(req.params.code ?? '').trim().toUpperCase();
        const voucher = await deps.repo.findVoucherByCode(code);
        if (!voucher) {
          res.status(404).json({
            code: 'VOUCHER_NOT_FOUND',
            message: 'Vale-troca não encontrado.',
            request_id: requestId,
          });
          return;
        }

        if (req.user?.role === 'cliente' && voucher.owner_id !== req.user.id) {
          res.status(404).json({
            code: 'VOUCHER_NOT_FOUND',
            message: 'Vale-troca não encontrado.',
            request_id: requestId,
          });
          return;
        }

        const voucherResponse = { ...voucher };
        delete voucherResponse.owner_id;
        res.status(200).json({ voucher: voucherResponse, request_id: requestId });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    '/vouchers/:code/redeem',
    voucherGuard,
    async (req: InspectionRequest, res: Response, next: NextFunction): Promise<void> => {
      try {
        const requestId = resolveRequestId(req);
        res.setHeader('X-Request-Id', requestId);

        if (
          !req.user?.id ||
          (req.user.role !== 'cliente' &&
            req.user.role !== 'atendente' &&
            req.user.role !== 'admin')
        ) {
          res.status(403).json({
            code: 'FORBIDDEN',
            message: 'Perfil sem permissão para utilizar vale-troca.',
            request_id: requestId,
          });
          return;
        }

        const parsed = redeemVoucherSchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          res.status(422).json({
            code: 'INVALID_VOUCHER_REDEEM_PAYLOAD',
            message: 'Informe amount_cents positivo para uso do vale-troca.',
            details: parsed.error.flatten(),
            request_id: requestId,
          });
          return;
        }

        const output = await redeemExchangeVoucherService(deps.repo, deps.logger, {
          code: req.params.code,
          amountCents: parsed.data.amount_cents,
          targetOrderId: parsed.data.target_order_id ?? null,
          idempotencyKey: parsed.data.idempotency_key ?? null,
          requestId,
          actor: {
            id: req.user.id,
            role: req.user.role,
          },
        });

        const voucherResponse = { ...output.voucher };
        delete voucherResponse.owner_id;
        res.status(200).json({
          ...output,
          voucher: voucherResponse,
          request_id: requestId,
        });
      } catch (err) {
        if (err instanceof InspectionError) {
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
