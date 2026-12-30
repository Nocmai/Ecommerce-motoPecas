import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { Cart, CartRepository } from './service.js';

interface VisitorCartRow {
  session_id: string;
  items: Cart['items'];
  account_id: string | null;
  created_at: Date;
  expires_at: Date;
}

export class PostgresCartRepository implements CartRepository {
  constructor(private readonly pool: Pool) {}

  async findBySessionId(sessionId: string): Promise<Cart | null> {
    const result = await this.pool.query<VisitorCartRow>(
      `SELECT session_id, items, created_at, expires_at
       FROM visitor_carts
       WHERE session_id = $1
         AND account_id IS NULL
         AND expires_at > NOW()
       LIMIT 1`,
      [sessionId],
    );

    const row = result.rows[0];
    if (!row) {
      return null;
    }

    return {
      sessionId: row.session_id,
      items: row.items,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    };
  }

  async findByAccountId(accountId: string): Promise<Cart | null> {
    const result = await this.pool.query<VisitorCartRow>(
      `SELECT session_id, items, account_id, created_at, expires_at
       FROM visitor_carts
       WHERE account_id = $1
         AND expires_at > NOW()
       LIMIT 1`,
      [accountId],
    );
    const row = result.rows[0];
    return row
      ? {
          sessionId: row.session_id,
          items: row.items,
          createdAt: row.created_at,
          expiresAt: row.expires_at,
        }
      : null;
  }

  async save(cart: Cart): Promise<Cart> {
    const result = await this.pool.query<VisitorCartRow>(
      `INSERT INTO visitor_carts (session_id, items, created_at, expires_at)
       VALUES ($1, $2::jsonb, $3, $4)
       ON CONFLICT (session_id)
       DO UPDATE SET
         items = EXCLUDED.items,
         expires_at = EXCLUDED.expires_at
       WHERE visitor_carts.account_id IS NULL
       RETURNING session_id, items, created_at, expires_at`,
      [
        cart.sessionId,
        JSON.stringify(cart.items),
        cart.createdAt,
        cart.expiresAt,
      ],
    );

    const row = result.rows[0];
    if (!row) {
      throw new Error('O carrinho está vinculado a uma conta autenticada.');
    }

    return {
      sessionId: row.session_id,
      items: row.items,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    };
  }

  async saveForAccount(accountId: string, items: Cart['items']): Promise<Cart> {
    const result = await this.pool.query<VisitorCartRow>(
      `INSERT INTO visitor_carts (session_id, account_id, items, created_at, expires_at)
       VALUES ($1, $2, $3::jsonb, NOW(), NOW() + INTERVAL '24 hours')
       ON CONFLICT (account_id) WHERE account_id IS NOT NULL
       DO UPDATE SET
         items = EXCLUDED.items,
         expires_at = EXCLUDED.expires_at
       RETURNING session_id, items, account_id, created_at, expires_at`,
      [randomUUID(), accountId, JSON.stringify(items)],
    );
    const row = result.rows[0];
    return {
      sessionId: row.session_id,
      items: row.items,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    };
  }

  async claimSessionCart(accountId: string, sessionId: string): Promise<Cart | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        'DELETE FROM visitor_carts WHERE account_id = $1 AND expires_at <= NOW()',
        [accountId],
      );
      const ownedResult = await client.query<VisitorCartRow>(
        `SELECT session_id, items, account_id, created_at, expires_at
         FROM visitor_carts
         WHERE account_id = $1
         FOR UPDATE`,
        [accountId],
      );
      const guestResult = await client.query<VisitorCartRow>(
        `SELECT session_id, items, account_id, created_at, expires_at
         FROM visitor_carts
         WHERE session_id = $1 AND account_id IS NULL AND expires_at > NOW()
         FOR UPDATE`,
        [sessionId],
      );
      const owned = ownedResult.rows[0];
      const guest = guestResult.rows[0];

      if (owned && guest) {
        const mergedItems = new Map(owned.items.map((item) => [item.skuId, { ...item }]));
        for (const guestItem of guest.items) {
          const current = mergedItems.get(guestItem.skuId);
          mergedItems.set(
            guestItem.skuId,
            current
              ? {
                  ...guestItem,
                  quantity: Math.min(99, current.quantity + guestItem.quantity),
                }
              : guestItem,
          );
        }
        await client.query(
          `UPDATE visitor_carts
           SET items = $2::jsonb, expires_at = NOW() + INTERVAL '24 hours'
           WHERE account_id = $1`,
          [accountId, JSON.stringify([...mergedItems.values()])],
        );
        await client.query('DELETE FROM visitor_carts WHERE session_id = $1', [sessionId]);
      } else if (guest) {
        await client.query(
          `UPDATE visitor_carts
           SET account_id = $2, expires_at = NOW() + INTERVAL '24 hours'
           WHERE session_id = $1`,
          [sessionId, accountId],
        );
      }

      await client.query('COMMIT');
      return this.findByAccountId(accountId);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async deleteBySessionId(sessionId: string): Promise<void> {
    await this.pool.query(
      `DELETE FROM visitor_carts WHERE session_id = $1 AND account_id IS NULL`,
      [sessionId],
    );
  }

  async deleteByAccountId(accountId: string): Promise<void> {
    await this.pool.query('DELETE FROM visitor_carts WHERE account_id = $1', [accountId]);
  }
}
