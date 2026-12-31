import type { AuditLogEntry, PickupRepository } from "./pickupRepository";

export class PickupDomainError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = "PickupDomainError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface ConfirmPickupInput {
  requestId: string;
  orderId: string;
  actorId: string;
  actorRole: "atendente" | "admin";
  paymentSettled: boolean;
  paymentMethod?: "PIX" | "CARD" | "CASH";
  amountPaidCents?: number;
  transactionReference?: string;
  targetState?: "EmSeparacao" | "Entregue";
}

export interface ConfirmPickupOutput {
  orderId: string;
  previousState: string;
  currentState: "EmSeparacao" | "Entregue";
  actorId: string;
  paymentSettled: boolean;
}

export interface StructuredLogger {
  info(payload: Record<string, unknown>): void;
  warn(payload: Record<string, unknown>): void;
}

/**
 * Confirma a retirada presencial e a quitação no balcão para pedidos BALCAO (RN-01).
 *
 * @param input Dados autenticados do operador, pedido e confirmação de pagamento.
 * @param repo Repositório transacional de pedidos e auditoria.
 * @param logger Logger JSON estruturado (RNF-02).
 * @returns Estado atualizado do pedido e rastreabilidade do operador.
 * @throws {PickupDomainError} 400 em violação de RN-01/pagamento, 404 se inexistente, 409 em estado/estoque inválido.
 */
