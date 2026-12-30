import React, { useEffect, useState } from 'react';
import { apiRequest } from '../../services/apiClient';
import type { CartItem } from '../../services/cartApi';

export interface CatalogItem {
  skuId: number;
  skuCode: string;
  name: string;
  priceBrl: number;
  stockQty: number;
  compatibilityLabel: string;
  isUniversal: boolean;
  description?: string;
  category?: string;
  imageUrl?: string | null;
  icon?: string;
}

export interface CatalogCompatibilityPageProps {
  cartItems: CartItem[];
  onAddToCart: (item: CatalogItem) => void;
  onGoToCheckout: () => void;
  canManageCatalog?: boolean;
}

type CatalogViewState = 'results' | 'loading' | 'empty' | 'error';

const MODELS_BY_BRAND: Record<string, Array<{ value: string; label: string }>> = {
  Honda: [
    { value: 'CG 160', label: 'CG 160 (Titan / Fan / Start)' },
    { value: 'CB 300F Twister', label: 'CB 300F Twister' },
    { value: 'XRE 300 Sahara', label: 'XRE 300 Sahara' },
    { value: 'PCX 160', label: 'PCX 160' },
  ],
  Yamaha: [
    { value: 'Fazer 250', label: 'Fazer 250 (FZ25)' },
    { value: 'Factor 150', label: 'Factor 150' },
    { value: 'Lander 250', label: 'Lander 250' },
    { value: 'NMax 160', label: 'NMax 160' },
  ],
  Suzuki: [
    { value: 'GSX-S 750', label: 'GSX-S 750' },
    { value: 'V-Strom 650', label: 'V-Strom 650' },
  ],
  Bajaj: [
    { value: 'Dominar 400', label: 'Dominar 400' },
    { value: 'Dominar 200', label: 'Dominar 200' },
  ],
};

/**
 * Tela de Catálogo & Compatibilidade Veicular alinhada ao wireframe Stitch `catalog_compatibility`,
 * consumindo o catálogo persistido e administrável do PostgreSQL.
 */
