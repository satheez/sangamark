import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  GrantBody,
  TransferOwnerBody,
  UpdateSharingBody,
  type Grant,
  type GrantRole,
  type Principal,
  type Sharing,
} from '@sangamark/shared';
import { RANK, rankOf, requireRank, subtreeIds } from '../access.js';
import { currentUser } from '../auth.js';
import { audit } from '../audit.js';
import { recordActivity } from '../history.js';
import { many, one, tx, type Queryable } from '../db.js';
import { badRequest, forbidden, notFound } from '../errors.js';
import { newId } from '../ids.js';
import { NODE_SELECT, ref, toNode, type NodeRow } from '../rows.js';
import type { RouteDeps } from './types.js';

const IdParams = z.object({ id: z.uuid() });
const GrantParams = z.object({ id: z.uuid(), grantId: z.uuid() });

interface GrantRow {
  id: string;
  node_id: string;
  node_title: string;
  principal_type: Principal['type'];
  principal_id: string | null;
  role: GrantRole;
  user_name: string | null;
  user_email: string | null;
  group_name: string | null;
  created_by: string | null;
  created_by_name: string | null;
  created_at: Date;
  depth: number;
}

export async function sharingRoutes(app: FastifyInstance, { db, guards, bus, collab, notifier }: RouteDeps) {
  const signedIn = { preHandler: guards.requireUser };

  /** Whether the user may change who can access this node. */
  async function canManage(c: Queryable, userId: string, node: NodeRow): Promise<boolean> {
    const rank = await rankOf(c, userId, node.id, true);
    if (rank === 0) throw notFound('This item no longer exists or is not shared with you');
    return rank >= RANK.owner || (rank >= RANK.editor && node.editors_can_share);
  }

  async function liveNode(c: Queryable, id: string): Promise<NodeRow> {
    const node = await one<NodeRow>(c, `${NODE_SELECT} WHERE n.id = $1 AND n.deleted_at IS NULL`, [id]);
    if (!node) throw notFound('This item no longer exists');
    return node;
  }

  /** After any change, open editors of the affected documents switch to their new access at once. */
  async function accessChanged(nodeId: string) {
    await collab.refreshDocuments(await subtreeIds(db, nodeId));
    bus.publish({ type: 'tree' });
  }

  app.get('/api/nodes/:id/sharing', signedIn, async (req): Promise<Sharing> => {
    const me = currentUser(req);
    const { id } = IdParams.parse(req.params);
    const node = await liveNode(db, id);
    const rank = await requireRank(db, me.id, id, RANK.viewer, { withLink: true });
    // Grants on this node and on its folders up to the nearest restricted one.
    const rows = await many<GrantRow>(
      db,
      `WITH RECURSIVE anc AS (
         SELECT id, parent_id, is_restricted, title, 0 AS depth FROM nodes WHERE id = $1
         UNION ALL
         SELECT n.id, n.parent_id, n.is_restricted, n.title, anc.depth + 1
           FROM nodes n JOIN anc ON n.id = anc.parent_id
          WHERE NOT anc.is_restricted
       )
       SELECT p.id, p.node_id, anc.title AS node_title, p.principal_type, p.principal_id, p.role,
              u.name AS user_name, u.email AS user_email, g.name AS group_name,
              p.created_by, cb.name AS created_by_name, p.created_at, anc.depth
         FROM permissions p
         JOIN anc ON anc.id = p.node_id
         LEFT JOIN users u ON p.principal_type = 'user' AND u.id = p.principal_id
         LEFT JOIN groups g ON p.principal_type = 'group' AND g.id = p.principal_id
         LEFT JOIN users cb ON cb.id = p.created_by
        WHERE p.deleted_at IS NULL
          AND (p.principal_type <> 'user' OR u.deleted_at IS NULL)
          AND (p.principal_type <> 'group' OR g.deleted_at IS NULL)
        ORDER BY anc.depth, p.created_at`,
      [id],
    );
    const owner = await one<{ id: string; name: string; email: string | null }>(
      db,
      `SELECT id, name, CASE WHEN deleted_at IS NULL THEN email END AS email FROM users WHERE id = $1`,
      [node.owner_id],
    );

    const grants: Grant[] = rows
      .filter((r) => r.principal_type !== 'link')
      .map((r) => ({
        id: r.id,
        principal: {
          type: r.principal_type,
          id: r.principal_id,
          name:
            r.principal_type === 'user'
              ? (r.user_name ?? 'Removed user')
              : r.principal_type === 'group'
                ? (r.group_name ?? 'Removed group')
                : 'Everyone on this server',
          ...(r.user_email ? { email: r.user_email } : {}),
        },
        role: r.role,
        inheritedFrom: r.depth > 0 ? { id: r.node_id, title: r.node_title } : null,
        grantedBy: ref(r.created_by, r.created_by_name),
        grantedAt: r.created_at.toISOString(),
      }));
    const link = rows.find((r) => r.principal_type === 'link' && r.depth === 0);

    return {
      node: toNode(node, rank),
      owner: { id: node.owner_id, name: owner?.name ?? 'Removed user', email: owner?.email ?? null },
      grants,
      linkRole: link?.role ?? null,
      isRestricted: node.is_restricted,
      editorsCanShare: node.editors_can_share,
      canManage: await canManage(db, me.id, node),
    };
  });

  /** Adds a person, group or everyone, or changes their role. */
  app.put('/api/nodes/:id/sharing/grants', signedIn, async (req) => {
    const me = currentUser(req);
    const { id } = IdParams.parse(req.params);
    const body = GrantBody.parse(req.body);
    const principalId = body.principalType === 'everyone' ? null : body.principalId;
    const isNew = await tx(db, async (c) => {
      const node = await liveNode(c, id);
      if (!(await canManage(c, me.id, node))) throw forbidden('You cannot change who has access to this');
      if (body.principalType === 'user') {
        const u = await one(c, `SELECT 1 FROM users WHERE id = $1 AND deleted_at IS NULL`, [principalId]);
        if (!u) throw notFound('That person is not a member of this server');
        if (principalId === node.owner_id) throw badRequest('This person already owns it', 'is_owner');
      }
      if (body.principalType === 'group') {
        const g = await one(c, `SELECT 1 FROM groups WHERE id = $1 AND deleted_at IS NULL`, [principalId]);
        if (!g) throw notFound('That group no longer exists');
      }
      const existing = await one<{ id: string; role: string }>(
        c,
        `SELECT id, role FROM permissions
          WHERE node_id = $1 AND principal_type = $2 AND principal_id IS NOT DISTINCT FROM $3 AND deleted_at IS NULL
          FOR UPDATE`,
        [id, body.principalType, principalId],
      );
      if (existing) {
        await c.query(`UPDATE permissions SET role = $2, updated_at = now(), updated_by = $3 WHERE id = $1`, [
          existing.id,
          body.role,
          me.id,
        ]);
      } else {
        await c.query(
          `INSERT INTO permissions (id, node_id, principal_type, principal_id, role, created_by, updated_by)
           VALUES ($1, $2, $3, $4, $5, $6, $6)`,
          [newId(), id, body.principalType, principalId, body.role, me.id],
        );
      }
      const who =
        body.principalType === 'everyone'
          ? 'Everyone on this server'
          : body.principalType === 'user'
            ? ((await one<{ name: string }>(c, `SELECT name FROM users WHERE id = $1`, [principalId]))?.name ?? 'someone')
            : ((await one<{ name: string }>(c, `SELECT name FROM groups WHERE id = $1`, [principalId]))?.name ?? 'a group');
      await recordActivity(c, id, me.id, existing ? 'role_changed' : 'shared', {
        with: who,
        role: body.role,
        ...(existing ? { from: existing.role } : {}),
      });
      await audit(c, {
        action: existing ? 'sharing.role_changed' : 'sharing.granted',
        actorId: me.id,
        targetType: node.type,
        targetId: id,
        ip: req.ip,
        details: { principalType: body.principalType, principalId, role: body.role, previous: existing?.role ?? null },
      });
      return !existing;
    });
    await accessChanged(id);
    // Tell the people it was shared with (not "everyone": that would mail the whole server).
    if (isNew && body.principalType !== 'everyone') {
      const userIds =
        body.principalType === 'user'
          ? [principalId!]
          : (
              await many<{ user_id: string }>(
                db,
                `SELECT user_id FROM group_members WHERE group_id = $1 AND deleted_at IS NULL`,
                [principalId],
              )
            ).map((r) => r.user_id);
      await notifier.notify({ type: 'shared', userIds, nodeId: id, actorId: me.id, data: { role: body.role } });
    }
    return { ok: true };
  });

  app.delete('/api/nodes/:id/sharing/grants/:grantId', signedIn, async (req) => {
    const me = currentUser(req);
    const { id, grantId } = GrantParams.parse(req.params);
    await tx(db, async (c) => {
      const node = await liveNode(c, id);
      const grant = await one<{ principal_type: string; principal_id: string | null; role: string }>(
        c,
        `SELECT principal_type, principal_id, role FROM permissions WHERE id = $1 AND node_id = $2 AND deleted_at IS NULL`,
        [grantId, id],
      );
      if (!grant) throw notFound('That access was already removed, or is set on a folder above');
      // People may always remove their own access.
      const self = grant.principal_type === 'user' && grant.principal_id === me.id;
      if (!self && !(await canManage(c, me.id, node))) throw forbidden('You cannot change who has access to this');
      await c.query(`UPDATE permissions SET deleted_at = now(), deleted_by = $2 WHERE id = $1`, [grantId, me.id]);
      const who =
        grant.principal_type === 'everyone'
          ? 'Everyone on this server'
          : grant.principal_type === 'user'
            ? ((await one<{ name: string }>(c, `SELECT name FROM users WHERE id = $1`, [grant.principal_id]))?.name ?? 'someone')
            : ((await one<{ name: string }>(c, `SELECT name FROM groups WHERE id = $1`, [grant.principal_id]))?.name ?? 'a group');
      await recordActivity(c, id, me.id, 'unshared', { with: who });
      await audit(c, {
        action: 'sharing.revoked',
        actorId: me.id,
        targetType: node.type,
        targetId: id,
        ip: req.ip,
        details: { principalType: grant.principal_type, principalId: grant.principal_id, role: grant.role },
      });
    });
    await accessChanged(id);
    return { ok: true };
  });

  /** Link access, restricted folders and whether editors may share. */
  app.patch('/api/nodes/:id/sharing', signedIn, async (req) => {
    const me = currentUser(req);
    const { id } = IdParams.parse(req.params);
    const body = UpdateSharingBody.parse(req.body);
    await tx(db, async (c) => {
      const node = await liveNode(c, id);
      const rank = await rankOf(c, me.id, id);
      if (!(await canManage(c, me.id, node))) throw forbidden('You cannot change who has access to this');
      const ownerOnly = body.isRestricted !== undefined || body.editorsCanShare !== undefined;
      if (ownerOnly && rank < RANK.owner) throw forbidden('Only the owner can change this setting');

      if (body.linkRole !== undefined) {
        await c.query(
          `UPDATE permissions SET deleted_at = now(), deleted_by = $2
            WHERE node_id = $1 AND principal_type = 'link' AND deleted_at IS NULL`,
          [id, me.id],
        );
        if (body.linkRole) {
          await c.query(
            `INSERT INTO permissions (id, node_id, principal_type, principal_id, role, created_by, updated_by)
             VALUES ($1, $2, 'link', NULL, $3, $4, $4)`,
            [newId(), id, body.linkRole, me.id],
          );
        }
      }
      if (body.isRestricted !== undefined) {
        if (node.type !== 'folder') throw badRequest('Only folders can be restricted', 'not_a_folder');
        await c.query(`UPDATE nodes SET is_restricted = $2, updated_at = now(), updated_by = $3 WHERE id = $1`, [
          id,
          body.isRestricted,
          me.id,
        ]);
      }
      if (body.editorsCanShare !== undefined) {
        await c.query(`UPDATE nodes SET editors_can_share = $2, updated_at = now(), updated_by = $3 WHERE id = $1`, [
          id,
          body.editorsCanShare,
          me.id,
        ]);
      }
      if (body.linkRole !== undefined) await recordActivity(c, id, me.id, 'link_changed', { role: body.linkRole });
      if (body.isRestricted !== undefined) await recordActivity(c, id, me.id, 'restricted', { on: body.isRestricted });
      await audit(c, { action: 'sharing.settings_changed', actorId: me.id, targetType: node.type, targetId: id, ip: req.ip, details: body });
    });
    await accessChanged(id);
    return { ok: true };
  });

  /** Hands ownership to someone else; the previous owner keeps edit access. Owner or admin only. */
  app.post('/api/nodes/:id/owner', signedIn, async (req) => {
    const me = currentUser(req);
    const { id } = IdParams.parse(req.params);
    const { userId } = TransferOwnerBody.parse(req.body);
    await tx(db, async (c) => {
      const node = await liveNode(c, id);
      const rank = await rankOf(c, me.id, id);
      if (rank === 0 && me.role !== 'admin') throw notFound('This item no longer exists or is not shared with you');
      if (rank < RANK.owner && me.role !== 'admin') throw forbidden('Only the owner can transfer ownership');
      const target = await one(c, `SELECT 1 FROM users WHERE id = $1 AND deleted_at IS NULL AND disabled_at IS NULL`, [userId]);
      if (!target) throw notFound('That person is not an active member');
      if (userId === node.owner_id) return;
      await c.query(`UPDATE nodes SET owner_id = $2, updated_at = now(), updated_by = $3 WHERE id = $1`, [id, userId, me.id]);
      // The new owner no longer needs a separate grant; the old owner keeps editing.
      await c.query(
        `UPDATE permissions SET deleted_at = now(), deleted_by = $3
          WHERE node_id = $1 AND principal_type = 'user' AND principal_id = $2 AND deleted_at IS NULL`,
        [id, userId, me.id],
      );
      const prevOwnerLive = await one(c, `SELECT 1 FROM users WHERE id = $1 AND deleted_at IS NULL`, [node.owner_id]);
      if (prevOwnerLive) {
        await c.query(
          `INSERT INTO permissions (id, node_id, principal_type, principal_id, role, created_by, updated_by)
           VALUES ($1, $2, 'user', $3, 'editor', $4, $4)
           ON CONFLICT DO NOTHING`,
          [newId(), id, node.owner_id, me.id],
        );
      }
      const newOwner = await one<{ name: string }>(c, `SELECT name FROM users WHERE id = $1`, [userId]);
      await recordActivity(c, id, me.id, 'owner_changed', { to: newOwner?.name ?? 'someone' });
      await audit(c, {
        action: 'sharing.owner_changed',
        actorId: me.id,
        targetType: node.type,
        targetId: id,
        ip: req.ip,
        details: { from: node.owner_id, to: userId },
      });
    });
    await accessChanged(id);
    return { ok: true };
  });
}
