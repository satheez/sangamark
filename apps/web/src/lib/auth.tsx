import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { AuthResult, User } from '@sangamark/shared';
import { api, forgetRefreshToken, keepRefreshToken, lastRefreshOffline, refreshSession, setAccessToken, setSignedOutHandler } from './api';
import { isDesktop, serverUrl } from './platform';
import { wipeOfflineCopy } from './offline';

type Status = 'loading' | 'needs-server' | 'needs-setup' | 'signed-out' | 'signed-in';

interface AuthState {
  status: Status;
  user: User | null;
  /** Desktop only: signed in from the saved account while the server cannot be reached. */
  offline: boolean;
  setOffline: (offline: boolean) => void;
  /** Desktop only: pick (or change) the server address. */
  chooseServer: () => void;
  signIn: (result: AuthResult) => Promise<void>;
  signOut: () => Promise<void>;
  setUser: (user: User) => void;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<Status>('loading');
  const [user, setUserState] = useState<User | null>(null);
  const [offline, setOffline] = useState(false);

  const signIn = useCallback(async (result: AuthResult) => {
    if (isDesktop) {
      // Someone else signing in on this computer must not see, or send, the last person's offline copy.
      const last = JSON.parse(localStorage.getItem('sangamark.user') ?? 'null') as User | null;
      if (last && last.id !== result.user.id) await wipeOfflineCopy();
    }
    setAccessToken(result.accessToken);
    setUserState(result.user);
    setStatus('signed-in');
    setOffline(false);
    if (isDesktop) {
      localStorage.setItem('sangamark.user', JSON.stringify(result.user));
      void keepRefreshToken(result);
    }
  }, []);

  const clear = useCallback(() => {
    setAccessToken(null);
    setUserState(null);
    setStatus('signed-out');
  }, []);

  const signOut = useCallback(async () => {
    try {
      await api('/api/auth/logout', { method: 'POST' });
    } catch {
      /* signed out locally either way */
    }
    if (isDesktop) {
      // Signing out removes the offline copy from this computer.
      await forgetRefreshToken();
      await wipeOfflineCopy();
      localStorage.removeItem('sangamark.user');
    }
    clear();
  }, [clear]);

  useEffect(() => {
    setSignedOutHandler(clear);
    (async () => {
      if (isDesktop && !serverUrl()) return setStatus('needs-server');
      const restored = await refreshSession();
      if (restored) return signIn(restored);
      // Desktop, server out of reach: carry on with the saved account and the offline copy.
      const saved = isDesktop ? localStorage.getItem('sangamark.user') : null;
      if (lastRefreshOffline && saved) {
        setUserState(JSON.parse(saved) as User);
        setOffline(true);
        return setStatus('signed-in');
      }
      try {
        const { needsSetup } = await api<{ needsSetup: boolean }>('/api/setup');
        setStatus(needsSetup ? 'needs-setup' : 'signed-out');
      } catch {
        setStatus('signed-out');
      }
    })();
  }, [clear, signIn]);

  // Keep the access token fresh while the tab is open (it lasts 15 minutes).
  useEffect(() => {
    if (status !== 'signed-in') return;
    const timer = setInterval(async () => {
      const r = await refreshSession();
      if (r) setUserState(r.user);
    }, 12 * 60 * 1000);
    return () => clearInterval(timer);
  }, [status]);

  const chooseServer = useCallback(() => setStatus('needs-server'), []);
  const value = useMemo(
    () => ({ status, user, offline, setOffline, chooseServer, signIn, signOut, setUser: setUserState }),
    [status, user, offline, chooseServer, signIn, signOut],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth outside AuthProvider');
  return ctx;
}
