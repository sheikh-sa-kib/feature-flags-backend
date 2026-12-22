import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import type { Redis } from 'ioredis';
import { applyChange, publish, withRolloutPercent, type EnvConfig } from './flags.js';

const WORKER = { id: null, label: 'worker' };

/**
 * One scheduler pass: apply due scheduled changes, then turn off expired flags. Rows are
 * claimed with FOR UPDATE SKIP LOCKED, so two workers never apply the same change twice and
 * never wait on each other. Returns how many changes were applied.
 */
export async function runSchedulerOnce(pool: pg.Pool, redis: Redis): Promise<{ applied: number; failed: number; expired: number }> {
  const published: [string, number][] = [];
  let applied = 0;
  let failed = 0;
  let expired = 0;

  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const due = await c.query(
      `SELECT s.id, s.flag_id, s.environment_id, s.change, f.project_id
         FROM scheduled_changes s JOIN flags f ON f.id = s.flag_id
        WHERE s.status = 'pending' AND s.run_at <= now()
        ORDER BY s.run_at LIMIT 20 FOR UPDATE OF s SKIP LOCKED`
    );
    for (const s of due.rows) {
      await c.query('SAVEPOINT one');
      try {
        const change = s.change as { on?: boolean; rolloutPercent?: number };
        const r = await applyChange(c, {
          projectId: s.project_id,
          flagId: s.flag_id,
          envId: s.environment_id,
          actor: WORKER,
          action: 'schedule.applied',
          reason: `scheduled change ${s.id}`,
          mutate: (cfg: EnvConfig) => (change.rolloutPercent !== undefined ? withRolloutPercent({ ...cfg, on: true }, change.rolloutPercent) : { ...cfg, on: change.on ?? cfg.on }),
        });
        await c.query(`UPDATE scheduled_changes SET status = 'applied', applied_at = now() WHERE id = $1`, [s.id]);
        published.push([s.environment_id, r.envVersion]);
        applied++;
      } catch (err) {
        // One bad change must not block the others: record it and move on
        await c.query('ROLLBACK TO SAVEPOINT one');
        await c.query(`UPDATE scheduled_changes SET status = 'failed', error = $2 WHERE id = $1`, [s.id, String((err as Error).message).slice(0, 500)]);
        failed++;
      }
    }

    const exp = await c.query(
      `SELECT f.id, f.project_id, fc.environment_id FROM flags f JOIN flag_configs fc ON fc.flag_id = f.id
        WHERE f.expires_at <= now() AND (fc.config->>'on')::boolean
        LIMIT 50 FOR UPDATE OF fc SKIP LOCKED`
    );
    for (const e of exp.rows) {
      const r = await applyChange(c, {
        projectId: e.project_id,
        flagId: e.id,
        envId: e.environment_id,
        actor: WORKER,
        action: 'flag.expired',
        reason: 'flag reached its expiry date',
        mutate: (cfg) => ({ ...cfg, on: false }),
      });
      published.push([e.environment_id, r.envVersion]);
      expired++;
    }
    await c.query('COMMIT');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }

  // Publish only after commit: an SDK must never fetch a version that was rolled back
  for (const [envId, v] of published) await publish(redis, envId, v);
  return { applied, failed, expired };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { config } = await import('./config.js');
  const { pool, redis } = await import('./db.js');
  let running: Promise<unknown> = Promise.resolve();
  let stopping = false;
  const tick = setInterval(() => {
    running = runSchedulerOnce(pool, redis)
      .then((r) => (r.applied || r.failed || r.expired) && console.log(JSON.stringify({ msg: 'scheduler pass', ...r })))
      .catch((err) => console.error('scheduler pass failed', err));
  }, config.SCHEDULE_TICK_MS);
  console.log(`worker started, tick ${config.SCHEDULE_TICK_MS}ms`);
  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    process.once(sig, async () => {
      if (stopping) return;
      stopping = true;
      clearInterval(tick);
      await running; // finish the pass in progress
      await Promise.allSettled([pool.end(), redis.quit()]);
      process.exit(0);
    });
  }
}
