export interface CartItem {
  skuId: number;
  name: string;
  quantity: number;
  priceCents: number;
}

export interface Cart {
  sessionId: string;
  items: CartItem[];
  createdAt: Date;
  expiresAt: Date;
}

export interface CartRepository {
  findBySessionId(sessionId: string): Promise<Cart | null>;
  findByAccountId(accountId: string): Promise<Cart | null>;
  save(cart: Cart): Promise<Cart>;
  saveForAccount(accountId: string, items: CartItem[]): Promise<Cart>;
  claimSessionCart(accountId: string, sessionId: string): Promise<Cart | null>;
  deleteBySessionId(sessionId: string): Promise<void>;
  deleteByAccountId(accountId: string): Promise<void>;
}

const DEFAULT_CART_TTL_MS = 1000 * 60 * 60 * 24; // 24 horas

export class CartService {
  constructor(
    private readonly cartRepository: CartRepository,
    private readonly ttlMs: number = DEFAULT_CART_TTL_MS,
  ) {}

  async getCartBySessionId(sessionId: string): Promise<Cart | null> {
    if (!sessionId) {
      throw new Error('sessionId é obrigatório.');
    }

    return this.cartRepository.findBySessionId(sessionId);
  }

  async getOrClaimAccountCart(accountId: string, sessionId: string): Promise<Cart | null> {
    if (!accountId || !sessionId) {
      throw new Error('accountId e sessionId são obrigatórios.');
    }

    return this.cartRepository.claimSessionCart(accountId, sessionId);
  }

  async saveAccountCart(accountId: string, items: CartItem[]): Promise<Cart> {
    if (!accountId) {
      throw new Error('accountId é obrigatório.');
    }

    return this.cartRepository.saveForAccount(accountId, items);
  }

  async saveCart(sessionId: string, items: CartItem[]): Promise<Cart> {
    if (!sessionId) {
      throw new Error('sessionId é obrigatório.');
    }

    const now = new Date();
    const expiresAt = new Date(now.getTime() + this.ttlMs);

    const cart: Cart = {
      sessionId,
      items,
      createdAt: now,
      expiresAt,
    };

    return this.cartRepository.save(cart);
  }

  async clearCart(sessionId: string): Promise<void> {
    if (!sessionId) {
      throw new Error('sessionId é obrigatório.');
    }

    return this.cartRepository.deleteBySessionId(sessionId);
  }

  async clearAccountCart(accountId: string): Promise<void> {
    if (!accountId) {
      throw new Error('accountId é obrigatório.');
    }

    return this.cartRepository.deleteByAccountId(accountId);
  }
}
