import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { GroupBody, GroupMembersBody, type DirectoryEntry, type Group } from '@sangamark/shared';
import { currentUser } from '../auth.js';
import { audit } from '../audit.js';
import { many, one, tx, type Queryable } from '../db.js';
import { conflict, notFound } from '../errors.js';
import { newId } from '../ids.js';
import { ref } from '../rows.js';
import type { RouteDeps } from './types.js';

const IdParams = z.object({ id: z.uuid() });

interface GroupRow {
  id: string;
  name: string;
  description: string;
  created_at: Date;
  created_by: string | null;
  created_by_name: string | null;
  updated_at: Date;
  updated_by: string | null;
  updated_by_name: string | null;
}

async function loadGroups(db: Queryable, id?: string): Promise<Group[]> {
  const groups = await many<GroupRow>(
    db,
    `SELECT g.id, g.name, g.description, g.created_at, g.created_by, cb.name AS created_by_name,
            g.updated_at, g.updated_by, ub.name AS updated_by_name
       FROM groups g
       LEFT JOIN users cb ON cb.id = g.created_by
       LEFT JOIN users ub ON ub.id = g.updated_by
      WHERE g.deleted_at IS NULL AND ($1::uuid IS NULL OR g.id = $1)
      ORDER BY lower(g.name)`,
    [id ?? null],
  );
  const members = await many<{ group_id: string; id: string; name: string; email: string }>(
    db,
    `SELECT gm.group_id, u.id, u.name, u.email
       FROM group_members gm JOIN users u ON u.id = gm.user_id
      WHERE gm.deleted_at IS NULL AND u.deleted_at IS NULL AND gm.group_id = ANY($1::uuid[])
      ORDER BY lower(u.name)`,
    [groups.map((g) => g.id)],
  );
  return groups.map((g) => ({
    id: g.id,
    name: g.name,
    description: g.description,
    members: members.filter((m) => m.group_id === g.id).map(({ id, name, email }) => ({ id, name, email })),
    createdAt: g.created_at.toISOString(),
    createdBy: ref(g.created_by, g.created_by_name),
    updatedAt: g.updated_at.toISOString(),
    updatedBy: ref(g.updated_by, g.updated_by_name),
  }));
}

