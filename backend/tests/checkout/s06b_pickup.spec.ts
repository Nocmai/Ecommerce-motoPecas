import express from "express";
import { describe, expect, it, vi } from "vitest";
import { attachRequestId } from "../../app/core/request_id";
import { CheckoutRequest, createCheckoutRouter } from "../../app/modules/checkout/router";
import { CheckoutStockService } from "../../app/modules/checkout/service";
import {
  createPostgresPickupRepository,
  type PgPoolLike,
  type PgTransactionClient,
  type PickupOrderRecord,
  type PickupRepository,
} from "../../app/modules/orders/pickupRepository";
import {
  createPickupConfirmHandler,
  createPickupRouter,
  type ExpressPickupRequest,
} from "../../app/modules/orders/pickupRouter";

const RNF02_FIELDS = [
  "request_id",
  "actor_id",
  "actor_role",
  "order_id",
  "event_type",
  "before_state",
  "after_state",
  "timestamp",
] as const;

function expectRnf02Fields(entry: Record<string, unknown>) {
  for (const field of RNF02_FIELDS) {
    expect(entry).toHaveProperty(field);
  }
}

function createInMemoryRepo(
  initialOrder: PickupOrderRecord | null,
  initialStock: Array<[string, number]> = [["sku-pastilha-cg160", 4]]
) {
  let order = initialOrder ? { ...initialOrder, items: [...initialOrder.items] } : null;
  const stockBySku = new Map<string, number>(initialStock);
  const committedAuditLogs: Array<Record<string, unknown>> = [];
  const pendingAuditLogs: Array<Record<string, unknown>> = [];
  const debitedOrder: string[] = [];
  let committed = 0;
  let rolledBack = 0;

  const fakeTx = {} as PgTransactionClient;

  const repo: PickupRepository = {
    async withTransaction(fn) {
      const snapshotOrder = order ? { ...order, items: [...order.items] } : null;
      const snapshotStock = new Map(stockBySku);
      pendingAuditLogs.length = 0;

      try {
        const result = await fn(fakeTx);
        committedAuditLogs.push(...pendingAuditLogs);
        pendingAuditLogs.length = 0;
        committed += 1;
        return result;
      } catch (err) {
        order = snapshotOrder;
        stockBySku.clear();
        for (const [k, v] of snapshotStock.entries()) stockBySku.set(k, v);
        pendingAuditLogs.length = 0;
        rolledBack += 1;
        throw err;
      }
    },
    async findOrderForUpdate(_tx, orderId) {
      if (!order || order.orderId !== orderId) return null;
      return order;
    },
    async debitStockOnPickup(_tx, skuId, quantity) {
      debitedOrder.push(skuId);
      const current = stockBySku.get(skuId) ?? 0;
      if (current < quantity) return false;
      stockBySku.set(skuId, current - quantity);
      return true;
    },
    async updateOrderStatus(_tx, _orderId, nextStatus) {
      if (order) {
        order = { ...order, status: nextStatus };
      }
    },
    async insertAuditLog(_tx, entry) {
      pendingAuditLogs.push(entry as unknown as Record<string, unknown>);
    },
    async recordManualPayment(_tx, payment) {
      return payment.transactionReference !== null;
    },
  };

  return {
    repo,
    getOrder: () => order,
    stockBySku,
    auditLogs: committedAuditLogs,
    debitedOrder,
    stats: () => ({ committed, rolledBack }),
  };
}

function buildValidCpf(): string {
  const n = [1, 2, 3, 4, 5, 6, 7, 8, 9];
  const d1Calc = (n.reduce((s, v, i) => s + v * (10 - i), 0) * 10) % 11;
  const d1 = d1Calc === 10 ? 0 : d1Calc;
  const n1 = [...n, d1];
  const d2Calc = (n1.reduce((s, v, i) => s + v * (11 - i), 0) * 10) % 11;
  const d2 = d2Calc === 10 ? 0 : d2Calc;
  return [...n1, d2].join("");
}

