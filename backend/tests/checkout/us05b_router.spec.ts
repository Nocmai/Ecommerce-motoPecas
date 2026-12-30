/** Verifica validação HTTP e autorização nas rotas de reserva de estoque. */
import express from 'express';
import { describe, expect, it, vi } from 'vitest';
import { attachRequestId } from '../../app/core/request_id';
import { CheckoutRequest, createCheckoutRouter } from '../../app/modules/checkout/router';
import { CheckoutStockService, OutOfStockConflictError } from '../../app/modules/checkout/service';

function makeApp(
  role: CheckoutRequest['user'] extends infer U ? (U extends { role: infer R } ? R : never) : never,
  serviceMock: Partial<CheckoutStockService>
) {
  const app = express();
  app.use(express.json());
  app.use(attachRequestId);
  app.use((req: CheckoutRequest, _res, next) => {
    if (role) {
      req.user = { id: 'actor-1', role };
    }
    next();
  });
  app.use('/api/checkout', createCheckoutRouter(serviceMock as CheckoutStockService));
  return app;
}

async function invokeJson(
  app: express.Express,
  method: 'POST',
  path: string,
  body: unknown,
  headers: Record<string, string> = {}
) {
  const server = app.listen(0);
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    const json = await res.json();
    return { status: res.status, headers: res.headers, json };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('US05b — Contrato HTTP e RBAC da rota /api/checkout/reserve-stock', () => {
  it('retorna 403 para perfil atendente', async () => {
    const app = makeApp('atendente', { reserveStock: vi.fn() });
    const res = await invokeJson(
      app,
      'POST',
      '/api/checkout/reserve-stock',
      { channel: 'ACCOUNT', items: [{ skuId: 104, quantity: 1 }] },
      { 'x-request-id': 'req-403' }
    );

    expect(res.status).toBe(403);
    expect(res.json.error).toBe('FORBIDDEN');
    expect(res.headers.get('x-request-id')).toBe('req-403');
  });

  it('retorna 422 quando items está vazio ou quantidade é inválida', async () => {
    const app = makeApp('cliente', { reserveStock: vi.fn() });
    const res = await invokeJson(app, 'POST', '/api/checkout/reserve-stock', {
      orderId: '33333333-3333-4333-8333-333333333333',
      channel: 'ACCOUNT',
      items: [],
    });

    expect(res.status).toBe(422);
    expect(res.json.error).toBe('VALIDATION_ERROR');
  });

  it('rejeita reserva sem orderId ou com orderId inválido sem chamar o serviço', async () => {
    const reserveStock = vi.fn();
    const app = makeApp('cliente', { reserveStock });

    const missingOrder = await invokeJson(app, 'POST', '/api/checkout/reserve-stock', {
      channel: 'ACCOUNT',
      items: [{ skuId: 104, quantity: 1 }],
    });
    const invalidOrder = await invokeJson(app, 'POST', '/api/checkout/reserve-stock', {
      orderId: 'not-a-uuid',
      channel: 'ACCOUNT',
      items: [{ skuId: 104, quantity: 1 }],
    });

    expect(missingOrder.status).toBe(422);
    expect(invalidOrder.status).toBe(422);
    expect(reserveStock).not.toHaveBeenCalled();
  });

  it('retorna 409 OUT_OF_STOCK quando o serviço esgota os retries', async () => {
    const app = makeApp('visitante', {
      reserveStock: vi.fn().mockRejectedValue(new OutOfStockConflictError('Conflito', 3)),
    });

    const res = await invokeJson(app, 'POST', '/api/checkout/reserve-stock', {
      orderId: '33333333-3333-4333-8333-333333333333',
      channel: 'GUEST',
      items: [{ skuId: 104, quantity: 1 }],
    });

    expect(res.status).toBe(409);
    expect(res.json.error).toBe('OUT_OF_STOCK');
    expect(res.json.attempts).toBe(3);
  });

  it('retorna 429 após 30 reservas por IP em um minuto', async () => {
    const reserveStock = vi.fn().mockResolvedValue({
      orderId: '11111111-1111-4111-8111-111111111111',
      status: 'AguardandoPagamento',
      reservations: [],
    });
    const app = makeApp('visitante', { reserveStock });

    let response: Awaited<ReturnType<typeof invokeJson>> | undefined;
    for (let attempt = 0; attempt < 31; attempt += 1) {
      response = await invokeJson(app, 'POST', '/api/checkout/reserve-stock', {
        orderId: '33333333-3333-4333-8333-333333333333',
        channel: 'GUEST',
        items: [{ skuId: 104, quantity: 1 }],
      });
    }

    expect(response?.status).toBe(429);
    expect(response?.json.code).toBe('RATE_LIMIT_EXCEEDED');
    expect(response?.headers.get('retry-after')).toBeTruthy();
    expect(reserveStock).toHaveBeenCalledTimes(30);
  });
});
