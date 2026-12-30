import crypto from 'node:crypto';
import { NextFunction, Request, Response, Router } from 'express';
import { Pool } from 'pg';
import { z } from 'zod';
import { createRateLimit } from '../../core/rate_limit';
import {
  CheckoutStockService,
  OrderReservationConflictError,
  OutOfStockConflictError,
} from './service';
import {
  CheckoutLogger,
  OrdersCheckoutRepository,
  postCheckoutOrdersHandler,
} from './us05a_orders_route';

export type { CheckoutLogger, OrdersCheckoutRepository } from './us05a_orders_route';

export interface CheckoutRequest extends Request {
  requestId?: string;
  user?: {
    id: string;
    role: 'cliente' | 'visitante' | 'atendente' | 'admin';
  };
}

export interface CheckoutRouterDeps {
  /** Repositório injetável para criação de pedido com consentimento LGPD em POST /orders. */
  ordersCheckoutRepository?: OrdersCheckoutRepository;
  /** Logger estruturado JSON (RNF-02) compartilhado pelas rotas do checkout. */
  logger?: CheckoutLogger;
}

const defaultCheckoutLogger: CheckoutLogger = {
  info: (entry) => console.info(JSON.stringify(entry)),
  warn: (entry) => console.warn(JSON.stringify(entry)),
};

/**
 * Implementação PostgreSQL padrão de OrdersCheckoutRepository utilizando a chave canônica
 * order_id, colunas de consentimento LGPD imutáveis e fulfillment_mode (RN-01).
 */