export const CatalogCompatibilityPage: React.FC<CatalogCompatibilityPageProps> = ({
  cartItems,
  onAddToCart,
  onGoToCheckout,
  canManageCatalog = false,
}) => {
  const [viewState, setViewState] = useState<CatalogViewState>('loading');
  const [brand, setBrand] = useState('Honda');
  const [model, setModel] = useState('CG 160');
  const [year, setYear] = useState('2024');
  const [includeUniversal, setIncludeUniversal] = useState(true);
  const [items, setItems] = useState<CatalogItem[]>([]);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [skuCode, setSkuCode] = useState('');
  const [name, setName] = useState('');
  const [price, setPrice] = useState('');
  const [initialStock, setInitialStock] = useState('');
  const [size, setSize] = useState('');
  const [color, setColor] = useState('');
  const [isUniversal, setIsUniversal] = useState(false);
  const [compatibilityBrand, setCompatibilityBrand] = useState('Honda');
  const [compatibilityModel, setCompatibilityModel] = useState('');
  const [compatibilityYear, setCompatibilityYear] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);
  const [createSuccess, setCreateSuccess] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  async function loadCatalog() {
    setViewState('loading');
    setCatalogError(null);
    try {
      const params = new URLSearchParams({ brand, model, year });
      const data = await apiRequest<{
        items: Array<{
          skuId: number;
          skuCode: string;
          name: string;
          priceCents: number;
          stockQty: number;
          isUniversal: boolean;
          description: string;
          category: string;
          imageUrl: string | null;
          compatibilities: Array<{ brand: string; model: string; year?: number | null }>;
        }>;
      }>(`/api/catalog/items?${params.toString()}`);
      const rows = data.items
        .filter((item) => includeUniversal || !item.isUniversal)
        .map((item) => ({
          skuId: item.skuId,
          skuCode: item.skuCode,
          name: item.name,
          priceBrl: item.priceCents / 100,
          stockQty: item.stockQty,
          compatibilityLabel: item.isUniversal
            ? 'Universal'
            : `Compatível: ${item.compatibilities
                .map((compatibility) => `${compatibility.brand} ${compatibility.model}`)
                .join(', ')}`,
          isUniversal: item.isUniversal,
          // Propaga os campos do seed/API para exibição nos cards sem mudar a busca por compatibilidade.
          description: item.description,
          category: item.category,
          imageUrl: item.imageUrl,
        }));
      setItems(rows);
      setViewState(rows.length === 0 ? 'empty' : 'results');
    } catch (error) {
      setItems([]);
      setCatalogError(
        error instanceof Error ? error.message : 'Não foi possível carregar o catálogo.'
      );
      setViewState('error');
    }
  }

  useEffect(() => {
    void loadCatalog();
  }, [brand, model, year, includeUniversal]);

  async function handleCreateItem(event: React.FormEvent) {
    event.preventDefault();
    setCreateError(null);
    setCreateSuccess(null);
    const priceValue = Number(price.replace(',', '.'));
    const stockValue = Number(initialStock);
    const yearValue = compatibilityYear ? Number(compatibilityYear) : undefined;
    if (!Number.isFinite(priceValue) || priceValue < 0 || !Number.isInteger(stockValue) || stockValue < 0) {
      setCreateError('Informe preço e estoque válidos.');
      return;
    }
    if (!isUniversal && (!compatibilityBrand.trim() || !compatibilityModel.trim())) {
      setCreateError('Informe marca e modelo para cadastrar compatibilidade.');
      return;
    }
    if (yearValue !== undefined && !Number.isInteger(yearValue)) {
      setCreateError('O ano de compatibilidade precisa ser um número inteiro.');
      return;
    }

    setCreating(true);
    try {
      await apiRequest('/api/catalog/items', {
        method: 'POST',
        body: JSON.stringify({
          skuCode: skuCode.trim(),
          name: name.trim(),
          priceCents: Math.round(priceValue * 100),
          initialStock: stockValue,
          size: size.trim() || null,
          color: color.trim() || null,
          isUniversal,
          compatibilities:
            isUniversal || !compatibilityModel.trim()
              ? []
              : [
                  {
                    brand: compatibilityBrand.trim(),
                    model: compatibilityModel.trim(),
                    ...(yearValue === undefined ? {} : { year: yearValue }),
                  },
                ],
        }),
      });
      setCreateSuccess('Produto cadastrado.');
      await loadCatalog();
    } catch (error) {
      setCreateError(error instanceof Error ? error.message : 'Não foi possível cadastrar o produto.');
    } finally {
      setCreating(false);
    }
  }

  return (
    <div className="flex flex-col gap-xl">
      <section className="flex flex-wrap items-center justify-between gap-md">
        <div className="flex flex-col gap-xs">
          <h1 className="font-headline text-display-lg-mobile lg:text-headline-lg text-on-surface">
            Catálogo &amp; Compatibilidade
          </h1>
          <p className="font-body text-body-md text-on-surface-variant">
            Compatibilidade e disponibilidade consultadas no catálogo da loja.
          </p>
        </div>
      </section>

      {canManageCatalog && (
        <form
          onSubmit={(event) => void handleCreateItem(event)}
          className="bg-surface border border-outline-variant rounded-md p-lg flex flex-col gap-md"
          aria-label="Cadastrar produto no catálogo"
        >
          <h2 className="font-title text-title-md">Cadastrar produto</h2>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-md">
            <label className="flex flex-col gap-xs font-label text-label-sm">
              SKU
              <input required maxLength={64} value={skuCode} onChange={(event) => setSkuCode(event.target.value)} className="min-h-[44px] rounded border border-outline-variant px-sm" />
            </label>
            <label className="flex flex-col gap-xs font-label text-label-sm">
              Nome
              <input required maxLength={180} value={name} onChange={(event) => setName(event.target.value)} className="min-h-[44px] rounded border border-outline-variant px-sm" />
            </label>
            <label className="flex flex-col gap-xs font-label text-label-sm">
              Preço (R$)
              <input required type="number" min="0" step="0.01" value={price} onChange={(event) => setPrice(event.target.value)} className="min-h-[44px] rounded border border-outline-variant px-sm" />
            </label>
            <label className="flex flex-col gap-xs font-label text-label-sm">
              Estoque inicial
              <input required type="number" min="0" step="1" value={initialStock} onChange={(event) => setInitialStock(event.target.value)} className="min-h-[44px] rounded border border-outline-variant px-sm" />
            </label>
            <label className="flex flex-col gap-xs font-label text-label-sm">
              Tamanho (opcional)
              <input maxLength={64} value={size} onChange={(event) => setSize(event.target.value)} className="min-h-[44px] rounded border border-outline-variant px-sm" />
            </label>
            <label className="flex flex-col gap-xs font-label text-label-sm">
              Cor (opcional)
              <input maxLength={64} value={color} onChange={(event) => setColor(event.target.value)} className="min-h-[44px] rounded border border-outline-variant px-sm" />
            </label>
          </div>
          <label className="flex items-center gap-sm font-label text-label-sm">
            <input type="checkbox" checked={isUniversal} onChange={(event) => setIsUniversal(event.target.checked)} />
            Produto universal
          </label>
          {!isUniversal && (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-md">
              <label className="flex flex-col gap-xs font-label text-label-sm">
                Marca compatível
                <input required maxLength={64} value={compatibilityBrand} onChange={(event) => setCompatibilityBrand(event.target.value)} className="min-h-[44px] rounded border border-outline-variant px-sm" />
              </label>
              <label className="flex flex-col gap-xs font-label text-label-sm">
                Modelo compatível
                <input required maxLength={64} value={compatibilityModel} onChange={(event) => setCompatibilityModel(event.target.value)} className="min-h-[44px] rounded border border-outline-variant px-sm" />
              </label>
              <label className="flex flex-col gap-xs font-label text-label-sm">
                Ano (opcional)
                <input type="number" min="1900" max="2100" value={compatibilityYear} onChange={(event) => setCompatibilityYear(event.target.value)} className="min-h-[44px] rounded border border-outline-variant px-sm" />
              </label>
            </div>
          )}
          {createError && <p role="alert" className="text-error">{createError}</p>}
          {createSuccess && <p role="status" className="text-success">{createSuccess}</p>}
          <button type="submit" disabled={creating} className="min-h-[44px] w-fit rounded bg-primary px-lg font-label text-label-lg text-on-primary disabled:opacity-50">
            {creating ? 'Cadastrando...' : 'Cadastrar'}
          </button>
        </form>
      )}

      <section
        aria-label="Seletor de veículo e compatibilidade"
        className="bg-surface border border-outline-variant rounded-md p-lg flex flex-col gap-lg"
      >
        <div className="flex flex-wrap items-center justify-between gap-md">
          <div className="flex flex-wrap items-center gap-md">
            <span className="font-title text-title-md text-on-surface">Veículo selecionado</span>
            <span className="inline-flex items-center gap-sm min-h-[36px] px-md py-xs rounded-full bg-secondary-container border border-secondary text-on-secondary-container font-label text-label-sm">
              <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                verified
              </span>
              <span>
                {brand} {model} / {year}
              </span>
            </span>
          </div>
          <button
            type="button"
            onClick={onGoToCheckout}
            className="min-h-[44px] px-lg rounded bg-primary text-on-primary font-label text-label-lg"
          >
            Ir para Checkout
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-12 gap-md items-end">
          <label className="md:col-span-3 flex flex-col gap-xs">
            <span className="font-label text-label-sm text-on-surface-variant">Marca</span>
            <select
              value={brand}
              onChange={(e) => {
                const nextBrand = e.target.value;
                setBrand(nextBrand);
                const nextModels = MODELS_BY_BRAND[nextBrand] ?? [];
                if (nextModels.length > 0 && !nextModels.some((m) => m.value === model)) {
                  setModel(nextModels[0].value);
                }
              }}
              className="min-h-[44px] px-md rounded border border-outline-variant bg-surface text-on-surface font-body text-body-md focus:border-primary focus:ring-1 focus:ring-primary"
            >
              {Object.keys(MODELS_BY_BRAND).map((brandName) => (
                <option key={brandName} value={brandName}>
                  {brandName}
                </option>
              ))}
            </select>
          </label>

          <label className="md:col-span-3 flex flex-col gap-xs">
            <span className="font-label text-label-sm text-on-surface-variant">Modelo</span>
            <select
              value={model}
              onChange={(e) => setModel(e.target.value)}
              className="min-h-[44px] px-md rounded border border-outline-variant bg-surface text-on-surface font-body text-body-md focus:border-primary focus:ring-1 focus:ring-primary"
            >
              {(MODELS_BY_BRAND[brand] ?? []).map((item) => (
                <option key={item.value} value={item.value}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>

          <label className="md:col-span-2 flex flex-col gap-xs">
            <span className="font-label text-label-sm text-on-surface-variant">Ano</span>
            <select
              value={year}
              onChange={(e) => setYear(e.target.value)}
              className="min-h-[44px] px-md rounded border border-outline-variant bg-surface text-on-surface font-mono text-mono-md tabular-nums focus:border-primary focus:ring-1 focus:ring-primary"
            >
              <option value="2024">2024</option>
              <option value="2023">2023</option>
              <option value="2022">2022</option>
              <option value="2021">2021</option>
            </select>
          </label>

          <div className="md:col-span-4 flex items-center justify-between gap-md min-h-[44px] px-md rounded border border-outline-variant bg-surface-container-low">
            <label className="flex items-center gap-sm cursor-pointer select-none w-full justify-between min-h-[44px]">
              <span className="font-label text-label-lg text-on-surface">Incluir Universais</span>
              <input
                type="checkbox"
                checked={includeUniversal}
                onChange={(e) => setIncludeUniversal(e.target.checked)}
                className="w-5 h-5 rounded border-outline-variant text-secondary focus:ring-secondary"
              />
            </label>
          </div>
        </div>
      </section>

      {viewState === 'results' && (
        <section
          aria-label="Produtos compatíveis"
          className="grid grid-cols-1 md:grid-cols-3 gap-lg items-stretch"
        >
          {items.map((item) => {
            const quantityInCart =
              cartItems.find((cartItem) => cartItem.skuId === item.skuId)?.quantity ?? 0;
            const outOfStock = item.stockQty <= 0;
            const stockLimitReached = quantityInCart >= item.stockQty;

            return (
              <article
                key={item.skuId}
                className="bg-surface border border-outline-variant rounded-md p-lg flex flex-col justify-between gap-md h-full"
              >
                <div className="flex flex-col gap-md">
                  {/* Usa a imagem do produto quando disponível; o ícone mantém o fallback para itens antigos. */}
                  <div className="h-40 rounded bg-surface-container-low border border-outline-variant flex items-center justify-center">
                    {item.imageUrl ? (
                      <img src={item.imageUrl} alt={item.name} className="h-full w-full rounded object-cover" />
                    ) : (
                      <span
                        className="material-symbols-outlined text-[48px] text-primary"
                        aria-hidden="true"
                      >
                        {item.icon ?? (item.isUniversal ? 'sports_motorsports' : 'settings')}
                      </span>
                    )}
                  </div>

                  <div className="flex items-center justify-between gap-sm">
                    <span
                      className={`inline-flex items-center gap-xs px-sm py-xs rounded-sm font-label text-label-sm ${
                        item.isUniversal
                          ? 'bg-secondary-container text-on-secondary-container'
                          : 'bg-success-container text-on-success-container'
                      }`}
                    >
                      <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
                        {item.isUniversal ? 'swap_horiz' : 'check_circle'}
                      </span>
                      <span>{item.compatibilityLabel}</span>
                    </span>
                    <span className="font-mono text-mono-sm text-on-surface-variant tabular-nums">
                      {item.stockQty} unid.
                    </span>
                  </div>

                  <div className="flex flex-col gap-xs">
                    {item.category && (
                      <span className="font-label text-label-sm text-on-surface-variant">
                        {item.category}
                      </span>
                    )}
                    <h2 className="font-title text-title-md text-on-surface">{item.name}</h2>
                    {item.description && (
                      <p className="font-body text-body-sm text-on-surface-variant">
                        {item.description}
                      </p>
                    )}
                    <p className="font-mono text-mono-sm text-on-surface-variant">
                      SKU: {item.skuCode}
                    </p>
                  </div>
                </div>

                <div className="pt-md border-t border-outline-variant flex items-center justify-between gap-md">
                  <span className="font-mono text-title-lg text-on-surface tabular-nums">
                    R$ {item.priceBrl.toFixed(2).replace('.', ',')}
                  </span>
                  <div className="flex flex-col items-end gap-xs">
                    <button
                      type="button"
                      onClick={() => onAddToCart(item)}
                      disabled={outOfStock || stockLimitReached}
                      className="min-h-[44px] px-lg rounded bg-primary text-on-primary font-label text-label-lg hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {outOfStock ? 'Sem estoque' : 'Adicionar'}
                    </button>
                    {!outOfStock && stockLimitReached && (
                      <span className="font-label text-label-sm text-on-surface-variant">
                        Limite de estoque atingido
                      </span>
                    )}
                  </div>
                </div>
              </article>
            );
          })}
        </section>
      )}

      {viewState === 'loading' && (
        <section aria-label="Carregando peças" className="grid grid-cols-1 md:grid-cols-3 gap-lg">
          {[1, 2, 3].map((idx) => (
            <div
              key={idx}
              className="bg-surface border border-outline-variant rounded-md p-lg flex flex-col gap-md"
            >
              <div className="w-full h-40 rounded bg-surface-container-high animate-pulse" />
              <div className="h-5 w-28 rounded bg-surface-container-high animate-pulse" />
              <div className="h-6 w-full rounded bg-surface-container-high animate-pulse" />
              <div className="h-11 w-full rounded bg-surface-container-high animate-pulse" />
            </div>
          ))}
        </section>
      )}

      {viewState === 'error' && (
        <section role="alert" className="rounded border border-error bg-error-container p-lg text-on-error-container">
          Não foi possível consultar a disponibilidade. {catalogError}
          <button
            type="button"
            onClick={() => void loadCatalog()}
            className="ml-md min-h-[44px] rounded bg-error px-md font-label text-label-sm text-on-error"
          >
            Tentar novamente
          </button>
        </section>
      )}

      {viewState === 'empty' && (
        <section
          aria-label="Nenhuma peça específica encontrada"
          className="bg-surface border border-outline-variant rounded-md p-2xl flex flex-col items-center text-center gap-lg max-w-2xl mx-auto"
        >
          <div className="w-[56px] h-[56px] rounded-full bg-warning-container text-warning flex items-center justify-center">
            <span className="material-symbols-outlined text-[28px]" aria-hidden="true">
              search_off
            </span>
          </div>
          <div className="flex flex-col gap-sm">
            <span className="font-mono text-mono-sm text-warning uppercase tracking-wide">
              NO_SPECIFIC_PARTS
            </span>
            <h2 className="font-headline text-headline-md text-on-surface">
              Nenhuma peça específica encontrada para este modelo
            </h2>
            <p className="font-body text-body-md text-on-surface-variant max-w-prose">
              Não encontramos itens exclusivos para a combinação selecionada no estoque de Senador
              Canedo. Ative os itens universais ou altere o veículo na garagem.
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-md">
            <button
              type="button"
              onClick={() => setIncludeUniversal(true)}
              className="min-h-[44px] px-xl rounded bg-primary text-on-primary font-label text-label-lg"
            >
              Incluir Universais
            </button>
            <button
              type="button"
              onClick={() => {
                setBrand('Honda');
                setModel('CG 160');
                setYear('2024');
              }}
              className="min-h-[44px] px-xl rounded bg-surface border border-outline-variant text-on-surface font-label text-label-lg"
            >
              Limpar veículo
            </button>
          </div>
        </section>
      )}
    </div>
  );
};
