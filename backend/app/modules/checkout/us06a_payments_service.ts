/** Valida pedidos, integra provedores de pagamento e verifica assinaturas de webhook. */
import crypto from 'crypto';
import { CheckoutPaymentsRepository } from './us06a_payments_repository';

const MERCADO_PAGO_REQUEST_TIMEOUT_MS = 10_000;

export class InvalidWebhookSignatureError extends Error {
  readonly code = 'INVALID_HMAC_SIGNATURE';
  constructor() {
    super('Assinatura HMAC do webhook Pix inválida.');
  }
}

export class PaymentValidationError extends Error {
  readonly code = 'PAYMENT_VALIDATION_ERROR';
  constructor(message: string) {
    super(message);
  }
}

export class PaymentProviderUnavailableError extends Error {
  readonly code = 'PAYMENT_PROVIDER_UNAVAILABLE';
  readonly httpStatus = 503;

  constructor() {
    super('Pagamento com cartão indisponível: provedor não configurado.');
  }
}

export class InvalidMercadoPagoWebhookError extends Error {
  readonly code = 'INVALID_MERCADO_PAGO_WEBHOOK';
  readonly httpStatus = 401;

  constructor() {
    super('Assinatura do webhook Mercado Pago inválida.');
  }
}

export class MercadoPagoWebhookUnavailableError extends Error {
  readonly code = 'MERCADO_PAGO_WEBHOOK_UNAVAILABLE';
  readonly httpStatus = 503;

  constructor() {
    super('Validação do webhook Mercado Pago indisponível: configuração ausente.');
  }
}

export interface MercadoPagoConfig {
  accessToken?: string;
  webhookSecret?: string;
  apiBaseUrl?: string;
  fetcher?: (url: string, init?: RequestInit) => Promise<Response>;
}

export class PayableOrderNotFoundError extends Error {
  readonly code = 'PAYABLE_ORDER_NOT_FOUND';
  readonly httpStatus = 404;

  constructor() {
    super('Pedido não encontrado ou não pertence ao usuário autenticado.');
  }
}

export class InvalidOrderTotalError extends Error {
  readonly code = 'INVALID_ORDER_TOTAL';
  readonly httpStatus = 409;

  constructor() {
    super('O pedido não possui um valor válido para pagamento.');
  }
}

export interface CheckoutLogger {
  info: (msg: string, meta?: Record<string, unknown>) => void;
  warn: (msg: string, meta?: Record<string, unknown>) => void;
}

export class CheckoutPaymentsService {
  private readonly mercadoPago: Required<Pick<MercadoPagoConfig, 'apiBaseUrl'>> & MercadoPagoConfig;

  constructor(
    private readonly repo: CheckoutPaymentsRepository,
    private readonly webhookSecret: string,
    private readonly logger: CheckoutLogger,
    mercadoPago: MercadoPagoConfig = {}
  ) {
    this.mercadoPago = {
      accessToken: mercadoPago.accessToken ?? process.env.MP_ACCESS_TOKEN,
      webhookSecret: mercadoPago.webhookSecret ?? process.env.MP_WEBHOOK_SECRET,
      apiBaseUrl: mercadoPago.apiBaseUrl ?? 'https://api.mercadopago.com',
      fetcher: mercadoPago.fetcher ?? globalThis.fetch,
    };
  }

  verifyHmacSignature(rawBody: string, signatureHeader: string | undefined): boolean {
    if (!signatureHeader) return false;
    const expected = crypto
      .createHmac('sha256', this.webhookSecret)
      .update(rawBody)
      .digest('hex');

    const providedBuf = Buffer.from(signatureHeader, 'utf8');
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (providedBuf.length !== expectedBuf.length) return false;
    return crypto.timingSafeEqual(providedBuf, expectedBuf);
  }

