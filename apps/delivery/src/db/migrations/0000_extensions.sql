-- Migration 0000: Extensions and shared helpers
--
-- citext: case-insensitive text for emails.
-- uuidv7() is NATIVE in PostgreSQL 18 (confirmed against the running image; no fallback
-- function needed) — time-ordered UUIDs so primary keys are roughly insertion-ordered without
-- leaking a sequential integer.
create extension if not exists citext;

-- Generic updated_at maintenance, reused by flags, flag_configs, and segments so "last changed"
-- can never drift from an application forgetting to set it by hand.
create or replace function set_updated_at() returns trigger
language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end $$;
