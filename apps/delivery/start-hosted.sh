#!/bin/sh
# Single-service hosting (no separate worker or release step): migrate, then serve with the scheduler inside.
set -eu
# node-postgres treats sslmode=require as verify-full; say so explicitly to silence its warning
DATABASE_URL=$(printf '%s' "$DATABASE_URL" | sed 's/sslmode=require/sslmode=verify-full/')
export DATABASE_URL RUN_SCHEDULER=true
node --import tsx src/db/migrate.ts up
exec node --import tsx src/server.ts
