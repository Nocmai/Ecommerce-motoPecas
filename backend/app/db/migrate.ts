import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';

export const MIGRATION_FILES = [
  '005b_stock_soft_lock.sql',
  'us01_catalog_administration.sql',
  'us05a_orders_lgpd.sql',
  'us06a_payments_pix_hmac.sql',
  'us06b_orders_fulfillment_pickup.sql',
  'us07_reservation_expiration_jobs.sql',
  'us08_order_cancellation_refund_otp.sql',
  'us09_returns_reverse_logistics.sql',
  'us10_physical_inspection_vouchers.sql',
  'us11_runtime_schema_consolidation.sql',
  'us12_authenticated_accounts.sql',
  'us13_garage_shipping.sql',
  'us14_catalog_product_details.sql',
  'us15_checkout_order_consent.sql',
  'us16_order_lifecycle_safety.sql',
  'us17_payment_provider_id.sql',
  'us18_refund_outbox.sql',
  'us19_refund_outbox_worker.sql',
  'us20_refund_reconciliation.sql',
  'us21_refund_outbox_p0_3.sql',
  'us22_manual_payment_and_refund_evidence.sql',
  'us23_late_paid_delivery_duplicate_refund.sql',
  'us24_paid_duplicate_refund_multiple_intents.sql',
  'us25_settled_payment_intent.sql',
  'us26_centralized_refund_status.sql',
  'create_visitor_carts.sql',
] as const;

/**
 * Executa as migrações SQL em ordem determinística, registrando cada arquivo aplicado
 * em `schema_migrations` para garantir idempotência.
 */
export async function runMigrations(
  pool: Pool,
  migrationsDir?: string
): Promise<{ applied: string[]; skipped: string[] }> {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const dir = migrationsDir ?? path.resolve(__dirname, './migrations');
  const applied: string[] = [];
  const skipped: string[] = [];

  const checkTable = await pool.query<{ exists: boolean }>(
    `SELECT to_regclass('public.schema_migrations') IS NOT NULL AS exists`
  );
  const hasMigrationsTable = Boolean(checkTable.rows[0]?.exists);
  const alreadyApplied = new Set<string>();

  if (hasMigrationsTable) {
    const existing = await pool.query<{ filename: string }>(
      `SELECT filename FROM schema_migrations`
    );
    for (const row of existing.rows) {
      alreadyApplied.add(row.filename);
    }
  }

  for (const filename of MIGRATION_FILES) {
    if (alreadyApplied.has(filename)) {
      skipped.push(filename);
      continue;
    }

    const sqlPath = path.join(dir, filename);
    const sql = fs.readFileSync(sqlPath, 'utf8');
    const client = await pool.connect();

    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query(
        `CREATE TABLE IF NOT EXISTS schema_migrations (
           filename VARCHAR(128) PRIMARY KEY,
           applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
         )`
      );
      await client.query(
        `INSERT INTO schema_migrations (filename)
         VALUES ($1)
         ON CONFLICT (filename) DO NOTHING`,
        [filename]
      );
      await client.query('COMMIT');
      applied.push(filename);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  return { applied, skipped };
}
