// frontend/src/features/checkout/StockReservationPanel.tsx
'use client';

import React, { useState } from 'react';
import { ApiClientError } from '@/services/apiClient';
import { isOutOfStockError } from './stockError';
import {
  reserveCheckoutStock,
  ReservationItemDto,
  ReserveStockResponse,
} from './api';

type UiState = 'idle' | 'loading' | 'empty' | 'error' | 'success';

interface StockReservationPanelProps {
  channel: 'GUEST' | 'ACCOUNT';
  items: ReservationItemDto[];
  orderId?: string;
  onOutOfStock?: () => Promise<void>;
  onOrderReserved?: (orderId: string) => void;
}

/**
 * Painel de reserva atômica com optimistic locking (`version + retry`, US05b),
 * alinhado aos tokens do Design System Cerrado MotoPeças.
 */
export function StockReservationPanel({
  channel,
  items,
  orderId,
  onOutOfStock,
  onOrderReserved,
}: StockReservationPanelProps) {
  const [state, setState] = useState<UiState>(items.length === 0 ? 'empty' : 'idle');
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [reservation, setReservation] = useState<ReserveStockResponse | null>(null);
  const [availabilityUnknown, setAvailabilityUnknown] = useState(false);

  async function revalidateAvailability(): Promise<void> {
    if (!onOutOfStock) {
      setAvailabilityUnknown(true);
      throw new Error('Revalidação de estoque não está disponível.');
    }
    await onOutOfStock();
    setAvailabilityUnknown(false);
  }

  async function handleReserve() {
    if (items.length === 0) {
      setState('empty');
      return;
    }
    if (!orderId) {
      setState('error');
      setErrorCode('ORDER_REQUIRED');
      setErrorMessage('Informe os dados do pedido antes de reservar o estoque.');
      return;
    }

    setState('loading');
    setErrorCode(null);
    setErrorMessage(null);
    setAvailabilityUnknown(false);

    try {
      const result = await reserveCheckoutStock({ channel, items, orderId });
      setReservation(result);
      setState('success');
      onOrderReserved?.(result.orderId);
    } catch (err) {
      if (err instanceof ApiClientError) {
        const outOfStock = isOutOfStockError({ code: err.code });
        setErrorCode(outOfStock ? 'OUT_OF_STOCK' : err.code);
        if (outOfStock) {
          try {
            await revalidateAvailability();
            setErrorMessage(
              'O estoque mudou. O carrinho foi revalidado; confira os itens antes de tentar novamente.'
            );
          } catch {
            setAvailabilityUnknown(true);
            setErrorCode('STOCK_REVALIDATION_UNAVAILABLE');
            setErrorMessage(
              'Não foi possível confirmar a disponibilidade do estoque no momento. Tente novamente em instantes.'
            );
          }
        } else {
          setErrorMessage(err.message);
        }
      } else {
        const plainErr = err as { status?: number; code?: string; error?: string; message?: string };
        if (isOutOfStockError(plainErr ?? {})) {
          setErrorCode('OUT_OF_STOCK');
          try {
            await revalidateAvailability();
            setErrorMessage(
              'O estoque mudou. O carrinho foi revalidado; confira os itens antes de tentar novamente.'
            );
          } catch {
            setAvailabilityUnknown(true);
            setErrorCode('STOCK_REVALIDATION_UNAVAILABLE');
            setErrorMessage(
              'Não foi possível confirmar a disponibilidade do estoque no momento. Tente novamente em instantes.'
            );
          }
        } else {
          setErrorCode(plainErr?.code ?? 'NETWORK_ERROR');
          setErrorMessage(plainErr?.message ?? 'Não foi possível concluir a reserva.');
        }
      }
      setState('error');
    }
  }

  async function handleRetryRevalidation() {
    setErrorMessage(null);
    try {
      await revalidateAvailability();
      setErrorCode(null);
      setState('idle');
    } catch {
      setAvailabilityUnknown(true);
      setErrorCode('STOCK_REVALIDATION_UNAVAILABLE');
      setErrorMessage(
        'Não foi possível confirmar a disponibilidade do estoque no momento. Tente novamente em instantes.'
      );
      setState('error');
    }
  }

  if (state === 'empty' || items.length === 0) {
    return (
      <section
        data-state="empty"
        className="bg-surface border border-outline-variant rounded-md p-xl text-on-surface flex flex-col gap-xs"
      >
        <h2 className="font-title text-title-lg">Reserva de Estoque (Soft Lock)</h2>
        <p className="font-body text-body-md text-on-surface-variant">
          Nenhum item selecionado para reserva. Adicione um SKU ao carrinho.
        </p>
      </section>
    );
  }

  return (
    <section
      data-state={state}
      className="bg-surface border border-outline-variant rounded-md p-xl text-on-surface flex flex-col gap-lg"
    >
      <div className="flex items-center justify-between gap-sm">
        <h2 className="font-title text-title-lg">Reserva de Estoque (Soft Lock)</h2>
        <span className="rounded bg-secondary-container px-sm py-xs font-mono text-mono-sm text-on-secondary-container">
          version + retry
        </span>
      </div>

      <ul className="divide-y divide-outline-variant font-body text-body-md tabular-nums">
        {items.map((item) => (
          <li key={item.skuId} className="py-sm flex justify-between items-center">
            <span className="font-mono text-mono-sm">SKU #{item.skuId}</span>
            <span className="font-mono text-mono-md">Qtd: {item.quantity}</span>
          </li>
        ))}
      </ul>

      {state === 'loading' && (
        <div className="flex flex-col gap-sm" aria-live="polite">
          <div className="h-4 w-3/4 animate-pulse rounded bg-surface-container-high" />
          <p className="font-body text-label-sm text-on-surface-variant">
            Reservando estoque em transação atômica...
          </p>
        </div>
      )}

      {state === 'error' && (
        <div
          role="alert"
          className="rounded-md border border-error bg-error-container p-lg text-on-error-container flex flex-col gap-xs"
        >
          <p className="font-mono text-mono-sm font-semibold">{errorCode}</p>
          <p className="font-body text-body-md">{errorMessage}</p>
          {availabilityUnknown && (
            <button
              type="button"
              onClick={() => void handleRetryRevalidation()}
              className="mt-xs min-h-[44px] w-fit rounded bg-error px-lg font-label text-label-lg text-on-error"
            >
              Tentar novamente
            </button>
          )}
        </div>
      )}

      {state === 'success' && reservation && (
        <div
          role="status"
          className="rounded-md border border-success bg-success-container p-lg text-on-success-container flex flex-col gap-xs"
        >
          <p className="font-title text-title-md">Pedido reservado: {reservation.status}</p>
          <p className="font-mono text-mono-sm">Order ID: {reservation.orderId}</p>
        </div>
      )}

      <button
        type="button"
        disabled={state === 'loading' || !orderId || availabilityUnknown}
        onClick={handleReserve}
        className="min-h-[48px] w-full rounded bg-primary px-xl text-on-primary font-label text-label-lg hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {state === 'loading'
          ? 'Processando reserva...'
          : orderId
            ? 'Confirmar e Reservar Estoque'
            : 'Informe os dados para continuar'}
      </button>
    </section>
  );
}
