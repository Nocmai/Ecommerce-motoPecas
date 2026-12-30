import type { Pool } from 'pg';
import type { AppRole } from '../../core/rbac.js';

export interface AuthAccount {
  id: string;
  email: string;
  displayName: string;
  role: AppRole;
  passwordHash: string;
}

export interface AuthSession {
  id: string;
  email: string;
  displayName: string;
  role: AppRole;
  csrfHash: string;
}

export interface AuthRepository {
  findAccountByEmail(email: string): Promise<AuthAccount | null>;
  createCustomerAccount(email: string, displayName: string, passwordHash: string): Promise<AuthAccount>;
  rotateCsrfHash(sessionHash: string, csrfHash: string): Promise<void>;
  createSession(
    accountId: string,
    sessionHash: string,
    csrfHash: string,
    expiresAt: Date
  ): Promise<void>;
  findSession(sessionHash: string): Promise<AuthSession | null>;
  revokeSession(sessionHash: string): Promise<void>;
  createInitialAdmin(
    email: string,
    displayName: string,
    passwordHash: string
  ): Promise<boolean>;
  createInitialAttendant(
    email: string,
    displayName: string,
    passwordHash: string
  ): Promise<boolean>;
}

export function createPostgresAuthRepository(pool: Pool): AuthRepository {
  return {
    async findAccountByEmail(email) {
      const result = await pool.query<{
        id: string;
        email: string;
        display_name: string;
        role: AppRole;
        password_hash: string;
      }>(
        `SELECT id, email, display_name, role, password_hash
           FROM auth_accounts
          WHERE email = $1 AND disabled_at IS NULL`,
        [email]
      );
      const row = result.rows[0];
      return row
        ? {
            id: row.id,
            email: row.email,
            displayName: row.display_name,
            role: row.role,
            passwordHash: row.password_hash,
          }
        : null;
    },

    async createCustomerAccount(email, displayName, passwordHash) {
      // Fixa o papel no SQL para que nenhum dado enviado pela interface possa criar conta privilegiada.
      const result = await pool.query<{
        id: string;
        email: string;
        display_name: string;
        role: AppRole;
        password_hash: string;
      }>(
        `INSERT INTO auth_accounts (email, display_name, role, password_hash)
         VALUES ($1, $2, 'cliente', $3)
         RETURNING id, email, display_name, role, password_hash`,
        [email, displayName, passwordHash]
      );
      const row = result.rows[0];
      return {
        id: row.id,
        email: row.email,
        displayName: row.display_name,
        role: row.role,
        passwordHash: row.password_hash,
      };
    },

    async createSession(accountId, sessionHash, csrfHash, expiresAt) {
      await pool.query(
        `INSERT INTO auth_sessions (account_id, session_hash, csrf_hash, expires_at)
         VALUES ($1, $2, $3, $4)`,
        [accountId, sessionHash, csrfHash, expiresAt]
      );
    },

    async rotateCsrfHash(sessionHash, csrfHash) {
      await pool.query(
        `UPDATE auth_sessions SET csrf_hash = $2
          WHERE session_hash = $1 AND revoked_at IS NULL AND expires_at > NOW()`,
        [sessionHash, csrfHash]
      );
    },

    async findSession(sessionHash) {
      const result = await pool.query<{
        id: string;
        email: string;
        display_name: string;
        role: AppRole;
        csrf_hash: string;
      }>(
        `SELECT a.id, a.email, a.display_name, a.role, s.csrf_hash
           FROM auth_sessions s
           JOIN auth_accounts a ON a.id = s.account_id
          WHERE s.session_hash = $1
            AND s.revoked_at IS NULL
            AND s.expires_at > NOW()
            AND a.disabled_at IS NULL`,
        [sessionHash]
      );
      const row = result.rows[0];
      return row
        ? {
            id: row.id,
            email: row.email,
            displayName: row.display_name,
            role: row.role,
            csrfHash: row.csrf_hash,
          }
        : null;
    },

    async revokeSession(sessionHash) {
      await pool.query(
        `UPDATE auth_sessions SET revoked_at = NOW()
          WHERE session_hash = $1 AND revoked_at IS NULL`,
        [sessionHash]
      );
    },

    async createInitialAdmin(email, displayName, passwordHash) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        // Serializa provisionamentos simultâneos e garante que exista no máximo um admin inicial.
        await client.query('SELECT pg_advisory_xact_lock($1)', [714203826]);
        const existing = await client.query(
          `SELECT id FROM auth_accounts WHERE role = 'admin' LIMIT 1`
        );
        if (existing.rowCount) {
          await client.query('ROLLBACK');
          return false;
        }
        await client.query(
          `INSERT INTO auth_accounts (email, display_name, role, password_hash)
           VALUES ($1, $2, 'admin', $3)`,
          [email, displayName, passwordHash]
        );
        await client.query('COMMIT');
        return true;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },

    async createInitialAttendant(email, displayName, passwordHash) {
      const result = await pool.query(
        `INSERT INTO auth_accounts (email, display_name, role, password_hash)
         VALUES ($1, $2, 'atendente', $3)
         ON CONFLICT (email) DO NOTHING
         RETURNING id`,
        [email, displayName, passwordHash]
      );
      return result.rowCount === 1;
    },
  };
}
