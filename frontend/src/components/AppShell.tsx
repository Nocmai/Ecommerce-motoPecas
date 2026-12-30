import React from 'react';

export type AppRoute =
  | 'catalog'
  | 'cart'
  | 'garage'
  | 'my-orders'
  | 'checkout'
  | 'pickup-desk'
  | 'post-sales'
  | 'admin-audit';
export interface SessionAccount {
  id: string;
  email: string;
  display_name: string;
  role: 'admin' | 'atendente' | 'cliente' | 'visitante';
}

export interface AppShellProps {
  activeRoute: AppRoute;
  onNavigate: (route: AppRoute) => void;
  cartCount?: number;
  dbStatus?: 'checking' | 'connected' | 'disconnected';
  account: SessionAccount | null;
  authError?: string | null;
  onLogin: (email: string, password: string) => Promise<void>;
  onRegister: (displayName: string, email: string, password: string) => Promise<void>;
  onLogout: () => Promise<void>;
  children: React.ReactNode;
}

const NAV_ITEMS: Array<{ id: AppRoute; label: string }> = [
  { id: 'catalog', label: 'Catálogo' },
  { id: 'checkout', label: 'Checkout' },
  { id: 'garage', label: 'Minha Garagem' },
  { id: 'my-orders', label: 'Meus pedidos' },
  { id: 'pickup-desk', label: 'Balcão (Staff)' },
  { id: 'post-sales', label: 'Pós-Venda' },
  { id: 'admin-audit', label: 'Auditoria (Admin)' },
];

/**
 * Shell compartilhado da SPA Cerrado MotoPeças (Stitch Design System).
 * Exibe estado de conexão com PostgreSQL e seletor de sessão autenticada (HMAC Bearer).
 */
