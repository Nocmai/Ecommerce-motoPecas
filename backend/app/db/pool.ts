import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';

const DEFAULT_DATABASE_URL =
  'postgresql://postgres:123456@127.0.0.1:5432/cerrado_motopecas';

/**
 * Carrega variáveis de ambiente de `backend/.env` sem sobrescrever variáveis já definidas.
 */
export function loadEnvFileIfExists(envPath?: string): void {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const resolved = envPath ?? path.resolve(__dirname, '../../.env');
  if (!fs.existsSync(resolved)) {
    return;
  }

  const lines = fs.readFileSync(resolved, 'utf8').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

export function resolveDatabaseUrl(): string {
  loadEnvFileIfExists();
  return process.env.DATABASE_URL?.trim() || DEFAULT_DATABASE_URL;
}

/**
 * Cria o pool PostgreSQL principal da aplicação utilizando `DATABASE_URL`.
 */
export function createDbPool(connectionString = resolveDatabaseUrl()): Pool {
  return new Pool({
    connectionString,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
}
