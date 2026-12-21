import { useState, type FormEvent } from 'react';
import type { User } from '@sangamark/shared';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useToast } from '../components/Toast';

export function AccountPage() {
  const { user, setUser, signOut } = useAuth();
  const toast = useToast();
  const [name, setName] = useState(user?.name ?? '');
  const [currentPassword, setCurrent] = useState('');
  const [newPassword, setNew] = useState('');
  const [busy, setBusy] = useState(false);

  async function saveName(e: FormEvent) {
    e.preventDefault();
    try {
      setUser(await api<User>('/api/auth/me', { method: 'PATCH', body: { name } }));
      toast.info('Name updated');
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  async function savePassword(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      await api('/api/auth/me', { method: 'PATCH', body: { currentPassword, newPassword } });
      setCurrent('');
      setNew('');
      toast.info('Password changed. You were signed out on your other devices.');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="content-page narrow">
      <h1>Account settings</h1>
      <p className="muted">{user?.email}</p>

      <form className="card form" onSubmit={saveName}>
        <h2>Your name</h2>
        <label>
          Name shown to others
          <input value={name} onChange={(e) => setName(e.target.value)} required maxLength={120} />
        </label>
        <div className="form-actions">
          <button className="btn primary" disabled={!name.trim() || name === user?.name}>Save name</button>
        </div>
      </form>

      <form className="card form" onSubmit={savePassword}>
        <h2>Password</h2>
        <label>
          Current password
          <input type="password" value={currentPassword} onChange={(e) => setCurrent(e.target.value)} required autoComplete="current-password" />
        </label>
        <label>
          New password
          <input type="password" value={newPassword} onChange={(e) => setNew(e.target.value)} required minLength={10} autoComplete="new-password" />
          <span className="hint">At least 10 characters</span>
        </label>
        <div className="form-actions">
          <button className="btn primary" disabled={busy}>Change password</button>
        </div>
      </form>

      <div className="card">
        <h2>Sessions</h2>
        <p className="muted small">Sign out of Sangamark on every browser and device, including this one.</p>
        <button
          className="btn danger-text"
          onClick={async () => {
            if (!confirm('Sign out everywhere?')) return;
            await api('/api/auth/logout-everywhere', { method: 'POST' }).catch(() => {});
            await signOut();
          }}
        >
          Sign out everywhere
        </button>
      </div>
    </div>
  );
}
