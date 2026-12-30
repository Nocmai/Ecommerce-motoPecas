import express from 'express';
import { describe, expect, it, vi } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import type { StructuredLogger } from '../../app/core/logging_json.js';
import { attachRequestId } from '../../app/core/request_id.js';
import {
  confirmInspectionService,
  InspectionError,
  redeemExchangeVoucherService,
} from '../../app/modules/returns/confirmInspectionService.js';
import {
  createPostgresInspectionRepository,
  type ExchangeVoucherRecord,
  type InspectionRepository,
  type ReturnInspectionRecord,
  type VoucherRedemptionRecord,
} from '../../app/modules/returns/inspectionRepository.js';
import {
  createInspectionRouter,
  type InspectionRequest,
} from '../../app/modules/returns/inspectionRouter.js';

const RNF02_FIELDS = [
  'request_id',
  'actor_id',
  'actor_role',
  'order_id',
  'event_type',
  'before_state',
  'after_state',
  'timestamp',
] as const;

function expectRnf02(entry: Record<string, unknown>) {
  for (const field of RNF02_FIELDS) {
    expect(entry).toHaveProperty(field);
  }
}

function createInMemoryInspectionRepo(initial?: {
  orderStatus?: string;
  returnStatus?: string;
  totalCents?: number;
}) {
  const returnId = '55555555-5555-4555-8555-555555555555';
  const orderId = '66666666-6666-4666-8666-666666666666';
  let orderStatus = initial?.orderStatus ?? 'SolicitacaoTroca';
  let returnStatus = initial?.returnStatus ?? 'SolicitacaoTroca';
  const totalCents = initial?.totalCents ?? 25900;

  let inspection: ReturnInspectionRecord | null = null;
  let voucher: ExchangeVoucherRecord | null = null;
  const redemptions: VoucherRedemptionRecord[] = [];
  const auditLogs: Array<Record<string, unknown>> = [];
  const fakeClient = {} as PoolClient;

  const repo: InspectionRepository = {
    withTransaction: async (fn) => fn(fakeClient),
    lockReturnAndOrder: async (_c, id) => {
      if (id !== returnId) return null;
      return {
        return_id: returnId,
        order_id: orderId,
        order_status: orderStatus,
        return_status: returnStatus,
        total_cents: totalCents,
      };
    },
    findInspectionByReturnId: async (_c, id) =>
      inspection && inspection.return_id === id ? inspection : null,
    findVoucherByReturnId: async (_c, id) =>
      voucher && voucher.return_id === id ? voucher : null,
    findVoucherByCode: async (code) => (voucher && voucher.code === code ? { ...voucher } : null),
    findVoucherByCodeForUpdate: async (_c, code) =>
      voucher && voucher.code === code ? { ...voucher } : null,
    findRedemptionByIdempotencyKey: async (_c, key) =>
      redemptions.find((r) => r.idempotency_key === key) ?? null,
    insertInspection: async (_c, params) => {
      inspection = {
        inspection_id: params.inspectionId,
        return_id: params.returnId,
        order_id: params.orderId,
        has_discrepancy: params.hasDiscrepancy,
        discrepancy_notes: params.discrepancyNotes,
        inspected_by: params.inspectedBy,
        inspector_role: params.inspectorRole,
        created_at: new Date().toISOString(),
      };
    },
    transitionOrderAndReturn: async (_c, params) => {
      orderStatus = params.orderStatus;
      returnStatus = params.returnStatus;
      return true;
    },
    insertVoucher: async (_c, params) => {
      voucher = {
        voucher_id: params.voucherId,
        code: params.code,
        order_id: params.orderId,
        owner_id: 'cli-1',
        return_id: params.returnId,
        initial_amount_cents: params.amountCents,
        remaining_amount_cents: params.amountCents,
        expires_at: params.expiresAtIso,
        status: 'ACTIVE',
      };
      return { ...voucher };
    },
    applyVoucherRedemption: async (_c, params) => {
      if (!voucher || voucher.voucher_id !== params.voucherId) return null;
      if (voucher.status !== 'ACTIVE' || voucher.remaining_amount_cents < params.amountCents) {
        return null;
      }
      voucher = {
        ...voucher,
        remaining_amount_cents: voucher.remaining_amount_cents - params.amountCents,
        status: params.nextStatus,
      };
      const redemption: VoucherRedemptionRecord = {
        redemption_id: params.redemptionId,
        voucher_id: params.voucherId,
        target_order_id: params.targetOrderId,
        amount_cents: params.amountCents,
        remaining_after_cents: voucher.remaining_amount_cents,
        idempotency_key: params.idempotencyKey,
        redeemed_by: params.redeemedBy,
        created_at: new Date().toISOString(),
      };
      redemptions.push(redemption);
      return { voucher: { ...voucher }, redemption };
    },
    markVoucherExpired: async (_c, id) => {
      if (voucher && voucher.voucher_id === id) {
        voucher = { ...voucher, status: 'EXPIRED' };
      }
    },
    appendAuditLog: async (_c, entry) => {
      auditLogs.push(entry as unknown as Record<string, unknown>);
    },
  };

  return {
    repo,
    returnId,
    orderId,
    getState: () => ({ orderStatus, returnStatus, inspection, voucher, redemptions, auditLogs }),
  };
}

