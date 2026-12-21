import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { AuthResult, User } from '@sangamark/shared';
import { api, refreshSession, setAccessToken, setSignedOutHandler } from './api';

type Status = 'loading' | 'needs-setup' | 'signed-out' | 'signed-in';

interface AuthState {
  status: Status;
  user: User | null;
  signIn: (result: AuthResult) => void;
  signOut: () => Promise<void>;
  setUser: (user: User) => void;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<Status>('loading');
  const [user, setUserState] = useState<User | null>(null);

  const signIn = useCallback((result: AuthResult) => {
    setAccessToken(result.accessToken);
    setUserState(result.user);
    setStatus('signed-in');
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
    clear();
  }, [clear]);

  useEffect(() => {
    setSignedOutHandler(clear);
    (async () => {
      const restored = await refreshSession();
      if (restored) return signIn(restored);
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

  const value = useMemo(
    () => ({ status, user, signIn, signOut, setUser: setUserState }),
    [status, user, signIn, signOut],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth outside AuthProvider');
  return ctx;
}
