import { ApiClientError, apiRequest } from './apiClient';

export interface CartItem {
  skuId: number;
  name: string;
  quantity: number;
  priceCents: number;
}

export interface CartResponse {
  sessionId: string;
  items: CartItem[];
  createdAt: string;
  expiresAt: string;
}

export async function fetchCart(sessionId: string): Promise<CartResponse | null> {
  try {
    return await apiRequest<CartResponse>(`/api/carts/${encodeURIComponent(sessionId)}`);
  } catch (error: unknown) {
    if (error instanceof ApiClientError && error.status === 404) return null;
    throw error;
  }
}

export async function saveCart(sessionId: string, items: CartItem[]): Promise<CartResponse> {
  return apiRequest<CartResponse>(`/api/carts/${encodeURIComponent(sessionId)}`, {
    method: 'PUT',
    body: JSON.stringify({ items }),
  });
}

export async function clearCart(sessionId: string): Promise<void> {
  await apiRequest<void>(`/api/carts/${encodeURIComponent(sessionId)}`, {
    method: 'DELETE',
  });
}
