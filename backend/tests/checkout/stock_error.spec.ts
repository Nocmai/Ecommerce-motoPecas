import { describe, expect, it } from 'vitest';
import { isOutOfStockError } from '../../../frontend/src/features/checkout/stockError';

describe('checkout stock conflict normalization', () => {
  it('only treats conflicts with the OUT_OF_STOCK code as missing inventory', () => {
    expect(isOutOfStockError({ status: 409, code: 'OUT_OF_STOCK' })).toBe(true);
    expect(isOutOfStockError({ status: 409, code: 'ORDER_STATE_CONFLICT' })).toBe(false);
    expect(isOutOfStockError({ status: 409, error: 'ORDER_STATE_CONFLICT' })).toBe(false);
  });
});
