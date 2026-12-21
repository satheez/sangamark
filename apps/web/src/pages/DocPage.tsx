import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { CloudAlert, CloudCheck, Download, FileText, LoaderCircle, Trash2 } from 'lucide-react';
import type { Editor } from '@tiptap/react';
import * as Y from 'yjs';
import type { DocContent } from '@sangamark/shared';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { base64ToBytes } from '../lib/base64';
import { timeAgo } from '../lib/time';
import { breadcrumbs, useWorkspace } from '../lib/workspace';
import { DocEditor, type SaveState } from '../components/DocEditor';
import { useToast } from '../components/Toast';

interface Loaded {
  id: string;
  ydoc: Y.Doc;
}

export function DocPage() {
  const { id = '' } = useParams();
  // A fresh page per document, so per-document state never leaks between them.
  return <DocView key={id} id={id} />;
}

function DocView({ id }: { id: string }) {
  const location = useLocation();
  const navigate = useNavigate();
  const ws = useWorkspace();
  const { user } = useAuth();
  const toast = useToast();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saveState, setSaveState] = useState<{ state: SaveState; detail?: string }>({ state: 'saved' });
  const [editor, setEditor] = useState<Editor | null>(null);
  const navState = location.state as { importMarkdown?: string; focusTitle?: boolean } | null;
  const [importMarkdown] = useState(() => navState?.importMarkdown ?? null);

  useEffect(() => {
    let cancelled = false;
    setLoaded(null);
    setError(null);
    setSaveState({ state: 'saved' });
    (async () => {
      try {
        const content = await api<DocContent>(`/api/docs/${id}`);
        if (cancelled) return;
        const ydoc = new Y.Doc();
        if (content.state) Y.applyUpdate(ydoc, base64ToBytes(content.state));
        setLoaded({ id, ydoc });
      } catch (err) {
        if (!cancelled) setError(errorMessage(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [id]);

  useEffect(() => () => loaded?.ydoc.destroy(), [loaded]);

  const node = ws.byId.get(id);
  const onSaveState = useCallback((state: SaveState, detail?: string) => setSaveState({ state, detail }), []);
  const onSaved = useCallback(
    (updatedAt: string | null) => {
      if (updatedAt && user) ws.patchLocal(id, { updatedAt, updatedBy: { id: user.id, name: user.name } });
    },
    [id, user, ws.patchLocal],
  );
  const clearImport = useCallback(() => navigate(location.pathname, { replace: true, state: null }), [navigate, location.pathname]);

  if (error) {
    return (
      <div className="empty-state">
        <FileText size={40} strokeWidth={1.4} />
        <h2>This document can't be opened</h2>
        <p className="muted">{error}</p>
        <Link className="btn" to="/">Go to home</Link>
      </div>
    );
  }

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
            <TitleInput key={id} id={id} title={node.title} autoFocus={!!navState?.focusTitle && !importMarkdown} />
          ) : (
            <div className="title-skeleton" />
          )}
        </div>
        <div className="doc-header-side">
          <SaveIndicator state={saveState.state} detail={saveState.detail} />
          {node?.updatedBy && (
            <span className="muted small edited-by" title={new Date(node.updatedAt).toLocaleString()}>
              Edited by {node.updatedBy.id === user?.id ? 'you' : node.updatedBy.name} {timeAgo(node.updatedAt)}
            </span>
          )}
          <button
            className="icon-btn"
            title="Download as Markdown (.md)"
            aria-label="Download as Markdown"
            disabled={!editor}
            onClick={() => editor && node && downloadMarkdown(node.title, editor.getMarkdown())}
          >
            <Download size={18} />
          </button>
          <button
            className="icon-btn"
            title="Move to Trash"
            aria-label="Move to Trash"
            onClick={async () => {
              if (!node || !confirm(`Move "${node.title}" to Trash? You can restore it for 30 days.`)) return;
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
          </button>
        </div>
      </header>
      {loaded?.id === id ? (
        <DocEditor
          key={id}
          docId={id}
          ydoc={loaded.ydoc}
          initialMarkdown={importMarkdown}
          onInitialMarkdownUsed={clearImport}
          onSaveState={onSaveState}
          onSaved={onSaved}
          onEditor={setEditor}
        />
      ) : (
        <div className="canvas">
          <div className="page loading" aria-busy="true" />
        </div>
      )}
    </div>
  );
}

function TitleInput({ id, title, autoFocus }: { id: string; title: string; autoFocus: boolean }) {
  const ws = useWorkspace();
  const toast = useToast();
  const [value, setValue] = useState(title);
  const saved = useRef(title);
  const ref = useRef<HTMLInputElement>(null);

  useEffect(() => {
    // Someone renamed it from the sidebar.
    if (document.activeElement !== ref.current) {
      setValue(title);
      saved.current = title;
    }
  }, [title]);

  useEffect(() => {
    if (autoFocus) ref.current?.select();
  }, [autoFocus]);

  async function commit() {
    const next = value.trim();
    if (!next) {
      setValue(saved.current);
      return;
    }
    if (next === saved.current) return;
    try {
      await ws.rename(id, next);
      saved.current = next;
    } catch (err) {
      toast.error(errorMessage(err));
      setValue(saved.current);
    }
  }

  return (
    <input
      ref={ref}
      className="doc-title"
      value={value}
      aria-label="Document title"
      maxLength={300}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => void commit()}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          (document.querySelector('.doc-content') as HTMLElement | null)?.focus();
        }
        if (e.key === 'Escape') {
          setValue(saved.current);
          e.currentTarget.blur();
        }
      }}
    />
  );
}

function SaveIndicator({ state, detail }: { state: SaveState; detail?: string }) {
  if (state === 'error') {
    return (
      <span className="save-state error" title={detail}>
        <CloudAlert size={16} /> Not saved, retrying
      </span>
    );
  }
  if (state === 'saving' || state === 'unsaved') {
    return (
      <span className="save-state">
        <LoaderCircle size={16} className="spin" /> Saving…
      </span>
    );
  }
  return (
    <span className="save-state">
      <CloudCheck size={16} /> Saved
    </span>
  );
}

function downloadMarkdown(title: string, markdown: string) {
  const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${title.replace(/[\\/:*?"<>|]+/g, '').trim() || 'document'}.md`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
