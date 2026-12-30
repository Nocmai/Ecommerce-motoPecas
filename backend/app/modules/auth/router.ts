import crypto from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { createRateLimit } from '../../core/rate_limit.js';
import { resolveRequestId } from '../../core/request_id.js';
import type { AuthRepository, AuthSession } from './repository.js';
import { AccountAuthService, hashSessionSecret, SESSION_TTL_SECONDS } from './service.js';

const SESSION_COOKIE = 'cerrado_session';
const loginSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(1).max(1024),
});
const registerSchema = z
  .object({
    email: z.string().email().max(254),
    display_name: z.string().trim().min(1).max(120),
    password: z.string().min(12).max(1024),
    role: z.enum(['cliente']).optional(),
  })
  .strict();

export interface AccountAuthRequest extends Request {
  requestId?: string;
  user?: { id: string; role: AuthSession['role'] };
  authSession?: AuthSession;
}

export interface AccountAuthOptions {
  production?: boolean;
}

function isProduction(options: AccountAuthOptions): boolean {
  return options.production ?? process.env.NODE_ENV === 'production';
}

function readSessionCookie(req: Request): string | null {
  const cookieHeader = req.header('cookie');
  if (!cookieHeader) return null;
  for (const pair of cookieHeader.split(';')) {
    const separator = pair.indexOf('=');
    if (separator < 0 || pair.slice(0, separator).trim() !== SESSION_COOKIE) continue;
    const value = pair.slice(separator + 1).trim();
    return /^[A-Za-z0-9_-]{40,}$/.test(value) ? value : null;
  }
  return null;
}

function cookieValue(token: string, options: AccountAuthOptions): string {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_SECONDS}${isProduction(options) ? '; Secure' : ''}`;
}

function clearCookieValue(options: AccountAuthOptions): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${isProduction(options) ? '; Secure' : ''}`;
}

function sendError(res: Response, req: AccountAuthRequest, status: number, code: string, message: string): void {
  const requestId = resolveRequestId(req);
  res.status(status).json({ code, message, request_id: requestId });
}

/**
 * Mount after JSON parsing and before protected routes to attach a persisted cookie session to req.user.
 */
export function createAccountSessionMiddleware(repository: AuthRepository) {
  return async (req: AccountAuthRequest, _res: Response, next: NextFunction): Promise<void> => {
    const token = readSessionCookie(req);
    if (token) {
      try {
        const session = await repository.findSession(hashSessionSecret(token));
        if (session) {
          req.authSession = session;
          req.user = { id: session.id, role: session.role };
        }
      } catch (error) {
        next(error);
        return;
      }
    }
    next();
  };
}

/**
 * Apply to authenticated browser mutations; login is intentionally outside this middleware.
 * The auth router applies it internally to logout.
 */
export function createAccountCsrfMiddleware(repository: AuthRepository) {
  return async (req: AccountAuthRequest, res: Response, next: NextFunction): Promise<void> => {
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method.toUpperCase())) {
      next();
      return;
    }
    const token = readSessionCookie(req);
    if (!token) {
      sendError(res, req, 401, 'UNAUTHORIZED', 'A sessão autenticada é obrigatória.');
      return;
    }
    let session: AuthSession | null;
    try {
      session = await repository.findSession(hashSessionSecret(token));
    } catch (error) {
      next(error);
      return;
    }
    if (!session) {
      sendError(res, req, 401, 'UNAUTHORIZED', 'A sessão autenticada é inválida ou expirou.');
      return;
    }
    const provided = req.header('x-csrf-token') ?? '';
    const providedHash = hashSessionSecret(provided);
    const actual = Buffer.from(providedHash, 'hex');
    const expected = Buffer.from(session.csrfHash, 'hex');
    if (!/^[A-Za-z0-9_-]{40,}$/.test(provided) || actual.length !== expected.length ||
      !crypto.timingSafeEqual(actual, expected)) {
      sendError(res, req, 403, 'CSRF_INVALID', 'Cabeçalho de proteção CSRF ausente ou inválido.');
      return;
    }
    req.authSession = session;
    req.user = { id: session.id, role: session.role };
    next();
  };
}

/**
 * Mount under /api/auth for GET /me and POST /login, /logout, /password-recovery.
 * Login and /me return a CSRF token for in-memory use; the opaque session token is cookie-only.
 */
