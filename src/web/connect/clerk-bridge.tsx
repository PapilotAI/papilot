import { useAuth, useClerk, useUser } from '@clerk/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { t } from '../i18n.ts';
import type { ConnectApiFn, ConnectAuthValue } from './provider.tsx';
import { bindClientSyncAccount, readClientSyncOwner, registerAccountTransition } from './settings-sync.ts';

export function clerkAppearance(dark: boolean) {
  return {
    options: { shimmer: false },
    variables: {
      colorPrimary: dark ? '#3b82f6' : '#007aff',
      colorPrimaryForeground: '#ffffff',
      colorBackground: dark ? '#262626' : '#ffffff',
      colorText: dark ? '#f4f4f5' : '#18181b',
      colorTextSecondary: dark ? '#a1a1aa' : '#52525b',
      colorInputBackground: dark ? '#1c1c1c' : '#f5f5f7',
      colorInputText: dark ? '#f4f4f5' : '#18181b',
      borderRadius: '10px',
    },
    elements: {
      buttonArrowIcon: { display: 'none' },
      footer: { background: 'transparent' },
    },
  };
}

export function ClerkAuthBridge({
  api,
  onSignOut,
  onAuthChange,
}: {
  api?: ConnectApiFn;
  onSignOut: () => void;
  onAuthChange: (value: ConnectAuthValue) => void;
}) {
  const { isLoaded, isSignedIn, getToken, signOut } = useAuth();
  const { user, isLoaded: userLoaded } = useUser();
  const clerk = useClerk();
  const previousUserId = useRef<string | null>(null);
  const [timedOut, setTimedOut] = useState(false);
  const fullyLoaded = isLoaded && (!isSignedIn || userLoaded);

  useEffect(() => {
    if (fullyLoaded) {
      setTimedOut(false);
      return;
    }
    const timer = window.setTimeout(() => setTimedOut(true), 10_000);
    return () => window.clearTimeout(timer);
  }, [fullyLoaded]);

  useEffect(() => {
    if (!fullyLoaded) return;
    const prevId = previousUserId.current ?? readClientSyncOwner();
    const nextId = isSignedIn && user?.id ? user.id : null;
    if (prevId && prevId !== nextId) {
      bindClientSyncAccount(nextId);
      onSignOut();
      if (api && nextId) {
        registerAccountTransition(
          getToken({ skipCache: true }).then(token => {
            if (!token) return;
            return api('/connect/account/transition', {
              clerkToken: token,
              expectedUserId: nextId,
              previousUserId: prevId,
            });
          }),
        );
      }
    } else if (nextId) {
      bindClientSyncAccount(nextId);
    }
    previousUserId.current = nextId;
  }, [fullyLoaded, isSignedIn, user?.id, onSignOut, api, getToken]);

  const getRelayToken = useCallback(async (template: string, expectedUserId?: string) => {
    const mismatchError = () => Object.assign(
      new Error(t('The signed-in Papilot Connect account changed. Refresh and try again.')),
      { status: 409 },
    );
    if (expectedUserId && user?.id !== expectedUserId) {
      throw mismatchError();
    }
    const token = await getToken({ template, skipCache: true });
    if (!token) throw new Error(t('Could not obtain a Papilot Connect session token. Sign in and try again.'));
    if (expectedUserId) {
      try {
        const parts = token.split('.');
        if (parts.length === 3) {
          const padded = parts[1]!.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(parts[1]!.length / 4) * 4, '=');
          const sub = (JSON.parse(atob(padded)) as { sub?: unknown }).sub;
          if (typeof sub === 'string' && sub.trim() && sub.trim() !== expectedUserId) {
            throw mismatchError();
          }
        }
      } catch (err) {
        if ((err as { status?: number })?.status === 409) {
          throw err;
        }
      }
    }
    return token;
  }, [getToken, user?.id]);

  const openSignIn = useCallback(() => {
    if (!isLoaded) return;
    const href = typeof window !== 'undefined' ? window.location.href : undefined;
    void clerk.redirectToSignIn({
      ...(href ? { signInForceRedirectUrl: href, signUpForceRedirectUrl: href } : {}),
    }).catch(() => undefined);
  }, [clerk, isLoaded]);

  const handleSignOut = useCallback(async () => {
    onSignOut();
    await signOut();
  }, [onSignOut, signOut]);

  const handleUpdateUser = useCallback(async () => {
    try { await user?.reload(); } catch { /* Ignore transient reload failures. */ }
  }, [user]);

  const value = useMemo<ConnectAuthValue>(() => ({
    configured: true,
    loaded: fullyLoaded || timedOut,
    ...(!fullyLoaded && timedOut ? { loadError: t('Could not load Papilot Connect sign-in. Check your network and try again.') } : {}),
    signedIn: Boolean(fullyLoaded && isSignedIn),
    user: fullyLoaded && isSignedIn && user ? {
      id: user.id,
      name: user.fullName || user.username || user.primaryEmailAddress?.emailAddress || '',
      email: user.primaryEmailAddress?.emailAddress || '',
      imageUrl: user.imageUrl || '',
    } : null,
    getRelayToken,
    openSignIn,
    renderSignIn: null,
    updateUser: handleUpdateUser,
    signOut: handleSignOut,
  }), [fullyLoaded, timedOut, isSignedIn, user, getRelayToken, openSignIn, handleUpdateUser, handleSignOut]);

  useEffect(() => {
    onAuthChange(value);
  }, [value, onAuthChange]);

  return null;
}
