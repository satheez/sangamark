import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import * as Y from 'yjs';
import { SaveDocBody, type DocContent } from '@sangamark/shared';
import { currentUser } from '../auth.js';
import { one, tx } from '../db.js';
import { badRequest, notFound } from '../errors.js';
import { newId } from '../ids.js';
import { NODE_SELECT, ref, toNode, type NodeRow } from '../rows.js';
import type { RouteDeps } from './types.js';

const IdParams = z.object({ id: z.uuid() });

interface StateRow {
  id: string;
  ydoc: Buffer;
  markdown: string;
  updated_at: Date;
  updated_by: string | null;
  updated_by_name: string | null;
}

const STATE_SELECT = `
  SELECT s.id, s.ydoc, s.markdown, s.updated_at, s.updated_by, u.name AS updated_by_name
    FROM doc_state s LEFT JOIN users u ON u.id = s.updated_by
   WHERE s.node_id = $1 AND s.deleted_at IS NULL`;

export async function docRoutes(app: FastifyInstance, { db, guards }: RouteDeps) {
  const signedIn = { preHandler: guards.requireUser };

  async function liveDoc(id: string): Promise<NodeRow> {
    const node = await one<NodeRow>(db, `${NODE_SELECT} WHERE n.id = $1 AND n.deleted_at IS NULL`, [id]);
    if (!node) throw notFound('This document no longer exists');
    if (node.type !== 'doc') throw badRequest('This is a folder, not a document', 'not_a_doc');
    return node;
  }

  app.get('/api/docs/:id', signedIn, async (req): Promise<DocContent> => {
    const { id } = IdParams.parse(req.params);
    const node = await liveDoc(id);
    const state = await one<StateRow>(db, STATE_SELECT, [id]);
    return {
      node: toNode(node),
      state: state ? state.ydoc.toString('base64') : '',
      stateUpdatedAt: state?.updated_at.toISOString() ?? null,
      stateUpdatedBy: state ? ref(state.updated_by, state.updated_by_name) : null,
    };
  });

  /**
   * Merges a Yjs update into the stored document. Updates are idempotent and
   * commutative, so a client may send its full state or only what changed.
   */
  app.put('/api/docs/:id', { ...signedIn, bodyLimit: 30 * 1024 * 1024 }, async (req) => {
    const me = currentUser(req);
    const { id } = IdParams.parse(req.params);
    const body = SaveDocBody.parse(req.body);
    await liveDoc(id);

    const update = new Uint8Array(Buffer.from(body.update, 'base64'));
    const saved = await tx(db, async (c) => {
      const existing = await one<{ id: string; ydoc: Buffer }>(
        c,
        `SELECT id, ydoc FROM doc_state WHERE node_id = $1 AND deleted_at IS NULL FOR UPDATE`,
        [id],
      );
      const doc = new Y.Doc();
      try {
        if (existing) Y.applyUpdate(doc, new Uint8Array(existing.ydoc));
        Y.applyUpdate(doc, update);
      } catch {
        throw badRequest('The document update could not be read', 'bad_update');
      }
      const merged = Buffer.from(Y.encodeStateAsUpdate(doc));
      const vector = Buffer.from(Y.encodeStateVector(doc));
      doc.destroy();

      if (existing) {
        await c.query(
          `UPDATE doc_state SET ydoc = $2, state_vector = $3, markdown = $4, updated_at = now(), updated_by = $5
            WHERE id = $1`,
          [existing.id, merged, vector, body.markdown, me.id],
        );
      } else {
        await c.query(
          `INSERT INTO doc_state (id, node_id, ydoc, state_vector, markdown, created_by, updated_by)
           VALUES ($1, $2, $3, $4, $5, $6, $6)`,
          [newId(), id, merged, vector, body.markdown, me.id],
        );
      }
      await c.query(`UPDATE nodes SET updated_at = now(), updated_by = $2 WHERE id = $1`, [id, me.id]);
      return one<{ updated_at: Date }>(c, `SELECT updated_at FROM doc_state WHERE node_id = $1 AND deleted_at IS NULL`, [id]);
    });
    return { ok: true, updatedAt: saved?.updated_at.toISOString() ?? null };
  });

  /** The document as a .md file. */
  app.get('/api/docs/:id/markdown', signedIn, async (req, reply) => {
    const { id } = IdParams.parse(req.params);
    const node = await liveDoc(id);
    const state = await one<StateRow>(db, STATE_SELECT, [id]);
    const filename = `${node.title.replace(/[^\p{L}\p{N} ._-]+/gu, '').trim() || 'document'}.md`;
    reply
      .header('content-type', 'text/markdown; charset=utf-8')
      .header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
    return state?.markdown ?? '';
  });
}
