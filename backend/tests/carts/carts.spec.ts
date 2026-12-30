import { randomUUID } from 'node:crypto';
import express, { type Request } from 'express';
import { describe, expect, it } from 'vitest';
import { Cart, CartRepository, CartService } from '../../app/modules/carts/service';
import { createCartsRouter } from '../../app/modules/carts/router';

describe('visitor cart API', () => {
  it('creates, restores, validates, and clears a persisted cart', async () => {
    const records = new Map<string, Cart>();
    const accountCarts = new Map<string, Cart>();
    const repository: CartRepository = {
      async findBySessionId(sessionId) {
        return records.get(sessionId) ?? null;
      },
      async findByAccountId(accountId) {
        return accountCarts.get(accountId) ?? null;
      },
      async save(cart) {
        records.set(cart.sessionId, cart);
        return cart;
      },
      async saveForAccount(accountId, items) {
        const cart: Cart = {
          sessionId: randomUUID(),
          items,
          createdAt: new Date(),
          expiresAt: new Date(Date.now() + 86_400_000),
        };
        accountCarts.set(accountId, cart);
        return cart;
      },
      async claimSessionCart(accountId, sessionId) {
        const guestCart = records.get(sessionId);
        const accountCart = accountCarts.get(accountId);
        if (!guestCart) return accountCart ?? null;
        const mergedItems = new Map((accountCart?.items ?? []).map((item) => [item.skuId, item]));
        for (const guestItem of guestCart.items) {
          const current = mergedItems.get(guestItem.skuId);
          mergedItems.set(guestItem.skuId, {
            ...guestItem,
            quantity: Math.min(99, (current?.quantity ?? 0) + guestItem.quantity),
          });
        }
        const cart: Cart = {
          sessionId: accountCart?.sessionId ?? guestCart.sessionId,
          items: [...mergedItems.values()],
          createdAt: accountCart?.createdAt ?? guestCart.createdAt,
          expiresAt: guestCart.expiresAt,
        };
        records.delete(sessionId);
        accountCarts.set(accountId, cart);
        return cart;
      },
      async deleteBySessionId(sessionId) {
        records.delete(sessionId);
      },
      async deleteByAccountId(accountId) {
        accountCarts.delete(accountId);
      },
    };
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const accountId = req.header('x-test-account');
      if (accountId) {
        Object.assign(req as Request, {
          authSession: {
            id: accountId,
            email: 'customer@example.com',
            displayName: 'Cliente',
            role: 'cliente',
            csrfHash: 'test',
          },
        });
      }
      next();
    });
    app.use('/api/carts', createCartsRouter(new CartService(repository)));
    const server = app.listen(0);
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const sessionId = randomUUID();
    const endpoint = `http://127.0.0.1:${port}/api/carts/${sessionId}`;

    try {
      const saved = await fetch(endpoint, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [{ skuId: 104, name: 'Pastilha de freio', quantity: 2, priceCents: 4590 }],
        }),
      });
      expect(saved.status).toBe(200);
      expect((await saved.json()).items).toEqual([
        { skuId: 104, name: 'Pastilha de freio', quantity: 2, priceCents: 4590 },
      ]);

      const restored = await fetch(endpoint);
      expect(restored.status).toBe(200);

      const accountId = randomUUID();
      const claimed = await fetch(endpoint, { headers: { 'x-test-account': accountId } });
      expect(claimed.status).toBe(200);
      expect((await claimed.json()).items[0].quantity).toBe(2);
      expect(records.has(sessionId)).toBe(false);
      expect((await fetch(endpoint)).status).toBe(404);

      const accountUpdate = await fetch(`http://127.0.0.1:${port}/api/carts/${randomUUID()}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'x-test-account': accountId,
        },
        body: JSON.stringify({
          items: [{ skuId: 104, name: 'Pastilha de freio', quantity: 3, priceCents: 4590 }],
        }),
      });
      expect(accountUpdate.status).toBe(200);
      expect(accountCarts.get(accountId)?.items[0].quantity).toBe(3);

      const secondGuestSession = randomUUID();
      await fetch(`http://127.0.0.1:${port}/api/carts/${secondGuestSession}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [{ skuId: 104, name: 'Pastilha de freio', quantity: 2, priceCents: 4590 }],
        }),
      });
      const merged = await fetch(`http://127.0.0.1:${port}/api/carts/${secondGuestSession}`, {
        headers: { 'x-test-account': accountId },
      });
      expect((await merged.json()).items[0].quantity).toBe(5);

      const otherAccount = await fetch(endpoint, { headers: { 'x-test-account': randomUUID() } });
      expect(otherAccount.status).toBe(404);

      const invalid = await fetch(endpoint, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [{ skuId: 104, name: 'Pastilha de freio', quantity: 0, priceCents: 4590 }],
        }),
      });
      expect(invalid.status).toBe(400);

      const cleared = await fetch(endpoint, { method: 'DELETE' });
      expect(cleared.status).toBe(204);
      expect((await fetch(endpoint)).status).toBe(404);
      expect((await fetch('http://127.0.0.1:' + port + '/api/carts/not-a-uuid')).status).toBe(400);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
