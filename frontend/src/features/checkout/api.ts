// frontend/src/features/checkout/api.ts
import { apiRequest } from '@/services/apiClient';

export interface ReservationItemDto {
  skuId: number;
  quantity: number;
}

export interface ReserveStockResponse {
  orderId: string;
  status: 'AguardandoPagamento';
  requestId: string;
  reservations: Array<{
    skuId: number;
    reservedQuantity: number;
    remainingQuantity: number;
    version: number;
  }>;
}

export function reserveCheckoutStock(params: {
  channel: 'GUEST' | 'ACCOUNT';
  items: ReservationItemDto[];
  orderId: string;
}): Promise<ReserveStockResponse> {
  return apiRequest<ReserveStockResponse>('/api/checkout/reserve-stock', {
    method: 'POST',
    body: JSON.stringify({
      channel: params.channel,
      items: params.items,
      orderId: params.orderId,
    }),
  });
}
