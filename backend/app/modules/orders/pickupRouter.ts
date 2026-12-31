import crypto from "node:crypto";
import { Request, Response, Router } from "express";
import { z } from "zod";
import { confirmPickupService, PickupDomainError, type StructuredLogger } from "./confirmPickupService";
import type { PickupRepository } from "./pickupRepository";

export type ActorRole = "cliente" | "visitante" | "atendente" | "admin";

export interface HttpRequest {
  headers: Record<string, string | undefined>;
  params: { order_id?: string };
  body?: {
    payment_settled?: unknown;
    payment_method?: unknown;
    amount_paid?: unknown;
    transaction_reference?: unknown;
    target_state?: unknown;
  };
  auth?: {
    actorId: string;
    role: ActorRole;
  };
}

export interface HttpResponse {
  status: number;
  body: Record<string, unknown>;
}

export interface ExpressPickupRequest extends Request {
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

const pickupConfirmBodySchema = z.object({
  payment_settled: z.boolean().optional(),
  payment_method: z.enum(["PIX", "CARD", "CASH"]).optional(),
  amount_paid: z.number().int().nonnegative().optional(),
  transaction_reference: z.string().trim().min(1).max(128).optional(),
  target_state: z.enum(["EmSeparacao", "Entregue"]).optional(),
});

/**
 * Handler REST para POST /orders/:order_id/pickup-confirm (US06b).
 * Aplica validação de payload (Zod), RBAC estrito (atendente/admin) e propaga request_id (RNF-02).
 */
export function createPickupConfirmHandler(repo: PickupRepository, logger: StructuredLogger) {
  return async function postOrderPickupConfirm(req: HttpRequest): Promise<HttpResponse> {
    const requestId = req.headers["x-request-id"] ?? crypto.randomUUID();
    const auth = req.auth;

    if (!auth?.actorId) {
      logger.warn({
        request_id: requestId,
        actor_id: null,
        actor_role: null,
        order_id: req.params.order_id ?? null,
        event_type: "PICKUP_UNAUTHORIZED",
        before_state: null,
        after_state: null,
        timestamp: new Date().toISOString(),
      });
      return {
        status: 401,
        body: { code: "UNAUTHORIZED", message: "Autenticação obrigatória.", request_id: requestId },
      };
    }

    // RBAC mínimo: apenas atendente e admin podem confirmar retirada e quitação presencial.
    if (auth.role !== "atendente" && auth.role !== "admin") {
      logger.warn({
        request_id: requestId,
        actor_id: auth.actorId,
        actor_role: auth.role,
        order_id: req.params.order_id ?? null,
        event_type: "RBAC_FORBIDDEN",
        before_state: null,
        after_state: null,
        timestamp: new Date().toISOString(),
      });
      return {
        status: 403,
        body: {
          code: "FORBIDDEN",
          message: "Perfil sem permissão para confirmar retirada no balcão.",
          request_id: requestId,
        },
      };
    }

    const orderId = req.params.order_id?.trim();
    if (!orderId || orderId.length > 128) {
      return {
        status: 400,
        body: { code: "INVALID_ORDER_ID", message: "order_id é obrigatório.", request_id: requestId },
      };
    }

    const parsedBody = pickupConfirmBodySchema.safeParse(req.body ?? {});
    if (!parsedBody.success) {
      return {
        status: 422,
        body: {
          code: "VALIDATION_ERROR",
          message: "Payload inválido para confirmação de retirada.",
          details: parsedBody.error.flatten().fieldErrors,
          request_id: requestId,
        },
      };
    }
    try {
      const result = await confirmPickupService(
        {
          requestId,
          orderId,
          actorId: auth.actorId,
          actorRole: auth.role,
          paymentSettled: parsedBody.data.payment_settled ?? false,
          paymentMethod: parsedBody.data.payment_method,
          amountPaidCents: parsedBody.data.amount_paid,
          transactionReference: parsedBody.data.transaction_reference,
          targetState: parsedBody.data.target_state,
        },
        repo,
        logger
      );

      return {
        status: 200,
        body: {
          order_id: result.orderId,
          previous_state: result.previousState,
          current_state: result.currentState,
          actor_id: result.actorId,
          payment_settled: result.paymentSettled,
          request_id: requestId,
        },
      };
    } catch (error) {
      if (error instanceof PickupDomainError) {
        return {
          status: error.statusCode,
          body: {
            code: error.code,
            message: error.message,
            request_id: requestId,
          },
        };
      }

      logger.warn({
        request_id: requestId,
        actor_id: auth.actorId,
        actor_role: auth.role,
        order_id: orderId,
        event_type: "PICKUP_CONFIRM_UNEXPECTED_ERROR",
        before_state: null,
        after_state: null,
        timestamp: new Date().toISOString(),
      });

      return {
        status: 500,
        body: {
          code: "INTERNAL_ERROR",
          message: "Falha inesperada ao confirmar retirada.",
          request_id: requestId,
        },
      };
    }
  };
}

/**
 * Roteador Express isolado para retirada no balcão (montar em `/orders`).
 * Expõe POST /:order_id/pickup-confirm com propagação de `x-request-id` e RBAC.
 */
export function createPickupRouter(repo: PickupRepository, logger: StructuredLogger): Router {
  const router = Router();
  const handler = createPickupConfirmHandler(repo, logger);

  router.post("/:order_id/pickup-confirm", async (req: ExpressPickupRequest, res: Response) => {
    const requestId = req.requestId ?? req.header("x-request-id") ?? crypto.randomUUID();
    res.setHeader("x-request-id", requestId);

    const auth = req.auth ?? (req.user ? { actorId: req.user.id, role: req.user.role } : undefined);
    const result = await handler({
      headers: { "x-request-id": requestId },
      params: { order_id: req.params.order_id },
      body: req.body,
      auth,
    });

    res.status(result.status).json(result.body);
  });

  return router;
}
