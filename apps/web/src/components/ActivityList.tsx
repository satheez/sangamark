import { useEffect, useState } from 'react';
import type { ActivityEntry } from '@sangamark/shared';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { byDay, describeActivity, formatFull, formatTime } from '../lib/activity';
import { Avatar } from './Avatar';

/** The changelog of a document, or of a folder and what is inside it. */
export function ActivityList({ nodeId, inFolder, refreshKey }: { nodeId: string; inFolder: boolean; refreshKey?: unknown }) {
  const { user } = useAuth();
  const [items, setItems] = useState<ActivityEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api<ActivityEntry[]>(`/api/nodes/${nodeId}/activity`)
      .then((a) => !cancelled && setItems(a))
      .catch((err) => !cancelled && setError(errorMessage(err)));
    return () => {
      cancelled = true;
    };
  }, [nodeId, refreshKey]);

  if (error) return <p className="form-error">{error}</p>;
  if (!items) return <div className="panel-loading" aria-busy="true" />;
  if (items.length === 0) return <p className="muted small">No changes yet.</p>;

  return (
    <div className="activity">
      {byDay(items, (a) => a.endedAt).map((g) => (
        <section key={g.day}>
          <h4 className="panel-day">{g.day}</h4>
          <ul>
            {g.items.map((a) => {
              const who = a.actor ? (a.actor.id === user?.id ? 'You' : a.actor.name) : 'Someone';
              const range =
                a.action === 'edited' && formatTime(a.startedAt) !== formatTime(a.endedAt)
                  ? `${formatTime(a.startedAt)} to ${formatTime(a.endedAt)}`
                  : formatTime(a.endedAt);
              return (
                <li key={a.id} title={formatFull(a.endedAt)}>
                  <Avatar name={a.actor?.name ?? '?'} seed={a.actor?.id} size={24} />
                  <span>
                    <strong>{who}</strong> {describeActivity(a, { inFolder })}
                    <span className="muted small">{range}</span>
                  </span>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}
