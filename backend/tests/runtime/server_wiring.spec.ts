/** Testa montagem do servidor, rotas essenciais e comportamento de conexão com o banco. */
import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { MIGRATION_FILES, runMigrations } from '../../app/db/migrate.js';
import { createApp } from '../../app/server.js';

function makeMockPool(options?: { failHealth?: boolean }) {
  const client = {
    query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
    release: vi.fn(),
  };

  const pool = {
    connect: vi.fn().mockResolvedValue(client),
    query: vi.fn(async (sql: string) => {
      if (sql === 'SELECT 1') {
        if (options?.failHealth) {
          throw new Error('ECONNREFUSED 127.0.0.1:5432');
        }
        return { rows: [{ '?column?': 1 }], rowCount: 1 };
      }
      if (sql.includes('FROM sku_inventory')) {
        return {
          rows: [
            {
              skuId: 104,
              skuCode: 'VAZ-CG160-24',
              name: 'Kit Relação Vaz',
              priceCents: 18990,
              stockQty: 12,
              version: 1,
              size: null,
              color: null,
              description: 'Kit transmissão',
              category: 'Transmissão',
              imageUrl: null,
              isUniversal: false,
              compatibilities: [{ brand: 'Honda', model: 'CG 160', year: 2024 }],
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    }),
    end: vi.fn(),
  } as unknown as Pool;

  return { pool, client };
}

describe('Runtime Express + PostgreSQL Wiring', () => {
  it('recusa segredo Pix fraco em produção', () => {
    const { pool } = makeMockPool();
    const originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      expect(() => createApp({ pool, pixWebhookSecret: 'a'.repeat(64) })).toThrow(
        'PIX_WEBHOOK_SECRET precisa ter pelo menos 128 bits de entropia estimada em produção.'
      );
    } finally {
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
    }
  });

  it('GET /api/health retorna 200 conectado e 503 quando PostgreSQL falha', async () => {
    const healthy = makeMockPool();
    const { app: okApp } = createApp({ pool: healthy.pool });
    const s1 = okApp.listen(0);
    const p1 = (s1.address() as { port: number }).port;

    try {
      const res = await fetch(`http://127.0.0.1:${p1}/api/health`);
      const json = await res.json();
      expect(res.status).toBe(200);
      expect(json).toMatchObject({ ok: true, database: 'connected' });
    } finally {
      await new Promise<void>((r) => s1.close(() => r()));
    }

    const broken = makeMockPool({ failHealth: true });
    const { app: errApp } = createApp({ pool: broken.pool });
    const s2 = errApp.listen(0);
    const p2 = (s2.address() as { port: number }).port;

    try {
      const res = await fetch(`http://127.0.0.1:${p2}/api/health`);
      const json = await res.json();
      expect(res.status).toBe(503);
      expect(json).toMatchObject({ ok: false, database: 'disconnected' });
    } finally {
      await new Promise<void>((r) => s2.close(() => r()));
    }
  });

  it('protege a fila operacional e mantém o catálogo público', async () => {
    const { pool } = makeMockPool();
    const { app } = createApp({ pool });
    const server = app.listen(0);
    const port = (server.address() as { port: number }).port;

    try {
      const unauth = await fetch(`http://127.0.0.1:${port}/api/orders/pickup-queue`);
      expect(unauth.status).toBe(401);

      const cat = await fetch(`http://127.0.0.1:${port}/api/catalog?brand=Honda&model=CG+160`);
      const catJson = await cat.json();
      expect(cat.status).toBe(200);
      expect(catJson.items).toHaveLength(1);
      expect(catJson.items[0].skuCode).toBe('VAZ-CG160-24');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('runMigrations aplica migrações faltantes na ordem e ignora já aplicadas', async () => {
    const appliedSqlCalls: string[] = [];
    const client = {
      query: vi.fn(async (sql: string) => {
        appliedSqlCalls.push(sql);
        return { rows: [], rowCount: 1 };
      }),
      release: vi.fn(),
    };
    const pool = {
      connect: vi.fn().mockResolvedValue(client),
      query: vi.fn(async (sql: string) => {
        if (sql.includes('to_regclass')) {
          return { rows: [{ exists: true }], rowCount: 1 };
        }
        if (sql.includes('SELECT filename FROM schema_migrations')) {
          return { rows: [{ filename: MIGRATION_FILES[0] }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }),
    } as unknown as Pool;

    const result = await runMigrations(pool);
    expect(result.skipped).toEqual([MIGRATION_FILES[0]]);
    expect(result.applied).toEqual(MIGRATION_FILES.slice(1));
  });
});
