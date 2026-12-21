import type { FastifyInstance } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { generateKeyBetween } from 'fractional-indexing';
import { CreateNodeBody, MoveNodeBody, RenameNodeBody } from '@sangamark/shared';
import { RANK, rankOf, requireRank, visibleRanks } from '../access.js';
import { currentUser } from '../auth.js';
import { audit } from '../audit.js';
import { recordActivity } from '../history.js';
import { many, one, tx, type Queryable } from '../db.js';
import { badRequest, conflict, forbidden, notFound } from '../errors.js';
import { newId } from '../ids.js';
import { NODE_SELECT, toNode, toTrashItem, type NodeRow } from '../rows.js';
import type { RouteDeps } from './types.js';

const IdParams = z.object({ id: z.uuid() });

/** Serialises structural changes (create, move, delete, restore) so the tree never gets a cycle or duplicate position. */
const TREE_LOCK = 727402;
const lockTree = (c: PoolClient) => c.query('SELECT pg_advisory_xact_lock($1)', [TREE_LOCK]);

async function getLiveNode(db: Queryable, id: string): Promise<NodeRow> {
  const row = await one<NodeRow>(db, `${NODE_SELECT} WHERE n.id = $1 AND n.deleted_at IS NULL`, [id]);
  if (!row) throw notFound('This item no longer exists');
  return row;
}

/** The target folder must exist, be a folder, and the user must be able to edit inside it. */
async function assertWritableFolder(db: Queryable, userId: string, parentId: string | null): Promise<void> {
  if (parentId === null) return; // your own top level
  const parent = await one<{ type: string }>(db, `SELECT type FROM nodes WHERE id = $1 AND deleted_at IS NULL`, [parentId]);
  if (!parent) throw notFound('That folder no longer exists');
  if (parent.type !== 'folder') throw badRequest('Items can only go inside folders', 'not_a_folder');
  await requireRank(db, userId, parentId, RANK.editor, { message: 'You can only view that folder, not add to it' });
}

/**
 * Fractional-index key for slot `index` among a parent's live children, skipping `excludeId`.
 * At the top level the siblings are the owner's own top-level items ("My documents").
 */
async function positionAt(
  db: Queryable,
  parentId: string | null,
  index: number | undefined,
  excludeId: string | undefined,
  ownerId: string,
) {
  const siblings = await many<{ position: string }>(
    db,
    `SELECT position FROM nodes
      WHERE parent_id IS NOT DISTINCT FROM $1 AND deleted_at IS NULL AND ($2::uuid IS NULL OR id <> $2)
        AND ($1::uuid IS NOT NULL OR owner_id = $3)
      ORDER BY position`,
    [parentId, excludeId ?? null, ownerId],
  );
  const i = index === undefined ? siblings.length : Math.min(index, siblings.length);
  return generateKeyBetween(siblings[i - 1]?.position ?? null, siblings[i]?.position ?? null);
}

