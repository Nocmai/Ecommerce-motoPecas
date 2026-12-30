import { Router, type Request, type Response, type NextFunction } from 'express';
import type { Pool } from 'pg';
import { requireRole } from '../../core/rbac.js';
import { resolveRequestId } from '../../core/request_id.js';

function formatOrderCode(orderId: string): string {
  const clean = orderId.trim().toUpperCase();
  return `ORD-${clean.slice(0, 4)}-${clean.slice(-4)}`;
}

function maskCustomerName(value: string): string {
  const clean = value.trim().replace(/\s+/g, ' ');
  if (!clean || clean.toLowerCase() === 'guest') return 'Cliente';
  const parts = clean.split(' ');
  if (parts.length === 1) return `${parts[0][0]?.toUpperCase() ?? 'C'}***`;
  const firstName = parts[0];
  const initial = parts[parts.length - 1][0]?.toUpperCase();
  return `${firstName} ${initial ? `${initial}.` : ''}`.trim();
}

/**
 * Roteador de consultas de leitura em PostgreSQL para alimentar a SPA
 * (Health Check, Catálogo US02, Fila de Retirada US06b e Pós-Venda US09/US10).
 */
export function createReadQueriesRouter(pool: Pool): Router {
  const router = Router();

  router.get('/api/health', async (req: Request, res: Response): Promise<void> => {
    const requestId = resolveRequestId(req as Request & { requestId?: string });
    try {
      await pool.query('SELECT 1');
      res.status(200).json({
        ok: true,
        database: 'connected',
        request_id: requestId,
      });
    } catch (err) {
      res.status(503).json({
        ok: false,
        database: 'disconnected',
        message: err instanceof Error ? err.message : 'Falha na conexão com PostgreSQL.',
        request_id: requestId,
      });
    }
  });

  router.get(
    '/api/orders/pickup-queue',
    requireRole(['atendente', 'admin']),
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      const requestId = resolveRequestId(req as Request & { requestId?: string });
      try {
        const result = await pool.query<{
          order_id: string;
          customer_name: string;
          fulfillment_mode: 'FRETE_NACIONAL' | 'MOTOBOY' | 'BALCAO';
          status: string;
          total_cents: number;
        }>(
          `SELECT o.order_id, COALESCE(c.full_name, o.customer_ref, 'guest') AS customer_name,
                  o.fulfillment_mode, o.status, o.total_cents
           FROM orders o
           LEFT JOIN checkout_customer_consents c ON c.order_id = o.order_id
           WHERE o.fulfillment_mode = 'BALCAO'
             AND o.status IN ('PendenteRetirada', 'EmSeparacao', 'Entregue')
           ORDER BY o.created_at DESC
           LIMIT 25`
        );

        res.status(200).json({
          orders: result.rows.map((row) => ({
            orderId: row.order_id,
            orderCode: formatOrderCode(row.order_id),
            customerName: maskCustomerName(row.customer_name),
            fulfillmentMode: row.fulfillment_mode,
            status: row.status,
            totalBrl: Number(row.total_cents) / 100,
          })),
          request_id: requestId,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    '/api/orders/mine',
    requireRole(['cliente']),
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      const requestId = resolveRequestId(req as Request & { requestId?: string });
      const actor = (req as Request & { user?: { id: string } }).user;
      try {
        const result = await pool.query<{
          order_id: string;
          status: string;
          fulfillment_mode: 'FRETE_NACIONAL' | 'MOTOBOY' | 'BALCAO';
          payment_status: 'PENDING' | 'PAID';
          total_cents: number;
          created_at: Date | string;
          delivered_at: Date | string | null;
        }>(
          `SELECT order_id, status, fulfillment_mode, payment_status,
                  total_cents, created_at, delivered_at
           FROM orders
           -- A consulta sempre recebe o ID da sessão autenticada, nunca um ID escolhido pelo cliente.
           WHERE user_id = $1 OR customer_ref = $1
           ORDER BY created_at DESC
           LIMIT 100`,
          [actor!.id]
        );
        res.status(200).json({
          orders: result.rows.map((row) => ({
            orderId: row.order_id,
            orderCode: formatOrderCode(row.order_id),
            status: row.status,
            fulfillmentMode: row.fulfillment_mode,
            paymentStatus: row.payment_status,
            totalCents: Number(row.total_cents),
            createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
            deliveredAt:
              row.delivered_at instanceof Date
                ? row.delivered_at.toISOString()
                : row.delivered_at,
          })),
          request_id: requestId,
        });
      } catch (error) {
        next(error);
      }
    }
  );

  router.get(
    '/api/returns/active',
    requireRole(['cliente', 'atendente', 'admin']),
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      const requestId = resolveRequestId(req as Request & { requestId?: string });
      const actor = (req as Request & { user?: { id: string; role: string } }).user;
      try {
        const result = await pool.query<{
          return_id: string;
          order_id: string;
          request_type: 'DEVOLUCAO' | 'TROCA';
          tracking_code: string;
          return_status: string;
          order_status: string;
          total_cents: number;
          reason: string;
          deadline_at: Date | string;
          window_days_limit: number;
          items: Array<{ skuId: string; skuCode: string; quantity: number }>;
          inspection_id: string | null;
          has_discrepancy: boolean | null;
          discrepancy_notes: string | null;
          voucher_id: string | null;
          voucher_code: string | null;
          initial_amount_cents: number | null;
          remaining_amount_cents: number | null;
          expires_at: Date | string | null;
          voucher_status: 'ACTIVE' | 'EXHAUSTED' | 'EXPIRED' | 'BLOCKED' | null;
        }>(
          `SELECT
             rr.return_id,
             rr.order_id,
             rr.request_type,
             rr.tracking_code,
             rr.status AS return_status,
             o.status AS order_status,
             o.total_cents,
             rr.reason,
             rr.deadline_at,
             rr.window_days_limit,
             COALESCE((
               SELECT json_agg(json_build_object(
                 'skuId', oi.sku_id::text,
                 'skuCode', si.sku_code,
                 'quantity', oi.quantity
               ) ORDER BY si.sku_code)
               FROM order_items oi
               INNER JOIN sku_inventory si ON si.sku_id = oi.sku_id
               WHERE oi.order_id = o.order_id
             ), '[]'::json) AS items,
             ri.inspection_id,
             ri.has_discrepancy,
             ri.discrepancy_notes,
             v.voucher_id,
             v.code AS voucher_code,
             v.initial_amount_cents,
             v.remaining_amount_cents,
             v.expires_at,
             v.status AS voucher_status
           FROM return_requests rr
           INNER JOIN orders o ON o.order_id = rr.order_id
           LEFT JOIN return_inspections ri ON ri.return_id = rr.return_id
           LEFT JOIN exchange_vouchers v ON v.return_id = rr.return_id
           WHERE ($1::boolean OR o.user_id = $2 OR o.customer_ref = $2)
             AND rr.status IN ('SolicitacaoTroca', 'EmConferencia')
             AND o.status IN ('SolicitacaoTroca', 'EmConferencia', 'EmAuditoria', 'VoucherEmitido')
           ORDER BY rr.created_at DESC
          `,
          [actor?.role !== 'cliente', actor?.id ?? '']
        );

        res.status(200).json({
          returns: result.rows.map((row) => ({
            returnId: row.return_id,
            orderId: row.order_id,
            orderCode: formatOrderCode(row.order_id),
            requestType: row.request_type,
            reason: row.reason,
            items: row.items,
            originalAmountCents: Number(row.total_cents),
            trackingCode: row.tracking_code,
            currentStatus: row.order_status,
            returnStatus: row.return_status,
            deadlineAt:
              row.deadline_at instanceof Date
                ? row.deadline_at.toISOString()
                : String(row.deadline_at),
            windowDaysLimit: Number(row.window_days_limit),
            inspection: row.inspection_id
              ? {
                  inspection_id: row.inspection_id,
                  has_discrepancy: Boolean(row.has_discrepancy),
                  discrepancy_notes: row.discrepancy_notes,
                }
              : null,
            voucher: row.voucher_id
              ? {
                  voucher_id: row.voucher_id,
                  code: row.voucher_code,
                  order_id: row.order_id,
                  return_id: row.return_id,
                  initial_amount_cents: Number(row.initial_amount_cents),
                  remaining_amount_cents: Number(row.remaining_amount_cents),
                  expires_at:
                    row.expires_at instanceof Date
                      ? row.expires_at.toISOString()
                      : String(row.expires_at),
                  status: row.voucher_status,
                }
              : null,
          })),
          request_id: requestId,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
