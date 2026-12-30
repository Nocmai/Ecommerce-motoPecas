import express from 'express';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  createAccountAuthRouter,
  createAccountCsrfMiddleware,
  createAccountSessionMiddleware,
} from '../../app/modules/auth/router.js';
import {
  hashPassword,
  hashSessionSecret,
  type AuthRepository,
  type AuthSession,
} from '../../app/modules/auth/index.js';

function makeRepository(passwordHash: string): AuthRepository {
  const sessions = new Map<string, AuthSession>();
  const repository: AuthRepository = {
    async findAccountByEmail(email) {
      return email === 'admin@example.test'
        ? {
            id: 'account-1',
            email,
            displayName: 'Local Admin',
            role: 'admin',
            passwordHash,
          }
        : null;
    },
    async createCustomerAccount(email, displayName, passwordHash) {
      return {
        id: 'customer-1',
        email,
        displayName,
        role: 'cliente',
        passwordHash,
      };
    },
    async createSession(accountId, sessionHash, csrfHash) {
      sessions.set(sessionHash, {
        id: accountId,
        email: 'admin@example.test',
        displayName: 'Local Admin',
        role: 'admin',
        csrfHash,
      });
    },
    async rotateCsrfHash(sessionHash, csrfHash) {
      const session = sessions.get(sessionHash);
      if (session) session.csrfHash = csrfHash;
    },
    async findSession(sessionHash) {
      return sessions.get(sessionHash) ?? null;
    },
    async revokeSession(sessionHash) {
      sessions.delete(sessionHash);
    },
    async createInitialAdmin() {
      return false;
    },
    async createInitialAttendant() {
      return false;
    },
  };
  return repository;
}

