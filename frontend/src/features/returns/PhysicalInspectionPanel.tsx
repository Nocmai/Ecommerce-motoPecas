import React, { useEffect, useState } from 'react';
import {
  confirmReturnInspection,
  InspectionApiError,
  redeemExchangeVoucher,
  type ConfirmInspectionResponse,
  type ExchangeVoucherDto,
} from '../../services/inspectionApi';

export interface InspectionTargetSummary {
  returnId: string;
  orderId: string;
  orderCode?: string;
  itemSummary: string;
  originalAmountCents: number;
  trackingCode: string;
  currentStatus: string;
  returnStatus?: string;
  requestType?: 'DEVOLUCAO' | 'TROCA';
  reason?: string;
  items?: Array<{ skuId: string | number; skuCode: string; quantity: number }>;
  deadlineAt?: string;
  windowDaysLimit?: number;
  inspection?: {
    inspection_id: string;
    has_discrepancy: boolean;
    discrepancy_notes: string | null;
  } | null;
  voucher?: ExchangeVoucherDto | null;
}

export interface PhysicalInspectionPanelProps {
  target: InspectionTargetSummary | null;
  actorId: string;
  actorRole: 'atendente' | 'admin';
  onInspectionCompleted?: (result: ConfirmInspectionResponse) => void;
  onVoucherUpdated?: (voucher: ExchangeVoucherDto) => void;
}

type UiState = 'idle' | 'loading' | 'empty' | 'error' | 'success';
type InspectionDecision = 'approved' | 'divergence';

function formatBrl(cents: number): string {
  return `R$ ${(cents / 100).toFixed(2).replace('.', ',')}`;
}

/**
 * Painel operacional de Conferência Física e Emissão/Bloqueio de Vale-Troca (US10 / RN-02).
 * Segue fielmente o wireframe Stitch `post_sales_returns_inspection` e o Design System
 * "High-Contrast Automotive Daylight", implementando Loading, Empty, Error e Success.
 */
