import { useEffect, useState } from 'react';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import { initials } from './Avatar';

interface Peer {
  id: string;
  name: string;
  color: string;
  editing: boolean;
}

const EDITING_WINDOW_MS = 60_000;
const MAX_SHOWN = 4;

/** Avatars of everyone else with this document open, marked as editing or viewing. */
export function PresenceBar({ provider, selfId }: { provider: HocuspocusProvider; selfId: string }) {
  const [peers, setPeers] = useState<Peer[]>([]);

  useEffect(() => {
    const awareness = provider.awareness;
    if (!awareness) return;
    const read = () => {
      const now = Date.now();
      const byUser = new Map<string, Peer>();
      awareness.getStates().forEach((state, clientId) => {
        if (clientId === awareness.clientID) return;
        const u = state.user as { id?: string; name?: string; color?: string } | undefined;
        if (!u?.id || !u.name || u.id === selfId) return;
        const editing = typeof state.activeAt === 'number' && now - state.activeAt < EDITING_WINDOW_MS;
        const prev = byUser.get(u.id);
        byUser.set(u.id, { id: u.id, name: u.name, color: u.color ?? '#888', editing: editing || !!prev?.editing });
      });
      setPeers([...byUser.values()].sort((a, b) => Number(b.editing) - Number(a.editing) || a.name.localeCompare(b.name)));
    };
    read();
    awareness.on('change', read);
    const timer = setInterval(read, 15_000); // let "editing" fade to "viewing"
    return () => {
      awareness.off('change', read);
      clearInterval(timer);
    };
  }, [provider, selfId]);

  if (peers.length === 0) return null;
  const shown = peers.slice(0, MAX_SHOWN);
  const extra = peers.length - shown.length;
  const label = peers.map((p) => `${p.name} (${p.editing ? 'editing' : 'viewing'})`).join(', ');

  return (
    <div className="presence" aria-label={`Also here: ${label}`} title={label}>
      {shown.map((p) => (
        <span
          key={p.id}
          className={`presence-avatar${p.editing ? '' : ' idle'}`}
          style={{ background: p.color, boxShadow: `0 0 0 2px var(--surface), 0 0 0 4px ${p.color}` }}
          title={`${p.name}, ${p.editing ? 'editing' : 'viewing'}`}
        >
          {initials(p.name)}
        </span>
      ))}
      {extra > 0 && <span className="presence-avatar more">+{extra}</span>}
    </div>
  );
}
