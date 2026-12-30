/** Calcula frete com dados do catálogo e valida configuração e resposta externa. */
import { z } from 'zod';

const ME_SHIPMENT_CALCULATE_URL =
  'https://sandbox.melhorenvio.com.br/api/v2/me/shipment/calculate';
const MAX_TIMEOUT_MS = 3_000;

export interface FreightItemReference {
  productId: string;
  quantity: number;
}

export interface TrustedFreightProduct {
  productId: string;
  widthCm: number;
  heightCm: number;
  lengthCm: number;
  weightKg: number;
  insuranceValue: number;
}

export interface FreightProductRepository {
  getShippingProducts(items: FreightItemReference[]): Promise<TrustedFreightProduct[]>;
}

export interface FreightQuoteRequest {
  destinationPostalCode: string;
  items: FreightItemReference[];
}

export interface FreightQuoteOption {
  id: string | number;
  name?: string;
  price: number;
  deliveryTime?: number;
  deliveryRange?: { min: number; max: number };
  company?: { id?: number | string; name?: string };
}

export interface MelhorEnvioEnvironment {
  MELHOR_ENVIO_ACCESS_TOKEN?: string;
  MELHOR_ENVIO_ORIGIN_POSTAL_CODE?: string;
  MELHOR_ENVIO_SERVICES?: string;
}

export class FreightQuoteError extends Error {
  constructor(
    public readonly code: string,
    public readonly httpStatus: number,
    message: string,
  ) {
    super(message);
    this.name = 'FreightQuoteError';
  }
}

const trustedProductSchema = z.object({
  productId: z.string().trim().min(1),
  widthCm: z.number().finite().positive().max(150),
  heightCm: z.number().finite().positive().max(150),
  lengthCm: z.number().finite().positive().max(150),
  weightKg: z.number().finite().positive().max(100),
  insuranceValue: z.number().finite().nonnegative(),
});

const providerOfferSchema = z.object({
  id: z.union([z.string().min(1), z.number().finite()]),
  name: z.string().optional(),
  price: z
    .union([z.string().regex(/^\d+(?:\.\d{1,2})?$/), z.number().finite().nonnegative()])
    .nullable()
    .optional(),
  delivery_time: z.number().int().nonnegative().nullable().optional(),
  delivery_range: z
    .object({
      min: z.number().int().nonnegative(),
      max: z.number().int().nonnegative(),
    })
    .nullable()
    .optional(),
  company: z
    .object({
      id: z.union([z.string(), z.number()]).optional(),
      name: z.string().optional(),
    })
    .optional(),
  error: z.string().nullable().optional(),
});

const providerResponseSchema = z.union([z.array(providerOfferSchema), providerOfferSchema]);

function describeProviderPayload(value: unknown): string {
  if (Array.isArray(value)) return `array com ${value.length} item(ns)`;
  if (value === null) return 'null';
  if (typeof value !== 'object') return typeof value;
  const keys = Object.keys(value)
    .filter((key) => /^[a-zA-Z0-9_-]{1,32}$/.test(key))
    .slice(0, 5);
  return keys.length > 0 ? `objeto com campos ${keys.join(', ')}` : 'objeto';
}

function safeProviderError(value: string | null | undefined): string | undefined {
  const message = value?.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return message ? message.slice(0, 200) : undefined;
}

function normalizedPostalCode(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const digits = value.replace(/\D/g, '');
  return /^\d{8}$/.test(digits) ? digits : undefined;
}

function configuration(env: MelhorEnvioEnvironment) {
  const token = env.MELHOR_ENVIO_ACCESS_TOKEN?.trim();
  const originPostalCode = normalizedPostalCode(env.MELHOR_ENVIO_ORIGIN_POSTAL_CODE);
  const services = env.MELHOR_ENVIO_SERVICES?.split(',')
    .map((service) => service.trim())
    .filter(Boolean);

  if (!token || !originPostalCode || !services?.length || services.some((id) => !/^\d+$/.test(id))) {
    throw new FreightQuoteError(
      'FREIGHT_CONFIGURATION_MISSING',
      503,
      'Cotação Melhor Envio não configurada: verifique token, CEP de origem e serviços.',
    );
  }

  return { token, originPostalCode, services: services.join(',') };
}

function validPrice(value: string | number | null | undefined): number | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  if (typeof value === 'string' && !/^\d+(?:\.\d{1,2})?$/.test(value)) return undefined;
  const price = Number(value);
  return Number.isFinite(price) && price >= 0 ? price : undefined;
}