export const PhysicalInspectionPanel: React.FC<PhysicalInspectionPanelProps> = ({
  target,
  actorId,
  actorRole,
  onInspectionCompleted,
  onVoucherUpdated,
}) => {
  const [decision, setDecision] = useState<InspectionDecision>('approved');
  const [notes, setNotes] = useState('');
  const [uiState, setUiState] = useState<UiState>(target ? 'idle' : 'empty');
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [errorRequestId, setErrorRequestId] = useState<string | null>(null);
  const [result, setResult] = useState<ConfirmInspectionResponse | null>(null);
  const [voucher, setVoucher] = useState<ExchangeVoucherDto | null>(null);
  const [partialRedeemBrl, setPartialRedeemBrl] = useState('');
  const [redeemFeedback, setRedeemFeedback] = useState<string | null>(null);

  useEffect(() => {
    setDecision('approved');
    setNotes('');
    setErrorCode(null);
    setErrorMessage(null);
    setErrorRequestId(null);
    setResult(null);
    setVoucher(null);
    setPartialRedeemBrl('');
    setRedeemFeedback(null);
    setUiState(target ? 'idle' : 'empty');
  }, [target?.returnId]);

  useEffect(() => {
    setVoucher(target?.voucher ?? null);
  }, [target?.voucher?.voucher_id, target?.voucher?.remaining_amount_cents]);

  if (!target || uiState === 'empty') {
    return (
      <section
        aria-label="Painel de Inspeção Física (US10)"
        data-state="empty"
        data-testid="us10-inspection-panel"
        className="bg-surface border border-outline-variant rounded-md p-xl flex flex-col gap-lg"
      >
        <div className="flex flex-wrap items-center justify-between gap-md pb-lg border-b border-outline-variant">
          <h2 className="font-headline text-headline-md text-on-surface">
            Painel de Inspeção Física (RN-02)
          </h2>
          <span className="inline-flex items-center gap-xs px-md py-xs rounded-full bg-primary text-on-primary font-mono text-mono-sm">
            <span className="material-symbols-outlined text-[16px] text-secondary" aria-hidden="true">
              verified_user
            </span>
            <span>RBAC: atendente / admin</span>
          </span>
        </div>
        <p className="font-body text-body-md text-on-surface-variant">
          Nenhuma devolução selecionada para conferência física.
        </p>
      </section>
    );
  }

  const isDivergence = decision === 'divergence';
  const canInspect =
    (actorRole === 'admin' || actorRole === 'atendente') &&
    ['SolicitacaoTroca', 'EmConferencia'].includes(target.returnStatus ?? target.currentStatus) &&
    ['SolicitacaoTroca', 'EmConferencia'].includes(target.currentStatus) &&
    !target.voucher &&
    !target.inspection?.has_discrepancy;
  const currentVoucher = voucher ?? target.voucher ?? result?.voucher ?? null;

  async function handleConfirmInspection(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (!target) return;

    if (isDivergence && !notes.trim()) {
      setErrorCode('DISCREPANCY_NOTES_REQUIRED');
      setErrorMessage(
        'Informe o laudo/observação de divergência para bloquear o pedido em auditoria.'
      );
      setUiState('error');
      return;
    }

    setUiState('loading');
    setErrorCode(null);
    setErrorMessage(null);
    setErrorRequestId(null);
    setRedeemFeedback(null);

    const requestId =
      typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `req-us10-${Date.now()}`;

    try {
      const response = await confirmReturnInspection({
        returnId: target.returnId,
        hasDiscrepancy: isDivergence,
        discrepancyNotes: notes.trim() || undefined,
        requestId,
      });

      setResult(response);
      setVoucher(response.voucher);
      setUiState('success');
      onInspectionCompleted?.(response);
    } catch (err) {
      if (err instanceof InspectionApiError) {
        setErrorCode(err.code);
        setErrorMessage(err.message);
        setErrorRequestId(err.requestId);
      } else {
        const fallback = err as { code?: string; message?: string; requestId?: string };
        setErrorCode(fallback?.code ?? 'INSPECTION_ERROR');
        setErrorMessage(fallback?.message ?? 'Não foi possível concluir a conferência física.');
        setErrorRequestId(fallback?.requestId ?? requestId);
      }
      setUiState('error');
    }
  }

  async function handlePartialRedeem(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    const activeVoucher = voucher ?? target?.voucher;
    if (!activeVoucher) return;

    const normalizedValue = partialRedeemBrl.replace(',', '.').trim();
    const parsedCents = Math.round(Number(normalizedValue) * 100);
    if (!Number.isFinite(parsedCents) || parsedCents <= 0) {
      setErrorCode('INVALID_REDEEM_AMOUNT');
      setErrorMessage('Informe um valor válido maior que zero para uso parcial do vale-troca.');
      setUiState('error');
      return;
    }

    setUiState('loading');
    setErrorCode(null);
    setErrorMessage(null);
    setErrorRequestId(null);
    setRedeemFeedback(null);

    const requestId =
      typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `req-us10-redeem-${Date.now()}`;

    try {
      const redeemed = await redeemExchangeVoucher({
        code: activeVoucher.code,
        amountCents: parsedCents,
        requestId,
      });
      setVoucher(redeemed.voucher);
      setPartialRedeemBrl('');
      setRedeemFeedback(
        `Uso registrado: ${formatBrl(parsedCents)} debitados. Saldo residual: ${formatBrl(
          redeemed.voucher.remaining_amount_cents
        )} (${redeemed.voucher.status}).`
      );
      setUiState('success');
      onVoucherUpdated?.(redeemed.voucher);
    } catch (err) {
      if (err instanceof InspectionApiError) {
        setErrorCode(err.code);
        setErrorMessage(err.message);
        setErrorRequestId(err.requestId);
      } else {
        const fallback = err as { code?: string; message?: string };
        setErrorCode(fallback?.code ?? 'VOUCHER_REDEEM_ERROR');
        setErrorMessage(fallback?.message ?? 'Falha ao utilizar saldo residual do vale-troca.');
      }
      setUiState('error');
    }
  }

  return (
    <section
      aria-label="Painel de Inspeção Física (US10)"
      data-state={uiState}
      data-testid="us10-inspection-panel"
      className="bg-surface border border-outline-variant rounded-md p-xl flex flex-col gap-xl"
    >
      <header className="flex flex-wrap items-center justify-between gap-md pb-lg border-b border-outline-variant">
        <div className="flex flex-col gap-xs">
          <h2 className="font-headline text-headline-md text-on-surface">
            Painel de Inspeção Física (RN-02)
          </h2>
          <p className="font-body text-body-md text-on-surface-variant">
            {target.requestType ?? 'Solicitação'} · {target.reason ?? target.itemSummary}
            {target.items?.length
              ? ` · Itens: ${target.items
                  .map((item) => `${item.skuCode} × ${item.quantity}`)
                  .join(', ')}`
              : ''}
            {' · Valor Original: '}
            <span className="font-mono text-mono-md text-on-surface tabular-nums">
              {formatBrl(target.originalAmountCents)}
            </span>
          </p>
          <p className="font-mono text-mono-sm text-on-surface-variant tabular-nums">
            Pedido: {target.orderCode ?? target.orderId} · Rastreio: {target.trackingCode} · Status:{' '}
            Solicitação: {target.returnStatus ?? target.currentStatus} · Pedido:{' '}
            {target.currentStatus}
            {target.windowDaysLimit && target.deadlineAt
              ? ` · Janela: ${target.windowDaysLimit} dias (até ${new Date(
                  target.deadlineAt
                ).toLocaleDateString('pt-BR')})`
              : ''}
          </p>
        </div>
        <span className="inline-flex items-center gap-xs px-md py-xs rounded-full bg-primary text-on-primary font-mono text-mono-sm">
          <span className="material-symbols-outlined text-[16px] text-secondary" aria-hidden="true">
            verified_user
          </span>
          <span>
            RBAC: {actorRole} ({actorId})
          </span>
        </span>
      </header>

      {canInspect ? (
        <form onSubmit={handleConfirmInspection} className="flex flex-col gap-lg">
        <div
          role="radiogroup"
          aria-label="Resultado da inspeção física"
          className="grid grid-cols-1 sm:grid-cols-2 gap-md"
        >
          <label
            className={`min-h-[64px] p-lg rounded-md border flex items-center gap-md cursor-pointer transition-colors duration-100 ${
              decision === 'approved'
                ? 'border-success bg-success-container text-on-success-container'
                : 'border-outline-variant bg-surface-container-low text-on-surface'
            }`}
          >
            <input
              type="radio"
              name="inspection-decision"
              value="approved"
              checked={decision === 'approved'}
              disabled={uiState === 'loading'}
              onChange={() => setDecision('approved')}
              className="w-5 h-5 text-success focus:ring-success"
            />
            <div className="flex flex-col">
              <span className="font-title text-title-md">Aprovado</span>
              <span className="font-body text-body-md">Lacre intacto · Vale-troca (90d)</span>
            </div>
          </label>

          <label
            className={`min-h-[64px] p-lg rounded-md border flex items-center gap-md cursor-pointer transition-colors duration-100 ${
              decision === 'divergence'
                ? 'border-error bg-error-container text-on-error-container'
                : 'border-outline-variant bg-surface-container-low text-on-surface'
            }`}
          >
            <input
              type="radio"
              name="inspection-decision"
              value="divergence"
              checked={decision === 'divergence'}
              disabled={uiState === 'loading'}
              onChange={() => setDecision('divergence')}
              className="w-5 h-5 text-error focus:ring-error"
            />
            <div className="flex flex-col">
              <span className="font-title text-title-md">Divergência</span>
              <span className="font-body text-body-md">Sinais de uso ou embalagem violada</span>
            </div>
          </label>
        </div>

        <label className="flex flex-col gap-xs">
          <span className="font-label text-label-lg text-on-surface">
            Observações da Inspeção Física{' '}
            {isDivergence ? '(obrigatório para EmAuditoria)' : '(opcional)'}
          </span>
          <textarea
            rows={2}
            value={notes}
            disabled={uiState === 'loading'}
            onChange={(e) => setNotes(e.target.value)}
            placeholder={
              isDivergence
                ? 'Descreva sinais de uso, violação de lacre ou divergência de SKU...'
                : 'Observações do laudo técnico de conferência...'
            }
            className="w-full p-md rounded border border-outline-variant bg-surface text-on-surface font-body text-body-md focus:border-primary focus:ring-1 focus:ring-primary"
          />
        </label>

        {isDivergence ? (
          <div className="flex flex-col gap-lg">
            <div className="p-lg rounded-md bg-error-container border border-error text-on-error-container flex items-start gap-md">
              <span className="material-symbols-outlined text-[20px] text-error shrink-0" aria-hidden="true">
                lock
              </span>
              <div className="flex flex-col gap-xs">
                <h3 className="font-title text-title-md">Bloqueio EmAuditoria (RN-02)</h3>
                <p className="font-body text-body-md">
                  Na divergência física (<span className="font-mono text-mono-sm">divergencia = true</span>),
                  a emissão do voucher é bloqueada e o pedido é movido para{' '}
                  <span className="font-mono text-mono-sm">EmAuditoria</span>.
                </p>
              </div>
            </div>

            <button
              type="submit"
              disabled={uiState === 'loading'}
              className="min-h-[44px] w-full rounded bg-error text-on-error font-label text-label-lg hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {uiState === 'loading' ? 'Aplicando bloqueio...' : 'Aplicar Bloqueio EmAuditoria'}
            </button>
          </div>
        ) : (
          <div className="p-lg rounded-md bg-success-container border border-success text-on-success-container flex flex-wrap items-center justify-between gap-md">
            <div className="flex flex-col gap-xs">
              <h3 className="font-title text-title-md">
                Inspeção Aprovada — Emitir Vale-Troca (90 dias)
              </h3>
              <p className="font-body text-body-md">
                Crédito com controle de saldo residual:{' '}
                <span className="font-mono text-mono-md tabular-nums font-semibold">
                  {formatBrl(target.originalAmountCents)}
                </span>
              </p>
            </div>
            <button
              type="submit"
              disabled={uiState === 'loading'}
              className="min-h-[44px] px-xl rounded bg-success text-on-success font-label text-label-lg hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {uiState === 'loading' ? 'Emitindo voucher...' : 'Confirmar Laudo & Emitir Vale-Troca'}
            </button>
          </div>
        )}
        </form>
      ) : (
        <div className="rounded border border-outline-variant bg-surface-container-low p-md">
          <p className="font-title text-title-md text-on-surface">
            {target.currentStatus === 'EmAuditoria' || target.inspection?.has_discrepancy
              ? 'Solicitação em auditoria'
              : currentVoucher
                ? 'Inspeção concluída e vale-troca emitido'
                : 'Inspeção indisponível para o status atual'}
          </p>
          {target.inspection?.discrepancy_notes && (
            <p className="mt-xs text-body-md text-on-surface-variant">
              Laudo: {target.inspection.discrepancy_notes}
            </p>
          )}
        </div>
      )}

      {uiState === 'loading' && (
        <div className="flex flex-col gap-sm" role="status" aria-live="polite">
          <div className="h-4 w-3/4 animate-pulse rounded bg-surface-container-high" />
          <p className="font-body text-label-sm text-on-surface-variant">
            Registrando conferência física em transação ACID...
          </p>
        </div>
      )}

      {uiState === 'error' && errorMessage && (
        <div
          role="alert"
          data-error-code={errorCode ?? undefined}
          className="p-lg rounded-md bg-error-container border border-error text-on-error-container flex items-start gap-md"
        >
          <span className="material-symbols-outlined text-[20px] text-error shrink-0" aria-hidden="true">
            error
          </span>
          <div className="flex flex-col gap-xs">
            {errorCode && <p className="font-mono text-mono-sm font-semibold">{errorCode}</p>}
            <p className="font-body text-body-md">{errorMessage}</p>
            {errorRequestId && (
              <p className="font-mono text-mono-sm opacity-80">req: {errorRequestId}</p>
            )}
          </div>
        </div>
      )}

      {uiState === 'success' && result?.voucher_blocked && (
        <div
          role="status"
          data-testid="us10-audit-locked"
          className="p-lg rounded-md bg-warning-container border border-warning text-on-warning-container flex items-start gap-md"
        >
          <span className="material-symbols-outlined text-[20px] text-warning shrink-0" aria-hidden="true">
            gpp_maybe
          </span>
          <div className="flex flex-col gap-xs">
            <span className="font-mono text-mono-sm uppercase">{result.order_status}</span>
            <p className="font-title text-title-md">
              Emissão de vale-troca bloqueada por divergência física.
            </p>
            <p className="font-body text-body-md">
              Pedido movido para <span className="font-mono text-mono-sm">EmAuditoria</span> (laudo #
              {result.inspection_id}).
            </p>
          </div>
        </div>
      )}

      {currentVoucher && (
        <div
          role="status"
          data-testid="us10-voucher-issued"
          className="p-lg rounded-md border border-secondary bg-surface flex flex-col gap-md"
        >
          <div className="flex flex-wrap items-center justify-between gap-sm">
            <div className="flex flex-col gap-xs">
              <span className="inline-flex items-center w-fit px-sm py-xs rounded-sm bg-secondary-container text-on-secondary-container font-mono text-mono-sm">
                VALE-TROCA · {target.currentStatus}
              </span>
              <p className="font-mono text-headline-md text-on-surface tabular-nums">
                {currentVoucher.code}
              </p>
            </div>
            <span className="px-md py-xs rounded-full bg-success-container text-on-success-container font-mono text-mono-sm">
              {currentVoucher.status}
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-md p-md rounded bg-surface-container-low border border-outline-variant font-mono text-mono-sm tabular-nums">
            <div>
              <span className="block text-on-surface-variant">Valor Original</span>
              <strong className="text-on-surface">{formatBrl(currentVoucher.initial_amount_cents)}</strong>
            </div>
            <div>
              <span className="block text-on-surface-variant">Saldo Residual</span>
              <strong className="text-on-surface">{formatBrl(currentVoucher.remaining_amount_cents)}</strong>
            </div>
            <div>
              <span className="block text-on-surface-variant">Validade</span>
              <strong className="text-on-surface">
                {new Date(currentVoucher.expires_at).toLocaleDateString('pt-BR')}
              </strong>
            </div>
          </div>

          {currentVoucher.status === 'ACTIVE' && currentVoucher.remaining_amount_cents > 0 && (
            <form
              onSubmit={handlePartialRedeem}
              className="pt-md border-t border-outline-variant flex flex-wrap items-end gap-md"
            >
              <label className="flex-1 min-w-[200px] flex flex-col gap-xs">
                <span className="font-label text-label-sm text-on-surface">
                  Registrar uso parcial do saldo (R$)
                </span>
                <input
                  type="text"
                  inputMode="decimal"
                  value={partialRedeemBrl}
                  onChange={(e) => setPartialRedeemBrl(e.target.value)}
                  placeholder="Ex: 50,00"
                  className="min-h-[44px] px-md rounded border border-outline-variant bg-surface text-on-surface font-mono text-mono-md tabular-nums focus:border-primary focus:ring-1 focus:ring-primary"
                />
              </label>
              <button
                type="submit"
                className="min-h-[44px] px-lg rounded bg-primary text-on-primary font-label text-label-lg hover:opacity-90"
              >
                Abater Saldo Residual
              </button>
            </form>
          )}

          {redeemFeedback && (
            <p className="p-md rounded bg-success-container text-on-success-container font-mono text-mono-sm">
              {redeemFeedback}
            </p>
          )}
        </div>
      )}
    </section>
  );
};
