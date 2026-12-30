import { useEffect, useRef, useState } from 'react';
import type { CartItem } from '../../services/cartApi';
import { clearCart, fetchCart, saveCart } from '../../services/cartApi';

const SESSION_KEY = 'cerrado_cart_session_id';

function getOrCreateSessionId(): string {
  let sessionId = localStorage.getItem(SESSION_KEY);
  if (!sessionId) {
    sessionId = crypto.randomUUID();
    localStorage.setItem(SESSION_KEY, sessionId);
  }
  return sessionId;
}

export function useCart(accountId?: string) {
  const [sessionId] = useState(getOrCreateSessionId);
  const [items, setItems] = useState<CartItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const saveQueue = useRef<Promise<void>>(Promise.resolve());
  const itemsRef = useRef<CartItem[]>([]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setLoaded(false);
    setError(null);
    saveQueue.current
      .catch(() => undefined)
      .then(() => fetchCart(sessionId))
      .then((cart) => {
        if (!active) return;
        const restoredItems = cart?.items ?? [];
        itemsRef.current = restoredItems;
        setItems(restoredItems);
        setLoaded(true);
      })
      .catch((cause: unknown) => {
        if (!active) return;
        setError(cause instanceof Error ? cause.message : 'Falha ao carregar o carrinho.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [sessionId, loadAttempt, accountId]);

  function updateItems(
    nextItemsOrUpdater: CartItem[] | ((previous: CartItem[]) => CartItem[])
  ): Promise<void> {
    if (!loaded) return Promise.resolve();
    const nextItems =
      typeof nextItemsOrUpdater === 'function'
        ? nextItemsOrUpdater(itemsRef.current)
        : nextItemsOrUpdater;
    itemsRef.current = nextItems;
    setItems(nextItems);
    setError(null);
    saveQueue.current = saveQueue.current
      .catch(() => undefined)
      .then(async () => {
        if (nextItems.length === 0) {
          await clearCart(sessionId);
        } else {
          await saveCart(sessionId, nextItems);
        }
        setError(null);
      })
      .catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : 'Falha ao salvar o carrinho.');
      });
    return saveQueue.current;
  }

  function resetCart(): Promise<void> {
    if (!loaded) return Promise.resolve();
    itemsRef.current = [];
    setItems([]);
    setError(null);
    saveQueue.current = saveQueue.current
      .catch(() => undefined)
      .then(async () => {
        await clearCart(sessionId);
        setError(null);
      })
      .catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : 'Falha ao limpar o carrinho.');
      });
    return saveQueue.current;
  }

  return {
    sessionId,
    items,
    loading,
    loaded,
    error,
    retry: () => setLoadAttempt((attempt) => attempt + 1),
    updateItems,
    resetCart,
  };
}
