import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { buildTree, type NodeType, type TreeItem, type TreeNode } from '@sangamark/shared';
import { api, errorMessage } from './api';

interface Workspace {
  nodes: TreeNode[];
  tree: TreeItem[];
  byId: Map<string, TreeNode>;
  loading: boolean;
  error: string | null;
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

  useEffect(() => {
    void reload();
    // Pick up changes made by others until live updates arrive in a later phase.
    const onFocus = () => void reload();
    window.addEventListener('focus', onFocus);
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void reload();
    }, 30_000);
    return () => {
      window.removeEventListener('focus', onFocus);
      clearInterval(timer);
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
    return { nodes, tree: buildTree(nodes), byId, loading, error, reload, create, rename, move, trash, patchLocal };
  }, [nodes, loading, error, reload, create, rename, move, trash, patchLocal]);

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
