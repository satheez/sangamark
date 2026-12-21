import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import * as Y from 'yjs';
import { ydocToMarkdown } from '@sangamark/editor';
import { SaveDocBody, type DocContent } from '@sangamark/shared';
import { RANK, requireRank } from '../access.js';
import { currentUser } from '../auth.js';
import { one } from '../db.js';
import { badRequest, notFound } from '../errors.js';
import { NODE_SELECT, ref, toNode, type NodeRow } from '../rows.js';
import type { RouteDeps } from './types.js';

const IdParams = z.object({ id: z.uuid() });

/**
 * Documents are edited live over the /collab WebSocket. These routes cover
 * reading a document without opening an editor, and writing a change from a
 * client that is not connected live (imports, and later the offline desktop apps).
 */
export async function docRoutes(app: FastifyInstance, { db, guards, collab }: RouteDeps) {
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

  /** Merges a Yjs update into the document; anyone editing it sees the change at once. */
  app.put('/api/docs/:id', { ...signedIn, bodyLimit: 30 * 1024 * 1024 }, async (req) => {
    const me = currentUser(req);
    const { id } = IdParams.parse(req.params);
    const body = SaveDocBody.parse(req.body);
    await liveDoc(id, me.id, RANK.editor);
    const update = new Uint8Array(Buffer.from(body.update, 'base64'));
    try {
      Y.applyUpdate(new Y.Doc(), update); // reject garbage before it reaches open editors
    } catch {
      throw badRequest('The document update could not be read', 'bad_update');
    }
    await collab.applyUpdate(id, update, { id: me.id, name: me.name, email: me.email, role: me.role });
    const saved = await one<{ updated_at: Date }>(
      db,
      `SELECT updated_at FROM doc_state WHERE node_id = $1 AND deleted_at IS NULL`,
      [id],
    );
    return { ok: true, updatedAt: saved?.updated_at.toISOString() ?? null };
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
