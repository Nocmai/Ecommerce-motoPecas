import React, { useRef, useState } from 'react';
import { apiRequest } from '../services/apiClient';
import { CheckoutCustomerForm } from './checkout/CheckoutCustomerForm';
import { PaymentMethodPanel, type PaymentIntentResponse } from './checkout/PaymentMethodPanel';
import { StockReservationPanel } from './checkout/StockReservationPanel';
import type { ReservationItemDto } from './checkout/api';

export interface CheckoutPageProps {
  items?: ReservationItemDto[];
  amountCents?: number;
  channel?: 'GUEST' | 'ACCOUNT';
  onOutOfStock?: () => Promise<void>;
  notice?: string | null;
  resetCart: () => Promise<void>;
  onNavigate: (route: 'catalog') => void;
}

/**
 * Visão unificada de Checkout (US05a + US05b + US06a) seguindo o layout 7/5 do wireframe Stitch.
 */
export const CheckoutPage: React.FC<CheckoutPageProps> = ({
  items = [],
  amountCents = 0,
  channel = 'GUEST',
  onOutOfStock,
  notice,
  resetCart,
  onNavigate,
}) => {
  const [checkoutOrderId, setCheckoutOrderId] = useState<string>('');
  const [reservedOrderId, setReservedOrderId] = useState<string>('');
  const [completedOrderId, setCompletedOrderId] = useState<string | null>(null);
  const [fulfillmentMode, setFulfillmentMode] = useState<'FRETE_NACIONAL' | 'MOTOBOY' | 'BALCAO'>('BALCAO');
  const [shippingOptions, setShippingOptions] = useState<Array<{ id: string | number; name?: string; price: number }>>([]);
  const [shippingError, setShippingError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const registrationRequestIdRef = useRef<string | null>(null);

  async function completeOrder(orderId: string): Promise<void> {
    if (completedOrderId || isSubmitting) return;
    setIsSubmitting(true);
    try {
      await resetCart();
      setCheckoutOrderId('');
      setReservedOrderId('');
      setShippingOptions([]);
      setShippingError(null);
      setCompletedOrderId(orderId);
    } finally {
      setIsSubmitting(false);
    }
  }

  if (completedOrderId) {
    return (
      <section
        role="status"
        data-testid="checkout-order-completed"
        className="rounded-md border border-success bg-success-container p-xl text-on-success-container flex flex-col gap-md"
      >
        <h1 className="font-headline text-headline-lg">Pedido confirmado!</h1>
        <p className="font-body text-body-md">
          Número do pedido: <span className="font-mono text-mono-md">{completedOrderId}</span>
        </p>
        <button
          type="button"
          onClick={() => onNavigate('catalog')}
          className="min-h-[48px] w-fit rounded bg-primary px-xl text-on-primary font-label text-label-lg hover:opacity-90"
        >
          Voltar à loja
        </button>
      </section>
    );
  }

  return (
    <div className="flex flex-col gap-xl">
      <section className="flex flex-col gap-xs">
        <h1 className="font-headline text-display-lg-mobile lg:text-headline-lg text-on-surface">
          Finalizar Compra, LGPD &amp; Reserva Atômica
        </h1>
        <p className="font-body text-body-md text-on-surface-variant">
          Validação de CPF, aceite LGPD imutável, soft-lock de estoque e pagamento Pix/Cartão.
        </p>
      </section>
      {notice && (
        <p role="status" className="rounded border border-secondary bg-secondary-container p-md text-on-secondary-container">
          {notice}
        </p>
      )}
      {checkoutOrderId && (
        <p role="status" className="rounded border border-outline-variant bg-surface p-md">
          Pedido iniciado. Após reservar o estoque, acompanhe o andamento em{' '}
          <a href="/meus-pedidos" className="font-label text-primary underline">
            Meus pedidos
          </a>
          .
        </p>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-xl items-start">
        <div className="lg:col-span-7 bg-surface border border-outline-variant rounded-md p-xl">
          <CheckoutCustomerForm
            consentVersion="LGPD-v2.4"
            hasCartItems={items.length > 0}
            onSubmitRegistration={async (payload) => {
              if (!registrationRequestIdRef.current) {
                registrationRequestIdRef.current = crypto.randomUUID();
              }
              const created = await apiRequest<{
                request_id: string;
                order_id: string;
                consent_timestamp: string;
                consent_version: string;
              }>('/api/checkout/orders', {
                method: 'POST',
                requestId: registrationRequestIdRef.current ?? undefined,
                body: JSON.stringify({
                  full_name: payload.fullName,
                  cpf: payload.cpf,
                  email: payload.email,
                  phone: payload.phone,
                  address: {
                    street: payload.address.street,
                    number: payload.address.number,
                    complement: payload.address.complement,
                    neighborhood: payload.address.neighborhood,
                    city: payload.address.city,
                    state: payload.address.state,
                    zip_code: payload.address.zipCode,
                  },
                  lgpd_consent: payload.lgpdConsent,
                  consent_version: payload.consentVersion,
                  fulfillment_mode: payload.fulfillmentMode,
                  items: items.map((i) => ({
                    sku_variant_id: String(i.skuId),
                    quantity: i.quantity,
                  })),
                }),
              });

              setFulfillmentMode(payload.fulfillmentMode);
              setShippingError(null);
              if (payload.fulfillmentMode === 'FRETE_NACIONAL') {
                try {
                  const quote = await apiRequest<{ options: Array<{ id: string | number; name?: string; price: number }> }>(
                    '/api/shipping/quote',
                    {
                      method: 'POST',
                      body: JSON.stringify({
                        destination: { postalCode: payload.address.zipCode },
                        items: items.map((item) => ({
                          productId: String(item.skuId),
                          quantity: item.quantity,
                        })),
                      }),
                    }
                  );
                  setShippingOptions(quote.options);
                } catch (error) {
                  setShippingOptions([]);
                  setShippingError(error instanceof Error ? error.message : 'Frete nacional indisponível.');
                }
              } else {
                setShippingOptions([]);
              }

              setCheckoutOrderId(created.order_id);
              setReservedOrderId('');
              return {
                requestId: created.request_id,
                consentId: created.order_id,
                consentTimestamp: created.consent_timestamp,
                consentVersion: created.consent_version,
                nextStep: 'STOCK_RESERVATION',
                orderId: created.order_id,
              };
            }}
          />
        </div>
        {shippingOptions.length > 0 && (
          <section role="status" className="rounded border border-outline-variant bg-surface p-md">
            <p className="font-title text-title-md">Opções de frete nacional</p>
            <ul className="mt-sm flex flex-wrap gap-sm">
              {shippingOptions.map((option) => (
                <li key={String(option.id)} className="rounded border border-outline-variant px-md py-sm">
                  {option.name ?? `Serviço ${option.id}`}: R$ {option.price.toFixed(2).replace('.', ',')}
                </li>
              ))}
            </ul>
          </section>
        )}
        {shippingError && (
          <p role="alert" className="rounded border border-error bg-error-container p-md text-on-error-container">
            {shippingError}
          </p>
        )}

        <aside className="lg:col-span-5 flex flex-col gap-lg">
          <StockReservationPanel
            channel={channel}
            items={items}
            orderId={checkoutOrderId}
            onOutOfStock={onOutOfStock}
            onOrderReserved={(orderId) => setReservedOrderId(orderId)}
          />

          <PaymentMethodPanel
            orderId={reservedOrderId}
            amountCents={amountCents}
            fulfillmentMode={fulfillmentMode}
            onOutOfStock={onOutOfStock}
            onCreateIntent={(payload) =>
              apiRequest<PaymentIntentResponse>('/api/payments/intents', {
                method: 'POST',
                body: JSON.stringify(payload),
              })
            }
            onOrderCompleted={completeOrder}
            onSelectPickupPayment={async (orderId) => {
              await apiRequest(`/api/checkout/orders/${orderId}/pickup-payment`, {
                method: 'POST',
              });
            }}
          />
        </aside>
      </div>
    </div>
  );
};
