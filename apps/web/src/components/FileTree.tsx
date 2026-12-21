import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Tree, type NodeApi, type NodeRendererProps, type TreeApi } from 'react-arborist';
import { ChevronRight, FilePlus, FileText, Folder, FolderOpen, FolderPlus, MoreHorizontal, Pencil, Trash2 } from 'lucide-react';
import type { TreeItem } from '@sangamark/shared';
import { errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useWorkspace } from '../lib/workspace';
import { useMenu } from './Menu';

const OPEN_KEY = 'sangamark.tree.open';

function loadOpenState(): Record<string, boolean> {
  try {
    return JSON.parse(localStorage.getItem(OPEN_KEY) ?? '{}');
  } catch {
    return {};
  }
}

interface Props {
  activeId: string | null;
  onOpenDoc: (id: string) => void;
  onFolderFocus: (id: string | null) => void;
  /** Node id to put into rename mode once it appears in the tree. */
  editId: string | null;
  onEditStarted: () => void;
  onCreate: (parentId: string | null, type: 'doc' | 'folder') => void;
  onError: (message: string) => void;
}

export function FileTree({ activeId, onOpenDoc, onFolderFocus, editId, onEditStarted, onCreate, onError }: Props) {
  const ws = useWorkspace();
  const treeRef = useRef<TreeApi<TreeItem> | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 260, height: 400 });
  const [initialOpen] = useState(loadOpenState);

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

  async function handleMove({ dragNodes, parentId, index }: { dragNodes: NodeApi<TreeItem>[]; parentId: string | null; index: number }) {
    const node = dragNodes[0];
    if (!node) return;
    // The tree counts the dragged item in its old slot; the server counts without it.
    const sameParent = (node.data.parentId ?? null) === (parentId ?? null);
    const target = sameParent && node.childIndex < index ? index - 1 : index;
    if (sameParent && node.childIndex === target) return;
    try {
      await ws.move(node.id, parentId, target);
      if (parentId) treeRef.current?.open(parentId);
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

  async function handleDelete({ nodes }: { nodes: NodeApi<TreeItem>[] }) {
    const node = nodes[0];
    if (!node) return;
    const what = node.data.type === 'folder' ? `"${node.data.title}" and everything in it` : `"${node.data.title}"`;
    if (!confirm(`Move ${what} to Trash? You can restore it from Trash for 30 days.`)) return;
    try {
      await ws.trash(node.id);
    } catch (err) {
      onError(errorMessage(err));
    }
  }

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
      <Tree<TreeItem>
        ref={treeRef}
        data={ws.tree}
        idAccessor="id"
        childrenAccessor={(d) => (d.type === 'folder' ? (d.children ?? []) : null)}
        width={size.width}
        height={size.height}
        rowHeight={30}
        indent={14}
        paddingBottom={24}
        openByDefault={false}
        initialOpenState={initialOpen}
        disableMultiSelection
        selection={activeId ?? undefined}
        onToggle={() => setTimeout(saveOpenState, 0)}
        onMove={handleMove}
        onRename={handleRename}
        onDelete={handleDelete}
        disableDrop={({ parentNode }) => parentNode.data?.type === 'doc'}
        onActivate={(node) => {
          if (node.data.type === 'doc') {
            onOpenDoc(node.id);
            onFolderFocus(node.data.parentId);
          } else {
            onFolderFocus(node.id);
          }
        }}
        rowClassName="tree-row"
        renderCursor={DropCursor}
      >
        {(props) => <TreeNodeRow {...props} onCreate={onCreate} onDelete={(n) => handleDelete({ nodes: [n] })} />}
      </Tree>
    </div>
  );
}

function DropCursor({ top, left }: { top: number; left: number; indent: number }) {
  return <div className="drop-cursor" style={{ top: top - 1, left: left + 4 }} />;
}

function TreeNodeRow({
  node,
  style,
  dragHandle,
  onCreate,
  onDelete,
}: NodeRendererProps<TreeItem> & {
  onCreate: Props['onCreate'];
  onDelete: (node: NodeApi<TreeItem>) => void;
}) {
  const menu = useMenu();
  const { presence } = useWorkspace();
  const { user } = useAuth();
  const isFolder = node.data.type === 'folder';
  const others = (presence[node.id] ?? []).filter((u) => u.id !== user?.id);
  const Icon = isFolder ? (node.isOpen ? FolderOpen : Folder) : FileText;

  return (
    <div
      ref={dragHandle}
      style={style as CSSProperties}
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
        ...(isFolder
          ? [
              { label: 'New document here', icon: <FilePlus size={15} />, onSelect: () => onCreate(node.id, 'doc') },
              { label: 'New folder here', icon: <FolderPlus size={15} />, onSelect: () => onCreate(node.id, 'folder') },
              'divider' as const,
            ]
          : []),
        { label: 'Rename', icon: <Pencil size={15} />, onSelect: () => void node.edit() },
        { label: 'Move to Trash', icon: <Trash2 size={15} />, danger: true, onSelect: () => onDelete(node) },
      ])}
    </div>
  );
}
