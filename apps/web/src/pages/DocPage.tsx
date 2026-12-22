import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { CloudAlert, CloudCheck, CloudOff, Download, Eye, FileText, History, LoaderCircle, Lock, MessageSquare, Trash2, UserPlus } from 'lucide-react';
import type { Editor } from '@tiptap/react';
import { HocuspocusProvider, WebSocketStatus } from '@hocuspocus/provider';
import * as Y from 'yjs';
import { atLeast, userColor, type TreeNode } from '@sangamark/shared';
import { api, ApiFailure, errorMessage, getAccessToken } from '../lib/api';
import { collabUrl, isDesktop } from '../lib/platform';
import { inOrder, offlineStore, syncEngine } from '../lib/offline';
import { useAuth } from '../lib/auth';
import { formatFull } from '../lib/activity';
import { timeAgo } from '../lib/time';
import { breadcrumbs, useWorkspace } from '../lib/workspace';
import { DocEditor } from '../components/DocEditor';
import { PresenceBar } from '../components/PresenceBar';
import { ShareDialog } from '../components/ShareDialog';
import { HistoryPanel } from '../components/HistoryPanel';
import { VersionView } from '../components/VersionView';
import { CommentsPanel } from '../components/CommentsPanel';
import { useToast } from '../components/Toast';
import { confirmDialog } from '../components/Dialogs';
import { saveMarkdown } from '../lib/save';


interface Session {
  ydoc: Y.Doc;
  provider: HocuspocusProvider | null;
}

interface SyncStatus {
  connection: WebSocketStatus;
  synced: boolean;
  unsynced: number;
  failed: string | null;
}

export function DocPage() {
  const { id = '' } = useParams();
  const { offline } = useAuth();
  // Desktop: a document opened offline reopens live once the server is back.
  const opened = useRef({ id, offline, round: 0 });
  if (opened.current.id !== id) opened.current = { id, offline, round: 0 };
  else if (opened.current.offline && !offline) opened.current = { id, offline: false, round: opened.current.round + 1 };
  // A fresh page per document, so per-document state never leaks between them.
  return <DocView key={`${id}:${opened.current.round}`} id={id} />;
}