export function createAccountAuthRouter(
  repository: AuthRepository,
  options: AccountAuthOptions = {}
): Router {
  const router = Router();
  const service = new AccountAuthService(repository);
  const loginRateLimit = createRateLimit({ maxRequests: 5, windowMs: 15 * 60 * 1000 });
  const registrationRateLimit = createRateLimit({ maxRequests: 10, windowMs: 15 * 60 * 1000 });
  const recoveryRateLimit = createRateLimit({ maxRequests: 10, windowMs: 15 * 60 * 1000 });

  router.get('/me', async (req: AccountAuthRequest, res: Response, next: NextFunction) => {
    const token = readSessionCookie(req);
    if (!token) {
      sendError(res, req, 401, 'UNAUTHORIZED', 'Autenticação obrigatória.');
      return;
    }
    try {
      const session = await service.resolveSession(token);
      if (!session) {
        res.setHeader('Set-Cookie', clearCookieValue(options));
        sendError(res, req, 401, 'UNAUTHORIZED', 'A sessão autenticada é inválida ou expirou.');
        return;
      }
      const csrfToken = await service.rotateCsrfToken(token);
      res.status(200).json({
        account: {
          id: session.id,
          email: session.email,
          display_name: session.displayName,
          role: session.role,
        },
        csrf_token: csrfToken,
        request_id: resolveRequestId(req),
      });
    } catch (error) {
      next(error);
    }
  });

  router.post(
    '/login',
    loginRateLimit,
    async (req: AccountAuthRequest, res: Response, next: NextFunction) => {
      const parsed = loginSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        sendError(res, req, 422, 'INVALID_CREDENTIALS_FORMAT', 'E-mail ou senha inválidos.');
        return;
      }
      try {
        const session = await service.login(parsed.data.email, parsed.data.password);
        if (!session) {
          sendError(res, req, 401, 'INVALID_CREDENTIALS', 'E-mail ou senha inválidos.');
          return;
        }
        res.setHeader('Set-Cookie', cookieValue(session.sessionToken, options));
        res.status(200).json({
          account: {
            id: session.account.id,
            email: session.account.email,
            display_name: session.account.displayName,
            role: session.account.role,
          },
          csrf_token: session.csrfToken,
          request_id: resolveRequestId(req),
        });
      } catch (error) {
        next(error);
      }
    }
  );

  router.post(
    '/register',
    registrationRateLimit,
    async (req: AccountAuthRequest, res: Response, next: NextFunction) => {
      const requestId = resolveRequestId(req);
      // Rejeita explicitamente elevação de perfil; o schema estrito também impede campos extras.
      if (
        req.body &&
        typeof req.body === 'object' &&
        'role' in req.body &&
        req.body.role !== 'cliente'
      ) {
        sendError(
          res,
          req,
          422,
          'PUBLIC_ROLE_NOT_ALLOWED',
          'O cadastro público cria exclusivamente contas de cliente.'
        );
        return;
      }

      const parsed = registerSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(422).json({
          code: 'INVALID_REGISTRATION',
          message: 'Informe nome, e-mail válido e senha com pelo menos 12 caracteres.',
          details: parsed.error.flatten().fieldErrors,
          request_id: requestId,
        });
        return;
      }
      try {
        const session = await service.registerCustomer(
          parsed.data.email,
          parsed.data.display_name,
          parsed.data.password
        );
        res.setHeader('Set-Cookie', cookieValue(session.sessionToken, options));
        res.status(201).json({
          account: {
            id: session.account.id,
            email: session.account.email,
            display_name: session.account.displayName,
            role: 'cliente',
          },
          csrf_token: session.csrfToken,
          request_id: requestId,
        });
      } catch (error) {
        if (
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          error.code === '23505'
        ) {
          sendError(res, req, 409, 'ACCOUNT_EMAIL_ALREADY_EXISTS', 'Este e-mail já está cadastrado.');
          return;
        }
        next(error);
      }
    }
  );

  const csrf = createAccountCsrfMiddleware(repository);
  router.post('/logout', csrf, async (req: AccountAuthRequest, res: Response, next: NextFunction) => {
    const token = readSessionCookie(req);
    try {
      if (token) await service.logout(token);
      res.setHeader('Set-Cookie', clearCookieValue(options));
      res.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  router.post('/password-recovery', recoveryRateLimit, (_req: Request, res: Response) => {
    res.status(503).json({
      code: 'PASSWORD_RECOVERY_UNAVAILABLE',
      message: 'A recuperação de senha está indisponível: nenhum provedor de e-mail está configurado.',
    });
  });

  return router;
}