async function serve(app: express.Express, callback: (baseUrl: string) => Promise<void>) {
  const server = app.listen(0);
  const address = server.address() as AddressInfo;
  try {
    await callback(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('persisted account authentication', () => {
  it('rate-limits login, registration and password recovery per IP', async () => {
    const repository = makeRepository(await hashPassword('a-secure-local-password'));
    const app = express();
    app.use(express.json());
    app.use('/api/auth', createAccountAuthRouter(repository));

    await serve(app, async (baseUrl) => {
      let loginResponse: Response | undefined;
      for (let attempt = 0; attempt < 6; attempt += 1) {
        loginResponse = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: 'missing@example.test', password: 'bad-password' }),
        });
        if (attempt < 5) expect(loginResponse.status).toBe(401);
      }
      expect(loginResponse?.status).toBe(429);
      expect(loginResponse?.headers.get('retry-after')).toBeTruthy();

      let registrationResponse: Response | undefined;
      for (let attempt = 0; attempt < 11; attempt += 1) {
        registrationResponse = await fetch(`${baseUrl}/api/auth/register`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        });
      }
      expect(registrationResponse?.status).toBe(429);

      let recoveryResponse: Response | undefined;
      for (let attempt = 0; attempt < 11; attempt += 1) {
        recoveryResponse = await fetch(`${baseUrl}/api/auth/password-recovery`, {
          method: 'POST',
        });
      }
      expect(recoveryResponse?.status).toBe(429);
    });
  });

  it('uses an HttpOnly SameSite cookie and requires a session for GET /me', async () => {
    const repository = makeRepository(await hashPassword('a-secure-local-password'));
    const app = express();
    app.use(express.json());
    app.use('/api/auth', createAccountAuthRouter(repository, { production: true }));

    await serve(app, async (baseUrl) => {
      const absent = await fetch(`${baseUrl}/api/auth/me`);
      expect(absent.status).toBe(401);

      const login = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'ADMIN@example.test', password: 'a-secure-local-password' }),
      });
      expect(login.status).toBe(200);
      const cookie = login.headers.get('set-cookie') ?? '';
      const loginBody = await login.json();
      expect(cookie).toMatch(/HttpOnly/i);
      expect(cookie).toMatch(/SameSite=Lax/i);
      expect(cookie).toMatch(/Secure/i);
      expect(loginBody).not.toHaveProperty('session_token');
      expect(loginBody).toHaveProperty('csrf_token');

      const me = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { cookie: cookie.split(';')[0] },
      });
      expect(me.status).toBe(200);
      const profile = await me.json();
      expect(profile.account).toMatchObject({ email: 'admin@example.test', role: 'admin' });
      expect(profile.csrf_token).toEqual(expect.any(String));
    });
  });

  it('validates CSRF headers and invalidates the session on logout', async () => {
    const repository = makeRepository(await hashPassword('a-secure-local-password'));
    const app = express();
    app.use(express.json());
    app.use('/api/auth', createAccountAuthRouter(repository));
    app.use(createAccountSessionMiddleware(repository));
    app.post('/mutate', createAccountCsrfMiddleware(repository), (_req, res) => res.sendStatus(204));

    await serve(app, async (baseUrl) => {
      const login = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'admin@example.test', password: 'a-secure-local-password' }),
      });
      const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
      const loginBody = await login.json();
      const me = await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie } });
      const csrfToken = (await me.json()).csrf_token as string;

      const rejected = await fetch(`${baseUrl}/mutate`, {
        method: 'POST',
        headers: { cookie },
      });
      expect(rejected.status).toBe(403);
      const accepted = await fetch(`${baseUrl}/mutate`, {
        method: 'POST',
        headers: { cookie, 'x-csrf-token': csrfToken },
      });
      expect(accepted.status).toBe(204);

      const logout = await fetch(`${baseUrl}/api/auth/logout`, {
        method: 'POST',
        headers: { cookie, 'x-csrf-token': csrfToken },
      });
      expect(logout.status).toBe(204);
      expect(logout.headers.get('set-cookie')).toMatch(/Max-Age=0/);
      const meAfterLogout = await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie } });
      expect(meAfterLogout.status).toBe(401);
      expect(loginBody.csrf_token).not.toBe(csrfToken);
    });
  });

  it('does not disclose account presence and reports unavailable password recovery', async () => {
    const repository = makeRepository(await hashPassword('a-secure-local-password'));
    const app = express();
    app.use(express.json());
    app.use('/api/auth', createAccountAuthRouter(repository));

    await serve(app, async (baseUrl) => {
      const missing = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'missing@example.test', password: 'incorrect-password' }),
      });
      expect(missing.status).toBe(401);
      expect((await missing.json()).code).toBe('INVALID_CREDENTIALS');

      const recovery = await fetch(`${baseUrl}/api/auth/password-recovery`, { method: 'POST' });
      expect(recovery.status).toBe(503);
      expect((await recovery.json()).code).toBe('PASSWORD_RECOVERY_UNAVAILABLE');

      // Confirma que tentar escolher um perfil privilegiado não cria a conta pública.
      const signup = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: 'attacker@example.test',
          display_name: 'Attacker',
          password: 'a-secure-local-password',
          role: 'admin',
        }),
      });
      expect(signup.status).toBe(422);
      expect((await signup.json()).code).toBe('PUBLIC_ROLE_NOT_ALLOWED');
    });
  });

  it('creates public registrations strictly as clientes and starts an HttpOnly session', async () => {
    const repository = makeRepository(await hashPassword('a-secure-local-password'));
    const app = express();
    app.use(express.json());
    app.use('/api/auth', createAccountAuthRouter(repository));

    await serve(app, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: 'nova-cliente@example.test',
          display_name: 'Nova Cliente',
          password: 'a-secure-local-password',
        }),
      });

      expect(response.status).toBe(201);
      expect((await response.json()).account).toMatchObject({
        email: 'nova-cliente@example.test',
        role: 'cliente',
      });
      expect(response.headers.get('set-cookie')).toMatch(/HttpOnly/i);
    });
  });

  it('stores only hashes for session and CSRF secrets', () => {
    const secret = 'a-high-entropy-session-secret';
    const hash = hashSessionSecret(secret);
    expect(hash).not.toContain(secret);
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
  });
});