export class MelhorEnvioFreightQuoteService {
  constructor(
    private readonly products: FreightProductRepository,
    private readonly env: MelhorEnvioEnvironment = process.env,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async quote(request: FreightQuoteRequest): Promise<FreightQuoteOption[]> {
    const config = configuration(this.env);
    const destinationPostalCode = normalizedPostalCode(request.destinationPostalCode);
    if (!destinationPostalCode || request.items.length === 0) {
      throw new FreightQuoteError(
        'FREIGHT_VALIDATION_ERROR',
        422,
        'Informe um CEP de destino válido e ao menos um produto.',
      );
    }

    let resolvedProducts: TrustedFreightProduct[];
    try {
      resolvedProducts = await this.products.getShippingProducts(request.items);
    } catch {
      throw new FreightQuoteError(
        'FREIGHT_PRODUCTS_UNAVAILABLE',
        503,
        'Não foi possível consultar os produtos para cotar o frete.',
      );
    }

    const requestedIds = new Set(request.items.map((item) => item.productId));
    if (
      resolvedProducts.length !== requestedIds.size ||
      new Set(resolvedProducts.map((item) => item.productId)).size !== resolvedProducts.length ||
      resolvedProducts.some((item) => !requestedIds.has(item.productId))
    ) {
      throw new FreightQuoteError(
        'FREIGHT_PRODUCTS_UNAVAILABLE',
        503,
        'O catálogo não retornou os dados atuais de todos os produtos.',
      );
    }

    const quantities = new Map(request.items.map((item) => [item.productId, item.quantity]));
    const parsedProducts = z.array(trustedProductSchema).safeParse(resolvedProducts);
    if (!parsedProducts.success) {
      throw new FreightQuoteError(
        'FREIGHT_PRODUCTS_INVALID',
        503,
        'O catálogo retornou dados de frete inválidos.',
      );
    }

    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(() => {
        controller.abort();
        reject(
          new FreightQuoteError(
            'FREIGHT_PROVIDER_TIMEOUT',
            504,
            'A cotação Melhor Envio excedeu o limite de 3 segundos.',
          ),
        );
      }, MAX_TIMEOUT_MS);
    });
    try {
      const request = async (): Promise<FreightQuoteOption[]> => {
        const response = await this.fetchImpl(ME_SHIPMENT_CALCULATE_URL, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${config.token}`,
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from: { postal_code: config.originPostalCode },
            to: { postal_code: destinationPostalCode },
            services: config.services,
            products: parsedProducts.data.map((product) => ({
              id: product.productId,
              width: product.widthCm,
              height: product.heightCm,
              length: product.lengthCm,
              weight: product.weightKg,
              insurance_value: product.insuranceValue,
              quantity: quantities.get(product.productId),
            })),
          }),
          signal: controller.signal,
        });

        if (!response.ok) {
          const message =
            response.status === 401 || response.status === 403
              ? `Melhor Envio recusou a autenticação (HTTP ${response.status}). Confira se o token sandbox está ativo e autorizado.`
              : response.status === 400 || response.status === 422
                ? `Melhor Envio rejeitou os dados da cotação (HTTP ${response.status}). Confira o serviço selecionado e as dimensões dos produtos.`
                : response.status === 429
                  ? 'Melhor Envio limitou as cotações temporariamente (HTTP 429). Tente novamente em instantes.'
                  : `O serviço de cotação Melhor Envio está indisponível (HTTP ${response.status}).`;
          throw new FreightQuoteError(
            'FREIGHT_PROVIDER_UNAVAILABLE',
            503,
            message,
          );
        }

        let rawResponse: unknown;
        try {
          rawResponse = await response.json();
        } catch {
          throw new FreightQuoteError(
            'FREIGHT_PROVIDER_INVALID_RESPONSE',
            502,
            `Melhor Envio respondeu HTTP ${response.status} com conteúdo que não é JSON.`,
          );
        }

        const parsedResponse = providerResponseSchema.safeParse(rawResponse);
        if (!parsedResponse.success) {
          throw new FreightQuoteError(
            'FREIGHT_PROVIDER_INVALID_RESPONSE',
            502,
            `Melhor Envio respondeu HTTP ${response.status} em formato inesperado: ${describeProviderPayload(rawResponse)}; era esperada uma lista de cotações.`,
          );
        }

        const offers = Array.isArray(parsedResponse.data) ? parsedResponse.data : [parsedResponse.data];
        const options = offers.flatMap((offer): FreightQuoteOption[] => {
          const price = offer.error ? undefined : validPrice(offer.price);
          if (price === undefined) return [];
          return [
            {
              id: offer.id,
              ...(offer.name ? { name: offer.name } : {}),
              price,
              ...(offer.delivery_time != null ? { deliveryTime: offer.delivery_time } : {}),
              ...(offer.delivery_range
                ? {
                    deliveryRange: {
                      min: offer.delivery_range.min,
                      max: offer.delivery_range.max,
                    },
                  }
                : {}),
              ...(offer.company ? { company: offer.company } : {}),
            },
          ];
        });

        if (options.length === 0) {
          const providerError = offers
            .map((offer) => safeProviderError(offer.error))
            .find((message) => message !== undefined);
          throw new FreightQuoteError(
            'FREIGHT_PROVIDER_UNAVAILABLE',
            503,
            providerError
              ? `Nenhum serviço de entrega está disponível para este destino. Motivo informado pelo Melhor Envio: ${providerError}`
              : 'Nenhum serviço de entrega está disponível para este destino.',
          );
        }
        return options;
      };

      return await Promise.race([request(), timeoutPromise]);
    } catch (error) {
      if (error instanceof FreightQuoteError) throw error;
      if (controller.signal.aborted) {
        throw new FreightQuoteError(
          'FREIGHT_PROVIDER_TIMEOUT',
          504,
          'A cotação Melhor Envio excedeu o limite de 3 segundos.',
        );
      }
      throw new FreightQuoteError(
        'FREIGHT_PROVIDER_UNAVAILABLE',
        503,
        'O serviço de cotação Melhor Envio está indisponível.',
      );
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }
}

export function createMelhorEnvioFreightQuoteService(
  products: FreightProductRepository,
  env?: MelhorEnvioEnvironment,
  fetchImpl?: typeof fetch,
): MelhorEnvioFreightQuoteService {
  return new MelhorEnvioFreightQuoteService(products, env, fetchImpl);
}
