import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { PrefsBody, type NotificationItem, type NotificationList, type NotificationPrefs } from '@sangamark/shared';
import { RANK, requireRank } from '../access.js';
import { currentUser } from '../auth.js';
import { many, one } from '../db.js';
import { newId } from '../ids.js';
import { mergePrefs } from '../notify.js';
import type { RouteDeps } from './types.js';

const IdParams = z.object({ id: z.uuid() });

export async function notificationRoutes(app: FastifyInstance, { db, guards, notifier }: RouteDeps) {
  const signedIn = { preHandler: guards.requireUser };

  app.get('/api/notifications', signedIn, async (req): Promise<NotificationList> => {
    const me = currentUser(req);
    const rows = await many<{ id: string }>(
      db,
      `SELECT id FROM notifications WHERE user_id = $1 AND deleted_at IS NULL AND NOT (data ? 'emailOnly')
       ORDER BY created_at DESC LIMIT 50`,
      [me.id],
    );
    const items = (await Promise.all(rows.map((r) => notifier.toItem(r.id)))).filter((x): x is NotificationItem => !!x);
    const unread = await one<{ n: string }>(
      db,
      `SELECT count(*) AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL AND deleted_at IS NULL`,
      [me.id],
    );
    return { items, unread: Number(unread?.n ?? 0) };
  });

  /** Marks some (or, with no ids, all) notifications read. */
  app.post('/api/notifications/read', signedIn, async (req) => {
    const me = currentUser(req);
    const { ids } = z.object({ ids: z.array(z.uuid()).max(500).optional() }).parse(req.body ?? {});
    await db.query(
      `UPDATE notifications SET read_at = now(), updated_at = now(), updated_by = $1
        WHERE user_id = $1 AND read_at IS NULL AND ($2::uuid[] IS NULL OR id = ANY($2::uuid[]))`,
      [me.id, ids ?? null],
    );
    return { ok: true };
  });

  app.get('/api/notifications/prefs', signedIn, async (req) => {
    const row = await one<{ notification_prefs: NotificationPrefs }>(db, `SELECT notification_prefs FROM users WHERE id = $1`, [currentUser(req).id]);
    return { prefs: mergePrefs(row?.notification_prefs ?? null), emailEnabled: notifier.emailEnabled };
  });

  app.put('/api/notifications/prefs', signedIn, async (req) => {
    const me = currentUser(req);
    const body = PrefsBody.parse(req.body);
    const row = await one<{ notification_prefs: NotificationPrefs }>(db, `SELECT notification_prefs FROM users WHERE id = $1`, [me.id]);
    const merged = mergePrefs(row?.notification_prefs ?? null);
    for (const [type, channels] of Object.entries(body)) Object.assign(merged[type as keyof NotificationPrefs], channels);
    await db.query(`UPDATE users SET notification_prefs = $2, updated_at = now(), updated_by = $1 WHERE id = $1`, [me.id, JSON.stringify(merged)]);
    return { prefs: merged, emailEnabled: notifier.emailEnabled };
  });

  /** Following a document means hearing about its edits and comments. */
  app.get('/api/nodes/:id/follow', signedIn, async (req) => {
    const me = currentUser(req);
    const { id } = IdParams.parse(req.params);
    const row = await one(db, `SELECT 1 FROM follows WHERE node_id = $1 AND user_id = $2 AND deleted_at IS NULL`, [id, me.id]);
    const owner = await one(db, `SELECT 1 FROM nodes WHERE id = $1 AND owner_id = $2`, [id, me.id]);
    return { following: !!row || !!owner, owner: !!owner };
  });

  app.put('/api/nodes/:id/follow', signedIn, async (req) => {
    const me = currentUser(req);
    const { id } = IdParams.parse(req.params);
    const { follow } = z.object({ follow: z.boolean() }).parse(req.body);
    await requireRank(db, me.id, id, RANK.viewer, { withLink: true });
    if (follow) {
      await db.query(
        `INSERT INTO follows (id, node_id, user_id, created_by, updated_by) VALUES ($1, $2, $3, $3, $3) ON CONFLICT DO NOTHING`,
        [newId(), id, me.id],
      );
    } else {
      await db.query(
        `UPDATE follows SET deleted_at = now(), deleted_by = $2 WHERE node_id = $1 AND user_id = $2 AND deleted_at IS NULL`,
        [id, me.id],
      );
    }
    return { following: follow };
  });
}
