import React, { useEffect, useState } from 'react';
import { AppShell, type AppRoute, type SessionAccount } from './components/AppShell';
import { apiRequest, setCsrfToken } from './services/apiClient';
import {
  CatalogCompatibilityPage,
  type CatalogItem,
} from './features/catalog/CatalogCompatibilityPage';
import { CheckoutPage } from './features/CheckoutPage';
import { CartPage } from './features/carts/CartPage';
import { useCart } from './features/carts/useCart';
import { GaragePage } from './features/GaragePage';
import { MyOrdersPage } from './features/MyOrdersPage';
import { PickupDeskPage } from './features/pickup-desk/PickupDeskPage';
import { PostSalesReturnsPage } from './features/returns/PostSalesReturnsPage';
import { AdminAuditPage } from './features/admin-audit/AdminAuditPage';

const ROUTE_PATHS: Record<AppRoute, string> = {
  catalog: '/catalogo',
  cart: '/carrinho',
  garage: '/garagem',
  'my-orders': '/meus-pedidos',
  checkout: '/checkout',
  'pickup-desk': '/balcao',
  'post-sales': '/pos-venda',
  'admin-audit': '/auditoria-reservas',
};

function routeFromPath(pathname: string): AppRoute {
  const found = (Object.entries(ROUTE_PATHS) as Array<[AppRoute, string]>).find(
    ([, path]) => path === pathname
  );
  return found?.[0] ?? 'catalog';
}

/**
 * Raiz da SPA Cerrado MotoPeças conectando Catálogo, Checkout, Balcão e Pós-Venda
 * à API Express e ao PostgreSQL.
 */
