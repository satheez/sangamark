import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import * as Y from 'yjs';
import { generateKeyBetween } from 'fractional-indexing';
import type { ActivityEntry, VersionDetail, VersionSummary } from '@sangamark/shared';
import { RANK, rankOf, requireRank, visibleRanks } from '../access.js';
import { currentUser } from '../auth.js';
import { many, one, tx } from '../db.js';
import { badRequest, notFound } from '../errors.js';
import { createVersion, recordActivity, replaceBody, snapshotToJson } from '../history.js';
import { newId } from '../ids.js';
import { NODE_SELECT, ref, toNode, type NodeRow } from '../rows.js';
import type { RouteDeps } from './types.js';

const IdParams = z.object({ id: z.uuid() });
const VersionParams = z.object({ id: z.uuid(), versionId: z.uuid() });
const NameBody = z.object({ name: z.string().trim().min(1).max(120) });

interface VersionRow {
  id: string;
  kind: VersionSummary['kind'];
  name: string | null;
  created_at: Date;
  created_by: string | null;
  created_by_name: string | null;
  contributors: string[];
}

const VERSION_SELECT = `
  SELECT v.id, v.kind, v.name, v.created_at, v.created_by, u.name AS created_by_name, v.contributors
    FROM versions v LEFT JOIN users u ON u.id = v.created_by`;

const dayFmt = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' });

