# Melhor Envio sandbox freight quotes

This module is intentionally not mounted by `server.ts`. The parent application
must explicitly opt in and mount `createFreightQuoteRouter(service)` at its
chosen API prefix.

## Configuration

- `MELHOR_ENVIO_ACCESS_TOKEN`: sandbox bearer token.
- `MELHOR_ENVIO_ORIGIN_POSTAL_CODE`: ship-from CEP (eight digits; formatting is accepted).
- `MELHOR_ENVIO_SERVICES`: comma-separated Melhor Envio service IDs.

There are no credential defaults. Missing or invalid settings return
`FREIGHT_CONFIGURATION_MISSING` with HTTP 503. Requests go only to
`https://sandbox.melhorenvio.com.br/api/v2/me/shipment/calculate`, and the
provider call is aborted after at most three seconds.

## Parent integration

Create a `FreightProductRepository` that implements
`getShippingProducts(items)`. It must look up current product data in the
backend catalog and return one `TrustedFreightProduct` per requested
`productId`, containing `widthCm`, `heightCm`, `lengthCm`, `weightKg`, and
`insuranceValue` (in BRL). Do not populate those values from request data.
Then construct the service and mount its router, e.g.:

```ts
const freightService = createMelhorEnvioFreightQuoteService(productRepository);
app.use('/api/shipping', createFreightQuoteRouter(freightService));
```

`POST /quote` accepts only `{ destination: { postalCode }, items: [{ productId,
quantity }] }`; client-provided weights, dimensions, and prices are rejected.
Success returns `{ options: [{ id, name?, price, deliveryTime?,
deliveryRange?, company? }] }`. Validation responds 422; missing products and
provider/configuration failures return explicit `FREIGHT_*` errors and do not
affect other delivery methods.

Exports: `FreightProductRepository`, `TrustedFreightProduct`,
`FreightItemReference`, `FreightQuoteRequest`, `FreightQuoteOption`,
`FreightQuoteError`, `MelhorEnvioFreightQuoteService`,
`createMelhorEnvioFreightQuoteService`, and `createFreightQuoteRouter`.