export function createPostgresOrdersCheckoutRepository(pool: Pool): OrdersCheckoutRepository {
  return {
    async createOrderWithConsent(params) {
      const client = await pool.connect();
      const orderId = crypto.randomUUID();
      const channel = params.customerId ? 'ACCOUNT' : 'GUEST';
      const fulfillmentMode = params.fulfillmentMode ?? 'BALCAO';
      const initialStatus = 'AguardandoPagamento';

      try {
        await client.query('BEGIN');

        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [params.requestId]);
        const existing = await client.query<{
          orderId: string;
          status: string;
          consentTimestamp: string;
        }>(
          `SELECT o.order_id AS "orderId",
                  o.status,
                  c.consent_timestamp AS "consentTimestamp"
           FROM audit_logs a
           JOIN orders o ON o.order_id = a.order_id
           JOIN checkout_customer_consents c ON c.order_id = o.order_id
           WHERE a.request_id = $1
             AND a.actor_id = $2
             AND a.event_type = 'CHECKOUT_ORDER_CREATED_WITH_CONSENT'
           ORDER BY a.audit_id
           LIMIT 1`,
          [params.requestId, params.customerId ?? 'guest']
        );
        if (existing.rows[0]) {
          await client.query('COMMIT');
          return { ...existing.rows[0], duplicate: true };
        }

        await client.query(
          `INSERT INTO orders (
             order_id,
             customer_ref,
             user_id,
             channel,
             status,
             fulfillment_mode,
             cpf_validated,
             consent_version,
             consent_timestamp
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz)`,
          [
            orderId,
            params.customerId ?? 'guest',
            params.customerId,
            channel,
            initialStatus,
            fulfillmentMode,
            params.cpfValidated,
            params.consentVersion,
            params.consentTimestamp,
          ]
        );

        await client.query(
          `INSERT INTO checkout_customer_consents (
             order_id,
             full_name,
             customer_id,
             cpf_normalized,
             email_normalized,
             phone_normalized,
             address_json,
             consent_version,
             consent_timestamp,
             request_id
           )
           VALUES ($1::uuid, $2, $3, $4, $5, $6, $7::jsonb, $8, $9::timestamptz, $10)`,
          [
            orderId,
            params.fullName,
            params.customerId,
            params.cpfNormalized,
            params.emailNormalized,
            params.phoneNormalized,
            JSON.stringify(params.address),
            params.consentVersion,
            params.consentTimestamp,
            params.requestId,
          ]
        );

        await client.query(
          `INSERT INTO audit_logs (
             request_id,
             actor_id,
             actor_role,
             order_id,
             event_type,
             before_state,
             after_state,
             metadata
           )
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::jsonb)`,
          [
            params.requestId,
            params.customerId ?? 'guest',
            params.actorRole ?? (params.customerId ? 'cliente' : 'visitante'),
            orderId,
            'CHECKOUT_ORDER_CREATED_WITH_CONSENT',
            JSON.stringify({ status: 'Checkout' }),
            JSON.stringify({ status: initialStatus, fulfillment_mode: fulfillmentMode }),
            JSON.stringify({ consent_version: params.consentVersion }),
          ]
        );

        await client.query('COMMIT');
        return {
          orderId,
          status: initialStatus,
          consentTimestamp: params.consentTimestamp,
        };
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
    async markOrderForPickup({ orderId, customerId, requestId }) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const updated = await client.query(
          `UPDATE orders
           SET status = 'PendenteRetirada'
           WHERE order_id = $1::uuid
             AND customer_ref = $2
             AND fulfillment_mode = 'BALCAO'
             AND status = 'AguardandoPagamento'
             AND reservation_expires_at IS NOT NULL
             AND EXISTS (
               SELECT 1 FROM order_items WHERE order_items.order_id = orders.order_id
             )
           RETURNING order_id`,
          [orderId, customerId]
        );
        if (updated.rowCount !== 1) {
          await client.query('ROLLBACK');
          return false;
        }
        await client.query(
          `INSERT INTO audit_logs (
             request_id, actor_id, actor_role, order_id, event_type,
             before_state, after_state, metadata
           ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::jsonb)`,
          [
            requestId,
            customerId,
            customerId === 'guest' ? 'visitante' : 'cliente',
            orderId,
            'PICKUP_PAYMENT_SELECTED',
            JSON.stringify({ status: 'AguardandoPagamento' }),
            JSON.stringify({ status: 'PendenteRetirada' }),
            JSON.stringify({ fulfillment_mode: 'BALCAO' }),
          ]
        );
        await client.query('COMMIT');
        return true;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
  };
}

const reserveSchema = z.object({
  orderId: z.string().uuid(),
  channel: z.enum(['GUEST', 'ACCOUNT']),
  items: z
    .array(
      z.object({
        skuId: z.number().int().positive(),
        quantity: z.number().int().positive(),
      })
    )
    .min(1),
});

function requireCheckoutActor(req: CheckoutRequest, res: Response, next: NextFunction): void {
  const role = req.user?.role;
  if (role && !['cliente', 'visitante'].includes(role)) {
    res.status(403).json({
      error: 'FORBIDDEN',
      message: 'Perfil sem permissão para reservar estoque.',
      requestId: req.requestId ?? req.header('x-request-id') ?? crypto.randomUUID(),
    });
    return;
  }
  next();
}

function requireOrderCheckoutActor(req: CheckoutRequest, res: Response, next: NextFunction): void {
  const role = req.user?.role;
  // Permite checkout de visitante quando não há sessão autenticada, mas bloqueia perfis operacionais.
  if (role && role !== 'cliente' && role !== 'visitante') {
    const requestId = req.requestId ?? req.header('x-request-id') ?? crypto.randomUUID();
    res.status(403).json({
      error: 'FORBIDDEN',
      code: 'FORBIDDEN',
      message: 'Perfil sem permissão para criar pedido no checkout.',
      requestId,
      request_id: requestId,
    });
    return;
  }
  next();
}

/**
 * Cria o roteador Express do módulo de checkout com suporte a injeção de
 * `ordersCheckoutRepository` (US05a) mantendo compatibilidade retroativa com US05b.
 */
export function createCheckoutRouter(
  service: CheckoutStockService,
  deps: CheckoutRouterDeps = {}
): Router {
  const router = Router();
  const logger = deps.logger ?? defaultCheckoutLogger;
  const reserveStockRateLimit = createRateLimit({ maxRequests: 30, windowMs: 60_000 });

  router.post('/orders', requireOrderCheckoutActor, async (req: CheckoutRequest, res: Response) => {
    const requestId = req.requestId ?? req.header('x-request-id') ?? crypto.randomUUID();

    if (!deps.ordersCheckoutRepository) {
      res.status(503).json({
        error: 'ORDERS_REPOSITORY_NOT_CONFIGURED',
        code: 'ORDERS_REPOSITORY_NOT_CONFIGURED',
        message: 'ordersCheckoutRepository não configurado neste roteador.',
        requestId,
        request_id: requestId,
      });
      return;
    }

    const handler = postCheckoutOrdersHandler(deps.ordersCheckoutRepository, logger);
    await handler(
      {
        headers: {
          ...Object.fromEntries(
            Object.entries(req.headers).map(([key, value]) => [
              key.toLowerCase(),
              Array.isArray(value) ? value[0] : value,
            ])
          ),
          'x-request-id': requestId,
        },
        body: req.body,
        user: req.user,
      },
      res
    );
  });

  router.post('/orders/:orderId/pickup-payment', requireOrderCheckoutActor, async (req: CheckoutRequest, res: Response) => {
    const requestId = req.requestId ?? req.header('x-request-id') ?? crypto.randomUUID();
    const parsedOrderId = z.string().uuid().safeParse(req.params.orderId);
    if (!parsedOrderId.success) {
      res.status(422).json({ error: 'VALIDATION_ERROR', requestId });
      return;
    }
    if (!deps.ordersCheckoutRepository?.markOrderForPickup) {
      res.status(503).json({ error: 'ORDERS_REPOSITORY_NOT_CONFIGURED', requestId });
      return;
    }
    try {
      const updated = await deps.ordersCheckoutRepository.markOrderForPickup({
        orderId: parsedOrderId.data,
        customerId: req.user?.id ?? 'guest',
        requestId,
      });
      if (!updated) {
        res.status(409).json({
          error: 'ORDER_NOT_ELIGIBLE_FOR_PICKUP',
          message: 'Pedido não encontrado, não pertence ao cliente ou ainda não foi reservado.',
          requestId,
        });
        return;
      }
      res.status(200).json({ order_id: parsedOrderId.data, status: 'PendenteRetirada', requestId });
    } catch (error) {
      logger.warn({
        request_id: requestId,
        actor_id: req.user?.id ?? 'guest',
        event_type: 'PICKUP_PAYMENT_SELECTION_FAILED',
        message: error instanceof Error ? error.message : 'Unexpected error',
      });
      res.status(500).json({ error: 'INTERNAL_SERVER_ERROR', requestId });
    }
  });

  router.post(
    '/reserve-stock',
    reserveStockRateLimit,
    requireCheckoutActor,
    async (req: CheckoutRequest, res: Response) => {
      const requestId = req.requestId ?? req.header('x-request-id') ?? crypto.randomUUID();
      const parsed = reserveSchema.safeParse(req.body);

      if (!parsed.success) {
        res.status(422).json({
          error: 'VALIDATION_ERROR',
          details: parsed.error.flatten().fieldErrors,
          requestId,
        });
        return;
      }

      try {
        const result = await service.reserveStock({
          requestId,
          actorId: req.user?.id ?? 'guest',
          actorRole: req.user?.role ?? 'visitante',
          channel: req.user?.id ? 'ACCOUNT' : 'GUEST',
          items: parsed.data.items,
          orderId: parsed.data.orderId,
        });

        res.status(201).json({ ...result, requestId });
      } catch (err) {
        if (err instanceof OutOfStockConflictError) {
          res.status(409).json({
            error: err.code,
            message: err.message,
            attempts: err.attempts,
            requestId,
          });
          return;
        }
        if (err instanceof OrderReservationConflictError) {
          res.status(err.statusCode).json({
            error: err.code,
            message: err.message,
            requestId,
          });
          return;
        }

        res.status(500).json({
          error: 'INTERNAL_SERVER_ERROR',
          message: 'Falha ao processar reserva de estoque.',
          requestId,
        });
      }
    }
  );

  return router;
}
