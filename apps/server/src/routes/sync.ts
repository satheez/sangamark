import type { FastifyInstance } from 'fastify';
import { SyncOpsBody, type SyncOp, type SyncResult } from '@sangamark/shared';
import { currentUser } from '../auth.js';
import { one } from '../db.js';
import type { RouteDeps } from './types.js';

/**
 * Replays folder changes a desktop app made offline, in order, through the
 * normal routes (so every permission rule applies). Conflicts follow the design:
 * - two renames: the later one wins;
 * - a move of something already moved elsewhere: the first move wins, this one is refused;
 * - creating inside a folder you can no longer add to: created at your top level instead.
 */
export async function syncRoutes(app: FastifyInstance, { db, guards, notifier }: RouteDeps) {
  app.post('/api/sync/ops', { preHandler: guards.requireUser, bodyLimit: 5 * 1024 * 1024 }, async (req) => {
    const me = currentUser(req);
    const { ops } = SyncOpsBody.parse(req.body);
    const headers = { authorization: req.headers.authorization ?? '' };

    const run = async (method: string, url: string, payload?: unknown) => {
      const res = await app.inject({ method: method as 'POST', url, headers, payload: payload as object });
      let body: { error?: string; message?: string } = {};
      try {
        body = res.json();
      } catch {
        /* empty */
      }
      return { status: res.statusCode, body };
    };
    const failed = (r: { status: number; body: { error?: string; message?: string } }): SyncResult => ({
      ok: false,
      code: r.body.error ?? `http_${r.status}`,
      message: r.body.message ?? 'The change could not be applied',
    });

    const results: SyncResult[] = [];
    for (const op of ops as SyncOp[]) {
      if (op.op === 'create') {
        let r = await run('POST', '/api/nodes', { id: op.id, parentId: op.parentId, type: op.type, title: op.title });
        if (r.status === 403 || (r.status === 404 && op.parentId)) {
          r = await run('POST', '/api/nodes', { id: op.id, parentId: null, type: op.type, title: op.title });
          results.push(r.status === 200 ? { ok: true, relocated: true } : failed(r));
        } else {
          results.push(r.status === 200 ? { ok: true } : failed(r));
        }
      } else if (op.op === 'rename') {
        const r = await run('PATCH', `/api/nodes/${op.id}`, { title: op.title });
        results.push(r.status === 200 ? { ok: true } : failed(r));
      } else if (op.op === 'move') {
        const current = await one<{ parent_id: string | null; title: string }>(db, `SELECT parent_id, title FROM nodes WHERE id = $1`, [op.id]);
        if (current && current.parent_id !== op.expectedParentId && current.parent_id !== op.parentId) {
          results.push({ ok: false, code: 'moved_elsewhere', message: `Someone else moved “${current.title}” first` });
          await notifier.notify({
            type: 'sync_failed',
            userIds: [me.id],
            nodeId: op.id,
            actorId: null,
            data: { reason: 'moved_elsewhere' },
          });
          continue;
        }
        const r = await run('POST', `/api/nodes/${op.id}/move`, { parentId: op.parentId, index: op.index });
        results.push(r.status === 200 ? { ok: true } : failed(r));
      } else {
        const r = await run('DELETE', `/api/nodes/${op.id}`);
        // Already in Trash is fine.
        results.push(r.status === 200 || r.status === 404 ? { ok: true } : failed(r));
      }
    }
    return { results };
  });
}
