import React, { useEffect, useState } from 'react';
import { ApiClientError, apiRequest } from '../services/apiClient';
import { CancelOrderPanel } from './orders/CancelOrderPanel';
import { ReturnRequestPanel } from './returns/ReturnRequestPanel';

interface CustomerOrder {
  orderId: string;
  orderCode: string;
  status: string;
  fulfillmentMode: string;
  paymentStatus: 'PENDING' | 'PAID' | 'REFUND_PENDING' | 'REFUNDED';
  totalCents: number;
  createdAt: string;
  deliveredAt: string | null;
}

interface ActiveReturn {
  returnId: string;
  orderId: string;
  trackingCode: string;
  currentStatus: string;
  deadlineAt: string;
}

interface ReturnRequestResponse {
  return_id: string;
  status: string;
  tracking_code: string;
  deadline_at: string;
}

interface CancellationResponse {
  status: string;
  refund_status: 'NOT_REQUIRED' | 'PENDING' | 'REFUNDED';
}

type OrderAction = { orderId: string; type: 'cancel' | 'return' };

const CANCELLABLE_STATUSES = new Set([
  'AguardandoPagamento',
  'PendentePix',
  'PagamentoAprovado',
  'EmSeparacao',
  'PendenteRetirada',
]);

function formatBrl(cents: number): string {
  return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(cents / 100);
}

export const MyOrdersPage: React.FC = () => {
  const [orders, setOrders] = useState<CustomerOrder[]>([]);
  const [activeReturns, setActiveReturns] = useState<ActiveReturn[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [returnsError, setReturnsError] = useState<string | null>(null);
  const [action, setAction] = useState<OrderAction | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  async function loadOrders(showLoading: boolean) {
    if (showLoading) setLoading(true);
    setError(null);
    try {
      // O endpoint deriva o proprietário da sessão; a página não envia nem escolhe o ID da conta.
      const response = await apiRequest<{ orders: CustomerOrder[] }>('/api/orders/mine');
      setOrders(response.orders);
    } catch (cause) {
      setError(
        cause instanceof ApiClientError && cause.status === 401
          ? 'Entre na sua conta para consultar seus pedidos.'
          : cause instanceof Error
            ? cause.message
            : 'Não foi possível carregar seus pedidos.'
      );
    }

    try {
      const response = await apiRequest<{ returns: ActiveReturn[] }>('/api/returns/active');
      setActiveReturns(response.returns);
      setReturnsError(null);
    } catch (cause) {
      setReturnsError(
        cause instanceof Error ? cause.message : 'Não foi possível carregar as devoluções.'
      );
    } finally {
      if (showLoading) setLoading(false);
    }
  }

  useEffect(() => {
    void loadOrders(true);
  }, []);

  return (
    <section className="flex flex-col gap-lg" aria-label="Meus pedidos">
      <h1 className="font-headline text-headline-lg">Meus pedidos</h1>
      {error && <p role="alert" className="rounded border border-error bg-error-container p-md text-on-error-container">{error}</p>}
      {returnsError && <p role="alert" className="rounded border border-error bg-error-container p-md text-on-error-container">Não foi possível atualizar o rastreio das devoluções: {returnsError}</p>}
      {feedback && <p role="status" className="rounded border border-secondary bg-secondary-container p-md text-on-secondary-container">{feedback}</p>}
      {loading ? (
        <p role="status">Carregando pedidos...</p>
      ) : orders.length ? (
        <ul className="divide-y divide-outline-variant rounded-md border border-outline-variant bg-surface">
          {orders.map((order) => (
            <li key={order.orderId} className="flex flex-wrap items-center justify-between gap-md p-lg">
              <div className="flex min-w-[220px] flex-col gap-xs">
                <h2 className="font-title text-title-md">{order.orderCode}</h2>
                <p className="font-body text-body-sm text-on-surface-variant">
                  {order.status} · {order.fulfillmentMode} · Pagamento {
                    order.paymentStatus === 'PAID'
                      ? 'aprovado'
                      : order.paymentStatus === 'REFUND_PENDING'
                        ? 'estorno pendente'
                        : order.paymentStatus === 'REFUNDED'
                          ? 'estornado'
                          : 'pendente'
                  }
                </p>
                {activeReturns
                  .filter((returnRequest) => returnRequest.orderId === order.orderId)
                  .map((returnRequest) => (
                    <p key={returnRequest.returnId} className="font-body text-body-sm text-on-surface-variant">
                      Devolução: {returnRequest.currentStatus} · Rastreio {returnRequest.trackingCode} ·
                      prazo até {new Date(returnRequest.deadlineAt).toLocaleDateString('pt-BR')}
                    </p>
                  ))}
              </div>
              <div className="flex flex-wrap items-center justify-end gap-md">
                <div className="text-right">
                  <p className="font-mono text-mono-md">{formatBrl(order.totalCents)}</p>
                  <time className="font-body text-body-sm text-on-surface-variant" dateTime={order.createdAt}>
                    {new Date(order.createdAt).toLocaleDateString('pt-BR')}
                  </time>
                </div>
                {CANCELLABLE_STATUSES.has(order.status) && (
                  <button
                    type="button"
                    onClick={() => {
                      setAction((previous) =>
                        previous?.orderId === order.orderId && previous.type === 'cancel'
                          ? null
                          : { orderId: order.orderId, type: 'cancel' }
                      );
                    }}
                    className="min-h-[44px] rounded border border-outline-variant px-lg font-label text-label-lg text-on-surface disabled:opacity-50"
                  >
                    Cancelar pedido
                  </button>
                )}
                {order.status === 'Entregue' &&
                  !activeReturns.some((returnRequest) => returnRequest.orderId === order.orderId) && (
                    <button
                      type="button"
                      onClick={() => {
                        setAction((previous) =>
                          previous?.orderId === order.orderId && previous.type === 'return'
                            ? null
                            : { orderId: order.orderId, type: 'return' }
                        );
                      }}
                      className="min-h-[44px] rounded bg-primary px-lg font-label text-label-lg text-on-primary disabled:opacity-50"
                    >
                      Pedir devolução
                    </button>
                  )}
              </div>
              {action?.orderId === order.orderId && action.type === 'cancel' && (
                <div className="flex w-full flex-col gap-sm">
                  <CancelOrderPanel orderId={order.orderId} isGuest={false} />
                  <button
                    type="button"
                    onClick={() => {
                      setAction(null);
                      void loadOrders(false);
                    }}
                    className="min-h-[44px] w-fit rounded border border-outline-variant px-lg font-label text-label-lg"
                  >
                    Voltar e atualizar pedidos
                  </button>
                </div>
              )}
              {action?.orderId === order.orderId && action.type === 'return' && (
                <div className="flex w-full flex-col gap-sm">
                  <ReturnRequestPanel
                    orderId={order.orderId}
                    onReturnCreated={(result) => {
                      setFeedback(
                        `Devolução solicitada para ${order.orderCode}. Código de postagem: ${result.tracking_code}.`
                      );
                      setAction(null);
                      void loadOrders(false);
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => setAction(null)}
                    className="min-h-[44px] w-fit rounded border border-outline-variant px-lg font-label text-label-lg"
                  >
                    Voltar
                  </button>
                </div>
              )}
            </li>
          ))}
        </ul>
      ) : (
        !error && <p className="rounded border border-outline-variant bg-surface p-lg">Você ainda não possui pedidos.</p>
      )}
    </section>
  );
};
