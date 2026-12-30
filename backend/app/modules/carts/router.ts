import { Router, Request, Response } from 'express';
import { z } from 'zod';
import type { CartService } from './service.js';
import type { AuthSession } from '../auth/repository.js';

interface CartRequest extends Request {
  authSession?: AuthSession;
}

const sessionIdSchema = z.string().uuid();
const cartItemsSchema = z.array(
  z.object({
    skuId: z.number().int().positive(),
    name: z.string().trim().min(1).max(180),
    quantity: z.number().int().min(1).max(99),
    priceCents: z.number().int().nonnegative(),
  }).strict()
).max(100);
const saveCartBodySchema = z.object({ items: cartItemsSchema }).strict();

export function createCartsRouter(cartService: CartService): Router {
  const router = Router();

  // GET /carts/:sessionId — buscar carrinho ativo
  router.get('/:sessionId', async (req: CartRequest, res: Response, next) => {
    try {
      const sessionId = sessionIdSchema.parse(req.params.sessionId);
      const cart = req.authSession?.role === 'cliente'
        ? await cartService.getOrClaimAccountCart(req.authSession.id, sessionId)
        : await cartService.getCartBySessionId(sessionId);

      if (!cart) {
        return res
          .status(404)
          .json({ message: 'Carrinho não encontrado ou expirado.' });
      }

      return res.json(cart);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: 'Identificador de carrinho inválido.' });
      }
      return next(error);
    }
  });

  // PUT /carts/:sessionId — criar ou atualizar carrinho
  router.put('/:sessionId', async (req: CartRequest, res: Response, next) => {
    try {
      const sessionId = sessionIdSchema.parse(req.params.sessionId);
      const { items } = saveCartBodySchema.parse(req.body);

      const cart = req.authSession?.role === 'cliente'
        ? await cartService.saveAccountCart(req.authSession.id, items)
        : await cartService.saveCart(sessionId, items);
      return res.status(200).json(cart);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: 'Dados do carrinho inválidos.' });
      }
      return next(error);
    }
  });

  // DELETE /carts/:sessionId — limpar carrinho
  router.delete('/:sessionId', async (req: CartRequest, res: Response, next) => {
    try {
      const sessionId = sessionIdSchema.parse(req.params.sessionId);
      if (req.authSession?.role === 'cliente') {
        await cartService.clearAccountCart(req.authSession.id);
      } else {
        await cartService.clearCart(sessionId);
      }

      return res.status(204).send();
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: 'Identificador de carrinho inválido.' });
      }
      return next(error);
    }
  });

  return router;
}
