import { useCallback, useEffect, useState } from 'react';
import { FileText, Folder, RotateCcw, Trash2 } from 'lucide-react';
import type { TrashItem } from '@sangamark/shared';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { timeAgo } from '../lib/time';
import { useWorkspace } from '../lib/workspace';
import { useToast } from '../components/Toast';
import { confirmDialog } from '../components/Dialogs';
import { formatFull } from '../lib/activity';

export function TrashPage() {
  const ws = useWorkspace();
  const { user } = useAuth();
  const toast = useToast();
  const [items, setItems] = useState<TrashItem[] | null>(null);

  const load = useCallback(async () => {
    try {
      setItems(await api<TrashItem[]>('/api/trash'));
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }, [toast]);

  useEffect(() => {
    void load();
  }, [load]);

  async function restore(item: TrashItem) {
    try {
      await api(`/api/trash/${item.id}/restore`, { method: 'POST' });
      toast.info(`"${item.title}" restored`);
      await Promise.all([load(), ws.reload()]);
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  async function purge(item: TrashItem) {
    const extra = item.childCount ? ` and the ${item.childCount} items inside it` : '';
    const ok = await confirmDialog({
      title: 'Delete forever?',
      message: `“${item.title}”${extra} will be deleted for good. This cannot be undone.`,
      confirmLabel: 'Delete forever',
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`/api/trash/${item.id}`, { method: 'DELETE' });
      await load();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  return (
    <div className="content-page">
      <h1>Trash</h1>
      <p className="muted">Items stay here for 30 days, then they are deleted for good.</p>
      {items && items.length === 0 && (
        <div className="empty-state inline">
          <Trash2 size={36} strokeWidth={1.4} />
          <p>Trash is empty.</p>
        </div>
      )}
      {items && items.length > 0 && (
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Deleted by</th>
              <th>Deleted</th>
              <th aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {items.map((item) => (
              <tr key={item.id}>
                <td>
                  <span className="cell-name">
                    {item.type === 'folder' ? <Folder size={16} className="icon-folder" /> : <FileText size={16} className="icon-doc" />}
                    {item.title}
                    {item.childCount > 0 && <span className="muted small">+{item.childCount} inside</span>}
                  </span>
                </td>
                <td>{item.deletedBy ? (item.deletedBy.id === user?.id ? 'You' : item.deletedBy.name) : '—'}</td>
                <td title={formatFull(item.deletedAt)}>{timeAgo(item.deletedAt)}</td>
                <td className="actions">
                  <button className="btn small" onClick={() => void restore(item)}>
                    <RotateCcw size={14} /> Restore
                  </button>
                  {(item.ownerId === user?.id || user?.role === 'admin') && (
                    <button className="btn small danger-text" onClick={() => void purge(item)}>
                      Delete forever
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
