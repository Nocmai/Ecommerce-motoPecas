import type { Pool } from 'pg';
import {
  RefundGatewayUnavailableError,
  type RefundGateway,
} from './cancelOrderService.js';

export interface MercadoPagoRefundConfig {
  accessToken?: string;
  apiBaseUrl?: string;
  fetcher?: (url: string, init?: RequestInit) => Promise<Response>;
}

const MERCADO_PAGO_REQUEST_TIMEOUT_MS = 10_000;

/**
 * Gateway de estorno real via API do Mercado Pago (POST /v1/payments/{id}/refunds).
 * Caso MP_ACCESS_TOKEN ou o identificador externo do pagamento não estejam disponíveis,
 * lança RefundGatewayUnavailableError para manter o pedido elegível à baixa manual.
 */
export function createMercadoPagoRefundGateway(
  pool: Pool,
  config: MercadoPagoRefundConfig = {}
): RefundGateway {
  const apiBaseUrl = config.apiBaseUrl ?? 'https://api.mercadopago.com';
  const fetcher = config.fetcher ?? globalThis.fetch;

  return {
    async getRefundStatus({ orderId, reference, paymentIntentId }) {
      const accessToken = (config.accessToken ?? process.env.MP_ACCESS_TOKEN)?.trim();
      if (!accessToken) {
        return { status: 'UNKNOWN', reference: reference ?? null };
      }
      const intentResult = await pool.query<{ provider_payment_id: string | null }>(
        `SELECT provider_payment_id
         FROM payment_intents
         WHERE CASE
                 WHEN $1::uuid IS NULL THEN order_id = $2::uuid AND status = 'PAID'
                 ELSE payment_intent_id = $1::uuid
               END
         ORDER BY paid_at ASC NULLS LAST, created_at ASC
         LIMIT 1`,
        [paymentIntentId ?? null, orderId]
      );
      const providerPaymentId = intentResult.rows[0]?.provider_payment_id;
      if (!providerPaymentId) {
        return { status: 'UNKNOWN', reference: reference ?? null };
      }
      const response = await fetcher(
        `${apiBaseUrl}/v1/payments/${encodeURIComponent(providerPaymentId)}/refunds`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
          signal: AbortSignal.timeout(MERCADO_PAGO_REQUEST_TIMEOUT_MS),
        }
      );
      if (!response.ok) {
        return { status: 'UNKNOWN', reference: reference ?? null };
      }
      const refunds = (await response.json()) as Array<{ id?: string|number; status?: string }> | { results?: Array<{id?: string|number;status?:string}> };
      const list = Array.isArray(refunds) ? refunds : refunds.results ?? [];
      const matching = reference
        ? list.find((refund) => refund.id !== undefined && String(refund.id) === reference)
        : list[list.length - 1];
      if (!matching) {
        return { status: 'UNKNOWN', reference: reference ?? null };
      }
      const confirmed = ['approved', 'refunded', 'succeeded'].includes(String(matching.status).toLowerCase());
      const rejected = ['cancelled', 'canceled', 'rejected', 'failed'].includes(String(matching.status).toLowerCase());
      return {
        status: confirmed ? 'REFUNDED' : rejected ? 'REJECTED' : 'PENDING',
        reference: matching.id !== undefined ? String(matching.id) : reference ?? null,
      };
    },
    async refundOrder({ orderId, amountCents, paymentIntentId }) {
      const accessToken = (config.accessToken ?? process.env.MP_ACCESS_TOKEN)?.trim();
      if (!accessToken || !fetcher) {
        throw new RefundGatewayUnavailableError();
      }

      const intentResult = await pool.query<{
        payment_intent_id: string;
        provider_payment_id: string | null;
      }>(
        `SELECT payment_intent_id, provider_payment_id
         FROM payment_intents
         WHERE CASE
                 WHEN $1::uuid IS NULL THEN order_id = $2::uuid AND status = 'PAID'
                 ELSE payment_intent_id = $1::uuid
               END
         ORDER BY paid_at ASC NULLS LAST, created_at ASC
         LIMIT 1`,
        [paymentIntentId ?? null, orderId]
      );

      const intentRow = intentResult.rows[0];
      if (!intentRow) {
        throw new RefundGatewayUnavailableError();
      }

      let providerPaymentId = intentRow.provider_payment_id;
      if (!providerPaymentId) {
        const searchRes = await fetcher(
          `${apiBaseUrl}/v1/payments/search?external_reference=${encodeURIComponent(intentRow.payment_intent_id)}`,
          {
            headers: {
              Authorization: `Bearer ${accessToken}`,
            },
            signal: AbortSignal.timeout(MERCADO_PAGO_REQUEST_TIMEOUT_MS),
          }
        );
        if (searchRes.ok) {
          const searchData = (await searchRes.json()) as {
            results?: Array<{ id?: string | number }>;
          };
          const firstId = searchData.results?.[0]?.id;
          if (firstId !== undefined && firstId !== null) {
            providerPaymentId = String(firstId);
          }
        }
      }

      if (!providerPaymentId) {
        throw new RefundGatewayUnavailableError();
      }

      const refundRes = await fetcher(
        `${apiBaseUrl}/v1/payments/${encodeURIComponent(providerPaymentId)}/refunds`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
            'X-Idempotency-Key': paymentIntentId
              ? `refund-${paymentIntentId}`
              : `refund-${orderId}`,
          },
          signal: AbortSignal.timeout(MERCADO_PAGO_REQUEST_TIMEOUT_MS),
          body: JSON.stringify({
            amount: Number((amountCents / 100).toFixed(2)),
          }),
        }
      );

      if (!refundRes.ok) {
        throw new RefundGatewayUnavailableError();
      }

      const refundBody = (await refundRes.json()) as {
        id?: string | number;
        status?: string;
      };
      const reference =
        refundBody.id !== undefined && refundBody.id !== null
          ? String(refundBody.id)
          : `mp-refund-${providerPaymentId}`;

      return {
        status: refundBody.status === 'approved'
          ? 'REFUNDED'
          : ['cancelled', 'canceled', 'rejected', 'failed'].includes(String(refundBody.status).toLowerCase())
            ? 'REJECTED'
            : 'PENDING',
        reference,
      };
    },
  };
}
