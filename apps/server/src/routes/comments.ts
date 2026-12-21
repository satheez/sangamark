import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { EditCommentBody, NewThreadBody, ReplyBody, type CommentThread } from '@sangamark/shared';
import { RANK, requireRank } from '../access.js';
import { currentUser } from '../auth.js';
import { many, one, tx } from '../db.js';
import { forbidden, notFound } from '../errors.js';
import { recordActivity } from '../history.js';
import { newId } from '../ids.js';
import { ref } from '../rows.js';
import type { RouteDeps } from './types.js';

const DocParams = z.object({ id: z.uuid() });
const ThreadParams = z.object({ id: z.uuid(), threadId: z.uuid() });
const CommentParams = z.object({ id: z.uuid(), commentId: z.uuid() });

interface CommentRow {
  id: string;
  thread_id: string;
  body: string;
  mentions: string[];
  anchor: CommentThread['anchor'];
  resolved_at: Date | null;
  resolved_by: string | null;
  resolved_by_name: string | null;
  created_at: Date;
  updated_at: Date;
  created_by: string | null;
  author_name: string | null;
}

const excerpt = (body: string) => (body.length > 140 ? `${body.slice(0, 137)}…` : body);

export async function commentRoutes(app: FastifyInstance, { db, guards, bus, notifier }: RouteDeps) {
  const signedIn = { preHandler: guards.requireUser };
  const changed = (docId: string) => bus.publish({ type: 'comments', docId });

  async function docOrFail(id: string) {
    const n = await one<{ id: string; type: string }>(db, `SELECT id, type FROM nodes WHERE id = $1 AND deleted_at IS NULL`, [id]);
    if (!n || n.type !== 'doc') throw notFound('This document no longer exists');
  }

  /** Mentioned people get told only if they can open the document. */
  async function followThread(docId: string, userId: string) {
    await db.query(
      `INSERT INTO follows (id, node_id, user_id, created_by, updated_by) VALUES ($1, $2, $3, $3, $3) ON CONFLICT DO NOTHING`,
      [newId(), docId, userId],
    );
  }

  app.get('/api/docs/:id/comments', signedIn, async (req): Promise<CommentThread[]> => {
    const { id } = DocParams.parse(req.params);
    await docOrFail(id);
    await requireRank(db, currentUser(req).id, id, RANK.viewer, { withLink: true });
    const rows = await many<CommentRow>(
      db,
      `SELECT c.id, c.thread_id, c.body, c.mentions, c.anchor, c.resolved_at, c.resolved_by, rb.name AS resolved_by_name,
              c.created_at, c.updated_at, c.created_by, u.name AS author_name
         FROM comments c LEFT JOIN users u ON u.id = c.created_by LEFT JOIN users rb ON rb.id = c.resolved_by
        WHERE c.node_id = $1 AND c.deleted_at IS NULL
          AND EXISTS (SELECT 1 FROM comments t WHERE t.id = c.thread_id AND t.deleted_at IS NULL)
        ORDER BY c.created_at`,
      [id],
    );
    const mentionIds = [...new Set(rows.flatMap((r) => r.mentions))];
    const names = new Map(
      mentionIds.length
        ? (await many<{ id: string; name: string }>(db, `SELECT id, name FROM users WHERE id = ANY($1::uuid[])`, [mentionIds])).map((u) => [u.id, u.name])
        : [],
    );
    const threads = new Map<string, CommentThread>();
    for (const r of rows) {
      if (r.id === r.thread_id) {
        threads.set(r.id, {
          id: r.id,
          anchor: r.anchor,
          resolvedAt: r.resolved_at?.toISOString() ?? null,
          resolvedBy: ref(r.resolved_by, r.resolved_by_name),
          comments: [],
        });
      }
      threads.get(r.thread_id)?.comments.push({
        id: r.id,
        body: r.body,
        mentions: r.mentions.map((m) => ({ id: m, name: names.get(m) ?? 'Removed user' })),
        author: ref(r.created_by, r.author_name),
        createdAt: r.created_at.toISOString(),
        updatedAt: r.updated_at.toISOString(),
        edited: r.updated_at.getTime() - r.created_at.getTime() > 1000,
      });
    }
    return [...threads.values()];
  });

  /** Starts a thread on some text (or on the whole document). Commenters and up. */
  app.post('/api/docs/:id/comments', signedIn, async (req) => {
    const me = currentUser(req);
    const { id } = DocParams.parse(req.params);
    const body = NewThreadBody.parse(req.body);
    await docOrFail(id);
    await requireRank(db, me.id, id, RANK.commenter, { withLink: true, message: 'Only commenters and editors can comment' });
    const threadId = newId();
    await tx(db, async (c) => {
      await c.query(
        `INSERT INTO comments (id, node_id, thread_id, body, mentions, anchor, created_by, updated_by)
         VALUES ($1, $2, $1, $3, $4, $5, $6, $6)`,
        [threadId, id, body.body, body.mentions, body.anchor ? JSON.stringify(body.anchor) : null, me.id],
      );
      await recordActivity(c, id, me.id, 'commented', { excerpt: excerpt(body.body) });
    });
    await followThread(id, me.id);
    const data = { excerpt: excerpt(body.body), threadId };
    await notifier.notify({ type: 'mention', userIds: body.mentions, nodeId: id, actorId: me.id, data });
    const others = (await notifier.watchers(db, id)).filter((u) => !body.mentions.includes(u));
    await notifier.notify({ type: 'comment', userIds: others, nodeId: id, actorId: me.id, data });
    changed(id);
    return { id: threadId };
  });

  app.post('/api/docs/:id/comments/:threadId/replies', signedIn, async (req) => {
    const me = currentUser(req);
    const { id, threadId } = ThreadParams.parse(req.params);
    const body = ReplyBody.parse(req.body);
    await docOrFail(id);
    await requireRank(db, me.id, id, RANK.commenter, { withLink: true, message: 'Only commenters and editors can reply' });
    const thread = await one(db, `SELECT 1 FROM comments WHERE id = $1 AND node_id = $2 AND deleted_at IS NULL`, [threadId, id]);
    if (!thread) throw notFound('This comment thread no longer exists');
    const commentId = newId();
    await db.query(
      `INSERT INTO comments (id, node_id, thread_id, body, mentions, created_by, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $6)`,
      [commentId, id, threadId, body.body, body.mentions, me.id],
    );
    // Replying reopens a resolved thread, as in Google Docs.
    await db.query(`UPDATE comments SET resolved_at = NULL, resolved_by = NULL WHERE id = $1 AND resolved_at IS NOT NULL`, [threadId]);
    await followThread(id, me.id);
    const participants = (
      await many<{ created_by: string }>(db, `SELECT DISTINCT created_by FROM comments WHERE thread_id = $1 AND deleted_at IS NULL`, [threadId])
    ).map((r) => r.created_by);
    const data = { excerpt: excerpt(body.body), threadId };
    await notifier.notify({ type: 'mention', userIds: body.mentions, nodeId: id, actorId: me.id, data });
    await notifier.notify({ type: 'reply', userIds: participants.filter((u) => !body.mentions.includes(u)), nodeId: id, actorId: me.id, data });
    changed(id);
    return { id: commentId };
  });

  app.patch('/api/docs/:id/comments/:commentId', signedIn, async (req) => {
    const me = currentUser(req);
    const { id, commentId } = CommentParams.parse(req.params);
    const { body } = EditCommentBody.parse(req.body);
    const c = await one<{ created_by: string }>(db, `SELECT created_by FROM comments WHERE id = $1 AND node_id = $2 AND deleted_at IS NULL`, [commentId, id]);
    if (!c) throw notFound('This comment no longer exists');
    if (c.created_by !== me.id) throw forbidden('You can only edit your own comments');
    await requireRank(db, me.id, id, RANK.commenter, { withLink: true });
    await db.query(`UPDATE comments SET body = $2, updated_at = now(), updated_by = $3 WHERE id = $1`, [commentId, body, me.id]);
    changed(id);
    return { ok: true };
  });

  /** Deleting a thread's first comment removes the thread. Own comments, or anything for editors. */
  app.delete('/api/docs/:id/comments/:commentId', signedIn, async (req) => {
    const me = currentUser(req);
    const { id, commentId } = CommentParams.parse(req.params);
    const c = await one<{ created_by: string }>(db, `SELECT created_by FROM comments WHERE id = $1 AND node_id = $2 AND deleted_at IS NULL`, [commentId, id]);
    if (!c) throw notFound('This comment no longer exists');
    const rank = await requireRank(db, me.id, id, RANK.commenter, { withLink: true });
    if (c.created_by !== me.id && rank < RANK.editor) throw forbidden('You can only delete your own comments');
    await db.query(`UPDATE comments SET deleted_at = now(), deleted_by = $2 WHERE id = $1`, [commentId, me.id]);
    changed(id);
    return { ok: true };
  });

  app.post('/api/docs/:id/comments/:threadId/resolve', signedIn, async (req) => {
    const me = currentUser(req);
    const { id, threadId } = ThreadParams.parse(req.params);
    const { resolved } = z.object({ resolved: z.boolean() }).parse(req.body);
    await requireRank(db, me.id, id, RANK.commenter, { withLink: true });
    const res = await db.query(
      `UPDATE comments SET resolved_at = CASE WHEN $3 THEN now() END, resolved_by = CASE WHEN $3 THEN $4::uuid END,
              updated_by = $4
        WHERE id = $1 AND node_id = $2 AND thread_id = id AND deleted_at IS NULL`,
      [threadId, id, resolved, me.id],
    );
    if (res.rowCount === 0) throw notFound('This comment thread no longer exists');
    changed(id);
    return { ok: true };
  });
}
