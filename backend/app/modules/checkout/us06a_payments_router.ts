/** Rotas de criação de pagamento e recepção de webhooks dos provedores configurados. */
import crypto from 'crypto';
import { NextFunction, Request, Response, Router } from 'express';
import { z } from 'zod';
import {
  CheckoutPaymentsService,
  InvalidOrderTotalError,
  InvalidWebhookSignatureError,
  InvalidMercadoPagoWebhookError,
  MercadoPagoWebhookUnavailableError,
  PayableOrderNotFoundError,
  PaymentProviderUnavailableError,
  PaymentValidationError,
} from './us06a_payments_service';

export interface PaymentRequest extends Request {
  requestId?: string;
  rawBody?: string;
  user?: {
    id: string;
    role: 'cliente' | 'visitante' | 'atendente' | 'admin';
  };
}

const createIntentSchema = z.object({
  orderId: z.string().uuid(),
  method: z.enum(['PIX', 'CARD_INSTALLMENT']),
  installments: z.number().int().min(1).max(12).optional(),
  cardToken: z.string().trim().min(1).optional(),
  paymentMethodId: z.string().trim().min(1).optional(),
  payerEmail: z.string().email().optional(),
});

const pixWebhookSchema = z.object({
  eventId: z.string().min(4).max(128),
  paymentIntentId: z.string().uuid(),
});

function requirePaymentActor(req: PaymentRequest, res: Response, next: NextFunction): void {
  const role = req.user?.role;
  if (role && !['cliente', 'visitante'].includes(role)) {
    res.status(403).json({
      error: 'FORBIDDEN',
      message: 'Perfil sem permissão para iniciar pagamento.',
      requestId: req.requestId ?? req.header('x-request-id') ?? crypto.randomUUID(),
    });
    return;
  }
  next();
}

export function createPaymentsRouter(service: CheckoutPaymentsService): Router {
  const router = Router();

  router.post('/intents', requirePaymentActor, async (req: PaymentRequest, res: Response) => {
    const requestId = req.requestId ?? req.header('x-request-id') ?? crypto.randomUUID();
    const parsed = createIntentSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({
        error: 'VALIDATION_ERROR',
        details: parsed.error.flatten().fieldErrors,
        requestId,
      });
      return;
    }

    try {
      const intent = await service.createPaymentIntent({
        requestId,
        actorId: req.user?.id ?? 'guest',
        ...parsed.data,
      });
      res.status(201).json({ ...intent, requestId });
    } catch (err) {
      if (err instanceof PaymentValidationError) {
        res.status(422).json({ error: err.code, message: err.message, requestId });
        return;
      }
      if (
        err instanceof PayableOrderNotFoundError ||
        err instanceof InvalidOrderTotalError ||
        err instanceof PaymentProviderUnavailableError
      ) {
        res.status(err.httpStatus).json({ error: err.code, message: err.message, requestId });
        return;
      }
      res.status(500).json({ error: 'INTERNAL_SERVER_ERROR', requestId });
    }
  });

  router.post('/webhooks/pix', async (req: PaymentRequest, res: Response) => {
    const requestId = req.requestId ?? req.header('x-request-id') ?? crypto.randomUUID();
    const parsed = pixWebhookSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({
        error: 'VALIDATION_ERROR',
        details: parsed.error.flatten().fieldErrors,
        requestId,
      });
      return;
    }

    const rawBody = req.rawBody ?? JSON.stringify(req.body);
    const signature = req.header('x-signature-hmac-sha256');

    try {
      const result = await service.handlePixWebhook({
        requestId,
        rawBody,
        signature,
        eventId: parsed.data.eventId,
        paymentIntentId: parsed.data.paymentIntentId,
      });
      res.status(200).json({ ...result, requestId });
    } catch (err) {
      if (err instanceof InvalidWebhookSignatureError) {
        res.status(401).json({ error: err.code, message: err.message, requestId });
        return;
      }
      res.status(500).json({ error: 'INTERNAL_SERVER_ERROR', requestId });
    }
  });

  router.post('/webhooks/mercadopago', async (req: PaymentRequest, res: Response) => {
    const requestId = req.requestId ?? req.header('x-request-id') ?? crypto.randomUUID();
    const providerPaymentId =
      typeof req.body?.data?.id === 'string'
        ? req.body.data.id
        : typeof req.body?.id === 'string'
          ? req.body.id
          : '';
    if (!providerPaymentId) {
      res.status(422).json({
        error: 'VALIDATION_ERROR',
        message: 'O identificador do pagamento Mercado Pago é obrigatório.',
        requestId,
      });
      return;
    }

    try {
      const result = await service.handleMercadoPagoWebhook({
        requestId,
        signature: req.header('x-signature'),
        providerPaymentId,
      });
      res.status(200).json({ ...result, requestId });
    } catch (err) {
      if (
        err instanceof InvalidMercadoPagoWebhookError ||
        err instanceof MercadoPagoWebhookUnavailableError ||
        err instanceof PaymentProviderUnavailableError
      ) {
        res.status(err.httpStatus).json({ error: err.code, message: err.message, requestId });
        return;
      }
      res.status(500).json({ error: 'INTERNAL_SERVER_ERROR', requestId });
    }
  });

  return router;
}
