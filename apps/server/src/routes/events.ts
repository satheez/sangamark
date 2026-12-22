import type { FastifyInstance } from 'fastify';
import type { WorkspaceEvent } from '@sangamark/shared';
import { visibleRanks } from '../access.js';
import { authenticateToken, currentUser } from '../auth.js';
import type { RouteDeps } from './types.js';

const HEARTBEAT_MS = 25_000;
const RECHECK_MS = 60_000;

/**
 * Server-sent events: tree changes, edit times and who has which document open.
 * Clients read it with fetch (so the access token travels in a header).
 */
export async function eventRoutes(app: FastifyInstance, { db, config, guards, bus, presence }: RouteDeps) {
  const open = new Set<() => void>();
  // Before the server stops, not after: it waits for open connections, and these never end by themselves.
  app.addHook('preClose', async () => {
    for (const close of [...open]) close();
  });

  app.get('/api/events', { preHandler: guards.requireUser }, async (req, reply) => {
    const me = currentUser(req);
    const token = (req.headers.authorization ?? '').slice(7);
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      // Taking over the reply skips the usual step that sends these (cross-origin access for the desktop apps).
      ...(reply.getHeaders() as Record<string, string>),
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });

    const write = (e: WorkspaceEvent | { type: 'hello'; presence: Record<string, unknown> }) => {
      res.write(`data: ${JSON.stringify(e)}\n\n`);
    };
    // Only tell people about documents they can see.
    let visible = await visibleRanks(db, me.id);
    let refreshing: ReturnType<typeof setTimeout> | null = null;
    const refreshVisible = () => {
      if (refreshing) return;
      refreshing = setTimeout(async () => {
        refreshing = null;
        visible = await visibleRanks(db, me.id).catch(() => visible);
      }, 100);
    };
    const snapshot = Object.fromEntries(Object.entries(presence.snapshot()).filter(([docId]) => visible.has(docId)));
    write({ type: 'hello', presence: snapshot });

    const unsubscribe = bus.subscribe((e) => {
      if (e.type === 'tree') {
        refreshVisible();
        write(e);
      } else if (e.type === 'node') {
        if (visible.has(e.id)) write(e);
      } else if (e.type === 'presence') {
        if (visible.has(e.docId)) write(e);
      } else if (e.type === 'notification') {
        if (e.userId === me.id) write(e);
      } else if (e.type === 'comments') {
        if (visible.has(e.docId)) write(e);
      }
    });
    const heartbeat = setInterval(() => res.write(': ping\n\n'), HEARTBEAT_MS);
    // End the stream when the sign-in ends; the client reconnects with a fresh token.
    const recheck = setInterval(async () => {
      const user = await authenticateToken(config, db, token).catch(() => null);
      if (!user || user === 'expired' || user.id !== me.id) close();
    }, RECHECK_MS);

    let closed = false;
    function close() {
      if (closed) return;
      closed = true;
      open.delete(close);
      unsubscribe();
      if (refreshing) clearTimeout(refreshing);
      clearInterval(heartbeat);
      clearInterval(recheck);
      res.end(() => req.raw.socket.end());
    }
    open.add(close);
    req.raw.on('close', close);
  });
}