describe('US10 - Conferência Física e Vale-Troca', () => {
  it('emite vale-troca único com validade de 90 dias, saldo residual e log RNF-02 quando conferência é aprovada', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const { repo, returnId, getState } = createInMemoryInspectionRepo();

    const now = new Date('2026-12-25T20:00:00.000Z');
    const result = await confirmInspectionService(repo, logger, {
      returnId,
      hasDiscrepancy: false,
      requestId: 'req-us10-ok',
      now,
      actor: { id: 'att-1', role: 'atendente' },
    });

    expect(result.order_status).toBe('VoucherEmitido');
    expect(result.voucher_blocked).toBe(false);
    expect(result.voucher?.initial_amount_cents).toBe(25900);
    expect(result.voucher?.remaining_amount_cents).toBe(25900);
    expect(result.voucher?.code).toMatch(/^VT-CMP-66666666-/);

    const expectedExpiry = new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000).toISOString();
    expect(result.voucher?.expires_at).toBe(expectedExpiry);
    expect(getState().auditLogs).toHaveLength(1);
    expectRnf02(logger.info.mock.calls[0][0] as Record<string, unknown>);
  });

  it('bloqueia emissão do vale-troca e move para EmAuditoria quando há divergência com log RNF-02', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const { repo, returnId, getState } = createInMemoryInspectionRepo();

    const result = await confirmInspectionService(repo, logger, {
      returnId,
      hasDiscrepancy: true,
      discrepancyNotes: 'Lacre violado e item divergente do SKU original',
      requestId: 'req-us10-div',
      actor: { id: 'admin-1', role: 'admin' },
    });

    expect(result.order_status).toBe('EmAuditoria');
    expect(result.voucher_blocked).toBe(true);
    expect(result.voucher).toBeNull();
    expect(getState().voucher).toBeNull();
    expectRnf02(logger.warn.mock.calls[0][0] as Record<string, unknown>);
  });

  it('retorna 422 quando divergência é marcada sem laudo', async () => {
    const logger: StructuredLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const { repo, returnId } = createInMemoryInspectionRepo();

    await expect(
      confirmInspectionService(repo, logger, {
        returnId,
        hasDiscrepancy: true,
        discrepancyNotes: '   ',
        requestId: 'req-us10-422',
        actor: { id: 'att-1', role: 'atendente' },
      })
    ).rejects.toMatchObject({
      httpStatus: 422,
      code: 'DISCREPANCY_NOTES_REQUIRED',
    } satisfies Partial<InspectionError>);
  });

  it('rejeita emissão em pedido já bloqueado em EmAuditoria e em estados inválidos (409)', async () => {
    const logger: StructuredLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const locked = createInMemoryInspectionRepo({ orderStatus: 'EmAuditoria' });

    await expect(
      confirmInspectionService(locked.repo, logger, {
        returnId: locked.returnId,
        hasDiscrepancy: false,
        requestId: 'req-audit-locked',
        actor: { id: 'att-1', role: 'atendente' },
      })
    ).rejects.toMatchObject({
      httpStatus: 409,
      code: 'INSPECTION_LOCKED_IN_AUDIT',
    } satisfies Partial<InspectionError>);

    const wrongState = createInMemoryInspectionRepo({
      orderStatus: 'Entregue',
      returnStatus: 'SolicitacaoTroca',
    });
    await expect(
      confirmInspectionService(wrongState.repo, logger, {
        returnId: wrongState.returnId,
        hasDiscrepancy: false,
        requestId: 'req-wrong-state',
        actor: { id: 'att-1', role: 'atendente' },
      })
    ).rejects.toMatchObject({
      httpStatus: 409,
      code: 'INVALID_RETURN_STATE',
    } satisfies Partial<InspectionError>);
  });

  it('controla saldo residual em uso parcial até esgotamento (ACTIVE -> EXHAUSTED) e bloqueia excesso', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const { repo, returnId, getState } = createInMemoryInspectionRepo({ totalCents: 25900 });
    const now = new Date('2026-12-25T20:00:00.000Z');

    const issued = await confirmInspectionService(repo, logger, {
      returnId,
      hasDiscrepancy: false,
      requestId: 'req-issue',
      now,
      actor: { id: 'att-1', role: 'atendente' },
    });
    const code = issued.voucher!.code;

    // 1o uso parcial: 100,00 de 259,00 -> sobra 159,00 (ACTIVE)
    const firstUse = await redeemExchangeVoucherService(repo, logger, {
      code,
      amountCents: 10000,
      idempotencyKey: 'red-1',
      requestId: 'req-red-1',
      now,
      actor: { id: 'cli-1', role: 'cliente' },
    });
    expect(firstUse.voucher.remaining_amount_cents).toBe(15900);
    expect(firstUse.voucher.status).toBe('ACTIVE');

    // Reenvio idempotente não debita novamente
    const replay = await redeemExchangeVoucherService(repo, logger, {
      code,
      amountCents: 10000,
      idempotencyKey: 'red-1',
      requestId: 'req-red-1-dup',
      now,
      actor: { id: 'cli-1', role: 'cliente' },
    });
    expect(replay.idempotent_replay).toBe(true);
    expect(replay.voucher.remaining_amount_cents).toBe(15900);

    await expect(
      redeemExchangeVoucherService(repo, logger, {
        code,
        amountCents: 5000,
        idempotencyKey: 'red-1',
        requestId: 'req-red-1-mismatch',
        now,
        actor: { id: 'cli-1', role: 'cliente' },
      })
    ).rejects.toMatchObject({
      httpStatus: 409,
      code: 'IDEMPOTENCY_KEY_REUSED',
    } satisfies Partial<InspectionError>);
    expect(getState().voucher?.remaining_amount_cents).toBe(15900);

    // Tentativa acima do saldo residual (160,00 > 159,00) -> 409
    await expect(
      redeemExchangeVoucherService(repo, logger, {
        code,
        amountCents: 16000,
        idempotencyKey: 'red-excess',
        requestId: 'req-red-excess',
        now,
        actor: { id: 'cli-1', role: 'cliente' },
      })
    ).rejects.toMatchObject({
      httpStatus: 409,
      code: 'INSUFFICIENT_VOUCHER_BALANCE',
    } satisfies Partial<InspectionError>);

    // 2o uso parcial consumindo os 159,00 restantes -> EXHAUSTED
    const secondUse = await redeemExchangeVoucherService(repo, logger, {
      code,
      amountCents: 15900,
      idempotencyKey: 'red-2',
      requestId: 'req-red-2',
      now,
      actor: { id: 'cli-1', role: 'cliente' },
    });
    expect(secondUse.voucher.remaining_amount_cents).toBe(0);
    expect(secondUse.voucher.status).toBe('EXHAUSTED');
  });

  it('rejeita uso de vale-troca expirado com HTTP 422 VOUCHER_EXPIRED', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const { repo, returnId, getState } = createInMemoryInspectionRepo({ totalCents: 10000 });
    const issuedAt = new Date('2026-01-01T12:00:00.000Z');

    const issued = await confirmInspectionService(repo, logger, {
      returnId,
      hasDiscrepancy: false,
      requestId: 'req-exp-init',
      now: issuedAt,
      actor: { id: 'att-1', role: 'atendente' },
    });

    await expect(
      redeemExchangeVoucherService(repo, logger, {
        code: issued.voucher!.code,
        amountCents: 5000,
        requestId: 'req-exp-use',
        now: new Date('2026-08-01T12:00:00.000Z'),
        actor: { id: 'cli-1', role: 'cliente' },
      })
    ).rejects.toMatchObject({
      httpStatus: 422,
      code: 'VOUCHER_EXPIRED',
    } satisfies Partial<InspectionError>);

    expect(getState().voucher?.status).toBe('EXPIRED');
  });

  it('roteador Express aplica RBAC (401/403), aceita divergencia=true e expõe saldo do vale-troca', async () => {
    const logger: StructuredLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const { repo, returnId } = createInMemoryInspectionRepo({ totalCents: 18990 });

    const app = express();
    app.use(express.json());
    app.use(attachRequestId);
    app.use((req: InspectionRequest, _res, next) => {
      const role = req.header('x-test-role');
      if (role) {
        req.user = {
          id: req.header('x-test-user-id') ?? (role === 'cliente' ? 'cli-1' : `usr-${role}`),
          role: role as 'cliente' | 'visitante' | 'atendente' | 'admin',
        };
      }
      next();
    });
    app.use(createInspectionRouter({ repo, logger }));

    const server = app.listen(0);
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      // Sem autenticação -> 401
      const unauth = await fetch(`http://127.0.0.1:${port}/returns/${returnId}/inspection-confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ has_discrepancy: false }),
      });
      expect(unauth.status).toBe(401);

      // Cliente/Visitante bloqueados -> 403
      for (const denied of ['cliente', 'visitante']) {
        const forbidden = await fetch(
          `http://127.0.0.1:${port}/returns/${returnId}/inspection-confirm`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-test-role': denied },
            body: JSON.stringify({ has_discrepancy: false }),
          }
        );
        expect(forbidden.status).toBe(403);
      }

      // UUID inválido -> 422
      const badId = await fetch(
        `http://127.0.0.1:${port}/returns/nao-e-uuid/inspection-confirm`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-test-role': 'atendente' },
          body: JSON.stringify({ has_discrepancy: false }),
        }
      );
      expect(badId.status).toBe(422);

      // Atendente aprova conferência e emite vale-troca
      const ok = await fetch(`http://127.0.0.1:${port}/returns/${returnId}/inspection-confirm`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-test-role': 'atendente',
          'x-request-id': 'req-http-us10',
        },
        body: JSON.stringify({ divergencia: false }),
      });
      const okJson = await ok.json();
      expect(ok.status).toBe(200);
      expect(ok.headers.get('x-request-id')).toBe('req-http-us10');
      expect(okJson.order_status).toBe('VoucherEmitido');
      const voucherCode = okJson.voucher.code as string;

      const otherCustomerRead = await fetch(
        `http://127.0.0.1:${port}/vouchers/${voucherCode}`,
        { headers: { 'x-test-role': 'cliente', 'x-test-user-id': 'another-customer' } }
      );
      expect(otherCustomerRead.status).toBe(404);

      const otherCustomerRedeem = await fetch(
        `http://127.0.0.1:${port}/vouchers/${voucherCode}/redeem`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-test-role': 'cliente',
            'x-test-user-id': 'another-customer',
          },
          body: JSON.stringify({ amount_cents: 1000, idempotency_key: 'other-customer-key' }),
        }
      );
      expect(otherCustomerRedeem.status).toBe(404);

      // O cliente dono consulta o saldo e realiza uso parcial de R$ 40,00.
      const getRes = await fetch(`http://127.0.0.1:${port}/vouchers/${voucherCode}`, {
        headers: { 'x-test-role': 'cliente' },
      });
      expect(getRes.status).toBe(200);

      const redeemRes = await fetch(`http://127.0.0.1:${port}/vouchers/${voucherCode}/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-role': 'cliente' },
        body: JSON.stringify({ amount_cents: 4000, idempotency_key: 'http-red-1' }),
      });
      const redeemJson = await redeemRes.json();
      expect(redeemRes.status).toBe(200);
      expect(redeemJson.voucher.remaining_amount_cents).toBe(14990);
      expect(redeemJson.voucher.status).toBe('ACTIVE');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('roteador Express aceita alias divergencia=true e move para EmAuditoria', async () => {
    const logger: StructuredLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const { repo, returnId } = createInMemoryInspectionRepo({ totalCents: 18990 });

    const app = express();
    app.use(express.json());
    app.use(attachRequestId);
    app.use((req: InspectionRequest, _res, next) => {
      req.user = { id: 'usr-admin', role: 'admin' };
      next();
    });
    app.use(createInspectionRouter({ repo, logger }));

    const server = app.listen(0);
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const res = await fetch(`http://127.0.0.1:${port}/returns/${returnId}/inspection-confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          divergencia: true,
          discrepancy_notes: 'Peça com sinais de montagem e embalagem rasgada',
        }),
      });
      const json = await res.json();
      expect(res.status).toBe(200);
      expect(json.order_status).toBe('EmAuditoria');
      expect(json.voucher_blocked).toBe(true);
      expect(json.voucher).toBeNull();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('consulta o dono do pedido ao carregar vale para leitura e resgate', async () => {
    const row = {
      voucher_id: 'voucher-1',
      code: 'VT-CMP-ORDER-1',
      order_id: '66666666-6666-4666-8666-666666666666',
      owner_id: 'customer-1',
      return_id: '55555555-5555-4555-8555-555555555555',
      initial_amount_cents: 10000,
      remaining_amount_cents: 10000,
      expires_at: new Date('2027-06-23T20:00:00.000Z'),
      status: 'ACTIVE' as const,
    };
    const query = vi.fn(async (_sql: string) => ({ rows: [row], rowCount: 1 }));
    const repo = createPostgresInspectionRepository({ query } as unknown as Pool);

    const byCode = await repo.findVoucherByCode!('VT-CMP-ORDER-1');
    const forRedemption = await repo.findVoucherByCodeForUpdate!(
      { query } as unknown as PoolClient,
      'VT-CMP-ORDER-1'
    );

    expect(byCode?.owner_id).toBe('customer-1');
    expect(forRedemption?.owner_id).toBe('customer-1');
    expect(query).toHaveBeenCalledTimes(2);
    for (const [sql] of query.mock.calls) {
      expect(sql).toContain('INNER JOIN orders o ON o.order_id = v.order_id');
      expect(sql).toContain("COALESCE(o.user_id, NULLIF(o.customer_ref, 'guest')) AS owner_id");
    }
  });

  it('createPostgresInspectionRepository usa FOR UPDATE OF rr, o, exchange_vouchers e audit_logs JSONB', async () => {
    const queries: Array<{ sql: string; params?: unknown[] }> = [];
    const release = vi.fn();
    const client = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        queries.push({ sql, params });
        if (sql.includes('FOR UPDATE OF rr, o')) {
          return {
            rows: [
              {
                return_id: '55555555-5555-4555-8555-555555555555',
                order_id: '66666666-6666-4666-8666-666666666666',
                return_status: 'SolicitacaoTroca',
                order_status: 'SolicitacaoTroca',
                total_cents: 18990,
              },
            ],
            rowCount: 1,
          };
        }
        if (sql.includes('FROM return_inspections') || sql.includes('FROM exchange_vouchers')) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes('INSERT INTO exchange_vouchers')) {
          return {
            rows: [
              {
                voucher_id: params?.[0],
                code: params?.[1],
                order_id: params?.[2],
                return_id: params?.[3],
                initial_amount_cents: params?.[4],
                remaining_amount_cents: params?.[4],
                expires_at: new Date('2027-06-23T20:00:00.000Z'),
                status: 'ACTIVE',
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 1 };
      }),
      release,
    };
    const pool = {
      connect: vi.fn().mockResolvedValue(client),
      query: vi.fn(),
    } as unknown as Pool;

    const repo = createPostgresInspectionRepository(pool);
    const result = await confirmInspectionService(
      repo,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      {
        returnId: '55555555-5555-4555-8555-555555555555',
        hasDiscrepancy: false,
        requestId: 'req-pg-us10',
        actor: { id: 'att-pg', role: 'atendente' },
      }
    );

    expect(result.order_status).toBe('VoucherEmitido');
    expect(pool.connect).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
    expect(queries[0].sql).toBe('BEGIN');
    expect(queries.some((q) => q.sql.includes('FOR UPDATE OF rr, o'))).toBe(true);
    expect(queries.some((q) => q.sql.includes('INSERT INTO return_inspections'))).toBe(true);
    expect(queries.some((q) => q.sql.includes('INSERT INTO exchange_vouchers'))).toBe(true);
    expect(queries.some((q) => q.sql.includes('INSERT INTO audit_logs') && q.sql.includes('::jsonb'))).toBe(true);
    expect(queries[queries.length - 1].sql).toBe('COMMIT');
  });
});
