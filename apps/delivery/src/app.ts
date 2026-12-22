import Fastify from 'fastify';
import cors from '@fastify/cors';
import { ZodError } from 'zod';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import { config } from './config.js';
import { HttpError } from './errors.js';
import { managementRoutes } from './routes/management.js';
import { createHub, sdkRoutes } from './routes/sdk.js';

export async function buildApp(deps: { pool: pg.Pool; redis: Redis }) {
  const app = Fastify({
    logger: { level: config.NODE_ENV === 'test' ? 'silent' : 'info', redact: ['req.headers.authorization', 'req.headers.cookie'] },
    trustProxy: true, // only Caddy can reach this port (no published port), so its X-Forwarded-For is trusted
    bodyLimit: 256 * 1024,
  });

  // SDK endpoints are called from any site with an SDK key (no cookies), so they are CORS-open.
  // The management API is same-origin only.
  await app.register(cors, {
    delegator: (req, cb) => cb(null, { origin: (req.url ?? '').startsWith('/sdk/') ? '*' : false, allowedHeaders: ['authorization', 'if-none-match'] }),
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof HttpError) return reply.code(err.status).send({ error: { code: err.code, message: err.message, details: err.details } });
    if (err instanceof ZodError) return reply.code(400).send({ error: { code: 'VALIDATION_FAILED', message: err.issues[0]?.message ?? 'Invalid input', details: err.issues } });
    const e = err as Error & { statusCode?: number };
    if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ error: { code: 'BAD_REQUEST', message: e.message } });
    req.log.error({ err }, 'unhandled');
    return reply.code(500).send({ error: { code: 'INTERNAL', message: 'Something went wrong' } });
  });

  const hub = createHub(deps.redis);
  app.addHook('onClose', async () => {
    await hub.close();
  });

  app.get('/healthz', async (_req, reply) => {
    try {
      await Promise.all([deps.pool.query('SELECT 1'), deps.redis.ping()]);
      return { db: 'up', redis: 'up', streams: hub.count };
    } catch {
      return reply.code(503).send({ db: 'unknown', redis: 'unknown' });
    }
  });

  sdkRoutes(app, { ...deps, hub });
  managementRoutes(app, deps);
  return app;
}