describe("US06b — Confirmação de Retirada e Pagamento no Balcão (RN-01)", () => {
  it("CT15: confirma retirada BALCAO por atendente, debita estoque, grava actor_id e log RNF-02", async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const { repo, getOrder, stockBySku, auditLogs, stats } = createInMemoryRepo({
      orderId: "ord-balcao-01",
      status: "PendenteRetirada",
      fulfillmentMode: "BALCAO",
      paymentStatus: "PENDING",
      totalCents: 5000,
      items: [{ skuId: "sku-pastilha-cg160", quantity: 2 }],
    });

    const handler = createPickupConfirmHandler(repo, logger);
    const res = await handler({
      headers: { "x-request-id": "req-ct15" },
      params: { order_id: "ord-balcao-01" },
      body: { payment_settled: true, payment_method: "CASH", amount_paid: 5000, target_state: "Entregue" },
      auth: { actorId: "usr-atendente-09", role: "atendente" },
    });

    expect(res.status).toBe(200);
    expect(res.body.current_state).toBe("Entregue");
    expect(res.body.actor_id).toBe("usr-atendente-09");
    expect(getOrder()?.status).toBe("Entregue");
    expect(stockBySku.get("sku-pastilha-cg160")).toBe(2);
    expect(auditLogs).toHaveLength(1);
    expect(auditLogs[0].actorId).toBe("usr-atendente-09");
    expect(stats()).toEqual({ committed: 1, rolledBack: 0 });
    expect(logger.info).toHaveBeenCalledTimes(1);
    const logged = logger.info.mock.calls[0][0] as Record<string, unknown>;
    expectRnf02Fields(logged);
    expect(logged.event_type).toBe("PICKUP_CONFIRMED_AND_PAID");
    expect(logged.before_state).toBe("PendenteRetirada");
    expect(logged.after_state).toBe("Entregue");
  });

  it("CT15: permite admin transitar pedido BALCAO para EmSeparacao", async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const { repo, getOrder, auditLogs } = createInMemoryRepo({
      orderId: "ord-balcao-sep",
      status: "PendenteRetirada",
      fulfillmentMode: "BALCAO",
      paymentStatus: "PENDING",
      totalCents: 5000,
      items: [{ skuId: "sku-pastilha-cg160", quantity: 1 }],
    });

    const handler = createPickupConfirmHandler(repo, logger);
    const res = await handler({
      headers: { "x-request-id": "req-ct15-admin" },
      params: { order_id: "ord-balcao-sep" },
      body: { payment_settled: true, payment_method: "CASH", amount_paid: 5000, target_state: "EmSeparacao" },
      auth: { actorId: "usr-admin-01", role: "admin" },
    });

    expect(res.status).toBe(200);
    expect(res.body.current_state).toBe("EmSeparacao");
    expect(getOrder()?.status).toBe("EmSeparacao");
    expect(auditLogs[0].actorRole).toBe("admin");
  });

  it("transita EmSeparacao para Entregue sem debitar o estoque duas vezes", async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const { repo, getOrder, stockBySku, debitedOrder } = createInMemoryRepo(
      {
        orderId: "ord-balcao-delivery",
        status: "EmSeparacao",
        fulfillmentMode: "BALCAO",
        paymentStatus: "PAID",
        reservationExpiresAt: null,
        totalCents: 5000,
        items: [{ skuId: "104", quantity: 1 }],
      },
      [["104", 0]]
    );

    const response = await createPickupConfirmHandler(repo, logger)({
      headers: { "x-request-id": "req-balcao-delivery" },
      params: { order_id: "ord-balcao-delivery" },
      body: { payment_settled: true, target_state: "Entregue" },
      auth: { actorId: "admin-1", role: "admin" },
    });

    expect(response.status).toBe(200);
    expect(response.body.current_state).toBe("Entregue");
    expect(getOrder()?.status).toBe("Entregue");
    expect(stockBySku.get("104")).toBe(0);
    expect(debitedOrder).toEqual([]);
  });

  it("não desconta novamente o estoque reservado no checkout ao confirmar retirada", async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const { repo, getOrder, stockBySku, debitedOrder } = createInMemoryRepo(
      {
        orderId: "ord-balcao-stock-reserved",
        status: "PendenteRetirada",
        fulfillmentMode: "BALCAO",
        paymentStatus: "PENDING",
        reservationExpiresAt: new Date("2026-12-27T15:00:00.000Z"),
        totalCents: 5000,
        items: [{ skuId: "104", quantity: 2 }],
      },
      [["104", 0]]
    );
    const response = await createPickupConfirmHandler(repo, logger)({
      headers: { "x-request-id": "req-stock-reserved" },
      params: { order_id: "ord-balcao-stock-reserved" },
      body: { payment_settled: true, payment_method: "CASH", amount_paid: 5000 },
      auth: { actorId: "attendant-1", role: "atendente" },
    });

    expect(response.status).toBe(200);
    expect(getOrder()?.status).toBe("Entregue");
    expect(stockBySku.get("104")).toBe(0);
    expect(debitedOrder).toEqual([]);
  });

  it.each(["MOTOBOY", "FRETE_NACIONAL"] as const)(
    "CT16: rejeita com HTTP 400 PICKUP_PAYMENT_NOT_ALLOWED para %s e comita auditoria",
    async (mode) => {
      const logger = { info: vi.fn(), warn: vi.fn() };
      const { repo, getOrder, stockBySku, auditLogs, stats } = createInMemoryRepo({
        orderId: `ord-${mode.toLowerCase()}`,
        status: "PendenteRetirada",
        fulfillmentMode: mode,
        items: [{ skuId: "sku-pastilha-cg160", quantity: 1 }],
      });

      const handler = createPickupConfirmHandler(repo, logger);
      const res = await handler({
        headers: { "x-request-id": `req-ct16-${mode}` },
        params: { order_id: `ord-${mode.toLowerCase()}` },
        body: { payment_settled: true },
        auth: { actorId: "usr-admin-01", role: "admin" },
      });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe("PICKUP_PAYMENT_NOT_ALLOWED");
      expect(stockBySku.get("sku-pastilha-cg160")).toBe(4);
      expect(getOrder()?.status).toBe("PendenteRetirada");
      // O registro de rejeição RN-01 deve permanecer comitado (sem rollback da auditoria).
      expect(stats()).toEqual({ committed: 1, rolledBack: 0 });
      expect(auditLogs).toHaveLength(1);
      expect(auditLogs[0].eventType).toBe("PICKUP_PAYMENT_REJECTED");
      expectRnf02Fields(logger.warn.mock.calls[0][0] as Record<string, unknown>);
    }
  );

  it.each(["FRETE_NACIONAL", "MOTOBOY"] as const)(
    "CT16 (checkout): POST /checkout/orders rejeita pagamento na retirada em %s com HTTP 400",
    async (fulfillmentMode) => {
      const ordersRepo = { createOrderWithConsent: vi.fn() };
      const logger = { info: vi.fn(), warn: vi.fn() };
      const app = express();
      app.use(express.json());
      app.use(attachRequestId);
      app.use((req: CheckoutRequest, _res, next) => {
        req.user = { id: "cli-01", role: "cliente" };
        next();
      });
      app.use(
        "/checkout",
        createCheckoutRouter({} as CheckoutStockService, {
          ordersCheckoutRepository: ordersRepo,
          logger,
        })
      );

      const server = app.listen(0);
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;

      try {
        const res = await fetch(`http://127.0.0.1:${port}/checkout/orders`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-request-id": `req-ct16-chk-${fulfillmentMode}` },
          body: JSON.stringify({
            full_name: "Maicon Brito",
            cpf: buildValidCpf(),
            email: "cliente@cerrado.com.br",
            phone: "62999990000",
            address: {
              street: "Av. Anhanguera",
              number: "500",
              neighborhood: "Centro",
              city: "Goiânia",
              state: "GO",
              zip_code: "74043010",
            },
            lgpd_consent: true,
            consent_version: "lgpd-v1.0",
            fulfillment_mode: fulfillmentMode,
            payment_method: "PICKUP",
            items: [{ sku_variant_id: "var-1", quantity: 1 }],
          }),
        });
        const json = await res.json();

        expect(res.status).toBe(400);
        expect(json.code).toBe("PICKUP_PAYMENT_NOT_ALLOWED");
        expect(ordersRepo.createOrderWithConsent).not.toHaveBeenCalled();
        expectRnf02Fields(logger.warn.mock.calls[0][0] as Record<string, unknown>);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  );

  it.each(["cliente", "visitante"] as const)(
    "bloqueia perfil %s com HTTP 403 e emite log RNF-02",
    async (role) => {
      const logger = { info: vi.fn(), warn: vi.fn() };
      const { repo } = createInMemoryRepo({
        orderId: "ord-balcao-03",
        status: "PendenteRetirada",
        fulfillmentMode: "BALCAO",
        items: [{ skuId: "sku-pastilha-cg160", quantity: 1 }],
      });

      const handler = createPickupConfirmHandler(repo, logger);
      const res = await handler({
        headers: { "x-request-id": `req-403-${role}` },
        params: { order_id: "ord-balcao-03" },
        body: { payment_settled: true },
        auth: { actorId: `usr-${role}-77`, role },
      });

      expect(res.status).toBe(403);
      expect(res.body.code).toBe("FORBIDDEN");
      expectRnf02Fields(logger.warn.mock.calls[0][0] as Record<string, unknown>);
    }
  );

  it("rejeita requisição sem autenticação com HTTP 401", async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const { repo } = createInMemoryRepo(null);
    const handler = createPickupConfirmHandler(repo, logger);

    const res = await handler({
      headers: { "x-request-id": "req-401" },
      params: { order_id: "ord-balcao-01" },
      body: { payment_settled: true },
    });

    expect(res.status).toBe(401);
    expect(res.body.code).toBe("UNAUTHORIZED");
    expectRnf02Fields(logger.warn.mock.calls[0][0] as Record<string, unknown>);
  });

  it("rejeita payload inválido (payment_settled string ou target_state inválido) com HTTP 422", async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const { repo } = createInMemoryRepo(null);
    const handler = createPickupConfirmHandler(repo, logger);

    const res = await handler({
      headers: { "x-request-id": "req-422" },
      params: { order_id: "ord-balcao-01" },
      body: { payment_settled: "false", target_state: "Cancelado" },
      auth: { actorId: "usr-atendente-09", role: "atendente" },
    });

    expect(res.status).toBe(422);
    expect(res.body.code).toBe("VALIDATION_ERROR");
  });

  it("rejeita payment_settled=false com HTTP 400 PAYMENT_SETTLEMENT_REQUIRED", async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const { repo } = createInMemoryRepo({
      orderId: "ord-balcao-unpaid",
      status: "PendenteRetirada",
      fulfillmentMode: "BALCAO",
      paymentStatus: "PENDING",
      totalCents: 5000,
      items: [{ skuId: "sku-pastilha-cg160", quantity: 1 }],
    });

    const handler = createPickupConfirmHandler(repo, logger);
    const res = await handler({
      headers: { "x-request-id": "req-unpaid" },
      params: { order_id: "ord-balcao-unpaid" },
      body: { payment_settled: false },
      auth: { actorId: "usr-atendente-09", role: "atendente" },
    });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("PAYMENT_SETTLEMENT_REQUIRED");
  });

  it("rejeita PIX pendente sem confirmação persistida do provedor", async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const { repo } = createInMemoryRepo({
      orderId: "ord-pix-pending",
      status: "PendenteRetirada",
      fulfillmentMode: "BALCAO",
      paymentStatus: "PENDING",
      totalCents: 5000,
      items: [{ skuId: "104", quantity: 1 }],
    });
    const res = await createPickupConfirmHandler(repo, logger)({
      headers: { "x-request-id": "req-pix-pending" },
      params: { order_id: "ord-pix-pending" },
      body: { payment_method: "PIX", amount_paid: 5000 },
      auth: { actorId: "attendant-1", role: "atendente" },
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("TRANSACTION_REFERENCE_REQUIRED");
  });

  it("rejeita PIX presencial sem transaction_reference", async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const { repo } = createInMemoryRepo({
      orderId: "ord-pix-no-ref",
      status: "PendenteRetirada",
      fulfillmentMode: "BALCAO",
      paymentStatus: "PENDING",
      totalCents: 5000,
      items: [{ skuId: "104", quantity: 1 }],
    });
    const res = await createPickupConfirmHandler(repo, logger)({
      headers: { "x-request-id": "req-pix-no-ref" },
      params: { order_id: "ord-pix-no-ref" },
      body: { payment_method: "PIX", amount_paid: 5000 },
      auth: { actorId: "attendant-1", role: "atendente" },
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("TRANSACTION_REFERENCE_REQUIRED");
  });

  it("aceita PIX presencial suficiente com referência e rejeita a mesma referência em outro pedido", async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const refs = new Set<string>();
    const first = createInMemoryRepo({
      orderId: "ord-pix-ref-1",
      status: "PendenteRetirada",
      fulfillmentMode: "BALCAO",
      paymentStatus: "PENDING",
      totalCents: 5000,
      items: [{ skuId: "104", quantity: 1 }],
    }, [["104", 4]]);
    first.repo.recordManualPayment = async (_tx, payment) => {
      if (refs.has(payment.transactionReference)) return false;
      refs.add(payment.transactionReference);
      return true;
    };
    const ok = await createPickupConfirmHandler(first.repo, logger)({
      headers: { "x-request-id": "req-pix-ref-1" },
      params: { order_id: "ord-pix-ref-1" },
      body: { payment_method: "PIX", amount_paid: 5000, transaction_reference: "PIX-NSU-123" },
      auth: { actorId: "attendant-1", role: "atendente" },
    });
    expect(ok.status).toBe(200);

    const second = createInMemoryRepo({
      orderId: "ord-pix-ref-2",
      status: "PendenteRetirada",
      fulfillmentMode: "BALCAO",
      paymentStatus: "PENDING",
      totalCents: 5000,
      items: [{ skuId: "104", quantity: 1 }],
    }, [["104", 4]]);
    second.repo.recordManualPayment = async (_tx, payment) =>
      !refs.has(payment.transactionReference) && refs.add(payment.transactionReference) !== undefined;
    const duplicate = await createPickupConfirmHandler(second.repo, logger)({
      headers: { "x-request-id": "req-pix-ref-2" },
      params: { order_id: "ord-pix-ref-2" },
      body: { payment_method: "PIX", amount_paid: 5000, transaction_reference: "PIX-NSU-123" },
      auth: { actorId: "attendant-1", role: "atendente" },
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.code).toBe("TRANSACTION_REFERENCE_ALREADY_USED");
  });

  it("rejeita cartão pendente sem transação confirmada", async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const { repo } = createInMemoryRepo({
      orderId: "ord-card-pending",
      status: "PendenteRetirada",
      fulfillmentMode: "BALCAO",
      paymentStatus: "PENDING",
      totalCents: 5000,
      items: [{ skuId: "104", quantity: 1 }],
    });
    const res = await createPickupConfirmHandler(repo, logger)({
      headers: { "x-request-id": "req-card-pending" },
      params: { order_id: "ord-card-pending" },
      body: { payment_method: "CARD", amount_paid: 5000 },
      auth: { actorId: "attendant-1", role: "atendente" },
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("TRANSACTION_REFERENCE_REQUIRED");
  });

  it("rejeita dinheiro insuficiente no balcão", async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const { repo } = createInMemoryRepo({
      orderId: "ord-cash-low",
      status: "PendenteRetirada",
      fulfillmentMode: "BALCAO",
      paymentStatus: "PENDING",
      totalCents: 5000,
      items: [{ skuId: "104", quantity: 1 }],
    });
    const res = await createPickupConfirmHandler(repo, logger)({
      headers: { "x-request-id": "req-cash-low" },
      params: { order_id: "ord-cash-low" },
      body: { payment_method: "CASH", amount_paid: 4999 },
      auth: { actorId: "attendant-1", role: "atendente" },
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("PAYMENT_SETTLEMENT_REQUIRED");
  });

  it("retorna HTTP 404 quando pedido não existe", async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const { repo } = createInMemoryRepo(null);
    const handler = createPickupConfirmHandler(repo, logger);

    const res = await handler({
      headers: { "x-request-id": "req-404" },
      params: { order_id: "ord-inexistente" },
      body: { payment_settled: true },
      auth: { actorId: "usr-atendente-09", role: "atendente" },
    });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe("ORDER_NOT_FOUND");
  });

  it("evita baixa dupla retornando HTTP 409 INVALID_ORDER_STATE se já estiver Entregue", async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const { repo, stockBySku } = createInMemoryRepo({
      orderId: "ord-balcao-dup",
      status: "PendenteRetirada",
      fulfillmentMode: "BALCAO",
      paymentStatus: "PENDING",
      totalCents: 5000,
      items: [{ skuId: "sku-pastilha-cg160", quantity: 2 }],
    });

    const handler = createPickupConfirmHandler(repo, logger);
    const first = await handler({
      headers: { "x-request-id": "req-dup-1" },
      params: { order_id: "ord-balcao-dup" },
      body: { payment_settled: true, payment_method: "CASH", amount_paid: 5000 },
      auth: { actorId: "usr-atendente-09", role: "atendente" },
    });
    const second = await handler({
      headers: { "x-request-id": "req-dup-2" },
      params: { order_id: "ord-balcao-dup" },
      body: { payment_settled: true },
      auth: { actorId: "usr-atendente-09", role: "atendente" },
    });

    expect(first.status).toBe(200);
    expect(second.status).toBe(409);
    expect(second.body.code).toBe("INVALID_ORDER_STATE");
    expect(stockBySku.get("sku-pastilha-cg160")).toBe(2);
  });

  it("reverte transação e retorna HTTP 409 OUT_OF_STOCK quando saldo é insuficiente", async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const { repo, getOrder, stockBySku, auditLogs, stats } = createInMemoryRepo(
      {
        orderId: "ord-balcao-oos",
        status: "PendenteRetirada",
        fulfillmentMode: "BALCAO",
        paymentStatus: "PENDING",
        totalCents: 5000,
        items: [
          { skuId: "10", quantity: 1 },
          { skuId: "2", quantity: 5 },
        ],
      },
      [
        ["2", 1],
        ["10", 3],
      ]
    );

    const handler = createPickupConfirmHandler(repo, logger);
    const res = await handler({
      headers: { "x-request-id": "req-oos" },
      params: { order_id: "ord-balcao-oos" },
      body: { payment_settled: true, payment_method: "CASH", amount_paid: 5000 },
      auth: { actorId: "usr-atendente-09", role: "atendente" },
    });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe("OUT_OF_STOCK");
    expect(getOrder()?.status).toBe("PendenteRetirada");
    expect(stockBySku.get("2")).toBe(1);
    expect(stockBySku.get("10")).toBe(3);
    expect(auditLogs).toHaveLength(0);
    expect(stats()).toEqual({ committed: 0, rolledBack: 1 });
    expectRnf02Fields(logger.warn.mock.calls[0][0] as Record<string, unknown>);
  });

  it("debita múltiplos SKUs em ordem numérica crescente para evitar deadlocks", async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const { repo, debitedOrder } = createInMemoryRepo(
      {
        orderId: "ord-balcao-multi",
        status: "PendenteRetirada",
        fulfillmentMode: "BALCAO",
        paymentStatus: "PENDING",
        totalCents: 5000,
        items: [
          { skuId: "100", quantity: 1 },
          { skuId: "2", quantity: 1 },
          { skuId: "15", quantity: 1 },
        ],
      },
      [
        ["2", 5],
        ["15", 5],
        ["100", 5],
      ]
    );

    const handler = createPickupConfirmHandler(repo, logger);
    const res = await handler({
      headers: { "x-request-id": "req-order" },
      params: { order_id: "ord-balcao-multi" },
      body: { payment_settled: true, payment_method: "CASH", amount_paid: 5000 },
      auth: { actorId: "usr-atendente-09", role: "atendente" },
    });

    expect(res.status).toBe(200);
    expect(debitedOrder).toEqual(["2", "15", "100"]);
  });

  it("roteador Express /orders/:order_id/pickup-confirm aplica RBAC e propaga x-request-id", async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const { repo } = createInMemoryRepo({
      orderId: "ord-http-01",
      status: "PendenteRetirada",
      fulfillmentMode: "BALCAO",
      paymentStatus: "PENDING",
      totalCents: 5000,
      items: [{ skuId: "sku-pastilha-cg160", quantity: 1 }],
    });

    const app = express();
    app.use(express.json());
    app.use(attachRequestId);
    app.use((req: ExpressPickupRequest, _res, next) => {
      const roleHeader = req.header("x-test-role");
      if (roleHeader) {
        req.user = {
          id: `usr-${roleHeader}`,
          role: roleHeader as "cliente" | "visitante" | "atendente" | "admin",
        };
      }
      next();
    });
    app.use("/orders", createPickupRouter(repo, logger));

    const server = app.listen(0);
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const unauth = await fetch(`http://127.0.0.1:${port}/orders/ord-http-01/pickup-confirm`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ payment_settled: true }),
      });
      expect(unauth.status).toBe(401);

      const forbidden = await fetch(`http://127.0.0.1:${port}/orders/ord-http-01/pickup-confirm`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-test-role": "cliente",
          "x-request-id": "req-http-403",
        },
        body: JSON.stringify({ payment_settled: true }),
      });
      expect(forbidden.status).toBe(403);
      expect(forbidden.headers.get("x-request-id")).toBe("req-http-403");

      const ok = await fetch(`http://127.0.0.1:${port}/orders/ord-http-01/pickup-confirm`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-test-role": "atendente",
          "x-request-id": "req-http-200",
        },
        body: JSON.stringify({
          payment_settled: true,
          payment_method: "CASH",
          amount_paid: 5000,
          target_state: "Entregue",
        }),
      });
      const json = await ok.json();
      expect(ok.status).toBe(200);
      expect(ok.headers.get("x-request-id")).toBe("req-http-200");
      expect(json.actor_id).toBe("usr-atendente");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("createPostgresPickupRepository usa cliente dedicado, sku_inventory e colunas JSONB", async () => {
    const queries: Array<{ sql: string; params?: unknown[] }> = [];
    const release = vi.fn();
    const client = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        queries.push({ sql, params });
        if (sql.includes("FROM orders")) {
          return {
            rows: [{
              order_id: "ord-pg-1",
              status: "PendenteRetirada",
              fulfillment_mode: "BALCAO",
              total_cents: 5000,
              payment_status: "PENDING",
              reservation_expires_at: null,
            }],
            rowCount: 1,
          };
        }
        if (sql.includes("FROM order_items")) {
          return { rows: [{ sku_id: 104, quantity: 2 }], rowCount: 1 };
        }
        return { rows: [], rowCount: 1 };
      }),
      release,
    };
    const pool: PgPoolLike = {
      query: vi.fn(),
      connect: vi.fn().mockResolvedValue(client),
    };

    const repo = createPostgresPickupRepository(pool);
    const handler = createPickupConfirmHandler(repo, { info: vi.fn(), warn: vi.fn() });
    const res = await handler({
      headers: { "x-request-id": "req-pg" },
      params: { order_id: "ord-pg-1" },
      body: { payment_settled: true, payment_method: "CASH", amount_paid: 5000 },
      auth: { actorId: "usr-atendente-pg", role: "atendente" },
    });

    expect(res.status).toBe(200);
    expect(pool.connect).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
    expect(queries[0].sql).toBe("BEGIN");
    expect(queries.some((q) => q.sql.includes("FOR UPDATE"))).toBe(true);
    expect(queries.some((q) => q.sql.includes("UPDATE sku_inventory"))).toBe(true);
    expect(queries.some((q) => q.sql.includes("catalog_items"))).toBe(false);

    const auditInsert = queries.find((q) => q.sql.includes("INSERT INTO audit_logs"));
    expect(auditInsert).toBeDefined();
    expect(auditInsert!.sql).toContain("::jsonb");
    const statusUpdate = queries.find((q) => q.sql.includes("UPDATE orders"));
    expect(statusUpdate?.sql).toContain("delivered_at");
    expect(statusUpdate?.sql).toContain("COALESCE(delivered_at, NOW())");
    expect(JSON.parse(auditInsert!.params![5] as string)).toEqual({ status: "PendenteRetirada" });
    expect(JSON.parse(auditInsert!.params![6] as string)).toEqual({ status: "Entregue" });
    expect(queries[queries.length - 1].sql).toBe("COMMIT");
  });
});
