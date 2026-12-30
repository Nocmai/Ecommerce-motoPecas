import React, { useState } from 'react';
import {
  createReturnRequest,
  type CreateReturnResponse,
  type ReturnApiError,
  type ReturnRequestType,
} from '../../services/returnsApi';

type UiState = 'idle' | 'loading' | 'empty' | 'error' | 'success';

export interface ReturnRequestPanelProps {
  orderId: string;
  onReturnCreated?: (res: CreateReturnResponse) => void;
  onWindowExpired?: (err: ReturnApiError) => void;
}

/**
 * Tela de solicitação de devolução (7d) ou troca (30d) da US09 / RN-02.
 * Implementa os 4 estados formais de UI: Loading, Empty, Error e Success
 * com os tokens do Design System Cerrado MotoPeças.
 */
export const ReturnRequestPanel: React.FC<ReturnRequestPanelProps> = ({
  orderId,
  onReturnCreated,
  onWindowExpired,
}) => {
  const [state, setState] = useState<UiState>('idle');
  const [requestType, setRequestType] = useState<ReturnRequestType>('DEVOLUCAO');
  const [reason, setReason] = useState('');
  const [result, setResult] = useState<CreateReturnResponse | null>(null);
  const [error, setError] = useState<ReturnApiError | null>(null);

  async function handleSubmit(event: React.FormEvent): Promise<void> {
    event.preventDefault();

    if (!reason.trim()) {
      setState('empty');
      return;
    }

    setState('loading');
    setError(null);
    const requestId = `req-us09-${Date.now()}`;

    try {
      const data = await createReturnRequest({
        orderId,
        requestType,
        reason: reason.trim(),
        requestId,
      });
      setResult(data);
      setState('success');
      onReturnCreated?.(data);
    } catch (err) {
      const apiErr = err as ReturnApiError;
      const normalized: ReturnApiError = {
        code: apiErr.code ?? 'RETURN_ERROR',
        message: apiErr.message ?? 'Erro ao registrar solicitação.',
        status: apiErr.status ?? 500,
        deadline_at: apiErr.deadline_at,
        requestId: apiErr.requestId ?? requestId,
      };
      setError(normalized);
      setState('error');
      if (normalized.code === 'RETURN_WINDOW_EXPIRED') {
        onWindowExpired?.(normalized);
      }
    }
  }

  return (
    <section
      aria-label="Troca ou Devolução (US09)"
      data-testid="us09-return-panel"
      className="bg-surface border border-outline-variant rounded-md p-xl flex flex-col gap-lg"
    >
      <div className="flex flex-wrap items-center justify-between gap-sm">
        <h3 className="font-title text-title-lg text-on-surface">
          Solicitar Troca (30d) ou Devolução (7d)
        </h3>
        <span className="px-sm py-xs rounded-sm bg-primary-container text-on-primary-container font-mono text-mono-sm">
          US09 · RN-02
        </span>
      </div>

      <form onSubmit={handleSubmit} className="flex flex-col gap-md">
        <label className="flex flex-col gap-xs">
          <span className="font-label text-label-lg text-on-surface">Modalidade</span>
          <select
            value={requestType}
            onChange={(e) => setRequestType(e.target.value as ReturnRequestType)}
            disabled={state === 'loading'}
            className="min-h-[44px] px-md rounded border border-outline-variant bg-surface text-on-surface font-body text-body-md focus:border-primary focus:ring-1 focus:ring-primary"
          >
            <option value="DEVOLUCAO">Devolução por arrependimento (até 7 dias)</option>
            <option value="TROCA">Troca por compatibilidade/tamanho (até 30 dias)</option>
          </select>
        </label>

        <label className="flex flex-col gap-xs">
          <span className="font-label text-label-lg text-on-surface">Motivo detalhado</span>
          <textarea
            rows={2}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            disabled={state === 'loading'}
            placeholder="Descreva a incompatibilidade, tamanho ou motivo do arrependimento..."
            className="w-full p-md rounded border border-outline-variant bg-surface text-on-surface font-body text-body-md focus:border-primary focus:ring-1 focus:ring-primary"
          />
        </label>

        <button
          type="submit"
          disabled={state === 'loading'}
          className="min-h-[44px] px-lg rounded bg-primary text-on-primary font-label text-label-lg hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {state === 'loading' ? 'Gerando código...' : 'Gerar Código de Postagem'}
        </button>
      </form>

      {/* Estado 1: Loading */}
      {state === 'loading' && (
        <div
          role="status"
          data-state="loading"
          className="p-md rounded bg-surface-container-low border border-outline-variant font-body text-body-md text-on-surface-variant"
        >
          Validando prazo legal RN-02 e gerando código de postagem...
        </div>
      )}

      {/* Estado 2: Empty */}
      {state === 'empty' && (
        <div
          role="status"
          data-state="empty"
          className="p-md rounded bg-warning-container border border-warning font-body text-body-md text-on-warning-container"
        >
          Descreva o motivo da devolução ou troca antes de enviar.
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
          {error.code === 'RETURN_WINDOW_EXPIRED' && error.deadline_at && (
            <p className="font-mono text-mono-sm tabular-nums">
              Prazo limite calculado: {new Date(error.deadline_at).toLocaleDateString('pt-BR')}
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
          <p className="font-title text-title-md">Solicitação registrada ({result.status}).</p>
          <p className="font-mono text-mono-md tabular-nums">
            Código de postagem: <strong>{result.tracking_code}</strong>
          </p>
        </div>
      )}
    </section>
  );
};
