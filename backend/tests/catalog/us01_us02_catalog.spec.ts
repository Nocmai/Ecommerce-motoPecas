/** Cobertura do cadastro administrativo, filtro de compatibilidade e disponibilidade do catálogo. */
import express, { type Request, type Response, type NextFunction } from 'express';
import type { Pool, PoolClient } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { CatalogPostgresRepository } from '../../app/modules/catalog/repository.js';
import { createCatalogRouter } from '../../app/modules/catalog/router.js';
import { CatalogService } from '../../app/modules/catalog/service.js';
import type { CatalogItem, CreateCatalogItemInput } from '../../app/modules/catalog/types.js';

const initialItemInput: CreateCatalogItemInput = {
  skuCode: 'SKU-TEST-1',
  name: 'Peça de teste',
  priceCents: 12500,
  initialStock: 4,
  size: 'M',
  color: null,
  isUniversal: false,
  compatibilities: [{ brand: 'Honda', model: 'CG 160', year: 2024 }],
};

function makeItem(overrides: Partial<CatalogItem> = {}): CatalogItem {
  return {
    skuId: 31,
    skuCode: 'SKU-TEST-1',
    name: 'Peça de teste',
    priceCents: 12500,
    stockQty: 4,
    version: 1,
    size: 'M',
    color: null,
    isUniversal: false,
    compatibilities: [{ brand: 'Honda', model: 'CG 160', year: 2024 }],
    ...overrides,
  };
}

async function withRouter(service: CatalogService, run: (baseUrl: string) => Promise<void>) {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    const role = req.header('x-test-role') as 'admin' | 'atendente' | 'cliente' | undefined;
    if (role) {
      (req as Request & { user?: { id: string; role: typeof role } }).user = {
        id: 'actor-1',
        role,
      };
    }
    next();
  });
  app.use('/catalog', createCatalogRouter(service));
  const server = app.listen(0);
  const port = (server.address() as { port: number }).port;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('US01/US02 catalog administration and compatibility filtering', () => {
  it('creates an admin SKU with initial stock, version 1 and optional variant/compatibility data', async () => {
    const client = {
      query: vi
        .fn()
        .mockResolvedValueOnce({ rows: [], rowCount: 0 })
        .mockResolvedValueOnce({
          rows: [
            {
              skuId: 31,
              skuCode: initialItemInput.skuCode,
              name: initialItemInput.name,
              priceCents: 12500,
              stockQty: 4,
              version: 1,
              size: 'M',
              color: null,
              isUniversal: false,
            },
          ],
          rowCount: 1,
        })
        .mockResolvedValue({ rows: [], rowCount: 1 }),
      release: vi.fn(),
    } as unknown as PoolClient;
    const pool = {
      connect: vi.fn().mockResolvedValue(client),
    } as unknown as Pool;
    const repository = new CatalogPostgresRepository(pool);
    const service = new CatalogService(repository);

    await withRouter(service, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/catalog/items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-role': 'admin' },
        body: JSON.stringify(initialItemInput),
      });
      const body = await response.json();

      expect(response.status).toBe(201);
      expect(body.item).toMatchObject({
        skuId: 31,
        stockQty: 4,
        version: 1,
        size: 'M',
        compatibilities: initialItemInput.compatibilities,
      });
      expect(client.query).toHaveBeenCalledWith(
        expect.stringContaining('VALUES ($1, $2, 1, $3, $4'),
        expect.arrayContaining(['SKU-TEST-1', 4, 'Peça de teste', 12500])
      );
      expect(client.query).toHaveBeenCalledWith('COMMIT');
      expect(client.release).toHaveBeenCalledOnce();
    });
  });

  it('restricts item creation to admins and rejects invalid starting stock', async () => {
    const service = {
      createItem: vi.fn().mockResolvedValue(makeItem()),
      findPublicItems: vi.fn().mockResolvedValue({ items: [], noSpecificParts: true }),
    } as unknown as CatalogService;

    await withRouter(service, async (baseUrl) => {
      const forbidden = await fetch(`${baseUrl}/catalog/items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-role': 'atendente' },
        body: JSON.stringify(initialItemInput),
      });
      const invalid = await fetch(`${baseUrl}/catalog/items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-role': 'admin' },
        body: JSON.stringify({ ...initialItemInput, initialStock: -1 }),
      });

      expect(forbidden.status).toBe(403);
      expect(invalid.status).toBe(422);
      expect(service.createItem).not.toHaveBeenCalled();
    });
  });

  it('keeps universal items visible and reports NO_SPECIFIC_PARTS for an empty vehicle match', async () => {
    const universalItem = makeItem({
      skuCode: 'SKU-UNIVERSAL',
      isUniversal: true,
      compatibilities: [],
    });
    const pool = {
      query: vi.fn().mockResolvedValue({ rows: [universalItem], rowCount: 1 }),
    } as unknown as Pool;
    const service = new CatalogService(new CatalogPostgresRepository(pool));

    await withRouter(service, async (baseUrl) => {
      const response = await fetch(
        `${baseUrl}/catalog/items?brand=Honda&model=Biz&year=2022`
      );
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.items).toHaveLength(1);
      expect(body.items[0].isUniversal).toBe(true);
      expect(body).toMatchObject({ noSpecificParts: true, code: 'NO_SPECIFIC_PARTS' });
      expect(pool.query).toHaveBeenCalledWith(
        expect.stringContaining('i.is_universal = TRUE'),
        ['Honda', 'Biz', 2022]
      );
    });
  });

  it('returns current public stock and version by SKU ID, ignoring client-supplied quantities', async () => {
    const pool = {
      query: vi.fn().mockResolvedValue({
        rows: [{ skuId: 31, skuCode: 'SKU-TEST-1', stockQty: 2, version: 3 }],
        rowCount: 1,
      }),
    } as unknown as Pool;
    const service = new CatalogService(new CatalogPostgresRepository(pool));

    await withRouter(service, async (baseUrl) => {
      const response = await fetch(
        `${baseUrl}/catalog/items/availability?skuIds=31,32&stockQty=999`,
      );
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body).toMatchObject({
        items: [{ skuId: 31, skuCode: 'SKU-TEST-1', stockQty: 2, version: 3 }],
        missingSkuIds: [32],
      });
      expect(pool.query).toHaveBeenCalledWith(
        expect.stringContaining('WHERE sku_id = ANY($1::bigint[])'),
        [[31, 32]]
      );
    });
  });
});
