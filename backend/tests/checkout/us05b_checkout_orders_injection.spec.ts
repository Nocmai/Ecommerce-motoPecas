/** Verifica reserva e criação de pedido sem confiar nos dados de identidade enviados pelo cliente. */
import express from "express";
import { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { attachRequestId } from "../../app/core/request_id";
import {
  CheckoutRequest,
  createCheckoutRouter,
  createPostgresOrdersCheckoutRepository,
  OrdersCheckoutRepository,
} from "../../app/modules/checkout/router";
import { CheckoutStockRepository } from "../../app/modules/checkout/repository";
import { CheckoutStockService, OutOfStockConflictError } from "../../app/modules/checkout/service";

function buildValidCpf(): string {
  const n = [1, 2, 3, 4, 5, 6, 7, 8, 9];
  const d1Calc = (n.reduce((s, v, i) => s + v * (10 - i), 0) * 10) % 11;
  const d1 = d1Calc === 10 ? 0 : d1Calc;
  const n1 = [...n, d1];
  const d2Calc = (n1.reduce((s, v, i) => s + v * (11 - i), 0) * 10) % 11;
  const d2 = d2Calc === 10 ? 0 : d2Calc;
  return [...n1, d2].join("");
}

function makeOrderPayload(overrides: Record<string, unknown> = {}) {
  return {
    full_name: "Maicon Brito",
    cpf: buildValidCpf(),
    email: "cliente@cerrado.com.br",
    phone: "(62) 99999-0000",
    address: {
      street: "Av. Anhanguera",
      number: "500",
      neighborhood: "Centro",
      city: "Goiânia",
      state: "GO",
      zip_code: "74043-010",
    },
    lgpd_consent: true,
    consent_version: "lgpd-v1.0",
    items: [{ sku_variant_id: "var-1", quantity: 1 }],
    ...overrides,
  };
}

async function postOrders(app: express.Express, body: unknown, headers: Record<string, string> = {}) {
  const server = app.listen(0);
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/checkout/orders`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    const json = await res.json();
    return { status: res.status, headers: res.headers, json };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("Commit 1 — Injeção de ordersCheckoutRepository em checkout/router.ts", () => {
  it("cria pedido (201), injeta repositório e emite log RNF-02 com CPF mascarado", async () => {
    const ordersCheckoutRepository: OrdersCheckoutRepository = {
      createOrderWithConsent: vi.fn().mockResolvedValue({
        orderId: "ord-inj-01",
        status: "AguardandoPagamento",
        consentTimestamp: "2026-12-25T19:00:00.000Z",
      }),
    };
    const logger = { info: vi.fn(), warn: vi.fn() };

    const app = express();
    app.use(express.json());
    app.use(attachRequestId);
    app.use((req: CheckoutRequest, _res, next) => {
      req.user = { id: "cli-42", role: "cliente" };
      next();
    });
    app.use(
      "/api/checkout",
      createCheckoutRouter({} as CheckoutStockService, {
        ordersCheckoutRepository,
        logger,
      })
    );

    const res = await postOrders(
      app,
      makeOrderPayload({ fulfillment_mode: "BALCAO", payment_method: "PICKUP" }),
      { "x-request-id": "req-inj-201" }
    );

    expect(res.status).toBe(201);
    expect(res.json.order_id).toBe("ord-inj-01");
    expect(ordersCheckoutRepository.createOrderWithConsent).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: "req-inj-201",
        actorRole: "cliente",
        fulfillmentMode: "BALCAO",
      })
    );
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        request_id: "req-inj-201",
        actor_id: "cli-42",
        actor_role: "cliente",
        order_id: "ord-inj-01",
        event_type: "CHECKOUT_ORDER_CREATED_WITH_CONSENT",
        before_state: "Checkout",
        after_state: "AguardandoPagamento",
        cpf_masked: "***.456.789-**",
      })
    );
  });

  it("retorna HTTP 409 OUT_OF_STOCK quando repositório detecta esgotamento após retries", async () => {
    const ordersCheckoutRepository: OrdersCheckoutRepository = {
      createOrderWithConsent: vi
        .fn()
        .mockRejectedValue(new OutOfStockConflictError("Estoque esgotado.", 3)),
    };
    const logger = { info: vi.fn(), warn: vi.fn() };

    const app = express();
    app.use(express.json());
    app.use(attachRequestId);
    app.use(
      "/api/checkout",
      createCheckoutRouter({} as CheckoutStockService, {
        ordersCheckoutRepository,
        logger,
      })
    );

    const res = await postOrders(app, makeOrderPayload(), { "x-request-id": "req-inj-409" });

    expect(res.status).toBe(409);
    expect(res.json.code).toBe("OUT_OF_STOCK");
    expect(res.json.attempts).toBe(3);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        request_id: "req-inj-409",
        event_type: "STOCK_RESERVATION_CONFLICT",
        after_state: "OUT_OF_STOCK",
      })
    );
  });

  it("bloqueia perfil atendente em POST /checkout/orders com HTTP 403", async () => {
    const ordersCheckoutRepository: OrdersCheckoutRepository = {
      createOrderWithConsent: vi.fn(),
    };
    const app = express();
    app.use(express.json());
    app.use(attachRequestId);
    app.use((req: CheckoutRequest, _res, next) => {
      req.user = { id: "atd-01", role: "atendente" };
      next();
    });
    app.use(
      "/api/checkout",
      createCheckoutRouter({} as CheckoutStockService, { ordersCheckoutRepository })
    );

    const res = await postOrders(app, makeOrderPayload());

    expect(res.status).toBe(403);
    expect(ordersCheckoutRepository.createOrderWithConsent).not.toHaveBeenCalled();
  });

  it("retorna HTTP 503 quando ordersCheckoutRepository não foi injetado", async () => {
    const app = express();
    app.use(express.json());
    app.use(attachRequestId);
    app.use("/api/checkout", createCheckoutRouter({} as CheckoutStockService));

    const res = await postOrders(app, makeOrderPayload());

    expect(res.status).toBe(503);
    expect(res.json.code).toBe("ORDERS_REPOSITORY_NOT_CONFIGURED");
  });

  it("persiste cadastro/consentimento ligado ao pedido e a identidade do cliente", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const release = vi.fn();
    const client = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        return { rows: [], rowCount: 1 };
      }),
      release,
    };
    const pool = {
      connect: vi.fn().mockResolvedValue(client),
    } as unknown as Pool;

    const repo = createPostgresOrdersCheckoutRepository(pool);
    const created = await repo.createOrderWithConsent({
      requestId: "req-pg-ord",
      customerId: "cli-99",
      actorRole: "cliente",
      fullName: "Maicon Brito",
      cpfNormalized: buildValidCpf(),
      cpfValidated: true,
      emailNormalized: "cliente@cerrado.com.br",
      phoneNormalized: "62999990000",
      address: {
        street: "Av. Anhanguera",
        number: "500",
        neighborhood: "Centro",
        city: "Goiânia",
        state: "GO",
        zip_code: "74043010",
      },
      consentVersion: "lgpd-v1.0",
      consentTimestamp: "2026-12-25T19:00:00.000Z",
      fulfillmentMode: "BALCAO",
      items: [{ sku_variant_id: "var-1", quantity: 1 }],
    });

    expect(created.status).toBe("AguardandoPagamento");
    expect(calls[0].sql).toBe("BEGIN");
    expect(calls[1].sql).toContain("pg_advisory_xact_lock");
    const orderInsert = calls.find(({ sql }) => sql.includes("INSERT INTO orders"));
    const consentInsert = calls.find(({ sql }) => sql.includes("INSERT INTO checkout_customer_consents"));
    const auditInsert = calls.find(({ sql }) => sql.includes("INSERT INTO audit_logs"));
    expect(orderInsert?.sql).toContain("fulfillment_mode");
    expect(orderInsert?.sql).toContain("consent_timestamp");
    expect(orderInsert?.sql).toContain("user_id");
    expect(orderInsert?.params?.[2]).toBe("cli-99");
    expect(orderInsert?.params?.[5]).toBe("BALCAO");
    expect(consentInsert?.sql).toContain("full_name");
    expect(consentInsert?.sql).toContain("order_id");
    expect(consentInsert?.params?.[0]).toBe(orderInsert?.params?.[0]);
    expect(consentInsert?.params?.[1]).toBe("Maicon Brito");
    expect(consentInsert?.params?.[2]).toBe("cli-99");
    expect(consentInsert?.params?.[3]).toBe(buildValidCpf());
    expect(consentInsert?.params?.[4]).toBe("cliente@cerrado.com.br");
    expect(consentInsert?.params?.[5]).toBe("62999990000");
    expect(JSON.parse(String(consentInsert?.params?.[6]))).toMatchObject({
      street: "Av. Anhanguera",
      number: "500",
      state: "GO",
      zip_code: "74043010",
    });
    expect(auditInsert?.sql).toContain("::jsonb");
    expect(calls[calls.length - 1].sql).toBe("COMMIT");
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("salva o cadastro de visitante e mantém user_id nulo", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const client = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        return { rows: [], rowCount: 1 };
      }),
      release: vi.fn(),
    };
    const repo = createPostgresOrdersCheckoutRepository({
      connect: vi.fn().mockResolvedValue(client),
    } as unknown as Pool);

    await repo.createOrderWithConsent({
      requestId: "req-guest-consent",
      customerId: null,
      actorRole: "visitante",
      fullName: "Cliente Visitante",
      cpfNormalized: buildValidCpf(),
      cpfValidated: true,
      emailNormalized: "visitante@example.test",
      phoneNormalized: "62999998888",
      address: {
        street: "Av. Goiás",
        number: "100",
        neighborhood: "Centro",
        city: "Goiânia",
        state: "GO",
        zip_code: "74005010",
      },
      consentVersion: "lgpd-v1.0",
      consentTimestamp: "2026-12-27T12:00:00.000Z",
      items: [{ sku_variant_id: "104", quantity: 1 }],
    });

    const orderInsert = calls.find(({ sql }) => sql.includes("INSERT INTO orders"));
    const consentInsert = calls.find(({ sql }) => sql.includes("INSERT INTO checkout_customer_consents"));
    expect(orderInsert?.params?.[1]).toBe("guest");
    expect(orderInsert?.params?.[2]).toBeNull();
    expect(orderInsert?.params?.[3]).toBe("GUEST");
    expect(consentInsert?.params?.[2]).toBeNull();
    expect(consentInsert?.params?.[0]).toBe(orderInsert?.params?.[0]);
  });

  it("reutiliza o pedido já criado quando a mesma requisição é repetida", async () => {
    const calls: string[] = [];
    const client = {
      query: vi.fn(async (sql: string) => {
        calls.push(sql);
        if (sql.includes("FROM audit_logs")) {
          return {
            rows: [{
              orderId: "existing-order",
              status: "PendenteRetirada",
              consentTimestamp: "2026-12-27T12:00:00.000Z",
            }],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 1 };
      }),
      release: vi.fn(),
    };
    const repo = createPostgresOrdersCheckoutRepository({
      connect: vi.fn().mockResolvedValue(client),
    } as unknown as Pool);

    const result = await repo.createOrderWithConsent({
      requestId: "req-replayed",
      customerId: null,
      actorRole: "visitante",
      fullName: "Cliente Visitante",
      cpfNormalized: buildValidCpf(),
      cpfValidated: true,
      emailNormalized: "visitante@example.test",
      phoneNormalized: "62999998888",
      address: {
        street: "Av. Goiás",
        number: "100",
        neighborhood: "Centro",
        city: "Goiânia",
        state: "GO",
        zip_code: "74005010",
      },
      consentVersion: "lgpd-v1.0",
      consentTimestamp: "2026-12-29T12:00:00.000Z",
      items: [{ sku_variant_id: "104", quantity: 1 }],
    });

    expect(result).toEqual({
      orderId: "existing-order",
      status: "PendenteRetirada",
      consentTimestamp: "2026-12-27T12:00:00.000Z",
      duplicate: true,
    });
    expect(calls.some((sql) => sql.includes("INSERT INTO orders"))).toBe(false);
    expect(calls[calls.length - 1]).toBe("COMMIT");
  });

  it("anexa itens somente a pedido dono/canal compatível com cadastro e consentimento", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    let orderIsEligible = true;
    const client = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        if (sql.includes("SELECT o.order_id")) {
          return { rows: orderIsEligible ? [{ order_id: params?.[0] }] : [], rowCount: Number(orderIsEligible) };
        }
        if (sql.includes("SELECT 1") && sql.includes("order_items")) {
          return { rows: [], rowCount: 0 };
        }
        return { rows: [], rowCount: 1 };
      }),
    };
    const repo = new CheckoutStockRepository();
    const orderId = "33333333-3333-4333-8333-333333333333";

    await expect(
      repo.attachReservedItemsToOrder(client as never, {
        orderId,
        customerRef: "cli-42",
        channel: "ACCOUNT",
        items: [{ skuId: 104, quantity: 1 }],
      })
    ).resolves.toBe(true);

    expect(calls[0].sql).toContain("o.user_id = $2");
    expect(calls[0].sql).toContain("checkout_customer_consents");
    expect(calls[0].sql).toContain("c.order_id = o.order_id");
    expect(calls[0].sql).toContain("o.customer_ref = $2");
    expect(calls[0].sql).toContain("o.user_id IS NULL");
    expect(calls.some(({ sql }) => sql.includes("INSERT INTO order_items"))).toBe(true);

    calls.length = 0;
    orderIsEligible = false;
    await expect(
      repo.attachReservedItemsToOrder(client as never, {
        orderId,
        customerRef: "different-customer",
        channel: "ACCOUNT",
        items: [{ skuId: 104, quantity: 1 }],
      })
    ).resolves.toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain("o.channel = $3");
  });

  it("marca o pedido reservado do próprio cliente para retirada no balcão", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const client = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        return {
          rows: sql.includes("UPDATE orders") ? [{ order_id: "ord-pickup" }] : [],
          rowCount: sql.includes("UPDATE orders") ? 1 : 1,
        };
      }),
      release: vi.fn(),
    };
    const pool = { connect: vi.fn().mockResolvedValue(client) } as unknown as Pool;
    const repo = createPostgresOrdersCheckoutRepository(pool);

    await expect(
      repo.markOrderForPickup?.({
        orderId: "33333333-3333-4333-8333-333333333333",
        customerId: "cli-42",
        requestId: "req-pickup",
      })
    ).resolves.toBe(true);

    const update = calls.find(({ sql }) => sql.includes("UPDATE orders"));
    expect(update?.sql).toContain("customer_ref = $2");
    expect(update?.sql).toContain("fulfillment_mode = 'BALCAO'");
    expect(update?.sql).toContain("status = 'AguardandoPagamento'");
    expect(update?.sql).toContain("reservation_expires_at IS NOT NULL");
    expect(update?.sql).toContain("EXISTS");
    expect(calls.some(({ params }) => params?.[4] === "PICKUP_PAYMENT_SELECTED")).toBe(true);
    expect(calls[calls.length - 1].sql).toBe("COMMIT");
    expect(client.release).toHaveBeenCalledOnce();
  });
});