export const App: React.FC = () => {
  const [route, setRoute] = useState<AppRoute>(() =>
    typeof window === 'undefined' ? 'catalog' : routeFromPath(window.location.pathname)
  );
  const [account, setAccount] = useState<SessionAccount | null>(null);
  const {
    items: cart,
    loading: cartLoading,
    loaded: cartLoaded,
    error: cartError,
    retry: retryCart,
    updateItems,
    resetCart,
  } = useCart(account?.role === 'cliente' ? account.id : undefined);
  const [cartNotice, setCartNotice] = useState<string | null>(null);
  const [cartStockBySku, setCartStockBySku] = useState<Record<number, number>>({});
  const [cartStockLoading, setCartStockLoading] = useState(false);
  const [checkoutNotice, setCheckoutNotice] = useState<string | null>(null);
  const [dbStatus, setDbStatus] = useState<'checking' | 'connected' | 'disconnected'>('checking');
  const [authLoading, setAuthLoading] = useState(true);
  const [authError, setAuthError] = useState<string | null>(null);
  const actorId = account?.id ?? 'anonymous';

  useEffect(() => {
    if (cartLoaded) setCartNotice(null);
  }, [cartLoaded]);

  const cartSkuKey = cart.map((item) => item.skuId).sort((a, b) => a - b).join(',');

  useEffect(() => {
    if (!cartLoaded || route !== 'cart' || !cartSkuKey) {
      setCartStockBySku({});
      setCartStockLoading(false);
      return;
    }

    let active = true;
    setCartStockBySku({});
    setCartStockLoading(true);
    const params = new URLSearchParams({ skuIds: cartSkuKey });
    apiRequest<{
      items: Array<{ skuId: number; stockQty: number }>;
      missingSkuIds: number[];
    }>(`/api/catalog/items/availability?${params.toString()}`)
      .then((response) => {
        if (!active) return;
        setCartStockBySku(
          Object.fromEntries(response.items.map((item) => [item.skuId, item.stockQty]))
        );
      })
      .catch((error: unknown) => {
        if (!active) return;
        setCartNotice(
          error instanceof Error
            ? `Não foi possível verificar o estoque do carrinho: ${error.message}`
            : 'Não foi possível verificar o estoque do carrinho.'
        );
      })
      .finally(() => {
        if (active) setCartStockLoading(false);
      });

    return () => {
      active = false;
    };
  }, [cartLoaded, cartSkuKey, route]);

  useEffect(() => {
    const handlePopState = () => setRoute(routeFromPath(window.location.pathname));
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function checkHealth() {
      try {
        const res = await fetch('/api/health');
        const data = (await res.json().catch(() => ({}))) as { ok?: boolean };
        if (!cancelled) {
          setDbStatus(res.ok && data.ok ? 'connected' : 'disconnected');
        }
      } catch {
        if (!cancelled) setDbStatus('disconnected');
      }
    }
    void checkHealth();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function restoreSession() {
      try {
        const data = await apiRequest<{ account: SessionAccount; csrf_token: string }>('/api/auth/me');
        if (!cancelled) {
          setCsrfToken(data.csrf_token);
          setAccount(data.account);
        }
      } catch (error) {
        if (!cancelled) {
          setCsrfToken(null);
          setAccount(null);
          if (error instanceof Error && !('status' in error && error.status === 401)) {
            setAuthError('Não foi possível restaurar a sessão. Tente entrar novamente.');
          }
        }
      } finally {
        if (!cancelled) setAuthLoading(false);
      }
    }

    void restoreSession();
    return () => {
      cancelled = true;
    };
  }, []);

  async function handleLogin(email: string, password: string) {
    setAuthError(null);
    try {
      const data = await apiRequest<{ account: SessionAccount; csrf_token: string }>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      });
      setCsrfToken(data.csrf_token);
      setAccount(data.account);
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : 'Falha ao entrar.');
    }
  }

  async function handleRegister(displayName: string, email: string, password: string) {
    setAuthError(null);
    try {
      const data = await apiRequest<{ account: SessionAccount; csrf_token: string }>(
        '/api/auth/register',
        {
          method: 'POST',
          body: JSON.stringify({
            display_name: displayName,
            email,
            password,
          }),
        }
      );
      setCsrfToken(data.csrf_token);
      setAccount(data.account);
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : 'Não foi possível criar a conta.');
    }
  }

  async function handleLogout() {
    try {
      await apiRequest('/api/auth/logout', { method: 'POST' });
      setCsrfToken(null);
      setAccount(null);
      setAuthError(null);
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : 'Falha ao sair.');
    }
  }

  const totalItems = cart.reduce((acc, item) => acc + item.quantity, 0);
  const totalCents = cart.reduce((acc, item) => acc + item.priceCents * item.quantity, 0);

  function navigate(nextRoute: AppRoute) {
    setRoute(nextRoute);
    const nextPath = ROUTE_PATHS[nextRoute];
    if (window.location.pathname !== nextPath) {
      window.history.pushState({ route: nextRoute }, '', nextPath);
    }
    window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
  }

  useEffect(() => {
    if (authLoading) return;
    const isStaff = account?.role === 'admin' || account?.role === 'atendente';
    const isCustomer = account?.role === 'cliente';
    // Redireciona apenas quando um usuário autenticado tenta acessar rota de outro perfil;
    // visitantes sem sessão veem a mensagem orientando o login na própria rota.
    const allowed =
      route === 'admin-audit'
        ? account?.role === 'admin'
        : (route === 'pickup-desk' || route === 'post-sales')
          ? isStaff
          : (route === 'garage' || route === 'my-orders')
            ? (!account || isCustomer)
            : true;
    if (!allowed) {
      setRoute('catalog');
      window.history.replaceState({ route: 'catalog' }, '', ROUTE_PATHS.catalog);
    }
  }, [account, authLoading, route]);

  function handleAddToCart(item: CatalogItem) {
    if (!cartLoaded) {
      setCartNotice('O carrinho ainda não carregou. Tente novamente antes de adicionar itens.');
      return;
    }
    void updateItems((previous) => {
      const existing = previous.find((cartItem) => cartItem.skuId === item.skuId);
      if (item.stockQty <= 0 || (existing && existing.quantity >= item.stockQty)) {
        return previous;
      }
      return existing
        ? previous.map((cartItem) =>
            cartItem.skuId === item.skuId
              ? {
                  ...cartItem,
                  name: item.name,
                  priceCents: Math.round(item.priceBrl * 100),
                  quantity: Math.min(item.stockQty, 99, cartItem.quantity + 1),
                }
              : cartItem
          )
        : [
            ...previous,
            {
              skuId: item.skuId,
              name: item.name,
              priceCents: Math.round(item.priceBrl * 100),
              quantity: 1,
            },
          ];
    });
    setCartNotice(null);
  }

  async function revalidateCartAvailability() {
    if (cart.length === 0) {
      setCartNotice('O carrinho está vazio após a revalidação do estoque.');
      navigate('cart');
      return;
    }

    const skuIds = [...new Set(cart.map((item) => item.skuId))];
    const params = new URLSearchParams({ skuIds: skuIds.join(',') });
    const response = await apiRequest<{
      items: Array<{ skuId: number; skuCode: string; stockQty: number }>;
      missingSkuIds: number[];
    }>(`/api/catalog/items/availability?${params.toString()}`);
    const availableBySku = new Map(response.items.map((item) => [item.skuId, item]));
    const updatedCart = cart.flatMap((item) => {
      const current = availableBySku.get(item.skuId);
      if (!current || current.stockQty <= 0) return [];
      return [
        {
          ...item,
          name: item.name || current.skuCode,
          quantity: Math.min(item.quantity, current.stockQty),
        },
      ];
    });

    void updateItems(updatedCart);
    if (updatedCart.length === 0) {
      setCheckoutNotice(null);
      setCartNotice('Os itens ficaram sem estoque e foram removidos do carrinho.');
      navigate('cart');
      return;
    }

    const updatedBySku = new Map(updatedCart.map((item) => [item.skuId, item]));
    const quantitiesChanged = cart.some(
      (item) => updatedBySku.get(item.skuId)?.quantity !== item.quantity
    );
    setCheckoutNotice(
      quantitiesChanged
        ? 'A disponibilidade mudou. As quantidades foram ajustadas ao estoque atual; revise os itens e tente reservar novamente.'
        : 'A disponibilidade foi atualizada. Revise os itens antes de tentar reservar novamente.'
    );
    setCartNotice(null);
  }

  const inspectionRole: 'atendente' | 'admin' = account?.role === 'admin' ? 'admin' : 'atendente';
  const canOperateDesk = account?.role === 'admin' || account?.role === 'atendente';

  return (
    <AppShell
      activeRoute={route}
      onNavigate={navigate}
      cartCount={totalItems}
      dbStatus={dbStatus}
      account={account}
      authError={authError}
      onLogin={handleLogin}
      onRegister={handleRegister}
      onLogout={handleLogout}
    >
      {cartLoading && (
        <p role="status" className="rounded border border-outline-variant bg-surface p-lg">
          Carregando carrinho...
        </p>
      )}
      {cartError && (
        <p role="alert" className="rounded border border-error bg-error-container p-md text-on-error-container">
          O carrinho não foi sincronizado com o servidor: {cartError}
          {!cartLoaded && (
            <button
              type="button"
              onClick={retryCart}
              className="ml-md min-h-[44px] rounded border border-error px-md font-label text-label-lg"
            >
              Tentar novamente
            </button>
          )}
        </p>
      )}
      {cartNotice && route !== 'cart' && (
        <p role="status" className="rounded border border-secondary bg-secondary-container p-md text-on-secondary-container">
          {cartNotice}
        </p>
      )}
      {route === 'post-sales' && (
        account ? (
          <PostSalesReturnsPage actorId={actorId} actorRole={inspectionRole} />
        ) : (
          <p role="status" className="rounded border border-outline-variant bg-surface p-lg">
            Entre na sua conta para acessar o pós-venda.
          </p>
        )
      )}
      {route === 'pickup-desk' && (
        canOperateDesk ? (
          <PickupDeskPage actorId={actorId} actorRole={account.role} />
        ) : (
          <p role="status" className="rounded border border-outline-variant bg-surface p-lg">
            Acesso ao balcão restrito a atendentes e administradores.
          </p>
        )
      )}
      {route === 'admin-audit' &&
        (authLoading ? null : account?.role === 'admin' ? (
          <AdminAuditPage />
        ) : (
          <p role="status" className="rounded border border-outline-variant bg-surface p-lg">
            Acesso restrito a administradores.
          </p>
        ))}
      {route === 'checkout' && (
        <CheckoutPage
          items={cart.map((c) => ({ skuId: c.skuId, quantity: c.quantity }))}
          amountCents={totalCents}
          channel={account ? 'ACCOUNT' : 'GUEST'}
          onOutOfStock={revalidateCartAvailability}
          notice={checkoutNotice}
          resetCart={resetCart}
          onNavigate={navigate}
        />
      )}
      {route === 'cart' && (
        cartLoaded ? (
          <CartPage
            items={cart}
            stockBySku={cartStockBySku}
            stockLoading={cartStockLoading}
            notice={cartNotice}
            onChangeQuantity={(skuId, quantity) =>
              void updateItems((previous) =>
                previous.map((item) =>
                  item.skuId === skuId
                    ? {
                        ...item,
                        quantity: Math.max(
                          1,
                          Math.min(99, cartStockBySku[skuId] ?? item.quantity, quantity)
                        ),
                      }
                    : item
                )
              )
            }
            onRemove={(skuId) =>
              void updateItems((previous) => previous.filter((item) => item.skuId !== skuId))
            }
            onGoToCatalog={() => navigate('catalog')}
            onGoToCheckout={() => navigate('checkout')}
          />
        ) : (
          <p role="status" className="rounded border border-outline-variant bg-surface p-lg">
            {cartLoading ? 'Carregando carrinho...' : 'O carrinho ficará disponível após a sincronização.'}
          </p>
        )
      )}
      {route === 'garage' &&
        (authLoading ? null : account?.role === 'cliente' ? (
          <GaragePage />
        ) : (
          <p role="status" className="rounded border border-outline-variant bg-surface p-lg">
            Acesse sua conta de cliente para abrir Minha Garagem.
          </p>
        ))}
      {route === 'my-orders' &&
        (authLoading ? null : account?.role === 'cliente' ? (
          <MyOrdersPage />
        ) : (
          <p role="status" className="rounded border border-outline-variant bg-surface p-lg">
            Acesse sua conta de cliente para consultar pedidos.
          </p>
        ))}
      {route === 'catalog' && (
        <CatalogCompatibilityPage
          cartItems={cart}
          onAddToCart={handleAddToCart}
          onGoToCheckout={() => navigate('checkout')}
          canManageCatalog={account?.role === 'admin'}
        />
      )}
    </AppShell>
  );
};
