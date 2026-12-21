import { useCallback, useEffect, useState } from 'react';
import { CloudOff, Download } from 'lucide-react';
import * as Y from 'yjs';
import { ydocToMarkdown } from '@sangamark/editor';
import { offlineStore } from '../lib/offline';
import { useToast } from '../components/Toast';

/** Desktop: documents whose offline changes the server refused, kept here to export. */
export function UnsyncedPage() {
  const toast = useToast();
  const [items, setItems] = useState<{ id: string; title: string; reason: string }[] | null>(null);
  const load = useCallback(async () => setItems(await offlineStore().listUnsynced()), []);
  useEffect(() => {
    void load();
  }, [load]);

  async function download(id: string, title: string) {
    const local = await offlineStore().getDoc(id);
    if (!local) return toast.error('The copy on this computer is gone');
    const doc = new Y.Doc();
    Y.applyUpdate(doc, local.state);
    const blob = new Blob([ydocToMarkdown(doc)], { type: 'text/markdown;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${title.replace(/[\\/:*?"<>|]+/g, '').trim() || 'document'}.md`;
    a.click();
  }

  return (
    <div className="content-page">
      <h1>Not synced</h1>
      <p className="muted">These documents changed on this computer while offline, but the changes could not be sent. They are kept here so you can save them.</p>
      {items?.length === 0 && (
        <div className="empty-state inline">
          <CloudOff size={36} strokeWidth={1.4} />
          <p>Everything is synced.</p>
        </div>
      )}
      {!!items?.length && (
        <table className="table">
          <thead>
            <tr>
              <th>Document</th>
              <th>Why</th>
              <th aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {items.map((u) => (
              <tr key={u.id}>
                <td>{u.title}</td>
                <td className="muted">{u.reason}</td>
                <td className="actions">
                  <button className="btn small" onClick={() => void download(u.id, u.title)}>
                    <Download size={14} /> Save as .md
                  </button>
                  <button
                    className="btn small danger-text"
                    onClick={async () => {
                      if (!confirm(`Remove the copy of “${u.title}” from this computer?`)) return;
                      await offlineStore().forgetUnsynced(u.id);
                      await load();
                    }}
                  >
                    Remove
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
