import pg from 'pg';
import { Redis } from 'ioredis';
import { config } from './config.js';

export const pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: 10 });
// An idle connection the database drops (Neon suspends) must not crash the process
pool.on('error', (err) => console.error('idle database connection lost', err.message));
export const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 2 });

export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    // Never wait forever on a lock: a stuck editor must not freeze every other save
    await c.query("SET LOCAL lock_timeout = '3s'");
    await c.query("SET LOCAL statement_timeout = '10s'");
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}
