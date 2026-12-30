import crypto from "node:crypto";
import { OutOfStockConflictError } from "./service";
import {
  CheckoutOrderPayload,
  CheckoutOrderValidationError,
  FulfillmentMode,
  maskCpfForLog,
  PickupPaymentNotAllowedError,
  validateCheckoutOrderPayload,
} from "./us05a_orders_validator";

export interface OrdersCheckoutRepository {
  createOrderWithConsent(params: {
    requestId: string;
    customerId: string | null;
    actorRole?: "cliente" | "visitante" | "atendente" | "admin";
    fullName: string;
    cpfNormalized: string;
    cpfValidated: boolean;
    emailNormalized: string;
    phoneNormalized: string;
    address: CheckoutOrderPayload["address"] & { zip_code: string };
    consentVersion: string;
    consentTimestamp: string;
    fulfillmentMode?: FulfillmentMode;
    items: Array<{ sku_variant_id: string; quantity: number }>;
  }): Promise<{ orderId: string; status: string; consentTimestamp: string; duplicate?: boolean }>;
  markOrderForPickup?(params: {
    orderId: string;
    customerId: string;
    requestId: string;
  }): Promise<boolean>;
}

export interface CheckoutLogger {
  info(entry: Record<string, unknown>): void;
  warn(entry: Record<string, unknown>): void;
}

/**
 * Handler REST para POST /checkout/orders (US05a + guarda RN-01 + tratamento de 409 OUT_OF_STOCK).
 * Emite logs JSON estruturados compatíveis com RNF-02 e mascara o CPF antes do log.
 */
export function postCheckoutOrdersHandler(
  repo: OrdersCheckoutRepository,
  logger: CheckoutLogger,
) {
  return async function handlePostCheckoutOrders(
    req: {
      headers: Record<string, string | undefined>;
      body: Partial<CheckoutOrderPayload>;
      user?: { id?: string; role?: "cliente" | "visitante" | "atendente" | "admin" };
    },
    res: { status(code: number): { json(body: unknown): void } },
  ): Promise<void> {
    const requestId = req.headers["x-request-id"] ?? crypto.randomUUID();
    const authenticatedCustomerId = req.user?.id ?? null;
    const actorId = authenticatedCustomerId ?? "guest";
    const actorRole = authenticatedCustomerId ? req.user?.role ?? "cliente" : "visitante";

    try {
      const normalized = validateCheckoutOrderPayload(req.body ?? {});
      const consentTimestamp = new Date().toISOString();

      const created = await repo.createOrderWithConsent({
        requestId,
        customerId: authenticatedCustomerId,
        actorRole,
        fullName: req.body!.full_name!.trim(),
        cpfNormalized: normalized.cpfNormalized,
        cpfValidated: true,
        emailNormalized: normalized.emailNormalized,
        phoneNormalized: normalized.phoneNormalized,
        address: {
          ...req.body!.address!,
          state: req.body!.address!.state.trim().toUpperCase(),
          zip_code: normalized.zipNormalized,
        },
        consentVersion: normalized.consentVersion,
        consentTimestamp,
        fulfillmentMode: normalized.fulfillmentMode,
        items: req.body!.items!,
      });

      logger.info({
        request_id: requestId,
        actor_id: actorId,
        actor_role: actorRole,
        order_id: created.orderId,
        event_type: created.duplicate
          ? "CHECKOUT_ORDER_REQUEST_REPLAYED"
          : "CHECKOUT_ORDER_CREATED_WITH_CONSENT",
        before_state: "Checkout",
        after_state: created.status,
        cpf_masked: maskCpfForLog(normalized.cpfNormalized),
        consent_version: normalized.consentVersion,
        consent_timestamp: created.consentTimestamp,
        timestamp: consentTimestamp,
      });

      res.status(created.duplicate ? 200 : 201).json({
        request_id: requestId,
        order_id: created.orderId,
        status: created.status,
        ...(created.duplicate ? { duplicate: true } : {}),
        cpf_validated: true,
        consent_version: normalized.consentVersion,
        consent_timestamp: created.consentTimestamp,
      });
    } catch (err) {
      if (err instanceof CheckoutOrderValidationError) {
        logger.warn({
          request_id: requestId,
          actor_id: actorId,
          actor_role: actorRole,
          order_id: null,
          event_type: "CHECKOUT_ORDER_VALIDATION_FAILED",
          before_state: "Checkout",
          after_state: "Checkout",
          cpf_masked: maskCpfForLog(req.body?.cpf ?? ""),
          fields: err.issues.map((i) => i.field),
          timestamp: new Date().toISOString(),
        });

        res.status(422).json({
          request_id: requestId,
          code: "CHECKOUT_VALIDATION_ERROR",
          errors: err.issues,
        });
        return;
      }

      if (err instanceof PickupPaymentNotAllowedError) {
        logger.warn({
          request_id: requestId,
          actor_id: actorId,
          actor_role: actorRole,
          order_id: null,
          event_type: "PICKUP_PAYMENT_REJECTED",
          before_state: "Checkout",
          after_state: "Checkout",
          fulfillment_mode: req.body?.fulfillment_mode ?? null,
          cpf_masked: maskCpfForLog(req.body?.cpf ?? ""),
          timestamp: new Date().toISOString(),
        });

        res.status(err.statusCode).json({
          request_id: requestId,
          code: err.code,
          error: err.code,
          message: err.message,
        });
        return;
      }

      if (err instanceof OutOfStockConflictError) {
        logger.warn({
          request_id: requestId,
          actor_id: actorId,
          actor_role: actorRole,
          order_id: null,
          event_type: "STOCK_RESERVATION_CONFLICT",
          before_state: "Checkout",
          after_state: "OUT_OF_STOCK",
          attempts: err.attempts,
          cpf_masked: maskCpfForLog(req.body?.cpf ?? ""),
          timestamp: new Date().toISOString(),
        });

        res.status(err.statusCode).json({
          request_id: requestId,
          code: err.code,
          error: err.code,
          message: err.message,
          attempts: err.attempts,
        });
        return;
      }

      logger.warn({
        request_id: requestId,
        actor_id: actorId,
        actor_role: actorRole,
        order_id: null,
        event_type: "CHECKOUT_ORDER_UNEXPECTED_ERROR",
        before_state: "Checkout",
        after_state: "Checkout",
        cpf_masked: maskCpfForLog(req.body?.cpf ?? ""),
        timestamp: new Date().toISOString(),
      });

      res.status(500).json({
        request_id: requestId,
        code: "INTERNAL_SERVER_ERROR",
        message: "Erro ao gerar pedido no checkout.",
      });
    }
  };
}
