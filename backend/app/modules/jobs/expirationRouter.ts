import crypto from "node:crypto";
import { NextFunction, Request, Response, Router } from "express";
import { z } from "zod";
import type { ExpirationRepository } from "./expirationRepository";
import {
  expireReservationsService,
  type StructuredLogger,
} from "./expireReservationsService";

export type ActorRole = "cliente" | "visitante" | "atendente" | "admin";

export interface ExpressJobRequest extends Request {
  requestId?: string;
  user?: {
    id: string;
    role: ActorRole;
  };
  auth?: {
    actorId: string;
    role: ActorRole;
  };
}

const triggerSchema = z.object({
  batch_size: z.number().int().min(1).max(500).optional(),
});

const listRunsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

function requireAdminRole(logger: StructuredLogger) {
  return (req: ExpressJobRequest, res: Response, next: NextFunction): void => {
    const requestId = req.requestId ?? req.header("x-request-id") ?? crypto.randomUUID();
    res.setHeader("x-request-id", requestId);
    req.requestId = requestId;

    const auth = req.auth ?? (req.user ? { actorId: req.user.id, role: req.user.role } : undefined);
    if (!auth?.actorId) {
      logger.warn({
        request_id: requestId,
        actor_id: null,
        actor_role: null,
        order_id: null,
        event_type: "JOB_ADMIN_UNAUTHORIZED",
        before_state: null,
        after_state: null,
        timestamp: new Date().toISOString(),
      });
      res.status(401).json({
        code: "UNAUTHORIZED",
        message: "Autenticação obrigatória.",
        request_id: requestId,
      });
      return;
    }

    // RBAC mínimo: somente perfil admin pode disparar ou auditar execuções de jobs.
    if (auth.role !== "admin") {
      logger.warn({
        request_id: requestId,
        actor_id: auth.actorId,
        actor_role: auth.role,
        order_id: null,
        event_type: "RBAC_FORBIDDEN",
        before_state: null,
        after_state: null,
        timestamp: new Date().toISOString(),
      });
      res.status(403).json({
        code: "FORBIDDEN",
        message: "Perfil sem permissão para gerenciar expiração de reservas.",
        request_id: requestId,
      });
      return;
    }

    next();
  };
}

/**
 * Roteador Express para execução manual e auditoria do job de expiração (US07).
 * Montar em `/jobs`: expõe POST /expire-reservations e GET /expire-reservations/runs.
 */
export function createExpirationJobsRouter(
  repo: ExpirationRepository,
  logger: StructuredLogger
): Router {
  const router = Router();
  const guard = requireAdminRole(logger);

  router.post("/expire-reservations", guard, async (req: ExpressJobRequest, res: Response) => {
    const requestId = req.requestId ?? crypto.randomUUID();
    const auth = req.auth ?? (req.user ? { actorId: req.user.id, role: req.user.role } : undefined);

    const parsed = triggerSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(422).json({
        code: "VALIDATION_ERROR",
        message: "Parâmetros inválidos para expiração de reservas.",
        details: parsed.error.flatten().fieldErrors,
        request_id: requestId,
      });
      return;
    }

    try {
      const result = await expireReservationsService(
        {
          requestId,
          actorId: auth!.actorId,
          actorRole: "admin",
          batchSize: parsed.data.batch_size,
        },
        repo,
        logger
      );

      res.status(200).json({
        job_run_id: result.jobRunId,
        job_name: result.jobName,
        expired_count: result.expiredCount,
        duration_ms: result.durationMs,
        canceled_order_ids: result.canceledOrderIds,
        refund_pending_order_ids: result.refundPendingOrderIds,
        request_id: requestId,
      });
    } catch {
      res.status(500).json({
        code: "INTERNAL_ERROR",
        message: "Falha ao executar job de expiração de reservas.",
        request_id: requestId,
      });
    }
  });

  router.get("/expire-reservations/runs", guard, async (req: ExpressJobRequest, res: Response) => {
    const requestId = req.requestId ?? crypto.randomUUID();
    const parsed = listRunsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(422).json({
        code: "VALIDATION_ERROR",
        message: "Parâmetro limit inválido.",
        details: parsed.error.flatten().fieldErrors,
        request_id: requestId,
      });
      return;
    }

    try {
      const runs = await repo.listRecentJobRuns(parsed.data.limit ?? 20);
      res.status(200).json({
        runs: runs.map((run) => ({
          job_run_id: run.jobRunId,
          job_name: run.jobName,
          expired_count: run.expiredCount,
          duration_ms: run.durationMs,
          status: run.status,
          started_at: run.startedAt,
          finished_at: run.finishedAt,
          error_message: run.errorMessage ?? null,
        })),
        request_id: requestId,
      });
    } catch {
      res.status(500).json({
        code: "INTERNAL_ERROR",
        message: "Falha ao consultar histórico de execuções do job.",
        request_id: requestId,
      });
    }
  });

  return router;
}