function DocView({ id }: { id: string }) {
  const location = useLocation();
  const navigate = useNavigate();
  const ws = useWorkspace();
  const { user, offline } = useAuth();
  const toast = useToast();
  const [session, setSession] = useState<Session | null>(null);
  const [status, setStatus] = useState<SyncStatus>({
    connection: WebSocketStatus.Connecting,
    synced: false,
    unsynced: 0,
    failed: null,
  });
  const [editor, setEditor] = useState<Editor | null>(null);
  /** Enter in the title before the body has loaded: put the cursor in the body once it is there. */
  const [bodyFocusPending, setBodyFocusPending] = useState(false);
  const navState = location.state as { importMarkdown?: string; focusTitle?: boolean } | null;
  const [importMarkdown] = useState(() => navState?.importMarkdown ?? null);

  // Desktop, offline: edit the copy kept on this computer; changes are sent when the server is back.
  const startedOffline = useRef(isDesktop && offline);
  useEffect(() => {
    if (!startedOffline.current) return;
    let cancelled = false;
    const ydoc = new Y.Doc();
    let pending: Uint8Array[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      if (!pending.length) return;
      const update = Y.mergeUpdates(pending);
      pending = [];
      void inOrder(() => syncEngine().editOffline(id, update));
    };
    (async () => {
      const local = await offlineStore().getDoc(id);
      if (cancelled) return;
      if (!local) return setStatus((s) => ({ ...s, failed: 'not_offline' }));
      Y.applyUpdate(ydoc, local.state, 'load');
      void offlineStore().touch(id);
      ydoc.on('update', (u: Uint8Array, origin: unknown) => {
        if (origin === 'load') return;
        pending.push(u);
        clearTimeout(timer);
        timer = setTimeout(flush, 500);
      });
      setSession({ ydoc, provider: null });
      setStatus((s) => ({ ...s, synced: true, connection: WebSocketStatus.Disconnected }));
    })();
    return () => {
      cancelled = true;
      clearTimeout(timer);
      flush();
      ydoc.destroy();
    };
  }, [id]);

  // One live connection per open document.
  useEffect(() => {
    if (startedOffline.current) return;
    const ydoc = new Y.Doc();
    const provider = new HocuspocusProvider({
      url: collabUrl(),
      name: id,
      document: ydoc,
      token: getAccessToken,
    });
    const update = (patch: Partial<SyncStatus>) => setStatus((s) => ({ ...s, ...patch }));
    provider.on('status', ({ status: connection }: { status: WebSocketStatus }) => update({ connection }));
    provider.on('synced', ({ state }: { state: boolean }) => state && update({ synced: true }));
    provider.on('unsyncedChanges', ({ number }: { number: number }) => update({ unsynced: number }));
    provider.on('authenticationFailed', ({ reason }: { reason: string }) => update({ failed: reason || 'denied' }));
    setSession({ ydoc, provider });

    // Desktop: keep this document in the offline copy, and mark changes the server has not confirmed.
    let save: ReturnType<typeof setTimeout> | undefined;
    let keeping = false;
    let closed = false;
    const store = () => {
      const state = Y.encodeStateAsUpdate(ydoc);
      const dirty = provider.unsyncedChanges > 0;
      void inOrder(() => offlineStore().putDoc(id, state, dirty));
    };
    const keep = () => {
      clearTimeout(save);
      save = setTimeout(store, 1000);
    };
    if (isDesktop) {
      // First bring in changes made offline that were never sent, then start keeping the copy up to date.
      void inOrder(async () => {
        const local = await offlineStore().getDoc(id).catch(() => null);
        if (closed) return;
        if (local?.dirty) Y.applyUpdate(ydoc, local.state);
        keeping = true;
        provider.on('synced', keep);
        ydoc.on('update', keep);
        keep();
      });
    }
    return () => {
      closed = true;
      if (keeping) {
        clearTimeout(save);
        store();
      }
      provider.destroy();
      ydoc.destroy();
    };
  }, [id]);

  // Items opened by link are not in the tree; fetch them on their own.
  const [linked, setLinked] = useState<TreeNode | null>(null);
  const inTree = ws.byId.get(id);
  const wasInTree = useRef(false);
  if (inTree) wasInTree.current = true;
  useEffect(() => {
    if (inTree || ws.loading || offline || wasInTree.current) return;
    let cancelled = false;
    api<TreeNode>(`/api/nodes/${id}`)
      .then((n) => !cancelled && setLinked(n))
      .catch((err) => {
        if (!cancelled && err instanceof ApiFailure && err.status === 404) setStatus((s) => ({ ...s, failed: 'not_found' }));
      });
    return () => {
      cancelled = true;
    };
  }, [id, inTree, ws.loading, offline]);
  const node = inTree ?? linked;
  const canEdit = atLeast(node?.role, 'editor');
  const [sharing, setSharing] = useState(false);
  const focusThread = new URLSearchParams(location.search).get('comment');
  const [panel, setPanel] = useState<'history' | 'comments' | null>(focusThread ? 'comments' : null);
  useEffect(() => {
    // A notification about a comment opens the comments on that thread.
    if (focusThread) {
      setPanel('comments');
      setVersionId(null);
    }
  }, [focusThread]);
  const historyOpen = panel === 'history';
  const setHistoryOpen = (open: boolean | ((o: boolean) => boolean)) =>
    setPanel((p) => {
      const next = typeof open === 'function' ? open(p === 'history') : open;
      return next ? 'history' : p === 'history' ? null : p;
    });
  const [versionId, setVersionId] = useState<string | null>(null);
  const [historyKey, setHistoryKey] = useState(0);

  const clearImport = useCallback(
    () => navigate(location.pathname, { replace: true, state: null }),
    [navigate, location.pathname],
  );

  // The document left the tree (moved to Trash by someone) while open.
  const removedWhileOpen = wasInTree.current && !inTree && !ws.loading;

  if (status.failed || removedWhileOpen) {
    if (status.failed === 'not_offline') {
      return (
        <div className="empty-state">
          <FileText size={40} strokeWidth={1.4} />
          <h2>Not available offline</h2>
          <p className="muted">This document has not been opened on this computer yet. It opens once you are back online.</p>
          <Link className="btn" to="/">Go to home</Link>
        </div>
      );
    }
    const gone = removedWhileOpen || /not_found|permission/i.test(status.failed ?? '');
    return (
      <div className="empty-state">
        <FileText size={40} strokeWidth={1.4} />
        <h2>{gone ? 'This document is no longer here' : "This document can't be opened"}</h2>
        <p className="muted">
          {gone
            ? 'It may have been moved to Trash. Ask the owner, or look in Trash to restore it.'
            : 'Your sign-in may have ended. Reload the page and try again.'}
        </p>
        <div className="row-gap">
          <Link className="btn" to="/">Go to home</Link>
          {gone && <Link className="btn" to="/trash">Open Trash</Link>}
        </div>
      </div>
    );
  }

  const ready = session && status.synced && user && node;

  return (
    <div className="doc-page">
      <header className="doc-header">
        <div className="doc-header-main">
          <nav className="crumbs" aria-label="Folder">
            {node &&
              breadcrumbs(ws.byId, id).map((f) => (
                <span key={f.id} className="crumb">
                  {f.title}
                </span>
              ))}
          </nav>
          {node ? (
            <TitleInput
              key={id}
              id={id}
              title={node.title}
              readOnly={!canEdit}
              onEnter={() => {
                const body = document.querySelector('.doc-content') as HTMLElement | null;
                if (body) body.focus();
                else setBodyFocusPending(true);
              }}
              autoFocus={!!navState?.focusTitle && !importMarkdown}
            />
          ) : (
            <div className="title-skeleton" />
          )}
        </div>
        <div className="doc-header-side">
          {node && !canEdit ? (
            <span className="badge-view" title={`You are a ${node.role} on this document`}>
              {node.role === 'commenter' ? <Eye size={14} /> : <Lock size={14} />} View only
            </span>
          ) : (
            <SaveIndicator status={status} />
          )}
          {node?.updatedBy && (
            <span className="muted small edited-by" title={formatFull(node.updatedAt)}>
              Edited by {node.updatedBy.id === user?.id ? 'you' : node.updatedBy.name} {timeAgo(node.updatedAt)}
            </span>
          )}
          {session?.provider && user && <PresenceBar provider={session.provider} selfId={user.id} />}
          <button
            className="icon-btn"
            title="Download as Markdown (.md)"
            aria-label="Download as Markdown"
            disabled={!editor}
            onClick={() => {
              if (editor && node) saveMarkdown(node.title, editor.getMarkdown()).catch((err) => toast.error(errorMessage(err)));
            }}
          >
            <Download size={18} />
          </button>
          {!offline && <><button
            className={`icon-btn${panel === 'comments' ? ' active' : ''}`}
            title="Comments"
            aria-label="Comments"
            aria-pressed={panel === 'comments'}
            onClick={() => {
              setPanel((p) => (p === 'comments' ? null : 'comments'));
              setVersionId(null);
            }}
          >
            <MessageSquare size={18} />
          </button>
          <button
            className={`icon-btn${historyOpen ? ' active' : ''}`}
            title="Version history and changes"
            aria-label="Version history"
            aria-pressed={historyOpen}
            onClick={() => {
              setHistoryOpen((o) => !o);
              setVersionId(null);
            }}
          >
            <History size={18} />
          </button>
          </>}
          {node && !offline && (
            <button className="btn primary share-btn" onClick={() => setSharing(true)}>
              {node.shared || breadcrumbs(ws.byId, id).some((f) => f.shared) ? <UserPlus size={16} /> : <Lock size={15} />} Share
            </button>
          )}
          {canEdit && <button
            className="icon-btn"
            title="Move to Trash"
            aria-label="Move to Trash"
            onClick={async () => {
              if (!node) return;
              const ok = await confirmDialog({
                title: 'Move to Trash?',
                message: `“${node.title}” can be restored from Trash for 30 days.`,
                confirmLabel: 'Move to Trash',
                danger: true,
              });
              if (!ok) return;
              try {
                await ws.trash(id);
                toast.info(`"${node.title}" moved to Trash`);
                navigate('/');
              } catch (err) {
                toast.error(errorMessage(err));
              }
            }}
          >
            <Trash2 size={18} />
          </button>}
        </div>
      </header>
      {sharing && <ShareDialog nodeId={id} onClose={() => setSharing(false)} />}
      <div className="doc-body">
      <div className="doc-main">
      {versionId ? (
        <VersionView
          key={versionId}
          docId={id}
          versionId={versionId}
          canEdit={canEdit}
          onClose={() => setVersionId(null)}
          onRestored={() => {
            setVersionId(null);
            setHistoryKey((k) => k + 1);
          }}
          onCopied={(n) => navigate(`/d/${n.id}`)}
        />
      ) : ready ? (
        <DocEditor
          docId={id}
          ydoc={session.ydoc}
          editable={canEdit}
          focusOnReady={bodyFocusPending}
          provider={session.provider}
          user={{ name: user.name, color: userColor(user.id) }}
          initialMarkdown={importMarkdown}
          onInitialMarkdownUsed={clearImport}
          onEditor={setEditor}
        />
      ) : (
        <div className="canvas">
          <div className="page loading" aria-busy="true" />
        </div>
      )}
      </div>
      {panel === 'comments' && (
        <CommentsPanel
          docId={id}
          editor={versionId ? null : editor}
          canComment={atLeast(node?.role, 'commenter')}
          canModerate={canEdit}
          focusThread={focusThread}
          onClose={() => setPanel(null)}
        />
      )}
      {historyOpen && (
        <HistoryPanel
          docId={id}
          canEdit={canEdit}
          selectedId={versionId}
          onSelect={setVersionId}
          onClose={() => {
            setHistoryOpen(false);
            setVersionId(null);
          }}
          refreshKey={historyKey}
        />
      )}
      </div>
    </div>
  );
}

