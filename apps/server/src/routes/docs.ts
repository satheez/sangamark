import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import * as Y from 'yjs';
import { ydocToMarkdown } from '@sangamark/editor';
import { SaveDocBody, type DocContent } from '@sangamark/shared';
import { generateKeyBetween } from 'fractional-indexing';
import { RANK, rankOf, requireRank } from '../access.js';
import { currentUser } from '../auth.js';
import { one, tx } from '../db.js';
import { badRequest, notFound } from '../errors.js';
import { createVersion, recordActivity } from '../history.js';
import { newId } from '../ids.js';
import { NODE_SELECT, ref, toNode, type NodeRow } from '../rows.js';
import type { RouteDeps } from './types.js';

const IdParams = z.object({ id: z.uuid() });

/**
 * Documents are edited live over the /collab WebSocket. These routes cover
 * reading a document without opening an editor, and writing a change from a
 * client that is not connected live (imports, and later the offline desktop apps).
 */
export async function docRoutes(app: FastifyInstance, { db, guards, collab, bus, notifier }: RouteDeps) {
  const signedIn = { preHandler: guards.requireUser };

  async function liveDoc(id: string, userId: string, min: number): Promise<{ node: NodeRow; rank: number }> {
    const node = await one<NodeRow>(db, `${NODE_SELECT} WHERE n.id = $1 AND n.deleted_at IS NULL`, [id]);
    if (!node) throw notFound('This document no longer exists');
    const rank = await requireRank(db, userId, id, min, {
      withLink: true,
      message: 'You can view this document but not edit it',
    });
    if (node.type !== 'doc') throw badRequest('This is a folder, not a document', 'not_a_doc');
    return { node, rank };
  }

  app.get('/api/docs/:id', signedIn, async (req): Promise<DocContent> => {
    const { id } = IdParams.parse(req.params);
    const { node, rank } = await liveDoc(id, currentUser(req).id, RANK.viewer);
    const state = await collab.readState(id);
    const meta = await one<{ updated_at: Date; updated_by: string | null; name: string | null }>(
      db,
      `SELECT s.updated_at, s.updated_by, u.name FROM doc_state s LEFT JOIN users u ON u.id = s.updated_by
        WHERE s.node_id = $1 AND s.deleted_at IS NULL`,
      [id],
    );
    return {
      node: toNode(node, rank),
      state: state ? Buffer.from(state).toString('base64') : '',
      stateUpdatedAt: meta?.updated_at.toISOString() ?? null,
      stateUpdatedBy: meta ? ref(meta.updated_by, meta.name) : null,
    };
  });

  /**
   * Puts a document someone edited offline, but which was moved to Trash meanwhile,
   * back into a "Recovered" folder at the top of their documents.
   */
  async function recover(id: string, userId: string): Promise<boolean> {
    const node = await one<{ deleted_at: Date | null; type: string; title: string }>(db, `SELECT deleted_at, type, title FROM nodes WHERE id = $1`, [id]);
    if (!node?.deleted_at || node.type !== 'doc') return false;
    if ((await rankOf(db, userId, id)) < RANK.editor) return false;
    await tx(db, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(727402)');
      let folder = await one<{ id: string }>(
        c,
        `SELECT id FROM nodes WHERE owner_id = $1 AND parent_id IS NULL AND type = 'folder' AND title = 'Recovered' AND deleted_at IS NULL LIMIT 1`,
        [userId],
      );
      const lastRoot = async () =>
        (await one<{ position: string }>(c, `SELECT position FROM nodes WHERE parent_id IS NULL AND owner_id = $1 AND deleted_at IS NULL ORDER BY position DESC LIMIT 1`, [userId]))?.position ?? null;
      if (!folder) {
        folder = { id: newId() };
        await c.query(
          `INSERT INTO nodes (id, parent_id, type, title, position, owner_id, created_by, updated_by)
           VALUES ($1, NULL, 'folder', 'Recovered', $2, $3, $3, $3)`,
          [folder.id, generateKeyBetween(await lastRoot(), null), userId],
        );
      }
      const lastChild = await one<{ position: string }>(c, `SELECT position FROM nodes WHERE parent_id = $1 AND deleted_at IS NULL ORDER BY position DESC LIMIT 1`, [folder.id]);
      await c.query(
        `UPDATE nodes SET deleted_at = NULL, deleted_by = NULL, parent_id = $2, position = $3, updated_at = now(), updated_by = $4 WHERE id = $1`,
        [id, folder.id, generateKeyBetween(lastChild?.position ?? null, null), userId],
      );
      await recordActivity(c, id, userId, 'recovered', { title: node.title });
    });
    bus.publish({ type: 'tree' });
    return true;
  }

  /** Merges a Yjs update into the document; anyone editing it sees the change at once. */
  app.put('/api/docs/:id', { ...signedIn, bodyLimit: 30 * 1024 * 1024 }, async (req) => {
    const me = currentUser(req);
    const { id } = IdParams.parse(req.params);
    const body = SaveDocBody.parse(req.body);
    const recovered = body.offline ? await recover(id, me.id) : false;
    try {
      await liveDoc(id, me.id, RANK.editor);
    } catch (err) {
      if (body.offline) {
        // Their offline changes cannot go in: tell them, so the app keeps the copy.
        const title = (await one<{ title: string }>(db, `SELECT title FROM nodes WHERE id = $1`, [id]))?.title;
        if (title) await notifier.notify({ type: 'sync_failed', userIds: [me.id], nodeId: null, actorId: null, data: { title, reason: 'no_access' } });
      }
      throw err;
    }
    const update = new Uint8Array(Buffer.from(body.update, 'base64'));
    try {
      Y.applyUpdate(new Y.Doc(), update); // reject garbage before it reaches open editors
    } catch {
      throw badRequest('The document update could not be read', 'bad_update');
    }
    const user = { id: me.id, name: me.name, email: me.email, role: me.role };
    if (body.offline) {
      await collab.transact(id, user, (doc) => Y.applyUpdate(doc, update), { savesOwnVersion: true });
      const state = await collab.readState(id);
      if (state) await createVersion(db, { nodeId: id, state, kind: 'offline-merge', actorId: me.id, contributors: [me.id] });
    } else {
      await collab.applyUpdate(id, update, user);
    }
    const saved = await one<{ updated_at: Date }>(
      db,
      `SELECT updated_at FROM doc_state WHERE node_id = $1 AND deleted_at IS NULL`,
      [id],
    );
    return { ok: true, updatedAt: saved?.updated_at.toISOString() ?? null, recovered };
  });

  /** The document as a .md file. */
  app.get('/api/docs/:id/markdown', signedIn, async (req, reply) => {
    const { id } = IdParams.parse(req.params);
    const { node } = await liveDoc(id, currentUser(req).id, RANK.viewer);
    let markdown = '';
    const open = collab.hocuspocus.documents.get(id);
    if (open) markdown = ydocToMarkdown(open);
    else {
      const row = await one<{ markdown: string }>(
        db,
        `SELECT markdown FROM doc_state WHERE node_id = $1 AND deleted_at IS NULL`,
        [id],
      );
      markdown = row?.markdown ?? '';
    }
    const filename = `${node.title.replace(/[^\p{L}\p{N} ._-]+/gu, '').trim() || 'document'}.md`;
    reply
      .header('content-type', 'text/markdown; charset=utf-8')
      .header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
    return markdown;
  });
}
