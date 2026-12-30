/** Rotas de Minha Garagem; todas as operações ficam limitadas à conta autenticada. */
import { Router, type Request, type Response, type NextFunction } from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';
import { requireRole } from '../../core/rbac.js';
import { resolveRequestId } from '../../core/request_id.js';

interface GarageRequest extends Request {
  requestId?: string;
  user?: { id: string; role: 'cliente' | 'visitante' | 'atendente' | 'admin' };
}

const garageSchema = z.object({
  brand: z.string().trim().min(1).max(64),
  model: z.string().trim().min(1).max(64),
  year: z.number().int().min(1900).max(2100),
  color: z.string().trim().max(64).optional(),
  plate: z.string().trim().max(16).optional(),
});

export function createGarageRouter(pool: Pool): Router {
  const router = Router();
  router.use(requireRole(['cliente']));

  router.get('/', async (req: GarageRequest, res: Response, next: NextFunction) => {
    try {
      const result = await pool.query(
        `SELECT garage_id, brand, model, year, color, plate, created_at, updated_at
         FROM customer_garage_motos
         WHERE account_id = $1::uuid
         ORDER BY created_at DESC`,
        [req.user!.id]
      );
      res.status(200).json({
        motos: result.rows,
        request_id: resolveRequestId(req),
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/', async (req: GarageRequest, res: Response, next: NextFunction) => {
    const parsed = garageSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(422).json({
        code: 'GARAGE_VALIDATION_ERROR',
        message: 'Dados da moto inválidos.',
        details: parsed.error.flatten().fieldErrors,
        request_id: resolveRequestId(req),
      });
      return;
    }
    try {
      const result = await pool.query(
        `INSERT INTO customer_garage_motos (
           account_id, brand, model, year, color, plate
         ) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (account_id, LOWER(brand), LOWER(model), year) DO UPDATE SET
           color = EXCLUDED.color,
           plate = EXCLUDED.plate,
           updated_at = NOW()
         RETURNING garage_id, brand, model, year, color, plate, created_at, updated_at`,
        [
          req.user!.id,
          parsed.data.brand,
          parsed.data.model,
          parsed.data.year,
          parsed.data.color ?? null,
          parsed.data.plate ?? null,
        ]
      );
      res.status(201).json({
        moto: result.rows[0],
        request_id: resolveRequestId(req),
      });
    } catch (error) {
      next(error);
    }
  });

  router.delete('/:garageId', async (req: GarageRequest, res: Response, next: NextFunction) => {
    try {
      const result = await pool.query(
        `DELETE FROM customer_garage_motos
         WHERE garage_id = $1::uuid AND account_id = $2::uuid`,
        [req.params.garageId, req.user!.id]
      );
      if (result.rowCount === 0) {
        res.status(404).json({
          code: 'GARAGE_MOTO_NOT_FOUND',
          message: 'Moto não encontrada nesta conta.',
          request_id: resolveRequestId(req),
        });
        return;
      }
      res.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  return router;
}
