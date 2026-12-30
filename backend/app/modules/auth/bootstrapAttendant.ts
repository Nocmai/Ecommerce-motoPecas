// Provisiona somente a conta local de atendente, sem executar o seed geral.
import { createDbPool } from '../../db/pool.js';
import { LOCAL_ATTENDANT_EMAIL, LOCAL_ATTENDANT_PASSWORD } from '../../db/seed.js';
import { hashPassword } from './service.js';
import { createPostgresAuthRepository } from './repository.js';

async function main(): Promise<void> {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('A conta local de atendente não pode ser provisionada em produção.');
  }

  const pool = createDbPool();
  try {
    const repository = createPostgresAuthRepository(pool);
    const created = await repository.createInitialAttendant(
      LOCAL_ATTENDANT_EMAIL,
      'Atendente de Teste',
      await hashPassword(LOCAL_ATTENDANT_PASSWORD)
    );
    console.info(created ? 'Conta local de atendente provisionada.' : 'A conta local já existe; nenhuma alteração feita.');
  } finally {
    await pool.end();
  }
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Falha ao provisionar conta local de atendente.');
  process.exitCode = 1;
});