export async function groupRoutes(app: FastifyInstance, { db, guards, bus, collab }: RouteDeps) {
  const admin = { preHandler: guards.requireAdmin };

  /** People and groups anyone can share with. */
  app.get('/api/directory', { preHandler: guards.requireUser }, async (): Promise<DirectoryEntry> => {
    const users = await many<{ id: string; name: string; email: string }>(
      db,
      `SELECT id, name, email FROM users WHERE deleted_at IS NULL AND disabled_at IS NULL ORDER BY lower(name)`,
    );
    const groups = await many<{ id: string; name: string; member_count: string }>(
      db,
      `SELECT g.id, g.name,
              (SELECT count(*) FROM group_members gm JOIN users u ON u.id = gm.user_id
                WHERE gm.group_id = g.id AND gm.deleted_at IS NULL AND u.deleted_at IS NULL) AS member_count
         FROM groups g WHERE g.deleted_at IS NULL ORDER BY lower(g.name)`,
    );
    return { users, groups: groups.map((g) => ({ id: g.id, name: g.name, memberCount: Number(g.member_count) })) };
  });

  app.get('/api/groups', admin, async () => loadGroups(db));

  app.post('/api/groups', admin, async (req) => {
    const me = currentUser(req);
    const body = GroupBody.parse(req.body);
    const taken = await one(db, `SELECT 1 FROM groups WHERE lower(name) = lower($1) AND deleted_at IS NULL`, [body.name]);
    if (taken) throw conflict('A group with this name already exists', 'name_taken');
    const id = newId();
    await tx(db, async (c) => {
      await c.query(
        `INSERT INTO groups (id, name, description, created_by, updated_by) VALUES ($1, $2, $3, $4, $4)`,
        [id, body.name, body.description ?? '', me.id],
      );
      await audit(c, { action: 'group.created', actorId: me.id, targetType: 'group', targetId: id, ip: req.ip, details: { name: body.name } });
    });
    return (await loadGroups(db, id))[0];
  });

  app.patch('/api/groups/:id', admin, async (req) => {
    const me = currentUser(req);
    const { id } = IdParams.parse(req.params);
    const body = GroupBody.partial().parse(req.body);
    if (body.name) {
      const taken = await one(
        db,
        `SELECT 1 FROM groups WHERE lower(name) = lower($1) AND deleted_at IS NULL AND id <> $2`,
        [body.name, id],
      );
      if (taken) throw conflict('A group with this name already exists', 'name_taken');
    }
    const res = await db.query(
      `UPDATE groups SET name = coalesce($2, name), description = coalesce($3, description),
              updated_at = now(), updated_by = $4
        WHERE id = $1 AND deleted_at IS NULL`,
      [id, body.name ?? null, body.description ?? null, me.id],
    );
    if (res.rowCount === 0) throw notFound('Group not found');
    return (await loadGroups(db, id))[0];
  });

  /** Sets the group's members to exactly this list. */
  app.put('/api/groups/:id/members', admin, async (req) => {
    const me = currentUser(req);
    const { id } = IdParams.parse(req.params);
    const { userIds } = GroupMembersBody.parse(req.body);
    const changed = await tx(db, async (c) => {
      const g = await one(c, `SELECT 1 FROM groups WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [id]);
      if (!g) throw notFound('Group not found');
      const current = new Set(
        (await many<{ user_id: string }>(c, `SELECT user_id FROM group_members WHERE group_id = $1 AND deleted_at IS NULL`, [id])).map(
          (r) => r.user_id,
        ),
      );
      const wanted = new Set(userIds);
      const removed = [...current].filter((u) => !wanted.has(u));
      const added = [...wanted].filter((u) => !current.has(u));
      if (removed.length) {
        await c.query(
          `UPDATE group_members SET deleted_at = now(), deleted_by = $3
            WHERE group_id = $1 AND user_id = ANY($2::uuid[]) AND deleted_at IS NULL`,
          [id, removed, me.id],
        );
      }
      for (const userId of added) {
        const live = await one(c, `SELECT 1 FROM users WHERE id = $1 AND deleted_at IS NULL`, [userId]);
        if (!live) continue;
        await c.query(
          `INSERT INTO group_members (id, group_id, user_id, created_by, updated_by) VALUES ($1, $2, $3, $4, $4)`,
          [newId(), id, userId, me.id],
        );
      }
      await c.query(`UPDATE groups SET updated_at = now(), updated_by = $2 WHERE id = $1`, [id, me.id]);
      await audit(c, { action: 'group.members_changed', actorId: me.id, targetType: 'group', targetId: id, ip: req.ip, details: { added, removed } });
      return [...added, ...removed];
    });
    for (const userId of changed) await collab.refreshUser(userId); // their access may have changed
    bus.publish({ type: 'tree' });
    return (await loadGroups(db, id))[0];
  });

  app.delete('/api/groups/:id', admin, async (req) => {
    const me = currentUser(req);
    const { id } = IdParams.parse(req.params);
    const members = await tx(db, async (c) => {
      const res = await c.query(`UPDATE groups SET deleted_at = now(), deleted_by = $2 WHERE id = $1 AND deleted_at IS NULL`, [id, me.id]);
      if (res.rowCount === 0) throw notFound('Group not found');
      await c.query(
        `UPDATE permissions SET deleted_at = now(), deleted_by = $2
          WHERE principal_type = 'group' AND principal_id = $1 AND deleted_at IS NULL`,
        [id, me.id],
      );
      await audit(c, { action: 'group.deleted', actorId: me.id, targetType: 'group', targetId: id, ip: req.ip });
      return many<{ user_id: string }>(c, `SELECT user_id FROM group_members WHERE group_id = $1 AND deleted_at IS NULL`, [id]);
    });
    for (const m of members) await collab.refreshUser(m.user_id);
    bus.publish({ type: 'tree' });
    return { ok: true };
  });
}
