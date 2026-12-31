import React, { useEffect, useState } from 'react';
import { confirmOrderPickup, type PickupConfirmResponse } from './pickupApi';

export interface CounterPickupOrderSummary {
  orderId: string;
  orderCode?: string;
  customerName: string;
  fulfillmentMode: 'FRETE_NACIONAL' | 'MOTOBOY' | 'BALCAO';
  status: string;
  totalBrl: number;
}

export interface CounterPickupPanelProps {
  order: CounterPickupOrderSummary | null;
  actorId: string;
  /** Callback opcional invocado após confirmação bem-sucedida para atualizar a fila do balcão. */
  onPickupConfirmed?: (receipt: PickupConfirmResponse) => void;
}

type UiState = 'idle' | 'loading' | 'empty' | 'error' | 'success';

/**
 * Painel de conferência, quitação e baixa de retirada no balcão (US06b / RN-01).
 * Alinhado aos tokens do Design System Cerrado MotoPeças e wireframe `pickup-desk`.
 */
export const CounterPickupPanel: React.FC<CounterPickupPanelProps> = ({
  order,
  actorId,
  onPickupConfirmed,
}) => {
  const [paymentSettled, setPaymentSettled] = useState(false);
  const [targetState, setTargetState] = useState<'EmSeparacao' | 'Entregue'>('Entregue');
  const [settlementChannel, setSettlementChannel] = useState<'pix' | 'cash' | 'card'>('pix');
  const [amountPaidBrl, setAmountPaidBrl] = useState('');
  const [transactionReference, setTransactionReference] = useState('');
  const [uiState, setUiState] = useState<UiState>(order ? 'idle' : 'empty');
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [errorRequestId, setErrorRequestId] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<PickupConfirmResponse | null>(null);

  useEffect(() => {
    setPaymentSettled(false);
    setAmountPaidBrl('');
    setTransactionReference('');
    setTargetState('Entregue');
    setErrorCode(null);
    setErrorMessage(null);
    setErrorRequestId(null);
    setReceipt(null);
    setUiState(order ? 'idle' : 'empty');
  }, [order?.orderId]);

  if (!order || uiState === 'empty') {
    return (
      <section
        aria-label="Retirada no Balcão"
        data-state="empty"
        className="bg-surface border border-outline-variant rounded-md p-xl flex flex-col gap-md"
      >
        <h2 className="font-headline text-headline-md text-on-surface">Retirada no Balcão</h2>
        <p className="font-body text-body-md text-on-surface-variant">
          Nenhum pedido pendente de retirada selecionado.
        </p>
      </section>
    );
  }

  const isPickupAllowed = order.fulfillmentMode === 'BALCAO';

  async function handleConfirm(event: React.FormEvent) {
    event.preventDefault();
    if (!order) return;

    setUiState('loading');
    setErrorCode(null);
    setErrorMessage(null);
    setErrorRequestId(null);

    const requestId =
      typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `req-${Date.now()}`;

    try {
      const normalizedAmount = Math.round(Number(amountPaidBrl.replace(',', '.')) * 100);
      const amountPaid =
        Number.isSafeInteger(normalizedAmount) && normalizedAmount >= 0
          ? normalizedAmount
          : undefined;
      const response = await confirmOrderPickup(
        order.orderId,
        {
          payment_settled: paymentSettled || amountPaid != null,
          payment_method:
            settlementChannel === 'pix'
              ? 'PIX'
              : settlementChannel === 'cash'
                ? 'CASH'
                : 'CARD',
          amount_paid: amountPaid,
          transaction_reference:
            settlementChannel === 'cash' ? undefined : transactionReference.trim() || undefined,
          target_state: targetState,
        },
        requestId
      );
      setReceipt(response);
      setUiState('success');
      onPickupConfirmed?.(response);
    } catch (err) {
      const apiErr = err as { code?: string; status?: number; message?: string; requestId?: string };
      const code = apiErr.code ?? (apiErr.status === 409 ? 'INVALID_ORDER_STATE' : 'PICKUP_ERROR');
      setErrorCode(code);
      setErrorRequestId(apiErr.requestId ?? requestId);

      if (code === 'PICKUP_PAYMENT_NOT_ALLOWED') {
        setErrorMessage(
          'Este pedido não é elegível para pagamento na retirada (RN-01 restrita à modalidade BALCAO).'
        );
      } else if (code === 'FORBIDDEN' || apiErr.status === 403) {
        setErrorMessage('Perfil sem permissão para confirmar retirada no balcão.');
      } else if (code === 'OUT_OF_STOCK') {
        setErrorMessage(
          'Saldo insuficiente no estoque para concluir a baixa na entrega. Nenhum débito ocorreu.'
        );
      } else {
        setErrorMessage(apiErr.message || 'Não foi possível confirmar a retirada.');
      }
      setUiState('error');
    }
  }

  return (
    <section
      aria-label="Retirada no Balcão"
      data-state={uiState}
      className="bg-surface border border-outline-variant rounded-md p-xl flex flex-col gap-xl"
    >
      <header className="flex flex-wrap items-center justify-between gap-md pb-lg border-b border-outline-variant">
        <div className="flex flex-col gap-xs">
          <div className="flex flex-wrap items-center gap-sm">
            <h2 className="font-mono text-headline-md text-on-surface tabular-nums">
              {order.orderId}
            </h2>
            <span className="inline-flex items-center px-sm py-xs rounded-sm bg-surface-container border border-outline-variant text-on-surface font-mono text-mono-sm">
              {order.fulfillmentMode}
            </span>
            <span className="inline-flex items-center gap-xs px-sm py-xs rounded-sm bg-secondary-container text-on-secondary-container font-label text-label-sm">
              {order.status}
            </span>
          </div>
          <p className="font-body text-body-md text-on-surface-variant">
            Cliente: <strong className="text-on-surface">{order.customerName}</strong>
          </p>
        </div>

        <div className="flex flex-col items-end">
          <span className="font-label text-label-sm text-on-surface-variant">Total a Liquidar</span>
          <span className="font-mono text-headline-md text-on-surface tabular-nums">
            R$ {order.totalBrl.toFixed(2).replace('.', ',')}
          </span>
        </div>
      </header>

      {!isPickupAllowed && uiState !== 'error' && (
        <div
          role="alert"
          data-error-code="PICKUP_PAYMENT_NOT_ALLOWED"
          className="flex items-start gap-md p-lg rounded-md bg-warning-container border border-warning text-on-warning-container"
        >
          <span className="material-symbols-outlined text-[20px] text-warning shrink-0" aria-hidden="true">
            warning
          </span>
          <div className="flex flex-col gap-xs">
            <p className="font-mono text-mono-sm font-semibold">PICKUP_PAYMENT_NOT_ALLOWED</p>
            <p className="font-body text-body-md">
              Pagamento na retirada é restrito à modalidade BALCAO (RN-01).
            </p>
          </div>
        </div>
      )}

      {uiState === 'loading' && (
        <div className="flex flex-col gap-sm" role="status" aria-live="polite">
          <div className="h-4 w-3/4 animate-pulse rounded bg-surface-container-high" />
          <p className="font-body text-label-sm text-on-surface-variant">
            Processando quitação, baixa de estoque e auditoria...
          </p>
        </div>
      )}

      {uiState === 'error' && errorMessage && (
        <div
          role="alert"
          data-error-code={errorCode ?? undefined}
          className="flex items-start gap-md p-lg rounded-md bg-error-container border border-error text-on-error-container"
        >
          <span className="material-symbols-outlined text-[20px] text-error shrink-0" aria-hidden="true">
            error
          </span>
          <div className="flex flex-col gap-xs">
            {errorCode && <p className="font-mono text-mono-sm font-semibold">{errorCode}</p>}
            <p className="font-body text-body-md">{errorMessage}</p>
            {errorRequestId && <p className="font-mono text-mono-sm">req: {errorRequestId}</p>}
          </div>
        </div>
      )}

      {uiState === 'success' && receipt && (
        <div
          role="status"
          data-testid="pickup-receipt"
          className="p-lg rounded-md bg-success-container border border-success text-on-success-container flex flex-col gap-xs"
        >
          <p className="font-title text-title-md">Retirada confirmada!</p>
          <p className="font-body text-body-md">
            Pedido transitou de <strong>{receipt.previous_state}</strong> para{' '}
            <strong>{receipt.current_state}</strong>.
          </p>
          <p className="font-mono text-mono-sm">
            Operador auditado: {receipt.actor_id} | req: {receipt.request_id}
          </p>
        </div>
      )}

      <form onSubmit={handleConfirm} className="flex flex-col gap-lg">
        <div className="flex flex-col gap-sm">
          <h3 className="font-title text-title-md text-on-surface">
            Recebimento Presencial (Pagar na Retirada)
          </h3>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-md" role="radiogroup">
            {[
              { id: 'pix' as const, label: 'Pix Balcão' },
              { id: 'cash' as const, label: 'Dinheiro' },
              { id: 'card' as const, label: 'Cartão' },
            ].map((opt) => (
              <React.Fragment key={opt.id}>
                <label
                  className={`min-h-[52px] p-md rounded border flex items-center gap-sm cursor-pointer ${
                    settlementChannel === opt.id
                      ? 'border-primary bg-surface-container-low'
                      : 'border-outline-variant bg-surface'
                  }`}
                >
                  <input
                    type="radio"
                    name="settlement-channel"
                    checked={settlementChannel === opt.id}
                    disabled={!isPickupAllowed || uiState === 'loading'}
                    onChange={() => setSettlementChannel(opt.id)}
                    className="w-5 h-5 text-primary focus:ring-secondary"
                  />
                  <span className="font-label text-label-lg text-on-surface">{opt.label}</span>
                </label>
                {settlementChannel === opt.id && settlementChannel !== 'cash' && (
                  <label className="flex flex-col gap-xs max-w-xs">
                    <span className="font-label text-label-sm text-on-surface">
                      Referência da transação (NSU/ID)
                    </span>
                    <input
                      type="text"
                      maxLength={128}
                      value={transactionReference}
                      onChange={(event) => setTransactionReference(event.target.value)}
                      disabled={!isPickupAllowed || uiState === 'loading'}
                      className="min-h-[44px] rounded border border-outline-variant bg-surface px-md"
                      placeholder="Informe o NSU ou ID da transação"
                    />
                  </label>
                )}
              </React.Fragment>
            ))}
          </div>
          <label className="flex flex-col gap-xs max-w-xs">
            <span className="font-label text-label-sm text-on-surface">Valor pago (R$)</span>
            <input
              type="number"
              min="0"
              step="0.01"
              value={amountPaidBrl}
              onChange={(event) => setAmountPaidBrl(event.target.value)}
              disabled={!isPickupAllowed || uiState === 'loading'}
              className="min-h-[44px] rounded border border-outline-variant bg-surface px-md"
              placeholder={order.totalBrl.toFixed(2)}
            />
          </label>
        </div>

        <label className="flex items-center gap-md min-h-[44px] cursor-pointer">
          <input
            type="checkbox"
            checked={paymentSettled}
            disabled={!isPickupAllowed || uiState === 'loading'}
            onChange={(e) => setPaymentSettled(e.target.checked)}
            className="w-5 h-5 rounded border-outline-variant text-primary focus:ring-secondary shrink-0"
          />
          <span className="font-body text-body-md text-on-surface tabular-nums">
            Confirmar quitação presencial (R$ {order.totalBrl.toFixed(2).replace('.', ',')}) e
            conferência física para baixa (RN-01).
          </span>
        </label>

        <label className="flex flex-col gap-xs">
          <span className="font-label text-label-lg text-on-surface">Estado de destino</span>
          <select
            value={targetState}
            disabled={!isPickupAllowed || uiState === 'loading'}
            onChange={(e) => setTargetState(e.target.value as 'EmSeparacao' | 'Entregue')}
            className="min-h-[44px] px-md rounded border border-outline-variant bg-surface text-on-surface font-body text-body-md focus:border-primary focus:ring-1 focus:ring-primary"
          >
            <option value="Entregue">Entregue</option>
            <option value="EmSeparacao">Em Separação</option>
          </select>
        </label>

        <div className="pt-md border-t border-outline-variant flex flex-wrap items-center justify-between gap-md">
          <small className="font-mono text-mono-sm text-on-surface-variant">
            Operador autenticado: {actorId}
          </small>
          <button
            type="submit"
            disabled={
              !isPickupAllowed ||
              (!paymentSettled &&
                (!amountPaidBrl.trim() ||
                  Number(amountPaidBrl.replace(',', '.')) < order.totalBrl)) ||
              (settlementChannel !== 'cash' && !transactionReference.trim()) ||
              uiState === 'loading'
            }
            className="inline-flex items-center justify-center gap-sm min-h-[48px] px-xl rounded bg-primary text-on-primary font-label text-label-lg hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <span className="material-symbols-outlined text-[20px]" aria-hidden="true">
              task_alt
            </span>
            <span>{uiState === 'loading' ? 'Confirmando...' : 'Confirmar Retirada & Baixa'}</span>
          </button>
        </div>
      </form>
    </section>
  );
};
