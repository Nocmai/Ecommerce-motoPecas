import React, { useState } from 'react';
import {
  cancelOrderRequest,
  type CancelOrderResponse,
  type CancellationApiError,
} from '../../services/orderCancellationApi';

type UiState = 'idle' | 'loading' | 'empty' | 'error' | 'success';

export interface CancelOrderPanelProps {
  orderId: string;
  isGuest?: boolean;
}

/**
 * Painel de cancelamento e estorno (US08) com suporte a OTP de visitante,
 * tratamento explícito de HTTP 409 (pedido já entregue -> direciona para US09)
 * e tokens do Design System Cerrado MotoPeças.
 */
export const CancelOrderPanel: React.FC<CancelOrderPanelProps> = ({
  orderId,
  isGuest = false,
}) => {
  const [state, setState] = useState<UiState>('idle');
  const [reason, setReason] = useState('Desistência antes do despacho');
  const [guestToken, setGuestToken] = useState('');
  const [guestOtp, setGuestOtp] = useState('');
  const [result, setResult] = useState<CancelOrderResponse | null>(null);
  const [error, setError] = useState<CancellationApiError | null>(null);

  async function handleSubmit(event: React.FormEvent): Promise<void> {
    event.preventDefault();

    if (isGuest && (!guestToken.trim() || !guestOtp.trim())) {
      setState('empty');
      return;
    }

    setState('loading');
    setError(null);

    const requestId = `req-us08-${Date.now()}`;

    try {
      const data = await cancelOrderRequest({
        orderId,
        requestId,
        reason,
        guestToken: isGuest ? guestToken.trim() : undefined,
        guestOtp: isGuest ? guestOtp.trim() : undefined,
      });
      setResult(data);
      setState('success');
    } catch (err) {
      const apiErr = err as CancellationApiError;
      setError({
        code: apiErr.code ?? 'UNKNOWN_ERROR',
        message: apiErr.message ?? 'Não foi possível cancelar o pedido.',
        status: apiErr.status ?? 500,
        requestId: apiErr.requestId ?? requestId,
      });
      setState('error');
    }
  }

  return (
    <section
      aria-label="Cancelar Pedido (US08)"
      data-testid="us08-cancel-panel"
      className="bg-surface border border-outline-variant rounded-md p-xl flex flex-col gap-lg"
    >
      <div className="flex flex-wrap items-center justify-between gap-sm">
        <h3 className="font-title text-title-lg text-on-surface">
          Cancelar Pedido <span className="font-mono text-mono-md">#{orderId}</span>
        </h3>
        <span className="px-sm py-xs rounded-sm bg-secondary-container text-on-secondary-container font-mono text-mono-sm">
          US08 · Estorno
        </span>
      </div>

      <form onSubmit={handleSubmit} className="flex flex-col gap-md">
        <label className="flex flex-col gap-xs">
          <span className="font-label text-label-lg text-on-surface">Motivo</span>
          <input
            type="text"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            disabled={state === 'loading'}
            className="min-h-[44px] px-md rounded border border-outline-variant bg-surface text-on-surface font-body text-body-md focus:border-primary focus:ring-1 focus:ring-primary"
          />
        </label>

        {isGuest && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-md">
            <label className="flex flex-col gap-xs">
              <span className="font-label text-label-lg text-on-surface">Token de visitante</span>
              <input
                type="text"
                value={guestToken}
                onChange={(e) => setGuestToken(e.target.value)}
                disabled={state === 'loading'}
                className="min-h-[44px] px-md rounded border border-outline-variant bg-surface text-on-surface font-mono text-mono-md focus:border-primary focus:ring-1 focus:ring-primary"
              />
            </label>
            <label className="flex flex-col gap-xs">
              <span className="font-label text-label-lg text-on-surface">Código OTP</span>
              <input
                type="text"
                value={guestOtp}
                onChange={(e) => setGuestOtp(e.target.value)}
                disabled={state === 'loading'}
                className="min-h-[44px] px-md rounded border border-outline-variant bg-surface text-on-surface font-mono text-mono-md tabular-nums focus:border-primary focus:ring-1 focus:ring-primary"
              />
            </label>
          </div>
        )}

        <button
          type="submit"
          disabled={state === 'loading'}
          className="min-h-[44px] px-lg rounded bg-surface border border-outline-variant text-on-surface font-label text-label-lg hover:bg-surface-container-low disabled:cursor-not-allowed disabled:opacity-50"
        >
          {state === 'loading' ? 'Cancelando...' : 'Confirmar Cancelamento'}
        </button>
      </form>

      {/* Estado 1: Loading */}
      {state === 'loading' && (
        <div
          role="status"
          data-state="loading"
          className="p-md rounded bg-surface-container-low border border-outline-variant font-body text-body-md text-on-surface-variant"
        >
          Validando permissão, processando estorno e devolvendo estoque...
        </div>
      )}

      {/* Estado 2: Empty */}
      {state === 'empty' && (
        <div
          role="status"
          data-state="empty"
          className="p-md rounded bg-warning-container border border-warning font-body text-body-md text-on-warning-container"
        >
          Informe o token e o código OTP do visitante para prosseguir.
        </div>
      )}

      {/* Estado 3: Error */}
      {state === 'error' && error && (
        <div
          role="alert"
          data-state="error"
          className="p-md rounded bg-error-container border border-error text-on-error-container flex flex-col gap-xs"
        >
          <p className="font-mono text-mono-sm font-semibold">{error.code}</p>
          <p className="font-body text-body-md">{error.message}</p>
          {error.status === 409 && error.code === 'ORDER_ALREADY_DELIVERED' && (
            <p className="font-body text-label-sm">
              Este pedido já foi entregue. Utilize o fluxo de troca/devolução (US09).
            </p>
          )}
        </div>
      )}

      {/* Estado 4: Success */}
      {state === 'success' && result && (
        <div
          role="status"
          data-state="success"
          className="p-md rounded bg-success-container border border-success text-on-success-container flex flex-col gap-xs"
        >
          <p className="font-title text-title-md">Pedido cancelado ({result.status}).</p>
          <p className="font-mono text-mono-sm">Estorno: {result.refund_status}</p>
        </div>
      )}
    </section>
  );
};
