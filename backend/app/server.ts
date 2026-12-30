import express, { type NextFunction, type Request, type Response } from 'express';
import type { Pool } from 'pg';
import { createJsonLogger } from './core/logging_json.js';
import { attachRequestId, resolveRequestId } from './core/request_id.js';
import { createDbPool, loadEnvFileIfExists } from './db/pool.js';
import { runMigrations } from './db/migrate.js';
import { scheduleReservationExpirationJob } from './jobs/reservationExpirationScheduler.js';
import { CheckoutStockRepository } from './modules/checkout/repository.js';
import {
  createCheckoutRouter,
  createPostgresOrdersCheckoutRepository,
} from './modules/checkout/router.js';
import { CheckoutStockService } from './modules/checkout/service.js';
import { CheckoutPaymentsRepository } from './modules/checkout/us06a_payments_repository.js';
import { createPaymentsRouter } from './modules/checkout/us06a_payments_router.js';
import { CheckoutPaymentsService } from './modules/checkout/us06a_payments_service.js';
import { createPostgresExpirationRepository } from './modules/jobs/expirationRepository.js';
import { createExpirationJobsRouter } from './modules/jobs/expirationRouter.js';
import { createPostgresCancellationRepository } from './modules/orders/cancellationRepository.js';
import { createOrderCancellationRouter } from './modules/orders/cancellationRouter.js';
import { createMercadoPagoRefundGateway } from './modules/orders/mercadoPagoRefundGateway.js';
import { createRefundOutboxWorker } from './modules/orders/refundOutboxWorker.js';
import { createPostgresPickupRepository } from './modules/orders/pickupRepository.js';
import { createPickupRouter } from './modules/orders/pickupRouter.js';
import { createPostgresInspectionRepository } from './modules/returns/inspectionRepository.js';
import { createInspectionRouter } from './modules/returns/inspectionRouter.js';
import { createPostgresReturnsRepository } from './modules/returns/returnsRepository.js';
import { createReturnsRouter } from './modules/returns/returnsRouter.js';
import { createReadQueriesRouter } from './modules/runtime/readQueriesRouter.js';
import {
  createAccountAuthRouter,
  createAccountCsrfMiddleware,
  createAccountSessionMiddleware,
  createPostgresAuthRepository,
} from './modules/auth/index.js';
import {
  CatalogPostgresRepository,
} from './modules/catalog/repository.js';
import { CatalogService } from './modules/catalog/service.js';
import { createCatalogRouter } from './modules/catalog/router.js';
import { createGarageRouter } from './modules/garage/garageRouter.js';
import {
  createMelhorEnvioFreightQuoteService,
  type FreightItemReference,
  type FreightProductRepository,
  type TrustedFreightProduct,
} from './modules/shipping/freightQuoteService.js';
import { createFreightQuoteRouter } from './modules/shipping/freightQuoteRouter.js';
 
export interface ServerAppDeps {
  pool: Pool;
  pixWebhookSecret?: string;
}
import { PostgresCartRepository } from './modules/carts/repository.js';
import { CartService } from './modules/carts/service.js';
import { createCartsRouter } from './modules/carts/router.js';

function resolveSecret(value: string | undefined, name: string, developmentFallback: string): string {
  const configured = value?.trim() || process.env[name]?.trim();
  if (process.env.NODE_ENV === 'production') {
    if (!configured || !hasStrongSecretEntropy(configured)) {
      throw new Error(`${name} precisa ter pelo menos 128 bits de entropia estimada em produção.`);
    }
    return configured;
  }
  return configured || developmentFallback;
}

function hasStrongSecretEntropy(secret: string): boolean {
  if (secret.length < 32) return false;
  const frequencies = new Map<string, number>();
  for (const character of secret) {
    frequencies.set(character, (frequencies.get(character) ?? 0) + 1);
  }
  const entropyPerCharacter = [...frequencies.values()].reduce((entropy, count) => {
    const probability = count / secret.length;
    return entropy - probability * Math.log2(probability);
  }, 0);
  return secret.length * entropyPerCharacter >= 128;
}

