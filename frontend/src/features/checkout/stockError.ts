export function isOutOfStockError(error: {
  status?: unknown;
  code?: unknown;
  error?: unknown;
}): boolean {
  return error.code === 'OUT_OF_STOCK' || error.error === 'OUT_OF_STOCK';
}
