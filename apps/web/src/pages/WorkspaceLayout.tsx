import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { Link, NavLink, Outlet, useMatch, useNavigate } from 'react-router-dom';
import { CloudOff, FilePlus, FileUp, FolderPlus, LogOut, Plus, Server, Trash2, UserCog, Users } from 'lucide-react';
import { isDesktop } from '../lib/platform';
import { offlineStore } from '../lib/offline';
import { confirmDialog } from '../components/Dialogs';
import { errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useWorkspace } from '../lib/workspace';
import { FileTree } from '../components/FileTree';
import { Logo } from '../components/Logo';
import { useMenu } from '../components/Menu';
import { Avatar } from '../components/Avatar';
import { ToastProvider, useToast } from '../components/Toast';
import { ShareDialog } from '../components/ShareDialog';
import { ActivityList } from '../components/ActivityList';
import { Modal } from '../components/Modal';
import { NotificationsMenu } from '../components/NotificationsMenu';
import { atLeast } from '@sangamark/shared';

export function WorkspaceLayout() {
  return (
    <ToastProvider>
      <Shell />
    </ToastProvider>
  );
}

function Shell() {
  const { user, signOut, offline } = useAuth();
  const [outdated, setOutdated] = useState(false);
  useEffect(() => {
    if (!isDesktop || offline) return;
    // The server can ask for a newer desktop app after an upgrade.
    (async () => {
      try {
        const { minDesktop } = await api<{ minDesktop: string }>('/api/version');
        const { getVersion } = await import('@tauri-apps/api/app');
        const mine = (await getVersion()).split('.').map(Number);
        const need = minDesktop.split('.').map(Number);
        for (let i = 0; i < 3; i++) {
          if ((mine[i] ?? 0) !== (need[i] ?? 0)) return setOutdated((mine[i] ?? 0) < (need[i] ?? 0));
        }
      } catch {
        /* not critical */
      }
    })();
  }, [offline]);
  /** Desktop: signing out deletes the offline copy, so ask first when it holds changes that were never sent. */
  async function leave() {
    if (isDesktop) {
      const [pending, refused] = await Promise.all([offlineStore().listPending(), offlineStore().listUnsynced()]);
      if (pending.docs.length || pending.folderChanges || refused.length) {
        const ok = await confirmDialog({
          title: 'Sign out and lose unsent changes?',
          message: 'Some changes on this computer are not on the server yet. Signing out deletes them. “Not synced” in the sidebar lists them.',
          confirmLabel: 'Sign out anyway',
          danger: true,
        });
        if (!ok) return;
      }
    }
    await signOut();
  }
  const ws = useWorkspace();
  const toast = useToast();
  const navigate = useNavigate();
  const docMatch = useMatch('/d/:id');
  const activeId = docMatch?.params.id ?? null;
  const [folderId, setFolderId] = useState<string | null>(null);
  const [editId, setEditId] = useState<string | null>(null);
  const [shareId, setShareId] = useState<string | null>(null);
  const [activityId, setActivityId] = useState<string | null>(null);
  const newMenu = useMenu();
  const userMenu = useMenu();
  const fileInput = useRef<HTMLInputElement>(null);

  // New items go into the folder last clicked (or the open document's folder).
  const focused = folderId ? ws.byId.get(folderId) : undefined;
  const targetFolder = focused?.type === 'folder' && atLeast(focused.role, 'editor') ? focused.id : null;
  const targetName = targetFolder ? ws.byId.get(targetFolder)?.title : null;

  const create = useCallback(
    async (parentId: string | null, type: 'doc' | 'folder') => {
      try {
        const node = await ws.create(parentId, type, type === 'doc' ? 'Untitled document' : 'New folder');
        if (type === 'doc') navigate(`/d/${node.id}`, { state: { focusTitle: true } });
        else {
          setFolderId(node.id);
          setEditId(node.id);
        }
      } catch (err) {
        toast.error(errorMessage(err));
      }
    },
    [ws, navigate, toast],
  );

  async function importFiles(files: FileList | null) {
    for (const file of Array.from(files ?? [])) {
      try {
        const markdown = await file.text();
        const title = file.name.replace(/\.(md|markdown|txt)$/i, '') || 'Imported document';
        const node = await ws.create(targetFolder, 'doc', title);
        navigate(`/d/${node.id}`, { state: { importMarkdown: markdown } });
      } catch (err) {
        toast.error(`${file.name}: ${errorMessage(err)}`);
      }
    }
    if (fileInput.current) fileInput.current.value = '';
  }

  const onEditStarted = useCallback(() => setEditId(null), []);

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="sidebar-top">
          <Link to="/" className="logo-link" aria-label="Home">
            <Logo />
          </Link>
        </div>
        <button
          className="btn new-btn"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            newMenu.openAt(r.left, r.bottom + 6);
          }}
        >
          <Plus size={18} /> New
        </button>
        {newMenu.render([
          { label: 'Document', icon: <FilePlus size={16} />, hint: targetName ?? undefined, onSelect: () => create(targetFolder, 'doc') },
          { label: 'Folder', icon: <FolderPlus size={16} />, hint: targetName ?? undefined, onSelect: () => create(targetFolder, 'folder') },
          'divider',
          { label: 'Import Markdown file', icon: <FileUp size={16} />, onSelect: () => fileInput.current?.click() },
        ])}
        <input
          ref={fileInput}
          type="file"
          accept=".md,.markdown,.txt,text/markdown,text/plain"
          multiple
          hidden
          onChange={(e) => void importFiles(e.target.files)}
        />

        {targetName && (
          <div className="new-target">
            New items go in <strong>{targetName}</strong>
            <button className="link-btn" onClick={() => setFolderId(null)} title="Put new items at the top of My documents">
              Clear
            </button>
          </div>
        )}
        <FileTree
          activeId={activeId}
          onOpenDoc={(id) => navigate(`/d/${id}`)}
          onFolderFocus={setFolderId}
          editId={editId}
          onEditStarted={onEditStarted}
          onCreate={create}
          onShare={setShareId}
          onActivity={setActivityId}
          onError={toast.error}
        />
        {shareId && <ShareDialog nodeId={shareId} onClose={() => setShareId(null)} />}
        {activityId && (
          <Modal title={`Changes to “${ws.byId.get(activityId)?.title ?? ''}”`} onClose={() => setActivityId(null)} width={560}>
            <ActivityList nodeId={activityId} inFolder={ws.byId.get(activityId)?.type === 'folder'} />
          </Modal>
        )}

        <nav className="sidebar-nav">
          {!offline && <NotificationsMenu />}
          {isDesktop && (
            <NavLink to="/unsynced">
              <CloudOff size={16} /> Not synced
            </NavLink>
          )}
          <NavLink to="/trash">
            <Trash2 size={16} /> Trash
          </NavLink>
          {user?.role === 'admin' && (
            <>
              <NavLink to="/members">
                <Users size={16} /> Members
              </NavLink>
              <NavLink to="/server">
                <Server size={16} /> Server
              </NavLink>
            </>
          )}
        </nav>
        <button
          className="user-chip"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            userMenu.openAt(r.left, r.top - 8);
          }}
        >
          <Avatar name={user?.name ?? ''} seed={user?.id} />
          <span className="user-chip-text">
            <strong>{user?.name}</strong>
            <span>{user?.email}</span>
          </span>
        </button>
        {userMenu.render([
          { label: 'Account settings', icon: <UserCog size={16} />, onSelect: () => navigate('/account') },
          { label: 'Sign out', icon: <LogOut size={16} />, onSelect: () => void leave() },
        ])}
      </aside>
      <main className="main">
        {outdated && (
          <div className="banner">This app is older than your team's server supports. Download the latest version from your admin or the releases page.</div>
        )}
        {offline && (
          <div className="banner">
            <CloudOff size={15} /> You are offline. Changes are saved on this computer and sent when the server is reachable again.
          </div>
        )}
        {ws.lastSync && (
          <div className="banner">
            Back online.{' '}
            {[
              ws.lastSync.opsFailed.length && `${ws.lastSync.opsFailed.length} folder change(s) could not be applied: ${ws.lastSync.opsFailed.map((f) => f.message).join('; ')}.`,
              ws.lastSync.relocated.length && `${ws.lastSync.relocated.length} new item(s) went to the top of My documents, because you can no longer add to their folder.`,
              ws.lastSync.docsRecovered.length && `${ws.lastSync.docsRecovered.length} document(s) were deleted while you edited them and are now in the Recovered folder.`,
              ws.lastSync.docsRefused.length && `${ws.lastSync.docsRefused.length} document(s) could not be synced.`,
            ]
              .filter(Boolean)
              .join(' ')}{' '}
            {ws.lastSync.docsRefused.length > 0 && <NavLink to="/unsynced">See them</NavLink>}{' '}
            <button className="link-btn" onClick={ws.clearLastSync}>Dismiss</button>
          </div>
        )}
        {ws.error && <div className="banner">{ws.error}</div>}
        <Outlet />
      </main>
    </div>
  );
}
