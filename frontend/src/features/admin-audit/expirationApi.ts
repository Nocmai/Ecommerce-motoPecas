import { ApiClientError, apiRequest } from '../../services/apiClient';

export interface JobRunDto {
  job_run_id: string;
  job_name: string;
  expired_count: number;
  duration_ms: number;
  status: "COMPLETED" | "FAILED";
  started_at: string;
  finished_at: string;
  error_message: string | null;
}

export interface TriggerExpirationResponse {
  job_run_id: string;
  job_name: string;
  expired_count: number;
  duration_ms: number;
  canceled_order_ids: string[];
  request_id: string;
}

interface ExpirationErrorPayload {
  code?: string;
  message?: string;
  request_id?: string;
}

function makeRequestId(explicit?: string): string {
  if (explicit) return explicit;
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `req-${Date.now()}`;
}

/**
 * Dispara manualmente o job de expiração de reservas (somente perfil admin).
 */
export async function triggerReservationExpiration(
  batchSize = 100,
  requestId?: string
): Promise<TriggerExpirationResponse> {
  const correlationId = makeRequestId(requestId);
  try {
    return await apiRequest<TriggerExpirationResponse>('/jobs/expire-reservations', {
      method: 'POST',
      requestId: correlationId,
      body: JSON.stringify({ batch_size: batchSize }),
    });
  } catch (error) {
    if (!(error instanceof ApiClientError)) throw error;
    throw Object.assign(new Error(error.message || 'Falha ao executar expiração de reservas.'), {
      code: error.code || (error.status === 403 ? 'FORBIDDEN' : 'JOB_ERROR'),
      status: error.status,
      requestId: error.requestId || correlationId,
    });
  }
}

/**
 * Lista execuções recentes do job de expiração (somente perfil admin).
 */
export async function fetchExpirationJobRuns(
  limit = 20,
  requestId?: string
): Promise<JobRunDto[]> {
  const correlationId = makeRequestId(requestId);
  try {
    const data = await apiRequest<{ runs?: JobRunDto[] }>(
      `/jobs/expire-reservations/runs?limit=${encodeURIComponent(limit)}`,
      { requestId: correlationId }
    );
    return data.runs ?? [];
  } catch (error) {
    if (!(error instanceof ApiClientError)) throw error;
    throw Object.assign(new Error(error.message || 'Falha ao consultar execuções do job.'), {
      code: error.code || (error.status === 403 ? 'FORBIDDEN' : 'JOB_ERROR'),
      status: error.status,
      requestId: error.requestId || correlationId,
    });
  }
}

