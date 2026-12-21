import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { UserPlus } from 'lucide-react';
import type { User } from '@sangamark/shared';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { timeAgo } from '../lib/time';
import { Avatar } from '../components/Avatar';
import { useToast } from '../components/Toast';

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

  async function remove(u: User) {
    if (!confirm(`Remove ${u.name}? They are signed out and can no longer sign in. Their name stays on what they wrote.`)) return;
    try {
      await api(`/api/users/${u.id}`, { method: 'DELETE' });
      toast.info(`${u.name} removed`);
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
                      <button className="btn small" onClick={() => void update(u, { disabled: !u.disabled })}>
                        {u.disabled ? 'Enable' : 'Disable'}
                      </button>
                      <button className="btn small danger-text" onClick={() => void remove(u)}>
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
    </div>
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
