import type { Pool } from 'pg';
import { runMigrations } from '../../app/db/migrate';

const MIGRATION_LOCK_KEY = 73199501;

export async function ensureTestDatabaseMigrations(pool: Pool): Promise<void> {
  const client = await pool.connect();
  let locked = false;
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    locked = true;
    await runMigrations(pool);
  } finally {
    try {
      if (locked) {
        await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
      }
    } finally {
      client.release();
    }
  }
}
