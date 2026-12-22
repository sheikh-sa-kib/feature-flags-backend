// Demo data. DESTRUCTIVE: truncates every table (the audit log's no-delete rule makes a
// row-by-row cleanup impossible). Run once on an empty database.
import crypto from 'node:crypto';
import { hashPassword, newSdkKey } from '../auth.js';
import { pool, redis, tx } from '../db.js';
import { applyChange, defaultEnvConfig, withRolloutPercent, type EnvConfig } from '../flags.js';

const ENVS = ['development', 'staging', 'production'] as const;

const keys = await tx(async (c) => {
  await c.query(`TRUNCATE audit_log, scheduled_changes, flag_configs, flags, sdk_keys, environments, project_members, projects, users`);
  const user = (
    await c.query(`INSERT INTO users (email, name, password_hash) VALUES ('nadia@switchboard.test', 'Nadia', $1) RETURNING id, name`, [
      await hashPassword('demo-password'),
    ])
  ).rows[0];
  const projectId = (await c.query(`INSERT INTO projects (key, name) VALUES ('acme', 'Acme Store') RETURNING id`)).rows[0].id;
  await c.query(`INSERT INTO project_members (project_id, user_id, role) VALUES ($1, $2, 'owner')`, [projectId, user.id]);

  const envIds: Record<string, string> = {};
  const out: Record<string, string> = {};
  for (const [i, key] of ENVS.entries()) {
    envIds[key] = (
      await c.query(`INSERT INTO environments (project_id, key, name, is_production, sort_order) VALUES ($1, $2, $3, $4, $5) RETURNING id`, [
        projectId, key, key[0]!.toUpperCase() + key.slice(1), key === 'production', i,
      ])
    ).rows[0].id;
    const k = newSdkKey('server');
    await c.query(`INSERT INTO sdk_keys (environment_id, kind, key_hash, key_prefix) VALUES ($1, 'server', $2, $3)`, [envIds[key], k.hash, k.prefix]);
    out[key] = k.key;
  }

  const bool = [{ id: 0, value: false, name: 'off' }, { id: 1, value: true, name: 'on' }];
  const flags: { key: string; name: string; description: string; expiresInDays?: number; configure: Record<string, (c: EnvConfig) => EnvConfig> }[] = [
    {
      key: 'new-checkout',
      name: 'New checkout flow',
      description: 'Single-page checkout. Rolling out gradually in production.',
      configure: {
        development: (c) => ({ ...c, on: true, fallthrough: { variation: 1 } }),
        staging: (c) => withRolloutPercent({ ...c, on: true }, 100),
        production: (c) => withRolloutPercent({ ...c, on: true }, 25),
      },
    },
    {
      key: 'beta-dashboard',
      name: 'Beta analytics dashboard',
      description: 'Only for the two pilot organisations, plus one named tester.',
      configure: Object.fromEntries(
        ENVS.map((e) => [
          e,
          (c: EnvConfig): EnvConfig => ({
            ...c,
            on: true,
            individualTargets: [{ variation: 1, keys: ['user-42'] }],
            rules: [{ id: 'pilot-orgs', conditions: [{ attribute: 'orgId', op: 'in', values: ['acme-corp', 'globex'] }], variation: 1 }],
            fallthrough: { variation: 0 },
          }),
        ])
      ),
    },
    {
      key: 'holiday-banner',
      name: 'Holiday banner',
      description: 'Seasonal banner; switches itself off when it expires.',
      expiresInDays: 30,
      configure: { production: (c) => ({ ...c, on: true, fallthrough: { variation: 1 } }) },
    },
  ];

  for (const f of flags) {
    const flagId = (
      await c.query(
        `INSERT INTO flags (project_id, key, name, description, type, variations, salt, expires_at)
         VALUES ($1, $2, $3, $4, 'boolean', $5, $6, $7) RETURNING id`,
        [projectId, f.key, f.name, f.description, JSON.stringify(bool), crypto.randomBytes(8).toString('hex'),
          f.expiresInDays ? new Date(Date.now() + f.expiresInDays * 86_400_000).toISOString() : null]
      )
    ).rows[0].id;
    for (const e of ENVS) {
      await c.query(`INSERT INTO flag_configs (flag_id, environment_id, config, updated_by) VALUES ($1, $2, $3, $4)`, [flagId, envIds[e], defaultEnvConfig(), user.id]);
      const configure = f.configure[e];
      if (configure) {
        await applyChange(c, { projectId, flagId, envId: envIds[e]!, actor: { id: user.id, label: user.name }, action: 'config.updated', reason: 'seed', mutate: configure });
      }
    }
  }
  return out;
});

// Cached payloads/versions describe the old data. Only our keys: the Redis database may be shared.
const stale = await redis.keys('sb:*');
if (stale.length) await redis.del(...stale);
console.log('Seeded project "acme". Login: nadia@switchboard.test / demo-password');
console.log('Server SDK keys (shown once):');
for (const [env, key] of Object.entries(keys)) console.log(`  ${env.padEnd(12)} ${key}`);
await Promise.allSettled([pool.end(), redis.quit()]);
