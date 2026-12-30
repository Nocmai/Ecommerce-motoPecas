/** Testa validação, integração simulada e limite de tempo para cotação de frete. */
import express from 'express';
import { describe, expect, it, vi } from 'vitest';
import {
  createMelhorEnvioFreightQuoteService,
  type FreightProductRepository,
  type TrustedFreightProduct,
} from '../../app/modules/shipping/freightQuoteService.js';
import { createFreightQuoteRouter } from '../../app/modules/shipping/freightQuoteRouter.js';

const env = {
  MELHOR_ENVIO_ACCESS_TOKEN: 'sandbox-test-token',
  MELHOR_ENVIO_ORIGIN_POSTAL_CODE: '70000-000',
  MELHOR_ENVIO_SERVICES: '1,2',
};

const product: TrustedFreightProduct = {
  productId: 'sku-1',
  widthCm: 20,
  heightCm: 10,
  lengthCm: 30,
  weightKg: 1.5,
  insuranceValue: 149.9,
};

const requestedItems = [{ productId: 'sku-1', quantity: 2 }];

async function withRouter(
  service: ReturnType<typeof createMelhorEnvioFreightQuoteService>,
  run: (baseUrl: string) => Promise<void>,
) {
  const app = express();
  app.use(express.json());
  app.use('/shipping', createFreightQuoteRouter(service));
  const server = app.listen(0);
  const port = (server.address() as { port: number }).port;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function mockResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: vi.fn().mockResolvedValue(body),
  } as unknown as Response;
}

