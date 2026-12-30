import type { Pool, PoolClient } from 'pg';
import type {
  CatalogFilter,
  CatalogAvailability,
  CatalogItem,
  CatalogRepository,
  CreateCatalogItemInput,
  VehicleCompatibility,
} from './types.js';

interface CatalogItemRow {
  skuId: string | number;
  skuCode: string;
  name: string;
  priceCents: string | number;
  stockQty: string | number;
  version: string | number;
  size: string | null;
  color: string | null;
  description: string;
  category: string;
  imageUrl: string | null;
  isUniversal: boolean;
  compatibilities: VehicleCompatibility[] | null;
}

interface CatalogAvailabilityRow {
  skuId: string | number;
  skuCode: string;
  stockQty: string | number;
  version: string | number;
}

interface InsertedCatalogItemRow extends Omit<CatalogItemRow, 'compatibilities'> {}

function mapCatalogItem(row: CatalogItemRow): CatalogItem {
  return {
    skuId: Number(row.skuId),
    skuCode: row.skuCode,
    name: row.name,
    priceCents: Number(row.priceCents),
    stockQty: Number(row.stockQty),
    version: Number(row.version),
    size: row.size,
    color: row.color,
    description: row.description,
    category: row.category,
    imageUrl: row.imageUrl,
    isUniversal: row.isUniversal,
    compatibilities: row.compatibilities ?? [],
  };
}

export class CatalogPostgresRepository implements CatalogRepository {
  constructor(private readonly pool: Pool) {}

  async createItem(input: CreateCatalogItemInput): Promise<CatalogItem> {
    const client: PoolClient = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const firstCompatibility = input.compatibilities[0];
      const inserted = await client.query<InsertedCatalogItemRow>(
        `INSERT INTO sku_inventory (
           sku_code, quantity, version, name, price_cents,
           vehicle_brand, vehicle_model, vehicle_year, is_universal, size, color,
           description, category, image_url
         ) VALUES ($1, $2, 1, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         RETURNING
           sku_id AS "skuId",
           sku_code AS "skuCode",
           name,
           price_cents AS "priceCents",
           quantity AS "stockQty",
           version,
           size,
           color,
           description,
           category,
           image_url AS "imageUrl",
           is_universal AS "isUniversal"`,
        [
          input.skuCode,
          input.initialStock,
          input.name,
          input.priceCents,
          firstCompatibility?.brand ?? null,
          firstCompatibility?.model ?? null,
          firstCompatibility?.year ?? null,
          input.isUniversal,
          input.size ?? null,
          input.color ?? null,
          input.description ?? '',
          input.category ?? 'Geral',
          input.imageUrl ?? null,
        ]
      );

      const row = inserted.rows[0];
      for (const compatibility of input.compatibilities) {
        await client.query(
          `INSERT INTO sku_vehicle_compatibility (
             sku_id, vehicle_brand, vehicle_model, vehicle_year
           ) VALUES ($1, $2, $3, $4)
           ON CONFLICT DO NOTHING`,
          [row.skuId, compatibility.brand, compatibility.model, compatibility.year ?? null]
        );
      }

      await client.query('COMMIT');
      return mapCatalogItem({ ...row, compatibilities: input.compatibilities });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async findPublicItems(filter: CatalogFilter): Promise<CatalogItem[]> {
    const result = await this.pool.query<CatalogItemRow>(
      `SELECT
         i.sku_id AS "skuId",
         i.sku_code AS "skuCode",
         i.name,
         i.price_cents AS "priceCents",
         i.quantity AS "stockQty",
         i.version,
         i.size,
         i.color,
         -- Retorna os detalhes usados pela interface junto com o estoque e a compatibilidade.
         i.description,
         i.category,
         i.image_url AS "imageUrl",
         i.is_universal AS "isUniversal",
         COALESCE(
           jsonb_agg(DISTINCT jsonb_build_object(
             'brand', vc.vehicle_brand,
             'model', vc.vehicle_model,
             'year', vc.vehicle_year
           )) FILTER (WHERE vc.sku_id IS NOT NULL),
           CASE
             WHEN i.vehicle_brand IS NOT NULL THEN jsonb_build_array(jsonb_build_object(
               'brand', i.vehicle_brand,
               'model', i.vehicle_model,
               'year', i.vehicle_year
             ))
             ELSE '[]'::jsonb
           END
         ) AS compatibilities
       FROM sku_inventory i
       LEFT JOIN sku_vehicle_compatibility vc ON vc.sku_id = i.sku_id
       WHERE i.is_universal = TRUE
          OR EXISTS (
            SELECT 1
            FROM sku_vehicle_compatibility match
            WHERE match.sku_id = i.sku_id
              AND ($1::text IS NULL OR LOWER(match.vehicle_brand) = LOWER($1))
              AND ($2::text IS NULL OR LOWER(match.vehicle_model) = LOWER($2))
              AND ($3::integer IS NULL OR match.vehicle_year IS NULL OR match.vehicle_year = $3)
          )
          OR (
            i.vehicle_brand IS NOT NULL
            AND ($1::text IS NULL OR LOWER(i.vehicle_brand) = LOWER($1))
            AND ($2::text IS NULL OR LOWER(i.vehicle_model) = LOWER($2))
            AND ($3::integer IS NULL OR i.vehicle_year IS NULL OR i.vehicle_year = $3)
          )
       GROUP BY i.sku_id
       ORDER BY i.is_universal ASC, i.sku_id ASC`,
      [filter.brand ?? null, filter.model ?? null, filter.year ?? null]
    );

    return result.rows.map(mapCatalogItem);
  }

  async findAvailability(skuIds: number[]): Promise<CatalogAvailability[]> {
    const result = await this.pool.query<CatalogAvailabilityRow>(
      `SELECT
         sku_id AS "skuId",
         sku_code AS "skuCode",
         quantity AS "stockQty",
         version
       FROM sku_inventory
       WHERE sku_id = ANY($1::bigint[])
       ORDER BY sku_id ASC`,
      [skuIds]
    );
    return result.rows.map((row) => ({
      skuId: Number(row.skuId),
      skuCode: row.skuCode,
      stockQty: Number(row.stockQty),
      version: Number(row.version),
    }));
  }
}
