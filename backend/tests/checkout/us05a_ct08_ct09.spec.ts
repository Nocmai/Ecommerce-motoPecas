/** Testa CT08/CT09: aceite obrigatório e rejeição sem persistência de dados inválidos. */
import { describe, expect, it, vi } from "vitest";
import { postCheckoutOrdersHandler } from "../../app/modules/checkout/us05a_orders_route";


function buildValidCpf(): string {
  const n = [1, 2, 3, 4, 5, 6, 7, 8, 9];
  const d1Calc = (n.reduce((s, v, i) => s + v * (10 - i), 0) * 10) % 11;
  const d1 = d1Calc === 10 ? 0 : d1Calc;
  const n1 = [...n, d1];
  const d2Calc = (n1.reduce((s, v, i) => s + v * (11 - i), 0) * 10) % 11;
  const d2 = d2Calc === 10 ? 0 : d2Calc;
  return [...n1, d2].join("");
}

function mockRes() {
  const out: { status: number; body: unknown } = { status: 200, body: null };
  const res = {
    status(code: number) {
      out.status = code;
      return {
        json(payload: unknown) {
          out.body = payload;
        },
      };
    },
  };
  return { res, out };
}

describe("US05a - CT08 e CT09 em POST /checkout/orders", () => {
  it("ignora customer_id do corpo e usa somente req.user.id", async () => {
    const repo = {
      createOrderWithConsent: vi.fn().mockResolvedValue({
        orderId: "ord-owner",
        status: "AguardandoPagamento",
        consentTimestamp: "2026-12-25T14:22:00.000Z",
      }),
    };
    const logger = { info: vi.fn(), warn: vi.fn() };
    const handler = postCheckoutOrdersHandler(repo, logger);
    const body = {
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
      items: [{ sku_variant_id: "var-1", quantity: 1 }],
      customer_id: "attacker-selected-account",
    };

    await handler(
      {
        headers: { "x-request-id": "req-owner" },
        body,
        user: { id: "authenticated-account", role: "cliente" },
      },
      mockRes().res,
    );

    expect(repo.createOrderWithConsent.mock.calls[0][0]).toMatchObject({
      customerId: "authenticated-account",
      actorRole: "cliente",
    });
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ actor_id: "authenticated-account" }),
    );

    await handler(
      {
        headers: { "x-request-id": "req-guest" },
        body,
      },
      mockRes().res,
    );
    expect(repo.createOrderWithConsent.mock.calls[1][0]).toMatchObject({
      customerId: null,
      actorRole: "visitante",
    });
  });

  it("CT08: cria pedido com cpf_validated, consent_version e consent_timestamp", async () => {
    const repo = {
      createOrderWithConsent: vi.fn().mockResolvedValue({
        orderId: "ord-ct08",
        status: "AguardandoPagamento",
        consentTimestamp: "2026-12-25T14:22:00.000Z",
      }),
    };
    const logger = { info: vi.fn(), warn: vi.fn() };
    const handler = postCheckoutOrdersHandler(repo, logger);
    const { res, out } = mockRes();

    await handler(
      {
        headers: { "x-request-id": "req-ct08" },
        body: {
          full_name: "Maicon Brito",
          cpf: buildValidCpf(),
          email: "cliente@cerrado.com.br",
          phone: "(62) 99999-0000",
          address: {
            street: "Av. Anhanguera",
            number: "500",
            neighborhood: "Centro",
            city: "Goiânia",
            state: "go",
            zip_code: "74043-010",
          },
          lgpd_consent: true,
          consent_version: "lgpd-v1.0",
          items: [{ sku_variant_id: "var-1", quantity: 1 }],
        },
      },
      res,
    );

    expect(out.status).toBe(201);
    expect(repo.createOrderWithConsent).toHaveBeenCalledTimes(1);
    expect(out.body).toMatchObject({
      order_id: "ord-ct08",
      cpf_validated: true,
      consent_version: "lgpd-v1.0",
    });
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        cpf_masked: "***.456.789-**",
      }),
    );
  });

  it("reutiliza pedido e responde 200 ao repetir o mesmo requestId", async () => {
    const repo = {
      createOrderWithConsent: vi.fn().mockResolvedValue({
        orderId: "ord-replayed",
        status: "PendenteRetirada",
        consentTimestamp: "2026-12-25T14:22:00.000Z",
        duplicate: true,
      }),
    };
    const handler = postCheckoutOrdersHandler(repo, { info: vi.fn(), warn: vi.fn() });
    const { res, out } = mockRes();

    await handler(
      {
        headers: { "x-request-id": "req-replayed" },
        body: {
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
          items: [{ sku_variant_id: "var-1", quantity: 1 }],
        },
      },
      res,
    );

    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({
      order_id: "ord-replayed",
      status: "PendenteRetirada",
      duplicate: true,
    });
  });

  it("CT09: retorna HTTP 422 com cpf e lgpd_consent sem criar pedido", async () => {
    const repo = { createOrderWithConsent: vi.fn() };
    const logger = { info: vi.fn(), warn: vi.fn() };
    const handler = postCheckoutOrdersHandler(repo, logger);
    const { res, out } = mockRes();

    await handler(
      {
        headers: { "x-request-id": "req-ct09" },
        body: {
          full_name: "Maicon Brito",
          cpf: "000.000.000-00",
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
          lgpd_consent: false,
          consent_version: "lgpd-v1.0",
          items: [{ sku_variant_id: "var-1", quantity: 1 }],
        },
      },
      res,
    );

    expect(out.status).toBe(422);
    expect(repo.createOrderWithConsent).not.toHaveBeenCalled();
    const fields = (out.body as { errors: Array<{ field: string }> }).errors.map((e) => e.field);
    expect(fields).toContain("cpf");
    expect(fields).toContain("lgpd_consent");
  });

  it("identifica cada campo incorreto do endereço no retorno de validação", async () => {
    const repo = { createOrderWithConsent: vi.fn() };
    const logger = { info: vi.fn(), warn: vi.fn() };
    const handler = postCheckoutOrdersHandler(repo, logger);
    const { res, out } = mockRes();

    await handler(
      {
        headers: { "x-request-id": "req-invalid-address" },
        body: {
          full_name: "Maicon Brito",
          cpf: buildValidCpf(),
          email: "cliente@cerrado.com.br",
          phone: "62999990000",
          address: {
            street: "",
            number: "",
            neighborhood: "",
            city: "",
            state: "G",
            zip_code: "123",
          },
          lgpd_consent: true,
          consent_version: "lgpd-v1.0",
          items: [{ sku_variant_id: "var-1", quantity: 1 }],
        },
      },
      res,
    );

    expect(out.status).toBe(422);
    expect((out.body as { errors: Array<{ field: string; message: string }> }).errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: "street", message: "Informe o logradouro." }),
        expect.objectContaining({ field: "number", message: "Informe o número do endereço." }),
        expect.objectContaining({ field: "neighborhood", message: "Informe o bairro." }),
        expect.objectContaining({ field: "city", message: "Informe a cidade." }),
        expect.objectContaining({ field: "state", message: "Informe a UF com 2 letras." }),
        expect.objectContaining({ field: "zip_code", message: "O CEP deve conter 8 números." }),
      ]),
    );
    expect(repo.createOrderWithConsent).not.toHaveBeenCalled();
  });
});
