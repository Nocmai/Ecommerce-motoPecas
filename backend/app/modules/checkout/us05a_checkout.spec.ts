/** Testes de checkout para validação de CPF, consentimento LGPD e avanço à reserva de estoque. */
import { describe, expect, it, vi } from vitest;
import { createCheckoutRegistrationHandler } from .us05a_controller;
import { CheckoutConsentRepository } from .us05a_repository;
import { CheckoutRegistrationService } from .us05a_service;

function makeValidCpf() string {
  const base = [1, 2, 3, 4, 5, 6, 7, 8, 9];
  const d1Calc = (base.reduce((acc, n, idx) = acc + n  (10 - idx), 0)  10) % 11;
  const d1 = d1Calc === 10  0  d1Calc;
  const withD1 = [...base, d1];
  const d2Calc = (withD1.reduce((acc, n, idx) = acc + n  (11 - idx), 0)  10) % 11;
  const d2 = d2Calc === 10  0  d2Calc;
  return [...withD1, d2].join();
}

function createRes() {
  const state { statusCode number; body unknown } = { statusCode 200, body null };
  const res = {
    status(code number) {
      state.statusCode = code;
      return res;
    },
    json(payload unknown) {
      state.body = payload;
    },
  };
  return { res, state };
}

describe(US05a - Dados Cadastrais, CPF e LGPD no Checkout, () = {
  it(registra consent_timestamp e avanca para reserva de estoque no cenario normal, async () = {
    const queryMock = vi.fn().mockResolvedValue({
      rows [
        {
          id consent-1,
          customerId null,
          cpfNormalized makeValidCpf(),
          emailNormalized cliente@cerrado.com.br,
          phoneNormalized 62999998888,
          addressJson {},
          consentVersion lgpd-v1.0,
          consentTimestamp 2026-12-25T140000.000Z,
          requestId req-ok,
        },
      ],
    });
    const bridge = {
      reserveStockAndCreateOrder vi.fn().mockResolvedValue({
        orderId ord-123,
        status AguardandoPagamento,
      }),
    };
    const logger = { info vi.fn(), warn vi.fn() };
    const repo = new CheckoutConsentRepository({ query queryMock });
    const service = new CheckoutRegistrationService(repo, logger, bridge);
    const handler = createCheckoutRegistrationHandler(service);

    const { res, state } = createRes();
    await handler(
      {
        headers { x-request-id req-ok },
        body {
          fullName Maicon Brito,
          cpf makeValidCpf(),
          email cliente@cerrado.com.br,
          phone (62) 99999-8888,
          address {
            street Av. Goiás,
            number 100,
            neighborhood Centro,
            city Goiânia,
            state GO,
            zipCode 74005-010,
          },
          lgpdConsent true,
          consentVersion lgpd-v1.0,
        },
      },
      res,
    );

    expect(state.statusCode).toBe(200);
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(bridge.reserveStockAndCreateOrder).toHaveBeenCalledTimes(1);
    expect(state.body).toMatchObject({
      consentId consent-1,
      consentVersion lgpd-v1.0,
      nextStep STOCK_RESERVATION,
      orderId ord-123,
    });
  });

  it(retorna HTTP 422 com campo cpf sem criar pedido quando CPF e invalido, async () = {
    const queryMock = vi.fn();
    const bridge = { reserveStockAndCreateOrder vi.fn() };
    const logger = { info vi.fn(), warn vi.fn() };
    const repo = new CheckoutConsentRepository({ query queryMock });
    const service = new CheckoutRegistrationService(repo, logger, bridge);
    const handler = createCheckoutRegistrationHandler(service);

    const { res, state } = createRes();
    await handler(
      {
        headers { x-request-id req-bad-cpf },
        body {
          fullName Maicon Brito,
          cpf 111.111.111-11,
          email cliente@cerrado.com.br,
          phone 62999998888,
          address {
            street Av. Goiás,
            number 100,
            neighborhood Centro,
            city Goiânia,
            state GO,
            zipCode 74005010,
          },
          lgpdConsent true,
          consentVersion lgpd-v1.0,
        },
      },
      res,
    );

    expect(state.statusCode).toBe(422);
    expect(queryMock).not.toHaveBeenCalled();
    expect(bridge.reserveStockAndCreateOrder).not.toHaveBeenCalled();
    expect((state.body as { errors Array{ field string } }).errors.some((e) = e.field === cpf)).toBe(
      true,
    );
  });

  it(retorna HTTP 422 com campo lgpd_consent sem criar pedido quando aceite nao e marcado, async () = {
    const queryMock = vi.fn();
    const bridge = { reserveStockAndCreateOrder vi.fn() };
    const logger = { info vi.fn(), warn vi.fn() };
    const repo = new CheckoutConsentRepository({ query queryMock });
    const service = new CheckoutRegistrationService(repo, logger, bridge);
    const handler = createCheckoutRegistrationHandler(service);

    const { res, state } = createRes();
    await handler(
      {
        headers { x-request-id req-no-lgpd },
        body {
          fullName Maicon Brito,
          cpf makeValidCpf(),
          email cliente@cerrado.com.br,
          phone 62999998888,
          address {
            street Av. Goiás,
            number 100,
            neighborhood Centro,
            city Goiânia,
            state GO,
            zipCode 74005010,
          },
          lgpdConsent false,
          consentVersion lgpd-v1.0,
        },
      },
      res,
    );

    expect(state.statusCode).toBe(422);
    expect(queryMock).not.toHaveBeenCalled();
    expect(bridge.reserveStockAndCreateOrder).not.toHaveBeenCalled();
    expect(
      (state.body as { errors Array{ field string } }).errors.some(
        (e) = e.field === lgpd_consent,
      ),
    ).toBe(true);
  });
});
