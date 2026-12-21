import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { buildTree, type NodeType, type PresenceUser, type TreeItem, type TreeNode, type WorkspaceEvent } from '@sangamark/shared';
import { api, errorMessage, getAccessToken } from './api';

interface Workspace {
  nodes: TreeNode[];
  tree: TreeItem[];
  byId: Map<string, TreeNode>;
  loading: boolean;
  error: string | null;
  /** Who has each document open right now. */
  presence: Record<string, PresenceUser[]>;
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

  const reload = useCallback(async () => {
    try {
      setNodes(await api<TreeNode[]>('/api/nodes'));
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  const [presence, setPresence] = useState<Record<string, PresenceUser[]>>({});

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

    (async () => {
      let delay = 1000;
      let first = true;
      while (!stopped) {
        controller = new AbortController();
        try {
          const token = await getAccessToken();
          const res = await fetch('/api/events', {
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
        } catch {
          if (stopped) return;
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
  }, [reload]);

  const create = useCallback(
    async (parentId: string | null, type: NodeType, title: string) => {
      const node = await api<TreeNode>('/api/nodes', { method: 'POST', body: { parentId, type, title } });
      setNodes((prev) => [...prev, node]);
      return node;
    },
    [],
  );

  const rename = useCallback(async (id: string, title: string) => {
    const node = await api<TreeNode>(`/api/nodes/${id}`, { method: 'PATCH', body: { title } });
    setNodes((prev) => prev.map((n) => (n.id === id ? node : n)));
  }, []);

  const move = useCallback(
    async (id: string, parentId: string | null, index: number) => {
      // Show the drop right away; the server's answer settles the exact position.
      setNodes((prev) => prev.map((n) => (n.id === id ? { ...n, parentId } : n)));
      try {
        await api<TreeNode>(`/api/nodes/${id}/move`, { method: 'POST', body: { parentId, index } });
      } finally {
        await reload();
      }
    },
    [reload],
  );

  const trash = useCallback(
    async (id: string) => {
      await api(`/api/nodes/${id}`, { method: 'DELETE' });
      await reload();
    },
    [reload],
  );

  const patchLocal = useCallback((id: string, changes: Partial<TreeNode>) => {
    setNodes((prev) => prev.map((n) => (n.id === id ? { ...n, ...changes } : n)));
  }, []);

  const value = useMemo<Workspace>(() => {
    const byId = new Map(nodes.map((n) => [n.id, n]));
    return { nodes, tree: buildTree(nodes), byId, loading, error, presence, reload, create, rename, move, trash, patchLocal };
  }, [nodes, loading, error, presence, reload, create, rename, move, trash, patchLocal]);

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
