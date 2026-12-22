import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Tree, type NodeApi, type NodeRendererProps, type TreeApi } from 'react-arborist';
import { ChevronRight, FilePlus, FileText, Folder, FolderOpen, FolderPlus, History, MoreHorizontal, Pencil, Trash2, UserPlus, Users } from 'lucide-react';
import { atLeast, type TreeItem, type TreeNode } from '@sangamark/shared';
import { errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useWorkspace } from '../lib/workspace';
import { useMenu } from './Menu';
import { confirmDialog } from './Dialogs';

const OPEN_KEY = 'sangamark.tree.open';
export const MINE = '__mine';
export const SHARED = '__shared';
const INDENT = 14;

/** A tree row: a real item, or one of the two section headings. */
type Item = TreeItem & { section?: boolean };

function loadOpenState(): Record<string, boolean> {
  try {
    return { ...JSON.parse(localStorage.getItem(OPEN_KEY) ?? '{}'), [MINE]: true, [SHARED]: true };
  } catch {
    return { [MINE]: true, [SHARED]: true };
  }
}

function section(id: string, title: string, children: Item[]): Item {
  return {
    id,
    title,
    children,
    section: true,
    parentId: null,
    type: 'folder',
    position: '',
    ownerId: '',
    owner: null,
    role: 'viewer',
    shared: false,
    createdAt: '',
    createdBy: null,
    updatedAt: '',
    updatedBy: null,
  };
}

