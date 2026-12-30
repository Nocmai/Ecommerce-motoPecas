/** Exercita o fluxo de compra, retirada, devolução e emissão de vale com rotas e PostgreSQL reais. */
import express, { type Request } from 'express';
import { type AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { attachRequestId } from '../../app/core/request_id';
import type { AppRole } from '../../app/core/rbac';
import { createPostgresOrdersCheckoutRepository, createCheckoutRouter } from '../../app/modules/checkout/router';
import { CheckoutStockRepository } from '../../app/modules/checkout/repository';
import { CheckoutStockService } from '../../app/modules/checkout/service';
import { createPostgresPickupRepository } from '../../app/modules/orders/pickupRepository';
import { createPickupRouter } from '../../app/modules/orders/pickupRouter';
import { createPostgresReturnsRepository } from '../../app/modules/returns/returnsRepository';
import { createReturnsRouter } from '../../app/modules/returns/returnsRouter';
import { createPostgresInspectionRepository } from '../../app/modules/returns/inspectionRepository';
import { createInspectionRouter } from '../../app/modules/returns/inspectionRouter';
import { createReadQueriesRouter } from '../../app/modules/runtime/readQueriesRouter';
import { ensureTestDatabaseMigrations } from '../helpers/ensureTestDatabaseMigrations';

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const describePg = DATABASE_URL ? describe : describe.skip;

describePg('Jornada do cliente — PostgreSQL descartável', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL });
    await ensureTestDatabaseMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('compra, conclui retirada, solicita devolução, aprova inspeção e consulta o vale', async () => {
    const customerId = randomUUID();
    const skuId = Date.now() * 100 + Math.floor(Math.random() * 100);
    await pool.query(
      `INSERT INTO sku_inventory (sku_id, sku_code, quantity, version, price_cents, name)
       VALUES ($1, $2, 1, 1, 12500, 'Peça de integração da jornada')`,
      [skuId, `JOURNEY-${randomUUID()}`]
    );

    let actor: { id: string; role: AppRole } = { id: customerId, role: 'cliente' };
    const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
    const app = express();
    app.use(express.json());
    app.use(attachRequestId);
    app.use((req, _res, next) => {
      (req as Request & { user?: typeof actor }).user = actor;
      next();
    });

    const stockService = new CheckoutStockService(pool, new CheckoutStockRepository(), () => undefined);
    app.use(
      '/api/checkout',
      createCheckoutRouter(stockService, {
        ordersCheckoutRepository: createPostgresOrdersCheckoutRepository(pool),
        logger,
      })
    );
    app.use('/orders', createPickupRouter(createPostgresPickupRepository(pool), logger));
    app.use(createReturnsRouter({ repo: createPostgresReturnsRepository(pool), logger }));
    app.use(createInspectionRouter({ repo: createPostgresInspectionRepository(pool), logger }));
    app.use(createReadQueriesRouter(pool));

    const server = app.listen(0);
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const createdResponse = await fetch(`${baseUrl}/api/checkout/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          full_name: 'Cliente Jornada',
          cpf: '529.982.247-25',
          email: 'jornada@example.test',
          phone: '62999990000',
          address: {
            street: 'Rua de Integração',
            number: '10',
            neighborhood: 'Centro',
            city: 'Goiânia',
            state: 'GO',
            zip_code: '74000000',
          },
          lgpd_consent: true,
          consent_version: 'journey-v1',
          fulfillment_mode: 'BALCAO',
          items: [{ sku_variant_id: String(skuId), quantity: 1 }],
        }),
      });
      expect(createdResponse.status).toBe(201);
      const created = (await createdResponse.json()) as { order_id: string };
      expect(created.order_id).toMatch(/^[0-9a-f-]{36}$/i);

      const reserveResponse = await fetch(`${baseUrl}/api/checkout/reserve-stock`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orderId: created.order_id,
          channel: 'ACCOUNT',
          items: [{ skuId, quantity: 1 }],
        }),
      });
      expect(reserveResponse.status).toBe(201);

      const pickupSelectionResponse = await fetch(
        `${baseUrl}/api/checkout/orders/${created.order_id}/pickup-payment`,
        { method: 'POST' }
      );
      expect(pickupSelectionResponse.status).toBe(200);

      actor = { id: randomUUID(), role: 'atendente' };
      const separationResponse = await fetch(`${baseUrl}/orders/${created.order_id}/pickup-confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          payment_settled: true,
          payment_method: 'CASH',
          amount_paid: 12500,
          target_state: 'EmSeparacao',
        }),
      });
      expect(separationResponse.status).toBe(200);
      const deliveryResponse = await fetch(`${baseUrl}/orders/${created.order_id}/pickup-confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          payment_settled: true,
          payment_method: 'CASH',
          amount_paid: 12500,
          target_state: 'Entregue',
        }),
      });
      expect(deliveryResponse.status).toBe(200);

      actor = { id: customerId, role: 'cliente' };
      const myOrdersResponse = await fetch(`${baseUrl}/api/orders/mine`);
      expect(myOrdersResponse.status).toBe(200);
      const myOrders = (await myOrdersResponse.json()) as {
        orders: Array<{ orderId: string; status: string; deliveredAt: string | null }>;
      };
      expect(myOrders.orders).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            orderId: created.order_id,
            status: 'Entregue',
            deliveredAt: expect.any(String),
          }),
        ])
      );

      const returnResponse = await fetch(`${baseUrl}/orders/${created.order_id}/returns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          request_type: 'DEVOLUCAO',
          reason: 'Peça incompatível com o veículo',
        }),
      });
      expect(returnResponse.status).toBe(201);
      const returnRequest = (await returnResponse.json()) as {
        return_id: string;
        status: string;
        tracking_code: string;
      };
      expect(returnRequest.status).toBe('SolicitacaoTroca');
      expect(returnRequest.tracking_code).toMatch(/^CMP-DEV-/);

      actor = { id: randomUUID(), role: 'admin' };
      const inspectionResponse = await fetch(
        `${baseUrl}/returns/${returnRequest.return_id}/inspection-confirm`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ has_discrepancy: false }),
        }
      );
      expect(inspectionResponse.status).toBe(200);
      const inspection = (await inspectionResponse.json()) as {
        order_status: string;
        voucher: { code: string; initial_amount_cents: number };
      };
      expect(inspection.order_status).toBe('VoucherEmitido');
      expect(inspection.voucher.initial_amount_cents).toBe(12500);

      actor = { id: customerId, role: 'cliente' };
      const voucherResponse = await fetch(`${baseUrl}/vouchers/${inspection.voucher.code}`);
      expect(voucherResponse.status).toBe(200);
      const voucherResult = (await voucherResponse.json()) as {
        voucher: { code: string; status: string; remaining_amount_cents: number };
      };
      expect(voucherResult.voucher).toMatchObject({
        code: inspection.voucher.code,
        status: 'ACTIVE',
        remaining_amount_cents: 12500,
      });

      const finalOrder = await pool.query<{ status: string; delivered_at: Date | null }>(
        'SELECT status, delivered_at FROM orders WHERE order_id = $1::uuid',
        [created.order_id]
      );
      expect(finalOrder.rows[0].status).toBe('VoucherEmitido');
      expect(finalOrder.rows[0].delivered_at).toBeInstanceOf(Date);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});
