import { useState, type FormEvent } from 'react';
import { AuthCard } from '../components/AuthCard';
import { serverUrl, setServerUrl } from '../lib/platform';

/** "docs.example.com/" becomes "https://docs.example.com"; a server on this computer defaults to http. */
function normalizeAddress(input: string): string {
  const address = input.trim().replace(/\/+$/, '').replace(/^https?:\/\/(?=https?:\/\/)/i, '');
  if (/^https?:\/\//i.test(address)) return address;
  return `${/^(localhost|127\.0\.0\.1)(:|\/|$)/i.test(address) ? 'http' : 'https'}://${address}`;
}

/** Desktop apps: which team server to use. */
export function ServerPage() {
  const [url, setUrl] = useState(serverUrl());
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const address = normalizeAddress(url);
    try {
      const res = await fetch(`${address}/health`);
      const body = (await res.json()) as { ok?: boolean };
      if (!res.ok || !body.ok) throw new Error();
      setServerUrl(address);
      location.reload();
    } catch {
      setError('No Sangamark server answered at that address. Check it with your admin.');
      setBusy(false);
    }
  }

  return (
    <AuthCard title="Connect to your team" subtitle="Enter the address of your team's Sangamark server, as you would open it in a browser.">
      <form onSubmit={submit} className="form">
        <label>
          Server address
          <input value={url} onChange={(e) => setUrl(e.target.value)} required autoFocus placeholder="https://docs.example.com" />
        </label>
        {error && <p className="form-error" role="alert">{error}</p>}
        <button className="btn primary block" disabled={busy}>{busy ? 'Checking…' : 'Continue'}</button>
      </form>
    </AuthCard>
  );
}
