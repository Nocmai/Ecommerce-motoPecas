/** Testa prazos, autorização e transições da solicitação de troca ou devolução. */
import express from 'express';
import { describe, expect, it, vi } from 'vitest';
import type { PoolClient } from 'pg';
import { attachRequestId } from '../../app/core/request_id.js';
import type { StructuredLogger } from '../../app/core/logging_json.js';
import {
  requestReturnService,
  ReturnRequestError,
} from '../../app/modules/returns/requestReturnService.js';
import { createReturnsRouter } from '../../app/modules/returns/returnsRouter.js';
import type { ReturnsRepository } from '../../app/modules/returns/returnsRepository.js';

describe('US09 - Solicitação de Troca (30d) e Devolução (7d) / RN-02', () => {
  const logger: StructuredLogger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };

  it('abre devolução em até 7 dias, gera código de postagem e transita para SolicitacaoTroca', async () => {
    const fakeClient = {} as PoolClient;
    const deliveredAt = new Date('2026-12-20T12:00:00.000Z');
    const now = new Date('2026-12-25T12:00:00.000Z');

    const repo: ReturnsRepository = {
      withTransaction: async (fn) => fn(fakeClient),
      lockOrderForReturn: vi.fn().mockResolvedValue({
        order_id: '44444444-4444-4444-8444-444444444444',
        user_id: 'user-1',
        status: 'Entregue',
        delivered_at: deliveredAt.toISOString(),
      }),
      findExistingReturnByOrderAndType: vi.fn().mockResolvedValue(null),
      insertReturnRequest: vi.fn().mockImplementation(async (_c, params) => ({
        return_id: params.returnId,
        order_id: params.orderId,
        request_type: params.requestType,
        status: 'SolicitacaoTroca',
        tracking_code: params.trackingCode,
        deadline_at: params.deadlineAtIso,
      })),
      transitionOrderToReturn: vi.fn().mockResolvedValue(true),
      appendAuditLog: vi.fn().mockResolvedValue(undefined),
    };

    const result = await requestReturnService(repo, logger, {
      orderId: '44444444-4444-4444-8444-444444444444',
      requestType: 'DEVOLUCAO',
      reason: 'Peça não serviu no guidão',
      requestId: 'req-us09-ok',
      now,
      actor: { id: 'user-1', role: 'cliente' },
    });

    expect(result.status).toBe('SolicitacaoTroca');
    expect(result.tracking_code).toMatch(/^CMP-DEV-44444444-/);
    expect(result.deadline_at).toBe('2026-12-27T12:00:00.000Z');
  });

  it('rejeita devolução após 7 dias com HTTP 422 RETURN_WINDOW_EXPIRED e deadline_at', async () => {
    const fakeClient = {} as PoolClient;
    let transactionCount = 0;
    const persistedAudit: unknown[] = [];
    const repo: ReturnsRepository = {
      withTransaction: async (fn) => {
        transactionCount += 1;
        return fn(fakeClient);
      },
      lockOrderForReturn: vi.fn().mockResolvedValue({
        order_id: '44444444-4444-4444-8444-444444444444',
        user_id: 'user-1',
        status: 'Entregue',
        delivered_at: '2026-12-01T12:00:00.000Z',
      }),
      findExistingReturnByOrderAndType: vi.fn().mockResolvedValue(null),
      insertReturnRequest: vi.fn(),
      transitionOrderToReturn: vi.fn(),
      appendAuditLog: vi.fn().mockImplementation(async (_client, entry) => {
        if (transactionCount === 2) persistedAudit.push(entry);
      }),
    };

    await expect(
      requestReturnService(repo, logger, {
        orderId: '44444444-4444-4444-8444-444444444444',
        requestType: 'DEVOLUCAO',
        reason: 'Fora do prazo de 7 dias',
        requestId: 'req-us09-422',
        now: new Date('2026-12-25T12:00:00.000Z'),
        actor: { id: 'user-1', role: 'cliente' },
      })
    ).rejects.toMatchObject({
      httpStatus: 422,
      code: 'RETURN_WINDOW_EXPIRED',
      details: { deadline_at: '2026-12-08T12:00:00.000Z', window_days: 7 },
    } satisfies Partial<ReturnRequestError>);
    expect(transactionCount).toBe(2);
    expect(persistedAudit).toHaveLength(1);
    expect(persistedAudit[0]).toMatchObject({ event_type: 'RETURN_WINDOW_EXPIRED' });
  });

  it('permite troca até 30 dias após entrega', async () => {
    const fakeClient = {} as PoolClient;
    const repo: ReturnsRepository = {
      withTransaction: async (fn) => fn(fakeClient),
      lockOrderForReturn: vi.fn().mockResolvedValue({
        order_id: '44444444-4444-4444-8444-444444444444',
        user_id: 'user-1',
        status: 'Entregue',
        delivered_at: '2026-12-01T12:00:00.000Z',
      }),
      findExistingReturnByOrderAndType: vi.fn().mockResolvedValue(null),
      insertReturnRequest: vi.fn().mockImplementation(async (_c, params) => ({
        return_id: params.returnId,
        order_id: params.orderId,
        request_type: params.requestType,
        status: 'SolicitacaoTroca',
        tracking_code: params.trackingCode,
        deadline_at: params.deadlineAtIso,
      })),
      transitionOrderToReturn: vi.fn().mockResolvedValue(true),
      appendAuditLog: vi.fn().mockResolvedValue(undefined),
    };

    const result = await requestReturnService(repo, logger, {
      orderId: '44444444-4444-4444-8444-444444444444',
      requestType: 'TROCA',
      reason: 'Trocar tamanho da jaqueta',
      requestId: 'req-us09-troca',
      now: new Date('2026-12-25T12:00:00.000Z'),
      actor: { id: 'user-1', role: 'cliente' },
    });

    expect(result.request_type).toBe('TROCA');
    expect(result.deadline_at).toBe('2026-12-31T12:00:00.000Z');
  });

  it('bloqueia abertura de devolução anônima até haver autenticação', async () => {
    const repo: ReturnsRepository = {
      withTransaction: vi.fn(),
      lockOrderForReturn: vi.fn(),
      findExistingReturnByOrderAndType: vi.fn(),
      insertReturnRequest: vi.fn(),
      transitionOrderToReturn: vi.fn(),
      appendAuditLog: vi.fn(),
    };
    const app = express();
    app.use(express.json());
    app.use(attachRequestId);
    app.use(createReturnsRouter({ repo, logger }));

    const server = app.listen(0);
    const port = (server.address() as { port: number }).port;
    try {
      const response = await fetch(
        `http://127.0.0.1:${port}/orders/44444444-4444-4444-8444-444444444444/returns`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ request_type: 'DEVOLUCAO', reason: 'Item incompatível' }),
        }
      );

      expect(response.status).toBe(401);
      expect(repo.lockOrderForReturn).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
