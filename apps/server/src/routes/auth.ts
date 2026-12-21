import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { LoginBody, SetupBody, UpdateMeBody, type AuthResult } from '@sangamark/shared';
import {
  REFRESH_COOKIE,
  SESSION_TTL_DAYS,
  createSession,
  currentUser,
  endAllSessions,
  endSession,
  getDummyHash,
  hashPassword,
  rotateSession,
  signAccessToken,
  verifyPassword,
} from '../auth.js';
import { audit } from '../audit.js';
import { one, tx } from '../db.js';
import { badRequest, conflict, HttpError, unauthorized } from '../errors.js';
import { newTotpSecret, otpauthUrl, verifyTotp } from '../totp.js';
import { z } from 'zod';
import { newId } from '../ids.js';
import { USER_SELECT, toUser, type UserRow } from '../rows.js';
import type { RouteDeps } from './types.js';

export async function authRoutes(app: FastifyInstance, { db, config, guards, collab }: RouteDeps) {
  const secureCookie = config.publicUrl.startsWith('https://');
  const isDesktop = (req: FastifyRequest) => req.headers['x-sangamark-client'] === 'desktop';
  const platformOf = (req: FastifyRequest) =>
    `${isDesktop(req) ? 'desktop' : 'web'}: ${req.headers['user-agent'] ?? 'unknown'}`;

  function setRefreshCookie(reply: FastifyReply, token: string) {
    reply.setCookie(REFRESH_COOKIE, token, {
      httpOnly: true,
      sameSite: 'strict',
      secure: secureCookie,
      path: '/api/auth',
      maxAge: SESSION_TTL_DAYS * 24 * 60 * 60,
    });
  }

  async function issue(req: FastifyRequest, reply: FastifyReply, userId: string, sessionId: string, refreshToken: string) {
    const row = await one<UserRow>(db, `${USER_SELECT} WHERE u.id = $1`, [userId]);
    if (!row) throw unauthorized();
    const body: AuthResult & { refreshToken?: string } = {
      accessToken: await signAccessToken(config, userId, sessionId),
      user: toUser(row),
    };
    if (isDesktop(req)) body.refreshToken = refreshToken;
    else setRefreshCookie(reply, refreshToken);
    return body;
  }

  const authLimit = { config: { rateLimit: { max: config.authRateLimit, timeWindow: '1 minute' } } };

  /* First-run setup: creates the first admin while the server has no users. */
  app.get('/api/setup', async () => {
    const row = await one<{ n: string }>(db, `SELECT count(*) AS n FROM users`);
    return { needsSetup: Number(row?.n ?? 0) === 0 };
  });

  app.post('/api/setup', authLimit, async (req, reply) => {
    const body = SetupBody.parse(req.body);
    const passwordHash = await hashPassword(body.password);
    const created = await tx(db, async (c) => {
      await c.query('LOCK TABLE users IN EXCLUSIVE MODE');
      const existing = await one<{ n: string }>(c, `SELECT count(*) AS n FROM users`);
      if (Number(existing?.n ?? 0) > 0) throw conflict('This server is already set up', 'already_set_up');
      const id = newId();
      await c.query(
        `INSERT INTO users (id, email, name, password_hash, role, created_by, updated_by, last_login_at)
         VALUES ($1, $2, $3, $4, 'admin', $1, $1, now())`,
        [id, body.email, body.name, passwordHash],
      );
      const session = await createSession(c, id, platformOf(req));
      await audit(c, { action: 'setup.completed', actorId: id, targetType: 'user', targetId: id, ip: req.ip });
      return { id, ...session };
    });
    return issue(req, reply, created.id, created.sessionId, created.refreshToken);
  });

  app.post('/api/auth/login', authLimit, async (req, reply) => {
    const body = LoginBody.parse(req.body);
    // Five wrong tries for an email locks it for 15 minutes.
    const recent = await one<{ n: string }>(
      db,
      `SELECT count(*) AS n FROM audit_log
        WHERE action = 'auth.login_failed' AND details->>'email' = $1 AND created_at > now() - interval '15 minutes'`,
      [body.email],
    );
    if (Number(recent?.n ?? 0) >= 5) {
      throw new HttpError(429, 'locked', 'Too many failed sign-ins for this email. Try again in 15 minutes.');
    }
    const user = await one<{ id: string; password_hash: string; disabled_at: Date | null; totp_secret: string | null; totp_enabled_at: Date | null }>(
      db,
      `SELECT id, password_hash, disabled_at, totp_secret, totp_enabled_at FROM users WHERE lower(email) = $1 AND deleted_at IS NULL`,
      [body.email],
    );
    const ok = await verifyPassword(user?.password_hash ?? (await getDummyHash()), body.password);
    if (user && ok && !user.disabled_at && user.totp_enabled_at && user.totp_secret) {
      if (!body.code) throw new HttpError(401, 'code_required', 'Enter the 6-digit code from your authenticator app');
      if (!verifyTotp(user.totp_secret, body.code)) {
        await audit(db, { action: 'auth.login_failed', actorId: user.id, ip: req.ip, details: { email: body.email, reason: 'wrong_code' } });
        throw new HttpError(401, 'wrong_code', 'That code is not right. Check the time on your phone and try again.');
      }
    }
    if (!user || !ok || user.disabled_at) {
      await audit(db, {
        action: 'auth.login_failed',
        actorId: user?.id ?? null,
        ip: req.ip,
        details: { email: body.email, reason: !user ? 'unknown_email' : !ok ? 'wrong_password' : 'disabled' },
      });
      throw unauthorized('Email or password is incorrect');
    }
    const session = await tx(db, async (c) => {
      await c.query(`UPDATE users SET last_login_at = now() WHERE id = $1`, [user.id]);
      await audit(c, { action: 'auth.login', actorId: user.id, targetType: 'user', targetId: user.id, ip: req.ip });
      return createSession(c, user.id, platformOf(req));
    });
    return issue(req, reply, user.id, session.sessionId, session.refreshToken);
  });

  app.post('/api/auth/refresh', async (req, reply) => {
    const fromBody = (req.body as { refreshToken?: unknown } | undefined)?.refreshToken;
    const token = isDesktop(req) && typeof fromBody === 'string' ? fromBody : req.cookies[REFRESH_COOKIE];
    // No sign-in to resume: a normal answer, not an error, so the sign-in page loads quietly.
    if (!token) return reply.status(204).send();
    const rotated = await rotateSession(db, token);
    if (!rotated) {
      reply.clearCookie(REFRESH_COOKIE, { path: '/api/auth' });
      throw unauthorized('Your sign-in has ended');
    }
    const active = await one<{ id: string }>(
      db,
      `SELECT id FROM users WHERE id = $1 AND deleted_at IS NULL AND disabled_at IS NULL`,
      [rotated.userId],
    );
    if (!active) {
      await endSession(db, rotated.sessionId, rotated.userId);
      throw unauthorized('Your account is not active');
    }
    return issue(req, reply, rotated.userId, rotated.sessionId, rotated.refreshToken);
  });

  app.post('/api/auth/logout', { preHandler: guards.requireUser }, async (req, reply) => {
    const me = currentUser(req);
    await endSession(db, me.sessionId, me.id);
    reply.clearCookie(REFRESH_COOKIE, { path: '/api/auth' });
    return { ok: true };
  });

  app.get('/api/auth/me', { preHandler: guards.requireUser }, async (req) => {
    const row = await one<UserRow>(db, `${USER_SELECT} WHERE u.id = $1`, [currentUser(req).id]);
    if (!row) throw unauthorized();
    return toUser(row);
  });

  app.patch('/api/auth/me', { preHandler: guards.requireUser }, async (req) => {
    const me = currentUser(req);
    const body = UpdateMeBody.parse(req.body);
    if (body.newPassword) {
      const row = await one<{ password_hash: string }>(db, `SELECT password_hash FROM users WHERE id = $1`, [me.id]);
      if (!body.currentPassword || !row || !(await verifyPassword(row.password_hash, body.currentPassword))) {
        throw badRequest('Your current password is incorrect', 'wrong_password');
      }
      const newHash = await hashPassword(body.newPassword);
      await tx(db, async (c) => {
        await c.query(`UPDATE users SET password_hash = $2, updated_at = now(), updated_by = $1 WHERE id = $1`, [
          me.id,
          newHash,
        ]);
        // Sign out everywhere else.
        await c.query(
          `UPDATE sessions SET deleted_at = now(), deleted_by = $1
            WHERE user_id = $1 AND id <> $2 AND deleted_at IS NULL`,
          [me.id, me.sessionId],
        );
        await audit(c, { action: 'user.password_changed', actorId: me.id, targetType: 'user', targetId: me.id, ip: req.ip });
      });
    }
    if (body.name) {
      await db.query(`UPDATE users SET name = $2, updated_at = now(), updated_by = $1 WHERE id = $1`, [me.id, body.name]);
    }
    const row = await one<UserRow>(db, `${USER_SELECT} WHERE u.id = $1`, [me.id]);
    return toUser(row!);
  });

  /* Two-step sign-in with an authenticator app. */
  app.post('/api/auth/two-step/setup', { preHandler: guards.requireUser }, async (req) => {
    const me = currentUser(req);
    const secret = newTotpSecret();
    await db.query(`UPDATE users SET totp_secret = $2, totp_enabled_at = NULL WHERE id = $1`, [me.id, secret]);
    const issuer = new URL(config.publicUrl).hostname === 'localhost' ? 'Sangamark' : `Sangamark (${new URL(config.publicUrl).hostname})`;
    return { secret, url: otpauthUrl(secret, me.email, issuer) };
  });

  app.post('/api/auth/two-step/enable', { preHandler: guards.requireUser }, async (req) => {
    const me = currentUser(req);
    const { code } = z.object({ code: z.string().max(10) }).parse(req.body);
    const row = await one<{ totp_secret: string | null }>(db, `SELECT totp_secret FROM users WHERE id = $1`, [me.id]);
    if (!row?.totp_secret || !verifyTotp(row.totp_secret, code)) throw badRequest('That code is not right', 'wrong_code');
    await db.query(`UPDATE users SET totp_enabled_at = now(), updated_at = now(), updated_by = $1 WHERE id = $1`, [me.id]);
    await audit(db, { action: 'user.two_step_on', actorId: me.id, targetType: 'user', targetId: me.id, ip: req.ip });
    return { ok: true };
  });

  app.post('/api/auth/two-step/disable', { preHandler: guards.requireUser }, async (req) => {
    const me = currentUser(req);
    const { password } = z.object({ password: z.string().max(200) }).parse(req.body);
    const row = await one<{ password_hash: string }>(db, `SELECT password_hash FROM users WHERE id = $1`, [me.id]);
    if (!row || !(await verifyPassword(row.password_hash, password))) throw badRequest('Your password is incorrect', 'wrong_password');
    await db.query(`UPDATE users SET totp_secret = NULL, totp_enabled_at = NULL, updated_at = now(), updated_by = $1 WHERE id = $1`, [me.id]);
    await audit(db, { action: 'user.two_step_off', actorId: me.id, targetType: 'user', targetId: me.id, ip: req.ip });
    return { ok: true };
  });

  app.post('/api/auth/logout-everywhere', { preHandler: guards.requireUser }, async (req, reply) => {
    const me = currentUser(req);
    await endAllSessions(db, me.id, me.id);
    collab.closeUser(me.id);
    reply.clearCookie(REFRESH_COOKIE, { path: '/api/auth' });
    return { ok: true };
  });
}
