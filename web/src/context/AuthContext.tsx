import React, { createContext, useContext, useState, useEffect, useCallback, ReactNode } from 'react';
import useSWR from 'swr';
import { setSupabaseIdToken, fetchRouterProfilesWithUserAPI, apiCall } from '../api';
import type { UserData } from '../api';

export interface AccountInfo {
  subscriptionState: 'active' | 'expired' | 'banned' | 'unapproved';
  remainingTime: number;
  plan: string;
}

export interface AuthState {
  user: any;
  userData: UserData | null;
  accountInfo: AccountInfo | null;
  isAuthLoading: boolean;
  isSubLoading: boolean;
  signIn: (username: string, password: string) => Promise<void>;
  signOut: () => Promise<void>;
  checkStatus: () => Promise<void>;
}

export const AuthContext = createContext<AuthState | null>(null);

function deriveAccountInfo(userData: UserData | null): AccountInfo | null {
  if (!userData) return null;
  if (userData.approved === false) {
    return { subscriptionState: 'banned', remainingTime: 0, plan: userData.quota || '' };
  }
  return { subscriptionState: 'active', remainingTime: 999999999, plan: userData.quota || 'quota2' };
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<any>(() => {
    try {
      const saved = localStorage.getItem('@demo_auth_user');
      const token = localStorage.getItem('@demo_auth_token');
      return saved && token ? JSON.parse(saved) : null;
    } catch {
      return null;
    }
  });
  const [isAuthLoading, setIsAuthLoading] = useState(true);

  const [cachedUserData, setCachedUserData] = useState<UserData | null>(() => {
    try {
      const saved = localStorage.getItem('@cached_user_data');
      return saved ? JSON.parse(saved) : null;
    } catch {
      return null;
    }
  });

  const { data, isLoading: isSubLoading, mutate } = useSWR(
    user ? 'router-profiles' : null,
    async () => await fetchRouterProfilesWithUserAPI(),
    {
      refreshInterval: 15000,
      revalidateOnFocus: true,
      dedupingInterval: 5000,
      keepPreviousData: true,
    }
  );

  const checkStatus = useCallback(async () => {
    try {
      const res = await fetchRouterProfilesWithUserAPI();
      if (res?.userData) {
        setCachedUserData(res.userData);
        try { localStorage.setItem('@cached_user_data', JSON.stringify(res.userData)); } catch {}
      }
      await mutate(res, false);
    } catch (e) {
      console.warn('[Auth] Check status error:', e);
    }
  }, [mutate]);

  useEffect(() => {
    const token = localStorage.getItem('@demo_auth_token');
    if (!token) {
      setIsAuthLoading(false);
      return;
    }
    setSupabaseIdToken(token);
    apiCall<{ success: boolean; user: any }>('/auth/me')
      .then((res) => {
        if (res?.user) {
          setUser(res.user);
          try { localStorage.setItem('@demo_auth_user', JSON.stringify(res.user)); } catch {}
        } else {
          setSupabaseIdToken(null);
          setUser(null);
        }
      })
      .catch(() => {
        setSupabaseIdToken(null);
        setUser(null);
        try { localStorage.removeItem('@demo_auth_user'); } catch {}
      })
      .finally(() => setIsAuthLoading(false));
  }, []);

  useEffect(() => {
    if (data?.userData) {
      setCachedUserData(prev => {
        if (prev && JSON.stringify(prev) === JSON.stringify(data.userData)) return prev;
        try { localStorage.setItem('@cached_user_data', JSON.stringify(data.userData)); } catch {}
        return data.userData;
      });
    }
  }, [data]);

  const signIn = useCallback(async (username: string, password: string) => {
    const res = await apiCall<{ success: boolean; token: string; user: any }>('/auth/login', {
      method: 'POST',
      body: { username, password },
    });
    if (!res?.token || !res?.user) {
      throw new Error('Invalid server response');
    }
    setSupabaseIdToken(res.token);
    try { localStorage.setItem('@demo_auth_user', JSON.stringify(res.user)); } catch {}
    setUser(res.user);
    await checkStatus();
  }, [checkStatus]);

  const signOut = useCallback(async () => {
    setSupabaseIdToken(null);
    setUser(null);
    setCachedUserData(null);
    try {
      localStorage.removeItem('@demo_auth_token');
      localStorage.removeItem('@demo_auth_user');
      localStorage.removeItem('@cached_user_data');
    } catch {}
  }, []);

  const defaultUserData: UserData | null = user ? {
    email: user.email || 'admin',
    approved: true,
    expiresAt: null,
    maxRouters: 20,
    quota: 'quota2',
    hasPassword: true,
    name: user.user_metadata?.full_name || user.email || 'Al Neelain Admin',
  } : null;

  const activeUserData = data?.userData || cachedUserData || (isSubLoading ? null : defaultUserData);
  const accountInfo = deriveAccountInfo(activeUserData);

  return (
    <AuthContext.Provider value={{
      user,
      userData: activeUserData,
      accountInfo,
      isAuthLoading,
      isSubLoading: user ? isSubLoading : false,
      signIn,
      signOut,
      checkStatus,
    }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthState {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used within an AuthProvider');
  return context;
}
