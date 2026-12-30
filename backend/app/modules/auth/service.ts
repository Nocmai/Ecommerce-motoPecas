import crypto from 'node:crypto';
import { promisify } from 'node:util';
import type { AppRole } from '../../core/rbac.js';
import type { AuthAccount, AuthRepository, AuthSession } from './repository.js';

const scrypt = promisify(crypto.scrypt);
const PASSWORD_KEY_LENGTH = 64;
const SESSION_TTL_SECONDS = 8 * 60 * 60;
const DUMMY_PASSWORD_HASH =
  `scrypt$${crypto.randomBytes(16).toString('base64url')}$${crypto.randomBytes(PASSWORD_KEY_LENGTH).toString('base64url')}`;

export interface PublicAccount {
  id: string;
  email: string;
  displayName: string;
  role: AppRole;
}

export interface IssuedSession {
  sessionToken: string;
  csrfToken: string;
  expiresAt: Date;
  account: PublicAccount;
}

export function hashSessionSecret(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const derived = (await scrypt(password, salt, PASSWORD_KEY_LENGTH)) as Buffer;
  return `scrypt$${salt.toString('base64url')}$${derived.toString('base64url')}`;
}

export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const [algorithm, saltText, hashText, extra] = encoded.split('$');
  if (algorithm !== 'scrypt' || !saltText || !hashText || extra !== undefined) return false;
  try {
    const salt = Buffer.from(saltText, 'base64url');
    const expected = Buffer.from(hashText, 'base64url');
    if (salt.length < 16 || expected.length !== PASSWORD_KEY_LENGTH) return false;
    const actual = (await scrypt(password, salt, expected.length)) as Buffer;
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

function publicAccount(account: AuthAccount | AuthSession): PublicAccount {
  return {
    id: account.id,
    email: account.email,
    displayName: account.displayName,
    role: account.role,
  };
}

export class AccountAuthService {
  constructor(private readonly repository: AuthRepository) {}

  private async issueSession(account: AuthAccount): Promise<IssuedSession> {
    const sessionToken = crypto.randomBytes(32).toString('base64url');
    const csrfToken = crypto.randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000);
    await this.repository.createSession(
      account.id,
      hashSessionSecret(sessionToken),
      hashSessionSecret(csrfToken),
      expiresAt
    );
    return { sessionToken, csrfToken, expiresAt, account: publicAccount(account) };
  }

  async login(email: string, password: string): Promise<IssuedSession | null> {
    const account = await this.repository.findAccountByEmail(email.trim().toLowerCase());
    const passwordMatches = account
      ? await verifyPassword(password, account.passwordHash)
      : await verifyPassword(password, DUMMY_PASSWORD_HASH);
    if (!account || !passwordMatches) return null;

    return this.issueSession(account);
  }

  async registerCustomer(
    email: string,
    displayName: string,
    password: string
  ): Promise<IssuedSession> {
    // Normaliza e valida os dados antes do hash; o repositório persiste sempre o papel cliente.
    const normalizedEmail = email.trim().toLowerCase();
    const normalizedName = displayName.trim();
    if (
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail) ||
      password.length < 12 ||
      password.length > 1024 ||
      !normalizedName ||
      normalizedName.length > 120
    ) {
      throw new Error('Registration requires a valid email, name, and 12–1024 character password.');
    }
    const account = await this.repository.createCustomerAccount(
      normalizedEmail,
      normalizedName,
      await hashPassword(password)
    );
    return this.issueSession(account);
  }

  async resolveSession(sessionToken: string): Promise<AuthSession | null> {
    return this.repository.findSession(hashSessionSecret(sessionToken));
  }

  async rotateCsrfToken(sessionToken: string): Promise<string> {
    const csrfToken = crypto.randomBytes(32).toString('base64url');
    await this.repository.rotateCsrfHash(
      hashSessionSecret(sessionToken),
      hashSessionSecret(csrfToken)
    );
    return csrfToken;
  }

  async logout(sessionToken: string): Promise<void> {
    await this.repository.revokeSession(hashSessionSecret(sessionToken));
  }

  async bootstrapInitialAdmin(
    email: string,
    password: string,
    displayName: string
  ): Promise<boolean> {
    const normalizedEmail = email.trim().toLowerCase();
    const normalizedName = displayName.trim();
    if (
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail) ||
      password.length < 12 ||
      password.length > 1024 ||
      !normalizedName ||
      normalizedName.length > 120
    ) {
      throw new Error('Admin bootstrap requires a valid email, a 12–1024 character password, and a display name.');
    }
    const passwordHash = await hashPassword(password);
    return this.repository.createInitialAdmin(normalizedEmail, normalizedName, passwordHash);
  }
}

export { SESSION_TTL_SECONDS };
