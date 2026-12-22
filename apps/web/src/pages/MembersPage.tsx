import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Pencil, Trash2, UserPlus, Users } from 'lucide-react';
import type { Group, User } from '@sangamark/shared';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { timeAgo } from '../lib/time';
import { Avatar } from '../components/Avatar';
import { Modal } from '../components/Modal';
import { useToast } from '../components/Toast';
import { confirmDialog } from '../components/Dialogs';

export function MembersPage() {
  const { user: me } = useAuth();
  const toast = useToast();
  const [users, setUsers] = useState<User[] | null>(null);
  const [adding, setAdding] = useState(false);

  const load = useCallback(async () => {
    try {
      setUsers(await api<User[]>('/api/users'));
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }, [toast]);

  useEffect(() => {
    void load();
  }, [load]);

  async function update(u: User, changes: { role?: 'admin' | 'member'; disabled?: boolean }) {
    try {
      await api(`/api/users/${u.id}`, { method: 'PATCH', body: changes });
      await load();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  const [removing, setRemoving] = useState<User | null>(null);

  async function updateRaw(u: User, body: object) {
    try {
      await api(`/api/users/${u.id}`, { method: 'PATCH', body });
      await load();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  return (
    <div className="content-page">
      <div className="page-head">
        <div>
          <h1>Members</h1>
          <p className="muted">Everyone who can sign in to this server.</p>
        </div>
        <button className="btn primary" onClick={() => setAdding(true)}>
          <UserPlus size={16} /> Add member
        </button>
      </div>

      {adding && <AddMember onDone={() => { setAdding(false); void load(); }} onCancel={() => setAdding(false)} />}

      {users && (
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Role</th>
              <th>Added by</th>
              <th>Last sign-in</th>
              <th aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {users.map((u) => (
              <tr key={u.id} className={u.disabled ? 'dim' : ''}>
                <td>
                  <span className="cell-person">
                    <Avatar name={u.name} seed={u.id} size={28} />
                    <span>
                      <strong>{u.name}</strong>
                      {u.id === me?.id && <span className="badge">You</span>}
                      {u.disabled && <span className="badge warn">Disabled</span>}
                      {u.twoStep && <span className="badge">Two-step</span>}
                      <br />
                      <span className="muted small">{u.email}</span>
                    </span>
                  </span>
                </td>
                <td>
                  <select
                    value={u.role}
                    disabled={u.id === me?.id}
                    onChange={(e) => void update(u, { role: e.target.value as 'admin' | 'member' })}
                    aria-label={`Role for ${u.name}`}
                  >
                    <option value="member">Member</option>
                    <option value="admin">Admin</option>
                  </select>
                </td>
                <td className="small">
                  {u.createdBy && u.createdBy.id !== u.id ? u.createdBy.name : 'Set up the server'}
                  <br />
                  <span className="muted">{timeAgo(u.createdAt)}</span>
                </td>
                <td className="small">{u.lastLoginAt ? timeAgo(u.lastLoginAt) : <span className="muted">Never</span>}</td>
                <td className="actions">
                  {u.id !== me?.id && (
                    <>
                      {u.twoStep && (
                        <button
                          className="btn small"
                          title="For someone who lost their phone"
                          onClick={async () => {
                            const ok = await confirmDialog({
                              title: `Turn off two-step sign-in for ${u.name}?`,
                              message: 'They can sign in with only their password until they set it up again.',
                              confirmLabel: 'Turn off',
                              danger: true,
                            });
                            if (ok) await updateRaw(u, { resetTwoStep: true });
                          }}
                        >
                          Reset two-step
                        </button>
                      )}
                      <button className="btn small" onClick={() => void update(u, { disabled: !u.disabled })}>
                        {u.disabled ? 'Enable' : 'Disable'}
                      </button>
                      <button className="btn small danger-text" onClick={() => setRemoving(u)}>
                        Remove
                      </button>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {users && <GroupsSection users={users.filter((u) => !u.disabled)} />}

      {removing && users && me && (
        <RemoveMember
          user={removing}
          heirs={users.filter((u) => u.id !== removing.id && !u.disabled)}
          defaultHeir={me.id}
          onClose={() => setRemoving(null)}
          onDone={() => {
            setRemoving(null);
            void load();
          }}
        />
      )}
    </div>
  );
}

function RemoveMember({
  user,
  heirs,
  defaultHeir,
  onClose,
  onDone,
}: {
  user: User;
  heirs: User[];
  defaultHeir: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const toast = useToast();
  const [heir, setHeir] = useState(defaultHeir);
  const [busy, setBusy] = useState(false);
  async function submit() {
    setBusy(true);
    try {
      await api(`/api/users/${user.id}?transferTo=${heir}`, { method: 'DELETE' });
      toast.info(`${user.name} removed`);
      onDone();
    } catch (err) {
      toast.error(errorMessage(err));
      setBusy(false);
    }
  }
  return (
    <Modal
      title={`Remove ${user.name}?`}
      onClose={onClose}
      footer={
        <>
          <span className="spacer" />
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={busy} onClick={() => void submit()}>Remove member</button>
        </>
      }
    >
      <p>They are signed out everywhere and can no longer sign in. Their name stays on everything they wrote.</p>
      <label className="form">
        <span>Give their documents and folders to</span>
        <select value={heir} onChange={(e) => setHeir(e.target.value)}>
          {heirs.map((h) => (
            <option key={h.id} value={h.id}>{h.name} ({h.email})</option>
          ))}
        </select>
      </label>
    </Modal>
  );
}

function GroupsSection({ users }: { users: User[] }) {
  const toast = useToast();
  const [groups, setGroups] = useState<Group[] | null>(null);
  const [editing, setEditing] = useState<Group | 'new' | null>(null);

  const load = useCallback(async () => {
    try {
      setGroups(await api<Group[]>('/api/groups'));
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }, [toast]);
  useEffect(() => {
    void load();
  }, [load]);

  async function remove(g: Group) {
    const ok = await confirmDialog({
      title: `Delete the group “${g.name}”?`,
      message: 'Anything shared with the group stops being shared with its members.',
      confirmLabel: 'Delete group',
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`/api/groups/${g.id}`, { method: 'DELETE' });
      await load();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  return (
    <section className="groups">
      <div className="page-head">
        <div>
          <h2>Groups</h2>
          <p className="muted small">Share with a whole team in one step.</p>
        </div>
        <button className="btn" onClick={() => setEditing('new')}>
          <Users size={16} /> New group
        </button>
      </div>
      {groups && groups.length === 0 && <p className="muted">No groups yet.</p>}
      {groups && groups.length > 0 && (
        <table className="table">
          <thead>
            <tr>
              <th>Group</th>
              <th>Members</th>
              <th>Last changed</th>
              <th aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {groups.map((g) => (
              <tr key={g.id}>
                <td>
                  <strong>{g.name}</strong>
                  {g.description && <><br /><span className="muted small">{g.description}</span></>}
                </td>
                <td className="small">
                  {g.members.length === 0 ? <span className="muted">No members</span> : g.members.map((m) => m.name).join(', ')}
                </td>
                <td className="small">
                  {g.updatedBy?.name ?? '—'}
                  <br />
                  <span className="muted">{timeAgo(g.updatedAt)}</span>
                </td>
                <td className="actions">
                  <button className="icon-btn" aria-label={`Edit ${g.name}`} title="Edit" onClick={() => setEditing(g)}>
                    <Pencil size={16} />
                  </button>
                  <button className="icon-btn" aria-label={`Delete ${g.name}`} title="Delete" onClick={() => void remove(g)}>
                    <Trash2 size={16} />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {editing && (
        <GroupEditor
          group={editing === 'new' ? null : editing}
          users={users}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            void load();
          }}
        />
      )}
    </section>
  );
}

function GroupEditor({
  group,
  users,
  onClose,
  onSaved,
}: {
  group: Group | null;
  users: User[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const toast = useToast();
  const [name, setName] = useState(group?.name ?? '');
  const [description, setDescription] = useState(group?.description ?? '');
  const [members, setMembers] = useState<Set<string>>(new Set(group?.members.map((m) => m.id) ?? []));
  const [busy, setBusy] = useState(false);

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const saved = group
        ? await api<Group>(`/api/groups/${group.id}`, { method: 'PATCH', body: { name, description } })
        : await api<Group>('/api/groups', { method: 'POST', body: { name, description } });
      await api(`/api/groups/${saved.id}/members`, { method: 'PUT', body: { userIds: [...members] } });
      onSaved();
    } catch (err) {
      toast.error(errorMessage(err));
      setBusy(false);
    }
  }

  const toggle = (id: string) =>
    setMembers((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <Modal title={group ? `Edit ${group.name}` : 'New group'} onClose={onClose}>
      <form className="form" onSubmit={save}>
        <label>
          Name
          <input value={name} onChange={(e) => setName(e.target.value)} required maxLength={80} />
        </label>
        <label>
          Description <span className="hint">(optional)</span>
          <input value={description} onChange={(e) => setDescription(e.target.value)} maxLength={300} />
        </label>
        <fieldset className="member-picker">
          <legend>Members ({members.size})</legend>
          {users.map((u) => (
            <label key={u.id} className="check">
              <input type="checkbox" checked={members.has(u.id)} onChange={() => toggle(u.id)} />
              <Avatar name={u.name} seed={u.id} size={22} />
              {u.name} <span className="muted small">{u.email}</span>
            </label>
          ))}
        </fieldset>
        <div className="form-actions">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={busy || !name.trim()}>{busy ? 'Saving…' : 'Save group'}</button>
        </div>
      </form>
    </Modal>
  );
}

function AddMember({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
  const toast = useToast();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<'member' | 'admin'>('member');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api('/api/users', { method: 'POST', body: { name, email, password, role } });
      toast.info(`${name} added. Share their email and password with them.`);
      onDone();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <form className="card form add-member" onSubmit={submit}>
      <h2>Add a member</h2>
      <div className="form-row">
        <label>
          Name
          <input value={name} onChange={(e) => setName(e.target.value)} required autoFocus />
        </label>
        <label>
          Email
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
        </label>
      </div>
      <div className="form-row">
        <label>
          Starting password
          <input type="text" value={password} onChange={(e) => setPassword(e.target.value)} required minLength={10} autoComplete="off" />
          <span className="hint">They can change it in Account settings.</span>
        </label>
        <label>
          Role
          <select value={role} onChange={(e) => setRole(e.target.value as 'member' | 'admin')}>
            <option value="member">Member</option>
            <option value="admin">Admin</option>
          </select>
        </label>
      </div>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="form-actions">
        <button type="button" className="btn" onClick={onCancel}>Cancel</button>
        <button className="btn primary" disabled={busy}>{busy ? 'Adding…' : 'Add member'}</button>
      </div>
    </form>
  );
}
