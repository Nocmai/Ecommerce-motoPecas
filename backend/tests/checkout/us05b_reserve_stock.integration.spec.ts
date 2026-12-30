/** Testa concorrência real no PostgreSQL para garantir reserva única da última unidade. */
import { randomUUID } from 'crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureTestDatabaseMigrations } from '../helpers/ensureTestDatabaseMigrations';
import { CheckoutStockRepository } from '../../app/modules/checkout/repository';
import { CheckoutStockService, OutOfStockConflictError } from '../../app/modules/checkout/service';

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const describePg = DATABASE_URL ? describe : describe.skip;

describePg('US05b — Integração e Concorrência Real (PostgreSQL)', () => {
  let pool: Pool;
  let service: CheckoutStockService;

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL });
    await ensureTestDatabaseMigrations(pool);
    service = new CheckoutStockService(pool, new CheckoutStockRepository(), () => undefined);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('apenas 1 de 2 requisições simultâneas reserva a última unidade; a outra recebe OUT_OF_STOCK', async () => {
    const skuId = 990104;
    const orderIdA = randomUUID();
    const orderIdB = randomUUID();
    await pool.query('DELETE FROM order_items WHERE sku_id = $1', [skuId]);
    await pool.query('DELETE FROM sku_inventory WHERE sku_id = $1', [skuId]);
    await pool.query(
      `INSERT INTO sku_inventory (sku_id, sku_code, quantity, version)
       VALUES ($1, 'TEST-CG160-LAST', 1, 1)`,
      [skuId]
    );
    for (const [orderId, customerRef] of [
      [orderIdA, 'guest-race-a'],
      [orderIdB, 'guest-race-b'],
    ]) {
      await pool.query(
        `INSERT INTO orders (
           order_id, customer_ref, user_id, channel, status, cpf_validated,
           consent_version, consent_timestamp
         )
         VALUES ($1, $2, NULL, 'GUEST', 'AguardandoPagamento', TRUE, 'test-v1', NOW())`,
        [orderId, customerRef]
      );
      await pool.query(
        `INSERT INTO checkout_customer_consents (
           order_id, full_name, customer_id, cpf_normalized, email_normalized,
           phone_normalized, address_json, consent_version, consent_timestamp, request_id
         )
         VALUES ($1, 'Cliente de teste', NULL, '12345678909', 'test@example.test',
                 '62999990000', '{}'::jsonb, 'test-v1', NOW(), $2)`,
        [orderId, `consent-${customerRef}`]
      );
    }

    const [r1, r2] = await Promise.allSettled([
      service.reserveStock({
        requestId: 'race-a',
        actorId: 'guest-race-a',
        actorRole: 'visitante',
        channel: 'GUEST',
        orderId: orderIdA,
        items: [{ skuId, quantity: 1 }],
      }),
      service.reserveStock({
        requestId: 'race-b',
        actorId: 'guest-race-b',
        actorRole: 'visitante',
        channel: 'GUEST',
        orderId: orderIdB,
        items: [{ skuId, quantity: 1 }],
      }),
    ]);

    const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
    const rejected = [r1, r2].filter((r) => r.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(OutOfStockConflictError);

    const stockRow = await pool.query<{ quantity: number; version: number }>(
      'SELECT quantity, version FROM sku_inventory WHERE sku_id = $1',
      [skuId]
    );
    expect(stockRow.rows[0]).toEqual({ quantity: 0, version: 2 });

    const auditRows = await pool.query<{ event_type: string }>(
      `SELECT event_type FROM audit_logs WHERE request_id IN ('race-a', 'race-b')`
    );
    const events = auditRows.rows.map((r) => r.event_type);
    expect(events).toContain('STOCK_SOFT_LOCK_RESERVED');
    expect(events).toContain('STOCK_RESERVATION_CONFLICT');
  });
});
