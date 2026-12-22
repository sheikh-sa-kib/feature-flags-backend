import crypto from 'node:crypto';
import { promisify } from 'node:util';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { config, cookieSecure } from './config.js';
import { pool } from './db.js';
import { HttpError, notFound } from './errors.js';

const scrypt = promisify(crypto.scrypt) as (
  pw: string,
  salt: Buffer,
  len: number,
  opts: crypto.ScryptOptions
) => Promise<Buffer>;
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

/** scrypt from the standard library: memory-hard, no native dependency. Stored as scrypt$salt$hash. */
export async function hashPassword(pw: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(pw, salt, 32, SCRYPT);
  return `scrypt$${salt.toString('base64url')}$${hash.toString('base64url')}`;
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [alg, salt, hash] = stored.split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64url');
  const got = await scrypt(pw, Buffer.from(salt, 'base64url'), expected.length, SCRYPT);
  return crypto.timingSafeEqual(got, expected);
}

export const COOKIE = 'sb_session';
const TTL_S = 7 * 24 * 3600;

/** Signed session token: base64url(json).hmac. Stateless, so logout just clears the cookie. */
export function signSession(userId: string): string {
  const body = Buffer.from(JSON.stringify({ uid: userId, exp: Math.floor(Date.now() / 1000) + TTL_S })).toString('base64url');
  const mac = crypto.createHmac('sha256', config.SESSION_SECRET).update(body).digest('base64url');
  return `${body}.${mac}`;
}

export function verifySession(token: string | undefined): string | null {
  if (!token) return null;
  const [body, mac] = token.split('.');
  if (!body || !mac) return null;
  const expected = crypto.createHmac('sha256', config.SESSION_SECRET).update(body).digest();
  const given = Buffer.from(mac, 'base64url');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  try {
    const { uid, exp } = JSON.parse(Buffer.from(body, 'base64url').toString()) as { uid: unknown; exp: number };
    return typeof uid === 'string' && exp > Date.now() / 1000 ? uid : null;
  } catch {
    return null;
  }
}

export function setSessionCookie(reply: FastifyReply, token: string | null): void {
  const parts = [`${COOKIE}=${token ?? ''}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${token ? TTL_S : 0}`];
  if (cookieSecure) parts.push('Secure');
  reply.header('set-cookie', parts.join('; '));
}

export function readCookie(req: FastifyRequest, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return undefined;
}

export interface User {
  id: string;
  email: string;
  name: string;
}

export async function requireUser(req: FastifyRequest): Promise<User> {
  const uid = verifySession(readCookie(req, COOKIE));
  if (!uid) throw new HttpError(401, 'UNAUTHENTICATED', 'Sign in first');
  const { rows } = await pool.query<User>('SELECT id, email, name FROM users WHERE id = $1', [uid]);
  if (!rows[0]) throw new HttpError(401, 'UNAUTHENTICATED', 'Sign in first');
  return rows[0];
}

export type Role = 'owner' | 'editor' | 'viewer';
const RANK: Record<Role, number> = { viewer: 1, editor: 2, owner: 3 };

/** Project by key if the user is a member with at least `min`. Non-members get 404 (no existence leak). */
export async function requireProject(user: User, projectKey: string, min: Role = 'viewer') {
  const { rows } = await pool.query<{ id: string; key: string; name: string; role: Role }>(
    `SELECT p.id, p.key, p.name, m.role FROM projects p
       JOIN project_members m ON m.project_id = p.id AND m.user_id = $2
      WHERE p.key = $1`,
    [projectKey, user.id]
  );
  const p = rows[0];
  if (!p) throw notFound('Project not found');
  if (RANK[p.role] < RANK[min]) throw new HttpError(403, 'FORBIDDEN', `Requires the ${min} role`);
  return p;
}

export const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

/** SDK keys are shown once; only their hash is stored. */
export function newSdkKey(kind: 'server' | 'client'): { key: string; hash: string; prefix: string } {
  const key = `sb_${kind === 'server' ? 'srv' : 'cli'}_${crypto.randomBytes(20).toString('base64url')}`;
  return { key, hash: sha256(key), prefix: key.slice(0, 12) };
}
