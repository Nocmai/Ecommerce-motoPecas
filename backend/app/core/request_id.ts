// backend/app/core/request_id.ts
import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

const MAX_REQUEST_ID_LENGTH = 64;

/**
 * Resolve ou gera um identificador de correlação `request_id` para rastreabilidade (RNF-02).
 */
export function resolveRequestId(req: Request & { requestId?: string }): string {
  const requestIdFromRequest = req.requestId?.trim();
  const requestIdFromHeader = req.header('x-request-id')?.trim();
  const existing =
    requestIdFromRequest && requestIdFromRequest.length <= MAX_REQUEST_ID_LENGTH
      ? requestIdFromRequest
      : requestIdFromHeader;
  const requestId =
    existing && existing.length > 0 && existing.length <= MAX_REQUEST_ID_LENGTH
      ? existing
      : crypto.randomUUID();
  req.requestId = requestId;
  return requestId;
}

/**
 * Middleware Express que anexa e propaga `x-request-id` em todas as requisições.
 */
export function attachRequestId(req: Request, res: Response, next: NextFunction): void {
  const requestId = resolveRequestId(req as Request & { requestId?: string });
  res.setHeader('x-request-id', requestId);
  next();
}