export async function confirmPickupService(
  input: ConfirmPickupInput,
  repo: PickupRepository,
  logger: StructuredLogger
): Promise<ConfirmPickupOutput> {
  const targetState: "EmSeparacao" | "Entregue" = input.targetState ?? "Entregue";

  // Retorna rejeições de regra de negócio sem lançar dentro da transação para que
  // o registro de auditoria PICKUP_PAYMENT_REJECTED seja efetivamente confirmado (COMMIT).
  const outcome = await repo.withTransaction<
    { ok: true; data: ConfirmPickupOutput } | { ok: false; error: PickupDomainError }
  >(async (tx) => {
    const order = await repo.findOrderForUpdate(tx, input.orderId);
    if (!order) {
      logger.warn({
        request_id: input.requestId,
        actor_id: input.actorId,
        actor_role: input.actorRole,
        order_id: input.orderId,
        event_type: "PICKUP_ORDER_NOT_FOUND",
        before_state: null,
        after_state: null,
        timestamp: new Date().toISOString(),
      });
      throw new PickupDomainError(404, "ORDER_NOT_FOUND", "Pedido não encontrado.");
    }

    // RN-01: pagamento na retirada é restrito exclusivamente à modalidade BALCAO.
    if (order.fulfillmentMode !== "BALCAO") {
      const auditEntry: AuditLogEntry = {
        requestId: input.requestId,
        actorId: input.actorId,
        actorRole: input.actorRole,
        orderId: order.orderId,
        eventType: "PICKUP_PAYMENT_REJECTED",
        beforeState: order.status,
        afterState: order.status,
        metadata: { fulfillmentMode: order.fulfillmentMode },
      };
      await repo.insertAuditLog(tx, auditEntry);
      logger.warn({
        request_id: input.requestId,
        actor_id: input.actorId,
        actor_role: input.actorRole,
        order_id: order.orderId,
        event_type: "PICKUP_PAYMENT_REJECTED",
        before_state: order.status,
        after_state: order.status,
        fulfillment_mode: order.fulfillmentMode,
        timestamp: new Date().toISOString(),
      });
      return {
        ok: false,
        error: new PickupDomainError(
          400,
          "PICKUP_PAYMENT_NOT_ALLOWED",
          "Pagamento na retirada é permitido apenas para pedidos com modalidade BALCAO."
        ),
      };
    }

    const canConfirmPickup =
      order.status === "PendenteRetirada" ||
      (order.status === "EmSeparacao" && targetState === "Entregue");
    if (!canConfirmPickup) {
      logger.warn({
        request_id: input.requestId,
        actor_id: input.actorId,
        actor_role: input.actorRole,
        order_id: order.orderId,
        event_type: "PICKUP_INVALID_ORDER_STATE",
        before_state: order.status,
        after_state: order.status,
        timestamp: new Date().toISOString(),
      });
      throw new PickupDomainError(
        409,
        "INVALID_ORDER_STATE",
        `Pedido em estado ${order.status} não pode confirmar retirada no balcão.`
      );
    }

    if (order.paymentStatus === 'REFUND_PENDING' || order.paymentStatus === 'REFUNDED') {
      throw new PickupDomainError(
        409,
        "ORDER_REFUND_IN_PROGRESS",
        "Pedido com estorno pendente ou concluído não pode ser entregue."
      );
    }

    let trustedPaymentMethod = "PREPAID";
    let trustedAmountCents = order.totalCents;
    let trustedTransactionId: string | null = null;

    if (order.paymentStatus === "PAID") {
      trustedPaymentMethod = "PREPAID";
      trustedAmountCents = order.totalCents;
    } else if (input.paymentMethod === "CASH") {
      const hasAmount = Number.isSafeInteger(input.amountPaidCents) &&
        (input.amountPaidCents ?? 0) >= order.totalCents &&
        (input.amountPaidCents ?? 0) > 0;
      if (!hasAmount) {
        throw new PickupDomainError(
          400,
          "PAYMENT_SETTLEMENT_REQUIRED",
          "Dinheiro no balcão exige valor inteiro em centavos suficiente."
        );
      }
      trustedPaymentMethod = "CASH";
      trustedAmountCents = input.amountPaidCents as number;
      if (repo.recordManualPayment) {
        await repo.recordManualPayment(tx, {
          orderId: order.orderId,
          paymentMethod: "CASH",
          amountPaidCents: input.amountPaidCents as number,
          transactionReference: null,
          actorId: input.actorId,
          requestId: input.requestId,
        });
      }
    } else if (input.paymentMethod === "PIX" || input.paymentMethod === "CARD") {
      const reference = input.transactionReference?.trim();
      const hasAmount = Number.isSafeInteger(input.amountPaidCents) &&
        (input.amountPaidCents ?? 0) >= order.totalCents &&
        (input.amountPaidCents ?? 0) > 0;
      if (!hasAmount) {
        throw new PickupDomainError(
          400,
          "PAYMENT_SETTLEMENT_REQUIRED",
          `${input.paymentMethod} exige valor inteiro em centavos suficiente.`
        );
      }
      if (!reference) {
        throw new PickupDomainError(
          400,
          "TRANSACTION_REFERENCE_REQUIRED",
          "Informe o NSU ou ID da transação para pagamento presencial por Pix ou cartão."
        );
      }
      if (repo.recordManualPayment) {
        const recorded = await repo.recordManualPayment(tx, {
          orderId: order.orderId,
          paymentMethod: input.paymentMethod,
          amountPaidCents: input.amountPaidCents as number,
          transactionReference: reference,
          actorId: input.actorId,
          requestId: input.requestId,
        });
        if (!recorded) {
          throw new PickupDomainError(
            409,
            "TRANSACTION_REFERENCE_ALREADY_USED",
            "Esta referência de transação já foi utilizada em outro pedido."
          );
        }
      } else {
        throw new PickupDomainError(
          409,
          "MANUAL_PAYMENT_PERSISTENCE_UNAVAILABLE",
          "A quitação manual PIX/cartão não está disponível neste repositório."
        );
      }
      trustedPaymentMethod = input.paymentMethod;
      trustedAmountCents = input.amountPaidCents as number;
      trustedTransactionId = reference;
    } else {
      throw new PickupDomainError(
        400,
        "PAYMENT_SETTLEMENT_REQUIRED",
        "Informe pagamento confirmado por PREPAID, CASH, PIX ou CARD."
      );
    }

    // Ordenação determinística evita deadlocks quando múltiplas retiradas disputam os mesmos SKUs.
    const sortedItems = [...order.items].sort((a, b) =>
      a.skuId.localeCompare(b.skuId, undefined, { numeric: true })
    );

    if (order.status === "PendenteRetirada" && order.reservationExpiresAt == null) {
      for (const item of sortedItems) {
        const debited = await repo.debitStockOnPickup(tx, item.skuId, item.quantity);
        if (!debited) {
          logger.warn({
            request_id: input.requestId,
            actor_id: input.actorId,
            actor_role: input.actorRole,
            order_id: order.orderId,
            event_type: "PICKUP_OUT_OF_STOCK",
            before_state: order.status,
            after_state: order.status,
            sku_id: item.skuId,
            timestamp: new Date().toISOString(),
          });
          throw new PickupDomainError(
            409,
            "OUT_OF_STOCK",
            `Saldo insuficiente para debitar SKU ${item.skuId} na retirada.`
          );
        }
      }
    }

    await repo.updateOrderStatus(tx, order.orderId, targetState);

    const auditEntry: AuditLogEntry = {
      requestId: input.requestId,
      actorId: input.actorId,
      actorRole: input.actorRole,
      orderId: order.orderId,
      eventType: "PICKUP_CONFIRMED_AND_PAID",
      beforeState: order.status,
      afterState: targetState,
      metadata: {
        fulfillmentMode: order.fulfillmentMode,
        paymentSettled: true,
        paymentMethod: trustedPaymentMethod,
        amountPaidCents: trustedAmountCents,
        providerTransactionId: trustedTransactionId,
        paymentOrigin: "MANUAL_COUNTER",
        confirmedByActorId: input.actorId,
        itemsCount: sortedItems.length,
      },
    };
    await repo.insertAuditLog(tx, auditEntry);

    logger.info({
      request_id: input.requestId,
      actor_id: input.actorId,
      actor_role: input.actorRole,
      order_id: order.orderId,
      event_type: "PICKUP_CONFIRMED_AND_PAID",
      before_state: order.status,
      after_state: targetState,
      timestamp: new Date().toISOString(),
    });

    return {
      ok: true,
      data: {
        orderId: order.orderId,
        previousState: order.status,
        currentState: targetState,
        actorId: input.actorId,
        paymentSettled: true,
      },
    };
  });

  if (!outcome.ok) {
    throw outcome.error;
  }

  return outcome.data;
}
