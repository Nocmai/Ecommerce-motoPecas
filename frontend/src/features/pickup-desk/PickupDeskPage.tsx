import React, { useEffect, useState } from 'react';
import {
  fetchExpirationJobRuns,
  type JobRunDto,
} from '../admin-audit/expirationApi';
import { ReservationExpirationPanel } from '../admin-audit/ReservationExpirationPanel';
import {
  CounterPickupPanel,
  type CounterPickupOrderSummary,
} from './CounterPickupPanel';
import { apiRequest } from '../../services/apiClient';

export interface PickupDeskPageProps {
  actorId?: string;
  actorRole?: string;
}

/**
 * Tela de Balcão de Retirada (`pickup-desk` US06b) + auditoria do job de expiração (US07),
 * conectada ao PostgreSQL via `GET /api/orders/pickup-queue` e `GET /jobs/expire-reservations/runs`.
 */
export const PickupDeskPage: React.FC<PickupDeskPageProps> = ({
  actorId = 'Carlos Silva (#OP-04)',
  actorRole = 'atendente',
}) => {
  const [queue, setQueue] = useState<CounterPickupOrderSummary[]>([]);
  const [runs, setRuns] = useState<JobRunDto[]>([]);
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedOrderId, setSelectedOrderId] = useState<string>('');
  const [queueSyncError, setQueueSyncError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function loadOperationalData() {
      try {
        const data = await apiRequest<{ orders?: CounterPickupOrderSummary[] }>('/api/orders/pickup-queue');
        if (!cancelled) {
          const orders = data.orders ?? [];
          setQueue(orders);
          setSelectedOrderId(orders[0]?.orderId ?? '');
          setQueueSyncError(null);
        }
      } catch (err) {
        if (!cancelled) {
          setQueueSyncError(
            err instanceof Error
              ? `Fila do banco indisponível (${err.message}).`
              : 'Fila do banco indisponível.'
          );
        }
      }

      if (actorRole === 'admin') {
        try {
          const jobRuns = await fetchExpirationJobRuns(10);
          if (!cancelled) {
            setRuns(jobRuns);
          }
        } catch {
          // Mantém lista vazia em falha pontual de consulta.
        }
      }
    }

    void loadOperationalData();
    return () => {
      cancelled = true;
    };
  }, [actorRole]);

  const filteredQueue = queue.filter((item) => {
    const query = searchTerm.trim().toLowerCase();
    if (!query) return true;
    return (
      item.orderId.toLowerCase().includes(query) ||
      (item.orderCode ?? '').toLowerCase().includes(query)
    );
  });
  const selectedOrder =
    filteredQueue.find((o) => o.orderId === selectedOrderId) ?? filteredQueue[0] ?? null;

  return (
    <div className="flex flex-col gap-xl">
      <section className="flex flex-wrap items-center justify-between gap-md">
        <div className="flex flex-col gap-xs">
          <h1 className="font-headline text-display-lg-mobile lg:text-headline-lg text-on-surface">
            Balcão de Retirada · pickup-desk
          </h1>
          <p className="font-body text-body-md text-on-surface-variant">
            Conferência de reserva, recebimento presencial e baixa de estoque (RN-01).
          </p>
        </div>
        {queueSyncError && (
          <span className="px-md py-xs rounded bg-warning-container border border-warning text-on-warning-container font-mono text-mono-sm">
            {queueSyncError}
          </span>
        )}
      </section>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-xl items-start">
        <section className="lg:col-span-4 bg-surface border border-outline-variant rounded-md p-lg flex flex-col gap-lg">
          <label className="flex flex-col gap-xs">
            <span className="font-label text-label-lg text-on-surface">Buscar por order_id</span>
            <div className="relative flex items-center">
              <span
                aria-hidden="true"
                className="material-symbols-outlined text-[20px] text-on-surface-variant absolute left-md pointer-events-none"
              >
                search
              </span>
              <input
                type="search"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder="ORD-2026-0091"
                className="w-full min-h-[44px] pl-[40px] pr-md rounded border border-outline-variant bg-surface text-on-surface font-mono text-mono-md tabular-nums focus:border-primary focus:ring-1 focus:ring-primary"
              />
            </div>
          </label>

          <div className="flex flex-col gap-sm">
            <h2 className="font-label text-label-sm text-on-surface-variant uppercase">
              Fila de Retirada (Senador Canedo)
            </h2>
            <div className="border border-outline-variant rounded overflow-hidden">
              <table className="w-full text-left border-collapse">
                <thead className="bg-surface-container-low border-b border-outline-variant">
                  <tr>
                    <th scope="col" className="px-md py-sm font-label text-label-sm text-on-surface-variant">
                      Pedido
                    </th>
                    <th scope="col" className="px-md py-sm font-label text-label-sm text-on-surface-variant">
                      Status
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-outline-variant">
                  {filteredQueue.map((item) => {
                    const active = selectedOrder?.orderId === item.orderId;
                    return (
                      <tr
                        key={item.orderId}
                        onClick={() => setSelectedOrderId(item.orderId)}
                        className={`cursor-pointer ${
                          active ? 'bg-secondary-container' : 'hover:bg-surface-container-low'
                        }`}
                      >
                        <td className="px-md py-md font-mono text-mono-sm tabular-nums text-on-surface">
                          {item.orderCode ?? item.orderId.slice(0, 8)}
                        </td>
                        <td className="px-md py-md font-label text-label-sm text-on-surface-variant">
                          {item.status} ({item.fulfillmentMode})
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </section>

        <div className="lg:col-span-8 flex flex-col gap-xl">
          <CounterPickupPanel
            order={selectedOrder}
            actorId={actorId}
            onPickupConfirmed={(receipt) => {
              setQueue((prev) =>
                prev.map((row) =>
                  row.orderId === receipt.order_id ? { ...row, status: receipt.current_state } : row
                )
              );
            }}
          />

          <ReservationExpirationPanel runs={runs} />
        </div>
      </div>
    </div>
  );
};
