import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { requireRole, type AppRole } from '../../core/rbac.js';
import { resolveRequestId } from '../../core/request_id.js';
import { CatalogService } from './service.js';
import type { CreateCatalogItemInput } from './types.js';

interface CatalogRequest extends Request {
  requestId?: string;
  user?: {
    id: string;
    role: AppRole;
  };
}

const compatibilitySchema = z.object({
  brand: z.string().trim().min(1).max(64),
  model: z.string().trim().min(1).max(64),
  year: z.number().int().nullable().optional(),
});

const createItemSchema = z.object({
  skuCode: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(180),
  priceCents: z.number().int().nonnegative(),
  initialStock: z.number().int().nonnegative(),
  size: z.string().trim().max(64).nullable().optional(),
  color: z.string().trim().max(64).nullable().optional(),
  // Mantém compatibilidade com clientes antigos e valida os novos dados de apresentação.
  description: z.string().trim().max(2000).optional(),
  category: z.string().trim().min(1).max(80).optional(),
  imageUrl: z.string().url().nullable().optional(),
  isUniversal: z.boolean().default(false),
  compatibilities: z.array(compatibilitySchema).default([]),
});

const availabilityQuerySchema = z
  .array(z.number().int().positive().safe())
  .min(1)
  .max(100);

function parseFilter(req: Request) {
  const rawYear = typeof req.query.year === 'string' ? Number(req.query.year) : undefined;
  return {
    brand: typeof req.query.brand === 'string' ? req.query.brand.trim() || undefined : undefined,
    model: typeof req.query.model === 'string' ? req.query.model.trim() || undefined : undefined,
    year: rawYear !== undefined && Number.isInteger(rawYear) ? rawYear : undefined,
  };
}

export function createCatalogRouter(service: CatalogService): Router {
  const router = Router();

  const handleListItems = async (
    req: CatalogRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    const requestId = resolveRequestId(req);
    res.setHeader('X-Request-Id', requestId);
    try {
      const result = await service.findPublicItems(parseFilter(req));
      res.status(200).json({ ...result, request_id: requestId });
    } catch (error) {
      next(error);
    }
  };

  router.get('/', handleListItems);
  router.get('/items', handleListItems);

  router.get(
    '/items/availability',
    async (req: CatalogRequest, res: Response, next: NextFunction): Promise<void> => {
      const requestId = resolveRequestId(req);
      res.setHeader('X-Request-Id', requestId);
      const rawIds = typeof req.query.skuIds === 'string' ? req.query.skuIds.split(',') : [];
      const parsed = availabilityQuerySchema.safeParse(
        rawIds.map((value) => (value.trim() ? Number(value) : NaN))
      );
      if (!parsed.success) {
        res.status(422).json({
          code: 'VALIDATION_ERROR',
          details: parsed.error.flatten(),
          request_id: requestId,
        });
        return;
      }

      try {
        const result = await service.getAvailability(parsed.data);
        res.status(200).json({ ...result, request_id: requestId });
      } catch (error) {
        next(error);
      }
    }
  );

  router.post(
    '/items',
    requireRole(['admin']),
    async (req: CatalogRequest, res: Response, next: NextFunction): Promise<void> => {
      const requestId = resolveRequestId(req);
      res.setHeader('X-Request-Id', requestId);
      const parsed = createItemSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(422).json({
          code: 'VALIDATION_ERROR',
          details: parsed.error.flatten().fieldErrors,
          request_id: requestId,
        });
        return;
      }

      try {
        const item = await service.createItem(parsed.data as CreateCatalogItemInput);
        res.status(201).json({ item, request_id: requestId });
      } catch (error) {
        if (
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          error.code === '23505'
        ) {
          res.status(409).json({
            code: 'SKU_CODE_ALREADY_EXISTS',
            request_id: requestId,
          });
          return;
        }
        next(error);
      }
    }
  );

  return router;
}