function TitleInput({
  id,
  title,
  autoFocus,
  readOnly,
  onEnter,
}: {
  id: string;
  title: string;
  autoFocus: boolean;
  readOnly: boolean;
  onEnter: () => void;
}) {
  const ws = useWorkspace();
  const toast = useToast();
  const [value, setValue] = useState(title);
  const saved = useRef(title);
  const ref = useRef<HTMLInputElement>(null);

  useEffect(() => {
    // Someone renamed it elsewhere.
    if (document.activeElement !== ref.current) {
      setValue(title);
      saved.current = title;
    }
  }, [title]);

  useEffect(() => {
    if (autoFocus) ref.current?.select();
  }, [autoFocus]);

  const latest = useRef(value);
  latest.current = value;

  async function commit(text = latest.current) {
    const next = text.trim();
    if (!next) {
      if (document.activeElement !== ref.current) setValue(saved.current);
      return;
    }
    if (next === saved.current) return;
    saved.current = next;
    try {
      await ws.rename(id, next);
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  // Save the title as people type (like Docs), and whatever is left when the page closes.
  useEffect(() => {
    if (readOnly) return;
    const timer = setTimeout(() => void commit(value), 700);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- commit reads the latest value itself
  }, [value, readOnly]);
  useEffect(
    () => () => {
      if (!readOnly) void commit();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only on leaving the page
    [],
  );

  return (
    <input
      ref={ref}
      className="doc-title"
      value={value}
      readOnly={readOnly}
      aria-label="Document title"
      maxLength={300}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => void commit()}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          void commit();
          e.currentTarget.blur();
          onEnter();
        }
        if (e.key === 'Escape') {
          setValue(saved.current);
          e.currentTarget.blur();
        }
      }}
    />
  );
}

function SaveIndicator({ status }: { status: SyncStatus }) {
  if (!status.synced) {
    return (
      <span className="save-state">
        <LoaderCircle size={16} className="spin" /> Opening…
      </span>
    );
  }
  if (status.connection === WebSocketStatus.Disconnected) {
    return isDesktop ? (
      <span className="save-state" title="Changes are saved on this computer and sent when the server is reachable again.">
        <CloudOff size={16} /> Offline, saved on this computer
      </span>
    ) : (
      <span className="save-state error" title="Your changes are kept on this page and sent when the connection returns.">
        <CloudOff size={16} /> Offline, reconnecting…
      </span>
    );
  }
  if (status.unsynced > 0) {
    return (
      <span className="save-state">
        <LoaderCircle size={16} className="spin" /> Saving…
      </span>
    );
  }
  if (status.connection !== WebSocketStatus.Connected) {
    return (
      <span className="save-state error">
        <CloudAlert size={16} /> Reconnecting…
      </span>
    );
  }
  return (
    <span className="save-state">
      <CloudCheck size={16} /> Saved
    </span>
  );
}
