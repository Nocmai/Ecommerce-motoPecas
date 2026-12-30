// Executa as migrações registradas e encerra o pool mesmo quando alguma falha.
import { runMigrations } from './migrate.js';
import { createDbPool } from './pool.js';

const pool = createDbPool();

runMigrations(pool)
  .then((res) => {
    console.info(JSON.stringify({ event: 'DB_MIGRATIONS_OK', ...res }));
  })
  .catch((err) => {
    console.error('Erro ao aplicar migrações PostgreSQL:', err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
