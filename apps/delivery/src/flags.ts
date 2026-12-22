import { z } from 'zod';
import type pg from 'pg';
import type { Redis } from 'ioredis';
import type { ConfigPayload, FlagConfig, Variation } from '@switchboard/eval-core';
import { HttpError, notFound } from './errors.js';

const OPS = [
  'in', 'notIn', 'equals', 'notEquals', 'contains', 'startsWith', 'endsWith', 'matchesRegex',
  'greaterThan', 'lessThan', 'before', 'after', 'semverGreaterThan', 'semverLessThan', 'exists', 'notExists',
] as const;

const variationId = z.number().int().min(0).max(50);
const rollout = z
  .object({
    bucketBy: z.string().min(1).max(64).default('key'),
    weights: z.array(z.object({ variation: variationId, weight: z.number().int().min(0).max(100_000) })).min(1).max(20),
  })
  .refine((r) => r.weights.reduce((s, w) => s + w.weight, 0) === 100_000, 'rollout weights must add up to 100000 (= 100%)');
const exactlyOne = (x: { variation?: number; rollout?: unknown }) => (x.variation === undefined) !== (x.rollout === undefined);

const rule = z
  .object({
    id: z.string().min(1).max(64),
    conditions: z
      .array(z.object({ attribute: z.string().min(1).max(64), op: z.enum(OPS), values: z.array(z.unknown()).max(500).optional(), value: z.unknown().optional() }))
      .min(1)
      .max(20),
    variation: variationId.optional(),
    rollout: rollout.optional(),
  })
  .refine(exactlyOne, 'a rule serves exactly one variation or one rollout');

/** The per-environment half of a flag. Validated before it is written AND before it is cached. */
export const envConfigSchema = z.object({
  on: z.boolean(),
  offVariation: variationId,
  individualTargets: z.array(z.object({ variation: variationId, keys: z.array(z.string().min(1).max(256)).max(1000) })).max(20).default([]),
  rules: z.array(rule).max(50).default([]),
  fallthrough: z.object({ variation: variationId.optional(), rollout: rollout.optional() }).refine(exactlyOne, 'fallthrough serves exactly one variation or one rollout'),
});
export type EnvConfig = z.infer<typeof envConfigSchema>;

export const defaultEnvConfig = (): EnvConfig => ({ on: false, offVariation: 0, individualTargets: [], rules: [], fallthrough: { variation: 1 } });

/** Every variation id the config can serve must exist on the flag. */
export function badVariationRef(cfg: EnvConfig, variations: Variation[]): number | null {
  const ids = new Set(variations.map((v) => v.id));
  const refs = [
    cfg.offVariation,
    ...cfg.individualTargets.map((t) => t.variation),
    ...cfg.rules.flatMap((r) => (r.rollout ? r.rollout.weights.map((w) => w.variation) : [r.variation!])),
    ...(cfg.fallthrough.rollout ? cfg.fallthrough.rollout.weights.map((w) => w.variation) : [cfg.fallthrough.variation!]),
  ];
  return refs.find((r) => !ids.has(r)) ?? null;
}

/** A two-variation percentage rollout on the fallthrough: `pct`% get variation 1, the rest variation 0. */
export function withRolloutPercent(cfg: EnvConfig, pct: number): EnvConfig {
  const on = Math.round(Math.max(0, Math.min(100, pct)) * 1000);
  return {
    ...cfg,
    fallthrough: {
      // Order is fixed (0 then 1): reordering weights would reshuffle who is in the rollout
      rollout: { bucketBy: cfg.fallthrough.rollout?.bucketBy ?? 'key', weights: [{ variation: 0, weight: 100_000 - on }, { variation: 1, weight: on }] },
    },
  };
}

export interface Actor {
  id: string | null;
  label: string;
}

/**
 * The ONLY write path for flag configs (dashboard, kill switch, scheduler, expiry): lock →
 * optimistic version check → validate → write → audit with before/after → bump the
 * environment's config version. Call inside a transaction; publish AFTER commit.
 */