export async function historyRoutes(app: FastifyInstance, { db, guards, bus, collab, notifier }: RouteDeps) {
  const signedIn = { preHandler: guards.requireUser };

  async function names(ids: string[]): Promise<Map<string, string>> {
    if (!ids.length) return new Map();
    const rows = await many<{ id: string; name: string }>(db, `SELECT id, name FROM users WHERE id = ANY($1::uuid[])`, [ids]);
    return new Map(rows.map((r) => [r.id, r.name]));
  }

  async function toSummaries(rows: VersionRow[]): Promise<VersionSummary[]> {
    const who = await names([...new Set(rows.flatMap((r) => r.contributors))]);
    return rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      name: r.name,
      createdAt: r.created_at.toISOString(),
      createdBy: ref(r.created_by, r.created_by_name),
      contributors: r.contributors.map((id) => ({ id, name: who.get(id) ?? 'Removed user' })),
    }));
  }

  async function docNode(id: string) {
    const node = await one<NodeRow>(db, `${NODE_SELECT} WHERE n.id = $1 AND n.deleted_at IS NULL`, [id]);
    if (!node) throw notFound('This document no longer exists');
    if (node.type !== 'doc') throw badRequest('Only documents have versions', 'not_a_doc');
    return node;
  }

  app.get('/api/docs/:id/versions', signedIn, async (req) => {
    const { id } = IdParams.parse(req.params);
    await docNode(id);
    await requireRank(db, currentUser(req).id, id, RANK.viewer, { withLink: true });
    const rows = await many<VersionRow>(db, `${VERSION_SELECT} WHERE v.node_id = $1 AND v.deleted_at IS NULL ORDER BY v.created_at DESC`, [id]);
    return toSummaries(rows);
  });

  /** One version's content, with the version before it for comparing. */
  app.get('/api/docs/:id/versions/:versionId', signedIn, async (req): Promise<VersionDetail> => {
    const { id, versionId } = VersionParams.parse(req.params);
    await docNode(id);
    await requireRank(db, currentUser(req).id, id, RANK.viewer, { withLink: true });
    const row = await one<VersionRow & { ydoc_snapshot: Buffer; markdown: string }>(
      db,
      `SELECT v.id, v.kind, v.name, v.created_at, v.created_by, u.name AS created_by_name, v.contributors, v.ydoc_snapshot, v.markdown
         FROM versions v LEFT JOIN users u ON u.id = v.created_by
        WHERE v.id = $1 AND v.node_id = $2 AND v.deleted_at IS NULL`,
      [versionId, id],
    );
    if (!row) throw notFound('This version no longer exists');
    const previous = await one<{ markdown: string }>(
      db,
      `SELECT markdown FROM versions WHERE node_id = $1 AND deleted_at IS NULL AND created_at < $2::timestamptz
        ORDER BY created_at DESC LIMIT 1`,
      [id, row.created_at.toISOString()],
    );
    const [summary] = await toSummaries([row]);
    return {
      ...summary!,
      content: snapshotToJson(new Uint8Array(row.ydoc_snapshot)),
      markdown: row.markdown,
      previousMarkdown: previous?.markdown ?? '',
    };
  });

  /** Saves the document as it is now under a name, e.g. "Sent to client". */
  app.post('/api/docs/:id/versions', signedIn, async (req) => {
    const me = currentUser(req);
    const { id } = IdParams.parse(req.params);
    const { name } = NameBody.parse(req.body);
    await docNode(id);
    await requireRank(db, me.id, id, RANK.editor, { withLink: true, message: 'Only editors can name versions' });
    const state = (await collab.readState(id)) ?? Y.encodeStateAsUpdate(new Y.Doc());
    const versionId = await createVersion(db, { nodeId: id, state, kind: 'named', actorId: me.id, contributors: [me.id], name });
    await recordActivity(db, id, me.id, 'version_named', { name, versionId });
    const rows = await many<VersionRow>(db, `${VERSION_SELECT} WHERE v.id = $1`, [versionId]);
    return (await toSummaries(rows))[0];
  });

  /** Names (or renames) an existing version; a named version is kept forever. */
  app.patch('/api/docs/:id/versions/:versionId', signedIn, async (req) => {
    const me = currentUser(req);
    const { id, versionId } = VersionParams.parse(req.params);
    const { name } = NameBody.parse(req.body);
    await docNode(id);
    await requireRank(db, me.id, id, RANK.editor, { withLink: true, message: 'Only editors can name versions' });
    const res = await db.query(
      `UPDATE versions SET name = $3, kind = CASE WHEN kind = 'auto' THEN 'named' ELSE kind END,
              updated_at = now(), updated_by = $4
        WHERE id = $1 AND node_id = $2 AND deleted_at IS NULL`,
      [versionId, id, name, me.id],
    );
    if (res.rowCount === 0) throw notFound('This version no longer exists');
    await recordActivity(db, id, me.id, 'version_named', { name, versionId });
    const rows = await many<VersionRow>(db, `${VERSION_SELECT} WHERE v.id = $1`, [versionId]);
    return (await toSummaries(rows))[0];
  });

  /**
   * Brings back an old version as a normal edit: everyone with the document open sees it
   * at once, and the state it replaces is saved first, so a restore can itself be undone.
   */
  app.post('/api/docs/:id/versions/:versionId/restore', signedIn, async (req) => {
    const me = currentUser(req);
    const { id, versionId } = VersionParams.parse(req.params);
    await docNode(id);
    await requireRank(db, me.id, id, RANK.editor, { withLink: true, message: 'Only editors can restore versions' });
    const version = await one<{ ydoc_snapshot: Buffer; created_at: Date; name: string | null }>(
      db,
      `SELECT ydoc_snapshot, created_at, name FROM versions WHERE id = $1 AND node_id = $2 AND deleted_at IS NULL`,
      [versionId, id],
    );
    if (!version) throw notFound('This version no longer exists');
    await collab.flushVersions();
    const before = await collab.readState(id);
    if (before) await createVersion(db, { nodeId: id, state: before, kind: 'before-restore', actorId: me.id, contributors: [] });

    const user = { id: me.id, name: me.name, email: me.email, role: me.role };
    await collab.transact(id, user, (doc) => replaceBody(doc, new Uint8Array(version.ydoc_snapshot)), {
      savesOwnVersion: true,
    });

    const after = await collab.readState(id);
    if (after) {
      await createVersion(db, {
        nodeId: id,
        state: after,
        kind: 'restore',
        actorId: me.id,
        contributors: [me.id],
        name: version.name ? `Restored “${version.name}”` : 'Restored an earlier version',
      });
    }
    await recordActivity(db, id, me.id, 'version_restored', {
      versionId,
      name: version.name,
      at: version.created_at.toISOString(),
    });
    await notifier.notify({ type: 'restored', userIds: await notifier.watchers(db, id), nodeId: id, actorId: me.id });
    return { ok: true };
  });

  /** A new document holding an old version, next to the original (or in My documents). */
  app.post('/api/docs/:id/versions/:versionId/copy', signedIn, async (req) => {
    const me = currentUser(req);
    const { id, versionId } = VersionParams.parse(req.params);
    const node = await docNode(id);
    await requireRank(db, me.id, id, RANK.viewer, { withLink: true });
    const version = await one<{ ydoc_snapshot: Buffer; markdown: string; created_at: Date; name: string | null }>(
      db,
      `SELECT ydoc_snapshot, markdown, created_at, name FROM versions WHERE id = $1 AND node_id = $2 AND deleted_at IS NULL`,
      [versionId, id],
    );
    if (!version) throw notFound('This version no longer exists');
    const parentId = node.parent_id && (await rankOf(db, me.id, node.parent_id)) >= RANK.editor ? node.parent_id : null;
    const newIdValue = newId();
    const title = `${node.title} (${version.name ?? dayFmt.format(version.created_at)})`.slice(0, 300);
    await tx(db, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(727402)');
      const last = await one<{ position: string }>(
        c,
        `SELECT position FROM nodes WHERE parent_id IS NOT DISTINCT FROM $1 AND deleted_at IS NULL
           AND ($1::uuid IS NOT NULL OR owner_id = $2) ORDER BY position DESC LIMIT 1`,
        [parentId, me.id],
      );
      await c.query(
        `INSERT INTO nodes (id, parent_id, type, title, position, owner_id, created_by, updated_by)
         VALUES ($1, $2, 'doc', $3, $4, $5, $5, $5)`,
        [newIdValue, parentId, title, generateKeyBetween(last?.position ?? null, null), me.id],
      );
      const doc = new Y.Doc();
      Y.applyUpdate(doc, new Uint8Array(version.ydoc_snapshot));
      await c.query(
        `INSERT INTO doc_state (id, node_id, ydoc, state_vector, markdown, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $6)`,
        [newId(), newIdValue, Buffer.from(Y.encodeStateAsUpdate(doc)), Buffer.from(Y.encodeStateVector(doc)), version.markdown, me.id],
      );
      doc.destroy();
      await recordActivity(c, newIdValue, me.id, 'created', { copiedFrom: { id, title: node.title, versionId } });
    });
    bus.publish({ type: 'tree' });
    const row = await one<NodeRow>(db, `${NODE_SELECT} WHERE n.id = $1`, [newIdValue]);
    return toNode(row!, RANK.owner);
  });

  /** The changelog of a document, or of a folder and everything in it that the user can see. */
  app.get('/api/nodes/:id/activity', signedIn, async (req): Promise<ActivityEntry[]> => {
    const me = currentUser(req);
    const { id } = IdParams.parse(req.params);
    const node = await one<{ type: string }>(db, `SELECT type FROM nodes WHERE id = $1 AND deleted_at IS NULL`, [id]);
    if (!node) throw notFound('This item no longer exists');
    await requireRank(db, me.id, id, RANK.viewer, { withLink: true });
    let ids = [id];
    if (node.type === 'folder') {
      const visible = await visibleRanks(db, me.id);
      const sub = await many<{ id: string }>(
        db,
        `WITH RECURSIVE sub AS (
           SELECT id FROM nodes WHERE id = $1
           UNION ALL
           SELECT n.id FROM nodes n JOIN sub ON n.parent_id = sub.id
         ) SELECT id FROM sub`,
        [id],
      );
      ids = sub.map((r) => r.id).filter((x) => x === id || visible.has(x));
    }
    const rows = await many<{
      id: string;
      node_id: string;
      title: string;
      action: string;
      details: Record<string, unknown>;
      created_at: Date;
      updated_at: Date;
      created_by: string | null;
      actor_name: string | null;
    }>(
      db,
      `SELECT a.id, a.node_id, n.title, a.action, a.details, a.created_at, a.updated_at, a.created_by, u.name AS actor_name
         FROM activity a JOIN nodes n ON n.id = a.node_id LEFT JOIN users u ON u.id = a.created_by
        WHERE a.node_id = ANY($1::uuid[]) AND a.deleted_at IS NULL
        ORDER BY a.updated_at DESC LIMIT 200`,
      [ids],
    );
    return rows.map((r) => ({
      id: r.id,
      node: { id: r.node_id, title: r.title },
      action: r.action,
      details: r.details,
      actor: ref(r.created_by, r.actor_name),
      startedAt: r.created_at.toISOString(),
      endedAt: r.updated_at.toISOString(),
    }));
  });
}
