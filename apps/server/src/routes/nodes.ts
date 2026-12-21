import type { FastifyInstance } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { generateKeyBetween } from 'fractional-indexing';
import { CreateNodeBody, MoveNodeBody, RenameNodeBody } from '@sangamark/shared';
import { currentUser } from '../auth.js';
import { audit } from '../audit.js';
import { many, one, tx, type Queryable } from '../db.js';
import { badRequest, forbidden, notFound } from '../errors.js';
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

async function assertFolder(db: Queryable, parentId: string | null): Promise<void> {
  if (parentId === null) return;
  const parent = await one<{ type: string }>(
    db,
    `SELECT type FROM nodes WHERE id = $1 AND deleted_at IS NULL`,
    [parentId],
  );
  if (!parent) throw notFound('That folder no longer exists');
  if (parent.type !== 'folder') throw badRequest('Items can only go inside folders', 'not_a_folder');
}

/** Fractional-index key for slot `index` among a parent's live children, skipping `excludeId`. */
async function positionAt(db: Queryable, parentId: string | null, index: number | undefined, excludeId?: string) {
  const siblings = await many<{ position: string }>(
    db,
    `SELECT position FROM nodes
      WHERE parent_id IS NOT DISTINCT FROM $1 AND deleted_at IS NULL AND ($2::uuid IS NULL OR id <> $2)
      ORDER BY position`,
    [parentId, excludeId ?? null],
  );
  const i = index === undefined ? siblings.length : Math.min(index, siblings.length);
  return generateKeyBetween(siblings[i - 1]?.position ?? null, siblings[i]?.position ?? null);
}

export async function nodeRoutes(app: FastifyInstance, { db, guards, bus, collab }: RouteDeps) {
  const signedIn = { preHandler: guards.requireUser };
  const treeChanged = () => bus.publish({ type: 'tree' });

  /** The whole live tree as a flat list; clients nest it by parentId and position. */
  app.get('/api/nodes', signedIn, async () => {
    const rows = await many<NodeRow>(db, `${NODE_SELECT} WHERE n.deleted_at IS NULL ORDER BY n.parent_id NULLS FIRST, n.position`);
    return rows.map(toNode);
  });

  app.get('/api/nodes/:id', signedIn, async (req) => {
    const { id } = IdParams.parse(req.params);
    return toNode(await getLiveNode(db, id));
  });

  app.post('/api/nodes', signedIn, async (req) => {
    const me = currentUser(req);
    const body = CreateNodeBody.parse(req.body);
    const id = newId();
    await tx(db, async (c) => {
      await lockTree(c);
      await assertFolder(c, body.parentId);
      const position = await positionAt(c, body.parentId, body.index);
      await c.query(
        `INSERT INTO nodes (id, parent_id, type, title, position, owner_id, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $6, $6)`,
        [id, body.parentId, body.type, body.title, position, me.id],
      );
    });
    treeChanged();
    return toNode(await getLiveNode(db, id));
  });

  app.patch('/api/nodes/:id', signedIn, async (req) => {
    const me = currentUser(req);
    const { id } = IdParams.parse(req.params);
    const body = RenameNodeBody.parse(req.body);
    const res = await db.query(
      `UPDATE nodes SET title = $2, updated_at = now(), updated_by = $3 WHERE id = $1 AND deleted_at IS NULL`,
      [id, body.title, me.id],
    );
    if (res.rowCount === 0) throw notFound('This item no longer exists');
    treeChanged();
    return toNode(await getLiveNode(db, id));
  });

  app.post('/api/nodes/:id/move', signedIn, async (req) => {
    const me = currentUser(req);
    const { id } = IdParams.parse(req.params);
    const body = MoveNodeBody.parse(req.body);
    await tx(db, async (c) => {
      await lockTree(c);
      await getLiveNode(c, id);
      if (body.parentId === id) throw badRequest('A folder cannot go inside itself', 'cycle');
      await assertFolder(c, body.parentId);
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
      const position = await positionAt(c, body.parentId, body.index, id);
      await c.query(
        `UPDATE nodes SET parent_id = $2, position = $3, updated_at = now(), updated_by = $4 WHERE id = $1`,
        [id, body.parentId, position, me.id],
      );
    });
    treeChanged();
    return toNode(await getLiveNode(db, id));
  });

  /** Soft delete: the item and everything inside it go to Trash together. */
  app.delete('/api/nodes/:id', signedIn, async (req) => {
    const me = currentUser(req);
    const { id } = IdParams.parse(req.params);
    const removed = await tx(db, async (c) => {
      await lockTree(c);
      const node = await getLiveNode(c, id);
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

  /** Items deleted on their own (not as part of a deleted folder), newest first. */
  app.get('/api/trash', signedIn, async () => {
    const rows = await many<NodeRow & { child_count: string }>(
      db,
      `SELECT t.*, (SELECT count(*) - 1 FROM nodes d
                     WHERE d.deleted_at = t.deleted_at AND d.deleted_by IS NOT DISTINCT FROM t.deleted_by) AS child_count
         FROM (${NODE_SELECT}
               WHERE n.deleted_at IS NOT NULL
                 AND NOT EXISTS (SELECT 1 FROM nodes p WHERE p.id = n.parent_id AND p.deleted_at = n.deleted_at)) t
        ORDER BY t.deleted_at DESC`,
    );
    return rows.map(toTrashItem);
  });

  app.post('/api/trash/:id/restore', signedIn, async (req) => {
    const me = currentUser(req);
    const { id } = IdParams.parse(req.params);
    await tx(db, async (c) => {
      await lockTree(c);
      const node = await one<{ deleted_at: Date | null; parent_id: string | null; title: string; type: string }>(
        c,
        `SELECT deleted_at, parent_id, title, type FROM nodes WHERE id = $1`,
        [id],
      );
      if (!node?.deleted_at) throw notFound('This item is not in Trash');
      // Back to its folder if that folder is still there, otherwise to the top level.
      const parentLive = node.parent_id
        ? await one(c, `SELECT 1 FROM nodes WHERE id = $1 AND deleted_at IS NULL`, [node.parent_id])
        : null;
      const parentId = parentLive ? node.parent_id : null;
      const position = await positionAt(c, parentId, undefined, id);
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
      await audit(c, { action: 'node.restored', actorId: me.id, targetType: node.type, targetId: id, ip: req.ip, details: { title: node.title } });
    });
    treeChanged();
    return toNode(await getLiveNode(db, id));
  });

  /** Removes an item from Trash for good. Only its owner or an admin can do this. */
  app.delete('/api/trash/:id', signedIn, async (req) => {
    const me = currentUser(req);
    const { id } = IdParams.parse(req.params);
    await tx(db, async (c) => {
      await lockTree(c);
      const node = await one<{ deleted_at: Date | null; owner_id: string; title: string; type: string }>(
        c,
        `SELECT deleted_at, owner_id, title, type FROM nodes WHERE id = $1`,
        [id],
      );
      if (!node?.deleted_at) throw notFound('This item is not in Trash');
      if (node.owner_id !== me.id && me.role !== 'admin') throw forbidden('Only the owner or an admin can delete this forever');
      await c.query(`DELETE FROM nodes WHERE id = $1`, [id]); // children and document content cascade
      await audit(c, { action: 'node.purged', actorId: me.id, targetType: node.type, targetId: id, ip: req.ip, details: { title: node.title } });
    });
    return { ok: true };
  });
}
