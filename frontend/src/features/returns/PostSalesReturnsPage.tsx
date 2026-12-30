import React, { useEffect, useState } from 'react';
import { CancelOrderPanel } from '../orders/CancelOrderPanel';
import {
  PhysicalInspectionPanel,
  type InspectionTargetSummary,
} from './PhysicalInspectionPanel';
import { ReturnRequestPanel } from './ReturnRequestPanel';
import type { ConfirmInspectionResponse } from '../../services/inspectionApi';
import {
  listActiveReturnRequests,
  type ActiveReturnRequest,
  type ReturnApiError,
} from '../../services/returnsApi';

export interface PostSalesReturnsPageProps {
  initialTarget?: InspectionTargetSummary;
  actorId?: string;
  actorRole?: 'atendente' | 'admin';
}

function toInspectionTarget(request: ActiveReturnRequest): InspectionTargetSummary {
  const items = Array.isArray(request.items) ? request.items : [];
  return {
    ...request,
    itemSummary: items.length
      ? items.map((item) => `${item.skuCode} × ${item.quantity}`).join(', ')
      : request.reason ?? request.itemSummary ?? 'Itens da solicitação não informados.',
    reason: request.reason ?? request.itemSummary,
  };
}

/**
 * Tela completa de Pós-Venda, Devoluções & Inspeção Física (US08, US09 e US10 / RN-02),
 * conectada ao PostgreSQL via `GET /api/returns/active`.
 */
