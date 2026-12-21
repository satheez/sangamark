import { useCallback, useEffect, useState } from 'react';
import type { AuditEntry, ServerStatus } from '@sangamark/shared';
import { api, errorMessage } from '../lib/api';
import { formatFull } from '../lib/activity';
import { timeAgo } from '../lib/time';
import { useToast } from '../components/Toast';

const size = (b: number) =>
  b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : b < 1073741824 ? `${(b / 1048576).toFixed(1)} MB` : `${(b / 1073741824).toFixed(2)} GB`;

const ACTIONS = ['', 'auth.', 'user.', 'sharing.', 'node.', 'group.'];

/** Admins: how the server is doing, its backups, and the audit log. */
export function AdminPage() {
  const toast = useToast();
  const [status, setStatus] = useState<ServerStatus | null>(null);
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [filter, setFilter] = useState('');
  const [more, setMore] = useState(true);

  useEffect(() => {
    api<ServerStatus>('/api/admin/status').then(setStatus).catch((err) => toast.error(errorMessage(err)));
  }, [toast]);

  const loadAudit = useCallback(
    async (before?: string) => {
      const q = new URLSearchParams({ limit: '100' });
      if (before) q.set('before', before);
      if (filter) q.set('action', filter);
      try {
        const page = await api<AuditEntry[]>(`/api/admin/audit?${q}`);
        setEntries((prev) => (before ? [...prev, ...page] : page));
        setMore(page.length === 100);
      } catch (err) {
        toast.error(errorMessage(err));
      }
    },
    [filter, toast],
  );
  useEffect(() => {
    void loadAudit();
  }, [loadAudit]);

  return (
    <div className="content-page">
      <h1>Server</h1>
      {status && (
        <>
          <p className="muted">
            Version {status.version}, running since {formatFull(status.startedAt)}
          </p>
          <div className="stats">
            <Stat label="Active members" value={status.users.active} note={status.users.disabled ? `${status.users.disabled} disabled` : undefined} />
            <Stat label="Documents" value={status.documents} note={`${status.folders} folders`} />
            <Stat label="Open right now" value={status.openDocuments} note={`${status.liveConnections} editors connected`} />
            <Stat label="Database" value={size(status.databaseBytes)} />
            <Stat label="Images" value={size(status.uploadsBytes)} />
            <Stat label="Email" value={status.emailEnabled ? 'On' : 'Off'} note={status.emailEnabled ? undefined : 'Set SMTP_URL to turn on'} />
          </div>
          <h2 className="section-h">Backups</h2>
          {status.backups === null ? (
            <p className="muted small">
              Automatic backups are off. Start them with <code>docker compose --profile backup up -d</code>; see the README.
            </p>
          ) : status.backups.length === 0 ? (
            <p className="muted small">No backups yet. The first runs shortly after the backup service starts.</p>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>File</th>
                  <th>Size</th>
                  <th>Made</th>
                </tr>
              </thead>
              <tbody>
                {status.backups.map((b) => (
                  <tr key={b.name}>
                    <td><code>{b.name}</code></td>
                    <td>{size(b.bytes)}</td>
                    <td title={formatFull(b.at)}>{timeAgo(b.at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}

      <div className="page-head section-h">
        <h2>Audit log</h2>
        <select value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Show" style={{ width: 'auto' }}>
          {ACTIONS.map((a) => (
            <option key={a} value={a}>
              {a === '' ? 'Everything' : { 'auth.': 'Sign-ins', 'user.': 'Members', 'sharing.': 'Sharing', 'node.': 'Deletions', 'group.': 'Groups' }[a]}
            </option>
          ))}
        </select>
      </div>
      <table className="table audit">
        <thead>
          <tr>
            <th>When</th>
            <th>Who</th>
            <th>What</th>
            <th>Details</th>
            <th>From</th>
          </tr>
        </thead>
        <tbody>
          {entries.map((e) => (
            <tr key={e.id}>
              <td title={formatFull(e.at)}>{timeAgo(e.at)}</td>
              <td>{e.actor?.name ?? '—'}</td>
              <td><code>{e.action}</code></td>
              <td className="small muted">{Object.entries(e.details).map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`).join(', ')}</td>
              <td className="small muted">{e.ip ?? ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {more && entries.length > 0 && (
        <button className="btn" onClick={() => void loadAudit(entries.at(-1)!.at)}>
          Load older
        </button>
      )}
    </div>
  );
}

function Stat({ label, value, note }: { label: string; value: string | number; note?: string }) {
  return (
    <div className="stat">
      <span className="muted small">{label}</span>
      <strong>{value}</strong>
      {note && <span className="muted small">{note}</span>}
    </div>
  );
}
