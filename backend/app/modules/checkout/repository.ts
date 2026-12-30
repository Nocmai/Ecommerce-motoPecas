import { PoolClient } from 'pg';

export interface SkuStockRow {
  skuId: number;
  skuCode: string;
  quantity: number;
  version: number;
}

export interface AuditLogInput {
  requestId: string;
  actorId: string;
  actorRole: 'cliente' | 'visitante' | 'atendente' | 'admin';
  orderId: string | null;
  eventType: string;
  beforeState: Record<string, unknown> | null;
  afterState: Record<string, unknown> | null;
  metadata?: Record<string, unknown>;
}

async function updateOrderTotal(client: PoolClient, orderId: string): Promise<void> {
  await client.query(
    `UPDATE orders
     SET total_cents = (
       SELECT COALESCE(SUM(oi.quantity * si.price_cents), 0)::integer
       FROM order_items oi
       INNER JOIN sku_inventory si ON si.sku_id = oi.sku_id
       WHERE oi.order_id = $1
     )
     WHERE order_id = $1`,
    [orderId]
  );
}

export class CheckoutStockRepository {
  async findSkusForReservation(client: PoolClient, skuIds: number[]): Promise<SkuStockRow[]> {
    const result = await client.query<{
      sku_id: string;
      sku_code: string;
      quantity: number;
      version: number;
    }>(
      `SELECT sku_id, sku_code, quantity, version
       FROM sku_inventory
       WHERE sku_id = ANY($1::bigint[])
       ORDER BY sku_id ASC`,
      [skuIds]
    );

    return result.rows.map((r) => ({
      skuId: Number(r.sku_id),
      skuCode: r.sku_code,
      quantity: r.quantity,
      version: r.version,
    }));
  }

  async decrementWithOptimisticLock(
    client: PoolClient,
    params: { skuId: number; expectedVersion: number; requestedQty: number }
  ): Promise<{ newQuantity: number; newVersion: number } | null> {
    // Bloqueio otimista: garante atomicidade sob concorrência sem saldo negativo.
    const result = await client.query<{ quantity: number; version: number }>(
      `UPDATE sku_inventory
       SET quantity = quantity - $1,
           version = version + 1,
           updated_at = NOW()
       WHERE sku_id = $2
         AND version = $3
         AND quantity >= $1
       RETURNING quantity, version`,
      [params.requestedQty, params.skuId, params.expectedVersion]
    );

    if (result.rowCount === 0) {
      return null;
    }

    return {
      newQuantity: result.rows[0].quantity,
      newVersion: result.rows[0].version,
    };
  }

  async attachReservedItemsToOrder(
    client: PoolClient,
    params: {
      orderId: string;
      customerRef: string;
      channel: 'GUEST' | 'ACCOUNT';
      items: Array<{ skuId: number; quantity: number }>;
    }
  ): Promise<boolean> {
    const order = await client.query(
      `SELECT o.order_id
       FROM orders o
       WHERE o.order_id = $1::uuid
         AND o.status = 'AguardandoPagamento'
         AND o.channel = $3
         AND o.cpf_validated IS TRUE
         AND o.consent_version <> ''
         AND o.consent_timestamp IS NOT NULL
         AND EXISTS (
           SELECT 1
           FROM checkout_customer_consents c
           WHERE c.order_id = o.order_id
         )
         AND (
           ($3 = 'ACCOUNT' AND o.user_id = $2 AND o.customer_ref = $2)
           OR ($3 = 'GUEST' AND o.user_id IS NULL AND o.customer_ref = $2)
         )
       FOR UPDATE OF o`,
      [params.orderId, params.customerRef, params.channel]
    );
    if (order.rowCount !== 1) return false;

    const existingItems = await client.query(
      `SELECT 1
       FROM order_items
       WHERE order_id = $1::uuid
       LIMIT 1`,
      [params.orderId]
    );
    if (existingItems.rowCount) return false;

    for (const item of params.items) {
      await client.query(
        `INSERT INTO order_items (order_id, sku_id, quantity)
         VALUES ($1, $2, $3)`,
        [params.orderId, item.skuId, item.quantity]
      );
    }

    await client.query(
      `UPDATE orders
       SET reservation_expires_at = NOW() + INTERVAL '30 minutes'
       WHERE order_id = $1::uuid`,
      [params.orderId]
    );
    await updateOrderTotal(client, params.orderId);
    return true;
  }

  async appendAuditLog(client: PoolClient, entry: AuditLogInput): Promise<void> {
    await client.query(
      `INSERT INTO audit_logs (
         request_id, actor_id, actor_role, order_id, event_type, before_state, after_state, metadata
       )
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::jsonb)`,
      [
        entry.requestId,
        entry.actorId,
        entry.actorRole,
        entry.orderId,
        entry.eventType,
        entry.beforeState ? JSON.stringify(entry.beforeState) : null,
        entry.afterState ? JSON.stringify(entry.afterState) : null,
        entry.metadata ? JSON.stringify(entry.metadata) : null,
      ]
    );
  }
}
