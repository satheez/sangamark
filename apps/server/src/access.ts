import type { Role } from '@sangamark/shared';
import { many, one, type Queryable } from './db.js';
import { forbidden, notFound } from './errors.js';

/** 0 none, 1 viewer, 2 commenter, 3 editor, 4 owner */
export const RANK = { none: 0, viewer: 1, commenter: 2, editor: 3, owner: 4 } as const;
export type Rank = (typeof RANK)[keyof typeof RANK];

const ROLE_BY_RANK: Record<number, Role> = { 1: 'viewer', 2: 'commenter', 3: 'editor', 4: 'owner' };
export const roleName = (rank: number): Role => ROLE_BY_RANK[rank] ?? 'viewer';

/** The user's role on a node. `withLink` counts "anyone with the link" access (the node was opened by its address). */
export async function rankOf(db: Queryable, userId: string, nodeId: string, withLink = false): Promise<number> {
  const row = await one<{ r: number }>(db, `SELECT sm_role($1, $2, $3) AS r`, [userId, nodeId, withLink]);
  return Number(row?.r ?? 0);
}

/**
 * Throws unless the user holds at least `min` on the node. Someone with no
 * access gets "not found", so the node's existence is not revealed.
 */
export async function requireRank(
  db: Queryable,
  userId: string,
  nodeId: string,
  min: number,
  opts: { withLink?: boolean; message?: string } = {},
): Promise<number> {
  const rank = await rankOf(db, userId, nodeId, opts.withLink ?? false);
  if (rank === 0) throw notFound('This item no longer exists or is not shared with you');
  if (rank < min) throw forbidden(opts.message ?? 'You do not have permission to do this');
  return rank;
}

/** Every live node the user can see in their tree, with their role on it. Link-only access is not listed. */
export async function visibleRanks(db: Queryable, userId: string): Promise<Map<string, number>> {
  const rows = await many<{ id: string; rank: number }>(
    db,
    `WITH RECURSIVE
       my_groups AS (
         SELECT gm.group_id FROM group_members gm JOIN groups g ON g.id = gm.group_id
          WHERE gm.user_id = $1 AND gm.deleted_at IS NULL AND g.deleted_at IS NULL
       ),
       granted AS (
         SELECT node_id, max(rank) AS rank FROM permissions
          WHERE deleted_at IS NULL
            AND (   (principal_type = 'user' AND principal_id = $1)
                 OR (principal_type = 'group' AND principal_id IN (SELECT group_id FROM my_groups))
                 OR  principal_type = 'everyone')
          GROUP BY node_id
       ),
       t AS (
         SELECT n.id,
                greatest(CASE WHEN n.owner_id = $1 THEN 4 ELSE 0 END, coalesce(g.rank, 0))::smallint AS rank
           FROM nodes n LEFT JOIN granted g ON g.node_id = n.id
          WHERE n.parent_id IS NULL AND n.deleted_at IS NULL
         UNION ALL
         SELECT c.id,
                greatest(CASE WHEN c.is_restricted THEN 0 ELSE t.rank END,
                         CASE WHEN c.owner_id = $1 THEN 4 ELSE 0 END,
                         coalesce(g.rank, 0))::smallint
           FROM nodes c JOIN t ON c.parent_id = t.id LEFT JOIN granted g ON g.node_id = c.id
          WHERE c.deleted_at IS NULL
       )
     SELECT id, rank FROM t WHERE rank > 0`,
    [userId],
  );
  return new Map(rows.map((r) => [r.id, Number(r.rank)]));
}

/** Ids of a node and everything inside it (live or not). */
export async function subtreeIds(db: Queryable, nodeId: string): Promise<string[]> {
  const rows = await many<{ id: string }>(
    db,
    `WITH RECURSIVE sub AS (
       SELECT id FROM nodes WHERE id = $1
       UNION ALL
       SELECT n.id FROM nodes n JOIN sub ON n.parent_id = sub.id
     ) SELECT id FROM sub`,
    [nodeId],
  );
  return rows.map((r) => r.id);
}
