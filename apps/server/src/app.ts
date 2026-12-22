import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { ZodError } from 'zod';
import { makeGuards } from './auth.js';
import { createCollab } from './collab.js';
import { EventBus, Presence } from './events.js';
import { eventRoutes } from './routes/events.js';
import { groupRoutes } from './routes/groups.js';
import { historyRoutes } from './routes/history.js';
import { commentRoutes } from './routes/comments.js';
import { notificationRoutes } from './routes/notifications.js';
import { syncRoutes } from './routes/sync.js';
import { fileRoutes } from './routes/files.js';
import { adminRoutes } from './routes/admin.js';
import { createNotifier, type Notifier } from './notify.js';

declare module 'fastify' {
  interface FastifyInstance {
    notifier: Notifier;
  }
}
import { sharingRoutes } from './routes/sharing.js';
import type { Config } from './config.js';
import type { Db } from './db.js';
import { HttpError } from './errors.js';
import { authRoutes } from './routes/auth.js';
import { docRoutes } from './routes/docs.js';
import { nodeRoutes } from './routes/nodes.js';
import { userRoutes } from './routes/users.js';

function securityHeaders(publicUrl: string): Record<string, string> {
  const wsOrigin = publicUrl.replace(/^http/, 'ws');
  return {
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'same-origin',
    'x-frame-options': 'DENY',
    'content-security-policy':
      "default-src 'self'; img-src 'self' data: blob: https:; style-src 'self' 'unsafe-inline'; " +
      `connect-src 'self' ${wsOrigin}; font-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'self'`,
  };
}

export async function buildApp(config: Config, db: Db, opts: { logger?: boolean } = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: opts.logger ?? true,
    trustProxy: config.trustProxy,
    bodyLimit: 2 * 1024 * 1024,
  });

  await app.register(cookie);
  // The desktop apps load the interface from their own origin and call this server directly.
  await app.register(cors, {
    origin: ['tauri://localhost', 'http://tauri.localhost', 'https://tauri.localhost', ...config.extraOrigins],
    allowedHeaders: ['authorization', 'content-type', 'x-sangamark-client'],
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    credentials: false,
  });
  // A generous ceiling per address for the whole API; sign-in routes have tighter limits.
  await app.register(rateLimit, {
    global: true,
    max: 1200,
    timeWindow: '1 minute',
    allowList: (req) => !req.url.startsWith('/api/'),
  });
  await app.register(multipart);

  const headers = securityHeaders(config.publicUrl);
  app.addHook('onSend', async (_req, reply, payload) => {
    for (const [k, v] of Object.entries(headers)) if (!reply.hasHeader(k)) reply.header(k, v);
    return payload;
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ZodError) {
      const first = err.issues[0];
      const field = first?.path.join('.');
      return reply.status(400).send({
        error: 'invalid_input',
        message: first ? `${field ? `${field}: ` : ''}${first.message}` : 'Invalid input',
        details: err.issues,
      });
    }
    if (err instanceof HttpError) {
      return reply.status(err.statusCode).send({ error: err.code, message: err.message });
    }
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500) req.log.error(err);
    return reply.status(status).send({
      error: status === 429 ? 'rate_limited' : status >= 500 ? 'server_error' : 'bad_request',
      message: status === 429 ? 'Too many attempts. Wait a minute and try again.' : status >= 500 ? 'Something went wrong on the server' : (err as Error).message,
    });
  });

  app.get('/health', async () => {
    await db.query('SELECT 1');
    return { ok: true };
  });

  const bus = new EventBus();
  const presence = new Presence(bus);
  const notifier = createNotifier(config, db, bus);
  const collab = createCollab(config, db, bus, presence, notifier);
  app.server.on('upgrade', (req, socket, head) => {
    if (!collab.handleUpgrade(req, socket, head)) socket.destroy();
  });
  // Before the server stops, not after: it waits for open connections. This also saves every open document.
  app.addHook('preClose', async () => {
    await collab.close();
  });

  const deps = { db, config, guards: makeGuards(config, db), bus, presence, collab, notifier };
  await app.register(async (api) => {
    await eventRoutes(api, deps);
    await authRoutes(api, deps);
    await userRoutes(api, deps);
    await nodeRoutes(api, deps);
    await sharingRoutes(api, deps);
    await groupRoutes(api, deps);
    await historyRoutes(api, deps);
    await commentRoutes(api, deps);
    await notificationRoutes(api, deps);
    await syncRoutes(api, deps);
    await fileRoutes(api, deps);
    await adminRoutes(api, deps);
    await docRoutes(api, deps);
  });

  const webDist = config.webDist ? resolve(config.webDist) : null;
  if (webDist && existsSync(resolve(webDist, 'index.html'))) {
    await app.register(fastifyStatic, {
      root: webDist,
      setHeaders: (reply, path) => {
        if (path.includes('/assets/')) reply.header('cache-control', 'public, max-age=31536000, immutable');
      },
    });
    // Client-side routes all load the web app.
    app.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/')) {
        return reply.header('cache-control', 'no-cache').sendFile('index.html');
      }
      return reply.status(404).send({ error: 'not_found', message: 'Not found' });
    });
  } else {
    app.setNotFoundHandler((_req, reply) => reply.status(404).send({ error: 'not_found', message: 'Not found' }));
  }

  app.decorate('notifier', notifier);
  return app;
}
