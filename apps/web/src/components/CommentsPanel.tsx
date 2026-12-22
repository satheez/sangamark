import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Editor } from '@tiptap/react';
import { Check, MessageSquarePlus, RotateCcw, Trash2, X } from 'lucide-react';
import type { CommentAnchor, CommentThread, DirectoryEntry } from '@sangamark/shared';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { refreshHighlights, resolveAnchor, selectionAnchor, type HighlightState } from '../lib/anchors';
import { formatFull } from '../lib/activity';
import { timeAgo } from '../lib/time';
import { useWorkspace } from '../lib/workspace';
import { Avatar } from './Avatar';
import { useToast } from './Toast';
import { confirmDialog } from './Dialogs';

interface Props {
  docId: string;
  editor: Editor | null;
  canComment: boolean;
  /** Editors can delete anyone's comments. */
  canModerate: boolean;
  focusThread: string | null;
  onClose: () => void;
}

export function CommentsPanel({ docId, editor, canComment, canModerate, focusThread, onClose }: Props) {
  const { user } = useAuth();
  const { commentsTick } = useWorkspace();
  const toast = useToast();
  const [threads, setThreads] = useState<CommentThread[] | null>(null);
  const [active, setActive] = useState<string | null>(focusThread);
  const [showResolved, setShowResolved] = useState(false);
  const [draftAnchor, setDraftAnchor] = useState<CommentAnchor | null | undefined>(undefined);
  const [directory, setDirectory] = useState<DirectoryEntry['users']>([]);

  const load = useCallback(async () => {
    try {
      setThreads(await api<CommentThread[]>(`/api/docs/${docId}/comments`));
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }, [docId, toast]);

  useEffect(() => {
    void load();
  }, [load, commentsTick[docId]]);

  useEffect(() => {
    api<DirectoryEntry>('/api/directory').then((d) => setDirectory(d.users)).catch(() => {});
  }, []);

  useEffect(() => {
    if (focusThread) setActive(focusThread);
  }, [focusThread]);

  // Keep the editor's highlights in step with the open threads.
  useEffect(() => {
    if (!editor || !threads) return;
    const storage = (editor.storage as unknown as { commentHighlights: HighlightState }).commentHighlights;
    storage.threads = threads.filter((t) => !t.resolvedAt && t.anchor).map((t) => ({ id: t.id, anchor: t.anchor! }));
    storage.active = active;
    storage.onSelect = (id) => {
      setActive(id);
      setShowResolved(false);
    };
    refreshHighlights(editor);
  }, [editor, threads, active]);

  useEffect(
    () => () => {
      if (!editor || editor.isDestroyed) return;
      const storage = (editor.storage as unknown as { commentHighlights: HighlightState }).commentHighlights;
      storage.threads = [];
      refreshHighlights(editor);
    },
    [editor],
  );

  // Scroll the commented text into view when a thread is picked.
  useEffect(() => {
    if (!editor || !active) return;
    const t = threads?.find((x) => x.id === active);
    const range = t?.anchor ? resolveAnchor(editor.state, t.anchor) : null;
    if (range) {
      const dom = editor.view.domAtPos(range.from).node as HTMLElement;
      (dom.nodeType === 1 ? dom : dom.parentElement)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
    document.getElementById(`thread-${active}`)?.scrollIntoView({ block: 'nearest' });
  }, [active, editor, threads]);

  const startComment = () => {
    setDraftAnchor(editor ? selectionAnchor(editor) : null);
  };

  const visible = (threads ?? []).filter((t) => (showResolved ? !!t.resolvedAt : !t.resolvedAt));
  const resolvedCount = (threads ?? []).filter((t) => t.resolvedAt).length;

  async function act(fn: () => Promise<unknown>) {
    try {
      await fn();
      await load();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  return (
    <aside className="history-panel comments-panel" aria-label="Comments">
      <div className="panel-head">
        <div className="tabs" role="tablist">
          <button role="tab" aria-selected={!showResolved} className={!showResolved ? 'on' : ''} onClick={() => setShowResolved(false)}>
            Open
          </button>
          <button role="tab" aria-selected={showResolved} className={showResolved ? 'on' : ''} onClick={() => setShowResolved(true)}>
            Resolved{resolvedCount ? ` (${resolvedCount})` : ''}
          </button>
        </div>
        <button className="icon-btn" aria-label="Close comments" onClick={onClose}>
          <X size={18} />
        </button>
      </div>
      <div className="panel-body">
        {canComment && draftAnchor === undefined && (
          <button className="btn small name-version" onClick={startComment} title="Select text in the document first to comment on it">
            <MessageSquarePlus size={15} /> Add a comment
          </button>
        )}
        {draftAnchor !== undefined && (
          <div className="thread composing">
            {draftAnchor ? <blockquote className="thread-quote">{draftAnchor.quote}</blockquote> : <p className="muted small">On the whole document. Select text first to comment on it.</p>}
            <Composer
              people={directory}
              placeholder="Comment, or @ to mention someone"
              submitLabel="Comment"
              onCancel={() => setDraftAnchor(undefined)}
              onSubmit={async (body, mentions) => {
                await act(async () => {
                  const r = await api<{ id: string }>(`/api/docs/${docId}/comments`, { method: 'POST', body: { body, mentions, anchor: draftAnchor } });
                  setActive(r.id);
                });
                setDraftAnchor(undefined);
              }}
            />
          </div>
        )}
        {threads && visible.length === 0 && draftAnchor === undefined && (
          <p className="muted small">{showResolved ? 'No resolved comments.' : 'No open comments. Select text and add one.'}</p>
        )}
        {visible.map((t) => (
          <div
            key={t.id}
            id={`thread-${t.id}`}
            className={`thread${active === t.id ? ' active' : ''}`}
            onClick={() => setActive(t.id)}
          >
            {t.anchor && <blockquote className="thread-quote">{t.anchor.quote}</blockquote>}
            {t.comments.map((c, i) => (
              <div key={c.id} className="comment">
                <div className="comment-head">
                  <Avatar name={c.author?.name ?? '?'} seed={c.author?.id} size={24} />
                  <strong>{c.author?.id === user?.id ? 'You' : (c.author?.name ?? 'Removed user')}</strong>
                  <span className="muted small" title={formatFull(c.createdAt)}>
                    {timeAgo(c.createdAt)}
                    {c.edited ? ' (edited)' : ''}
                  </span>
                  <span className="spacer" />
                  {i === 0 && canComment && (
                    <button
                      className="icon-btn small-icon"
                      title={t.resolvedAt ? 'Reopen' : 'Resolve'}
                      aria-label={t.resolvedAt ? 'Reopen' : 'Resolve'}
                      onClick={(e) => {
                        e.stopPropagation();
                        void act(() => api(`/api/docs/${docId}/comments/${t.id}/resolve`, { method: 'POST', body: { resolved: !t.resolvedAt } }));
                      }}
                    >
                      {t.resolvedAt ? <RotateCcw size={15} /> : <Check size={16} />}
                    </button>
                  )}
                  {(c.author?.id === user?.id || canModerate) && (
                    <button
                      className="icon-btn small-icon"
                      title={i === 0 ? 'Delete thread' : 'Delete comment'}
                      aria-label="Delete"
                      onClick={async (e) => {
                        e.stopPropagation();
                        if (await confirmDialog({ title: i === 0 ? 'Delete this whole thread?' : 'Delete this comment?', confirmLabel: 'Delete', danger: true })) {
                          void act(() => api(`/api/docs/${docId}/comments/${c.id}`, { method: 'DELETE' }));
                        }
                      }}
                    >
                      <Trash2 size={14} />
                    </button>
                  )}
                </div>
                <p className="comment-body">{highlightMentions(c.body, c.mentions.map((m) => m.name))}</p>
              </div>
            ))}
            {t.resolvedAt && (
              <p className="muted small">Resolved by {t.resolvedBy?.name ?? 'someone'} {timeAgo(t.resolvedAt)}</p>
            )}
            {active === t.id && canComment && (
              <Composer
                people={directory}
                placeholder="Reply, or @ to mention someone"
                submitLabel="Reply"
                compact
                onSubmit={(body, mentions) =>
                  act(() => api(`/api/docs/${docId}/comments/${t.id}/replies`, { method: 'POST', body: { body, mentions } }))
                }
              />
            )}
          </div>
        ))}
      </div>
    </aside>
  );
}

function highlightMentions(body: string, names: string[]) {
  if (names.length === 0) return body;
  const pattern = new RegExp(`(@(?:${names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')}))`, 'g');
  return body.split(pattern).map((part, i) => (i % 2 === 1 ? <strong key={i} className="mention">{part}</strong> : part));
}

/** A comment box with @-mentions of people on the server. */
function Composer({
  people,
  placeholder,
  submitLabel,
  compact,
  onSubmit,
  onCancel,
}: {
  people: DirectoryEntry['users'];
  placeholder: string;
  submitLabel: string;
  compact?: boolean;
  onSubmit: (body: string, mentions: string[]) => Promise<void>;
  onCancel?: () => void;
}) {
  const [text, setText] = useState('');
  const [picked, setPicked] = useState<Map<string, string>>(new Map()); // name -> id
  const [query, setQuery] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!compact) ref.current?.focus();
  }, [compact]);

  const matches = useMemo(
    () => (query === null ? [] : people.filter((p) => p.name.toLowerCase().startsWith(query.toLowerCase())).slice(0, 5)),
    [people, query],
  );

  function onChange(value: string) {
    setText(value);
    const caret = ref.current?.selectionStart ?? value.length;
    const m = /@([\p{L}\p{N}._-]*)$/u.exec(value.slice(0, caret));
    setQuery(m ? m[1]! : null);
  }

  function choose(p: { id: string; name: string }) {
    const caret = ref.current?.selectionStart ?? text.length;
    const before = text.slice(0, caret).replace(/@([\p{L}\p{N}._-]*)$/u, `@${p.name} `);
    setText(before + text.slice(caret));
    setPicked((m) => new Map(m).set(p.name, p.id));
    setQuery(null);
    setTimeout(() => ref.current?.focus());
  }

  async function submit() {
    const body = text.trim();
    if (!body) return;
    const mentions = [...picked].filter(([name]) => body.includes(`@${name}`)).map(([, id]) => id);
    setBusy(true);
    try {
      await onSubmit(body, mentions);
      setText('');
      setPicked(new Map());
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="composer" onClick={(e) => e.stopPropagation()}>
      <textarea
        ref={ref}
        value={text}
        rows={compact ? 1 : 3}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (matches.length && (e.key === 'Enter' || e.key === 'Tab')) {
            e.preventDefault();
            choose(matches[0]!);
          } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void submit();
          } else if (e.key === 'Escape') {
            if (query !== null) setQuery(null);
            else onCancel?.();
          }
        }}
        aria-label={placeholder}
      />
      {matches.length > 0 && (
        <ul className="suggestions mention-list" role="listbox">
          {matches.map((p) => (
            <li key={p.id}>
              <button role="option" aria-selected="false" onMouseDown={(e) => e.preventDefault()} onClick={() => choose(p)}>
                <Avatar name={p.name} seed={p.id} size={22} />
                <span>
                  {p.name}
                  <span className="muted small">{p.email}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {(text || !compact) && (
        <div className="composer-actions">
          {onCancel && <button className="btn small" onClick={onCancel}>Cancel</button>}
          <button className="btn small primary" disabled={!text.trim() || busy} onClick={() => void submit()}>
            {submitLabel}
          </button>
        </div>
      )}
    </div>
  );
}
