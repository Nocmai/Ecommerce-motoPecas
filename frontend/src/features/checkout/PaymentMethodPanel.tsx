import React, { useRef, useState } from 'react';
import { ApiClientError } from '@/services/apiClient';
import { isOutOfStockError } from './stockError';

export type FulfillmentMode = 'FRETE_NACIONAL' | 'MOTOBOY' | 'BALCAO';

export interface PaymentIntentResponse {
  paymentIntentId: string;
  method: 'PIX' | 'CARD_INSTALLMENT';
  amountCents: number;
  status: string;
  installments: number;
  pixExpirationMinutes?: number;
  pixCopyPaste?: string;
  pixQrCodeBase64?: string;
  pixTicketUrl?: string;
  requestId: string;
}

interface MercadoPagoSdkInstance {
  createCardToken(params: {
    cardNumber: string;
    cardholderName: string;
    cardExpirationMonth: string;
    cardExpirationYear: string;
    securityCode: string;
    identificationType: string;
    identificationNumber: string;
  }): Promise<{ id?: string }>;
  getPaymentMethods(params: { bin: string }): Promise<{ results?: Array<{ id?: string }> }>;
}

declare global {
  interface Window {
    MercadoPago?: new (publicKey: string, options?: { locale?: string }) => MercadoPagoSdkInstance;
  }
}

let mpScriptPromise: Promise<void> | null = null;

function loadMercadoPagoSdk(): Promise<void> {
  if (typeof window === 'undefined') return Promise.reject(new Error('SDK indisponível fora do navegador.'));
  if (window.MercadoPago) return Promise.resolve();
  if (!mpScriptPromise) {
    mpScriptPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://sdk.mercadopago.com/js/v2';
      script.async = true;
      script.onload = () => resolve();
      script.onerror = () => reject(new Error('Falha ao carregar o SDK do Mercado Pago.'));
      document.head.appendChild(script);
    });
  }
  return mpScriptPromise;
}

interface PaymentMethodPanelProps {
  orderId: string;
  amountCents: number;
  fulfillmentMode?: FulfillmentMode;
  onCreateIntent: (payload: {
    orderId: string;
    method: 'PIX' | 'CARD_INSTALLMENT';
    installments?: number;
    cardToken?: string;
    paymentMethodId?: string;
    payerEmail?: string;
  }) => Promise<PaymentIntentResponse>;
  onOutOfStock?: () => Promise<void>;
  onSelectPickupPayment: (orderId: string) => Promise<void>;
  onOrderCompleted: (orderId: string) => Promise<void>;
}

type UiState = 'idle' | 'loading' | 'empty' | 'error' | 'success';
type SelectedMethod = 'PIX' | 'CARD_INSTALLMENT' | 'PICKUP';

interface NormalizedError {
  status?: number;
  code: string;
  message: string;
  requestId?: string;
}

function normalizePaymentError(err: unknown): NormalizedError {
  if (err instanceof ApiClientError) {
    return {
      status: err.status,
      code: isOutOfStockError({ code: err.code }) ? 'OUT_OF_STOCK' : err.code,
      message: err.message,
      requestId: err.requestId,
    };
  }

  const fallback = err as {
    status?: number;
    code?: string;
    error?: string;
    message?: string;
    requestId?: string;
    request_id?: string;
  };

  const status = fallback?.status;
  const rawCode = fallback?.code ?? fallback?.error;
  const code = isOutOfStockError({ code: rawCode })
    ? 'OUT_OF_STOCK'
    : rawCode ?? 'PAYMENT_ERROR';

  return {
    status,
    code,
    message:
      fallback?.message ??
      (err instanceof Error ? err.message : 'Falha ao processar pagamento.'),
    requestId: fallback?.requestId ?? fallback?.request_id,
  };
}

/**
 * Painel de seleção de pagamento no checkout (US06a + guarda RN-01 + 409 OUT_OF_STOCK),
 * alinhado aos tokens do Design System Cerrado MotoPeças.
 */
