import { createHash, randomBytes } from 'node:crypto';
import { hash, verify } from '@node-rs/argon2';
import { SignJWT, jwtVerify } from 'jose';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Config } from './config.js';
import { one, type Queryable } from './db.js';
import { forbidden, unauthorized } from './errors.js';
import { newId } from './ids.js';

export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
export const SESSION_TTL_DAYS = 30;
export const REFRESH_COOKIE = 'sm_refresh';

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  role: 'admin' | 'member';
  sessionId: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    user?: AuthUser;
  }
}

/* ---------- passwords ---------- */

export const hashPassword = (password: string) => hash(password); // argon2id defaults
export async function verifyPassword(stored: string, password: string): Promise<boolean> {
  try {
    return await verify(stored, password);
  } catch {
    return false;
  }
}

/** Hash of a password nobody knows, so unknown emails take as long as wrong passwords. */
let dummyHash: Promise<string> | null = null;
export const getDummyHash = () => (dummyHash ??= hashPassword(randomBytes(16).toString('hex')));

/* ---------- tokens ---------- */

export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
export const newRefreshToken = () => randomBytes(32).toString('base64url');

export async function signAccessToken(config: Config, userId: string, sessionId: string): Promise<string> {
  return new SignJWT({ sid: sessionId })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(userId)
    .setIssuedAt()
    .setExpirationTime(`${ACCESS_TOKEN_TTL_SECONDS}s`)
    .sign(config.sessionSecret);
}

async function readAccessToken(config: Config, token: string): Promise<{ userId: string; sessionId: string } | null> {
  try {
    const { payload } = await jwtVerify(token, config.sessionSecret, { algorithms: ['HS256'] });
    if (typeof payload.sub !== 'string' || typeof payload.sid !== 'string') return null;
    return { userId: payload.sub, sessionId: payload.sid };
  } catch {
    return null;
  }
}

/* ---------- sessions ---------- */

export async function createSession(
  db: Queryable,
  userId: string,
  platform: string,
): Promise<{ sessionId: string; refreshToken: string }> {
  const deviceId = newId();
  await db.query(
    `INSERT INTO devices (id, user_id, platform, created_by, updated_by) VALUES ($1, $2, $3, $2, $2)`,
    [deviceId, userId, platform.slice(0, 200)],
  );
  const sessionId = newId();
  const refreshToken = newRefreshToken();
  await db.query(
    `INSERT INTO sessions (id, user_id, device_id, refresh_token_hash, expires_at, created_by, updated_by)
     VALUES ($1, $2, $3, $4, now() + make_interval(days => $5), $2, $2)`,
    [sessionId, userId, deviceId, sha256(refreshToken), SESSION_TTL_DAYS],
  );
  return { sessionId, refreshToken };
}

/** Swaps a valid refresh token for a new one. Returns null when the token is unknown or expired. */
export async function rotateSession(
  db: Queryable,
  refreshToken: string,
): Promise<{ sessionId: string; userId: string; refreshToken: string } | null> {
  const next = newRefreshToken();
  const row = await one<{ id: string; user_id: string; device_id: string }>(
    db,
    `UPDATE sessions
        SET refresh_token_hash = $2, updated_at = now(), updated_by = user_id,
            expires_at = now() + make_interval(days => $3)
      WHERE refresh_token_hash = $1 AND deleted_at IS NULL AND expires_at > now()
      RETURNING id, user_id, device_id`,
    [sha256(refreshToken), sha256(next), SESSION_TTL_DAYS],
  );
  if (!row) return null;
  await db.query(`UPDATE devices SET last_seen_at = now() WHERE id = $1`, [row.device_id]);
  return { sessionId: row.id, userId: row.user_id, refreshToken: next };
}

export async function endSession(db: Queryable, sessionId: string, actorId: string): Promise<void> {
  await db.query(
    `UPDATE sessions SET deleted_at = now(), deleted_by = $2 WHERE id = $1 AND deleted_at IS NULL`,
    [sessionId, actorId],
  );
}

export async function endAllSessions(db: Queryable, userId: string, actorId: string): Promise<void> {
  await db.query(
    `UPDATE sessions SET deleted_at = now(), deleted_by = $2 WHERE user_id = $1 AND deleted_at IS NULL`,
    [userId, actorId],
  );
}

/* ---------- request guards ---------- */

/**
 * Resolves an access token to an active user with a live session.
 * Returns 'expired' for a bad or old token and null when the sign-in has ended.
 */
export async function authenticateToken(
  config: Config,
  db: Queryable,
  token: string,
): Promise<AuthUser | 'expired' | null> {
  const claims = await readAccessToken(config, token);
  if (!claims) return 'expired';
  const user = await one<Omit<AuthUser, 'sessionId'>>(
    db,
    `SELECT u.id, u.name, u.email, u.role
       FROM users u
       JOIN sessions s ON s.user_id = u.id AND s.id = $2 AND s.deleted_at IS NULL
      WHERE u.id = $1 AND u.deleted_at IS NULL AND u.disabled_at IS NULL`,
    [claims.userId, claims.sessionId],
  );
  return user ? { ...user, sessionId: claims.sessionId } : null;
}

export const bearerToken = (req: FastifyRequest): string | null => {
  const header = req.headers.authorization;
  return header?.startsWith('Bearer ') ? header.slice(7) : null;
};

export function makeGuards(config: Config, db: Queryable) {
  async function requireUser(req: FastifyRequest, _reply: FastifyReply): Promise<void> {
    const token = bearerToken(req);
    if (!token) throw unauthorized();
    const user = await authenticateToken(config, db, token);
    if (user === 'expired') throw unauthorized('Your sign-in has expired');
    if (!user) throw unauthorized('Your sign-in has ended');
    req.user = user;
  }

  async function requireAdmin(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    await requireUser(req, reply);
    if (req.user?.role !== 'admin') throw forbidden('Only admins can do this');
  }

  return { requireUser, requireAdmin };
}

export function currentUser(req: FastifyRequest): AuthUser {
  if (!req.user) throw unauthorized();
  return req.user;
}
