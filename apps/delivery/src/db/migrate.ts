// ─── Migration Runner ───
// Reads numbered .sql files from migrations/ and applies them in order inside a transaction
// each, tracked in schema_migrations. Same shape as Project 01/03's runner (recurring pattern
// noted in the top-level README) — a hand-rolled runner over raw SQL is the right amount of
// tooling for a project whose whole point is to explain what the SQL does, not hide it behind
// a migration DSL.
import { readdir, readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import 'dotenv/config';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(__dirname, 'migrations');

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://sw:sw@localhost:5436/switchboard';

async function ensureMigrationTable(client: pg.Client): Promise<void> {
  await client.query(`
    create table if not exists schema_migrations (
      version text primary key,
      applied_at timestamptz not null default now()
    );
  `);
}

async function getAppliedMigrations(client: pg.Client): Promise<Set<string>> {
  const { rows } = await client.query<{ version: string }>(
    'select version from schema_migrations order by version',
  );
  return new Set(rows.map((r) => r.version));
}

async function getMigrationFiles(): Promise<string[]> {
  const files = await readdir(MIGRATIONS_DIR);
  return files.filter((f) => f.endsWith('.sql')).sort();
}

async function connectWithRetry(retries = 15, delayMs = 1000): Promise<pg.Client> {
  for (let i = 0; i < retries; i++) {
    const client = new pg.Client({ connectionString: DATABASE_URL });
    try {
      await client.connect();
      return client;
    } catch (err) {
      await client.end().catch(() => {});
      if (i === retries - 1) throw err;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw new Error('Failed to connect to database');
}

async function runUp(): Promise<void> {
  const client = await connectWithRetry();
  try {
    await ensureMigrationTable(client);
    const applied = await getAppliedMigrations(client);
    const files = await getMigrationFiles();

    let count = 0;
    for (const file of files) {
      const version = file.replace('.sql', '');
      if (applied.has(version)) continue;

      const sql = await readFile(join(MIGRATIONS_DIR, file), 'utf-8');
      console.log(`Applying migration: ${file}`);

      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [version]);
        await client.query('COMMIT');
        count++;
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${file} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    console.log(count === 0 ? 'All migrations already applied.' : `Applied ${count} migration(s).`);
  } finally {
    await client.end();
  }
}

// "down" means down to 0 — a full drop, proven reversible by dropping everything and running
// `up` again from empty (Rules §6: "prove up -> down 0 -> up in CI"). Order matters: reverse of
// creation, respecting foreign keys.
async function runDown(): Promise<void> {
  const client = await connectWithRetry();
  try {
    console.log('Dropping all tables...');
    await client.query(`
      drop table if exists exposures_hourly cascade;
      drop table if exists context_samples cascade;
      drop table if exists scheduled_changes cascade;
      drop table if exists audit_log cascade;
      drop table if exists segments cascade;
      drop table if exists flag_configs cascade;
      drop table if exists flags cascade;
      drop table if exists sdk_keys cascade;
      drop table if exists environments cascade;
      drop table if exists project_members cascade;
      drop table if exists projects cascade;
      drop table if exists users cascade;
      drop table if exists schema_migrations cascade;

      drop function if exists forbid_referenced_segment_delete() cascade;
      drop function if exists config_weights_valid(jsonb) cascade;
      drop function if exists forbid_flag_key_update() cascade;
      drop function if exists forbid_version_regression() cascade;
      drop function if exists set_updated_at() cascade;
    `);
    console.log('All tables dropped.');
  } finally {
    await client.end();
  }
}

const command = process.argv[2];
if (command === 'down') {
  runDown().catch((err) => {
    console.error('Migration down failed:', err);
    process.exit(1);
  });
} else {
  runUp().catch((err) => {
    console.error('Migration failed:', err);
    process.exit(1);
  });
}
