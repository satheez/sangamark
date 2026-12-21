import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AuditEntry, ServerStatus } from '@sangamark/shared';
import { many, one } from '../db.js';
import { ref } from '../rows.js';
import type { RouteDeps } from './types.js';

export const SERVER_VERSION = '0.1.0';
const startedAt = new Date();

export async function adminRoutes(app: FastifyInstance, { db, guards, config, collab, bus, notifier }: RouteDeps) {
  const admin = { preHandler: guards.requireAdmin };

  /** Public: lets the desktop apps check they are new enough for this server. */
  app.get('/api/version', async () => ({ version: SERVER_VERSION, minDesktop: config.minDesktopVersion }));

  app.get('/api/admin/status', admin, async (): Promise<ServerStatus> => {
    const counts = await one<{ active: string; disabled: string; docs: string; folders: string; db_bytes: string; uploads: string }>(
      db,
      `SELECT (SELECT count(*) FROM users WHERE deleted_at IS NULL AND disabled_at IS NULL) AS active,
              (SELECT count(*) FROM users WHERE deleted_at IS NULL AND disabled_at IS NOT NULL) AS disabled,
              (SELECT count(*) FROM nodes WHERE deleted_at IS NULL AND type = 'doc') AS docs,
              (SELECT count(*) FROM nodes WHERE deleted_at IS NULL AND type = 'folder') AS folders,
              pg_database_size(current_database()) AS db_bytes,
              (SELECT coalesce(sum(bytes), 0) FROM attachments WHERE deleted_at IS NULL) AS uploads`,
    );
    let connections = 0;
    collab.hocuspocus.documents.forEach((d) => (connections += d.getConnectionsCount()));
    let backups: ServerStatus['backups'] = null;
    if (config.backupDir) {
      try {
        const names = (await readdir(config.backupDir)).filter((n) => n.startsWith('sangamark-'));
        backups = (
          await Promise.all(
            names.map(async (name) => {
              const s = await stat(join(config.backupDir!, name));
              return { name, bytes: s.size, at: s.mtime.toISOString() };
            }),
          )
        ).sort((a, b) => b.at.localeCompare(a.at)).slice(0, 20);
      } catch {
        backups = [];
      }
    }
    return {
      version: SERVER_VERSION,
      startedAt: startedAt.toISOString(),
      users: { active: Number(counts?.active ?? 0), disabled: Number(counts?.disabled ?? 0) },
      documents: Number(counts?.docs ?? 0),
      folders: Number(counts?.folders ?? 0),
      databaseBytes: Number(counts?.db_bytes ?? 0),
      uploadsBytes: Number(counts?.uploads ?? 0),
      openDocuments: collab.hocuspocus.documents.size,
      liveConnections: connections,
      eventStreams: bus.size,
      emailEnabled: notifier.emailEnabled,
      backups,
    };
  });

  /** The audit log, newest first: sign-ins, member changes, sharing, deletions. */
  app.get('/api/admin/audit', admin, async (req): Promise<AuditEntry[]> => {
    const q = z
      .object({ before: z.iso.datetime().optional(), action: z.string().max(60).optional(), limit: z.coerce.number().int().min(1).max(500).default(100) })
      .parse(req.query);
    const rows = await many<{
      id: string;
      action: string;
      created_by: string | null;
      actor_name: string | null;
      target_type: string | null;
      target_id: string | null;
      ip: string | null;
      details: Record<string, unknown>;
      created_at: Date;
    }>(
      db,
      `SELECT a.id, a.action, a.created_by, u.name AS actor_name, a.target_type, a.target_id, a.ip, a.details, a.created_at
         FROM audit_log a LEFT JOIN users u ON u.id = a.created_by
        WHERE ($1::timestamptz IS NULL OR a.created_at < $1) AND ($2::text IS NULL OR a.action LIKE $2 || '%')
        ORDER BY a.created_at DESC LIMIT $3`,
      [q.before ?? null, q.action ?? null, q.limit],
    );
    return rows.map((r) => ({
      id: r.id,
      action: r.action,
      actor: ref(r.created_by, r.actor_name),
      targetType: r.target_type,
      targetId: r.target_id,
      ip: r.ip,
      details: r.details,
      at: r.created_at.toISOString(),
    }));
  });
}
