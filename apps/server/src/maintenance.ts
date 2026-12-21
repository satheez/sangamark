import type { Db } from './db.js';

/**
 * Hard-deletes rows that were soft-deleted longer ago than the retention
 * period, plus expired sign-ins. Users are never purged, so their names stay
 * on everything they created or edited.
 */
export async function purgeExpired(db: Db, retentionDays: number): Promise<Record<string, number>> {
  const days = [retentionDays];
  const nodes = await db.query(
    `DELETE FROM nodes WHERE deleted_at < now() - make_interval(days => $1)`,
    days,
  );
  const docState = await db.query(
    `DELETE FROM doc_state WHERE deleted_at < now() - make_interval(days => $1)`,
    days,
  );
  const sessions = await db.query(
    `DELETE FROM sessions
      WHERE deleted_at < now() - make_interval(days => $1)
         OR expires_at < now() - make_interval(days => $1)`,
    days,
  );
  const devices = await db.query(
    `DELETE FROM devices d
      WHERE NOT EXISTS (SELECT 1 FROM sessions s WHERE s.device_id = d.id)
        AND d.last_seen_at < now() - make_interval(days => $1)`,
    days,
  );
  return {
    nodes: nodes.rowCount ?? 0,
    docState: docState.rowCount ?? 0,
    sessions: sessions.rowCount ?? 0,
    devices: devices.rowCount ?? 0,
  };
}