/**
 * Monta a aplicação Express completa conectando todos os módulos (US05a–US10) ao PostgreSQL.
 */
export function createApp({
  pool,
  pixWebhookSecret,
}: ServerAppDeps) {
  const resolvedPixWebhookSecret = resolveSecret(
    pixWebhookSecret,
    'PIX_WEBHOOK_SECRET',
    'cerrado-dev-pix-hmac-secret'
  );
  const app = express();
  app.set('trust proxy', 'uniquelocal');
  const logger = createJsonLogger();
  const authRepository = createPostgresAuthRepository(pool);

  app.use(
    express.json({
      verify: (req, _res, buf) => {
        (req as Request & { rawBody?: string }).rawBody = buf.toString('utf8');
      },
    })
  );
  app.use(attachRequestId);
  app.use(createAccountSessionMiddleware(authRepository));

  // Sessões locais com cookie HttpOnly; mutações autenticadas exigem CSRF.
  app.use('/api/auth', createAccountAuthRouter(authRepository, {
    production: process.env.NODE_ENV === 'production',
  }));
  const csrfMiddleware = createAccountCsrfMiddleware(authRepository);
  app.use((req: Request, res: Response, next: NextFunction) => {
    const authRequest = req as Parameters<typeof csrfMiddleware>[0];
    if (!authRequest.authSession) {
      next();
      return;
    }
    csrfMiddleware(authRequest, res, next);
  });

  const catalogRepository = new CatalogPostgresRepository(pool);
  const catalogService = new CatalogService(catalogRepository);
  app.use('/api/catalog', createCatalogRouter(catalogService));
  app.use('/api/garage', createGarageRouter(pool));
  const freightProductRepository: FreightProductRepository = {
    async getShippingProducts(items: FreightItemReference[]): Promise<TrustedFreightProduct[]> {
      const ids = [...new Set(items.map((item) => item.productId))];
      const result = await pool.query<{
        sku_id: string;
        shipping_width_cm: number | null;
        shipping_height_cm: number | null;
        shipping_length_cm: number | null;
        shipping_weight_kg: number | null;
        shipping_insurance_cents: number | null;
      }>(
        `SELECT sku_id, shipping_width_cm, shipping_height_cm, shipping_length_cm,
                shipping_weight_kg, shipping_insurance_cents
         FROM sku_inventory
         WHERE sku_id::text = ANY($1::text[])`,
        [ids]
      );
      return result.rows.flatMap((row) => {
        if (
          row.shipping_width_cm == null ||
          row.shipping_height_cm == null ||
          row.shipping_length_cm == null ||
          row.shipping_weight_kg == null
        ) return [];
        return [{
          productId: String(row.sku_id),
          widthCm: Number(row.shipping_width_cm),
          heightCm: Number(row.shipping_height_cm),
          lengthCm: Number(row.shipping_length_cm),
          weightKg: Number(row.shipping_weight_kg),
          insuranceValue: Number(row.shipping_insurance_cents ?? 0) / 100,
        }];
      });
    },
  };
  const freightService = createMelhorEnvioFreightQuoteService(freightProductRepository);
  app.use('/api/shipping', createFreightQuoteRouter(freightService));
  app.use(createReadQueriesRouter(pool));

  // US05a + US05b: Checkout e reserva atômica com optimistic locking
  const stockRepo = new CheckoutStockRepository();
  const stockService = new CheckoutStockService(pool, stockRepo, (p) => logger.info(p));
  const ordersCheckoutRepository = createPostgresOrdersCheckoutRepository(pool);
  app.use(
    '/api/checkout',
    createCheckoutRouter(stockService, {
      ordersCheckoutRepository,
      logger,
    })
  );

  // US06a: Pagamentos Pix (HMAC + idempotência) e Cartão
  const paymentsRepo = new CheckoutPaymentsRepository(pool);
  const paymentsService = new CheckoutPaymentsService(paymentsRepo, resolvedPixWebhookSecret, {
    info: (msg, meta) => logger.info({ event_type: msg, ...(meta ?? {}) }),
    warn: (msg, meta) => logger.warn({ event_type: msg, ...(meta ?? {}) }),
  });
  app.use('/api/payments', createPaymentsRouter(paymentsService));

  // US06b: Retirada e pagamento no balcão (RN-01)
  const pickupRepo = createPostgresPickupRepository(pool);
  app.use('/orders', createPickupRouter(pickupRepo, logger));

  // US07: Job agendado e endpoint admin de expiração de reservas
  const expirationRepo = createPostgresExpirationRepository(pool);
  app.use('/jobs', createExpirationJobsRouter(expirationRepo, logger));

  // US08: Cancelamento e estorno (Mercado Pago quando configurado)
  const cancellationRepo = createPostgresCancellationRepository(pool);
  const defaultRefundGateway = createMercadoPagoRefundGateway(pool);
  app.use(
    createOrderCancellationRouter({
      repo: cancellationRepo,
      gateway: defaultRefundGateway,
      logger,
      pool,
    })
  );

  // US09 + US10: Logística reversa, conferência física e vale-troca
  const returnsRepo = createPostgresReturnsRepository(pool);
  app.use(createReturnsRouter({ repo: returnsRepo, logger }));

  const inspectionRepo = createPostgresInspectionRepository(pool);
  app.use(createInspectionRouter({ repo: inspectionRepo, logger }));

  const cartRepository = new PostgresCartRepository(pool);
  const cartService = new CartService(cartRepository);
  app.use('/api/carts', createCartsRouter(cartService));

  // Tratamento global de erros
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const requestId = resolveRequestId(req as Request & { requestId?: string });
    logger.error?.({
      request_id: requestId,
      event_type: 'HTTP_UNHANDLED_ERROR',
      message: err instanceof Error ? err.message : 'Erro interno inesperado',
    });
    res.status(500).json({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Erro interno no servidor.',
      request_id: requestId,
    });
  });
  return { app, logger, expirationRepo };
}



