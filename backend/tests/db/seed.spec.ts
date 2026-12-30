import { afterEach, describe, expect, it, vi } from 'vitest';
import { seedDatabase } from '../../app/db/seed.js';

describe('development database seed', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('preserves existing catalog data and provisions the local admin only once', async () => {
    // Executa duas vezes para garantir que SKUs existentes não sejam atualizados nem duplicados.
    let adminExists = false;
    const executed: Array<{ sql: string; params?: unknown[] }> = [];
    const createClient = () => ({
      async query(sql: string, params?: unknown[]) {
        executed.push({ sql, params });
        if (sql.includes('SELECT id FROM auth_accounts')) {
          return { rows: adminExists ? [{ id: 'existing-admin' }] : [], rowCount: adminExists ? 1 : 0 };
        }
        if (sql.includes("VALUES ($1, $2, 'admin', $3)")) {
          adminExists = true;
        }
        return { rows: [], rowCount: 1 };
      },
      release() {},
    });
    const pool = {
      connect: vi.fn(async () => createClient()),
      async query(sql: string, params?: unknown[]) {
        executed.push({ sql, params });
        return { rows: [{ id: 'attendant-1' }], rowCount: 1 };
      },
    };
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'test';
    try {
      await seedDatabase(pool as never);
      await seedDatabase(pool as never);
    } finally {
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
    }

    const catalogInserts = executed.filter(({ sql }) =>
      sql.includes('INSERT INTO sku_inventory')
    );
    expect(catalogInserts).toHaveLength(2);
    expect(catalogInserts[0].sql).toContain('ON CONFLICT (sku_id) DO NOTHING');
    expect(catalogInserts[0].sql).not.toContain('DO UPDATE');
    expect(catalogInserts[0].sql).toContain('description, category, image_url');
    expect(catalogInserts[0].sql).toContain('https://placehold.co/640x480');
    expect(executed.filter(({ sql }) => sql.includes("VALUES ($1, $2, 'admin', $3)"))).toHaveLength(1);
    expect(executed.some(({ sql, params }) =>
      sql.includes("VALUES ($1, $2, 'admin', $3)") &&
      params?.[0] === 'admin@teste.com'
    )).toBe(true);
    expect(executed.some(({ sql, params }) =>
      sql.includes("VALUES ($1, $2, 'atendente', $3)") &&
      sql.includes('ON CONFLICT (email) DO NOTHING') &&
      params?.[0] === 'atendente@teste.com'
    )).toBe(true);
    expect(info).toHaveBeenCalledTimes(2);
  });

  it('blocks production seed before opening a database connection', async () => {
    const pool = {
      connect: vi.fn(),
    };
    const originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      await expect(seedDatabase(pool as never)).rejects.toThrow(
        'O seed de dados de demonstração não pode ser executado em produção.'
      );
    } finally {
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
    }
    expect(pool.connect).not.toHaveBeenCalled();
  });
});
