import { useEffect, useState, type FormEvent } from 'react';
import type { Channels, NotificationPrefs, NotificationType, User } from '@sangamark/shared';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useToast } from '../components/Toast';
import { confirmDialog } from '../components/Dialogs';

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

      <TwoStep enabled={!!user?.twoStep} onChange={(on) => user && setUser({ ...user, twoStep: on })} />

      <NotificationSettings />

      <div className="card">
        <h2>Sessions</h2>
        <p className="muted small">Sign out of Sangamark on every browser and device, including this one.</p>
        <button
          className="btn danger-text"
          onClick={async () => {
            const ok = await confirmDialog({
              title: 'Sign out everywhere?',
              message: 'You will need to sign in again on every browser and device, including this one.',
              confirmLabel: 'Sign out',
            });
            if (!ok) return;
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

const TYPE_LABEL: Record<NotificationType, string> = {
  mention: 'Someone mentions you',
  shared: 'Something is shared with you',
  reply: 'Replies to your comment threads',
  comment: 'Comments on documents you own or follow',
  edited: 'Edits to documents you own or follow',
  restored: 'A version is restored',
  sync_failed: 'Your offline changes could not sync',
};

function NotificationSettings() {
  const toast = useToast();
  const [prefs, setPrefs] = useState<NotificationPrefs | null>(null);
  const [emailEnabled, setEmailEnabled] = useState(false);
  const [permission, setPermission] = useState(typeof Notification === 'undefined' ? 'unsupported' : Notification.permission);

  useEffect(() => {
    api<{ prefs: NotificationPrefs; emailEnabled: boolean }>('/api/notifications/prefs')
      .then((r) => {
        setPrefs(r.prefs);
        setEmailEnabled(r.emailEnabled);
      })
      .catch((err) => toast.error(errorMessage(err)));
  }, [toast]);

  async function set(type: NotificationType, channel: keyof Channels, on: boolean) {
    setPrefs((p) => (p ? { ...p, [type]: { ...p[type], [channel]: on } } : p));
    try {
      const r = await api<{ prefs: NotificationPrefs }>('/api/notifications/prefs', { method: 'PUT', body: { [type]: { [channel]: on } } });
      setPrefs(r.prefs);
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  return (
    <div className="card">
      <h2>Notifications</h2>
      {permission === 'default' && (
        <p className="small">
          <button className="btn small" onClick={async () => setPermission(await Notification.requestPermission())}>
            Turn on desktop notifications
          </button>{' '}
          <span className="muted">so they appear even when this tab is in the background.</span>
        </p>
      )}
      {permission === 'denied' && <p className="muted small">Desktop notifications are blocked in your browser settings.</p>}
      {!emailEnabled && <p className="muted small">Email is not set up on this server, so only in-app and desktop notifications are sent.</p>}
      {prefs && (
        <table className="table prefs">
          <thead>
            <tr>
              <th>Tell me when</th>
              <th>In app</th>
              <th>Desktop</th>
              <th>Email</th>
            </tr>
          </thead>
          <tbody>
            {(Object.keys(TYPE_LABEL) as NotificationType[]).map((t) => (
              <tr key={t}>
                <td>{TYPE_LABEL[t]}</td>
                {(['app', 'desktop', 'email'] as const).map((ch) => (
                  <td key={ch}>
                    <input
                      type="checkbox"
                      aria-label={`${TYPE_LABEL[t]}: ${ch}`}
                      checked={prefs[t][ch]}
                      disabled={ch === 'email' && !emailEnabled}
                      onChange={(e) => void set(t, ch, e.target.checked)}
                    />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function TwoStep({ enabled, onChange }: { enabled: boolean; onChange: (on: boolean) => void }) {
  const toast = useToast();
  const [setup, setSetup] = useState<{ secret: string; qr: string } | null>(null);
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');

  async function start() {
    try {
      const r = await api<{ secret: string; url: string }>('/api/auth/two-step/setup', { method: 'POST' });
      const QR = await import('qrcode');
      setSetup({ secret: r.secret, qr: await QR.toDataURL(r.url, { margin: 1, width: 180 }) });
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  async function enable(e: FormEvent) {
    e.preventDefault();
    try {
      await api('/api/auth/two-step/enable', { method: 'POST', body: { code } });
      setSetup(null);
      setCode('');
      onChange(true);
      toast.info('Two-step sign-in is on');
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  async function disable(e: FormEvent) {
    e.preventDefault();
    try {
      await api('/api/auth/two-step/disable', { method: 'POST', body: { password } });
      setPassword('');
      onChange(false);
      toast.info('Two-step sign-in is off');
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  return (
    <div className="card">
      <h2>Two-step sign-in</h2>
      {enabled ? (
        <form className="form" onSubmit={disable}>
          <p className="small">On. Signing in asks for a code from your authenticator app.</p>
          <label>
            Your password, to turn it off
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required autoComplete="current-password" />
          </label>
          <div className="form-actions">
            <button className="btn danger-text">Turn off</button>
          </div>
        </form>
      ) : setup ? (
        <form className="form" onSubmit={enable}>
          <p className="small">Scan this with an authenticator app (such as Google Authenticator, 1Password or Microsoft Authenticator), then enter the code it shows.</p>
          <div className="two-step-setup">
            <img src={setup.qr} alt="QR code for your authenticator app" width={180} height={180} />
            <span className="muted small">
              Or enter this key by hand:
              <code className="secret">{setup.secret.match(/.{1,4}/g)?.join(' ')}</code>
            </span>
          </div>
          <label>
            6-digit code
            <input inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} required maxLength={7} />
          </label>
          <div className="form-actions">
            <button type="button" className="btn" onClick={() => setSetup(null)}>Cancel</button>
            <button className="btn primary">Turn on</button>
          </div>
        </form>
      ) : (
        <>
          <p className="muted small">Ask for a code from your phone as well as your password when you sign in.</p>
          <button className="btn" onClick={() => void start()}>Set up two-step sign-in</button>
        </>
      )}
    </div>
  );
}
