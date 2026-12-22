import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import { sha256 } from '../auth.js';
import { config } from '../config.js';
import { HttpError } from '../errors.js';
import { channel, getPayload } from '../flags.js';

type KeyInfo = { envId: string; kind: 'server' | 'client' };

/** SDK key → environment. Cached 60 s (10 s for unknown keys) so the hot path skips Postgres. */
async function resolveKey(req: FastifyRequest, redis: Redis, pool: pg.Pool): Promise<KeyInfo> {
  const key = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  if (!key) throw new HttpError(401, 'INVALID_SDK_KEY', 'Missing SDK key');
  const hash = sha256(key);
  const cacheKey = `sb:sdkkey:${hash}`;
  const cached = await redis.get(cacheKey);
  if (cached === 'none') throw new HttpError(401, 'INVALID_SDK_KEY', 'Unknown or revoked SDK key');
  if (cached) return JSON.parse(cached) as KeyInfo;
  const { rows } = await pool.query(`SELECT environment_id, kind FROM sdk_keys WHERE key_hash = $1 AND revoked_at IS NULL`, [hash]);
  if (!rows[0]) {
    await redis.set(cacheKey, 'none', 'EX', 10);
    throw new HttpError(401, 'INVALID_SDK_KEY', 'Unknown or revoked SDK key');
  }
  const info: KeyInfo = { envId: rows[0].environment_id, kind: rows[0].kind };
  await redis.set(cacheKey, JSON.stringify(info), 'EX', 60);
  return info;
}

/** One Redis subscriber per process fans config versions out to every open SSE stream. */
export function createHub(redis: Redis) {
  const sub = redis.duplicate();
  const listeners = new Map<string, Set<() => void>>();
  let count = 0;
  void sub.psubscribe(channel('*'));
  sub.on('pmessage', (_pattern: string, ch: string) => listeners.get(ch.slice(channel('').length))?.forEach((fn) => fn()));
  return {
    get count() {
      return count;
    },
    on(envId: string, fn: () => void) {
      const set = listeners.get(envId) ?? new Set();
      set.add(fn);
      listeners.set(envId, set);
      count++;
      return () => {
        set.delete(fn);
        count--;
      };
    },
    close: () => sub.quit(),
  };
}
export type Hub = ReturnType<typeof createHub>;

export function sdkRoutes(app: FastifyInstance, deps: { pool: pg.Pool; redis: Redis; hub: Hub }) {
  const { pool, redis, hub } = deps;

  // Polling path (and the SDK's first fetch). ETag = environment:version, so an unchanged config is a 304.
  app.get('/sdk/config', async (req, reply) => {
    const k = await resolveKey(req, redis, pool);
    const payload = await getPayload(redis, pool, k.envId, k.kind);
    const etag = `"${k.envId}:${k.kind}:${payload.version}"`;
    reply.header('etag', etag).header('cache-control', 'no-cache');
    if (req.headers['if-none-match'] === etag) return reply.code(304).send();
    return payload;
  });

  // Streaming path: the full config immediately, then again on every new version.
  app.get('/sdk/stream', async (req, reply) => {
    const k = await resolveKey(req, redis, pool);
    if (hub.count >= config.SSE_MAX_CONNECTIONS) throw new HttpError(503, 'TOO_MANY_STREAMS', 'Stream capacity reached; poll instead');

    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no', // tells a buffering proxy to pass events through immediately
      'access-control-allow-origin': '*',
    });
    res.write('retry: 3000\n\n');

    let last = -1;
    let sending = Promise.resolve();
    const send = () => {
      sending = sending
        .then(async () => {
          const p = await getPayload(redis, pool, k.envId, k.kind);
          if (p.version <= last) return; // out-of-order or duplicate notification
          last = p.version;
          res.write(`id: ${p.version}\nevent: config\ndata: ${JSON.stringify(p)}\n\n`);
        })
        .catch((err) => req.log.warn({ err }, 'sse send failed'));
    };
    send();
    const off = hub.on(k.envId, send);
    const ping = setInterval(() => res.write(': ping\n\n'), config.SSE_PING_INTERVAL_MS);
    req.raw.on('close', () => {
      clearInterval(ping);
      off();
    });
  });
}
