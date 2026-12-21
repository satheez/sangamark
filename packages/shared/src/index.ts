import { z } from 'zod';

// Browsers run with a strict Content-Security-Policy (no eval), so skip zod's compiled fast path there.
if (typeof window !== 'undefined') z.config({ jitless: true });

export const UserRole = z.enum(['admin', 'member']);
export type UserRole = z.infer<typeof UserRole>;

export const NodeType = z.enum(['folder', 'doc']);
export type NodeType = z.infer<typeof NodeType>;

const email = z.string().trim().toLowerCase().pipe(z.email()).pipe(z.string().max(254));
const password = z.string().min(10, 'Use at least 10 characters').max(200);
const personName = z.string().trim().min(1).max(120);
const title = z.string().trim().min(1).max(300);
const uuid = z.uuid();

/* ---------- request bodies ---------- */

export const SetupBody = z.object({ name: personName, email, password });
export type SetupBody = z.infer<typeof SetupBody>;

export const LoginBody = z.object({ email, password: z.string().min(1).max(200) });
export type LoginBody = z.infer<typeof LoginBody>;

export const CreateUserBody = z.object({ name: personName, email, password, role: UserRole.default('member') });
export type CreateUserBody = z.infer<typeof CreateUserBody>;

export const UpdateUserBody = z.object({
  name: personName.optional(),
  role: UserRole.optional(),
  disabled: z.boolean().optional(),
});
export type UpdateUserBody = z.infer<typeof UpdateUserBody>;

export const UpdateMeBody = z.object({
  name: personName.optional(),
  currentPassword: z.string().max(200).optional(),
  newPassword: password.optional(),
});
export type UpdateMeBody = z.infer<typeof UpdateMeBody>;

export const CreateNodeBody = z.object({
  parentId: uuid.nullable(),
  type: NodeType,
  title,
  /** Position among the parent's children; omitted = at the end. */
  index: z.number().int().min(0).optional(),
});
export type CreateNodeBody = z.infer<typeof CreateNodeBody>;

export const RenameNodeBody = z.object({ title });
export type RenameNodeBody = z.infer<typeof RenameNodeBody>;

export const MoveNodeBody = z.object({
  parentId: uuid.nullable(),
  /** Index among the target parent's other children (the moved node excluded). */
  index: z.number().int().min(0),
});
export type MoveNodeBody = z.infer<typeof MoveNodeBody>;

export const SaveDocBody = z.object({
  /** Base64 Yjs update; merged into the stored document (and into open editors). */
  update: z.string().max(20_000_000),
});
export type SaveDocBody = z.infer<typeof SaveDocBody>;

/* ---------- responses ---------- */

export interface UserRef {
  id: string;
  name: string;
}

export interface User {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  avatarUrl: string | null;
  disabled: boolean;
  lastLoginAt: string | null;
  createdAt: string;
  createdBy: UserRef | null;
  updatedAt: string;
  updatedBy: UserRef | null;
}

export interface AuthResult {
  accessToken: string;
  user: User;
}

export interface TreeNode {
  id: string;
  parentId: string | null;
  type: NodeType;
  title: string;
  position: string;
  ownerId: string;
  createdAt: string;
  createdBy: UserRef | null;
  updatedAt: string;
  updatedBy: UserRef | null;
}

export interface TrashItem extends TreeNode {
  deletedAt: string;
  deletedBy: UserRef | null;
  /** Number of items deleted along with this one (its contents). */
  childCount: number;
}

export interface DocContent {
  node: TreeNode;
  /** Base64 Yjs state; empty string for a new document. */
  state: string;
  stateUpdatedAt: string | null;
  stateUpdatedBy: UserRef | null;
}

export interface PresenceUser {
  id: string;
  name: string;
  color: string;
}

/** Events streamed from GET /api/events. */
export type WorkspaceEvent =
  | { type: 'tree' }
  | { type: 'node'; id: string; updatedAt: string; updatedBy: UserRef | null }
  | { type: 'presence'; docId: string; users: PresenceUser[] };

const USER_COLORS = ['#2f5bd3', '#0f8a6a', '#b4531a', '#8a3fbf', '#c2255c', '#2b7a9b', '#6b7a1e', '#a23b2a'];

/** A stable colour per person, used for their avatar and their cursor. */
export function userColor(seed: string): string {
  let h = 0;
  for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return USER_COLORS[h % USER_COLORS.length]!;
}

export interface ApiError {
  error: string;
  message: string;
  details?: unknown;
}

/** Nested view of the flat node list, children sorted by position. */
export interface TreeItem extends TreeNode {
  children?: TreeItem[];
}

export function buildTree(nodes: TreeNode[]): TreeItem[] {
  const byId = new Map<string, TreeItem>();
  for (const n of nodes) byId.set(n.id, n.type === 'folder' ? { ...n, children: [] } : { ...n });
  const roots: TreeItem[] = [];
  for (const item of byId.values()) {
    const parent = item.parentId ? byId.get(item.parentId) : undefined;
    if (parent?.children) parent.children.push(item);
    else roots.push(item);
  }
  const sort = (list: TreeItem[]) => {
    list.sort((a, b) => (a.position < b.position ? -1 : a.position > b.position ? 1 : 0));
    for (const i of list) if (i.children) sort(i.children);
  };
  sort(roots);
  return roots;
}
