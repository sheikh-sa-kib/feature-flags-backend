import dotenv from 'dotenv';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

dotenv.config({ path: resolve(dirname(fileURLToPath(import.meta.url)), '../../../.env') });

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().positive().default(4500),
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  SESSION_SECRET: z.string().min(32, 'SESSION_SECRET must be at least 32 characters'),
  // Secure cookies need HTTPS; set 'false' only for the plain-HTTP public-IP fallback
  COOKIE_SECURE: z.enum(['true', 'false']).optional(),
  WEB_ORIGIN: z.string().url().default('http://localhost:3000'),
  SSE_PING_INTERVAL_MS: z.coerce.number().int().positive().default(25_000),
  SSE_MAX_CONNECTIONS: z.coerce.number().int().positive().default(5_000),
  // 'true' runs the scheduler inside the API, for hosts that offer no separate worker
  RUN_SCHEDULER: z.enum(['true', 'false']).default('false'),
  SCHEDULE_TICK_MS: z.coerce.number().int().positive().default(15_000),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid environment:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}
export const config = parsed.data;
export const cookieSecure = config.COOKIE_SECURE ? config.COOKIE_SECURE === 'true' : config.NODE_ENV === 'production';