export async function applyChange(
  c: pg.PoolClient,
  a: {
    projectId: string;
    flagId: string;
    envId: string;
    actor: Actor;
    action: string;
    reason?: string | null;
    expectedVersion?: number;
    mutate: (current: EnvConfig) => EnvConfig;
  }
): Promise<{ version: number; envVersion: number; config: EnvConfig }> {
  const { rows } = await c.query(
    `SELECT fc.version, fc.config, f.variations FROM flag_configs fc JOIN flags f ON f.id = fc.flag_id
      WHERE fc.flag_id = $1 AND fc.environment_id = $2 AND f.project_id = $3 FOR UPDATE OF fc`,
    [a.flagId, a.envId, a.projectId]
  );
  const row = rows[0];
  if (!row) throw notFound('Flag not found in this environment');
  if (a.expectedVersion !== undefined && a.expectedVersion !== row.version) {
    throw new HttpError(409, 'VERSION_CONFLICT', 'Someone changed this flag since you loaded it. Reload and try again.', {
      currentVersion: row.version,
    });
  }
  const parsed = envConfigSchema.safeParse(a.mutate(row.config as EnvConfig));
  if (!parsed.success) throw new HttpError(400, 'INVALID_CONFIG', parsed.error.issues[0]?.message ?? 'Invalid config', parsed.error.issues);
  const bad = badVariationRef(parsed.data, row.variations as Variation[]);
  if (bad !== null) throw new HttpError(400, 'INVALID_CONFIG', `variation ${bad} does not exist on this flag`);

  const upd = await c.query(
    `UPDATE flag_configs SET config = $3, version = version + 1, updated_by = $4
      WHERE flag_id = $1 AND environment_id = $2 RETURNING version`,
    [a.flagId, a.envId, parsed.data, a.actor.id]
  );
  await c.query(
    `INSERT INTO audit_log (project_id, environment_id, flag_id, actor_id, actor_label, action, reason, before, after)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [a.projectId, a.envId, a.flagId, a.actor.id, a.actor.label, a.action, a.reason ?? null, row.config, parsed.data]
  );
  const env = await c.query(`UPDATE environments SET config_version = config_version + 1 WHERE id = $1 RETURNING config_version`, [a.envId]);
  return { version: upd.rows[0].version, envVersion: Number(env.rows[0].config_version), config: parsed.data };
}

// ─── Delivery: payloads keyed by version, never invalidated ──────────────────────────────────

const verKey = (envId: string) => `sb:envver:${envId}`;
export const channel = (envId: string) => `sb:env:${envId}`;

/** Record the new version (never moving backwards) and notify every delivery instance. */
export async function publish(redis: Redis, envId: string, version: number): Promise<void> {
  await redis.eval(
    `if tonumber(redis.call('get', KEYS[1]) or '0') < tonumber(ARGV[1]) then redis.call('set', KEYS[1], ARGV[1]) end
     return redis.call('publish', KEYS[2], ARGV[1])`,
    2,
    verKey(envId),
    channel(envId),
    String(version)
  );
}

export async function currentVersion(redis: Redis, pool: pg.Pool, envId: string): Promise<number> {
  const cached = await redis.get(verKey(envId));
  if (cached) return Number(cached);
  const { rows } = await pool.query(`SELECT config_version FROM environments WHERE id = $1`, [envId]);
  const v = Number(rows[0]?.config_version ?? 0);
  await redis.set(verKey(envId), String(v), 'NX');
  return v;
}

/** Built from Postgres once per (environment, version, key kind), then served from Redis. */
export async function getPayload(redis: Redis, pool: pg.Pool, envId: string, kind: 'server' | 'client'): Promise<ConfigPayload> {
  const version = await currentVersion(redis, pool, envId);
  const cacheKey = `sb:payload:${envId}:${kind}:${version}`;
  const hit = await redis.get(cacheKey);
  if (hit) return JSON.parse(hit) as ConfigPayload;

  const c = await pool.connect();
  let payload: ConfigPayload;
  try {
    // One snapshot: the version number and the flags it describes must come from the same moment
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const env = await c.query(`SELECT key, config_version FROM environments WHERE id = $1`, [envId]);
    const flags = await c.query(
      `SELECT f.key, f.type, f.salt, f.variations, f.client_visible, fc.config
         FROM flags f JOIN flag_configs fc ON fc.flag_id = f.id
        WHERE fc.environment_id = $1 ${kind === 'client' ? 'AND f.client_visible' : ''}`,
      [envId]
    );
    await c.query('COMMIT');
    payload = {
      version: Number(env.rows[0].config_version),
      environment: env.rows[0].key,
      generatedAt: new Date().toISOString(),
      segments: {},
      flags: Object.fromEntries(
        flags.rows.map((f): [string, FlagConfig] => {
          const cfg = envConfigSchema.parse(f.config); // never cache something the SDK would reject
          return [f.key, { key: f.key, type: f.type, salt: f.salt, variations: f.variations, clientVisible: f.client_visible, ...cfg }];
        })
      ),
    };
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
  await redis.set(`sb:payload:${envId}:${kind}:${payload.version}`, JSON.stringify(payload), 'EX', 3600);
  return payload;
}
