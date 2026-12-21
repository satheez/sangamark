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
  // Versions: keep everything for the retention period, then the last one per day for a year.
  // Named versions are kept forever.
  const versions = await db.query(
    `DELETE FROM versions v
      WHERE v.deleted_at < now() - make_interval(days => $1)
         OR (v.kind <> 'named' AND v.created_at < now() - make_interval(days => $1)
             AND (v.created_at < now() - interval '365 days'
                  OR EXISTS (SELECT 1 FROM versions w
                              WHERE w.node_id = v.node_id AND w.deleted_at IS NULL
                                AND date_trunc('day', w.created_at) = date_trunc('day', v.created_at)
                                AND w.created_at > v.created_at)))`,
    days,
  );
  // Change records already captured by a version are no longer needed.
  await db.query(
    `UPDATE doc_updates u SET deleted_at = now()
      WHERE u.deleted_at IS NULL
        AND u.created_at < (SELECT max(created_at) FROM versions v WHERE v.node_id = u.node_id AND v.deleted_at IS NULL)`,
  );
  const docUpdates = await db.query(
    `DELETE FROM doc_updates WHERE deleted_at < now() - make_interval(days => $1)`,
    days,
  );
  return {
    versions: versions.rowCount ?? 0,
    docUpdates: docUpdates.rowCount ?? 0,
    nodes: nodes.rowCount ?? 0,
    docState: docState.rowCount ?? 0,
    sessions: sessions.rowCount ?? 0,
    devices: devices.rowCount ?? 0,
  };
}
