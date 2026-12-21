import type { FastifyInstance } from 'fastify';
import type { WorkspaceEvent } from '@sangamark/shared';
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
  app.addHook('onClose', async () => {
    for (const close of [...open]) close();
  });

  app.get('/api/events', { preHandler: guards.requireUser }, async (req, reply) => {
    const me = currentUser(req);
    const token = (req.headers.authorization ?? '').slice(7);
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });

    const send = (e: WorkspaceEvent | { type: 'hello'; presence: Record<string, unknown> }) => {
      res.write(`data: ${JSON.stringify(e)}\n\n`);
    };
    send({ type: 'hello', presence: presence.snapshot() });

    const unsubscribe = bus.subscribe(send);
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
      clearInterval(heartbeat);
      clearInterval(recheck);
      res.end();
    }
    open.add(close);
    req.raw.on('close', close);
  });
}
