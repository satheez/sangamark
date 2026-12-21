import type { Role, TreeNode, TrashItem, User, UserRef } from '@sangamark/shared';
import { roleName } from './access.js';

/** SQL that selects a user with the names of who created and last updated it. */
export const USER_SELECT = `
  SELECT u.id, u.email, u.name, u.role, u.avatar_url, u.disabled_at, u.last_login_at, u.totp_enabled_at,
         u.created_at, u.created_by, cb.name AS created_by_name,
         u.updated_at, u.updated_by, ub.name AS updated_by_name
    FROM users u
    LEFT JOIN users cb ON cb.id = u.created_by
    LEFT JOIN users ub ON ub.id = u.updated_by`;

export interface UserRow {
  id: string;
  email: string;
  name: string;
  role: 'admin' | 'member';
  avatar_url: string | null;
  disabled_at: Date | null;
  last_login_at: Date | null;
  totp_enabled_at: Date | null;
  created_at: Date;
  created_by: string | null;
  created_by_name: string | null;
  updated_at: Date;
  updated_by: string | null;
  updated_by_name: string | null;
}

export const ref = (id: string | null, name: string | null): UserRef | null =>
  id ? { id, name: name ?? 'Removed user' } : null;

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export function toUser(r: UserRow): User {
  return {
    id: r.id,
    email: r.email,
    name: r.name,
    role: r.role,
    avatarUrl: r.avatar_url,
    disabled: r.disabled_at !== null,
    twoStep: r.totp_enabled_at !== null,
    lastLoginAt: iso(r.last_login_at),
    createdAt: r.created_at.toISOString(),
    createdBy: ref(r.created_by, r.created_by_name),
    updatedAt: r.updated_at.toISOString(),
    updatedBy: ref(r.updated_by, r.updated_by_name),
  };
}

/** SQL that selects nodes with creator and last-editor names. Alias: n. */
export const NODE_SELECT = `
  SELECT n.id, n.parent_id, n.type, n.title, n.position, n.owner_id, ow.name AS owner_name,
         n.is_restricted, n.editors_can_share,
         EXISTS (SELECT 1 FROM permissions p WHERE p.node_id = n.id AND p.deleted_at IS NULL) AS shared,
         n.created_at, n.created_by, cb.name AS created_by_name,
         n.updated_at, n.updated_by, ub.name AS updated_by_name,
         n.deleted_at, n.deleted_by, db.name AS deleted_by_name
    FROM nodes n
    LEFT JOIN users ow ON ow.id = n.owner_id
    LEFT JOIN users cb ON cb.id = n.created_by
    LEFT JOIN users ub ON ub.id = n.updated_by
    LEFT JOIN users db ON db.id = n.deleted_by`;

export interface NodeRow {
  id: string;
  parent_id: string | null;
  type: 'folder' | 'doc';
  title: string;
  position: string;
  owner_id: string;
  owner_name: string | null;
  is_restricted: boolean;
  editors_can_share: boolean;
  shared: boolean;
  created_at: Date;
  created_by: string | null;
  created_by_name: string | null;
  updated_at: Date;
  updated_by: string | null;
  updated_by_name: string | null;
  deleted_at: Date | null;
  deleted_by: string | null;
  deleted_by_name: string | null;
}

/** `rank` is the signed-in person's access (see access.ts). */
export function toNode(r: NodeRow, rank: number): TreeNode {
  const role: Role = roleName(rank);
  return {
    id: r.id,
    parentId: r.parent_id,
    type: r.type,
    title: r.title,
    position: r.position,
    ownerId: r.owner_id,
    owner: ref(r.owner_id, r.owner_name),
    role,
    shared: r.shared,
    createdAt: r.created_at.toISOString(),
    createdBy: ref(r.created_by, r.created_by_name),
    updatedAt: r.updated_at.toISOString(),
    updatedBy: ref(r.updated_by, r.updated_by_name),
  };
}

export function toTrashItem(r: NodeRow & { child_count: string | number; rank: number }): TrashItem {
  return {
    ...toNode(r, Number(r.rank)),
    deletedAt: (r.deleted_at as Date).toISOString(),
    deletedBy: ref(r.deleted_by, r.deleted_by_name),
    childCount: Number(r.child_count),
  };
}
