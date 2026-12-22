import { useState, type FormEvent } from 'react';
import type { AuthResult } from '@sangamark/shared';
import { api, ApiFailure, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { AuthCard } from '../components/AuthCard';
import { isDesktop, serverUrl } from '../lib/platform';

export function LoginPage() {
  const { signIn, chooseServer } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [needCode, setNeedCode] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await signIn(await api<AuthResult>('/api/auth/login', { method: 'POST', body: { email, password, ...(needCode ? { code } : {}) } }));
    } catch (err) {
      if (err instanceof ApiFailure && err.code === 'code_required') {
        setNeedCode(true);
        setError(null);
      } else setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <AuthCard title="Sign in" subtitle="Use the email and password your admin gave you.">
      <form onSubmit={submit} className="form">
        <label>
          Email
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus autoComplete="email" />
        </label>
        <label>
          Password
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required autoComplete="current-password" />
        </label>
        {needCode && (
          <label>
            6-digit code from your authenticator app
            <input
              inputMode="numeric"
              autoComplete="one-time-code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              required
              autoFocus
              maxLength={7}
            />
          </label>
        )}
        {error && <p className="form-error" role="alert">{error}</p>}
        <button className="btn primary block" disabled={busy}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
        {isDesktop && (
          <p className="muted small center">
            {serverUrl().replace(/^https?:\/\//, '')} ·{' '}
            <button type="button" className="link-btn" onClick={chooseServer}>Change server</button>
          </p>
        )}
      </form>
    </AuthCard>
  );
}
