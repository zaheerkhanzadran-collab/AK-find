import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { api } from './api.js';

const AuthCtx = createContext(null);

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [unread, setUnread] = useState(0);
  const [ready, setReady] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const d = await api('/auth/me');
      setUser(d.user || null);
      setUnread(d.unread_notifications ?? d.unread ?? 0);
      return d.user || null;
    } catch {
      setUser(null);
      setUnread(0);
      return null;
    } finally {
      setReady(true);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const value = useMemo(
    () => ({
      user,
      setUser,
      unread,
      setUnread,
      ready,
      refresh,
      async login(identifier, password) {
        const d = await api('/auth/login', { method: 'POST', body: { identifier, password } });
        setUser(d.user || null);
        await refresh();
        return d;
      },
      async logout() {
        try {
          await api('/auth/logout', { method: 'POST' });
        } catch {
          /* session already gone */
        }
        setUser(null);
        setUnread(0);
      },
      can(permission) {
        if (!user) return false;
        if (user.is_founder) return true;
        return Boolean(user.is_admin && Array.isArray(user.permissions) && user.permissions.includes(permission));
      },
      isAdmin: Boolean(user && (user.is_founder || user.is_admin)),
    }),
    [user, unread, ready, refresh],
  );

  return <AuthCtx.Provider value={value}>{children}</AuthCtx.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthCtx);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
