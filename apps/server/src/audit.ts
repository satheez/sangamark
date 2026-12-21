import type { Queryable } from './db.js';
import { newId } from './ids.js';

export interface AuditEntry {
  action: string;
  actorId: string | null;
  targetType?: string;
  targetId?: string | null;
  ip?: string | null;
  details?: Record<string, unknown>;
}

export async function audit(db: Queryable, e: AuditEntry): Promise<void> {
  await db.query(
    `INSERT INTO audit_log (id, action, target_type, target_id, ip, details, created_by, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $7)`,
    [newId(), e.action, e.targetType ?? null, e.targetId ?? null, e.ip ?? null, JSON.stringify(e.details ?? {}), e.actorId],
  );
}
