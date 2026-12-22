import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Globe, Link2, Lock, Users, X } from 'lucide-react';
import type { DirectoryEntry, Grant, GrantRole, Sharing } from '@sangamark/shared';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { Avatar } from './Avatar';
import { webLink } from '../lib/platform';
import { Modal } from './Modal';
import { useToast } from './Toast';
import { confirmDialog, promptDialog } from './Dialogs';

const ROLE_LABEL: Record<GrantRole, string> = { viewer: 'Viewer', commenter: 'Commenter', editor: 'Editor' };

type Candidate =
  | { kind: 'user'; id: string; name: string; email: string }
  | { kind: 'group'; id: string; name: string; memberCount: number }
  | { kind: 'everyone' };

const candidateKey = (c: Candidate) => (c.kind === 'everyone' ? 'everyone' : `${c.kind}:${c.id}`);
const candidateName = (c: Candidate) => (c.kind === 'everyone' ? 'Everyone on this server' : c.name);

export function ShareDialog({ nodeId, onClose }: { nodeId: string; onClose: () => void }) {
  const { user } = useAuth();
  const toast = useToast();
  const [sharing, setSharing] = useState<Sharing | null>(null);
  const [directory, setDirectory] = useState<DirectoryEntry | null>(null);
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<Candidate | null>(null);
  const [role, setRole] = useState<GrantRole>('editor');
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  const load = useCallback(async () => {
    try {
      setSharing(await api<Sharing>(`/api/nodes/${nodeId}/sharing`));
    } catch (err) {
      toast.error(errorMessage(err));
      closeRef.current();
    }
  }, [nodeId, toast]);

  useEffect(() => {
    void load();
    api<DirectoryEntry>('/api/directory').then(setDirectory).catch(() => {});
  }, [load]);

  const direct = sharing?.grants.filter((g) => !g.inheritedFrom) ?? [];
  const inherited = sharing?.grants.filter((g) => g.inheritedFrom) ?? [];

  const suggestions = useMemo(() => {
    if (!directory || !sharing) return [];
    const taken = new Set(direct.map((g) => (g.principal.type === 'everyone' ? 'everyone' : `${g.principal.type}:${g.principal.id}`)));
    taken.add(`user:${sharing.owner.id}`);
    const all: Candidate[] = [
      { kind: 'everyone' },
      ...directory.groups.map((g) => ({ kind: 'group' as const, ...g })),
      ...directory.users.map((u) => ({ kind: 'user' as const, ...u })),
    ];
    const q = query.trim().toLowerCase();
    return all
      .filter((c) => !taken.has(candidateKey(c)))
      .filter((c) => {
        if (!q) return true;
        const hay = c.kind === 'user' ? `${c.name} ${c.email}` : candidateName(c);
        return hay.toLowerCase().includes(q);
      })
      .slice(0, 8);
  }, [directory, sharing, direct, query]);

  async function run(fn: () => Promise<unknown>, done?: string) {
    setBusy(true);
    try {
      await fn();
      await load();
      if (done) toast.info(done);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const add = () => {
    if (!picked) return;
    const body =
      picked.kind === 'everyone'
        ? { principalType: 'everyone', role }
        : { principalType: picked.kind, principalId: picked.id, role };
    void run(async () => {
      await api(`/api/nodes/${nodeId}/sharing/grants`, { method: 'PUT', body });
      setPicked(null);
      setQuery('');
    }, `Shared with ${candidateName(picked)}`);
  };

  const setGrantRole = (g: Grant, next: GrantRole) =>
    run(() =>
      api(`/api/nodes/${nodeId}/sharing/grants`, {
        method: 'PUT',
        body: g.principal.type === 'everyone' ? { principalType: 'everyone', role: next } : { principalType: g.principal.type, principalId: g.principal.id, role: next },
      }),
    );

  const remove = (g: Grant) => run(() => api(`/api/nodes/${nodeId}/sharing/grants/${g.id}`, { method: 'DELETE' }));

  const makeOwner = async (g: Grant) => {
    if (!g.principal.id || !sharing) return;
    const ok = await confirmDialog({
      title: `Make ${g.principal.name} the owner?`,
      message: `“${sharing.node.title}” will belong to them. You will keep edit access.`,
      confirmLabel: 'Make owner',
    });
    if (!ok) return;
    void run(() => api(`/api/nodes/${nodeId}/owner`, { method: 'POST', body: { userId: g.principal.id } }), `${g.principal.name} is now the owner`);
  };

  const copyLink = async () => {
    const url = webLink(`/d/${nodeId}`);
    try {
      await navigator.clipboard.writeText(url);
      toast.info('Link copied');
    } catch {
      await promptDialog({ title: 'Copy this link', label: 'Link', value: url, confirmLabel: 'Done' });
    }
  };

  const isOwner = sharing?.node.role === 'owner';
  const canManage = !!sharing?.canManage;

  return (
    <Modal
      title={sharing ? <>Share “{sharing.node.title}”</> : 'Share'}
      onClose={onClose}
      width={560}
      footer={
        <>
          {sharing?.node.type === 'doc' && (
            <button className="btn" onClick={() => void copyLink()}>
              <Link2 size={16} /> Copy link
            </button>
          )}
          <span className="spacer" />
          <button className="btn primary" onClick={onClose}>Done</button>
        </>
      }
    >
      {!sharing ? (
        <div className="modal-loading" aria-busy="true" />
      ) : (
        <>
          {canManage ? (
            <div className="share-add">
              <div className="share-search">
                {picked ? (
                  <span className="chip">
                    {picked.kind === 'everyone' ? <Globe size={14} /> : picked.kind === 'group' ? <Users size={14} /> : null}
                    {candidateName(picked)}
                    <button aria-label="Clear" onClick={() => { setPicked(null); setTimeout(() => inputRef.current?.focus()); }}>
                      <X size={13} />
                    </button>
                  </span>
                ) : (
                  <input
                    ref={inputRef}
                    placeholder="Add people, groups or everyone"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    aria-label="Add people, groups or everyone"
                  />
                )}
                <select value={role} onChange={(e) => setRole(e.target.value as GrantRole)} aria-label="Role">
                  {Object.entries(ROLE_LABEL).map(([v, l]) => (
                    <option key={v} value={v}>{l}</option>
                  ))}
                </select>
                <button className="btn primary" disabled={!picked || busy} onClick={add}>Share</button>
              </div>
              {!picked && (query || suggestions.length > 0) && (
                <ul className="suggestions" role="listbox">
                  {suggestions.length === 0 && <li className="muted small">No one matches “{query}”.</li>}
                  {suggestions.map((c) => (
                    <li key={candidateKey(c)}>
                      <button role="option" aria-selected="false" onClick={() => setPicked(c)}>
                        {c.kind === 'user' ? (
                          <Avatar name={c.name} seed={c.id} size={26} />
                        ) : (
                          <span className="principal-icon">{c.kind === 'group' ? <Users size={15} /> : <Globe size={15} />}</span>
                        )}
                        <span>
                          {candidateName(c)}
                          <span className="muted small">
                            {c.kind === 'user' ? c.email : c.kind === 'group' ? `Group, ${c.memberCount} members` : 'All current and future members'}
                          </span>
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : (
            <p className="muted small">Only the owner{sharing.editorsCanShare ? ' and editors' : ''} can change who has access.</p>
          )}

          <h3 className="share-h">People with access</h3>
          <ul className="access-list">
            <li>
              <Avatar name={sharing.owner.name} seed={sharing.owner.id} size={32} />
              <span className="access-who">
                <span>{sharing.owner.name} {sharing.owner.id === user?.id && <span className="muted">(you)</span>}</span>
                {sharing.owner.email && <span className="muted small">{sharing.owner.email}</span>}
              </span>
              <span className="access-role muted">Owner</span>
            </li>
            {direct.map((g) => (
              <li key={g.id}>
                <PrincipalAvatar g={g} />
                <span className="access-who">
                  <span>{g.principal.name} {g.principal.id === user?.id && <span className="muted">(you)</span>}</span>
                  <span className="muted small">
                    {g.principal.email ?? (g.principal.type === 'group' ? 'Group' : 'All members')}
                    {g.grantedBy && ` · added by ${g.grantedBy.name}`}
                  </span>
                </span>
                {canManage ? (
                  <span className="access-role">
                    <select value={g.role} disabled={busy} onChange={(e) => void setGrantRole(g, e.target.value as GrantRole)} aria-label={`Role for ${g.principal.name}`}>
                      {Object.entries(ROLE_LABEL).map(([v, l]) => (
                        <option key={v} value={v}>{l}</option>
                      ))}
                    </select>
                    {isOwner && g.principal.type === 'user' && (
                      <button className="link-btn" onClick={() => void makeOwner(g)}>Make owner</button>
                    )}
                    <button className="icon-btn" aria-label={`Remove ${g.principal.name}`} title="Remove access" onClick={() => void remove(g)}>
                      <X size={16} />
                    </button>
                  </span>
                ) : (
                  <span className="access-role muted">
                    {ROLE_LABEL[g.role]}
                    {g.principal.id === user?.id && (
                      <button className="link-btn" onClick={async () => {
                        if (await confirmDialog({ title: 'Remove your own access?', confirmLabel: 'Leave', danger: true })) await remove(g);
                      }}>Leave</button>
                    )}
                  </span>
                )}
              </li>
            ))}
            {inherited.map((g) => (
              <li key={g.id} className="inherited">
                <PrincipalAvatar g={g} />
                <span className="access-who">
                  {g.principal.name}
                  <span className="muted small">From folder “{g.inheritedFrom?.title}”</span>
                </span>
                <span className="access-role muted">{ROLE_LABEL[g.role]}</span>
              </li>
            ))}
          </ul>

          {sharing.node.type === 'doc' || canManage ? (
            <>
              <h3 className="share-h">General access</h3>
              <div className="general-access">
                <span className="principal-icon">{sharing.linkRole ? <Globe size={16} /> : <Lock size={16} />}</span>
                <span className="access-who">
                  <select
                    className="plain-select"
                    value={sharing.linkRole ? 'link' : 'restricted'}
                    disabled={!canManage || busy}
                    onChange={(e) =>
                      void run(() =>
                        api(`/api/nodes/${nodeId}/sharing`, { method: 'PATCH', body: { linkRole: e.target.value === 'link' ? 'viewer' : null } }),
                      )
                    }
                    aria-label="General access"
                  >
                    <option value="restricted">Restricted</option>
                    <option value="link">Anyone on this server with the link</option>
                  </select>
                  <span className="muted small">
                    {sharing.linkRole ? 'Anyone signed in who has the link can open it' : 'Only people with access can open it'}
                  </span>
                </span>
                {sharing.linkRole && (
                  <select
                    value={sharing.linkRole}
                    disabled={!canManage || busy}
                    onChange={(e) => void run(() => api(`/api/nodes/${nodeId}/sharing`, { method: 'PATCH', body: { linkRole: e.target.value } }))}
                    aria-label="Link role"
                  >
                    {Object.entries(ROLE_LABEL).map(([v, l]) => (
                      <option key={v} value={v}>{l}</option>
                    ))}
                  </select>
                )}
              </div>
            </>
          ) : null}

          {isOwner && (
            <div className="owner-settings">
              <label className="check">
                <input
                  type="checkbox"
                  checked={sharing.editorsCanShare}
                  disabled={busy}
                  onChange={(e) => void run(() => api(`/api/nodes/${nodeId}/sharing`, { method: 'PATCH', body: { editorsCanShare: e.target.checked } }))}
                />
                Editors can change who has access
              </label>
              {sharing.node.type === 'folder' && (
                <label className="check">
                  <input
                    type="checkbox"
                    checked={sharing.isRestricted}
                    disabled={busy}
                    onChange={(e) => void run(() => api(`/api/nodes/${nodeId}/sharing`, { method: 'PATCH', body: { isRestricted: e.target.checked } }))}
                  />
                  Restricted folder: ignore access from the folders above
                </label>
              )}
            </div>
          )}
        </>
      )}
    </Modal>
  );
}

function PrincipalAvatar({ g }: { g: Grant }) {
  if (g.principal.type === 'user') return <Avatar name={g.principal.name} seed={g.principal.id ?? undefined} size={32} />;
  return <span className="principal-icon big">{g.principal.type === 'group' ? <Users size={16} /> : <Globe size={16} />}</span>;
}
