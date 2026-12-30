/** Testa assinaturas, idempotência Pix e fluxos de pagamento com cartão. */
import crypto from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import { CheckoutPaymentsService } from '../../app/modules/checkout/us06a_payments_service';
import { CheckoutPaymentsRepository } from '../../app/modules/checkout/us06a_payments_repository';

describe('US06a - Pix idempotente, HMAC e cartão parcelado', () => {
  const secret = 'test-webhook-secret';

  function sign(raw: string): string {
    return crypto.createHmac('sha256', secret).update(raw).digest('hex');
  }

  it('rejeita webhook Pix com assinatura HMAC inválida (401)', async () => {
    const repo = {
      findPayableOrder: vi.fn(),
      createIntent: vi.fn(),
      confirmPixWebhookIdempotent: vi.fn(),
    };
    const logger = { info: vi.fn(), warn: vi.fn() };
    const service = new CheckoutPaymentsService(repo as never, secret, logger);

    const rawBody = JSON.stringify({
      eventId: 'evt-1',
      paymentIntentId: '11111111-1111-4111-8111-111111111111',
    });

    await expect(
      service.handlePixWebhook({
        requestId: 'req-1',
        rawBody,
        signature: 'assinatura-invalida',
        eventId: 'evt-1',
        paymentIntentId: '11111111-1111-4111-8111-111111111111',
      })
    ).rejects.toMatchObject({ code: 'INVALID_HMAC_SIGNATURE' });

    expect(repo.confirmPixWebhookIdempotent).not.toHaveBeenCalled();
  });

  it('processa webhook Pix uma vez e marca duplicado em reenvio com mesmo event_id', async () => {
    const repo = {
      findPayableOrder: vi.fn(),
      createIntent: vi.fn(),
      confirmPixWebhookIdempotent: vi
        .fn()
        .mockResolvedValueOnce({ duplicate: false, status: 'PAID' })
        .mockResolvedValueOnce({ duplicate: true, status: 'ALREADY_PROCESSED' }),
    };
    const logger = { info: vi.fn(), warn: vi.fn() };
    const service = new CheckoutPaymentsService(repo as never, secret, logger);

    const rawBody = JSON.stringify({
      eventId: 'evt-dup-1',
      paymentIntentId: '11111111-1111-4111-8111-111111111111',
    });
    const sig = sign(rawBody);

    const first = await service.handlePixWebhook({
      requestId: 'req-2',
      rawBody,
      signature: sig,
      eventId: 'evt-dup-1',
      paymentIntentId: '11111111-1111-4111-8111-111111111111',
    });
    const second = await service.handlePixWebhook({
      requestId: 'req-3',
      rawBody,
      signature: sig,
      eventId: 'evt-dup-1',
      paymentIntentId: '11111111-1111-4111-8111-111111111111',
    });

    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
  });

  it('não marca cartão como pago quando o provedor não está configurado', async () => {
    const repo = {
      findPayableOrder: vi.fn().mockResolvedValue({ amountCents: 45000 }),
      createIntent: vi.fn().mockResolvedValue({
        paymentIntentId: '22222222-2222-4222-8222-222222222222',
        orderId: '33333333-3333-4333-8333-333333333333',
        method: 'CARD_INSTALLMENT',
        amountCents: 45000,
        installments: 6,
        status: 'PAID',
        expiresAt: null,
      }),
      confirmPixWebhookIdempotent: vi.fn(),
    };
    const logger = { info: vi.fn(), warn: vi.fn() };
    const service = new CheckoutPaymentsService(repo as never, secret, logger);

    await expect(
      service.createPaymentIntent({
        requestId: 'req-4',
        orderId: '33333333-3333-4333-8333-333333333333',
        method: 'CARD_INSTALLMENT',
        actorId: 'user-1',
        installments: 6,
      })
    ).rejects.toMatchObject({ code: 'PAYMENT_PROVIDER_UNAVAILABLE', httpStatus: 503 });

    expect(repo.createIntent).not.toHaveBeenCalled();
  });

  it('usa o total do pedido obtido no servidor ao criar Pix', async () => {
    const repo = {
      findPayableOrder: vi.fn().mockResolvedValue({ amountCents: 45000 }),
      createIntent: vi.fn().mockResolvedValue({
        paymentIntentId: '22222222-2222-4222-8222-222222222222',
        orderId: '33333333-3333-4333-8333-333333333333',
        method: 'PIX',
        amountCents: 45000,
        installments: 1,
        status: 'PENDING',
        expiresAt: null,
      }),
      confirmPixWebhookIdempotent: vi.fn(),
    };
    const service = new CheckoutPaymentsService(
      repo as never,
      secret,
      { info: vi.fn(), warn: vi.fn() }
    );

    await service.createPaymentIntent({
      requestId: 'req-5',
      orderId: '33333333-3333-4333-8333-333333333333',
      actorId: 'user-1',
      method: 'PIX',
      installments: 1,
    });

    expect(repo.findPayableOrder).toHaveBeenCalledWith(
      '33333333-3333-4333-8333-333333333333',
      'user-1'
    );
    expect(repo.createIntent).toHaveBeenCalledWith(
      expect.objectContaining({ amountCents: 45000, status: 'PENDING', paidAt: null })
    );
  });

  it('mantém chave de idempotência e timeout nas tentativas do mesmo pagamento Mercado Pago', async () => {
    let intentNumber = 0;
    const repo = {
      findPayableOrder: vi.fn().mockResolvedValue({ amountCents: 45000 }),
      createIntent: vi.fn().mockImplementation(async () => ({
        paymentIntentId: `intent-${++intentNumber}`,
        orderId: '33333333-3333-4333-8333-333333333333',
        method: 'CARD_INSTALLMENT',
        amountCents: 45000,
        installments: 1,
        status: 'PENDING',
        expiresAt: null,
      })),
      updateIntentStatus: vi.fn().mockResolvedValue({ status: 'PAID' }),
      confirmPixWebhookIdempotent: vi.fn(),
    };
    const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      json: async () => ({ id: 'provider-payment-1', status: 'approved' }),
    }) as Response);
    const service = new CheckoutPaymentsService(
      repo as never,
      secret,
      { info: vi.fn(), warn: vi.fn() },
      { accessToken: 'test-token', fetcher }
    );
    const input = {
      orderId: '33333333-3333-4333-8333-333333333333',
      method: 'CARD_INSTALLMENT' as const,
      actorId: 'user-1',
      installments: 1,
      cardToken: 'card-token',
      paymentMethodId: 'visa',
      payerEmail: 'customer@example.test',
    };

    await service.createPaymentIntent({ ...input, requestId: 'request-attempt-1' });
    await service.createPaymentIntent({ ...input, requestId: 'request-attempt-2' });

    const headers = fetcher.mock.calls.map(([, init]) => new Headers(init?.headers));
    expect(headers[0].get('X-Idempotency-Key')).toBe(headers[1].get('X-Idempotency-Key'));
    expect(headers[0].get('X-Idempotency-Key')).toBe(
      `payment-CARD_INSTALLMENT-${input.orderId}`
    );
    expect(fetcher.mock.calls.every(([, init]) => init?.signal instanceof AbortSignal)).toBe(true);
  });

  it('recusa pedido de outro ator sem criar intenção', async () => {
    const repo = {
      findPayableOrder: vi.fn().mockResolvedValue(null),
      createIntent: vi.fn(),
      confirmPixWebhookIdempotent: vi.fn(),
    };
    const service = new CheckoutPaymentsService(
      repo as never,
      secret,
      { info: vi.fn(), warn: vi.fn() }
    );

    await expect(
      service.createPaymentIntent({
        requestId: 'req-6',
        orderId: '33333333-3333-4333-8333-333333333333',
        actorId: 'user-1',
        method: 'PIX',
      })
    ).rejects.toMatchObject({ code: 'PAYABLE_ORDER_NOT_FOUND', httpStatus: 404 });
    expect(repo.createIntent).not.toHaveBeenCalled();
  });

  it('marca o pedido como disponível no balcão após confirmar pagamento online', async () => {
    const calls: string[] = [];
    const client = {
      query: vi.fn(async (sql: string) => {
        calls.push(sql);
        const normalizedSql = sql.replace(/\s+/g, ' ');
        if (normalizedSql.includes('SELECT order_id FROM payment_intents')) {
          return {
            rows: [{ order_id: '33333333-3333-4333-8333-333333333333' }],
            rowCount: 1,
          };
        }
        if (sql.includes('SELECT status') && sql.includes('FROM orders')) {
          return { rows: [{ status: 'AguardandoPagamento' }], rowCount: 1 };
        }
        if (sql.includes('SELECT status, expires_at')) {
          return { rows: [{ status: 'PENDING', expires_at: null }], rowCount: 1 };
        }
        if (sql.includes('UPDATE payment_intents')) {
          return {
            rows: [{
              paymentIntentId: '22222222-2222-4222-8222-222222222222',
              orderId: '33333333-3333-4333-8333-333333333333',
              method: 'PIX',
              amountCents: 45000,
              installments: 1,
              status: 'PAID',
              expiresAt: null,
            }],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 1 };
      }),
      release: vi.fn(),
    };
    const pool = { connect: vi.fn().mockResolvedValue(client) } as never;
    const repository = new CheckoutPaymentsRepository(pool);

    await repository.updateIntentStatus(
      '22222222-2222-4222-8222-222222222222',
      'PAID'
    );

    const orderUpdate = calls.find((sql) => sql.includes('UPDATE orders'));
    expect(orderUpdate).toContain("fulfillment_mode = 'BALCAO'");
    expect(orderUpdate).toContain("'PendenteRetirada'");
    expect(orderUpdate).toContain("payment_status = 'PAID'");
    expect(calls[calls.length - 1]).toBe('COMMIT');
  });
});
