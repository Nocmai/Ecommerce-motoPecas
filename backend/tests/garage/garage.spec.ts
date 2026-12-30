/** Garante que as operações de garagem ficam restritas ao cliente autenticado. */
import express from 'express';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import { createGarageRouter } from '../../app/modules/garage/garageRouter.js';

describe('US03 - Minha Garagem', () => {
  let server: Server | undefined;

  afterEach(async () => {
    if (!server) return;
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  });

  it('persiste moto apenas no owner autenticado', async () => {
    const query = vi.fn().mockResolvedValue({
      rows: [{
        garage_id: '11111111-1111-4111-8111-111111111111',
        brand: 'Honda',
        model: 'CG 160',
        year: 2024,
        color: null,
        plate: null,
      }],
      rowCount: 1,
    });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as typeof req & { requestId?: string; user?: unknown }).requestId = 'req-garage';
      (req as typeof req & { user?: unknown }).user = {
        id: '22222222-2222-4222-8222-222222222222',
        role: 'cliente',
      };
      next();
    });
    app.use('/api/garage', createGarageRouter({ query } as never));
    server = app.listen(0);
    const { port } = server.address() as AddressInfo;

    const response = await fetch(`http://127.0.0.1:${port}/api/garage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ brand: 'Honda', model: 'CG 160', year: 2024 }),
    });

    expect(response.status).toBe(201);
    expect(query.mock.calls[0][1]?.[0]).toBe('22222222-2222-4222-8222-222222222222');
  });

  it('bloqueia visitante sem conta', async () => {
    const app = express();
    app.use('/api/garage', createGarageRouter({ query: vi.fn() } as never));
    server = app.listen(0);
    const { port } = server.address() as AddressInfo;

    const response = await fetch(`http://127.0.0.1:${port}/api/garage`);
    expect(response.status).toBe(401);
  });
});
