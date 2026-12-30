import { describe, expect, it, vi } from 'vitest';
import type { Request } from 'express';
import { resolveRequestId } from '../../app/core/request_id.js';

describe('request id', () => {
  it('não propaga x-request-id com mais de 64 caracteres', () => {
    const req = {
      header: vi.fn().mockReturnValue('x'.repeat(65)),
    } as unknown as Request & { requestId?: string };

    const requestId = resolveRequestId(req);

    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(requestId).not.toBe('x'.repeat(65));
    expect(req.requestId).toBe(requestId);
  });
});
