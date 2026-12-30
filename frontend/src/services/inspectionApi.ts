import { ApiClientError, apiRequest } from './apiClient';
export interface ExchangeVoucherDto {
  voucher_id: string;
  code: string;
  order_id: string;
  return_id: string;
  initial_amount_cents: number;
  remaining_amount_cents: number;
  expires_at: string;
  status: 'ACTIVE' | 'EXHAUSTED' | 'EXPIRED' | 'BLOCKED';
}

export interface VoucherRedemptionDto {
  redemption_id: string;
  voucher_id: string;
  target_order_id: string | null;
  amount_cents: number;
  remaining_after_cents: number;
  idempotency_key: string | null;
  redeemed_by: string;
  created_at: string;
}

export interface ConfirmInspectionResponse {
  inspection_id: string;
  order_id: string;
  return_id: string;
  order_status: 'EmAuditoria' | 'VoucherEmitido';
  voucher_blocked: boolean;
  voucher: ExchangeVoucherDto | null;
  request_id?: string;
}

export interface RedeemVoucherResponse {
  voucher: ExchangeVoucherDto;
  redemption: VoucherRedemptionDto;
  idempotent_replay: boolean;
  request_id?: string;
}

export class InspectionApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly requestId: string
  ) {
    super(message);
    this.name = 'InspectionApiError';
  }
}

/**
 * Envia o laudo da conferência física (US10) para emissão de vale-troca ou bloqueio em auditoria.
 */
export async function confirmReturnInspection(params: {
  returnId: string;
  hasDiscrepancy: boolean;
  discrepancyNotes?: string;
  requestId: string;
}): Promise<ConfirmInspectionResponse> {
  try {
    return await apiRequest<ConfirmInspectionResponse>(
      `/returns/${encodeURIComponent(params.returnId)}/inspection-confirm`,
      {
        method: 'POST',
        requestId: params.requestId,
        body: JSON.stringify({
        has_discrepancy: params.hasDiscrepancy,
        divergencia: params.hasDiscrepancy,
        discrepancy_notes: params.discrepancyNotes,
        }),
      }
    );
  } catch (error) {
    if (!(error instanceof ApiClientError)) throw error;
    throw new InspectionApiError(
      error.status,
      error.code ?? (error.status === 403 ? 'FORBIDDEN' : 'INSPECTION_ERROR'),
      error.message,
      error.requestId || params.requestId
    );
  }
}

/**
 * Aplica utilização parcial (ou integral) do saldo residual de um vale-troca emitido na US10.
 */
export async function redeemExchangeVoucher(params: {
  code: string;
  amountCents: number;
  targetOrderId?: string;
  idempotencyKey?: string;
  requestId: string;
}): Promise<RedeemVoucherResponse> {
  try {
    return await apiRequest<RedeemVoucherResponse>(
      `/vouchers/${encodeURIComponent(params.code.trim().toUpperCase())}/redeem`,
      {
        method: 'POST',
        requestId: params.requestId,
        body: JSON.stringify({
        amount_cents: params.amountCents,
        target_order_id: params.targetOrderId,
        idempotency_key: params.idempotencyKey,
        }),
      }
    );
  } catch (error) {
    if (!(error instanceof ApiClientError)) throw error;
    throw new InspectionApiError(
      error.status,
      error.code ?? 'VOUCHER_REDEEM_ERROR',
      error.message,
      error.requestId || params.requestId
    );
  }
}


