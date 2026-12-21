import nodemailer, { type Transporter } from 'nodemailer';
import { DEFAULT_PREFS, type NotificationItem, type NotificationPrefs, type NotificationType } from '@sangamark/shared';
import { RANK, rankOf } from './access.js';
import type { Config } from './config.js';
import { many, one, type Db, type Queryable } from './db.js';
import type { EventBus } from './events.js';
import { newId } from './ids.js';

/** Sent as soon as they happen; everything else waits for the hourly digest. */
const IMMEDIATE_EMAIL: NotificationType[] = ['mention', 'shared', 'reply'];

export function mergePrefs(stored: Partial<Record<NotificationType, Partial<NotificationPrefs[NotificationType]>>> | null): NotificationPrefs {
  const out = structuredClone(DEFAULT_PREFS);
  for (const [type, channels] of Object.entries(stored ?? {})) {
    if (type in out) Object.assign(out[type as NotificationType], channels);
  }
  return out;
}

interface NotifyInput {
  type: NotificationType;
  userIds: string[];
  nodeId: string | null;
  actorId: string | null;
  data?: Record<string, unknown>;
}

export function createNotifier(config: Config, db: Db, bus: EventBus) {
  const transport: Transporter | null = config.smtpUrl ? nodemailer.createTransport(config.smtpUrl) : null;

  async function toItem(id: string): Promise<NotificationItem | null> {
    const r = await one<{
      id: string;
      type: NotificationType;
      node_id: string | null;
      title: string | null;
      node_type: 'doc' | 'folder' | null;
      actor_id: string | null;
      actor_name: string | null;
      data: Record<string, unknown>;
      created_at: Date;
      read_at: Date | null;
    }>(
      db,
      `SELECT x.id, x.type, x.node_id, n.title, n.type AS node_type, x.actor_id, u.name AS actor_name, x.data, x.created_at, x.read_at
         FROM notifications x LEFT JOIN nodes n ON n.id = x.node_id LEFT JOIN users u ON u.id = x.actor_id
        WHERE x.id = $1`,
      [id],
    );
    if (!r) return null;
    return {
      id: r.id,
      type: r.type,
      node: r.node_id && r.title ? { id: r.node_id, title: r.title, type: r.node_type ?? 'doc' } : null,
      actor: r.actor_id ? { id: r.actor_id, name: r.actor_name ?? 'Removed user' } : null,
      data: r.data,
      createdAt: r.created_at.toISOString(),
      readAt: r.read_at?.toISOString() ?? null,
    };
  }

  /**
   * Notifies each person (never the actor, never someone without access to the item),
   * following their in-app and email preferences.
   */
  async function notify(input: NotifyInput): Promise<void> {
    const targets = [...new Set(input.userIds)].filter((u) => u !== input.actorId);
    for (const userId of targets) {
      const user = await one<{ email: string; name: string; notification_prefs: NotificationPrefs | null }>(
        db,
        `SELECT email, name, notification_prefs FROM users WHERE id = $1 AND deleted_at IS NULL AND disabled_at IS NULL`,
        [userId],
      );
      if (!user) continue;
      if (input.nodeId && (await rankOf(db, userId, input.nodeId)) < RANK.viewer) continue;
      const prefs = mergePrefs(user.notification_prefs)[input.type];
      if (!prefs.app && !prefs.email && !prefs.desktop) continue;
      const id = newId();
      // In-app off but email on: store it as read so it only goes out by email.
      await db.query(
        `INSERT INTO notifications (id, user_id, type, node_id, actor_id, data, read_at, emailed_at, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $5, $5)`,
        [
          id,
          userId,
          input.type,
          input.nodeId,
          input.actorId,
          JSON.stringify(prefs.app || prefs.desktop ? (input.data ?? {}) : { ...input.data, emailOnly: true }),
          prefs.app ? null : new Date(),
          prefs.email && transport ? null : new Date(), // nothing to email
        ],
      );
      const item = await toItem(id);
      if (item && (prefs.app || prefs.desktop)) bus.publish({ type: 'notification', userId, item: { ...item, data: { ...item.data, desktop: prefs.desktop } } });
      if (prefs.email && transport && IMMEDIATE_EMAIL.includes(input.type) && item) {
        void sendEmail(user.email, [item]).then(() =>
          db.query(`UPDATE notifications SET emailed_at = now() WHERE id = $1`, [id]),
        ).catch((err) => console.error('email failed', err));
      }
    }
  }

  /** People told about changes to a document: its owner and its followers. */
  async function watchers(db2: Queryable, nodeId: string): Promise<string[]> {
    const rows = await many<{ user_id: string }>(
      db2,
      `SELECT owner_id AS user_id FROM nodes WHERE id = $1
       UNION SELECT user_id FROM follows WHERE node_id = $1 AND deleted_at IS NULL`,
      [nodeId],
    );
    return rows.map((r) => r.user_id);
  }

  function sentence(n: NotificationItem): string {
    const who = n.actor?.name ?? 'Someone';
    const what = n.node ? `“${n.node.title}”` : 'a document';
    switch (n.type) {
      case 'mention':
        return `${who} mentioned you in ${what}`;
      case 'shared':
        return `${who} shared ${what} with you`;
      case 'reply':
        return `${who} replied to a comment in ${what}`;
      case 'comment':
        return `${who} commented on ${what}`;
      case 'edited':
        return `${who} edited ${what}`;
      case 'restored':
        return `${who} restored an earlier version of ${what}`;
      default:
        return `${what}: changes could not be synced`;
    }
  }

  async function sendEmail(to: string, items: NotificationItem[]) {
    if (!transport || items.length === 0) return;
    const lines = items.map((n) => {
      const link = n.node ? `${config.publicUrl}/${n.node.type === 'doc' ? `d/${n.node.id}` : ''}` : config.publicUrl;
      const extra = typeof n.data.excerpt === 'string' ? `\n  “${n.data.excerpt}”` : '';
      return `• ${sentence(n)}${extra}\n  ${link}`;
    });
    await transport.sendMail({
      from: config.smtpFrom,
      to,
      subject: items.length === 1 ? sentence(items[0]!) : `${items.length} updates in Sangamark`,
      text: `${lines.join('\n\n')}\n\nChange which emails you get in Account settings: ${config.publicUrl}/account`,
    });
  }

  /** Hourly: one email per person with everything not yet emailed. */
  async function sendDigests() {
    if (!transport) return;
    const due = await many<{ user_id: string; email: string; ids: string[] }>(
      db,
      `SELECT x.user_id, u.email, array_agg(x.id ORDER BY x.created_at) AS ids
         FROM notifications x JOIN users u ON u.id = x.user_id
        WHERE x.emailed_at IS NULL AND x.deleted_at IS NULL AND u.deleted_at IS NULL AND u.disabled_at IS NULL
        GROUP BY x.user_id, u.email`,
    );
    for (const d of due) {
      const items = (await Promise.all(d.ids.map(toItem))).filter((x): x is NotificationItem => !!x);
      try {
        await sendEmail(d.email, items);
        await db.query(`UPDATE notifications SET emailed_at = now() WHERE id = ANY($1::uuid[])`, [d.ids]);
      } catch (err) {
        console.error('digest failed', err);
      }
    }
  }

  return { notify, watchers, toItem, sendDigests, emailEnabled: !!transport };
}

export type Notifier = ReturnType<typeof createNotifier>;
