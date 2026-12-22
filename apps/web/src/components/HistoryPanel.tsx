import { useCallback, useEffect, useState } from 'react';
import { Bookmark, X } from 'lucide-react';
import type { VersionSummary } from '@sangamark/shared';
import { api, errorMessage } from '../lib/api';
import { byDay, formatFull, formatTime, versionLabel } from '../lib/activity';
import { ActivityList } from './ActivityList';
import { Avatar } from './Avatar';
import { useToast } from './Toast';
import { promptDialog } from './Dialogs';

interface Props {
  docId: string;
  canEdit: boolean;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  onClose: () => void;
  /** Bumped by the page after a restore so the list reloads. */
  refreshKey: number;
}

export function HistoryPanel({ docId, canEdit, selectedId, onSelect, onClose, refreshKey }: Props) {
  const toast = useToast();
  const [tab, setTab] = useState<'versions' | 'activity'>('versions');
  const [versions, setVersions] = useState<VersionSummary[] | null>(null);

  const load = useCallback(async () => {
    try {
      setVersions(await api<VersionSummary[]>(`/api/docs/${docId}/versions`));
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }, [docId, toast]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  async function nameCurrent() {
    const name = await promptDialog({ title: 'Name this version', label: 'Name', placeholder: 'Sent for review', confirmLabel: 'Save' });
    if (!name?.trim()) return;
    try {
      await api(`/api/docs/${docId}/versions`, { method: 'POST', body: { name: name.trim() } });
      toast.info(`Saved version “${name.trim()}”`);
      await load();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  async function rename(v: VersionSummary) {
    const name = await promptDialog({ title: 'Name this version', label: 'Name', value: v.name ?? '', placeholder: 'Sent for review', confirmLabel: 'Save' });
    if (!name?.trim()) return;
    try {
      await api(`/api/docs/${docId}/versions/${v.id}`, { method: 'PATCH', body: { name: name.trim() } });
      await load();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  return (
    <aside className="history-panel" aria-label="Version history">
      <div className="panel-head">
        <div className="tabs" role="tablist">
          <button role="tab" aria-selected={tab === 'versions'} className={tab === 'versions' ? 'on' : ''} onClick={() => setTab('versions')}>
            Versions
          </button>
          <button role="tab" aria-selected={tab === 'activity'} className={tab === 'activity' ? 'on' : ''} onClick={() => setTab('activity')}>
            Changes
          </button>
        </div>
        <button className="icon-btn" aria-label="Close history" onClick={onClose}>
          <X size={18} />
        </button>
      </div>
      <div className="panel-body">
        {tab === 'versions' ? (
          <>
            <button className={`version-item current${selectedId === null ? ' selected' : ''}`} onClick={() => onSelect(null)}>
              <strong>Current version</strong>
              <span className="muted small">What everyone is editing now</span>
            </button>
            {canEdit && (
              <button className="btn small name-version" onClick={() => void nameCurrent()}>
                <Bookmark size={14} /> Name current version
              </button>
            )}
            {!versions ? (
              <div className="panel-loading" aria-busy="true" />
            ) : versions.length === 0 ? (
              <p className="muted small">Versions appear here a few minutes after editing.</p>
            ) : (
              byDay(versions, (v) => v.createdAt).map((g) => (
                <section key={g.day}>
                  <h4 className="panel-day">{g.day}</h4>
                  {g.items.map((v) => {
                    const label = versionLabel(v);
                    return (
                      <div key={v.id} className={`version-item${selectedId === v.id ? ' selected' : ''}`}>
                        <button className="version-main" onClick={() => onSelect(v.id)} title={formatFull(v.createdAt)}>
                          <span className="version-time">{formatTime(v.createdAt)}</span>
                          {label && <span className={`version-name${v.kind === 'named' ? ' named' : ''}`}>{label}</span>}
                          <span className="version-people">
                            {v.contributors.slice(0, 5).map((c) => (
                              <span key={c.id} className="version-person">
                                <Avatar name={c.name} seed={c.id} size={18} /> {c.name}
                              </span>
                            ))}
                          </span>
                        </button>
                        {canEdit && v.kind !== 'named' && (
                          <button className="link-btn version-rename" onClick={() => void rename(v)}>Name</button>
                        )}
                      </div>
                    );
                  })}
                </section>
              ))
            )}
          </>
        ) : (
          <ActivityList nodeId={docId} inFolder={false} refreshKey={refreshKey} />
        )}
      </div>
    </aside>
  );
}
