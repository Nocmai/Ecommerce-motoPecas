/** Confirma criação via HTTP e propagação do identificador de requisição no fluxo bem-sucedido. */
import express from 'express';
import { describe, expect, it, vi } from 'vitest';
import { attachRequestId } from '../../app/core/request_id';
import { CheckoutRequest, createCheckoutRouter } from '../../app/modules/checkout/router';
import { CheckoutStockService } from '../../app/modules/checkout/service';

describe('US05b — Rota HTTP (fluxo 201 Created)', () => {
  it('retorna 201 e propaga x-request-id quando a reserva é concluída', async () => {
    const reserveStock = vi.fn().mockResolvedValue({
      orderId: '11111111-1111-4111-8111-111111111111',
      status: 'AguardandoPagamento',
      reservations: [
        { skuId: 104, reservedQuantity: 1, remainingQuantity: 4, version: 4 },
      ],
    });

    const app = express();
    app.use(express.json());
    app.use(attachRequestId);
    app.use((req: CheckoutRequest, _res, next) => {
      req.user = { id: 'user-42', role: 'cliente' };
      next();
    });
    app.use('/api/checkout', createCheckoutRouter({ reserveStock } as unknown as CheckoutStockService));

    const server = app.listen(0);
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/checkout/reserve-stock`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-request-id': 'req-201-check',
        },
        body: JSON.stringify({
          orderId: '22222222-2222-4222-8222-222222222222',
          channel: 'ACCOUNT',
          items: [{ skuId: 104, quantity: 1 }],
        }),
      });
      const json = await res.json();

      expect(res.status).toBe(201);
      expect(res.headers.get('x-request-id')).toBe('req-201-check');
      expect(json.status).toBe('AguardandoPagamento');
      expect(json.reservations[0].version).toBe(4);
      expect(reserveStock).toHaveBeenCalledWith(
        expect.objectContaining({
          orderId: '22222222-2222-4222-8222-222222222222',
          channel: 'ACCOUNT',
        })
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('reserva como visitante no pedido pré-criado e ignora channel enviado no corpo', async () => {
    const reserveStock = vi.fn().mockResolvedValue({
      orderId: '33333333-3333-4333-8333-333333333333',
      status: 'AguardandoPagamento',
      reservations: [],
    });

    const app = express();
    app.use(express.json());
    app.use(attachRequestId);
    app.use('/api/checkout', createCheckoutRouter({ reserveStock } as unknown as CheckoutStockService));

    const server = app.listen(0);
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/checkout/reserve-stock`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orderId: '33333333-3333-4333-8333-333333333333',
          channel: 'ACCOUNT',
          items: [{ skuId: 104, quantity: 1 }],
        }),
      });

      expect(res.status).toBe(201);
      expect(reserveStock).toHaveBeenCalledWith(
        expect.objectContaining({
          actorId: 'guest',
          actorRole: 'visitante',
          channel: 'GUEST',
          orderId: '33333333-3333-4333-8333-333333333333',
        })
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