export const AppShell: React.FC<AppShellProps> = ({
  activeRoute,
  onNavigate,
  cartCount = 1,
  dbStatus = 'checking',
  account,
  authError,
  onLogin,
  onRegister,
  onLogout,
  children,
}) => {
  const [email, setEmail] = React.useState('');
  const [password, setPassword] = React.useState('');
  const [displayName, setDisplayName] = React.useState('');
  const [authMode, setAuthMode] = React.useState<'login' | 'register'>('login');
  const [loginPending, setLoginPending] = React.useState(false);

  async function handleLogin(event: React.FormEvent) {
    event.preventDefault();
    setLoginPending(true);
    try {
      await onLogin(email, password);
      setPassword('');
    } finally {
      setLoginPending(false);
    }
  }

  async function handleRegister(event: React.FormEvent) {
    event.preventDefault();
    setLoginPending(true);
    try {
      await onRegister(displayName, email, password);
      setPassword('');
    } finally {
      setLoginPending(false);
    }
  }

  // Mantém a navegação alinhada ao perfil; esconder links não substitui os guards do backend.
  const visibleNavItems = NAV_ITEMS.filter(({ id }) => {
    if (id === 'catalog' || id === 'checkout') return true;
    if (id === 'garage' || id === 'my-orders') return account?.role === 'cliente';
    if (id === 'admin-audit') return account?.role === 'admin';
    return account?.role === 'admin' || account?.role === 'atendente';
  });

  return (
    <div className="min-h-screen flex flex-col bg-surface-container-low text-on-surface font-body">
      <header className="sticky top-0 z-30 bg-primary text-on-primary border-b border-outline">
        <div className="max-w-7xl mx-auto px-lg lg:px-xl py-md flex flex-wrap items-center justify-between gap-md">
          <div className="flex items-center gap-lg">
            <button
              type="button"
              onClick={() => onNavigate('catalog')}
              className="flex items-center gap-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-secondary rounded"
            >
              <span className="w-[40px] h-[40px] rounded bg-secondary text-on-secondary flex items-center justify-center shrink-0">
                <span className="material-symbols-outlined text-[24px]" aria-hidden="true">
                  two_wheeler
                </span>
              </span>
              <span className="flex flex-col">
                <span className="font-headline text-title-md text-on-primary leading-tight">
                  Cerrado MotoPeças
                </span>
                <span className="font-body text-label-sm text-primary-container">
                  Senador Canedo · Goiânia
                </span>
              </span>
            </button>

            <nav aria-label="Navegação principal" className="flex flex-wrap items-center gap-xs">
              {visibleNavItems.map((item) => {
                const isActive = item.id === activeRoute;
                return (
                  <button
                    key={item.id}
                    type="button"
                    aria-current={isActive ? 'page' : undefined}
                    onClick={() => onNavigate(item.id)}
                    className={`min-h-[44px] px-md flex items-center rounded font-label text-label-lg transition-colors duration-100 ${
                      isActive
                        ? 'bg-secondary text-on-secondary'
                        : 'text-on-primary hover:bg-on-primary-container'
                    }`}
                  >
                    {item.label}
                  </button>
                );
              })}
            </nav>
          </div>

          <div className="flex flex-wrap items-center gap-sm">
            <span
              data-testid="db-health-badge"
              className={`inline-flex items-center gap-xs min-h-[36px] px-md rounded-full border font-mono text-mono-sm ${
                dbStatus === 'connected'
                  ? 'bg-success-container border-success text-on-success-container'
                  : dbStatus === 'disconnected'
                    ? 'bg-error-container border-error text-on-error-container'
                    : 'bg-on-primary-container border-outline text-on-primary'
              }`}
            >
              <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                database
              </span>
              <span>
                {dbStatus === 'connected'
                  ? 'PostgreSQL OK'
                  : dbStatus === 'disconnected'
                    ? 'DB Offline'
                    : 'Verificando DB'}
              </span>
            </span>

            {account ? (
              <div className="flex items-center gap-sm rounded bg-on-primary-container px-md py-sm text-on-primary">
                <span className="font-label text-label-sm">
                  {account.display_name} ({account.role})
                </span>
                <button
                  type="button"
                  onClick={() => void onLogout()}
                  className="min-h-[40px] rounded border border-outline px-md font-label text-label-sm"
                >
                  Sair
                </button>
                {authError && <span role="alert" className="text-error-container">{authError}</span>}
              </div>
            ) : (
              <details className="relative">
                <summary
                  onClick={() => setAuthMode('login')}
                  className="min-h-[44px] cursor-pointer rounded bg-secondary px-md py-sm font-label text-label-lg text-on-secondary"
                >
                  Acessar
                </summary>
                <div className="absolute left-0 lg:left-auto lg:right-0 z-40 mt-sm w-72 rounded-md border border-outline-variant bg-surface p-md text-on-surface shadow-lg">
                  <div className="mb-sm flex gap-sm">
                    <button type="button" onClick={() => setAuthMode('login')} className="min-h-[40px] rounded border border-outline-variant px-sm">
                      Entrar
                    </button>
                    <button type="button" onClick={() => setAuthMode('register')} className="min-h-[40px] rounded border border-outline-variant px-sm">
                      Criar conta
                    </button>
                  </div>
                  <form
                    onSubmit={(event) =>
                      void (authMode === 'login' ? handleLogin(event) : handleRegister(event))
                    }
                    className="flex flex-col gap-sm"
                  >
                    {authMode === 'register' && (
                      <label className="flex flex-col gap-xs font-label text-label-sm">
                        Nome
                        <input
                          autoComplete="name"
                          required
                          maxLength={120}
                          value={displayName}
                          onChange={(event) => setDisplayName(event.target.value)}
                          className="min-h-[44px] rounded border border-outline-variant bg-surface px-sm"
                        />
                      </label>
                    )}
                    <label className="flex flex-col gap-xs font-label text-label-sm">
                      E-mail
                      <input
                        type="email"
                        autoComplete="username"
                        required
                        value={email}
                        onChange={(event) => setEmail(event.target.value)}
                        className="min-h-[44px] rounded border border-outline-variant bg-surface px-sm"
                      />
                    </label>
                    <label className="flex flex-col gap-xs font-label text-label-sm">
                      Senha
                      <input
                        type="password"
                        autoComplete={authMode === 'register' ? 'new-password' : 'current-password'}
                        required
                        minLength={authMode === 'register' ? 12 : 1}
                        value={password}
                        onChange={(event) => setPassword(event.target.value)}
                        className="min-h-[44px] rounded border border-outline-variant bg-surface px-sm"
                      />
                    </label>
                    {authError && <p role="alert" className="text-error">{authError}</p>}
                    <button
                      type="submit"
                      disabled={loginPending}
                      className="min-h-[44px] rounded bg-primary px-md font-label text-label-lg text-on-primary disabled:opacity-50"
                    >
                      {loginPending
                        ? 'Aguarde...'
                        : authMode === 'login'
                          ? 'Entrar'
                          : 'Criar conta de cliente'}
                    </button>
                  </form>
                </div>
              </details>
            )}

            {(activeRoute === 'catalog' || activeRoute === 'cart' || activeRoute === 'checkout' ||
              activeRoute === 'garage' || activeRoute === 'my-orders') && (
              <button
                type="button"
                onClick={() => onNavigate('cart')}
                aria-label={`Carrinho com ${cartCount} itens`}
                className="inline-flex items-center gap-sm min-h-[44px] px-md rounded bg-surface text-on-surface font-label text-label-lg hover:bg-surface-container-low"
              >
                <span className="material-symbols-outlined text-[20px]" aria-hidden="true">
                  shopping_cart
                </span>
                <span className="inline-flex items-center justify-center min-w-[24px] h-[24px] px-sm rounded-full bg-secondary text-on-secondary font-mono text-mono-sm tabular-nums">
                  {cartCount}
                </span>
              </button>
            )}
          </div>
        </div>
      </header>

      <main className="flex-1 max-w-7xl w-full mx-auto px-lg lg:px-xl py-xl pb-3xl flex flex-col gap-xl">
        {children}
      </main>
    </div>
  );
};