describe('isolated Melhor Envio freight quote module', () => {
  it('sends only catalog product data to the explicit sandbox endpoint and returns validated offers', async () => {
    const products: FreightProductRepository = {
      getShippingProducts: vi.fn().mockResolvedValue([product]),
    };
    const fetchMock = vi.fn().mockResolvedValue(
      mockResponse([
        {
          id: 1,
          name: 'PAC',
          price: '18.50',
          delivery_time: 4,
          delivery_range: { min: 3, max: 5 },
          company: { id: 1, name: 'Correios' },
        },
      ]),
    );
    const service = createMelhorEnvioFreightQuoteService(products, env, fetchMock);

    await withRouter(service, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/shipping/quote`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          destination: { postalCode: '01001-000' },
          items: requestedItems,
        }),
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        options: [
          {
            id: 1,
            name: 'PAC',
            price: 18.5,
            deliveryTime: 4,
            deliveryRange: { min: 3, max: 5 },
            company: { id: 1, name: 'Correios' },
          },
        ],
      });
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(fetchMock.mock.calls[0][0]).toBe(
        'https://sandbox.melhorenvio.com.br/api/v2/me/shipment/calculate',
      );
      const init = fetchMock.mock.calls[0][1] as RequestInit;
      expect(init.headers).toMatchObject({ Authorization: 'Bearer sandbox-test-token' });
      expect(JSON.parse(String(init.body))).toEqual({
        from: { postal_code: '70000000' },
        to: { postal_code: '01001000' },
        services: '1,2',
        products: [
          {
            id: 'sku-1',
            width: 20,
            height: 10,
            length: 30,
            weight: 1.5,
            insurance_value: 149.9,
            quantity: 2,
          },
        ],
      });
    });
  });

  it('accepts a single quote offer returned as an object', async () => {
    const products: FreightProductRepository = {
      getShippingProducts: vi.fn().mockResolvedValue([product]),
    };
    const fetchMock = vi.fn().mockResolvedValue(
      mockResponse({
        id: 1,
        name: 'PAC',
        price: '18.50',
        delivery_time: 4,
        company: { id: 1, name: 'Correios' },
      }),
    );
    const service = createMelhorEnvioFreightQuoteService(products, env, fetchMock);

    await withRouter(service, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/shipping/quote`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          destination: { postalCode: '01001000' },
          items: requestedItems,
        }),
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        options: [
          {
            id: 1,
            name: 'PAC',
            price: 18.5,
            deliveryTime: 4,
            company: { id: 1, name: 'Correios' },
          },
        ],
      });
    });
  });

  it('surfaces a bounded provider reason when no offer has a valid price', async () => {
    const products: FreightProductRepository = {
      getShippingProducts: vi.fn().mockResolvedValue([product]),
    };
    const fetchMock = vi.fn().mockResolvedValue(
      mockResponse({
        id: 1,
        name: 'PAC',
        error: 'Produto fora da área de atendimento',
        company: { id: 1, name: 'Correios' },
      }),
    );
    const service = createMelhorEnvioFreightQuoteService(products, env, fetchMock);

    await withRouter(service, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/shipping/quote`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          destination: { postalCode: '01001000' },
          items: requestedItems,
        }),
      });
      const body = await response.json();

      expect(response.status).toBe(503);
      expect(body.error).toBe('FREIGHT_PROVIDER_UNAVAILABLE');
      expect(body.message).toContain('Produto fora da área de atendimento');
    });
  });

  it('rejects client-supplied product authority and never calls the catalog or provider', async () => {
    const products: FreightProductRepository = {
      getShippingProducts: vi.fn(),
    };
    const fetchMock = vi.fn();
    const service = createMelhorEnvioFreightQuoteService(products, env, fetchMock);

    await withRouter(service, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/shipping/quote`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          destination: { postalCode: '01001000' },
          items: [{ ...requestedItems[0], weightKg: 99, insuranceValue: 0.01 }],
        }),
      });
      expect(response.status).toBe(422);
      expect((await response.json()).error).toBe('FREIGHT_VALIDATION_ERROR');
    });
    expect(products.getShippingProducts).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports absent credentials or service configuration explicitly', async () => {
    const products: FreightProductRepository = {
      getShippingProducts: vi.fn().mockResolvedValue([product]),
    };
    const fetchMock = vi.fn();
    const service = createMelhorEnvioFreightQuoteService(
      products,
      { MELHOR_ENVIO_ORIGIN_POSTAL_CODE: env.MELHOR_ENVIO_ORIGIN_POSTAL_CODE },
      fetchMock,
    );

    await withRouter(service, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/shipping/quote`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ destination: { postalCode: '01001000' }, items: requestedItems }),
      });
      expect(response.status).toBe(503);
      expect((await response.json()).error).toBe('FREIGHT_CONFIGURATION_MISSING');
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports upstream failure explicitly without blocking another delivery method', async () => {
    const products: FreightProductRepository = {
      getShippingProducts: vi.fn().mockResolvedValue([product]),
    };
    const fetchMock = vi.fn().mockResolvedValue(mockResponse({ message: 'offline' }, 503));
    const service = createMelhorEnvioFreightQuoteService(products, env, fetchMock);

    await withRouter(service, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/shipping/quote`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ destination: { postalCode: '01001000' }, items: requestedItems }),
      });
      expect(response.status).toBe(503);
      expect((await response.json()).error).toBe('FREIGHT_PROVIDER_UNAVAILABLE');
    });
  });

  it.each([
    [401, 'token sandbox está ativo e autorizado'],
    [403, 'token sandbox está ativo e autorizado'],
    [422, 'serviço selecionado e as dimensões dos produtos'],
  ])('explains provider HTTP %i without exposing its response body', async (status, expectedHint) => {
    const products: FreightProductRepository = {
      getShippingProducts: vi.fn().mockResolvedValue([product]),
    };
    const fetchMock = vi.fn().mockResolvedValue(
      mockResponse({ message: 'private upstream detail' }, status),
    );
    const service = createMelhorEnvioFreightQuoteService(products, env, fetchMock);

    await withRouter(service, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/shipping/quote`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ destination: { postalCode: '01001000' }, items: requestedItems }),
      });
      const body = await response.json();

      expect(response.status).toBe(503);
      expect(body.error).toBe('FREIGHT_PROVIDER_UNAVAILABLE');
      expect(body.message).toContain(`HTTP ${status}`);
      expect(body.message).toContain(expectedHint);
      expect(JSON.stringify(body)).not.toContain('private upstream detail');
    });
  });

  it('rejects invalid provider payloads rather than returning unvalidated quotes', async () => {
    const products: FreightProductRepository = {
      getShippingProducts: vi.fn().mockResolvedValue([product]),
    };
    const fetchMock = vi.fn().mockResolvedValue(
      mockResponse({ message: 'private upstream detail' }),
    );
    const service = createMelhorEnvioFreightQuoteService(products, env, fetchMock);

    await withRouter(service, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/shipping/quote`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ destination: { postalCode: '01001000' }, items: requestedItems }),
      });
      expect(response.status).toBe(502);
      const body = await response.json();
      expect(body.error).toBe('FREIGHT_PROVIDER_INVALID_RESPONSE');
      expect(body.message).toContain('objeto com campos message');
      expect(body.message).toContain('lista de cotações');
      expect(body.message).not.toContain('private upstream detail');
    });
  });

  it('aborts a stalled provider request within the hard three-second limit', async () => {
    const products: FreightProductRepository = {
      getShippingProducts: vi.fn().mockResolvedValue([product]),
    };
    const fetchMock = vi.fn(
      () => new Promise<Response>(() => undefined),
    );
    const service = createMelhorEnvioFreightQuoteService(products, env, fetchMock);
    const start = Date.now();

    await expect(
      service.quote({
        destinationPostalCode: '01001000',
        items: requestedItems,
      }),
    ).rejects.toMatchObject({ code: 'FREIGHT_PROVIDER_TIMEOUT', httpStatus: 504 });
    expect(Date.now() - start).toBeLessThan(3_500);
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });
});
