/** Exibe o carrinho e encaminha alterações de quantidade e navegação ao componente raiz. */
import React from 'react';
import type { CartItem } from '../../services/cartApi';

interface CartPageProps {
  items: CartItem[];
  stockBySku: Record<number, number>;
  stockLoading: boolean;
  notice?: string | null;
  onChangeQuantity: (skuId: number, quantity: number) => void;
  onRemove: (skuId: number) => void;
  onGoToCatalog: () => void;
  onGoToCheckout: () => void;
}

function formatPrice(cents: number): string {
  return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(cents / 100);
}

export const CartPage: React.FC<CartPageProps> = ({
  items,
  stockBySku,
  stockLoading,
  notice,
  onChangeQuantity,
  onRemove,
  onGoToCatalog,
  onGoToCheckout,
}) => (
  <section className="flex flex-col gap-lg" aria-label="Carrinho de compras">
    <div>
      <h1 className="font-headline text-display-lg-mobile lg:text-headline-lg text-on-surface">
        Carrinho
      </h1>
      {notice && (
        <p role="status" className="mt-sm rounded border border-error bg-error-container p-md text-on-error-container">
          {notice}
        </p>
      )}
    </div>

    {items.length === 0 ? (
      <div className="rounded-md border border-outline-variant bg-surface p-xl">
        <p className="font-body text-body-md text-on-surface-variant">
          Seu carrinho está vazio. Os itens sem estoque foram removidos; consulte a disponibilidade novamente antes de comprar.
        </p>
        <button
          type="button"
          onClick={onGoToCatalog}
          className="mt-lg min-h-[44px] rounded bg-primary px-lg font-label text-label-lg text-on-primary"
        >
          Voltar ao catálogo
        </button>
      </div>
    ) : (
      <>
        <ul className="divide-y divide-outline-variant rounded-md border border-outline-variant bg-surface">
          {items.map((item) => {
            const stockQty = stockBySku[item.skuId];
            const canChangeQuantity = !stockLoading && stockQty !== undefined && stockQty > 0;

            return (
              <li key={item.skuId} className="flex flex-wrap items-center justify-between gap-md p-lg">
                <div>
                  <p className="font-label text-label-lg">{item.name}</p>
                  <p className="font-mono text-mono-sm text-on-surface-variant">
                    SKU #{item.skuId}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-md">
                  <label className="flex items-center gap-xs font-label text-label-sm">
                    Quantidade
                    <input
                      type="number"
                      min={1}
                      max={stockQty === undefined ? 99 : Math.min(99, stockQty)}
                      value={item.quantity}
                      onChange={(event) =>
                        onChangeQuantity(
                          item.skuId,
                          Math.max(1, Math.min(99, stockQty ?? 99, Number(event.target.value) || 1))
                        )
                      }
                      disabled={!canChangeQuantity}
                      className="min-h-[44px] w-20 rounded border border-outline-variant bg-surface px-sm text-center"
                    />
                  </label>
                  <span className="font-mono text-mono-md tabular-nums">
                    {formatPrice(item.priceCents * item.quantity)}
                  </span>
                  <button
                    type="button"
                    onClick={() => onRemove(item.skuId)}
                    className="min-h-[44px] rounded border border-outline-variant px-md font-label text-label-sm"
                    aria-label={`Remover ${item.name} do carrinho`}
                  >
                    Remover
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
        <p className="self-end font-label text-title-md">
          Total:{' '}
          <span className="font-mono tabular-nums">
            {formatPrice(items.reduce((total, item) => total + item.priceCents * item.quantity, 0))}
          </span>
        </p>
        <div className="flex flex-wrap justify-between gap-md">
          <button
            type="button"
            onClick={onGoToCatalog}
            className="min-h-[44px] rounded border border-outline-variant px-lg font-label text-label-lg"
          >
            Continuar comprando
          </button>
          <button
            type="button"
            onClick={onGoToCheckout}
            className="min-h-[44px] rounded bg-primary px-lg font-label text-label-lg text-on-primary"
          >
            Tentar novamente no checkout
          </button>
        </div>
      </>
    )}
  </section>
);