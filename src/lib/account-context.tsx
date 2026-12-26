'use client';

import React, { createContext, useContext, useEffect, useState } from 'react';
import { supabase } from '@/lib/supabase';

export type AccountMode = 'user' | 'creator';

interface UserProfile {
  id?: string;
  email?: string;
  name?: string;
  isLoggedIn: boolean;
  isPro: boolean;
  isAdmin?: boolean;
}

interface AccountContextType {
  mode: AccountMode;
  setMode: (mode: AccountMode) => void;
  toggleMode: () => void;
  user: UserProfile;
  isLoading: boolean;
  refreshProStatus: () => Promise<void>;
  logout: () => Promise<void>;
}

const AccountContext = createContext<AccountContextType | undefined>(undefined);

export function AccountProvider({ children }: { children: React.ReactNode }) {
  const [mode, setModeState] = useState<AccountMode>('user');
  const [isLoading, setIsLoading] = useState(true);
  const [user, setUser] = useState<UserProfile>({
    name: 'VeraLM User',
    email: 'user@veralm.com',
    isLoggedIn: false,
    isPro: false,
    isAdmin: false,
  });

  const refreshProStatus = async () => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) return;
      const res = await fetch('/api/pro/status', {
        headers: { Authorization: `Bearer ${session.access_token}` },
        cache: 'no-store',
      });
      if (res.ok) {
        const data = await res.json();
        setUser((prev) => ({
          ...prev,
          isPro: Boolean(data.isPro),
          isAdmin: Boolean(data.isAdmin),
        }));
      }
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    const stored = localStorage.getItem('veralm_account_mode');
    if (stored === 'creator' || stored === 'user') {
      setModeState(stored);
    } else {
      setModeState('user');
    }

    supabase.auth
      .getSession()
      .then(async ({ data }) => {
        const session = data?.session;
        if (session?.user) {
          setUser({
            id: session.user.id,
            email: session.user.email || 'user@veralm.com',
            name:
              session.user.user_metadata?.full_name ||
              session.user.email?.split('@')[0] ||
              'VeraLM User',
            isLoggedIn: true,
            isPro: false,
            isAdmin: false,
          });
          await refreshProStatus();
        }
      })
      .finally(() => {
        setIsLoading(false);
      });

    const { data: authListener } = supabase.auth.onAuthStateChange((_event, session) => {
      if (session?.user) {
        // Preserve isPro/isAdmin on same-user token refreshes so Pro/Admin users never flash ads (VLM-6-03)
        setUser((prev) => {
          const sameUser = prev.id === session.user.id;
          return {
            id: session.user.id,
            email: session.user.email || 'user@veralm.com',
            name:
              session.user.user_metadata?.full_name ||
              session.user.email?.split('@')[0] ||
              'VeraLM User',
            isLoggedIn: true,
            isPro: sameUser ? prev.isPro : false,
            isAdmin: sameUser ? prev.isAdmin : false,
          };
        });
        void refreshProStatus().finally(() => setIsLoading(false));
      } else {
        setUser({
          name: 'VeraLM User',
          email: 'user@veralm.com',
          isLoggedIn: false,
          isPro: false,
          isAdmin: false,
        });
        setIsLoading(false);
      }
    });

    return () => {
      authListener?.subscription.unsubscribe();
    };
  }, []);

  const setMode = (newMode: AccountMode) => {
    setModeState(newMode);
    localStorage.setItem('veralm_account_mode', newMode);
  };

  const toggleMode = () => {
    const nextMode = mode === 'user' ? 'creator' : 'user';
    setMode(nextMode);
  };

  const logout = async () => {
    try {
      await fetch('/api/pro/status', { method: 'DELETE' });
    } catch {
      // ignore cookie cleanup network errors
    }
    if (typeof window !== 'undefined') {
      localStorage.removeItem(`veralm_chats_${user.id || 'guest'}`);
    }
    await supabase.auth.signOut();
    setUser({
      name: 'VeraLM User',
      email: 'user@veralm.com',
      isLoggedIn: false,
      isPro: false,
      isAdmin: false,
    });
    setMode('user');
  };

  useEffect(() => {
    if (typeof document === 'undefined' || isLoading) return;
    const secure = window.location.protocol === 'https:' ? '; Secure' : '';
    if (user.isLoggedIn) {
      document.cookie = `veralm_has_session=1; Path=/; Max-Age=2592000; SameSite=Lax${secure}`;
    } else {
      document.cookie = `veralm_has_session=; Path=/; Max-Age=0; SameSite=Lax${secure}`;
    }
  }, [user.isLoggedIn, isLoading]);

  return (
    <AccountContext.Provider
      value={{ mode, setMode, toggleMode, user, isLoading, refreshProStatus, logout }}
    >
      {children}
    </AccountContext.Provider>
  );
}

export function useAccount() {
  const context = useContext(AccountContext);
  if (!context) {
    throw new Error('useAccount must be used within an AccountProvider');
  }
  return context;
}
