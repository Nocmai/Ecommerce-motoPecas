/** Verifica CT08/CT09: persistência do consentimento e rejeição de dados inválidos. */
import { describe, expect, it, vi } from "vitest";
import { postCheckoutOrdersHandler } from "./us05a_orders_route";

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
});
