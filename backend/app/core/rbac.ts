// backend/app/core/rbac.ts
import type { NextFunction, Request, Response } from 'express';
import { resolveRequestId } from './request_id.js';

export type AppRole = 'cliente' | 'visitante' | 'atendente' | 'admin';

export interface RbacRequest extends Request {
  requestId?: string;
  user?: {
    id: string;
    role: AppRole;
  };
}

/**
 * Middleware de controle de acesso por papel (RBAC mínimo do DoD).
 * Permite visitante anônimo apenas quando `'visitante'` está explicitamente na lista de papéis aceitos.
 */
export function requireRole(allowedRoles: readonly AppRole[]) {
  const allowed = new Set<AppRole>(allowedRoles);

  return function rbacMiddleware(req: RbacRequest, res: Response, next: NextFunction): void {
    const requestId = resolveRequestId(req);
    res.setHeader('X-Request-Id', requestId);

    const role = req.user?.role;
    const actorId = req.user?.id;

    if (!role || !actorId) {
      // Fluxos públicos de visitante (ex.: solicitação US09 via token) permanecem acessíveis se permitidos.
      if (allowed.has('visitante') && !role) {
        next();
        return;
      }

      res.status(401).json({
        code: 'UNAUTHORIZED',
        message: 'Autenticação obrigatória para acessar este recurso.',
        request_id: requestId,
      });
      return;
    }

    if (!allowed.has(role)) {
      res.status(403).json({
        code: 'FORBIDDEN',
        message: 'Perfil sem permissão para executar esta operação.',
        request_id: requestId,
      });
      return;
    }

    next();
  };
}