/**
 * Inicia o servidor HTTP Express, aplica migrações e agenda o job US07.
 */
export async function startServer(port = Number(process.env.PORT || 3001)): Promise<void> {
  loadEnvFileIfExists();
  const resolvedPort = Number(process.env.PORT || port);
  const pool = createDbPool();
  const { app, logger, expirationRepo } = createApp({ pool });

  try {
    await runMigrations(pool);
    logger.info({ event_type: 'DATABASE_READY' });
  } catch (err) {
    logger.error?.({
      event_type: 'DATABASE_STARTUP_FAILED',
      message: err instanceof Error ? err.message : String(err),
    });
    await pool.end();
    throw err;
  }

  const scheduler = scheduleReservationExpirationJob(expirationRepo, logger, {
    intervalMs: 60_000,
  });
  const refundGateway = createMercadoPagoRefundGateway(pool);
  const refundWorker = createRefundOutboxWorker(pool, refundGateway, logger, {
    intervalMs: 15_000,
  });

  const server = app.listen(resolvedPort, () => {
    logger.info({ event_type: 'API_SERVER_LISTENING', port: resolvedPort });
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ event_type: 'SERVER_SHUTDOWN_STARTED', signal });

    try {
      scheduler.stop();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      const drainResult = await refundWorker.drain(10_000);
      if (drainResult.timedOut) {
        logger.warn({ event_type: 'SERVER_SHUTDOWN_WORKER_TIMEOUT', signal });
      }
      await pool.end();
      logger.info({ event_type: 'SERVER_SHUTDOWN_COMPLETED', signal });
    } catch (err) {
      logger.error?.({
        event_type: 'SERVER_SHUTDOWN_FAILED',
        signal,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  };
  process.on('SIGINT', () => { void shutdown('SIGINT'); });
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
}
 
