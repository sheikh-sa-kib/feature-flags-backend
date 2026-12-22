// Integration: real Fastify app, real Postgres + Redis (see .env / CI env), real SDK over HTTP.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { AddressInfo } from 'node:net';
import { createClient } from '@switchboard/sdk';
import { buildApp } from '../src/app.js';
import { pool, redis } from '../src/db.js';
import { runSchedulerOnce } from '../src/worker.js';

type App = Awaited<ReturnType<typeof buildApp>>;
let app: App;
let owner = '';
let sdkKey = '';
const P = '/api/projects/acme';

async function call(method: string, url: string, body?: unknown, cookie = owner) {
  const res = await app.inject({ method: method as never, url, payload: body as never, headers: cookie ? { cookie } : {} });
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null, headers: res.headers };
}
async function signup(email: string) {
  const res = await app.inject({ method: 'POST', url: '/api/auth/register', payload: { email, name: email.split('@')[0], password: 'password-123' } });
  return String(res.headers['set-cookie']).split(';')[0]!;
}

beforeAll(async () => {
  await pool.query(`TRUNCATE audit_log, scheduled_changes, flag_configs, flags, sdk_keys, environments, project_members, projects, users`);
  await redis.flushdb();
  app = await buildApp({ pool, redis });
  owner = await signup('owner@test.local');
  const created = await call('POST', '/api/projects', { key: 'acme', name: 'Acme' });
  expect(created.status).toBe(201);
  sdkKey = created.body.sdkKeys.production.server;
  expect((await call('POST', `${P}/flags`, { key: 'new-checkout', name: 'New checkout' })).status).toBe(201);
});

afterAll(async () => {
  await app.close();
  await pool.end();
  redis.disconnect();
});

describe('delivery', () => {
  it('serves the environment config to a valid SDK key, 401 otherwise, 304 when unchanged', async () => {
    const bad = await app.inject({ url: '/sdk/config', headers: { authorization: 'Bearer nope' } });
    expect(bad.statusCode).toBe(401);
    const ok = await app.inject({ url: '/sdk/config', headers: { authorization: `Bearer ${sdkKey}` } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().flags['new-checkout'].on).toBe(false);
    const again = await app.inject({ url: '/sdk/config', headers: { authorization: `Bearer ${sdkKey}`, 'if-none-match': ok.headers.etag as string } });
    expect(again.statusCode).toBe(304);
  });

  it('a change reaches a connected SDK over SSE without redeploying (and reports the latency)', async () => {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address() as AddressInfo;
    const seen: number[] = [];
    const sdk = createClient({ sdkKey, baseUrl: `http://127.0.0.1:${port}`, onUpdate: (v) => seen.push(v) });
    await sdk.ready();
    expect(sdk.variation('new-checkout', { key: 'u1' }, false)).toBe(false);

    const t0 = Date.now();
    expect((await call('POST', `${P}/flags/new-checkout/envs/production/toggle`, { on: true, reason: 'launch' })).status).toBe(200);
    while (!sdk.variation('new-checkout', { key: 'u1' }, false) && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 20));
    const ms = Date.now() - t0;
    expect(sdk.variation('new-checkout', { key: 'u1' }, false)).toBe(true);
    expect(sdk.status().streaming).toBe(true);
    expect(ms).toBeLessThan(2000);
    console.log(`publish → SDK applied: ${ms} ms`);
    sdk.close();
  });
});

describe('management', () => {
  it('rejects a stale version (409) and invalid weights (400); rollout is audited with before/after', async () => {
    const flag = await call('GET', `${P}/flags/new-checkout`);
    const prod = flag.body.environments.find((e: { key: string }) => e.key === 'production');
    const stale = await call('PUT', `${P}/flags/new-checkout/envs/production`, { version: prod.version - 1, config: prod.config });
    expect(stale.status).toBe(409);

    const badWeights = { ...prod.config, fallthrough: { rollout: { bucketBy: 'key', weights: [{ variation: 0, weight: 50_000 }, { variation: 1, weight: 40_000 }] } } };
    expect((await call('PUT', `${P}/flags/new-checkout/envs/production`, { version: prod.version, config: badWeights })).status).toBe(400);

    const r = await call('POST', `${P}/flags/new-checkout/envs/production/rollout`, { percent: 30, reason: 'ramp' });
    expect(r.status).toBe(200);
    expect(r.body.config.fallthrough.rollout.weights).toEqual([{ variation: 0, weight: 70_000 }, { variation: 1, weight: 30_000 }]);

    const audit = await call('GET', `${P}/audit?flag=new-checkout`);
    const entry = audit.body.entries.find((e: { action: string }) => e.action === 'rollout.changed');
    expect(entry).toMatchObject({ actor_label: 'owner', environment: 'production', reason: 'ramp' });
    expect(entry.before.fallthrough).toEqual({ variation: 1 });
    expect(entry.after.fallthrough.rollout.weights[1].weight).toBe(30_000);
  });

  it('viewers cannot change flags (403) and outsiders cannot see the project (404)', async () => {
    const viewer = await signup('viewer@test.local');
    const outsider = await signup('outsider@test.local');
    const { rows } = await pool.query(`SELECT id FROM users WHERE email = 'viewer@test.local'`);
    await pool.query(`INSERT INTO project_members (project_id, user_id, role) SELECT id, $1, 'viewer' FROM projects WHERE key = 'acme'`, [rows[0].id]);
    expect((await call('GET', `${P}/flags`, undefined, viewer)).status).toBe(200);
    expect((await call('POST', `${P}/flags/new-checkout/envs/production/toggle`, { on: false }, viewer)).status).toBe(403);
    expect((await call('GET', `${P}/flags`, undefined, outsider)).status).toBe(404);
    expect((await call('GET', `${P}/flags`, undefined, '')).status).toBe(401);
  });

  it('the database refuses to rename a flag key or move a config version backwards', async () => {
    await expect(pool.query(`UPDATE flags SET key = 'renamed' WHERE key = 'new-checkout'`)).rejects.toThrow(/immutable/);
    await expect(pool.query(`UPDATE flag_configs SET version = 1`)).rejects.toThrow(/must increase/);
  });
});

describe('worker', () => {
  it('applies a due schedule exactly once with two workers racing, then expires a flag', async () => {
    const ids = await pool.query(
      `SELECT f.id AS flag_id, e.id AS env_id FROM flags f JOIN environments e ON e.project_id = f.project_id AND e.key = 'staging' WHERE f.key = 'new-checkout'`
    );
    const { flag_id, env_id } = ids.rows[0];
    await pool.query(`INSERT INTO scheduled_changes (flag_id, environment_id, run_at, change) VALUES ($1, $2, now() - interval '1 second', '{"on": true}')`, [flag_id, env_id]);

    const [a, b] = await Promise.all([runSchedulerOnce(pool, redis), runSchedulerOnce(pool, redis)]);
    expect(a.applied + b.applied).toBe(1);
    const applied = await pool.query(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'schedule.applied'`);
    expect(applied.rows[0].n).toBe(1);

    await pool.query(`UPDATE flags SET expires_at = now() - interval '1 minute' WHERE id = $1`, [flag_id]);
    const r = await runSchedulerOnce(pool, redis);
    expect(r.expired).toBeGreaterThanOrEqual(1);
    const on = await pool.query(`SELECT bool_or((config->>'on')::boolean) AS any_on FROM flag_configs WHERE flag_id = $1`, [flag_id]);
    expect(on.rows[0].any_on).toBe(false);
  });
});
