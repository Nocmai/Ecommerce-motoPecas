import { describe, expect, it, vi } from 'vitest';
import { createMercadoPagoRefundGateway } from '../../app/modules/orders/mercadoPagoRefundGateway';

describe('Mercado Pago refund gateway', () => {
  it('estorna o payment intent informado pelo outbox, não o mais recente do pedido', async () => {
    const pool = {
      query: vi.fn().mockResolvedValue({
        rows: [{
          payment_intent_id: 'intent-duplicado',
          provider_payment_id: 'provider-duplicado',
        }],
      }),
    };
    const fetcher = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: 'refund-duplicado', status: 'approved' }),
    });
    const gateway = createMercadoPagoRefundGateway(pool as never, {
      accessToken: 'test-token',
      fetcher: fetcher as never,
    });

    const result = await gateway.refundOrder({
      orderId: 'order-1',
      paymentIntentId: 'intent-duplicado',
      amountCents: 1000,
      reason: 'LATE_PAYMENT_DUPLICATE',
      requestId: 'request-1',
    });

    expect(pool.query).toHaveBeenCalledWith(
      expect.stringContaining('payment_intent_id = $1::uuid'),
      ['intent-duplicado', 'order-1']
    );
    expect(fetcher).toHaveBeenCalledWith(
      expect.stringContaining('/v1/payments/provider-duplicado/refunds'),
      expect.objectContaining({
        headers: expect.objectContaining({
          'X-Idempotency-Key': 'refund-intent-duplicado',
        }),
      })
    );
    expect(result).toEqual({ status: 'REFUNDED', reference: 'refund-duplicado' });
  });
});
