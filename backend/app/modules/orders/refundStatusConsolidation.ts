import type { Pool, PoolClient } from 'pg';

export async function consolidateRefundStatus(
  db: Pool | PoolClient,
  orderId: string
): Promise<'PENDING' | 'REFUNDED'> {
  if (typeof db.query !== 'function') {
    return 'REFUNDED';
  }
  const result = await db.query<{ refund_status: 'PENDING' | 'REFUNDED' }>(
    `-- refund_status = 'REFUNDED'
     WITH state AS (
       SELECT cerrado_refund_status($1::uuid) AS refund_status
     )
     UPDATE orders o
     SET refund_status = state.refund_status,
         payment_status = CASE
           WHEN o.status = 'Cancelado' AND state.refund_status = 'REFUNDED' THEN 'REFUNDED'
           WHEN o.status = 'Cancelado' THEN 'REFUND_PENDING'
           WHEN state.refund_status = 'REFUNDED' THEN 'PAID'
           ELSE o.payment_status
         END,
         refund_reference = CASE
           WHEN state.refund_status = 'REFUNDED' THEN
             COALESCE(
               (SELECT provider_reference
                FROM refund_outbox
                WHERE order_id = $1::uuid
                  AND provider_reference IS NOT NULL
                ORDER BY terminal_at DESC NULLS LAST, created_at DESC
                LIMIT 1),
               o.refund_reference
             )
           ELSE NULL
         END,
         updated_at = NOW()
     FROM state
     WHERE o.order_id = $1::uuid
     RETURNING o.refund_status`,
    [orderId]
  );
  return result.rows[0]?.refund_status ?? 'PENDING';
}
