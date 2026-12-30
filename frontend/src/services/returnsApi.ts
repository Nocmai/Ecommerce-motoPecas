export type ReturnRequestType = 'DEVOLUCAO' | 'TROCA';
import { ApiClientError, apiRequest } from './apiClient';
import type { ExchangeVoucherDto } from './inspectionApi';
export interface CreateReturnResponse {
  return_id: string;
  order_id: string;
  request_type: ReturnRequestType;
  status: 'SolicitacaoTroca';
  tracking_code: string;
  deadline_at: string;
  idempotent_replay: boolean;
}

export interface ActiveReturnRequest {
  returnId: string;
  orderId: string;
  orderCode: string;
  requestType: ReturnRequestType;
  reason?: string;
  itemSummary?: string;
  items?: Array<{ skuId: string | number; skuCode: string; quantity: number }>;
  originalAmountCents: number;
  trackingCode: string;
  currentStatus: string;
  returnStatus?: string;
  deadlineAt: string;
  windowDaysLimit?: number;
  inspection: {
    inspection_id: string;
    has_discrepancy: boolean;
    discrepancy_notes: string | null;
  } | null;
  voucher: ExchangeVoucherDto | null;
}

export async function listActiveReturnRequests(): Promise<{ returns: ActiveReturnRequest[] }> {
  return apiRequest<{ returns: ActiveReturnRequest[] }>('/api/returns/active');
}

export interface ReturnApiError {
  code: string;
  message: string;
  status: number;
  deadline_at?: string;
  requestId: string | null;
}

/**
 * Envia solicitação de devolução (7d) ou troca (30d) para a US09.
 */
export async function createReturnRequest(params: {
  orderId: string;
  requestType: ReturnRequestType;
  reason: string;
  requestId: string;
}): Promise<CreateReturnResponse> {
  try {
    return await apiRequest<CreateReturnResponse>(
      `/orders/${encodeURIComponent(params.orderId)}/returns`,
      {
        method: 'POST',
        requestId: params.requestId,
        body: JSON.stringify({
      request_type: params.requestType,
      reason: params.reason,
        }),
      }
    );
  } catch (error) {
    if (!(error instanceof ApiClientError)) throw error;
    const err: ReturnApiError = {
      code: error.code ?? 'RETURN_REQUEST_FAILED',
      message: error.message,
      status: error.status,
      deadline_at:
        typeof error.payload.deadline_at === 'string' ? error.payload.deadline_at : undefined,
      requestId: error.requestId,
    };
    throw err;
  }
}