export const PaymentMethodPanel: React.FC<PaymentMethodPanelProps> = ({
  orderId,
  amountCents,
  fulfillmentMode,
  onCreateIntent,
  onOutOfStock,
  onSelectPickupPayment,
  onOrderCompleted,
}) => {
  const [method, setMethod] = useState<SelectedMethod>('PIX');
  const [installments, setInstallments] = useState<number>(3);
  const [uiState, setUiState] = useState<UiState>('idle');
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [errorRequestId, setErrorRequestId] = useState<string | null>(null);
  const [intent, setIntent] = useState<PaymentIntentResponse | null>(null);
  const [availabilityUnknown, setAvailabilityUnknown] = useState(false);
  const [cardNumber, setCardNumber] = useState('');
  const [cardholderName, setCardholderName] = useState('');
  const [cardExpiry, setCardExpiry] = useState('');
  const [securityCode, setSecurityCode] = useState('');
  const [identificationNumber, setIdentificationNumber] = useState('');
  const [payerEmail, setPayerEmail] = useState('');
  const [pixCopied, setPixCopied] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const isSubmittingRef = useRef(false);

  const mpPublicKey = import.meta.env.VITE_MP_PUBLIC_KEY?.trim() ?? '';

  if (!orderId || amountCents <= 0) {
    return (
      <section
        aria-label="Pagamento vazio"
        data-state="empty"
        className="bg-surface border border-outline-variant rounded-md p-xl text-on-surface flex flex-col gap-xs"
      >
        <h2 className="font-title text-title-lg">Pagamento do Pedido</h2>
        <p className="font-body text-body-md text-on-surface-variant">
          Nenhum pedido válido selecionado para pagamento.
        </p>
      </section>
    );
  }

  const isPickupAllowed = fulfillmentMode === 'BALCAO';

  async function handleRetryRevalidation() {
    try {
      if (!onOutOfStock) throw new Error('Revalidação de estoque não está disponível.');
      await onOutOfStock();
      setAvailabilityUnknown(false);
      setErrorCode(null);
      setErrorMsg(null);
      setUiState('idle');
    } catch {
      setAvailabilityUnknown(true);
      setErrorCode('STOCK_REVALIDATION_UNAVAILABLE');
      setErrorMsg(
        'Não foi possível confirmar a disponibilidade do estoque no momento. Tente novamente em instantes.'
      );
      setUiState('error');
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (isSubmittingRef.current || uiState === 'success') return;
    isSubmittingRef.current = true;
    setIsSubmitting(true);
    setUiState('loading');
    setErrorCode(null);
    setErrorMsg(null);
    setErrorRequestId(null);

    try {
      if (method === 'PICKUP') {
        if (!isPickupAllowed) {
          setErrorCode('PICKUP_PAYMENT_NOT_ALLOWED');
          setErrorMsg(
            'Pagamento na retirada é permitido apenas para pedidos com modalidade BALCAO.'
          );
          setUiState('error');
          return;
        }

        await onSelectPickupPayment(orderId);
        await onOrderCompleted(orderId);
        return;
      }

      let cardPayload:
        | { cardToken: string; paymentMethodId: string; payerEmail: string }
        | undefined;

      if (method === 'CARD_INSTALLMENT') {
        if (!mpPublicKey) {
          setErrorCode('MP_PUBLIC_KEY_MISSING');
          setErrorMsg(
            'Chave pública do Mercado Pago (VITE_MP_PUBLIC_KEY) não configurada no frontend.'
          );
          setUiState('error');
          return;
        }
        const digits = cardNumber.replace(/\D/g, '');
        const [expMonth = '', expYearRaw = ''] = cardExpiry.split('/').map((s) => s.trim());
        const expYear = expYearRaw.length === 2 ? `20${expYearRaw}` : expYearRaw;
        const cpfDigits = identificationNumber.replace(/\D/g, '');
        if (digits.length < 13 || !expMonth || !expYear || !securityCode.trim() || !cardholderName.trim() || cpfDigits.length < 11 || !payerEmail.trim()) {
          setErrorCode('PAYMENT_VALIDATION_ERROR');
          setErrorMsg('Preencha todos os dados do cartão, CPF do titular e e-mail do pagador.');
          setUiState('error');
          return;
        }

        await loadMercadoPagoSdk();
        if (!window.MercadoPago) {
          throw new Error('SDK do Mercado Pago indisponível após carregamento.');
        }
        const mp = new window.MercadoPago(mpPublicKey, { locale: 'pt-BR' });
        const [tokenRes, methodRes] = await Promise.all([
          mp.createCardToken({
            cardNumber: digits,
            cardholderName: cardholderName.trim(),
            cardExpirationMonth: expMonth.padStart(2, '0'),
            cardExpirationYear: expYear,
            securityCode: securityCode.trim(),
            identificationType: 'CPF',
            identificationNumber: cpfDigits,
          }),
          mp.getPaymentMethods({ bin: digits.slice(0, 6) }),
        ]);

        if (!tokenRes.id) {
          throw new Error('Não foi possível tokenizar o cartão no Mercado Pago.');
        }

        cardPayload = {
          cardToken: tokenRes.id,
          paymentMethodId: methodRes.results?.[0]?.id ?? 'visa',
          payerEmail: payerEmail.trim(),
        };
      }

      const created = await onCreateIntent({
        orderId,
        method,
        installments: method === 'CARD_INSTALLMENT' ? installments : 1,
        ...(cardPayload ?? (payerEmail.trim() ? { payerEmail: payerEmail.trim() } : {})),
      });
      setAvailabilityUnknown(false);
      if (created.status === 'PAID') {
        await onOrderCompleted(orderId);
        return;
      }
      setIntent(created);
      setUiState('success');
    } catch (err) {
      const normalized = normalizePaymentError(err);
      setErrorCode(normalized.code);
      setErrorRequestId(normalized.requestId ?? null);

      if (normalized.code === 'OUT_OF_STOCK') {
        try {
          if (!onOutOfStock) throw new Error('Revalidação de estoque não está disponível.');
          await onOutOfStock();
          setAvailabilityUnknown(false);
          setErrorMsg('O estoque mudou. O carrinho foi revalidado; confira os itens antes de tentar novamente.');
        } catch {
          setAvailabilityUnknown(true);
          setErrorCode('STOCK_REVALIDATION_UNAVAILABLE');
          setErrorMsg(
            'Não foi possível confirmar a disponibilidade do estoque no momento. Tente novamente em instantes.'
          );
        }
      } else if (normalized.code === 'PICKUP_PAYMENT_NOT_ALLOWED') {
        setErrorMsg(
          'Pagamento na retirada é permitido apenas para pedidos com modalidade BALCAO.'
        );
      } else {
        setErrorMsg(normalized.message);
      }

      setUiState('error');
    } finally {
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  }

  return (
    <section
      aria-label="Pagamento do pedido"
      data-state={uiState}
      className="bg-surface border border-outline-variant rounded-md p-xl text-on-surface flex flex-col gap-lg"
    >
      <div className="flex items-center justify-between gap-sm">
        <h2 className="font-title text-title-lg">Pagamento do Pedido</h2>
        <span className="rounded bg-secondary-container px-sm py-xs font-mono text-mono-sm tabular-nums text-on-secondary-container">
          R$ {((intent?.amountCents ?? amountCents) / 100).toFixed(2).replace('.', ',')}
        </span>
      </div>

      <form onSubmit={handleSubmit} className="flex flex-col gap-md">
        <label className="flex flex-col gap-xs">
          <span className="font-label text-label-lg text-on-surface">Forma de pagamento</span>
          <select
            value={method}
            disabled={uiState === 'loading'}
            onChange={(e) => setMethod(e.target.value as SelectedMethod)}
            className="min-h-[44px] w-full rounded border border-outline-variant bg-surface px-md text-body-md text-on-surface focus:border-primary focus:ring-1 focus:ring-primary"
          >
            <option value="PIX">Pix (expira em 30 min)</option>
            <option value="CARD_INSTALLMENT">Cartão de crédito parcelado</option>
            {fulfillmentMode && (
              <option value="PICKUP">
                Pagamento na retirada{' '}
                {isPickupAllowed ? '(Balcão)' : '(indisponível para esta modalidade)'}
              </option>
            )}
          </select>
        </label>

        {method === 'CARD_INSTALLMENT' && (
          <>
            {!mpPublicKey && (
              <p role="alert" className="rounded border border-warning bg-warning-container p-sm text-body-sm text-on-warning-container">
                Configure <code>VITE_MP_PUBLIC_KEY</code> no <code>frontend/.env</code> para habilitar a tokenização via MercadoPago.js.
              </p>
            )}
            <label className="flex flex-col gap-xs">
              <span className="font-label text-label-lg text-on-surface">Número do cartão</span>
              <input
                type="text"
                inputMode="numeric"
                autoComplete="cc-number"
                value={cardNumber}
                onChange={(event) => setCardNumber(event.target.value)}
                placeholder="0000 0000 0000 0000"
                className="min-h-[44px] w-full rounded border border-outline-variant bg-surface px-md"
              />
            </label>
            <div className="grid grid-cols-2 gap-sm">
              <label className="flex flex-col gap-xs">
                <span className="font-label text-label-lg text-on-surface">Validade (MM/AA)</span>
                <input
                  type="text"
                  autoComplete="cc-exp"
                  value={cardExpiry}
                  onChange={(event) => setCardExpiry(event.target.value)}
                  placeholder="12/28"
                  className="min-h-[44px] w-full rounded border border-outline-variant bg-surface px-md"
                />
              </label>
              <label className="flex flex-col gap-xs">
                <span className="font-label text-label-lg text-on-surface">CVV</span>
                <input
                  type="password"
                  inputMode="numeric"
                  autoComplete="cc-csc"
                  value={securityCode}
                  onChange={(event) => setSecurityCode(event.target.value)}
                  placeholder="123"
                  className="min-h-[44px] w-full rounded border border-outline-variant bg-surface px-md"
                />
              </label>
            </div>
            <label className="flex flex-col gap-xs">
              <span className="font-label text-label-lg text-on-surface">Nome impresso no cartão</span>
              <input
                type="text"
                autoComplete="cc-name"
                value={cardholderName}
                onChange={(event) => setCardholderName(event.target.value)}
                className="min-h-[44px] w-full rounded border border-outline-variant bg-surface px-md"
              />
            </label>
            <label className="flex flex-col gap-xs">
              <span className="font-label text-label-lg text-on-surface">CPF do titular</span>
              <input
                type="text"
                inputMode="numeric"
                value={identificationNumber}
                onChange={(event) => setIdentificationNumber(event.target.value)}
                placeholder="000.000.000-00"
                className="min-h-[44px] w-full rounded border border-outline-variant bg-surface px-md"
              />
            </label>
            <label className="flex flex-col gap-xs">
              <span className="font-label text-label-lg text-on-surface">E-mail do pagador</span>
              <input
                type="email"
                value={payerEmail}
                onChange={(event) => setPayerEmail(event.target.value)}
                className="min-h-[44px] w-full rounded border border-outline-variant bg-surface px-md"
              />
            </label>
            <label className="flex flex-col gap-xs">
              <span className="font-label text-label-lg text-on-surface">Parcelas</span>
              <select
                value={installments}
                disabled={uiState === 'loading'}
                onChange={(e) => setInstallments(Number(e.target.value))}
                className="min-h-[44px] w-full rounded border border-outline-variant bg-surface px-md text-body-md text-on-surface focus:border-primary focus:ring-1 focus:ring-primary"
              >
                {[1, 2, 3, 4, 5, 6, 9, 12].map((n) => (
                  <option key={n} value={n}>
                    {n}x {n <= 6 ? 'sem juros' : 'com juros'}
                  </option>
                ))}
              </select>
            </label>
          </>
        )}

        <button
          type="submit"
          disabled={isSubmitting || uiState === 'success' || availabilityUnknown}
          className="min-h-[48px] w-full rounded bg-primary px-xl font-label text-label-lg text-on-primary hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {uiState === 'loading' ? 'Processando...' : 'Confirmar pagamento'}
        </button>
      </form>

      {uiState === 'loading' && (
        <div className="flex flex-col gap-sm" role="status" aria-live="polite">
          <div className="h-4 w-2/3 animate-pulse rounded bg-surface-container-high" />
          <p className="font-body text-label-sm text-on-surface-variant">
            Processando solicitação de pagamento...
          </p>
        </div>
      )}

      {uiState === 'error' && errorMsg && (
        <div
          role="alert"
          data-error-code={errorCode ?? undefined}
          className="rounded-md border border-error bg-error-container p-lg text-on-error-container flex flex-col gap-xs"
        >
          {errorCode && <p className="font-mono text-mono-sm font-semibold">{errorCode}</p>}
          <p className="font-body text-body-md">{errorMsg}</p>
          {errorRequestId && (
            <p className="font-mono text-mono-sm opacity-80">req: {errorRequestId}</p>
          )}
          {errorCode === 'OUT_OF_STOCK' && onOutOfStock && (
            <button
              type="button"
              onClick={() => void handleRetryRevalidation()}
              className="mt-xs min-h-[44px] w-fit rounded bg-error px-lg font-label text-label-lg text-on-error"
            >
              Revisar carrinho
            </button>
          )}
          {availabilityUnknown && (
            <button
              type="button"
              onClick={() => void handleRetryRevalidation()}
              className="mt-xs min-h-[44px] w-fit rounded bg-error px-lg font-label text-label-lg text-on-error"
            >
              Tentar novamente
            </button>
          )}
        </div>
      )}

      {uiState === 'success' && intent && (
        <div
          role="status"
          className="rounded-md border border-success bg-success-container p-lg text-on-success-container font-body text-body-md flex flex-col gap-sm"
        >
          <p>
            Intenção #{intent.paymentIntentId} ({intent.method}) — status: {intent.status}
          </p>
          {intent.pixQrCodeBase64 && (
            <img
              src={`data:image/png;base64,${intent.pixQrCodeBase64}`}
              alt="QR Code Pix"
              className="h-44 w-44 rounded border border-outline-variant bg-surface p-xs"
            />
          )}
          {intent.pixCopyPaste && (
            <div className="flex flex-col gap-xs">
              <label className="font-label text-label-sm">Código Pix (copia e cola)</label>
              <div className="flex gap-sm">
                <input
                  type="text"
                  readOnly
                  value={intent.pixCopyPaste}
                  className="min-h-[40px] flex-1 rounded border border-outline-variant bg-surface px-sm font-mono text-mono-sm text-on-surface"
                />
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard?.writeText(intent.pixCopyPaste ?? '').then(() => {
                      setPixCopied(true);
                      setTimeout(() => setPixCopied(false), 2500);
                    });
                  }}
                  className="min-h-[40px] rounded bg-primary px-md font-label text-label-sm text-on-primary"
                >
                  {pixCopied ? 'Copiado!' : 'Copiar código'}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

    </section>
  );
};