  async createPaymentIntent(input: {
    requestId: string;
    orderId: string;
    method: 'PIX' | 'CARD_INSTALLMENT';
    actorId: string;
    installments?: number;
    cardToken?: string;
    paymentMethodId?: string;
    payerEmail?: string;
  }) {
    if (
      input.method === 'CARD_INSTALLMENT' &&
      ((input.installments ?? 1) < 1 || (input.installments ?? 1) > 12)
    ) {
      throw new PaymentValidationError('Parcelamento permitido entre 1x e 12x.');
    }

    const order = await this.repo.findPayableOrder(input.orderId, input.actorId);
    if (!order) {
      throw new PayableOrderNotFoundError();
    }
    if (!Number.isSafeInteger(order.amountCents) || order.amountCents <= 0) {
      throw new InvalidOrderTotalError();
    }

    if (input.method === 'CARD_INSTALLMENT') {
      if (!this.mercadoPago.accessToken || !this.mercadoPago.fetcher) {
        throw new PaymentProviderUnavailableError();
      }
      if (!input.cardToken?.trim() || !input.paymentMethodId?.trim() || !input.payerEmail?.trim()) {
        throw new PaymentValidationError(
          'Informe o token seguro do cartão, o meio de pagamento e o e-mail do pagador.'
        );
      }

      const intent = await this.repo.createIntent({
        orderId: input.orderId,
        method: 'CARD_INSTALLMENT',
        amountCents: order.amountCents,
        installments: input.installments ?? 1,
        expiresAt: null,
        status: 'PENDING',
        paidAt: null,
      });

      try {
        const response = await this.mercadoPago.fetcher(
          `${this.mercadoPago.apiBaseUrl}/v1/payments`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${this.mercadoPago.accessToken}`,
              'Content-Type': 'application/json',
              'X-Idempotency-Key': `payment-${input.method}-${input.orderId}`,
            },
            signal: AbortSignal.timeout(MERCADO_PAGO_REQUEST_TIMEOUT_MS),
            body: JSON.stringify({
              transaction_amount: order.amountCents / 100,
              token: input.cardToken,
              installments: input.installments ?? 1,
              payment_method_id: input.paymentMethodId,
              external_reference: intent.paymentIntentId,
              payer: { email: input.payerEmail },
            }),
          }
        );
        if (!response.ok) {
          throw new Error('MERCADO_PAGO_PAYMENT_REJECTED');
        }
        const providerPayment = (await response.json()) as {
          id?: string | number;
          status?: string;
        };
        const status =
          providerPayment.status === 'approved'
            ? 'PAID'
            : providerPayment.status === 'rejected' || providerPayment.status === 'cancelled'
              ? 'FAILED'
              : 'PENDING';
        const providerPaymentId =
          providerPayment.id !== undefined && providerPayment.id !== null
            ? String(providerPayment.id)
            : undefined;
        const updated = await this.repo.updateIntentStatus(
          intent.paymentIntentId,
          status,
          providerPaymentId
        );
        this.logger.info('mercadopago_payment_created', {
          requestId: input.requestId,
          orderId: input.orderId,
          paymentIntentId: intent.paymentIntentId,
          providerPaymentId,
          status,
        });
        return updated;
      } catch {
        await this.repo.updateIntentStatus(intent.paymentIntentId, 'FAILED');
        throw new PaymentProviderUnavailableError();
      }
    }

    const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    const intent = await this.repo.createIntent({
      orderId: input.orderId,
      method: 'PIX',
      amountCents: order.amountCents,
      installments: 1,
      expiresAt,
      status: 'PENDING',
      paidAt: null,
    });

    let pixCopyPaste: string | undefined;
    let pixQrCodeBase64: string | undefined;
    let pixTicketUrl: string | undefined;

    if (this.mercadoPago.accessToken && this.mercadoPago.fetcher) {
      try {
        const mpResponse = await this.mercadoPago.fetcher(
          `${this.mercadoPago.apiBaseUrl}/v1/payments`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${this.mercadoPago.accessToken}`,
              'Content-Type': 'application/json',
              'X-Idempotency-Key': `payment-${input.method}-${input.orderId}`,
            },
            signal: AbortSignal.timeout(MERCADO_PAGO_REQUEST_TIMEOUT_MS),
            body: JSON.stringify({
              transaction_amount: order.amountCents / 100,
              payment_method_id: 'pix',
              external_reference: intent.paymentIntentId,
              payer: {
                email: input.payerEmail?.trim() || 'pagador@cerradomotopecas.local',
              },
            }),
          }
        );
        if (mpResponse.ok) {
          const mpData = (await mpResponse.json()) as {
            id?: string | number;
            point_of_interaction?: {
              transaction_data?: {
                qr_code?: string;
                qr_code_base64?: string;
                ticket_url?: string;
              };
            };
          };
          const providerPaymentId =
            mpData.id !== undefined && mpData.id !== null ? String(mpData.id) : undefined;
          if (providerPaymentId) {
            await this.repo.updateIntentStatus(intent.paymentIntentId, 'PENDING', providerPaymentId);
          }
          const txData = mpData.point_of_interaction?.transaction_data;
          pixCopyPaste = txData?.qr_code;
          pixQrCodeBase64 = txData?.qr_code_base64;
          pixTicketUrl = txData?.ticket_url;
        }
      } catch {
        this.logger.warn('mercadopago_pix_generation_failed', {
          requestId: input.requestId,
          orderId: input.orderId,
          paymentIntentId: intent.paymentIntentId,
        });
      }
    }

    this.logger.info('pix_intent_created', {
      requestId: input.requestId,
      orderId: input.orderId,
      paymentIntentId: intent.paymentIntentId,
    });

    return {
      ...intent,
      pixExpirationMinutes: 30,
      pixCopyPaste,
      pixQrCodeBase64,
      pixTicketUrl,
    };
  }

  private verifyMercadoPagoSignature(
    providerPaymentId: string,
    requestId: string | undefined,
    signatureHeader: string | undefined
  ): boolean {
    if (!this.mercadoPago.webhookSecret || !requestId || !signatureHeader) return false;
    const fields = Object.fromEntries(
      signatureHeader.split(',').map((field) => {
        const [key, ...value] = field.trim().split('=');
        return [key, value.join('=')];
      })
    );
    if (!fields.ts || !fields.v1 || !/^[a-f\d]{64}$/i.test(fields.v1)) return false;

    const manifest = `id:${providerPaymentId.toLowerCase()};request-id:${requestId};ts:${fields.ts};`;
    const expected = crypto
      .createHmac('sha256', this.mercadoPago.webhookSecret)
      .update(manifest)
      .digest();
    const supplied = Buffer.from(fields.v1, 'hex');
    return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
  }

  async handleMercadoPagoWebhook(input: {
    requestId: string | undefined;
    signature: string | undefined;
    providerPaymentId: string;
  }) {
    if (!this.mercadoPago.webhookSecret || !this.mercadoPago.accessToken || !this.mercadoPago.fetcher) {
      throw new MercadoPagoWebhookUnavailableError();
    }
    if (
      !this.verifyMercadoPagoSignature(
        input.providerPaymentId,
        input.requestId,
        input.signature
      )
    ) {
      throw new InvalidMercadoPagoWebhookError();
    }

    const response = await this.mercadoPago.fetcher(
      `${this.mercadoPago.apiBaseUrl}/v1/payments/${encodeURIComponent(input.providerPaymentId)}`,
      {
        headers: { Authorization: `Bearer ${this.mercadoPago.accessToken}` },
        signal: AbortSignal.timeout(MERCADO_PAGO_REQUEST_TIMEOUT_MS),
      }
    );
    if (!response.ok) throw new PaymentProviderUnavailableError();

    const payment = (await response.json()) as {
      status?: string;
      external_reference?: string;
      transaction_amount?: number;
    };
    if (!payment.external_reference) throw new InvalidMercadoPagoWebhookError();
    const intent = await this.repo.findIntent(payment.external_reference);
    if (
      !intent ||
      !['CARD_INSTALLMENT', 'PIX'].includes(intent.method) ||
      payment.transaction_amount !== intent.amountCents / 100
    ) {
      throw new InvalidMercadoPagoWebhookError();
    }
    if (payment.status !== 'approved') {
      return { duplicate: false, status: payment.status === 'rejected' ? 'FAILED' : 'PENDING' };
    }

    const result = await this.repo.confirmPixWebhookIdempotent({
      eventId: `mp-payment-${input.providerPaymentId}`,
      paymentIntentId: payment.external_reference,
      payloadHash: crypto
        .createHash('sha256')
        .update(`${input.providerPaymentId}:${payment.status}`)
        .digest('hex'),
    });
    this.logger.info('mercadopago_webhook_processed', {
      requestId: input.requestId,
      paymentIntentId: payment.external_reference,
      duplicate: result.duplicate,
      status: result.status,
    });
    return result;
  }

  async handlePixWebhook(input: {
    requestId: string;
    rawBody: string;
    signature: string | undefined;
    eventId: string;
    paymentIntentId: string;
  }) {
    if (!this.verifyHmacSignature(input.rawBody, input.signature)) {
      this.logger.warn('pix_webhook_hmac_rejected', {
        requestId: input.requestId,
        eventId: input.eventId,
      });
      throw new InvalidWebhookSignatureError();
    }

    const payloadHash = crypto.createHash('sha256').update(input.rawBody).digest('hex');
    const result = await this.repo.confirmPixWebhookIdempotent({
      eventId: input.eventId,
      paymentIntentId: input.paymentIntentId,
      payloadHash,
    });

    this.logger.info('pix_webhook_processed', {
      requestId: input.requestId,
      eventId: input.eventId,
      duplicate: result.duplicate,
      status: result.status,
    });

    return result;
  }
}
