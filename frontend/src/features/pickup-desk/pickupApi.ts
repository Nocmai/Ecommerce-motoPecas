export interface PickupConfirmRequest {
  payment_settled: boolean;
  payment_method?: "PIX" | "CARD" | "CASH";
  amount_paid?: number;
  transaction_reference?: string;
  target_state?: "EmSeparacao" | "Entregue";
}

export interface PickupConfirmResponse {
  order_id: string;
  previous_state: string;
  current_state: "EmSeparacao" | "Entregue";
  actor_id: string;
  payment_settled: boolean;
  request_id: string;
}

export interface PickupApiError {
  code: string;
  message: string;
  request_id?: string;
}

/**
 * Envia a confirmação de retirada e quitação no balcão para o back-end (US06b / RN-01).
 * Propaga `X-Request-Id` para correlação nos logs JSON estruturados (RNF-02).
 *
 * @throws {Error} Erro enriquecido com `code`, `status` e `requestId` em respostas HTTP não-2xx.
 */
export async function confirmOrderPickup(
  orderId: string,
  payload: PickupConfirmRequest,
  requestId: string
): Promise<PickupConfirmResponse> {
  return apiRequest<PickupConfirmResponse>(
    `/orders/${encodeURIComponent(orderId)}/pickup-confirm`,
    {
      method: 'POST',
      requestId,
      body: JSON.stringify(payload),
    }
  );
}
import { apiRequest } from '../../services/apiClient';

