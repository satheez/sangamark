import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { buildTree, type NodeType, type NotificationItem, type NotificationList, type PresenceUser, type TreeItem, type TreeNode, type WorkspaceEvent } from '@sangamark/shared';
import { api, ApiFailure, errorMessage, getAccessToken, refreshSession } from './api';
import { useAuth } from './auth';
import { isDesktop, serverUrl } from './platform';
import { inOrder, offlineStore, syncEngine } from './offline';
import type { SyncReport } from '@sangamark/sync';

interface Workspace {
  nodes: TreeNode[];
  tree: TreeItem[];
  byId: Map<string, TreeNode>;
  loading: boolean;
  error: string | null;
  /** Who has each document open right now. */
  presence: Record<string, PresenceUser[]>;
  /** Bumped when a document's comments change, so open panels reload. */
  commentsTick: Record<string, number>;
  notifications: NotificationItem[];
  unread: number;
  markRead: (ids?: string[]) => Promise<void>;
  /** Desktop: what the last sync after being offline could not do. */
  lastSync: SyncReport | null;
  clearLastSync: () => void;
  reload: () => Promise<void>;
  create: (parentId: string | null, type: NodeType, title: string) => Promise<TreeNode>;
  rename: (id: string, title: string) => Promise<void>;
  move: (id: string, parentId: string | null, index: number) => Promise<void>;
  trash: (id: string) => Promise<void>;
  /** Local-only title change, used while typing a document title. */
  patchLocal: (id: string, changes: Partial<TreeNode>) => void;
}