/** The item and the folders above it, nearest first. */
function ancestors(byId: Map<string, TreeNode>, id: string | null): TreeNode[] {
  const out: TreeNode[] = [];
  let cur = id ? byId.get(id) : undefined;
  while (cur) {
    out.push(cur);
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  return out;
}

interface Props {
  activeId: string | null;
  onOpenDoc: (id: string) => void;
  onFolderFocus: (id: string | null) => void;
  /** Node id to put into rename mode once it appears in the tree. */
  editId: string | null;
  onEditStarted: () => void;
  onCreate: (parentId: string | null, type: 'doc' | 'folder') => void;
  onShare: (id: string) => void;
  onActivity: (id: string) => void;
  onError: (message: string) => void;
}

export function FileTree({ activeId, onOpenDoc, onFolderFocus, editId, onEditStarted, onCreate, onShare, onActivity, onError }: Props) {
  const ws = useWorkspace();
  const { user } = useAuth();
  const treeRef = useRef<TreeApi<Item> | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 260, height: 400 });
  const [initialOpen] = useState(loadOpenState);

  const data = useMemo(() => {
    const mine = ws.tree.filter((n) => n.ownerId === user?.id);
    const shared = ws.tree.filter((n) => n.ownerId !== user?.id);
    const out: Item[] = [section(MINE, 'My documents', mine)];
    if (shared.length) out.push(section(SHARED, 'Shared with me', shared));
    return out;
  }, [ws.tree, user?.id]);

  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => {
      if (entry) setSize({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Reveal the open document in the tree.
  useEffect(() => {
    if (activeId && ws.byId.has(activeId)) treeRef.current?.openParents(activeId);
  }, [activeId, ws.byId]);

  useEffect(() => {
    if (!editId || !ws.byId.has(editId)) return;
    const tree = treeRef.current;
    if (!tree) return;
    tree.openParents(editId);
    const t = setTimeout(() => {
      void tree.scrollTo(editId);
      void tree.edit(editId);
      onEditStarted();
    }, 30);
    return () => clearTimeout(t);
  }, [editId, ws.byId, onEditStarted]);

  const saveOpenState = () => {
    const tree = treeRef.current;
    if (!tree) return;
    const open: Record<string, boolean> = {};
    for (const n of ws.nodes) if (n.type === 'folder' && tree.isOpen(n.id)) open[n.id] = true;
    localStorage.setItem(OPEN_KEY, JSON.stringify(open));
  };

  async function handleMove({ dragNodes, parentId, index }: { dragNodes: NodeApi<Item>[]; parentId: string | null; index: number }) {
    const node = dragNodes[0];
    if (!node) return;
    // The tree counts the dragged item in its old slot; the server counts without it.
    const sameParent = (node.parent?.id ?? null) === parentId;
    const target = sameParent && node.childIndex < index ? index - 1 : index;
    if (sameParent && node.childIndex === target) return;
    const realParent = parentId === MINE ? null : parentId;

    // Moving into a shared folder can widen who sees it.
    if (realParent && !sameParent) {
      const sharedVia = ancestors(ws.byId, realParent).find((f) => f.shared);
      const alreadyShared = ancestors(ws.byId, node.id).some((f) => f.shared);
      if (sharedVia && !alreadyShared) {
        const ok = await confirmDialog({
          title: 'Move into a shared folder?',
          message: `People with access to “${sharedVia.title}” will be able to see “${node.data.title}”.`,
          confirmLabel: 'Move',
        });
        if (!ok) return;
      }
    }
    try {
      await ws.move(node.id, realParent, target);
      if (realParent) treeRef.current?.open(realParent);
    } catch (err) {
      onError(errorMessage(err));
    }
  }

  async function handleRename({ id, name }: { id: string; name: string }) {
    const title = name.trim();
    if (!title || title === ws.byId.get(id)?.title) return;
    try {
      await ws.rename(id, title);
    } catch (err) {
      onError(errorMessage(err));
    }
  }

  async function handleDelete({ nodes }: { nodes: NodeApi<Item>[] }) {
    const node = nodes[0];
    if (!node || node.data.section || !atLeast(node.data.role, 'editor')) return;
    const ok = await confirmDialog({
      title: 'Move to Trash?',
      message: `“${node.data.title}”${node.data.type === 'folder' ? ' and everything in it' : ''} can be restored from Trash for 30 days.`,
      confirmLabel: 'Move to Trash',
      danger: true,
    });
    if (!ok) return;
    try {
      await ws.trash(node.id);
    } catch (err) {
      onError(errorMessage(err));
    }
  }

  // The tree treats this function as a component. It has to stay the same one between renders: a new one
  // would rebuild every row whenever anything changes, closing open menus and cancelling renames.
  const actions = useRef({ onCreate, onShare, onActivity, handleDelete });
  actions.current = { onCreate, onShare, onActivity, handleDelete };
  const [Row] = useState(
    () =>
      function Row(props: NodeRendererProps<Item>) {
        if (props.node.data.section) return <SectionRow {...props} />;
        return (
          <TreeNodeRow
            {...props}
            onCreate={(parentId, type) => actions.current.onCreate(parentId, type)}
            onShare={(id) => actions.current.onShare(id)}
            onActivity={(id) => actions.current.onActivity(id)}
            onDelete={(n) => void actions.current.handleDelete({ nodes: [n] })}
          />
        );
      },
  );

  if (!ws.loading && ws.tree.length === 0) {
    return (
      <div className="tree-empty">
        <p>No documents yet.</p>
        <button className="btn small" onClick={() => onCreate(null, 'doc')}>
          <FilePlus size={15} /> New document
        </button>
      </div>
    );
  }

  return (
    <div className="tree-box" ref={boxRef}>
      <Tree<Item>
        ref={treeRef}
        data={data}
        idAccessor="id"
        childrenAccessor={(d) => (d.type === 'folder' ? (d.children ?? []) : null)}
        width={size.width}
        height={size.height}
        rowHeight={30}
        indent={INDENT}
        paddingBottom={24}
        openByDefault={false}
        initialOpenState={initialOpen}
        disableMultiSelection
        selection={activeId ?? undefined}
        onToggle={() => setTimeout(saveOpenState, 0)}
        onMove={handleMove}
        onRename={handleRename}
        onDelete={handleDelete}
        disableDrag={(d) => !!d.section || !atLeast(d.role, 'editor')}
        disableEdit={(d) => !!d.section || !atLeast(d.role, 'editor')}
        disableDrop={({ parentNode, dragNodes }) => {
          if (parentNode.id === SHARED) return true;
          if (parentNode.id === MINE) return dragNodes.some((n) => n.data.ownerId !== user?.id);
          if (parentNode.isRoot) return true;
          return parentNode.data.type === 'doc' || !atLeast(parentNode.data.role, 'editor');
        }}
        onActivate={(node) => {
          if (node.data.section) return;
          if (node.data.type === 'doc') {
            onOpenDoc(node.id);
            const parent = node.data.parentId ? ws.byId.get(node.data.parentId) : undefined;
            onFolderFocus(parent && atLeast(parent.role, 'editor') ? parent.id : null);
          } else {
            onFolderFocus(atLeast(node.data.role, 'editor') ? node.id : null);
          }
        }}
        rowClassName="tree-row"
        renderCursor={DropCursor}
      >
        {Row}
      </Tree>
    </div>
  );
}

function DropCursor({ top, left }: { top: number; left: number; indent: number }) {
  return <div className="drop-cursor" style={{ top: top - 1, left: Math.max(4, left - INDENT + 4) }} />;
}

function SectionRow({ node, style }: NodeRendererProps<Item>) {
  return (
    <div style={style as CSSProperties} className={`tree-section${node.willReceiveDrop ? ' drop-target' : ''}`}>
      {node.data.title}
    </div>
  );
}

function TreeNodeRow({
  node,
  style,
  dragHandle,
  onCreate,
  onShare,
  onActivity,
  onDelete,
}: NodeRendererProps<Item> & {
  onCreate: Props['onCreate'];
  onShare: Props['onShare'];
  onActivity: Props['onActivity'];
  onDelete: (node: NodeApi<Item>) => void;
}) {
  const menu = useMenu();
  const { presence } = useWorkspace();
  const { user } = useAuth();
  const isFolder = node.data.type === 'folder';
  const canEdit = atLeast(node.data.role, 'editor');
  const others = (presence[node.id] ?? []).filter((u) => u.id !== user?.id);
  const Icon = isFolder ? (node.isOpen ? FolderOpen : Folder) : FileText;
  // Rows sit one level under a section heading; take that level back out.
  const base = style as CSSProperties;
  const padded = { ...base, paddingLeft: Math.max(0, Number(base.paddingLeft ?? 0) - INDENT) };

  return (
    <div
      ref={dragHandle}
      style={padded}
      className={[
        'tree-node',
        node.isSelected && 'selected',
        node.willReceiveDrop && 'drop-target',
        node.isDragging && 'dragging',
      ]
        .filter(Boolean)
        .join(' ')}
      onClick={(e) => {
        if (isFolder) node.toggle();
        node.select();
        node.activate();
        e.stopPropagation();
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        menu.openAt(e.clientX, e.clientY);
      }}
      title={node.data.title}
    >
      <span className="twisty" aria-hidden="true">
        {isFolder && <ChevronRight size={14} className={node.isOpen ? 'open' : ''} />}
      </span>
      <Icon size={16} className={isFolder ? 'icon-folder' : 'icon-doc'} aria-hidden="true" />
      {node.isEditing ? (
        <input
          className="tree-rename"
          defaultValue={node.data.title}
          autoFocus
          onFocus={(e) => e.currentTarget.select()}
          onClick={(e) => e.stopPropagation()}
          onBlur={(e) => node.submit(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') node.reset();
            if (e.key === 'Enter') node.submit(e.currentTarget.value);
            e.stopPropagation();
          }}
        />
      ) : (
        <span className="tree-title">{node.data.title}</span>
      )}
      {node.data.shared && !node.isEditing && <Users size={13} className="tree-shared" aria-label="Shared" />}
      {others.length > 0 && !node.isEditing && (
        <span className="tree-presence" title={`Open now: ${others.map((u) => u.name).join(', ')}`}>
          {others.slice(0, 3).map((u) => (
            <span key={u.id} className="tree-presence-dot" style={{ background: u.color }} />
          ))}
        </span>
      )}
      {!node.isEditing && (
        <button
          className="icon-btn tree-more"
          aria-label={`Actions for ${node.data.title}`}
          onClick={(e) => {
            e.stopPropagation();
            const r = e.currentTarget.getBoundingClientRect();
            menu.openAt(r.left, r.bottom + 4);
          }}
        >
          <MoreHorizontal size={15} />
        </button>
      )}
      {menu.render([
        ...(isFolder && canEdit
          ? [
              { label: 'New document here', icon: <FilePlus size={15} />, onSelect: () => onCreate(node.id, 'doc') },
              { label: 'New folder here', icon: <FolderPlus size={15} />, onSelect: () => onCreate(node.id, 'folder') },
              'divider' as const,
            ]
          : []),
        { label: 'Share…', icon: <UserPlus size={15} />, onSelect: () => onShare(node.id) },
        { label: 'Changes', icon: <History size={15} />, onSelect: () => onActivity(node.id) },
        ...(canEdit
          ? [
              { label: 'Rename', icon: <Pencil size={15} />, onSelect: () => void node.edit() },
              { label: 'Move to Trash', icon: <Trash2 size={15} />, danger: true, onSelect: () => onDelete(node) },
            ]
          : []),
      ])}
    </div>
  );
}
