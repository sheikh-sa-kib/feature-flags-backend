import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import { z } from 'zod';
import { summarise, type FlagConfig } from '@switchboard/eval-core';
import { hashPassword, newSdkKey, requireProject, requireUser, setSessionCookie, signSession, verifyPassword } from '../auth.js';
import { tx } from '../db.js';
import { HttpError, notFound } from '../errors.js';
import { applyChange, defaultEnvConfig, envConfigSchema, publish, withRolloutPercent, type Actor, type EnvConfig } from '../flags.js';

const ENVIRONMENTS = [
  { key: 'development', name: 'Development', is_production: false },
  { key: 'staging', name: 'Staging', is_production: false },
  { key: 'production', name: 'Production', is_production: true },
];

const reason = z.string().trim().max(300).optional();
const flagKey = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, 'lowercase letters, digits, . _ -');

export function managementRoutes(app: FastifyInstance, deps: { pool: pg.Pool; redis: Redis }) {
  const { pool, redis } = deps;
  const actorOf = (u: { id: string; name: string }): Actor => ({ id: u.id, label: u.name });

  async function flagAndEnv(projectId: string, key: string, envKey: string) {
    const { rows } = await pool.query(
      `SELECT f.id AS flag_id, e.id AS env_id, e.is_production FROM flags f
         JOIN environments e ON e.project_id = f.project_id AND e.key = $3
        WHERE f.project_id = $1 AND f.key = $2`,
      [projectId, key, envKey]
    );
    if (!rows[0]) throw notFound('Flag or environment not found');
    return rows[0] as { flag_id: string; env_id: string; is_production: boolean };
  }

  // ─── Auth ───
  const creds = z.object({ email: z.string().email().max(200), password: z.string().min(8).max(200) });
  app.post('/api/auth/register', async (req, reply) => {
    const body = creds.extend({ name: z.string().trim().min(1).max(80) }).parse(req.body);
    const hash = await hashPassword(body.password);
    const { rows } = await pool
      .query(`INSERT INTO users (email, name, password_hash) VALUES ($1, $2, $3) RETURNING id, email, name`, [body.email, body.name, hash])
      .catch((e) => {
        if (e.code === '23505') throw new HttpError(409, 'EMAIL_TAKEN', 'That email already has an account');
        throw e;
      });
    setSessionCookie(reply, signSession(rows[0].id));
    return reply.code(201).send({ user: rows[0] });
  });
  app.post('/api/auth/login', async (req, reply) => {
    const body = creds.parse(req.body);
    const { rows } = await pool.query(`SELECT id, email, name, password_hash FROM users WHERE email = $1`, [body.email]);
    // Same message and similar work whether or not the email exists
    const ok = rows[0] ? await verifyPassword(body.password, rows[0].password_hash) : await hashPassword(body.password).then(() => false);
    if (!ok) throw new HttpError(401, 'BAD_CREDENTIALS', 'Wrong email or password');
    setSessionCookie(reply, signSession(rows[0].id));
    return { user: { id: rows[0].id, email: rows[0].email, name: rows[0].name } };
  });
  app.post('/api/auth/logout', async (_req, reply) => {
    setSessionCookie(reply, null);
    return reply.code(204).send();
  });
  app.get('/api/me', async (req) => ({ user: await requireUser(req) }));

  // ─── Projects, environments, SDK keys ───
  app.get('/api/projects', async (req) => {
    const user = await requireUser(req);
    const { rows } = await pool.query(
      `SELECT p.key, p.name, m.role FROM projects p JOIN project_members m ON m.project_id = p.id WHERE m.user_id = $1 ORDER BY p.created_at`,
      [user.id]
    );
    return { projects: rows };
  });

  app.post('/api/projects', async (req, reply) => {
    const user = await requireUser(req);
    const body = z
      .object({ key: z.string().regex(/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/, 'lowercase letters, digits and dashes, 3–40 chars'), name: z.string().trim().min(1).max(80) })
      .parse(req.body);
    const keys = await tx(async (c) => {
      const p = await c
        .query(`INSERT INTO projects (key, name) VALUES ($1, $2) RETURNING id`, [body.key, body.name])
        .catch((e) => {
          if (e.code === '23505') throw new HttpError(409, 'PROJECT_KEY_TAKEN', 'That project key is taken');
          throw e;
        });
      const projectId = p.rows[0].id;
      await c.query(`INSERT INTO project_members (project_id, user_id, role) VALUES ($1, $2, 'owner')`, [projectId, user.id]);
      const out: Record<string, { server: string; client: string }> = {};
      for (const [i, e] of ENVIRONMENTS.entries()) {
        const env = await c.query(
          `INSERT INTO environments (project_id, key, name, is_production, sort_order) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
          [projectId, e.key, e.name, e.is_production, i]
        );
        const server = newSdkKey('server');
        const client = newSdkKey('client');
        for (const [kind, k] of [['server', server], ['client', client]] as const) {
          await c.query(`INSERT INTO sdk_keys (environment_id, kind, key_hash, key_prefix) VALUES ($1, $2, $3, $4)`, [env.rows[0].id, kind, k.hash, k.prefix]);
        }
        out[e.key] = { server: server.key, client: client.key };
      }
      await c.query(`INSERT INTO audit_log (project_id, actor_id, actor_label, action) VALUES ($1, $2, $3, 'project.created')`, [projectId, user.id, user.name]);
      return out;
    });
    // SDK keys are returned exactly once; only their hashes are stored
    return reply.code(201).send({ project: { key: body.key, name: body.name }, sdkKeys: keys });
  });

  app.get('/api/projects/:project', async (req) => {
    const user = await requireUser(req);
    const p = await requireProject(user, (req.params as { project: string }).project);
    const { rows: envs } = await pool.query(
      `SELECT e.id, e.key, e.name, e.is_production, e.config_version,
              coalesce(json_agg(json_build_object('kind', k.kind, 'prefix', k.key_prefix, 'createdAt', k.created_at) ORDER BY k.kind)
                FILTER (WHERE k.id IS NOT NULL), '[]') AS keys
         FROM environments e LEFT JOIN sdk_keys k ON k.environment_id = e.id AND k.revoked_at IS NULL
        WHERE e.project_id = $1 GROUP BY e.id ORDER BY e.sort_order`,
      [p.id]
    );
    return { project: { key: p.key, name: p.name, role: p.role }, environments: envs };
  });

  app.post('/api/projects/:project/environments/:env/keys', async (req, reply) => {
    const user = await requireUser(req);
    const params = req.params as { project: string; env: string };
    const p = await requireProject(user, params.project, 'owner');
    const { kind } = z.object({ kind: z.enum(['server', 'client']) }).parse(req.body);
    const k = newSdkKey(kind);
    const hashes = await tx(async (c) => {
      const env = await c.query(`SELECT id FROM environments WHERE project_id = $1 AND key = $2`, [p.id, params.env]);
      if (!env.rows[0]) throw notFound('Environment not found');
      const old = await c.query(
        `UPDATE sdk_keys SET revoked_at = now() WHERE environment_id = $1 AND kind = $2 AND revoked_at IS NULL RETURNING key_hash`,
        [env.rows[0].id, kind]
      );
      await c.query(`INSERT INTO sdk_keys (environment_id, kind, key_hash, key_prefix) VALUES ($1, $2, $3, $4)`, [env.rows[0].id, kind, k.hash, k.prefix]);
      await c.query(
        `INSERT INTO audit_log (project_id, environment_id, actor_id, actor_label, action, after) VALUES ($1, $2, $3, $4, 'sdk_key.rotated', $5)`,
        [p.id, env.rows[0].id, user.id, user.name, { kind, prefix: k.prefix }]
      );
      return old.rows.map((r) => r.key_hash as string);
    });
    // The old key stops working now, not in 60 s when the delivery cache would expire
    for (const h of hashes) await redis.del(`sb:sdkkey:${h}`);
    return reply.code(201).send({ kind, key: k.key });
  });

  // ─── Flags ───
  app.get('/api/projects/:project/flags', async (req) => {
    const user = await requireUser(req);
    const { project } = req.params as { project: string };
    const { env = 'production' } = req.query as { env?: string };
    const p = await requireProject(user, project);
    const { rows } = await pool.query(
      `SELECT f.key, f.name, f.description, f.type, f.salt, f.variations, f.expires_at, f.client_visible,
              fc.config, fc.version, fc.updated_at, u.name AS updated_by
         FROM flags f
         JOIN environments e ON e.project_id = f.project_id AND e.key = $2
         JOIN flag_configs fc ON fc.flag_id = f.id AND fc.environment_id = e.id
         LEFT JOIN users u ON u.id = fc.updated_by
        WHERE f.project_id = $1 ORDER BY f.created_at DESC`,
      [p.id, env]
    );
    return {
      flags: rows.map((r) => ({
        key: r.key,
        name: r.name,
        description: r.description,
        type: r.type,
        expiresAt: r.expires_at,
        on: r.config.on,
        version: r.version,
        updatedAt: r.updated_at,
        updatedBy: r.updated_by,
        summary: summarise({ key: r.key, type: r.type, salt: r.salt, variations: r.variations, ...r.config } as FlagConfig),
      })),
    };
  });

  const variationsFor = (type: string, given?: { value: unknown; name: string }[]) =>
    (given ?? (type === 'boolean' ? [{ value: false, name: 'off' }, { value: true, name: 'on' }] : [])).map((v, id) => ({ id, ...v }));

  app.post('/api/projects/:project/flags', async (req, reply) => {
    const user = await requireUser(req);
    const p = await requireProject(user, (req.params as { project: string }).project, 'editor');
    const body = z
      .object({
        key: flagKey,
        name: z.string().trim().min(1).max(100),
        description: z.string().max(500).default(''),
        type: z.enum(['boolean', 'string', 'number', 'json']).default('boolean'),
        variations: z.array(z.object({ value: z.unknown(), name: z.string().min(1).max(50) })).min(2).max(20).optional(),
        clientVisible: z.boolean().default(false),
        expiresAt: z.string().datetime().nullable().optional(),
      })
      .parse(req.body);
    const variations = variationsFor(body.type, body.variations as { value: unknown; name: string }[] | undefined);
    if (variations.length < 2) throw new HttpError(400, 'INVALID_FLAG', 'Non-boolean flags need at least two variations');
    await tx(async (c) => {
      const f = await c
        .query(
          `INSERT INTO flags (project_id, key, name, description, type, variations, salt, client_visible, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
          [p.id, body.key, body.name, body.description, body.type, JSON.stringify(variations), crypto.randomBytes(8).toString('hex'), body.clientVisible, body.expiresAt ?? null]
        )
        .catch((e) => {
          if (e.code === '23505') throw new HttpError(409, 'FLAG_KEY_TAKEN', 'A flag with that key already exists');
          throw e;
        });
      // A new flag exists everywhere at once, off, so no environment can be "missing" it
      const envs = await c.query(
        `INSERT INTO flag_configs (flag_id, environment_id, config, updated_by)
         SELECT $1, id, $2, $3 FROM environments WHERE project_id = $4 RETURNING environment_id`,
        [f.rows[0].id, defaultEnvConfig(), user.id, p.id]
      );
      await c.query(
        `INSERT INTO audit_log (project_id, flag_id, actor_id, actor_label, action, after) VALUES ($1, $2, $3, $4, 'flag.created', $5)`,
        [p.id, f.rows[0].id, user.id, user.name, { key: body.key, type: body.type, variations }]
      );
      await c.query(`UPDATE environments SET config_version = config_version + 1 WHERE id = ANY($1)`, [envs.rows.map((r) => r.environment_id)]);
      return envs.rows;
    }).then(async (envs) => {
      for (const e of envs) {
        const v = await pool.query(`SELECT config_version FROM environments WHERE id = $1`, [e.environment_id]);
        await publish(redis, e.environment_id, Number(v.rows[0].config_version));
      }
    });
    return reply.code(201).send({ flag: { key: body.key } });
  });

  app.get('/api/projects/:project/flags/:flag', async (req) => {
    const user = await requireUser(req);
    const { project, flag } = req.params as { project: string; flag: string };
    const p = await requireProject(user, project);
    const { rows } = await pool.query(`SELECT id, key, name, description, type, salt, variations, client_visible, expires_at, created_at FROM flags WHERE project_id = $1 AND key = $2`, [p.id, flag]);
    if (!rows[0]) throw notFound('Flag not found');
    const { rows: envs } = await pool.query(
      `SELECT e.key, e.name, e.is_production, fc.version, fc.config, fc.updated_at
         FROM flag_configs fc JOIN environments e ON e.id = fc.environment_id
        WHERE fc.flag_id = $1 ORDER BY e.sort_order`,
      [rows[0].id]
    );
    const f = rows[0];
    return {
      flag: { key: f.key, name: f.name, description: f.description, type: f.type, salt: f.salt, variations: f.variations, clientVisible: f.client_visible, expiresAt: f.expires_at, createdAt: f.created_at },
      environments: envs.map((e) => ({ ...e, summary: summarise({ key: f.key, type: f.type, salt: f.salt, variations: f.variations, ...e.config } as FlagConfig) })),
      role: p.role,
    };
  });

  app.patch('/api/projects/:project/flags/:flag', async (req) => {
    const user = await requireUser(req);
    const { project, flag } = req.params as { project: string; flag: string };
    const p = await requireProject(user, project, 'editor');
    const body = z
      .object({ name: z.string().trim().min(1).max(100).optional(), description: z.string().max(500).optional(), expiresAt: z.string().datetime().nullable().optional() })
      .parse(req.body);
    const updated = await tx(async (c) => {
      const before = await c.query(`SELECT id, name, description, expires_at FROM flags WHERE project_id = $1 AND key = $2 FOR UPDATE`, [p.id, flag]);
      if (!before.rows[0]) throw notFound('Flag not found');
      const b = before.rows[0];
      const after = { name: body.name ?? b.name, description: body.description ?? b.description, expires_at: body.expiresAt === undefined ? b.expires_at : body.expiresAt };
      await c.query(`UPDATE flags SET name = $2, description = $3, expires_at = $4 WHERE id = $1`, [b.id, after.name, after.description, after.expires_at]);
      await c.query(
        `INSERT INTO audit_log (project_id, flag_id, actor_id, actor_label, action, before, after) VALUES ($1, $2, $3, $4, 'flag.updated', $5, $6)`,
        [p.id, b.id, user.id, user.name, { name: b.name, description: b.description, expires_at: b.expires_at }, after]
      );
      return after;
    });
    return { flag: updated };
  });

  /** Shared by PUT config, toggle and rollout: one validated, audited, versioned write + publish. */
  async function change(req: { user: { id: string; name: string }; project: string; flag: string; env: string; action: string; reason?: string | undefined; version?: number | undefined; mutate: (c: EnvConfig) => EnvConfig }) {
    const p = await requireProject(req.user as never, req.project, 'editor');
    const t = await flagAndEnv(p.id, req.flag, req.env);
    const r = await tx((c) =>
      applyChange(c, { projectId: p.id, flagId: t.flag_id, envId: t.env_id, actor: actorOf(req.user), action: req.action, reason: req.reason ?? null, expectedVersion: req.version, mutate: req.mutate })
    );
    await publish(redis, t.env_id, r.envVersion);
    return { version: r.version, configVersion: r.envVersion, config: r.config };
  }

  app.put('/api/projects/:project/flags/:flag/envs/:env', async (req) => {
    const user = await requireUser(req);
    const params = req.params as { project: string; flag: string; env: string };
    const body = z.object({ version: z.number().int().positive(), config: envConfigSchema, reason }).parse(req.body);
    return change({ user, ...params, action: 'config.updated', reason: body.reason, version: body.version, mutate: () => body.config });
  });

  // The kill switch is this with on=false: same path, same audit, same publish
  app.post('/api/projects/:project/flags/:flag/envs/:env/toggle', async (req) => {
    const user = await requireUser(req);
    const params = req.params as { project: string; flag: string; env: string };
    const body = z.object({ on: z.boolean(), reason, version: z.number().int().positive().optional() }).parse(req.body);
    return change({ user, ...params, action: body.on ? 'flag.turned_on' : 'flag.turned_off', reason: body.reason, version: body.version, mutate: (c) => ({ ...c, on: body.on }) });
  });

  app.post('/api/projects/:project/flags/:flag/envs/:env/rollout', async (req) => {
    const user = await requireUser(req);
    const params = req.params as { project: string; flag: string; env: string };
    const body = z.object({ percent: z.number().min(0).max(100), reason, version: z.number().int().positive().optional() }).parse(req.body);
    return change({ user, ...params, action: 'rollout.changed', reason: body.reason ?? `rollout to ${body.percent}%`, version: body.version, mutate: (c) => withRolloutPercent(c, body.percent) });
  });

  // ─── Audit ───
  app.get('/api/projects/:project/audit', async (req) => {
    const user = await requireUser(req);
    const p = await requireProject(user, (req.params as { project: string }).project);
    const q = z.object({ flag: flagKey.optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }).parse(req.query);
    const { rows } = await pool.query(
      `SELECT a.id, a.created_at, a.actor_label, a.action, a.reason, a.before, a.after, f.key AS flag, e.key AS environment
         FROM audit_log a LEFT JOIN flags f ON f.id = a.flag_id LEFT JOIN environments e ON e.id = a.environment_id
        WHERE a.project_id = $1 AND ($2::text IS NULL OR f.key = $2)
        ORDER BY a.created_at DESC, a.id DESC LIMIT $3`,
      [p.id, q.flag ?? null, q.limit]
    );
    return { entries: rows };
  });

  // ─── Schedules ───
  app.get('/api/projects/:project/flags/:flag/schedules', async (req) => {
    const user = await requireUser(req);
    const { project, flag } = req.params as { project: string; flag: string };
    const p = await requireProject(user, project);
    const { rows } = await pool.query(
      `SELECT s.id, e.key AS environment, s.run_at, s.change, s.status, s.applied_at, s.error
         FROM scheduled_changes s JOIN flags f ON f.id = s.flag_id JOIN environments e ON e.id = s.environment_id
        WHERE f.project_id = $1 AND f.key = $2 ORDER BY s.run_at DESC LIMIT 50`,
      [p.id, flag]
    );
    return { schedules: rows };
  });

  app.post('/api/projects/:project/flags/:flag/schedules', async (req, reply) => {
    const user = await requireUser(req);
    const { project, flag } = req.params as { project: string; flag: string };
    const p = await requireProject(user, project, 'editor');
    const body = z
      .object({
        environment: z.string(),
        runAt: z.string().datetime(),
        change: z.union([z.object({ on: z.boolean() }).strict(), z.object({ rolloutPercent: z.number().min(0).max(100) }).strict()]),
      })
      .parse(req.body);
    if (new Date(body.runAt) <= new Date()) throw new HttpError(400, 'INVALID_SCHEDULE', 'Pick a time in the future');
    const t = await flagAndEnv(p.id, flag, body.environment);
    const { rows } = await pool.query(
      `INSERT INTO scheduled_changes (flag_id, environment_id, run_at, change, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id, run_at, change, status`,
      [t.flag_id, t.env_id, body.runAt, body.change, user.id]
    );
    await pool.query(
      `INSERT INTO audit_log (project_id, environment_id, flag_id, actor_id, actor_label, action, after) VALUES ($1, $2, $3, $4, $5, 'schedule.created', $6)`,
      [p.id, t.env_id, t.flag_id, user.id, user.name, { runAt: body.runAt, change: body.change }]
    );
    return reply.code(201).send({ schedule: rows[0] });
  });

  app.delete('/api/projects/:project/schedules/:id', async (req, reply) => {
    const user = await requireUser(req);
    const { project, id } = req.params as { project: string; id: string };
    const p = await requireProject(user, project, 'editor');
    const { rowCount } = await pool.query(
      `UPDATE scheduled_changes s SET status = 'cancelled' FROM flags f
        WHERE s.id = $1 AND s.flag_id = f.id AND f.project_id = $2 AND s.status = 'pending'`,
      [z.string().uuid().parse(id), p.id]
    );
    if (!rowCount) throw notFound('No pending schedule with that id');
    return reply.code(204).send();
  });
}
