/** Valida pedidos de cotação e converte falhas do provedor em respostas HTTP explícitas. */
import { Router } from 'express';
import { z } from 'zod';
import { FreightQuoteError, type MelhorEnvioFreightQuoteService } from './freightQuoteService.js';

const quoteRequestSchema = z
  .object({
    destination: z
      .object({
        postalCode: z.string().trim().min(1).max(10),
      })
      .strict(),
    items: z
      .array(
        z
          .object({
            productId: z.string().trim().min(1).max(128),
            quantity: z.number().int().positive().max(100),
          })
          .strict(),
      )
      .min(1)
      .max(100),
  })
  .strict();

export function createFreightQuoteRouter(service: MelhorEnvioFreightQuoteService): Router {
  const router = Router();

  router.post('/quote', async (req, res) => {
    const parsed = quoteRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({
        error: 'FREIGHT_VALIDATION_ERROR',
        message: 'Informe apenas CEP de destino, IDs de produto e quantidades válidas.',
        details: parsed.error.flatten(),
      });
      return;
    }

    try {
      const options = await service.quote({
        destinationPostalCode: parsed.data.destination.postalCode,
        items: parsed.data.items,
      });
      res.status(200).json({ options });
    } catch (error) {
      if (error instanceof FreightQuoteError) {
        res.status(error.httpStatus).json({ error: error.code, message: error.message });
        return;
      }
      res.status(503).json({
        error: 'FREIGHT_PROVIDER_UNAVAILABLE',
        message: 'O serviço de cotação de frete está indisponível.',
      });
    }
  });

  return router;
}