export const PostSalesReturnsPage: React.FC<PostSalesReturnsPageProps> = ({
  initialTarget,
  actorId = 'anonymous',
  actorRole = 'atendente',
}) => {
  const [target, setTarget] = useState<InspectionTargetSummary | null>(initialTarget ?? null);
  const [activeReturns, setActiveReturns] = useState<ActiveReturnRequest[]>([]);
  const [statusLabel, setStatusLabel] = useState(initialTarget?.currentStatus ?? '');
  const [activeAction, setActiveAction] = useState<'none' | 'cancel' | 'return'>('none');
  const [expiredAlert, setExpiredAlert] = useState<ReturnApiError | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [inspectionStepText, setInspectionStepText] = useState('Aguardando atualização');

  async function loadActiveReturns(
    preferredReturnId?: string,
    isCancelled?: () => boolean
  ): Promise<void> {
    try {
      const data = await listActiveReturnRequests();
      if (isCancelled?.()) return;
      setActiveReturns(data.returns);
      setLoadError(null);
      const selected =
        data.returns.find(
          (request) => request.returnId === (preferredReturnId ?? target?.returnId)
        ) ?? data.returns[0];
      if (selected) {
        const nextTarget = toInspectionTarget(selected);
        setTarget(nextTarget);
        setStatusLabel(nextTarget.currentStatus);
      } else {
        setTarget(null);
        setStatusLabel('');
      }
    } catch (error) {
      if (isCancelled?.()) return;
      setLoadError(
        error instanceof Error ? error.message : 'Não foi possível carregar as solicitações.'
      );
    }
  }

  useEffect(() => {
    let cancelled = false;
    void loadActiveReturns(initialTarget?.returnId, () => cancelled);
    return () => {
      cancelled = true;
    };
  }, []);

  function handleInspectionCompleted(res: ConfirmInspectionResponse) {
    setStatusLabel(res.order_status);
    setTarget((prev) => (prev ? { ...prev, currentStatus: res.order_status } : prev));
    setInspectionStepText(
      res.voucher_blocked
        ? 'Divergência detectada (EmAuditoria)'
        : `Vale-troca emitido (${res.voucher?.code ?? ''})`
    );
    void loadActiveReturns(res.return_id);
  }

  function handleVoucherUpdated(voucher: NonNullable<InspectionTargetSummary['voucher']>) {
    void loadActiveReturns(voucher.return_id);
  }

  if (!target) {
    return (
      <section className="rounded-md border border-outline-variant bg-surface p-xl">
        <h1 className="font-headline text-headline-lg">Pós-venda</h1>
        <p className="mt-sm text-on-surface-variant">
          Não há solicitações de devolução ou troca disponíveis para esta conta.
        </p>
        {loadError && <p role="alert" className="mt-sm text-error">{loadError}</p>}
      </section>
    );
  }

  return (
    <div className="flex flex-col gap-xl">
      {loadError && (
        <p role="alert" className="rounded border border-error bg-error-container p-md text-on-error-container">
          Não foi possível atualizar o pós-venda: {loadError}
        </p>
      )}
      <section className="bg-surface border border-outline-variant rounded-md p-xl flex flex-col gap-lg">
        <div className="flex flex-wrap items-center justify-between gap-lg">
          <div className="flex flex-col gap-xs">
            <div className="flex flex-wrap items-center gap-sm">
              <h1 className="font-mono text-headline-lg text-on-surface tabular-nums">
                {target.orderCode ?? target.orderId}
              </h1>
              <span
                data-testid="post-sales-status-pill"
                className="inline-flex items-center gap-xs px-sm py-xs rounded-sm bg-secondary-container text-on-secondary-container font-label text-label-sm"
              >
                <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
                  assignment_return
                </span>
                <span>{statusLabel}</span>
              </span>
            </div>
            <p className="font-body text-body-md text-on-surface-variant">
              Rastreio:{' '}
              <span className="font-mono text-mono-md text-on-surface tabular-nums">
                {target.trackingCode}
              </span>{' '}
              · Titular CPF:{' '}
              <span className="font-mono text-mono-md text-on-surface tabular-nums">
                ***.456.789-**
              </span>
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-sm">
            <button
              type="button"
              onClick={() => setActiveAction((prev) => (prev === 'cancel' ? 'none' : 'cancel'))}
              className="min-h-[44px] px-lg rounded bg-surface border border-outline-variant text-on-surface font-label text-label-lg hover:bg-surface-container-low"
            >
              Cancelar Pedido
            </button>
            <button
              type="button"
              onClick={() => setActiveAction((prev) => (prev === 'return' ? 'none' : 'return'))}
              className="min-h-[44px] px-lg rounded bg-primary text-on-primary font-label text-label-lg hover:opacity-90"
            >
              Solicitar Troca/Devolução
            </button>
          </div>
        </div>

        <div className="pt-md border-t border-outline-variant flex flex-wrap items-center gap-sm">
          <span className="inline-flex items-center gap-xs px-md py-xs rounded bg-success-container text-on-success-container font-label text-label-sm">
            <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
              event_available
            </span>
            <span>Devolução 7 dias: Ativa (até 27/12/2026)</span>
          </span>
          <span className="inline-flex items-center gap-xs px-md py-xs rounded bg-primary-container text-on-primary-container font-label text-label-sm">
            <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
              swap_horiz
            </span>
            <span>Troca 30 dias: Ativa (até 19/01/2027)</span>
          </span>
        </div>
      </section>

      {activeReturns.length > 1 && (
        <section
          aria-label="Solicitações de troca e devolução"
          className="bg-surface border border-outline-variant rounded-md p-lg"
        >
          <h2 className="font-title text-title-lg text-on-surface">Solicitações em andamento</h2>
          <ul className="mt-md flex flex-col gap-sm">
            {activeReturns.map((request) => (
              <li key={request.returnId}>
                <button
                  type="button"
                  aria-pressed={request.returnId === target.returnId}
                  onClick={() => {
                    const selected = toInspectionTarget(request);
                    setTarget(selected);
                    setStatusLabel(selected.currentStatus);
                  }}
                  className={`w-full rounded border p-md text-left ${
                    request.returnId === target.returnId
                      ? 'border-primary bg-primary-container text-on-primary-container'
                      : 'border-outline-variant bg-surface text-on-surface'
                  }`}
                >
                  <span className="font-mono text-mono-sm">
                    {request.orderCode} · {request.requestType} · {request.returnStatus}
                  </span>
                  <span className="mt-xs block font-body text-body-sm">
                    {request.reason ?? request.itemSummary ?? 'Motivo não informado'}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {expiredAlert && (
        <div
          role="alert"
          className="flex items-start gap-md p-lg rounded-md bg-warning-container border border-warning text-on-warning-container"
        >
          <span className="material-symbols-outlined text-[20px] text-warning shrink-0" aria-hidden="true">
            schedule
          </span>
          <div className="flex flex-col gap-xs">
            <h2 className="font-title text-title-md">
              422 {expiredAlert.code} — Janela Encerrada
            </h2>
            <p className="font-body text-body-md">{expiredAlert.message}</p>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-xl items-start">
        <div className="lg:col-span-5 flex flex-col gap-xl">
          <section className="bg-surface border border-outline-variant rounded-md p-xl flex flex-col gap-lg">
            <h2 className="font-headline text-headline-md text-on-surface">
              Linha do Tempo do Pedido
            </h2>
            <ol className="flex flex-col gap-md">
              <li className="flex items-start gap-md">
                <span className="w-[24px] h-[24px] rounded-full bg-success text-on-success flex items-center justify-center shrink-0 mt-xs">
                  <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
                    check
                  </span>
                </span>
                <div className="flex flex-col">
                  <span className="font-title text-title-md text-on-surface">Pedido Entregue</span>
                  <span className="font-mono text-mono-sm text-on-surface-variant tabular-nums">
                    20/12/2026 · 14:22
                  </span>
                </div>
              </li>
              <li className="flex items-start gap-md">
                <span className="w-[24px] h-[24px] rounded-full bg-success text-on-success flex items-center justify-center shrink-0 mt-xs">
                  <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
                    check
                  </span>
                </span>
                <div className="flex flex-col">
                  <span className="font-title text-title-md text-on-surface">
                    Logística Reversa Postada
                  </span>
                  <span className="font-mono text-mono-sm text-on-surface-variant tabular-nums">
                    24/12/2026 · {target.trackingCode}
                  </span>
                </div>
              </li>
              <li className="flex items-start gap-md">
                <span className="w-[24px] h-[24px] rounded-full bg-secondary text-on-secondary flex items-center justify-center shrink-0 mt-xs">
                  <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
                    inventory
                  </span>
                </span>
                <div className="flex flex-col">
                  <span className="font-title text-title-md text-on-surface">
                    Inspeção Física na Unidade
                  </span>
                  <span className="font-mono text-mono-sm text-on-surface-variant tabular-nums">
                    {inspectionStepText}
                  </span>
                </div>
              </li>
            </ol>
          </section>

          <section className="bg-surface border border-outline-variant rounded-md p-xl flex flex-col gap-md">
            <h2 className="font-title text-title-lg text-on-surface">Elegibilidade Legal</h2>
            <div className="p-md rounded bg-success-container text-on-success-container flex items-center justify-between gap-md">
              <div className="flex flex-col">
                <span className="font-label text-label-lg">Arrependimento · 7 dias</span>
                <span className="font-body text-body-md">Elegível até 27/12/2026</span>
              </div>
              <span className="font-label text-label-sm uppercase">Ativo</span>
            </div>
            <div className="p-md rounded bg-surface-container-low border border-outline-variant text-on-surface flex items-center justify-between gap-md">
              <div className="flex flex-col">
                <span className="font-label text-label-lg">Troca / Garantia · 30 dias</span>
                <span className="font-body text-body-md text-on-surface-variant">
                  Elegível até 19/01/2027
                </span>
              </div>
              <span className="font-label text-label-sm text-success uppercase">Ativo</span>
            </div>
          </section>

          {activeAction === 'cancel' && (
            <CancelOrderPanel orderId={target.orderId} />
          )}

          {activeAction === 'return' && (
            <ReturnRequestPanel
              orderId={target.orderId}
              onWindowExpired={(err) => setExpiredAlert(err)}
              onReturnCreated={(created) => {
                void loadActiveReturns(created.return_id);
                setStatusLabel(created.status);
              }}
            />
          )}
        </div>

        <div className="lg:col-span-7">
          <PhysicalInspectionPanel
            target={target}
            actorId={actorId}
            actorRole={actorRole}
            onInspectionCompleted={handleInspectionCompleted}
            onVoucherUpdated={handleVoucherUpdated}
          />
        </div>
      </div>
    </div>
  );
};
