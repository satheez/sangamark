import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { CreateUserBody, UpdateUserBody } from '@sangamark/shared';
import { currentUser, endAllSessions, hashPassword } from '../auth.js';
import { audit } from '../audit.js';
import { many, one, tx } from '../db.js';
import { badRequest, conflict, notFound } from '../errors.js';
import { newId } from '../ids.js';
import { USER_SELECT, toUser, type UserRow } from '../rows.js';
import type { RouteDeps } from './types.js';

const IdParams = z.object({ id: z.uuid() });

export async function userRoutes(app: FastifyInstance, { db, guards, collab, bus }: RouteDeps) {
  const admin = { preHandler: guards.requireAdmin };

  /** Live users that the given change would leave as active admins. */
  async function activeAdminCount(exceptId: string): Promise<number> {
    const row = await one<{ n: string }>(
      db,
      `SELECT count(*) AS n FROM users
        WHERE role = 'admin' AND deleted_at IS NULL AND disabled_at IS NULL AND id <> $1`,
      [exceptId],
    );
    return Number(row?.n ?? 0);
  }

  app.get('/api/users', admin, async () => {
    const rows = await many<UserRow>(db, `${USER_SELECT} WHERE u.deleted_at IS NULL ORDER BY lower(u.name)`);
    return rows.map(toUser);
  });

  app.post('/api/users', admin, async (req) => {
    const me = currentUser(req);
    const body = CreateUserBody.parse(req.body);
    const taken = await one(db, `SELECT 1 FROM users WHERE lower(email) = $1 AND deleted_at IS NULL`, [body.email]);
    if (taken) throw conflict('Someone already uses this email', 'email_taken');
    const id = newId();
    const passwordHash = await hashPassword(body.password);
    await tx(db, async (c) => {
      await c.query(
        `INSERT INTO users (id, email, name, password_hash, role, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $6)`,
        [id, body.email, body.name, passwordHash, body.role, me.id],
      );
      await audit(c, { action: 'user.created', actorId: me.id, targetType: 'user', targetId: id, ip: req.ip, details: { role: body.role } });
    });
    const row = await one<UserRow>(db, `${USER_SELECT} WHERE u.id = $1`, [id]);
    return toUser(row!);
  });

  app.patch('/api/users/:id', admin, async (req) => {
    const me = currentUser(req);
    const { id } = IdParams.parse(req.params);
    const body = UpdateUserBody.parse(req.body);
    const target = await one<{ id: string }>(db, `SELECT id FROM users WHERE id = $1 AND deleted_at IS NULL`, [id]);
    if (!target) throw notFound('User not found');
    const losesAdmin = body.role === 'member' || body.disabled === true;
    if (losesAdmin && (await activeAdminCount(id)) === 0) {
      throw badRequest('The server needs at least one active admin', 'last_admin');
    }
    await tx(db, async (c) => {
      await c.query(
        `UPDATE users
            SET name = coalesce($2, name),
                role = coalesce($3, role),
                disabled_at = CASE WHEN $4::boolean IS NULL THEN disabled_at
                                   WHEN $4 THEN coalesce(disabled_at, now()) ELSE NULL END,
                totp_secret = CASE WHEN $6::boolean THEN NULL ELSE totp_secret END,
                totp_enabled_at = CASE WHEN $6::boolean THEN NULL ELSE totp_enabled_at END,
                updated_at = now(), updated_by = $5
          WHERE id = $1`,
        [id, body.name ?? null, body.role ?? null, body.disabled ?? null, me.id, body.resetTwoStep ?? false],
      );
      if (body.disabled) await endAllSessions(c, id, me.id);
      await audit(c, { action: 'user.updated', actorId: me.id, targetType: 'user', targetId: id, ip: req.ip, details: body });
    });
    if (body.disabled) collab.closeUser(id);
    const row = await one<UserRow>(db, `${USER_SELECT} WHERE u.id = $1`, [id]);
    return toUser(row!);
  });

  /**
   * Soft delete: the account stops working but its name stays on everything it created or edited.
   * Their files pass to `transferTo` (default: the admin removing them) so nothing is left without an owner.
   */
  app.delete('/api/users/:id', admin, async (req) => {
    const me = currentUser(req);
    const { id } = IdParams.parse(req.params);
    const { transferTo = me.id } = z.object({ transferTo: z.uuid().optional() }).parse(req.query);
    if (id === me.id) throw badRequest('You cannot remove your own account', 'self_delete');
    const target = await one<{ id: string }>(db, `SELECT id FROM users WHERE id = $1 AND deleted_at IS NULL`, [id]);
    if (!target) throw notFound('User not found');
    if ((await activeAdminCount(id)) === 0) throw badRequest('The server needs at least one active admin', 'last_admin');
    if (transferTo === id) throw badRequest('Choose someone else to receive their files', 'bad_transfer');
    const heir = await one(db, `SELECT 1 FROM users WHERE id = $1 AND deleted_at IS NULL AND disabled_at IS NULL`, [transferTo]);
    if (!heir) throw badRequest('The person receiving their files must be an active member', 'bad_transfer');
    await tx(db, async (c) => {
      await c.query(`UPDATE users SET deleted_at = now(), deleted_by = $2 WHERE id = $1`, [id, me.id]);
      await endAllSessions(c, id, me.id);
      const moved = await c.query(
        `UPDATE nodes SET owner_id = $2, updated_at = now(), updated_by = $3 WHERE owner_id = $1`,
        [id, transferTo, me.id],
      );
      await c.query(
        `UPDATE permissions SET deleted_at = now(), deleted_by = $2
          WHERE principal_type = 'user' AND principal_id = $1 AND deleted_at IS NULL`,
        [id, me.id],
      );
      await c.query(
        `UPDATE group_members SET deleted_at = now(), deleted_by = $2 WHERE user_id = $1 AND deleted_at IS NULL`,
        [id, me.id],
      );
      await audit(c, {
        action: 'user.deleted',
        actorId: me.id,
        targetType: 'user',
        targetId: id,
        ip: req.ip,
        details: { filesTransferredTo: transferTo, files: moved.rowCount },
      });
    });
    bus.publish({ type: 'tree' });
    collab.closeUser(id);
    return { ok: true };
  });
}
