import { z } from 'zod';

// Browsers run with a strict Content-Security-Policy (no eval), so skip zod's compiled fast path there.
if (typeof window !== 'undefined') z.config({ jitless: true });

export const UserRole = z.enum(['admin', 'member']);
export type UserRole = z.infer<typeof UserRole>;

export const NodeType = z.enum(['folder', 'doc']);
export type NodeType = z.infer<typeof NodeType>;

/** A person's access to a document or folder, lowest to highest. */
export const Role = z.enum(['viewer', 'commenter', 'editor', 'owner']);
export type Role = z.infer<typeof Role>;
/** Roles that can be granted (ownership is transferred, not granted). */
export const GrantRole = z.enum(['viewer', 'commenter', 'editor']);
export type GrantRole = z.infer<typeof GrantRole>;

export const ROLE_RANK: Record<Role, number> = { viewer: 1, commenter: 2, editor: 3, owner: 4 };
export const atLeast = (role: Role | undefined, min: Role) => !!role && ROLE_RANK[role] >= ROLE_RANK[min];

const email = z.string().trim().toLowerCase().pipe(z.email()).pipe(z.string().max(254));
const password = z.string().min(10, 'Use at least 10 characters').max(200);
const personName = z.string().trim().min(1).max(120);
const title = z.string().trim().min(1).max(300);
const uuid = z.uuid();

/* ---------- request bodies ---------- */

export const SetupBody = z.object({ name: personName, email, password });
export type SetupBody = z.infer<typeof SetupBody>;

export const LoginBody = z.object({
  email,
  password: z.string().min(1).max(200),
  /** Two-step sign-in code, when the account has it turned on. */
  code: z.string().max(10).optional(),
});
export type LoginBody = z.infer<typeof LoginBody>;

export const CreateUserBody = z.object({ name: personName, email, password, role: UserRole.default('member') });
export type CreateUserBody = z.infer<typeof CreateUserBody>;

export const UpdateUserBody = z.object({
  name: personName.optional(),
  role: UserRole.optional(),
  disabled: z.boolean().optional(),
  /** Turns off someone's two-step sign-in (they lost their phone). */
  resetTwoStep: z.literal(true).optional(),
});
export type UpdateUserBody = z.infer<typeof UpdateUserBody>;

export const UpdateMeBody = z.object({
  name: personName.optional(),
  currentPassword: z.string().max(200).optional(),
  newPassword: password.optional(),
});
export type UpdateMeBody = z.infer<typeof UpdateMeBody>;

