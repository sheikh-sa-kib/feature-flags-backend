import { buildApp } from './app.js';
import { config } from './config.js';
import { pool, redis } from './db.js';
import { startScheduler } from './worker.js';

const app = await buildApp({ pool, redis });
await app.listen({ port: config.PORT, host: '0.0.0.0' });
const stopScheduler = config.RUN_SCHEDULER === 'true' ? startScheduler(pool, redis, config.SCHEDULE_TICK_MS) : null;

// SIGTERM: stop accepting, let requests finish, close open SSE streams (SDKs reconnect elsewhere)
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.once(sig, async () => {
    app.log.info({ sig }, 'shutting down');
    const force = setTimeout(() => process.exit(0), 10_000).unref();
    await app.close();
    await stopScheduler?.();
    await Promise.allSettled([pool.end(), redis.quit()]);
    clearTimeout(force);
    process.exit(0);
  });
}