export async function nodeRoutes(app: FastifyInstance, { db, guards, bus, collab }: RouteDeps) {
  const signedIn = { preHandler: guards.requireUser };
  const treeChanged = () => bus.publish({ type: 'tree' });

  async function nodeFor(userId: string, id: string, withLink = false) {
    const row = await getLiveNode(db, id);
    const rank = await rankOf(db, userId, id, withLink);
    if (rank === 0) throw notFound('This item no longer exists or is not shared with you');
    return toNode(row, rank);
  }

  async function childDocIds(id: string): Promise<string[]> {
    const rows = await many<{ id: string }>(
      db,
      `WITH RECURSIVE sub AS (
         SELECT id, type FROM nodes WHERE parent_id = $1
         UNION ALL
         SELECT n.id, n.type FROM nodes n JOIN sub ON n.parent_id = sub.id
       ) SELECT id FROM sub WHERE type = 'doc'`,
      [id],
    );
    return rows.map((r) => r.id);
  }

  /**
   * Everything the user can see, as a flat list. An item whose folder they
   * cannot see is listed with parentId null, at the top of their tree.
   */
  app.get('/api/nodes', signedIn, async (req) => {
    const me = currentUser(req);
    const ranks = await visibleRanks(db, me.id);
    if (ranks.size === 0) return [];
    const rows = await many<NodeRow>(
      db,
      `${NODE_SELECT} WHERE n.id = ANY($1::uuid[]) ORDER BY n.parent_id NULLS FIRST, n.position`,
      [[...ranks.keys()]],
    );
    return rows.map((r) => {
      const node = toNode(r, ranks.get(r.id) ?? 0);
      if (node.parentId && !ranks.has(node.parentId)) node.parentId = null;
      return node;
    });
  });

  /** One item, including items reached through "anyone with the link". */
  app.get('/api/nodes/:id', signedIn, async (req) => {
    const { id } = IdParams.parse(req.params);
    return nodeFor(currentUser(req).id, id, true);
  });

  app.post('/api/nodes', signedIn, async (req) => {
    const me = currentUser(req);
    const body = CreateNodeBody.parse(req.body);
    const id = body.id ?? newId();
    if (body.id) {
      const existing = await one<{ owner_id: string; deleted_at: Date | null }>(db, `SELECT owner_id, deleted_at FROM nodes WHERE id = $1`, [id]);
      if (existing && existing.owner_id !== me.id) throw conflict('That id is already in use', 'id_taken');
      if (existing && !existing.deleted_at) return nodeFor(me.id, id); // a repeated offline create
      if (existing) throw conflict('That item was deleted', 'deleted');
    }
    await tx(db, async (c) => {
      await lockTree(c);
      await assertWritableFolder(c, me.id, body.parentId);
      const position = await positionAt(c, body.parentId, body.index, undefined, me.id);
      await c.query(
        `INSERT INTO nodes (id, parent_id, type, title, position, owner_id, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $6, $6)`,
        [id, body.parentId, body.type, body.title, position, me.id],
      );
      await recordActivity(c, id, me.id, 'created', { title: body.title });
      if (body.parentId) await recordActivity(c, body.parentId, me.id, 'item_added', { id, title: body.title, type: body.type });
    });
    treeChanged();
    return nodeFor(me.id, id);
  });

  app.patch('/api/nodes/:id', signedIn, async (req) => {
    const me = currentUser(req);
    const { id } = IdParams.parse(req.params);
    const body = RenameNodeBody.parse(req.body);
    const before = await getLiveNode(db, id);
    await requireRank(db, me.id, id, RANK.editor, { withLink: true, message: 'Only editors can rename this' });
    await db.query(`UPDATE nodes SET title = $2, updated_at = now(), updated_by = $3 WHERE id = $1`, [id, body.title, me.id]);
    if (before.title !== body.title) await recordActivity(db, id, me.id, 'renamed', { from: before.title, to: body.title });
    treeChanged();
    return nodeFor(me.id, id, true);
  });

  app.post('/api/nodes/:id/move', signedIn, async (req) => {
    const me = currentUser(req);
    const { id } = IdParams.parse(req.params);
    const body = MoveNodeBody.parse(req.body);
    await tx(db, async (c) => {
      await lockTree(c);
      const node = await getLiveNode(c, id);
      const rank = await requireRank(c, me.id, id, RANK.editor, { message: 'Only editors can move this' });
      if (body.parentId === id) throw badRequest('A folder cannot go inside itself', 'cycle');
      // Taking something out of a folder needs edit rights on that folder too.
      if (node.parent_id && node.parent_id !== body.parentId) {
        const fromRank = await rankOf(c, me.id, node.parent_id);
        if (fromRank < RANK.editor) {
          throw forbidden('You can only view the folder this is in, so you cannot move it out');
        }
      }
      if (body.parentId === null && node.parent_id !== null && rank < RANK.owner) {
        throw forbidden('Only the owner can move this to the top level');
      }
      await assertWritableFolder(c, me.id, body.parentId);
      if (body.parentId) {
        const cycle = await one(
          c,
          `WITH RECURSIVE anc AS (
             SELECT id, parent_id FROM nodes WHERE id = $1
             UNION ALL
             SELECT n.id, n.parent_id FROM nodes n JOIN anc ON n.id = anc.parent_id
           ) SELECT 1 FROM anc WHERE id = $2`,
          [body.parentId, id],
        );
        if (cycle) throw badRequest('A folder cannot go inside one of its own folders', 'cycle');
      }
      const position = await positionAt(c, body.parentId, body.index, id, node.owner_id);
      await c.query(
        `UPDATE nodes SET parent_id = $2, position = $3, updated_at = now(), updated_by = $4 WHERE id = $1`,
        [id, body.parentId, position, me.id],
      );
      if (node.parent_id !== body.parentId) {
        const title = async (fid: string | null) =>
          fid ? ((await one<{ title: string }>(c, `SELECT title FROM nodes WHERE id = $1`, [fid]))?.title ?? null) : null;
        await recordActivity(c, id, me.id, 'moved', {
          from: node.parent_id ? { id: node.parent_id, title: await title(node.parent_id) } : null,
          to: body.parentId ? { id: body.parentId, title: await title(body.parentId) } : null,
        });
      }
    });
    // Access may differ in the new folder.
    await collab.refreshDocuments([id, ...(await childDocIds(id))]);
    treeChanged();
    return nodeFor(me.id, id);
  });

  /** Soft delete: the item and everything inside it go to Trash together. */
  app.delete('/api/nodes/:id', signedIn, async (req) => {
    const me = currentUser(req);
    const { id } = IdParams.parse(req.params);
    const removed = await tx(db, async (c) => {
      await lockTree(c);
      const node = await getLiveNode(c, id);
      await requireRank(c, me.id, id, RANK.editor, { withLink: true, message: 'Only editors can move this to Trash' });
      const res = await c.query<{ id: string }>(
        `WITH RECURSIVE sub AS (
           SELECT id FROM nodes WHERE id = $1 AND deleted_at IS NULL
           UNION ALL
           SELECT n.id FROM nodes n JOIN sub ON n.parent_id = sub.id WHERE n.deleted_at IS NULL
         )
         UPDATE nodes SET deleted_at = now(), deleted_by = $2 WHERE id IN (SELECT id FROM sub)
         RETURNING id`,
        [id, me.id],
      );
      await recordActivity(c, id, me.id, 'trashed', { items: res.rowCount });
      if (node.parent_id) await recordActivity(c, node.parent_id, me.id, 'item_trashed', { id, title: node.title, type: node.type });
      await audit(c, {
        action: 'node.trashed',
        actorId: me.id,
        targetType: node.type,
        targetId: id,
        ip: req.ip,
        details: { title: node.title, items: res.rowCount },
      });
      return res.rows.map((r) => r.id);
    });
    collab.closeDocuments(removed); // open editors of trashed documents close
    treeChanged();
    return { ok: true, items: removed.length };
  });

  /** Items deleted on their own (not as part of a deleted folder) that the user could edit, newest first. */
  app.get('/api/trash', signedIn, async (req) => {
    const me = currentUser(req);
    const rows = await many<NodeRow & { child_count: string; rank: number }>(
      db,
      `SELECT * FROM (
         SELECT t.*, sm_role($1, t.id, false) AS rank,
                (SELECT count(*) - 1 FROM nodes d
                  WHERE d.deleted_at = t.deleted_at AND d.deleted_by IS NOT DISTINCT FROM t.deleted_by) AS child_count
           FROM (${NODE_SELECT}
                 WHERE n.deleted_at IS NOT NULL
                   AND NOT EXISTS (SELECT 1 FROM nodes p WHERE p.id = n.parent_id AND p.deleted_at = n.deleted_at)) t
       ) x
       WHERE rank >= ${RANK.editor}
       ORDER BY deleted_at DESC`,
      [me.id],
    );
    return rows.map(toTrashItem);
  });

  app.post('/api/trash/:id/restore', signedIn, async (req) => {
    const me = currentUser(req);
    const { id } = IdParams.parse(req.params);
    await tx(db, async (c) => {
      await lockTree(c);
      const node = await one<{ deleted_at: Date | null; parent_id: string | null; title: string; type: string; owner_id: string }>(
        c,
        `SELECT deleted_at, parent_id, title, type, owner_id FROM nodes WHERE id = $1`,
        [id],
      );
      if (!node?.deleted_at) throw notFound('This item is not in Trash');
      await requireRank(c, me.id, id, RANK.editor, { message: 'Only editors can restore this' });
      // Back to its folder if that folder is still there, otherwise to the top level.
      const parentLive = node.parent_id
        ? await one(c, `SELECT 1 FROM nodes WHERE id = $1 AND deleted_at IS NULL`, [node.parent_id])
        : null;
      const parentId = parentLive ? node.parent_id : null;
      const position = await positionAt(c, parentId, undefined, id, node.owner_id);
      // Compare timestamps inside SQL: a JS Date would drop the microseconds.
      await c.query(
        `WITH RECURSIVE root AS (SELECT id, deleted_at FROM nodes WHERE id = $1),
         sub AS (
           SELECT id FROM root
           UNION ALL
           SELECT n.id FROM nodes n JOIN sub ON n.parent_id = sub.id
            WHERE n.deleted_at = (SELECT deleted_at FROM root)
         )
         UPDATE nodes SET deleted_at = NULL, deleted_by = NULL, updated_at = now(), updated_by = $2
          WHERE id IN (SELECT id FROM sub)`,
        [id, me.id],
      );
      await c.query(`UPDATE nodes SET parent_id = $2, position = $3 WHERE id = $1`, [id, parentId, position]);
      await recordActivity(c, id, me.id, 'restored', {});
      await audit(c, { action: 'node.restored', actorId: me.id, targetType: node.type, targetId: id, ip: req.ip, details: { title: node.title } });
    });
    treeChanged();
    return nodeFor(me.id, id, true);
  });

  /** Removes an item from Trash for good. Only its owner or an admin can do this. */
  app.delete('/api/trash/:id', signedIn, async (req) => {
    const me = currentUser(req);
    const { id } = IdParams.parse(req.params);
    await tx(db, async (c) => {
      await lockTree(c);
      const node = await one<{ deleted_at: Date | null; title: string; type: string }>(
        c,
        `SELECT deleted_at, title, type FROM nodes WHERE id = $1`,
        [id],
      );
      if (!node?.deleted_at) throw notFound('This item is not in Trash');
      const rank = await rankOf(c, me.id, id);
      if (rank === 0 && me.role !== 'admin') throw notFound('This item is not in Trash');
      if (rank < RANK.owner && me.role !== 'admin') throw forbidden('Only the owner or an admin can delete this forever');
      await c.query(`DELETE FROM nodes WHERE id = $1`, [id]); // children and document content cascade
      await audit(c, { action: 'node.purged', actorId: me.id, targetType: node.type, targetId: id, ip: req.ip, details: { title: node.title } });
    });
    return { ok: true };
  });
}
