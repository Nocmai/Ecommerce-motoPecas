// Provisionamento manual do primeiro admin, habilitado somente com configuração explícita.
import { createDbPool } from '../../db/pool.js';
import { createPostgresAuthRepository } from './repository.js';
import { AccountAuthService } from './service.js';

async function main(): Promise<void> {
  if (process.env.AUTH_ADMIN_BOOTSTRAP !== '1') {
    throw new Error('Set AUTH_ADMIN_BOOTSTRAP=1 to explicitly enable initial admin provisioning.');
  }
  const email = process.env.AUTH_ADMIN_EMAIL?.trim();
  const password = process.env.AUTH_ADMIN_PASSWORD;
  const displayName = process.env.AUTH_ADMIN_NAME?.trim() || 'Administrador';
  if (!email || !password || password.length < 12 || password.length > 1024 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('Provide AUTH_ADMIN_EMAIL and a valid AUTH_ADMIN_PASSWORD of 12–1024 characters.');
  }

  const pool = createDbPool();
  try {
    const service = new AccountAuthService(createPostgresAuthRepository(pool));
    const created = await service.bootstrapInitialAdmin(email, password, displayName);
    if (!created) throw new Error('An administrator already exists; bootstrap did not change the account store.');
    console.info('Initial administrator provisioned.');
  } finally {
    await pool.end();
  }
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Admin bootstrap failed.');
  process.exitCode = 1;
});