const WorkspaceContext = createContext<Workspace | null>(null);

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const [nodes, setNodes] = useState<TreeNode[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const { offline, setOffline, user } = useAuth();
  const [lastSync, setLastSync] = useState<SyncReport | null>(null);

  const reload = useCallback(async () => {
    try {
      if (isDesktop && offline) {
        setNodes(await offlineStore().loadTree());
        setError(null);
        return;
      }
      const list = await api<TreeNode[]>('/api/nodes');
      setNodes(list);
      setError(null);
      if (isDesktop) void offlineStore().saveTree(list);
    } catch (err) {
      if (isDesktop && err instanceof ApiFailure && err.status === 0) {
        setOffline(true);
        setNodes(await offlineStore().loadTree());
      } else setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [offline, setOffline]);

  // Desktop, offline: check for the server every 10 seconds; on return, send what was done offline.
  useEffect(() => {
    if (!isDesktop || !offline) return;
    let stopped = false;
    const timer = setInterval(async () => {
      try {
        const res = await fetch(`${serverUrl()}/health`);
        if (!res.ok || stopped) return;
        if (!(await refreshSession())) return;
        const report = await inOrder(() => syncEngine().syncAll());
        await offlineStore().prune();
        if (report.opsFailed.length || report.docsRefused.length || report.relocated.length || report.docsRecovered.length) setLastSync(report);
        setOffline(false);
      } catch {
        /* still offline */
      }
    }, 10_000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [offline, setOffline]);

  // Desktop, starting online: send anything left over from the last time the app was open.
  useEffect(() => {
    if (!isDesktop || offline) return;
    (async () => {
      const waiting = await offlineStore().listPending();
      if (!waiting.docs.length && !waiting.folderChanges) return;
      const report = await inOrder(() => syncEngine().syncAll());
      if (report.opsFailed.length || report.docsRefused.length || report.relocated.length || report.docsRecovered.length) setLastSync(report);
      await reload();
    })().catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, when the app opens
  }, []);

  const [presence, setPresence] = useState<Record<string, PresenceUser[]>>({});
  const [commentsTick, setCommentsTick] = useState<Record<string, number>>({});
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [unread, setUnread] = useState(0);

  const loadNotifications = useCallback(async () => {
    try {
      const list = await api<NotificationList>('/api/notifications');
      setNotifications(list.items);
      setUnread(list.unread);
    } catch {
      /* the bell just stays as it was */
    }
  }, []);

  const markRead = useCallback(async (ids?: string[]) => {
    const now = new Date().toISOString();
    setNotifications((prev) => prev.map((n) => (!ids || ids.includes(n.id) ? { ...n, readAt: n.readAt ?? now } : n)));
    setUnread((u) => (ids ? Math.max(0, u - ids.length) : 0));
    await api('/api/notifications/read', { method: 'POST', body: ids ? { ids } : {} }).catch(() => {});
  }, []);

  useEffect(() => {
    if (!(isDesktop && offline)) void loadNotifications();
  }, [loadNotifications, offline]);

  useEffect(() => {
    void reload();
    const onFocus = () => void reload();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [reload]);

  // Live workspace events: tree changes, edit times, who is where.
  useEffect(() => {
    let stopped = false;
    let controller: AbortController | null = null;
    let reloadTimer: ReturnType<typeof setTimeout> | undefined;
    const scheduleReload = () => {
      clearTimeout(reloadTimer);
      reloadTimer = setTimeout(() => void reload(), 150);
    };

    const handle = (e: WorkspaceEvent | { type: 'hello'; presence: Record<string, PresenceUser[]> }) => {
      if (e.type === 'hello') setPresence(e.presence);
      else if (e.type === 'notification') {
        if (!e.item.readAt) {
          setNotifications((prev) => [e.item, ...prev.filter((n) => n.id !== e.item.id)].slice(0, 50));
          setUnread((u) => u + 1);
        }
        showDesktopNotification(e.item);
      } else if (e.type === 'comments') setCommentsTick((t) => ({ ...t, [e.docId]: (t[e.docId] ?? 0) + 1 }));
      else if (e.type === 'tree') scheduleReload();
      else if (e.type === 'node')
        setNodes((prev) => prev.map((n) => (n.id === e.id ? { ...n, updatedAt: e.updatedAt, updatedBy: e.updatedBy } : n)));
      else if (e.type === 'presence')
        setPresence((prev) => {
          const next = { ...prev };
          if (e.users.length) next[e.docId] = e.users;
          else delete next[e.docId];
          return next;
        });
    };

    if (isDesktop && offline) return;
    (async () => {
      let delay = 1000;
      let first = true;
      while (!stopped) {
        controller = new AbortController();
        try {
          const token = await getAccessToken();
          const res = await fetch(`${serverUrl()}/api/events`, {
            headers: { authorization: `Bearer ${token}` },
            signal: controller.signal,
          });
          if (!res.ok || !res.body) throw new Error(`events ${res.status}`);
          if (!first) scheduleReload(); // catch up on anything missed while disconnected
          first = false;
          delay = 1000;
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let cut: number;
            while ((cut = buffer.indexOf('\n\n')) >= 0) {
              const block = buffer.slice(0, cut);
              buffer = buffer.slice(cut + 2);
              const line = block.split('\n').find((l) => l.startsWith('data: '));
              if (line) handle(JSON.parse(line.slice(6)));
            }
          }
        } catch (err) {
          if (stopped) return;
          // Desktop: no answer at all means the server is out of reach; reloading switches to the offline copy.
          if (isDesktop && err instanceof TypeError) void reload();
        }
        await new Promise((r) => setTimeout(r, delay));
        delay = Math.min(delay * 2, 30_000);
      }
    })();

    return () => {
      stopped = true;
      clearTimeout(reloadTimer);
      controller?.abort();
    };
  }, [reload, offline]);

  const create = useCallback(
    async (parentId: string | null, type: NodeType, title: string) => {
      if (isDesktop && offline && user) {
        const node = await syncEngine().createOffline(parentId, type, title, { id: user.id, name: user.name });
        setNodes((prev) => [...prev, node]);
        return node;
      }
      const node = await api<TreeNode>('/api/nodes', { method: 'POST', body: { parentId, type, title } });
      setNodes((prev) => [...prev, node]);
      return node;
    },
    [offline, user],
  );

  const rename = useCallback(async (id: string, title: string) => {
    if (isDesktop && offline) {
      await syncEngine().renameOffline(id, title);
      setNodes((prev) => prev.map((n) => (n.id === id ? { ...n, title } : n)));
      return;
    }
    const node = await api<TreeNode>(`/api/nodes/${id}`, { method: 'PATCH', body: { title } });
    setNodes((prev) => prev.map((n) => (n.id === id ? node : n)));
  }, [offline]);

  const move = useCallback(
    async (id: string, parentId: string | null, index: number) => {
      // Show the drop right away; the server's answer settles the exact position.
      setNodes((prev) => prev.map((n) => (n.id === id ? { ...n, parentId } : n)));
      if (isDesktop && offline) {
        await syncEngine().moveOffline(id, parentId, index);
        return;
      }
      try {
        await api<TreeNode>(`/api/nodes/${id}/move`, { method: 'POST', body: { parentId, index } });
      } finally {
        await reload();
      }
    },
    [reload, offline],
  );

  const trash = useCallback(
    async (id: string) => {
      if (isDesktop && offline) {
        await syncEngine().trashOffline(id);
        await reload();
        return;
      }
      await api(`/api/nodes/${id}`, { method: 'DELETE' });
      await reload();
    },
    [reload, offline],
  );

  const patchLocal = useCallback((id: string, changes: Partial<TreeNode>) => {
    setNodes((prev) => prev.map((n) => (n.id === id ? { ...n, ...changes } : n)));
  }, []);

  const value = useMemo<Workspace>(() => {
    const byId = new Map(nodes.map((n) => [n.id, n]));
    return {
      nodes, tree: buildTree(nodes), byId, loading, error, presence, commentsTick, notifications, unread, markRead,
      lastSync, clearLastSync: () => setLastSync(null),
      reload, create, rename, move, trash, patchLocal,
    };
  }, [nodes, loading, error, presence, commentsTick, notifications, unread, markRead, lastSync, reload, create, rename, move, trash, patchLocal]);

  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}

export function useWorkspace(): Workspace {
  const ctx = useContext(WorkspaceContext);
  if (!ctx) throw new Error('useWorkspace outside WorkspaceProvider');
  return ctx;
}

/** Folder names from the top level down to (not including) the node. */
export function breadcrumbs(byId: Map<string, TreeNode>, id: string): TreeNode[] {
  const trail: TreeNode[] = [];
  let cur = byId.get(id)?.parentId ?? null;
  while (cur) {
    const n = byId.get(cur);
    if (!n) break;
    trail.unshift(n);
    cur = n.parentId;
  }
  return trail;
}

/** A system notification when the tab is in the background and the person turned these on. */
function showDesktopNotification(item: NotificationItem) {
  if (!item.data.desktop || typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  if (document.visibilityState === 'visible' && document.hasFocus()) return;
  const n = new Notification(notificationText(item), {
    body: typeof item.data.excerpt === 'string' ? item.data.excerpt : undefined,
    tag: item.id,
  });
  n.onclick = () => {
    window.focus();
    if (item.node?.type === 'doc') location.assign(notificationHref(item));
  };
}

export function notificationText(n: NotificationItem): string {
  const who = n.actor?.name ?? 'Someone';
  const what = n.node ? `“${n.node.title}”` : 'a document';
  switch (n.type) {
    case 'mention':
      return `${who} mentioned you in ${what}`;
    case 'shared':
      return `${who} shared ${what} with you`;
    case 'reply':
      return `${who} replied in ${what}`;
    case 'comment':
      return `${who} commented on ${what}`;
    case 'edited':
      return `${who} edited ${what}`;
    case 'restored':
      return `${who} restored an earlier version of ${what}`;
    default:
      return `Changes to ${what} could not be synced`;
  }
}

export function notificationHref(n: NotificationItem): string {
  if (!n.node) return '/';
  if (n.node.type !== 'doc') return '/';
  const thread = typeof n.data.threadId === 'string' ? `?comment=${n.data.threadId}` : '';
  return `/d/${n.node.id}${thread}`;
}
