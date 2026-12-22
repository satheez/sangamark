import { useCallback, useEffect, useState } from 'react';
import { CloudCheck, Download } from 'lucide-react';
import * as Y from 'yjs';
import { ydocToMarkdown } from '@sangamark/editor';
import { confirmDialog } from '../components/Dialogs';
import { useToast } from '../components/Toast';
import { errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { offlineStore, type PendingChanges } from '../lib/offline';
import { saveMarkdown } from '../lib/save';

/** Desktop: changes still waiting to be sent, and documents whose changes the server refused. */
export function UnsyncedPage() {
  const toast = useToast();
  const { offline } = useAuth();
  const [refused, setRefused] = useState<{ id: string; title: string; reason: string }[] | null>(null);
  const [pending, setPending] = useState<PendingChanges | null>(null);

  const load = useCallback(async () => {
    const [r, p] = await Promise.all([offlineStore().listUnsynced(), offlineStore().listPending()]);
    setRefused(r);
    setPending(p);
  }, []);
  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 2000);
    return () => clearInterval(timer);
  }, [load, offline]);

  async function save(id: string, title: string) {
    try {
      const local = await offlineStore().getDoc(id);
      if (!local) return toast.error('The copy on this computer is gone');
      const doc = new Y.Doc();
      Y.applyUpdate(doc, local.state);
      if (await saveMarkdown(title, ydocToMarkdown(doc))) toast.info(`“${title}” saved`);
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  const waiting = !!pending && (pending.docs.length > 0 || pending.folderChanges > 0);

  return (
    <div className="content-page">
      <h1>Not synced</h1>
      <p className="muted">Changes made on this computer that are not on the server yet.</p>

      {refused && !refused.length && !waiting && (
        <div className="empty-state inline">
          <CloudCheck size={36} strokeWidth={1.4} />
          <p>Everything is synced.</p>
        </div>
      )}

      {pending && waiting && (
        <div className="card">
          <h2>Waiting to be sent</h2>
          <p className="muted small">
            {offline ? 'These are sent by themselves as soon as the server is reachable.' : 'Sending these now.'}
          </p>
          <ul className="plain-list">
            {pending.docs.map((d) => (
              <li key={d.id}>{d.title}</li>
            ))}
            {pending.folderChanges > 0 && (
              <li>
                {pending.folderChanges} {pending.folderChanges === 1 ? 'change' : 'changes'} to files and folders (new, renamed, moved or deleted)
              </li>
            )}
          </ul>
        </div>
      )}

      {!!refused?.length && (
        <div className="card">
          <h2>Could not be sent</h2>
          <p className="muted small">The server did not accept these changes. They are kept here so you can save them.</p>
          <table className="table">
            <thead>
              <tr>
                <th>Document</th>
                <th>Why</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {refused.map((u) => (
                <tr key={u.id}>
                  <td>{u.title}</td>
                  <td className="muted">{u.reason}</td>
                  <td className="actions">
                    <button className="btn small" onClick={() => void save(u.id, u.title)}>
                      <Download size={14} /> Save as .md
                    </button>
                    <button
                      className="btn small danger-text"
                      onClick={async () => {
                        const ok = await confirmDialog({
                          title: 'Remove this copy?',
                          message: `Your changes to “${u.title}” exist only on this computer. Removing them cannot be undone.`,
                          confirmLabel: 'Remove',
                          danger: true,
                        });
                        if (!ok) return;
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
        </div>
      )}
    </div>
  );
}
