-- Migration 0001: Switchboard schema.
-- The database enforces the invariants an application bug would otherwise break:
-- flag keys never change, config versions only go up, rollout weights sum to 100000,
-- and the audit log can only be appended to.

create table users (
  id            uuid primary key default uuidv7(),
  email         citext not null unique,
  name          text not null,
  password_hash text not null,
  created_at    timestamptz not null default now()
);

create table projects (
  id         uuid primary key default uuidv7(),
  key        text not null unique check (key ~ '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$'),
  name       text not null,
  created_at timestamptz not null default now()
);

create table project_members (
  project_id uuid not null references projects(id) on delete cascade,
  user_id    uuid not null references users(id) on delete cascade,
  role       text not null check (role in ('owner', 'editor', 'viewer')),
  primary key (project_id, user_id)
);
create index project_members_user_idx on project_members (user_id);

create table environments (
  id             uuid primary key default uuidv7(),
  project_id     uuid not null references projects(id) on delete cascade,
  key            text not null check (key ~ '^[a-z0-9-]{2,30}$'),
  name           text not null,
  is_production  boolean not null default false,
  sort_order     int not null default 0,
  -- Bumped in the same transaction as every config change. The delivery cache is keyed by it,
  -- so a cache entry is never invalidated, only superseded.
  config_version bigint not null default 0,
  unique (project_id, key)
);

create table sdk_keys (
  id             uuid primary key default uuidv7(),
  environment_id uuid not null references environments(id) on delete cascade,
  kind           text not null check (kind in ('server', 'client')),
  key_hash       text not null unique, -- sha256 hex; the key itself is shown once and never stored
  key_prefix     text not null,        -- first characters, for recognising a key in the UI
  created_at     timestamptz not null default now(),
  revoked_at     timestamptz
);
create index sdk_keys_env_idx on sdk_keys (environment_id) where revoked_at is null;

create table flags (
  id          uuid primary key default uuidv7(),
  project_id  uuid not null references projects(id) on delete cascade,
  key         text not null check (key ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  name        text not null,
  description text not null default '',
  type        text not null check (type in ('boolean', 'string', 'number', 'json')),
  variations  jsonb not null check (jsonb_typeof(variations) = 'array' and jsonb_array_length(variations) >= 2),
  salt        text not null,
  client_visible boolean not null default false,
  expires_at  timestamptz, -- the worker turns the flag off everywhere at this time
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (project_id, key)
);
create trigger flags_updated_at before update on flags for each row execute function set_updated_at();
create index flags_expiry_idx on flags (expires_at) where expires_at is not null;

-- SDK code references flags by key; renaming one silently orphans every call site.
create function forbid_flag_key_update() returns trigger language plpgsql as $$
begin
  if new.key is distinct from old.key then
    raise exception 'flag key is immutable (% -> %)', old.key, new.key using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger flags_key_immutable before update on flags for each row execute function forbid_flag_key_update();

-- Every rollout in a config (fallthrough and each rule) must split exactly 100000 basis points.
create function config_weights_valid(cfg jsonb) returns boolean language sql immutable as $$
  select coalesce(bool_and(total = 100000), true) from (
    select (select coalesce(sum((w->>'weight')::int), 0) from jsonb_array_elements(r->'weights') w) as total
      from (
        select cfg->'fallthrough'->'rollout' as r where cfg->'fallthrough' ? 'rollout'
        union all
        select rule->'rollout' from jsonb_array_elements(coalesce(cfg->'rules', '[]'::jsonb)) rule where rule ? 'rollout'
      ) rollouts
  ) t
$$;

create table flag_configs (
  flag_id        uuid not null references flags(id) on delete cascade,
  environment_id uuid not null references environments(id) on delete cascade,
  version        int not null default 1,
  -- on, offVariation, individualTargets, rules, fallthrough (eval-core FlagConfig minus identity fields)
  config         jsonb not null check (config_weights_valid(config)),
  updated_at     timestamptz not null default now(),
  updated_by     uuid references users(id) on delete set null,
  primary key (flag_id, environment_id)
);
create trigger flag_configs_updated_at before update on flag_configs for each row execute function set_updated_at();
create index flag_configs_env_idx on flag_configs (environment_id);

create function forbid_version_regression() returns trigger language plpgsql as $$
begin
  if new.version <= old.version then
    raise exception 'flag config version must increase (% -> %)', old.version, new.version using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger flag_configs_version_up before update on flag_configs for each row execute function forbid_version_regression();

create table audit_log (
  id             bigint generated always as identity primary key,
  project_id     uuid not null references projects(id) on delete cascade,
  environment_id uuid references environments(id) on delete set null,
  flag_id        uuid references flags(id) on delete set null,
  actor_id       uuid references users(id) on delete set null,
  actor_label    text not null,          -- user name, or 'worker' for scheduled/expiry changes
  action         text not null,          -- flag.created, config.updated, flag.expired, schedule.applied, …
  reason         text,
  before         jsonb,
  after          jsonb,
  created_at     timestamptz not null default now()
);
create index audit_project_time_idx on audit_log (project_id, created_at desc);
create index audit_flag_time_idx on audit_log (flag_id, created_at desc);
create rule audit_no_update as on update to audit_log do instead nothing;
create rule audit_no_delete as on delete to audit_log do instead nothing;

create table scheduled_changes (
  id             uuid primary key default uuidv7(),
  flag_id        uuid not null references flags(id) on delete cascade,
  environment_id uuid not null references environments(id) on delete cascade,
  run_at         timestamptz not null,
  -- { "on": true } | { "on": false } | { "rolloutPercent": 25 }
  change         jsonb not null,
  status         text not null default 'pending' check (status in ('pending', 'applied', 'failed', 'cancelled')),
  created_by     uuid references users(id) on delete set null,
  created_at     timestamptz not null default now(),
  applied_at     timestamptz,
  error          text
);
create index scheduled_due_idx on scheduled_changes (run_at) where status = 'pending';
