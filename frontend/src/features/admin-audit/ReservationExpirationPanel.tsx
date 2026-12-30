import React, { useState } from 'react';
import {
  triggerReservationExpiration,
  type JobRunDto,
  type TriggerExpirationResponse,
} from './expirationApi';

export interface ReservationExpirationPanelProps {
  runs: JobRunDto[];
  onJobCompleted?: (result: TriggerExpirationResponse) => void;
}

type UiState = 'idle' | 'loading' | 'empty' | 'error' | 'success';

/**
 * Painel administrativo para auditoria e disparo manual do job de expiração de reservas (US07).
 * Alinhado aos tokens do Design System Cerrado MotoPeças.
 */
export const ReservationExpirationPanel: React.FC<ReservationExpirationPanelProps> = ({
  runs,
  onJobCompleted,
}) => {
  const [batchSize, setBatchSize] = useState(100);
  const [uiState, setUiState] = useState<UiState>(runs.length === 0 ? 'empty' : 'idle');
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [lastResult, setLastResult] = useState<TriggerExpirationResponse | null>(null);

  async function handleRunNow() {
    setUiState('loading');
    setErrorCode(null);
    setErrorMessage(null);

    try {
      const result = await triggerReservationExpiration(batchSize);
      setLastResult(result);
      setUiState('success');
      onJobCompleted?.(result);
    } catch (err) {
      const apiErr = err as { code?: string; status?: number; message?: string };
      setErrorCode(apiErr.code ?? 'JOB_ERROR');
      setErrorMessage(
        apiErr.status === 403
          ? 'Apenas administradores podem executar ou auditar a expiração de reservas.'
          : apiErr.message || 'Não foi possível executar o job de expiração.'
      );
      setUiState('error');
    }
  }

  return (
    <section
      aria-label="Expiração automática de reservas"
      data-state={uiState}
      className="bg-surface border border-outline-variant rounded-md p-xl text-on-surface flex flex-col gap-lg"
    >
      <div className="flex flex-wrap items-center justify-between gap-sm">
        <h2 className="font-title text-title-lg">Expiração de Reservas (30 min)</h2>
        <span className="rounded bg-secondary-container px-sm py-xs font-mono text-mono-sm text-on-secondary-container">
          US07 · Scheduler
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-md">
        <label className="flex items-center gap-sm font-body text-body-md text-on-surface-variant">
          <span>Lote máximo</span>
          <input
            type="number"
            min={1}
            max={500}
            value={batchSize}
            disabled={uiState === 'loading'}
            onChange={(e) => setBatchSize(Number(e.target.value))}
            className="min-h-[44px] w-24 rounded border border-outline-variant bg-surface px-md font-mono text-mono-md tabular-nums text-on-surface"
          />
        </label>
        <button
          type="button"
          disabled={uiState === 'loading'}
          onClick={handleRunNow}
          className="min-h-[44px] rounded bg-primary px-lg font-label text-label-lg text-on-primary hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {uiState === 'loading' ? 'Executando...' : 'Executar expiração agora'}
        </button>
      </div>

      {uiState === 'loading' && (
        <div className="flex flex-col gap-sm" role="status" aria-live="polite">
          <div className="h-4 w-2/3 animate-pulse rounded bg-surface-container-high" />
          <p className="font-body text-label-sm text-on-surface-variant">
            Cancelando reservas vencidas e devolvendo saldo ao estoque...
          </p>
        </div>
      )}

      {uiState === 'error' && errorMessage && (
        <div
          role="alert"
          data-error-code={errorCode ?? undefined}
          className="rounded-md border border-error bg-error-container p-lg text-on-error-container flex flex-col gap-xs"
        >
          {errorCode && <p className="font-mono text-mono-sm font-semibold">{errorCode}</p>}
          <p className="font-body text-body-md">{errorMessage}</p>
        </div>
      )}

      {uiState === 'success' && lastResult && (
        <div
          role="status"
          data-testid="expiration-job-summary"
          className="rounded-md border border-success bg-success-container p-lg text-on-success-container flex flex-col gap-xs"
        >
          <p className="font-title text-title-md">Execução concluída</p>
          <p className="font-mono text-mono-sm tabular-nums">
            job_run_id: {lastResult.job_run_id} | expired_count: {lastResult.expired_count} |
            duration_ms: {lastResult.duration_ms}
          </p>
        </div>
      )}

      {runs.length === 0 && uiState === 'empty' ? (
        <p className="font-body text-body-md text-on-surface-variant">
          Nenhuma execução registrada até o momento.
        </p>
      ) : (
        <ul className="divide-y divide-outline-variant font-mono text-mono-sm">
          {runs.map((run) => (
            <li key={run.job_run_id} className="flex items-center justify-between py-sm tabular-nums">
              <span className="text-on-surface-variant">{run.job_run_id}</span>
              <span className="text-on-surface">
                {run.expired_count} expirados · {run.duration_ms} ms · {run.status}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
};
