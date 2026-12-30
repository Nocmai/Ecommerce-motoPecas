/** Testa cancelamento autorizado, devolução de estoque e integração com o estorno. */
import { createHash } from 'node:crypto';
import express from 'express';
import { describe, expect, it, vi } from 'vitest';
import type { PoolClient } from 'pg';
import {
  cancelOrderService,
  CancellationError,
  RefundGatewayUnavailableError,
  type RefundGateway,
  type StructuredLogger,
} from '../../app/modules/orders/cancelOrderService.js';
import type { CancellationRepository } from '../../app/modules/orders/cancellationRepository.js';
import { createMercadoPagoRefundGateway } from '../../app/modules/orders/mercadoPagoRefundGateway.js';
import {
  createOrderCancellationRouter,
  type CancellationRequest,
} from '../../app/modules/orders/cancellationRouter.js';

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

describe('US08 - Cancelamento e Estorno (Conta ou Visitante via token/OTP)', () => {
  const logger: StructuredLogger = { info: vi.fn(), warn: vi.fn() };

  it('reutiliza chave de idempotência e timeout nas tentativas do mesmo estorno', async () => {
    const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      json: async () => ({ results: [{ id: 'provider-payment-1' }], id: 'refund-1', status: 'approved' }),
    }) as Response);
    const pool = {
      query: vi.fn().mockResolvedValue({
        rows: [{ payment_intent_id: 'intent-1', provider_payment_id: null }],
      }),
    } as never;
    const gateway = createMercadoPagoRefundGateway(pool, {
      accessToken: 'test-token',
      fetcher,
    });
    const params = {
      orderId: '33333333-3333-4333-8333-333333333333',
      amountCents: 5000,
      reason: 'CUSTOMER_REQUESTED_CANCELLATION',
    };

    await gateway.refundOrder({ ...params, requestId: 'request-attempt-1' });
    await gateway.refundOrder({ ...params, requestId: 'request-attempt-2' });

    const refundCalls = fetcher.mock.calls.filter(([url]) => url.endsWith('/refunds'));
    const headers = refundCalls.map(([, init]) => new Headers(init?.headers));
    expect(headers[0].get('X-Idempotency-Key')).toBe(headers[1].get('X-Idempotency-Key'));
    expect(headers[0].get('X-Idempotency-Key')).toBe(`refund-${params.orderId}`);
    expect(fetcher.mock.calls.every(([, init]) => init?.signal instanceof AbortSignal)).toBe(true);
  });

  it('cancela pedido PagamentoAprovado, dispara estorno e devolve estoque', async () => {
    const fakeClient = {} as PoolClient;
    const restoreSpy = vi.fn().mockResolvedValue(undefined);
    const refundSpy = vi.fn().mockResolvedValue({ status: 'REFUNDED', reference: 'rf_123' });

    const repo: CancellationRepository = {
      withTransaction: async (fn) => fn(fakeClient),
      lockOrderForCancellation: vi.fn().mockResolvedValue({
        order_id: '33333333-3333-4333-8333-333333333333',
        user_id: 'user-1',
        status: 'PagamentoAprovado',
        total_cents: 18500,
        refund_status: null,
        refund_reference: null,
        guest_cancel_token_hash: null,
        guest_otp_hash: null,
        guest_otp_expires_at: null,
        items: [{ sku_id: 'SKU-LUVA-M', quantity: 1 }],
      }),
      restoreInventoryItems: restoreSpy,
      markOrderCancelled: vi.fn().mockResolvedValue(true),
      appendAuditLog: vi.fn().mockResolvedValue(undefined),
    };

    const gateway: RefundGateway = { refundOrder: refundSpy };

    const result = await cancelOrderService(repo, gateway, logger, {
      orderId: '33333333-3333-4333-8333-333333333333',
      requestId: 'req-us08-1',
      actor: { id: 'user-1', role: 'cliente' },
    });

    expect(result).toEqual({
      order_id: '33333333-3333-4333-8333-333333333333',
      status: 'Cancelado',
      refund_status: 'REFUNDED',
      refund_reference: 'rf_123',
      inventory_restored: true,
    });
    expect(refundSpy).toHaveBeenCalledTimes(1);
    expect(restoreSpy).toHaveBeenCalledTimes(1);
  });

  it('rejeita visitante sem token/OTP válido com HTTP 403', async () => {
    const fakeClient = {} as PoolClient;
    const repo: CancellationRepository = {
      withTransaction: async (fn) => fn(fakeClient),
      lockOrderForCancellation: vi.fn().mockResolvedValue({
        order_id: '33333333-3333-4333-8333-333333333333',
        user_id: null,
        status: 'PagamentoAprovado',
        total_cents: 10000,
        refund_status: null,
        refund_reference: null,
        guest_cancel_token_hash: sha256('token-valido'),
        guest_otp_hash: sha256('654321'),
        guest_otp_expires_at: new Date(Date.now() + 60_000).toISOString(),
        items: [],
      }),
      restoreInventoryItems: vi.fn(),
      markOrderCancelled: vi.fn(),
      appendAuditLog: vi.fn().mockResolvedValue(undefined),
    };

    const gateway: RefundGateway = { refundOrder: vi.fn() };

    await expect(
      cancelOrderService(repo, gateway, logger, {
        orderId: '33333333-3333-4333-8333-333333333333',
        requestId: 'req-us08-403',
        actor: { id: null, role: 'visitante', guestToken: 'token-valido', guestOtp: '000000' },
      })
    ).rejects.toMatchObject({ httpStatus: 403, code: 'INVALID_GUEST_TOKEN_OR_OTP' } satisfies Partial<CancellationError>);
  });

  it('restaura estoque reservado ao cancelar pedido pendente sem pagamento', async () => {
    const fakeClient = {} as PoolClient;
    const restoreSpy = vi.fn().mockResolvedValue(undefined);
    const repo: CancellationRepository = {
      withTransaction: async (fn) => fn(fakeClient),
      lockOrderForCancellation: vi.fn().mockResolvedValue({
        order_id: '33333333-3333-4333-8333-333333333333',
        user_id: 'user-1',
        status: 'AguardandoPagamento',
        reservation_expires_at: new Date(Date.now() + 60_000),
        total_cents: 5000,
        refund_status: null,
        refund_reference: null,
        guest_cancel_token_hash: null,
        guest_otp_hash: null,
        guest_otp_expires_at: null,
        items: [{ sku_id: '104', quantity: 2 }],
      }),
      restoreInventoryItems: restoreSpy,
      markOrderCancelled: vi.fn().mockResolvedValue(true),
      appendAuditLog: vi.fn().mockResolvedValue(undefined),
    };

    const result = await cancelOrderService(
      repo,
      { refundOrder: vi.fn() },
      logger,
      {
        orderId: '33333333-3333-4333-8333-333333333333',
        requestId: 'req-pending-reserved-cancel',
        actor: { id: 'user-1', role: 'cliente' },
      }
    );

    expect(result.inventory_restored).toBe(true);
    expect(restoreSpy).toHaveBeenCalledWith(
      fakeClient,
      [{ sku_id: '104', quantity: 2 }],
      expect.objectContaining({ type: 'CANCELLATION', orderId: '33333333-3333-4333-8333-333333333333' })
    );
  });

  it('cancela BALCAO PendenteRetirada não pago sem solicitar estorno', async () => {
    const client = {} as PoolClient;
    const markOrderCancelled = vi.fn().mockResolvedValue(true);
    const restoreInventoryItems = vi.fn().mockResolvedValue(undefined);
    const repo: CancellationRepository = {
      withTransaction: async (fn) => fn(client),
      lockOrderForCancellation: vi.fn().mockResolvedValue({
        order_id: '33333333-3333-4333-8333-333333333333',
        user_id: 'user-1',
        status: 'PendenteRetirada',
        payment_status: 'PENDING',
        reservation_expires_at: new Date(Date.now() + 60_000),
        total_cents: 5000,
        refund_status: null,
        refund_reference: null,
        guest_cancel_token_hash: null,
        guest_otp_hash: null,
        guest_otp_expires_at: null,
        items: [{ sku_id: '104', quantity: 2 }],
      }),
      restoreInventoryItems,
      markOrderCancelled,
      appendAuditLog: vi.fn().mockResolvedValue(undefined),
    };
    const refundOrder = vi.fn();

    const result = await cancelOrderService(
      repo,
      { refundOrder },
      logger,
      {
        orderId: '33333333-3333-4333-8333-333333333333',
        requestId: 'req-pickup-unpaid-cancel',
        actor: { id: 'user-1', role: 'cliente' },
      }
    );

    expect(result).toMatchObject({
      status: 'Cancelado',
      refund_status: 'NOT_REQUIRED',
      inventory_restored: true,
    });
    expect(refundOrder).not.toHaveBeenCalled();
    expect(markOrderCancelled).toHaveBeenCalledWith(client, expect.objectContaining({
      refundStatus: 'NOT_REQUIRED',
    }));
    expect(restoreInventoryItems).toHaveBeenCalledTimes(1);
  });

  it('não cancela pedido pago quando não há provedor de estorno', async () => {
    const fakeClient = {} as PoolClient;
    const markOrderCancelled = vi.fn();
    const restoreInventoryItems = vi.fn();
    const markRefundPending = vi.fn().mockResolvedValue(true);
    const repo: CancellationRepository = {
      withTransaction: async (fn) => fn(fakeClient),
      lockOrderForCancellation: vi.fn().mockResolvedValue({
        order_id: '33333333-3333-4333-8333-333333333333',
        user_id: 'user-1',
        status: 'PagamentoAprovado',
        total_cents: 18500,
        refund_status: null,
        refund_reference: null,
        guest_cancel_token_hash: null,
        guest_otp_hash: null,
        guest_otp_expires_at: null,
        items: [{ sku_id: 'SKU-LUVA-M', quantity: 1 }],
      }),
      restoreInventoryItems,
      markOrderCancelled,
      markRefundPending,
      appendAuditLog: vi.fn(),
    };
    const gateway: RefundGateway = {
      refundOrder: vi.fn().mockRejectedValue(new RefundGatewayUnavailableError()),
    };

    const result = await cancelOrderService(repo, gateway, logger, {
        orderId: '33333333-3333-4333-8333-333333333333',
        requestId: 'req-refund-unavailable',
        actor: { id: 'user-1', role: 'cliente' },
      });

    expect(markOrderCancelled).not.toHaveBeenCalled();
    expect(restoreInventoryItems).not.toHaveBeenCalled();
    expect(markRefundPending).toHaveBeenCalledWith(fakeClient, {
      orderId: '33333333-3333-4333-8333-333333333333',
      refundReference: null,
    });
    expect(result).toMatchObject({
      status: 'PagamentoAprovado',
      refund_status: 'PENDING',
      inventory_restored: false,
    });
  });

  it('bloqueia cancelamento de pedido Entregue com HTTP 409 direcionando para US09', async () => {
    const fakeClient = {} as PoolClient;
    let transactionCount = 0;
    const persistedAudit: unknown[] = [];
    const repo: CancellationRepository = {
      withTransaction: async (fn) => {
        transactionCount += 1;
        return fn(fakeClient);
      },
      lockOrderForCancellation: vi.fn().mockResolvedValue({
        order_id: '33333333-3333-4333-8333-333333333333',
        user_id: 'user-1',
        status: 'Entregue',
        total_cents: 10000,
        refund_status: null,
        refund_reference: null,
        guest_cancel_token_hash: null,
        guest_otp_hash: null,
        guest_otp_expires_at: null,
        items: [],
      }),
      restoreInventoryItems: vi.fn(),
      markOrderCancelled: vi.fn(),
      appendAuditLog: vi.fn().mockImplementation(async (_client, entry) => {
        if (transactionCount === 2) persistedAudit.push(entry);
      }),
    };

    const refundOrder = vi.fn();
    const gateway: RefundGateway = { refundOrder };

    await expect(
      cancelOrderService(repo, gateway, logger, {
        orderId: '33333333-3333-4333-8333-333333333333',
        requestId: 'req-us08-409',
        actor: { id: 'user-1', role: 'cliente' },
      })
    ).rejects.toMatchObject({ httpStatus: 409, code: 'ORDER_ALREADY_DELIVERED' } satisfies Partial<CancellationError>);
    expect(refundOrder).not.toHaveBeenCalled();
    expect(transactionCount).toBe(2);
    expect(persistedAudit).toHaveLength(1);
    expect(persistedAudit[0]).toMatchObject({ event_type: 'ORDER_CANCEL_REJECTED' });
  });

  it.each(['SolicitacaoTroca', 'EmConferencia', 'EmAuditoria', 'VoucherEmitido'])(
    'não solicita estorno nem altera pedido no estado pós-entrega %s',
    async (status) => {
      const client = {} as PoolClient;
      const refundOrder = vi.fn();
      const markOrderCancelled = vi.fn();
      const markRefundPending = vi.fn();
      const restoreInventoryItems = vi.fn();
      const repo: CancellationRepository = {
        withTransaction: async (fn) => fn(client),
        lockOrderForCancellation: vi.fn().mockResolvedValue({
          order_id: '33333333-3333-4333-8333-333333333333',
          user_id: 'user-1',
          status,
          payment_status: 'PAID',
          total_cents: 10000,
          refund_status: null,
          refund_reference: null,
          guest_cancel_token_hash: null,
          guest_otp_hash: null,
          guest_otp_expires_at: null,
          items: [{ sku_id: '104', quantity: 1 }],
        }),
        restoreInventoryItems,
        markOrderCancelled,
        markRefundPending,
        appendAuditLog: vi.fn().mockResolvedValue(undefined),
      };

      await expect(
        cancelOrderService(repo, { refundOrder }, logger, {
          orderId: '33333333-3333-4333-8333-333333333333',
          requestId: `req-cancel-${status}`,
          actor: { id: 'user-1', role: 'cliente' },
        })
      ).rejects.toMatchObject({
        httpStatus: 409,
        code: 'ORDER_STATE_CONFLICT',
      } satisfies Partial<CancellationError>);

      expect(refundOrder).not.toHaveBeenCalled();
      expect(markOrderCancelled).not.toHaveBeenCalled();
      expect(markRefundPending).not.toHaveBeenCalled();
      expect(restoreInventoryItems).not.toHaveBeenCalled();
    }
  );

  it('só admin registra estorno manual com referência e a ação repõe estoque', async () => {
    const client = {} as PoolClient;
    const markRefundConfirmed = vi.fn().mockResolvedValue(true);
    const restoreInventoryItems = vi.fn().mockResolvedValue(undefined);
    const repo: CancellationRepository = {
      withTransaction: async (fn) => fn(client),
      lockOrderForCancellation: vi.fn().mockResolvedValue({
        order_id: '33333333-3333-4333-8333-333333333333',
        user_id: null,
        status: 'PendenteRetirada',
        payment_status: 'REFUND_PENDING',
        reservation_expires_at: new Date(),
        total_cents: 5000,
        refund_status: 'PENDING',
        refund_reference: null,
        guest_cancel_token_hash: null,
        guest_otp_hash: null,
        guest_otp_expires_at: null,
        items: [{ sku_id: '104', quantity: 2 }],
      }),
      restoreInventoryItems,
      markOrderCancelled: vi.fn(),
      markRefundPending: vi.fn(),
      markRefundConfirmed,
      confirmRefundOutboxManually: vi.fn().mockResolvedValue(true),
      appendAuditLog: vi.fn().mockResolvedValue(undefined),
    };
    const app = express();
    app.use(express.json());
    app.use((req: CancellationRequest, _res, next) => {
      const role = req.header('x-test-role');
      if (role) req.user = { id: 'admin-1', role: role as 'admin' | 'atendente' };
      next();
    });
    app.use(createOrderCancellationRouter({
      repo,
      gateway: {
        refundOrder: vi.fn(),
        getRefundStatus: vi.fn().mockResolvedValue({ status: 'REFUNDED', reference: 'external-ref-1' }),
      },
      logger,
    }));
    const server = app.listen(0);
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    try {
      const denied = await fetch(
        `http://127.0.0.1:${port}/orders/33333333-3333-4333-8333-333333333333/refund/confirm`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-test-role': 'atendente' },
          body: JSON.stringify({
            refund_reference: 'external-ref-1',
            justification: 'Estorno confirmado no painel do provedor',
          }),
        }
      );
      expect(denied.status).toBe(403);
      expect(repo.lockOrderForCancellation).not.toHaveBeenCalled();

      const confirmed = await fetch(
        `http://127.0.0.1:${port}/orders/33333333-3333-4333-8333-333333333333/refund/confirm`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-test-role': 'admin' },
          body: JSON.stringify({
            refund_reference: 'external-ref-1',
            justification: 'Estorno confirmado no painel do provedor',
          }),
        }
      );
      const body = await confirmed.json();
      expect(confirmed.status).toBe(200);
      expect(body.refund_reference).toBe('external-ref-1');
      expect(markRefundConfirmed).toHaveBeenCalledWith(client, {
        orderId: '33333333-3333-4333-8333-333333333333',
        refundReference: 'external-ref-1',
      });
      expect(restoreInventoryItems).toHaveBeenCalledWith(
        client,
        [{ sku_id: '104', quantity: 2 }],
        expect.objectContaining({ type: 'MANUAL_REFUND', orderId: '33333333-3333-4333-8333-333333333333' })
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
