import { useEffect, useMemo, useState } from 'react';
import { EditorContent, useEditor } from '@tiptap/react';
import { diffWordsWithSpace } from 'diff';
import { Copy, History, RotateCcw, X } from 'lucide-react';
import type { TreeNode, VersionDetail } from '@sangamark/shared';
import { contentExtensions } from '@sangamark/editor';
import { serverUrl } from '../lib/platform';
import { api, errorMessage } from '../lib/api';
import { formatFull, versionLabel } from '../lib/activity';
import { useToast } from './Toast';
import { confirmDialog } from './Dialogs';

interface Props {
  docId: string;
  versionId: string;
  canEdit: boolean;
  onClose: () => void;
  onRestored: () => void;
  onCopied: (node: TreeNode) => void;
}

/** A read-only look at an old version, with its changes highlighted on request. */
export function VersionView({ docId, versionId, canEdit, onClose, onRestored, onCopied }: Props) {
  const toast = useToast();
  const [version, setVersion] = useState<VersionDetail | null>(null);
  const [showChanges, setShowChanges] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setVersion(null);
    api<VersionDetail>(`/api/docs/${docId}/versions/${versionId}`)
      .then((v) => !cancelled && setVersion(v))
      .catch((err) => toast.error(errorMessage(err)));
    return () => {
      cancelled = true;
    };
  }, [docId, versionId, toast]);

  const editor = useEditor(
    {
      extensions: contentExtensions({ imageBase: serverUrl() || undefined }),
      content: (version?.content as object) ?? '',
      editable: false,
      editorProps: { attributes: { class: 'doc-content' } },
    },
    [version],
  );

  const parts = useMemo(
    () => (version ? diffWordsWithSpace(version.previousMarkdown, version.markdown) : []),
    [version],
  );
  const changed = parts.some((p) => p.added || p.removed);

  async function restore() {
    if (!version) return;
    const ok = await confirmDialog({
      title: 'Restore this version?',
      message: 'Everyone editing will see it at once. The current text is saved as a version first, so you can go back.',
      confirmLabel: 'Restore',
    });
    if (!ok) return;
    setBusy(true);
    try {
      await api(`/api/docs/${docId}/versions/${versionId}/restore`, { method: 'POST' });
      toast.info('Version restored');
      onRestored();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function copy() {
    setBusy(true);
    try {
      const node = await api<TreeNode>(`/api/docs/${docId}/versions/${versionId}/copy`, { method: 'POST' });
      toast.info(`Made a copy: “${node.title}”`);
      onCopied(node);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="version-bar">
        <History size={18} />
        <span className="version-bar-title">
          {version ? (
            <>
              {versionLabel(version) || 'Version'} <span className="muted">· {formatFull(version.createdAt)}</span>
            </>
          ) : (
            'Loading version…'
          )}
        </span>
        <label className="check">
          <input type="checkbox" checked={showChanges} onChange={(e) => setShowChanges(e.target.checked)} />
          Show changes
        </label>
        <span className="spacer" />
        <button className="btn small" disabled={!version || busy} onClick={() => void copy()}>
          <Copy size={14} /> Make a copy
        </button>
        {canEdit && (
          <button className="btn small primary" disabled={!version || busy} onClick={() => void restore()}>
            <RotateCcw size={14} /> Restore this version
          </button>
        )}
        <button className="icon-btn" aria-label="Back to the current version" title="Back to the current version" onClick={onClose}>
          <X size={18} />
        </button>
      </div>
      <div className="canvas">
        <div className="page">
          {!version ? null : showChanges ? (
            <div className="diff-view">
              {!changed && <p className="muted small">No text changes from the version before.</p>}
              {parts.map((p, i) =>
                p.added ? (
                  <ins key={i}>{p.value}</ins>
                ) : p.removed ? (
                  <del key={i}>{p.value}</del>
                ) : (
                  <span key={i}>{p.value}</span>
                ),
              )}
            </div>
          ) : (
            <EditorContent editor={editor} />
          )}
        </div>
      </div>
    </>
  );
}
