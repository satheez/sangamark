import { useState, type FormEvent } from 'react';
import type { AuthResult } from '@sangamark/shared';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { AuthCard } from '../components/AuthCard';

export function SetupPage() {
  const { signIn } = useAuth();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await signIn(await api<AuthResult>('/api/setup', { method: 'POST', body: { name, email, password } }));
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <AuthCard
      title="Set up your workspace"
      subtitle="Create the admin account for this server. You can invite everyone else once you're in."
    >
      <form onSubmit={submit} className="form">
        <label>
          Your name
          <input value={name} onChange={(e) => setName(e.target.value)} required autoFocus autoComplete="name" />
        </label>
        <label>
          Email
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="email" />
        </label>
        <label>
          Password
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
            minLength={10}
            autoComplete="new-password"
          />
          <span className="hint">At least 10 characters</span>
        </label>
        {error && <p className="form-error" role="alert">{error}</p>}
        <button className="btn primary block" disabled={busy}>
          {busy ? 'Creating…' : 'Create admin account'}
        </button>
      </form>
    </AuthCard>
  );
}