export const CreateNodeBody = z.object({
  /** Set by the desktop apps, which create items offline; repeating a create with the same id is safe. */
  id: uuid.optional(),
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

export const GrantBody = z.discriminatedUnion('principalType', [
  z.object({ principalType: z.literal('user'), principalId: uuid, role: GrantRole }),
  z.object({ principalType: z.literal('group'), principalId: uuid, role: GrantRole }),
  z.object({ principalType: z.literal('everyone'), role: GrantRole }),
]);
export type GrantBody = z.infer<typeof GrantBody>;

export const UpdateSharingBody = z.object({
  /** Access for anyone signed in to this server who has the link; null turns it off. */
  linkRole: GrantRole.nullable().optional(),
  /** Stop inheriting access from the folders above (owner only). */
  isRestricted: z.boolean().optional(),
  /** Let editors share with others (owner only). */
  editorsCanShare: z.boolean().optional(),
});
export type UpdateSharingBody = z.infer<typeof UpdateSharingBody>;

export const TransferOwnerBody = z.object({ userId: uuid });

export const GroupBody = z.object({
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(300).optional(),
});
export const GroupMembersBody = z.object({ userIds: z.array(uuid).max(1000) });

export const NotificationType = z.enum(['mention', 'shared', 'reply', 'comment', 'edited', 'restored', 'sync_failed']);
export type NotificationType = z.infer<typeof NotificationType>;
export const Channels = z.object({ app: z.boolean(), desktop: z.boolean(), email: z.boolean() });
export type Channels = z.infer<typeof Channels>;
export type NotificationPrefs = Record<NotificationType, Channels>;

/** Defaults for each kind of notification; people change them in Account settings. */
export const DEFAULT_PREFS: NotificationPrefs = {
  mention: { app: true, desktop: true, email: true },
  shared: { app: true, desktop: false, email: true },
  reply: { app: true, desktop: true, email: false },
  comment: { app: true, desktop: false, email: false },
  edited: { app: true, desktop: false, email: false },
  restored: { app: true, desktop: false, email: false },
  sync_failed: { app: true, desktop: true, email: false },
};
export const PrefsBody = z.partialRecord(NotificationType, Channels.partial());

export const CommentAnchor = z.object({
  /** Base64 Yjs relative positions of the start and end of the commented text. */
  from: z.string().max(2000),
  to: z.string().max(2000),
  quote: z.string().max(2000),
});
export type CommentAnchor = z.infer<typeof CommentAnchor>;
export const NewThreadBody = z.object({
  body: z.string().trim().min(1).max(10_000),
  mentions: z.array(uuid).max(50).default([]),
  anchor: CommentAnchor.nullable().default(null),
});
export const ReplyBody = z.object({ body: z.string().trim().min(1).max(10_000), mentions: z.array(uuid).max(50).default([]) });
export const EditCommentBody = z.object({ body: z.string().trim().min(1).max(10_000) });

export const SaveDocBody = z.object({
  /** Base64 Yjs update; merged into the stored document (and into open editors). */
  update: z.string().max(20_000_000),
  /** Changes made offline in a desktop app: saved as an offline-merge version. */
  offline: z.boolean().optional(),
});

/** Folder changes made offline, replayed in order when the desktop app reconnects. */
export const SyncOp = z.discriminatedUnion('op', [
  z.object({ op: z.literal('create'), id: uuid, parentId: uuid.nullable(), type: NodeType, title }),
  z.object({ op: z.literal('rename'), id: uuid, title }),
  z.object({ op: z.literal('move'), id: uuid, parentId: uuid.nullable(), expectedParentId: uuid.nullable(), index: z.number().int().min(0) }),
  z.object({ op: z.literal('trash'), id: uuid }),
]);
export type SyncOp = z.infer<typeof SyncOp>;
export const SyncOpsBody = z.object({ ops: z.array(SyncOp).max(1000) });

export type SyncResult =
  | { ok: true; relocated?: boolean }
  | { ok: false; code: string; message: string };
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
  twoStep: boolean;
  lastLoginAt: string | null;
  createdAt: string;
  createdBy: UserRef | null;
  updatedAt: string;
  updatedBy: UserRef | null;
}

export interface AuthResult {
  accessToken: string;
  user: User;
  /** Only for the desktop apps, which keep it in the system keychain. */
  refreshToken?: string;
}

export interface TreeNode {
  id: string;
  parentId: string | null;
  type: NodeType;
  title: string;
  position: string;
  ownerId: string;
  owner: UserRef | null;
  /** The signed-in person's role on this item. */
  role: Role;
  /** Shared with anyone besides the owner, directly on this item. */
  shared: boolean;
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

export interface Principal {
  type: 'user' | 'group' | 'everyone' | 'link';
  id: string | null;
  name: string;
  email?: string;
}

export interface Grant {
  id: string;
  principal: Principal;
  role: GrantRole;
  /** Set when the access comes from a folder above. */
  inheritedFrom: { id: string; title: string } | null;
  grantedBy: UserRef | null;
  grantedAt: string;
}

export interface Sharing {
  node: TreeNode;
  owner: UserRef & { email: string | null };
  grants: Grant[];
  linkRole: GrantRole | null;
  isRestricted: boolean;
  editorsCanShare: boolean;
  /** Whether the signed-in person can change sharing. */
  canManage: boolean;
}

export interface DirectoryEntry {
  users: { id: string; name: string; email: string }[];
  groups: { id: string; name: string; memberCount: number }[];
}

export interface Group {
  id: string;
  name: string;
  description: string;
  members: { id: string; name: string; email: string }[];
  createdAt: string;
  createdBy: UserRef | null;
  updatedAt: string;
  updatedBy: UserRef | null;
}

export type VersionKind = 'auto' | 'named' | 'restore' | 'before-restore' | 'offline-merge';

export interface VersionSummary {
  id: string;
  kind: VersionKind;
  name: string | null;
  createdAt: string;
  createdBy: UserRef | null;
  /** People whose edits are in this version. */
  contributors: UserRef[];
}

export interface VersionDetail extends VersionSummary {
  /** ProseMirror JSON of the document body. */
  content: unknown;
  markdown: string;
  /** Markdown of the version before this one, for showing what changed. */
  previousMarkdown: string;
}

export interface ActivityEntry {
  id: string;
  node: { id: string; title: string };
  /** created, edited, renamed, moved, trashed, restored, shared, unshared, role_changed, link_changed, restricted, owner_changed, version_named, version_restored */
  action: string;
  details: Record<string, unknown>;
  actor: UserRef | null;
  /** For edits: the start and end of the editing session. */
  startedAt: string;
  endedAt: string;
}

export interface CommentItem {
  id: string;
  body: string;
  mentions: UserRef[];
  author: UserRef | null;
  createdAt: string;
  updatedAt: string;
  edited: boolean;
}

export interface CommentThread {
  id: string;
  anchor: CommentAnchor | null;
  resolvedAt: string | null;
  resolvedBy: UserRef | null;
  comments: CommentItem[];
}

export interface NotificationItem {
  id: string;
  type: NotificationType;
  node: { id: string; title: string; type: NodeType } | null;
  actor: UserRef | null;
  data: Record<string, unknown>;
  createdAt: string;
  readAt: string | null;
}

export interface NotificationList {
  items: NotificationItem[];
  unread: number;
}

export interface ServerStatus {
  version: string;
  startedAt: string;
  users: { active: number; disabled: number };
  documents: number;
  folders: number;
  databaseBytes: number;
  uploadsBytes: number;
  openDocuments: number;
  liveConnections: number;
  eventStreams: number;
  emailEnabled: boolean;
  backups: { name: string; bytes: number; at: string }[] | null;
}

export interface AuditEntry {
  id: string;
  action: string;
  actor: UserRef | null;
  targetType: string | null;
  targetId: string | null;
  ip: string | null;
  details: Record<string, unknown>;
  at: string;
}

export interface PresenceUser {
  id: string;
  name: string;
  color: string;
}

/** Events streamed from GET /api/events. */
export type WorkspaceEvent =
  | { type: 'tree' }
  | { type: 'notification'; userId: string; item: NotificationItem }
  | { type: 'comments'; docId: string }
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
