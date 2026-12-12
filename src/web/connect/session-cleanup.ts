import type { ConnectState } from '../../shared.ts';
import { setSwitchingMutationsBlocked } from '../api.ts';
import { t } from '../i18n.ts';
import { browserStorage } from '../storage.ts';
import { canUseBrowserClerk, type ConnectAuthValue } from './provider.tsx';
import { clearClientSyncBaseline } from './settings-sync.ts';

export type ConnectApi = <T = any>(route: string, body?: unknown) => Promise<T>;

const PENDING_CLEANUP_KEY = 'papilot:connect:pending-cleanup';

export interface PendingConnectCleanup {
  reason: 'signout' | 'delete-account';
  accountId: string | null;
  environmentId: string;
  message: string;
  steps: {
    relayDeleted?: boolean;
    syncReset?: boolean;
    unlinked?: boolean;
    proxyCleared?: boolean;
    authSignedOut?: boolean;
  };
}

export function readPendingConnectCleanup(): PendingConnectCleanup | null {
  try {
    const raw = browserStorage.getItem(PENDING_CLEANUP_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingConnectCleanup>;
    if ((parsed.reason === 'signout' || parsed.reason === 'delete-account') && typeof parsed.message === 'string') {
      return {
        reason: parsed.reason,
        accountId: typeof parsed.accountId === 'string' ? parsed.accountId : null,
        environmentId: typeof parsed.environmentId === 'string' ? parsed.environmentId : '',
        message: parsed.message,
        steps: parsed.steps && typeof parsed.steps === 'object' ? { ...parsed.steps } : {},
      };
    }
  } catch { /* ignore */ }
  return null;
}

export function savePendingConnectCleanup(record: PendingConnectCleanup): void {
  try { browserStorage.setItem(PENDING_CLEANUP_KEY, JSON.stringify(record)); } catch { /* ignore */ }
}

export function clearPendingConnectCleanup(): void {
  try { browserStorage.removeItem(PENDING_CLEANUP_KEY); } catch { /* ignore */ }
}

export function pendingCleanupAppliesTo(
  pending: PendingConnectCleanup | null,
  environmentId: string,
  signedIn: boolean,
  currentAccountId: string | null | undefined,
): boolean {
  if (!pending) return false;
  if (pending.environmentId !== environmentId) return false;
  if (!signedIn) return true;
  if (!pending.accountId) return true;
  return pending.accountId === currentAccountId;
}

/**
 * Shared sign-out teardown used by both Connect Settings and Account → Security.
 * Always isolates and attempts every unfinished cleanup step including authentication sign-out
 * (never skipping OAuth sign-out if sync reset fails), tracks completed steps per account and
 * environment, and persists a retryable recovery record on partial failure.
 */
export async function signOutConnectSession({
  connect,
  api,
  auth,
  reason = 'signout',
  accountId,
  initialSteps,
}: {
  connect: ConnectState;
  api?: ConnectApi;
  auth: Pick<ConnectAuthValue, 'signedIn' | 'user' | 'getRelayToken' | 'signOut'>;
  reason?: 'signout' | 'delete-account';
  accountId?: string | null;
  initialSteps?: PendingConnectCleanup['steps'];
}): Promise<{ clearedRemoteCookie: boolean }> {
  let clearedRemoteCookie = false;
  const resolvedAccountId = accountId ?? auth.user?.id ?? null;
  const steps: PendingConnectCleanup['steps'] = { ...(initialSteps ?? {}) };
  const cleanupErrors: Error[] = [];
  const isDeviceOAuth = !connect.remote && !canUseBrowserClerk(connect.clerkPublishableKey);

  try {
    if (connect.remote) {
      try {
        const res = await fetch('/api/connect/logout', { method: 'POST', credentials: 'same-origin' });
        if (!res.ok) {
          const body = await res.json().catch(() => ({})) as { error?: string };
          throw new Error(body.error || t('Request failed. Please try again.'));
        }
        clearedRemoteCookie = true;
        steps.proxyCleared = true;
      } catch (error) {
        cleanupErrors.push(error instanceof Error ? error : new Error(String(error)));
      }
      if (auth.signedIn && !steps.authSignedOut) {
        try {
          await auth.signOut();
          steps.authSignedOut = true;
        } catch (error) {
          cleanupErrors.push(error instanceof Error ? error : new Error(String(error)));
        }
      }
    } else if (isDeviceOAuth && auth.signedIn && !steps.authSignedOut) {
      // For local device OAuth, use the authoritative isolated server sign-out route (which locks
      // against concurrent linking and runs unlink, proxy clear, sync reset, and oauth.json removal).
      if (connect.activeRemote) {
        setSwitchingMutationsBlocked(t('Switching computers…'));
      }
      try {
        await auth.signOut();
        steps.syncReset = true;
        steps.unlinked = true;
        steps.proxyCleared = true;
        steps.authSignedOut = true;
        if (connect.activeRemote) clearedRemoteCookie = true;
      } catch (error) {
        cleanupErrors.push(error instanceof Error ? error : new Error(String(error)));
        // Ensure active remote proxy cookie is also cleared if needed.
        if (api && connect.activeRemote) {
          try {
            await api('/connect/remote/switch', { environmentId: null, clearCache: true });
            steps.proxyCleared = true;
            clearedRemoteCookie = true;
          } catch (switchErr) {
            setSwitchingMutationsBlocked('');
            cleanupErrors.push(switchErr instanceof Error ? switchErr : new Error(String(switchErr)));
          }
        }
      }
    } else {
      if (api) {
        if (!steps.syncReset) {
          try {
            await api('/connect/sync/config', { enabled: false, reset: true });
            steps.syncReset = true;
          } catch (error) {
            cleanupErrors.push(error instanceof Error ? error : new Error(String(error)));
          }
        }
        const clerkToken = auth.signedIn
          ? await auth.getRelayToken(connect.clerkJwtTemplate, resolvedAccountId ?? undefined).catch(() => undefined)
          : undefined;
        if (!steps.unlinked) {
          try {
            await api('/connect/unlink', { ...(clerkToken ? { clerkToken } : {}) });
            steps.unlinked = true;
          } catch (error) {
            cleanupErrors.push(error instanceof Error ? error : new Error(String(error)));
          }
        }
        if (!steps.proxyCleared) {
          if (connect.activeRemote) {
            setSwitchingMutationsBlocked(t('Switching computers…'));
          }
          try {
            await api('/connect/remote/switch', { environmentId: null, clearCache: true });
            steps.proxyCleared = true;
            if (connect.activeRemote) clearedRemoteCookie = true;
          } catch (error) {
            if (connect.activeRemote) setSwitchingMutationsBlocked('');
            cleanupErrors.push(error instanceof Error ? error : new Error(String(error)));
          }
        }
      }
      // Always attempt authentication sign-out independently so a sync-reset or unlink failure
      // never leaves OAuth/Clerk authentication credentials active.
      if (auth.signedIn && !steps.authSignedOut) {
        try {
          await auth.signOut();
          steps.authSignedOut = true;
        } catch (error) {
          cleanupErrors.push(error instanceof Error ? error : new Error(String(error)));
        }
      }
    }

    if (cleanupErrors.length > 0) {
      throw cleanupErrors[0]!;
    }
    clearPendingConnectCleanup();
    clearClientSyncBaseline();
    return { clearedRemoteCookie };
  } catch (error) {
    if (!clearedRemoteCookie) setSwitchingMutationsBlocked('');
    const err = error instanceof Error ? error : new Error(String(error));
    savePendingConnectCleanup({
      reason,
      accountId: resolvedAccountId,
      environmentId: connect.environmentId,
      message: err.message,
      steps,
    });
    throw Object.assign(err, { clearedRemoteCookie });
  }
}
