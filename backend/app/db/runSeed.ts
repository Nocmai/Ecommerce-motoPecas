// Executa a carga inicial idempotente e garante o encerramento da conexão ao final.
import { createDbPool } from './pool.js';
import { seedDatabase } from './seed.js';

const pool = createDbPool();

seedDatabase(pool)
  .then(() => {
    console.info(JSON.stringify({ event: 'DB_SEED_OK' }));
  })
  .catch((err) => {
    console.error('Erro ao executar seed PostgreSQL:', err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
