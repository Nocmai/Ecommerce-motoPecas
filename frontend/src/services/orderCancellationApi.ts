import { ApiClientError, apiRequest } from './apiClient';
export interface CancelOrderResponse {
  order_id: string;
  status: 'Cancelado';
  refund_status: 'NOT_REQUIRED' | 'PENDING' | 'REFUNDED';
  refund_reference: string | null;
  inventory_restored: boolean;
}

export interface CancellationApiError {
  code: string;
  message: string;
  status: number;
  requestId: string | null;
}

/**
 * Solicita o cancelamento e estorno de um pedido (US08), preservando X-Request-Id.
 */
export async function cancelOrderRequest(params: {
  orderId: string;
  requestId: string;
  reason?: string;
  guestToken?: string;
  guestOtp?: string;
}): Promise<CancelOrderResponse> {
  try {
    return await apiRequest<CancelOrderResponse>(
      `/orders/${encodeURIComponent(params.orderId)}/cancel`,
      {
        method: 'POST',
        requestId: params.requestId,
        body: JSON.stringify({
          reason: params.reason,
          guest_token: params.guestToken,
          guest_otp: params.guestOtp,
        }),
      }
    );
  } catch (error) {
    if (!(error instanceof ApiClientError)) throw error;
    const err: CancellationApiError = {
      code: error.code ?? 'CANCEL_FAILED',
      message: error.message,
      status: error.status,
      requestId: error.requestId,
    };
    throw err;
  }
}


