import type { NextFunction, Request, Response } from 'express';
import { resolveRequestId } from './request_id.js';

export interface RateLimitOptions {
  maxRequests: number;
  windowMs: number;
}

export function createRateLimit({ maxRequests, windowMs }: RateLimitOptions) {
  const requestsByIp = new Map<string, { count: number; resetsAt: number }>();
  let lastCleanupAt = 0;

  return (req: Request, res: Response, next: NextFunction): void => {
    const now = Date.now();
    if (now - lastCleanupAt >= Math.min(windowMs, 60_000)) {
      for (const [ip, entry] of requestsByIp) {
        if (entry.resetsAt <= now) requestsByIp.delete(ip);
      }
      lastCleanupAt = now;
    }

    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    let entry = requestsByIp.get(ip);
    if (!entry || entry.resetsAt <= now) {
      entry = { count: 0, resetsAt: now + windowMs };
      requestsByIp.set(ip, entry);
    }

    if (entry.count >= maxRequests) {
      const requestId = resolveRequestId(req as Request & { requestId?: string });
      const retryAfterSeconds = Math.max(1, Math.ceil((entry.resetsAt - now) / 1000));
      res.setHeader('X-Request-Id', requestId);
      res.setHeader('Retry-After', String(retryAfterSeconds));
      res.status(429).json({
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Limite de requisições excedido. Tente novamente mais tarde.',
        request_id: requestId,
      });
      return;
    }

    entry.count += 1;
    next();
  };
}
