import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { resolveRequestId } from '../../core/request_id.js';
import { requireRole, type AppRole } from '../../core/rbac.js';
import type { StructuredLogger } from '../../core/logging_json.js';
import { requestReturnService, ReturnRequestError } from './requestReturnService.js';
import type { ReturnsRepository } from './returnsRepository.js';

const createReturnSchema = z.object({
  request_type: z.enum(['DEVOLUCAO', 'TROCA']),
  reason: z.string().trim().min(5).max(500),
});

export interface ReturnsRequest extends Request {
  requestId?: string;
  user?: {
    id: string;
    role: AppRole;
  };
}

/**
 * Rota REST da US09: POST /orders/:order_id/returns
 * Valida RBAC via `backend/app/core/rbac.ts` e propaga `X-Request-Id`.
 */
export function createReturnsRouter(deps: {
  repo: ReturnsRepository;
  logger: StructuredLogger;
}): Router {
  const router = Router();
  const guard = requireRole(['cliente', 'atendente', 'admin']);

  router.post(
    '/orders/:order_id/returns',
    guard,
    async (req: ReturnsRequest, res: Response, next: NextFunction): Promise<void> => {
      try {
        const requestId = resolveRequestId(req);
        res.setHeader('X-Request-Id', requestId);

        const parsed = createReturnSchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          res.status(422).json({
            code: 'INVALID_RETURN_PAYLOAD',
            message: 'Informe request_type (DEVOLUCAO ou TROCA) e reason válidos.',
            details: parsed.error.flatten(),
          });
          return;
        }

        const output = await requestReturnService(deps.repo, deps.logger, {
          orderId: req.params.order_id,
          requestType: parsed.data.request_type,
          reason: parsed.data.reason,
          requestId,
          actor: {
            id: req.user?.id ?? null,
            role: req.user?.role ?? 'visitante',
          },
        });

        res.status(201).json(output);
      } catch (err) {
        if (err instanceof ReturnRequestError) {
          res.status(err.httpStatus).json({
            code: err.code,
            message: err.message,
            ...(err.details ?? {}),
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
