import express, { type Request } from 'express';
import { type AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { createReadQueriesRouter } from '../../app/modules/runtime/readQueriesRouter.js';

describe('GET /api/returns/active access scope', () => {
  it('filters customer results by actor and keeps staff access global', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const pool = { query } as never;
    let actor = { id: 'cli-1', role: 'cliente' };
    const app = express();
    app.use((req, _res, next) => {
      (req as Request & { user?: typeof actor }).user = actor;
      next();
    });
    app.use(createReadQueriesRouter(pool));

    const server = app.listen(0);
    const { port } = server.address() as AddressInfo;
    try {
      const customerResponse = await fetch(`http://127.0.0.1:${port}/api/returns/active`);
      expect(customerResponse.status).toBe(200);
      expect(query.mock.calls[0][1]).toEqual([false, 'cli-1']);
      expect(query.mock.calls[0][0]).toContain(
        'WHERE ($1::boolean OR o.user_id = $2 OR o.customer_ref = $2)'
      );

      actor = { id: 'admin-1', role: 'admin' };
      const staffResponse = await fetch(`http://127.0.0.1:${port}/api/returns/active`);
      expect(staffResponse.status).toBe(200);
      expect(query.mock.calls[1][1]).toEqual([true, 'admin-1']);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it('returns pending/audit requests with items, inspection, window and voucher details', async () => {
    const query = vi.fn().mockResolvedValue({
      rows: [{
        return_id: 'return-1',
        order_id: 'order-1',
        request_type: 'TROCA',
        tracking_code: 'TRACK-1',
        return_status: 'EmConferencia',
        order_status: 'EmAuditoria',
        total_cents: 15900,
        reason: 'Peça incompatível',
        deadline_at: '2026-12-30T00:00:00.000Z',
        window_days_limit: 30,
        items: [{ skuId: 'sku-1', skuCode: 'CMP-1', quantity: 2 }],
        inspection_id: 'inspection-1',
        has_discrepancy: true,
        discrepancy_notes: 'Lacre violado',
        voucher_id: null,
        voucher_code: null,
        initial_amount_cents: null,
        remaining_amount_cents: null,
        expires_at: null,
        voucher_status: null,
      }],
    });
    const app = express();
    app.use((req, _res, next) => {
      (req as Request & { user?: { id: string; role: string } }).user = {
        id: 'attendant-1',
        role: 'atendente',
      };
      next();
    });
    app.use(createReadQueriesRouter({ query } as never));
    const server = app.listen(0);
    const { port } = server.address() as AddressInfo;

    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/returns/active`);
      expect(response.status).toBe(200);
      expect(query.mock.calls[0][0]).toContain("rr.status IN ('SolicitacaoTroca', 'EmConferencia')");
      const body = await response.json();
      expect(body.returns[0]).toMatchObject({
        returnId: 'return-1',
        orderId: 'order-1',
        requestType: 'TROCA',
        returnStatus: 'EmConferencia',
        currentStatus: 'EmAuditoria',
        reason: 'Peça incompatível',
        windowDaysLimit: 30,
        items: [{ skuId: 'sku-1', skuCode: 'CMP-1', quantity: 2 }],
        inspection: {
          inspection_id: 'inspection-1',
          has_discrepancy: true,
          discrepancy_notes: 'Lacre violado',
        },
        voucher: null,
      });
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});

describe('GET /api/orders/mine access scope', () => {
  it('requires a client session and queries only that client’s orders', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const pool = { query } as never;
    let actor: { id: string; role: 'cliente' | 'admin' } | undefined;
    const app = express();
    app.use((req, _res, next) => {
      (req as Request & { user?: typeof actor }).user = actor;
      next();
    });
    app.use(createReadQueriesRouter(pool));
    const server = app.listen(0);
    const { port } = server.address() as AddressInfo;
    try {
      // Verifica autenticação, escopo da consulta e bloqueio de perfis que não são clientes.
      const anonymous = await fetch(`http://127.0.0.1:${port}/api/orders/mine`);
      expect(anonymous.status).toBe(401);

      actor = { id: 'client-account-1', role: 'cliente' };
      const clientResponse = await fetch(`http://127.0.0.1:${port}/api/orders/mine`);
      expect(clientResponse.status).toBe(200);
      expect(query.mock.calls[0][1]).toEqual(['client-account-1']);
      expect(query.mock.calls[0][0]).toContain('WHERE user_id = $1 OR customer_ref = $1');

      actor = { id: 'admin-1', role: 'admin' };
      const adminResponse = await fetch(`http://127.0.0.1:${port}/api/orders/mine`);
      expect(adminResponse.status).toBe(403);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});

describe('GET /api/orders/pickup-queue scope', () => {
  it('returns only counter pickup orders', async () => {
    const query = vi.fn().mockResolvedValue({
      rows: [{
        order_id: 'order-1',
        customer_name: 'Ana Paula Sousa',
        fulfillment_mode: 'BALCAO',
        status: 'PendenteRetirada',
        total_cents: 5000,
      }],
    });
    const pool = { query } as never;
    const app = express();
    app.use((req, _res, next) => {
      (req as Request & { user?: { id: string; role: string } }).user = {
        id: 'attendant-1',
        role: 'atendente',
      };
      next();
    });
    app.use(createReadQueriesRouter(pool));
    const server = app.listen(0);
    const { port } = server.address() as AddressInfo;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/orders/pickup-queue`);
      expect(response.status).toBe(200);
      expect(query.mock.calls[0][0]).toContain("fulfillment_mode = 'BALCAO'");
      expect(query.mock.calls[0][0]).toContain('checkout_customer_consents c');
      expect((await response.json()).orders[0].customerName).toBe('Ana S.');
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});
