import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { ConnectSettingsSyncScopes, ConnectSettingsSyncState, ConnectState } from '../../shared.ts';
import { setSwitchingMutationsBlocked } from '../api.ts';
import { initialsFor } from '../host-account-menu.tsx';
import { errorText, locale, t, tn } from '../i18n.ts';
import { Icon } from '../icons.tsx';
import { PapilotMark } from '../papilot-mark.tsx';
import { browserStorage, setActiveRemoteScope } from '../storage.ts';
import { canUseBrowserClerk, useConnectAuth, type ConnectAuthValue } from './provider.tsx';
import {
  DEFAULT_MANAGED_TUNNEL_LIMIT,
  getRelayTunnelLimit,
  listRelayEnvironments,
  unlinkRelayEnvironment,
  type RelayEnvironmentRecord,
} from './relay-client.ts';
import {
  clearClientSyncBaseline,
  clearCloudSync,
  previewCloudSync,
  runSettingsSync,
  type ClientSyncStrategy,
  type CloudSyncPreview,
} from './settings-sync.ts';

export type ConnectApi = <T = any>(route: string, body?: unknown) => Promise<T>;

const PENDING_CLEANUP_KEY = 'papilot:connect:pending-cleanup';

export interface PendingConnectCleanup {
  reason: 'signout' | 'delete-account';
  message: string;
}

export function readPendingConnectCleanup(): PendingConnectCleanup | null {
  try {
    const raw = browserStorage.getItem(PENDING_CLEANUP_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingConnectCleanup>;
    if ((parsed.reason === 'signout' || parsed.reason === 'delete-account') && typeof parsed.message === 'string') {
      return { reason: parsed.reason, message: parsed.message };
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

/**
 * Shared sign-out teardown used by both Connect Settings and Account → Security.
 * Always disables sync, unlinks this computer (cancelling any in-flight link and revoking
 * inbound tunnel sessions), clears any active remote proxy selection, and signs out of auth.
 * Persists a retryable cleanup record if any step fails so errors survive reload or panel exit.
 */
export async function signOutConnectSession({
  connect,
  api,
  auth,
  reason = 'signout',
}: {
  connect: ConnectState;
  api?: ConnectApi;
  auth: Pick<ConnectAuthValue, 'signedIn' | 'getRelayToken' | 'signOut'>;
  reason?: 'signout' | 'delete-account';
}): Promise<{ clearedRemoteCookie: boolean }> {
  let clearedRemoteCookie = false;
  try {
    if (connect.remote) {
      const res = await fetch('/api/connect/logout', { method: 'POST', credentials: 'same-origin' });
      if (!res.ok) {
        const body = await res.json().catch(() => ({})) as { error?: string };
        throw new Error(body.error || t('Request failed. Please try again.'));
      }
      clearedRemoteCookie = true;
    } else if (api) {
      // Run every local teardown step so in-memory sessions are revoked immediately, but surface
      // any failure before completing auth.signOut() so the user keeps a retryable recovery state.
      const cleanupErrors: Error[] = [];
      try {
        await api('/connect/sync/config', { enabled: false, reset: true });
      } catch (error) {
        cleanupErrors.push(error instanceof Error ? error : new Error(String(error)));
      }
      const clerkToken = auth.signedIn
        ? await auth.getRelayToken(connect.clerkJwtTemplate).catch(() => undefined)
        : undefined;
      try {
        await api('/connect/unlink', { ...(clerkToken ? { clerkToken } : {}) });
      } catch (error) {
        cleanupErrors.push(error instanceof Error ? error : new Error(String(error)));
      }
      // Always clear cached server-side outbound proxy sessions on local sign-out even when the
      // current view is already local; only reload if switching back from an active remote view.
      if (connect.activeRemote) {
        setSwitchingMutationsBlocked(t('Switching computers…'));
      }
      try {
        await api('/connect/remote/switch', { environmentId: null, clearCache: true });
        if (connect.activeRemote) clearedRemoteCookie = true;
      } catch (error) {
        if (connect.activeRemote) setSwitchingMutationsBlocked('');
        cleanupErrors.push(error instanceof Error ? error : new Error(String(error)));
      }
      if (cleanupErrors.length > 0) {
        throw cleanupErrors[0]!;
      }
    }
    if (auth.signedIn) {
      await auth.signOut();
    }
    clearPendingConnectCleanup();
    clearClientSyncBaseline();
    return { clearedRemoteCookie };
  } catch (error) {
    if (!clearedRemoteCookie) setSwitchingMutationsBlocked('');
    const err = error instanceof Error ? error : new Error(String(error));
    savePendingConnectCleanup({ reason, message: err.message });
    throw Object.assign(err, { clearedRemoteCookie });
  }
}

const DEFAULT_SYNC_SCOPES: ConnectSettingsSyncScopes = {
  preferences: true,
  shortcuts: true,
  quickNotes: true,
  memory: true,
  skills: true,
  statistics: true,
};

const DEFAULT_SYNC_STATE: ConnectSettingsSyncState = {
  enabled: false,
  scopes: DEFAULT_SYNC_SCOPES,
  version: 0,
  lastSyncedAt: null,
  lastSyncedByDevice: null,
  lastError: null,
};

function formatLinkedDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  try {
    const formatted = new Intl.DateTimeFormat(locale(), { dateStyle: 'medium' }).format(date);
    return t('Linked {date}', { date: formatted });
  } catch {
    return '';
  }
}

function formatSyncTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  try {
    const now = Date.now();
    const sameDay = new Date(now).toDateString() === date.toDateString();
    return new Intl.DateTimeFormat(
      locale(),
      sameDay ? { timeStyle: 'short' } : { dateStyle: 'short', timeStyle: 'short' },
    ).format(date);
  } catch {
    return '';
  }
}

function tunnelMetaLine(connect: ConnectState, busy: string, isLinked: boolean): string | null {
  if (busy === 'link') return t('Connecting…');
  if (busy === 'unlink') return t('Disconnecting…');
  if (busy === 'reconnect') return t('Reconnecting…');
  if (!isLinked) return null;
  if (connect.tunnel.state === 'connected') {
    return t('Connected');
  }
  if (connect.tunnel.state === 'starting') return t('Connecting…');
  return null;
}

export function ConnectSettings({
  connect,
  api,
  onChanged,
  onOpenAccount,
}: {
  connect: ConnectState;
  api: ConnectApi;
  onChanged: () => Promise<void>;
  onOpenAccount: () => void;
}) {
  const auth = useConnectAuth();
  const connectSwitchId = useId();
  const connectDetailId = useId();
  const tunnelUsageLabelId = useId();
  const syncSwitchId = useId();
  const syncDetailId = useId();
  const [busy, setBusy] = useState<string>('');
  const [error, setError] = useState<string>('');
  const [pendingCleanup, setPendingCleanup] = useState<PendingConnectCleanup | null>(() => readPendingConnectCleanup());
  const [environments, setEnvironments] = useState<RelayEnvironmentRecord[]>([]);
  const [envLoaded, setEnvLoaded] = useState(false);
  const [envLoading, setEnvLoading] = useState(false);
  const [tunnelLimit, setTunnelLimit] = useState<number>(DEFAULT_MANAGED_TUNNEL_LIMIT);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string>('');
  const [confirmClearSync, setConfirmClearSync] = useState(false);
  const [pendingEnablePreview, setPendingEnablePreview] = useState<CloudSyncPreview | null>(null);
  const [showSignIn, setShowSignIn] = useState(false);

  const syncState: ConnectSettingsSyncState = connect.sync ?? DEFAULT_SYNC_STATE;
  const envLoadSeqRef = useRef(0);
  const getRelayTokenRef = useRef(auth.getRelayToken);
  getRelayTokenRef.current = auth.getRelayToken;

  const loadEnvironments = useCallback(async (options?: { silentError?: boolean }) => {
    if (!auth.signedIn || !connect.relayUrl) return;
    const seq = ++envLoadSeqRef.current;
    setEnvLoading(true);
    try {
      const clerkToken = await getRelayTokenRef.current(connect.clerkJwtTemplate);
      const [list, limit] = await Promise.all([
        listRelayEnvironments(connect.relayUrl, clerkToken),
        getRelayTunnelLimit(connect.relayUrl, clerkToken),
      ]);
      if (envLoadSeqRef.current !== seq) return;
      setEnvironments(list);
      setTunnelLimit(limit);
      setEnvLoaded(true);
    } catch (e) {
      if (envLoadSeqRef.current !== seq) return;
      if (!options?.silentError) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (envLoadSeqRef.current === seq) setEnvLoading(false);
    }
  }, [auth.signedIn, connect.relayUrl, connect.clerkJwtTemplate]);

  useEffect(() => {
    if (auth.signedIn) {
      setShowSignIn(false);
      try { sessionStorage.removeItem('papilot:reopen-connect'); } catch { /* ignore */ }
    }
  }, [auth.signedIn]);

  useEffect(() => {
    if (auth.signedIn && connect.enabled) {
      void loadEnvironments();
    } else {
      setEnvironments([]);
      setEnvLoaded(false);
      setTunnelLimit(DEFAULT_MANAGED_TUNNEL_LIMIT);
      setPendingEnablePreview(null);
      setConfirmClearSync(false);
      setConfirmRemoveId('');
    }
    return () => { envLoadSeqRef.current += 1; };
  }, [auth.signedIn, connect.enabled, connect.linked, loadEnvironments]);

  async function handleSignOut() {
    setBusy('signout');
    setError('');
    let clearedRemoteCookie = false;
    try {
      const result = await signOutConnectSession({ connect, api, auth, reason: pendingCleanup?.reason ?? 'signout' });
      clearedRemoteCookie = result.clearedRemoteCookie;
      setPendingCleanup(null);
    } catch (e) {
      clearedRemoteCookie = Boolean((e as { clearedRemoteCookie?: boolean })?.clearedRemoteCookie);
      setPendingCleanup(readPendingConnectCleanup());
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (clearedRemoteCookie) {
        setBusy('');
        setActiveRemoteScope(null);
        window.location.reload();
      } else {
        if (!connect.remote) await onChanged().catch(() => undefined);
        setBusy('');
      }
    }
  }

  async function toggleThisComputer(nextEnabled: boolean) {
    setBusy(nextEnabled ? 'link' : 'unlink');
    setError('');
    try {
      if (nextEnabled) {
        const clerkToken = await auth.getRelayToken(connect.clerkJwtTemplate);
        const linked = await api<ConnectState>('/connect/link', { clerkToken, managedTunnelsEnabled: true });
        if (linked?.tunnel?.cloudflared && !linked.tunnel.cloudflared.available && linked.tunnel.cloudflared.supported) {
          await api('/connect/install-cloudflared', {});
        }
      } else {
        const clerkToken = auth.signedIn
          ? await auth.getRelayToken(connect.clerkJwtTemplate).catch(() => undefined)
          : undefined;
        await api('/connect/unlink', { ...(clerkToken ? { clerkToken } : {}) });
      }
      await onChanged();
      if (connect.linked === nextEnabled) {
        await loadEnvironments();
      }
      window.dispatchEvent(new Event('papilot:connect-environments-changed'));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      await onChanged().catch(() => undefined);
      await loadEnvironments({ silentError: true });
      window.dispatchEvent(new Event('papilot:connect-environments-changed'));
    } finally {
      setBusy('');
    }
  }

  async function retryConnection() {
    setBusy('reconnect');
    setError('');
    try {
      if (!connect.tunnel.cloudflared.available && connect.tunnel.cloudflared.supported) {
        await api('/connect/install-cloudflared', {});
      } else {
        await api('/connect/reconnect', {});
      }
      await onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy('');
    }
  }

  async function toggleSettingsSync(nextEnabled: boolean) {
    setBusy('sync');
    setError('');
    setConfirmClearSync(false);
    try {
      if (!nextEnabled) {
        setPendingEnablePreview(null);
        await api('/connect/sync/config', { enabled: false });
        await onChanged();
        return;
      }
      const clerkToken = await auth.getRelayToken(connect.clerkJwtTemplate);
      if (syncState.version === 0) {
        const preview = await previewCloudSync({ api, clerkToken });
        if (preview.hasCloudData) {
          setPendingEnablePreview(preview);
          return;
        }
      }
      await runSettingsSync({ api, clerkToken, mode: 'auto', strategy: 'merge', activate: true });
      await onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      await onChanged().catch(() => undefined);
    } finally {
      setBusy('');
    }
  }

  async function confirmEnableSync(strategy: ClientSyncStrategy) {
    setBusy('sync');
    setError('');
    try {
      const clerkToken = await auth.getRelayToken(connect.clerkJwtTemplate);
      await runSettingsSync({ api, clerkToken, mode: 'auto', strategy, activate: true });
      setPendingEnablePreview(null);
      await onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      await onChanged().catch(() => undefined);
    } finally {
      setBusy('');
    }
  }

  async function handleClearCloudSync() {
    setBusy('clear-sync');
    setError('');
    try {
      const clerkToken = await auth.getRelayToken(connect.clerkJwtTemplate);
      await clearCloudSync({ api, clerkToken });
      setConfirmClearSync(false);
      setPendingEnablePreview(null);
      await onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy('');
    }
  }

  async function toggleSyncScope(scope: keyof ConnectSettingsSyncScopes, checked: boolean) {
    setBusy('sync');
    setError('');
    try {
      await api('/connect/sync/config', { scopes: { [scope]: checked } });
      if (syncState.enabled && checked) {
        const clerkToken = await auth.getRelayToken(connect.clerkJwtTemplate);
        await runSettingsSync({ api, clerkToken, mode: 'auto' });
      }
      await onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      await onChanged().catch(() => undefined);
    } finally {
      setBusy('');
    }
  }

  async function triggerManualSync() {
    setBusy('sync');
    setError('');
    try {
      const clerkToken = await auth.getRelayToken(connect.clerkJwtTemplate);
      await runSettingsSync({ api, clerkToken, mode: 'auto' });
      await onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      await onChanged().catch(() => undefined);
    } finally {
      setBusy('');
    }
  }

  async function switchToEnvironment(environmentId: string | null) {
    setBusy(environmentId ? `switch:${environmentId}` : 'switch:local');
    setError('');
    setSwitchingMutationsBlocked(t('Switching computers…'));
    try {
      const clerkToken = environmentId && auth.signedIn
        ? await auth.getRelayToken(connect.clerkJwtTemplate).catch(() => '')
        : '';
      await api('/connect/remote/switch', { environmentId, ...(clerkToken ? { clerkToken } : {}) });
      setActiveRemoteScope(environmentId);
      window.location.reload();
    } catch (e) {
      setSwitchingMutationsBlocked('');
      setError(e instanceof Error ? e.message : String(e));
      setBusy('');
    }
  }

  async function removeRemoteEnvironment(environmentId: string) {
    setBusy(`remove:${environmentId}`);
    setError('');
    try {
      const clerkToken = await auth.getRelayToken(connect.clerkJwtTemplate);
      if (!connect.remote && environmentId === connect.environmentId) {
        await api('/connect/unlink', { clerkToken });
        await onChanged();
      } else {
        await unlinkRelayEnvironment(connect.relayUrl, clerkToken, environmentId);
        if (connect.activeRemote?.environmentId === environmentId) {
          await api('/connect/remote/switch', { environmentId: null }).catch(() => undefined);
          setActiveRemoteScope(null);
          window.location.reload();
          return;
        }
      }
      setConfirmRemoveId('');
      await loadEnvironments();
      window.dispatchEvent(new Event('papilot:connect-environments-changed'));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy('');
    }
  }

  if (!connect.enabled) {
    return (
      <div className="settings-page">
        <section className="settings-card settings-card-body connect-empty-card">
          <h3>{t('Papilot Connect is not configured')}</h3>
          <p>{t('Add your Clerk publishable key and relay URL in .env to sign in and reach this computer remotely over Cloudflare Tunnel.')}</p>
        </section>
      </div>
    );
  }

  const remoteDeviceSession = Boolean(connect.remote && !canUseBrowserClerk(connect.clerkPublishableKey));
  const linkedToCurrentUser = Boolean(
    connect.linked
    && !connect.linkRevoked
    && auth.signedIn
    && auth.user?.id
    && connect.cloudUserId === auth.user.id,
  );
  const linkedToOtherAccount = Boolean(
    !connect.remote
    && connect.linked
    && !connect.linkRevoked
    && (!auth.signedIn || !auth.user?.id || connect.cloudUserId !== auth.user.id),
  );
  const isLinked = linkedToCurrentUser;
  const isTunnelBusy = busy === 'link' || busy === 'unlink' || busy === 'reconnect';
  const isConnected = isLinked && connect.tunnel.state === 'connected' && !isTunnelBusy;
  const hasTunnelFailure = isLinked && (connect.tunnel.state === 'error' || connect.tunnel.state === 'missing');
  const connectMeta = tunnelMetaLine(connect, busy, isLinked);
  const safeTunnelLimit = Math.max(1, tunnelLimit);
  const tunnelsUsed = environments.filter(env => env.endpoint.providerKind === 'cloudflare_tunnel').length;
  const tunnelsFull = tunnelsUsed >= safeTunnelLimit;
  const tunnelMeterLabel = t('{used}/{limit} tunnels used', { used: tunnelsUsed, limit: safeTunnelLimit });
  const syncTime = syncState.lastSyncedAt ? formatSyncTime(syncState.lastSyncedAt) : '';
  const syncFromOtherDevice = Boolean(syncState.lastSyncedByDevice && syncState.lastSyncedByDevice !== connect.label);

  const scopeOptions: { key: keyof ConnectSettingsSyncScopes; label: string }[] = [
    { key: 'preferences', label: t('Preferences') },
    { key: 'shortcuts', label: t('Shortcuts') },
    { key: 'quickNotes', label: t('Quick notes') },
    { key: 'memory', label: t('Memory') },
    { key: 'skills', label: t('Skills') },
    { key: 'statistics', label: t('Statistics') },
  ];

  return (
    <div className="connect-settings-page">
      {pendingCleanup ? (
        <div className="connect-banner is-error" role="alert">
          <Icon name="alert" size={15} />
          <span>{pendingCleanup.message || error || t('Request failed. Please try again.')}</span>
          <button
            type="button"
            className="button ghost compact"
            disabled={Boolean(busy)}
            onClick={() => void handleSignOut()}
          >
            {t('Try again')}
          </button>
        </div>
      ) : (error || (!auth.signedIn && auth.loadError)) && (
        <div className="connect-banner is-error" role="alert">
          <Icon name="alert" size={15} />
          <span>{error || auth.loadError}</span>
        </div>
      )}

      <section className="connect-section connect-account-section" aria-label={t('Account')}>
        {remoteDeviceSession ? (
          <div className="connect-account-row">
            <div className="connect-account-profile">
              <span className="settings-account-avatar connect-settings-avatar-fallback" aria-hidden="true">
                <Icon name="cloud" size={16} />
              </span>
              <div className="connect-account-identity">
                <strong>{connect.label || t('Papilot Connect')}</strong>
                <p>{t('Signed in to this remote workspace.')}</p>
              </div>
            </div>
            <div className="connect-row-actions">
              <button type="button" className="connect-ghost-danger-btn" disabled={Boolean(busy)} onClick={() => void handleSignOut()}>{t('Sign out')}</button>
            </div>
          </div>
        ) : !auth.loaded ? (
          <div className="connect-loading-row"><span className="spinner" /><span>{t('Checking account status…')}</span></div>
        ) : auth.signedIn && auth.user ? (
          <div className="connect-account-row">
            <div className="connect-account-profile">
              {auth.user.imageUrl
                ? <img className="connect-settings-avatar" src={auth.user.imageUrl} alt="" />
                : <span className="settings-account-avatar connect-settings-avatar-fallback" aria-hidden="true">{initialsFor(auth.user.name, auth.user.email)}</span>}
              <div className="connect-account-identity">
                <strong>{auth.user.name || auth.user.email}</strong>
                {auth.user.email && auth.user.email !== auth.user.name && <p>{auth.user.email}</p>}
              </div>
            </div>
            <div className="connect-row-actions">
              <button
                type="button"
                className="connect-subtle-btn"
                onClick={onOpenAccount}
              >
                {t('Manage account')}
              </button>
              <button type="button" className="connect-ghost-danger-btn" disabled={Boolean(busy)} onClick={() => void handleSignOut()}>{t('Sign out')}</button>
            </div>
          </div>
        ) : showSignIn && auth.renderSignIn ? (
          <div className="connect-inline-signin">
            <div className="connect-inline-bar">
              <button type="button" className="button ghost compact" onClick={() => setShowSignIn(false)}>
                {t('Cancel')}
              </button>
            </div>
            {auth.renderSignIn()}
          </div>
        ) : (
          <div className="connect-signin-box">
            <div className="connect-signin-emblem" aria-hidden="true">
              <PapilotMark size={26} />
            </div>
            <h3 className="connect-signin-title">{t('Sign in to Papilot Connect')}</h3>
            <p className="connect-signin-lead">{t('Make this computer available to your other devices.')}</p>
            <button
              type="button"
              className="button primary connect-signin-cta"
              disabled={Boolean(auth.loadError)}
              onClick={() => {
                if (auth.renderSignIn) {
                  setShowSignIn(true);
                } else {
                  try { sessionStorage.setItem('papilot:reopen-connect', '1'); } catch { /* ignore */ }
                  auth.openSignIn();
                }
              }}
            >
              {t('Sign in')}
            </button>
            <ul className="connect-signin-features">
              <li>
                <span className="connect-signin-feature-icon" aria-hidden="true">
                  <Icon name="cloud" size={16} />
                </span>
                <div className="connect-signin-feature-text">
                  <strong>{t('Remote access')}</strong>
                  <span>{t('Your other devices can access this computer through Papilot Connect.')}</span>
                </div>
              </li>
              <li>
                <span className="connect-signin-feature-icon" aria-hidden="true">
                  <Icon name="sparkles" size={16} />
                </span>
                <div className="connect-signin-feature-text">
                  <strong>{t('Settings Sync')}</strong>
                  <span>{t('Sync preferences, shortcuts, quick notes, memory, skills, and statistics across your devices.')}</span>
                </div>
              </li>
            </ul>
          </div>
        )}
      </section>

      {linkedToOtherAccount && (
        <section className="connect-group" aria-label={t('Active remote link')}>
          <div className="connect-group-row">
            <div className="connect-group-row-main">
              <div className="connect-group-row-text">
                <div className="connect-row-heading">
                  <span className="connect-row-title">{t('Papilot Connect')}</span>
                  {connect.tunnel.state === 'connected' && (
                    <span className="connect-status-pill is-connected">
                      <span className="connect-dot is-online" aria-hidden="true" />
                      <span>{t('Connected')}</span>
                    </span>
                  )}
                </div>
                <p className="connect-row-desc">
                  {auth.signedIn
                    ? t('This computer is currently linked to another Papilot Connect account.')
                    : t('This computer is still linked to Papilot Connect.')}
                </p>
              </div>
              <div className="connect-row-actions">
                <button
                  type="button"
                  className="connect-ghost-danger-btn"
                  disabled={Boolean(busy)}
                  onClick={() => void toggleThisComputer(false)}
                >
                  {busy === 'unlink' ? t('Disconnecting…') : t('Disconnect this computer')}
                </button>
              </div>
            </div>
          </div>
        </section>
      )}

      {auth.signedIn && !connect.remote && (
        <section className="connect-group" aria-label={t('This computer')}>
          <div className="connect-group-row">
            <div className="connect-group-row-main">
              <div className="connect-group-row-text">
                <div className="connect-row-heading">
                  <label className="connect-row-title" htmlFor={connectSwitchId}>{t('Papilot Connect')}</label>
                  {!hasTunnelFailure && connectMeta && (
                    <span className={'connect-status-pill' + (isConnected ? ' is-connected' : '')}>
                      {isConnected && <span className="connect-dot is-online" aria-hidden="true" />}
                      <span>{connectMeta}</span>
                    </span>
                  )}
                </div>
                <p id={connectDetailId} className="connect-row-desc">{t('Your other devices can access this computer through Papilot Connect.')}</p>
                {connect.linkRevoked && !isTunnelBusy && (
                  <p className="connect-inline-error">{t('Removed from Papilot Connect. Turn on to link again.')}</p>
                )}
                {hasTunnelFailure && (
                  <p className="connect-inline-error">{connect.tunnel.error ? errorText(connect.tunnel.error) : t('Could not connect this computer.')}</p>
                )}
              </div>
              <div className="connect-row-actions">
                {hasTunnelFailure && (
                  <button
                    type="button"
                    className="connect-subtle-btn"
                    disabled={Boolean(busy)}
                    onClick={() => void retryConnection()}
                  >
                    {busy === 'reconnect' ? t('Reconnecting…') : t('Try again')}
                  </button>
                )}
                <input
                  id={connectSwitchId}
                  type="checkbox"
                  role="switch"
                  className="switch"
                  aria-describedby={connectDetailId}
                  checked={isLinked}
                  disabled={Boolean(busy)}
                  onChange={event => void toggleThisComputer(event.target.checked)}
                />
              </div>
            </div>
            {envLoaded ? (
              <div className="connect-tunnel-usage">
                <div className="connect-tunnel-usage-head">
                  <span
                    id={tunnelUsageLabelId}
                    className={'connect-tunnel-usage-label' + (tunnelsFull ? ' is-full' : '')}
                  >
                    {tunnelMeterLabel}
                  </span>
                </div>
                <div
                  role="meter"
                  aria-labelledby={tunnelUsageLabelId}
                  aria-valuemin={0}
                  aria-valuemax={safeTunnelLimit}
                  aria-valuenow={Math.min(tunnelsUsed, safeTunnelLimit)}
                  aria-valuetext={tunnelMeterLabel}
                  className="connect-tunnel-meter"
                >
                  {safeTunnelLimit <= 10 ? (
                    Array.from({ length: safeTunnelLimit }, (_, index) => (
                      <span
                        key={index}
                        aria-hidden="true"
                        className={
                          'connect-tunnel-segment'
                          + (index < tunnelsUsed ? (tunnelsFull ? ' is-full' : ' is-filled') : '')
                        }
                      />
                    ))
                  ) : (
                    <span aria-hidden="true" className="connect-tunnel-track">
                      <span
                        className={'connect-tunnel-fill' + (tunnelsFull ? ' is-full' : '')}
                        style={{ width: `${Math.min(100, (tunnelsUsed / safeTunnelLimit) * 100)}%` }}
                      />
                    </span>
                  )}
                </div>
              </div>
            ) : envLoading ? (
              <div className="connect-tunnel-usage connect-tunnel-usage-skeleton" aria-hidden="true">
                <span className="connect-tunnel-skeleton-label" />
                <span className="connect-tunnel-skeleton-bar" />
              </div>
            ) : null}
          </div>

          {!connect.remote && !connect.activeRemote && (
            <div className="connect-group-row">
              <div className="connect-group-row-main">
                <div className="connect-group-row-text">
                  <div className="connect-row-heading">
                    <label className="connect-row-title" htmlFor={syncSwitchId}>{t('Settings Sync')}</label>
                    {syncState.enabled && !syncState.lastError && (
                      <span className="connect-inline-timestamp">
                        {busy === 'sync'
                          ? t('Syncing…')
                          : busy === 'clear-sync'
                            ? t('Clearing…')
                            : syncTime
                              ? (syncFromOtherDevice
                                ? t('Synced from {device} · {time}', { device: syncState.lastSyncedByDevice!, time: syncTime })
                                : t('Synced · {time}', { time: syncTime }))
                              : t('Ready to sync')}
                      </span>
                    )}
                  </div>
                  <p id={syncDetailId} className="connect-row-desc">{t('Sync preferences, shortcuts, quick notes, memory, skills, and statistics across your devices.')}</p>
                  {syncState.enabled && syncState.lastError && (
                    <p className="connect-inline-error">{errorText(syncState.lastError)}</p>
                  )}
                </div>
                <input
                  id={syncSwitchId}
                  type="checkbox"
                  role="switch"
                  className="switch"
                  aria-describedby={syncDetailId}
                  checked={syncState.enabled}
                  disabled={Boolean(busy)}
                  onChange={event => void toggleSettingsSync(event.target.checked)}
                />
              </div>

              <div className="connect-sync-controls">
                <div className="connect-scope-row" role="group" aria-label={t('Synced items')}>
                  {scopeOptions.map(option => {
                    const checked = syncState.scopes[option.key];
                    return (
                      <button
                        key={option.key}
                        type="button"
                        aria-pressed={checked}
                        className={'connect-scope-chip' + (checked ? ' is-active' : '')}
                        disabled={Boolean(busy)}
                        onClick={() => void toggleSyncScope(option.key, !checked)}
                      >
                        {checked && <Icon name="check" size={11} />}
                        <span>{option.label}</span>
                      </button>
                    );
                  })}
                </div>

                {pendingEnablePreview && !syncState.enabled && (
                  <div className="connect-sync-choice" role="region" aria-label={t('Choose initial sync strategy')}>
                    <p className="connect-sync-choice-text">
                      {pendingEnablePreview.updatedByDevice
                        ? t('Cloud settings from {device} were found. Choose how to start syncing:', { device: pendingEnablePreview.updatedByDevice })
                        : t('Existing cloud settings were found. Choose how to start syncing:')}
                    </p>
                    <div className="connect-row-actions">
                      <button
                        type="button"
                        className="button primary compact"
                        disabled={Boolean(busy)}
                        onClick={() => void confirmEnableSync('merge')}
                      >
                        {t('Merge')}
                      </button>
                      <button
                        type="button"
                        className="button secondary compact"
                        disabled={Boolean(busy)}
                        onClick={() => void confirmEnableSync('replace-local')}
                      >
                        {t('Use cloud')}
                      </button>
                      <button
                        type="button"
                        className="button secondary compact"
                        disabled={Boolean(busy)}
                        onClick={() => void confirmEnableSync('replace-cloud')}
                      >
                        {t('Use local')}
                      </button>
                      <button
                        type="button"
                        className="button ghost compact"
                        disabled={Boolean(busy)}
                        onClick={() => setPendingEnablePreview(null)}
                      >
                        {t('Cancel')}
                      </button>
                    </div>
                  </div>
                )}

                {syncState.enabled && (
                  <div className="connect-sync-footer">
                    <button
                      type="button"
                      className="connect-link-button"
                      disabled={Boolean(busy)}
                      onClick={() => void triggerManualSync()}
                    >
                      {t('Sync now')}
                    </button>
                    {syncState.version > 0 && (
                      confirmClearSync ? (
                        <>
                          <button
                            type="button"
                            className="connect-link-button danger-text"
                            disabled={Boolean(busy)}
                            onClick={() => void handleClearCloudSync()}
                          >
                            {t('Confirm clear')}
                          </button>
                          <button
                            type="button"
                            className="connect-link-button connect-link-muted"
                            autoFocus
                            disabled={Boolean(busy)}
                            onClick={() => setConfirmClearSync(false)}
                          >
                            {t('Cancel')}
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="connect-link-button connect-link-muted"
                          disabled={Boolean(busy)}
                          onClick={() => setConfirmClearSync(true)}
                        >
                          {t('Clear cloud data')}
                        </button>
                      )
                    )}
                  </div>
                )}
              </div>
            </div>
          )}
        </section>
      )}

      {auth.signedIn && (envLoading || environments.length > 0) && (
        <section className="connect-devices-section" aria-label={t('Linked computers')}>
          <div className="connect-section-head">
            <span className="connect-section-label">{t('Linked computers')}</span>
            {environments.length > 0 && (
              <span className="connect-list-count">{tn(environments.length, '{n} computer', '{n} computers')}</span>
            )}
          </div>
          <div className="connect-group">
            {envLoading && environments.length === 0 ? (
              <div className="connect-group-row">
                <p className="connect-muted">{t('Loading linked computers…')}</p>
              </div>
            ) : (
              <ul className="connect-env-list">
                {environments.map(env => {
                  const isSelf = env.environmentId === connect.environmentId;
                  const isActiveRemote = connect.activeRemote?.environmentId === env.environmentId;
                  const isCurrentView = isActiveRemote || (isSelf && !connect.activeRemote);
                  const isSelfOnline = isSelf && connect.tunnel.state === 'connected';
                  const confirming = confirmRemoveId === env.environmentId;
                  const subtitle = formatLinkedDate(env.linkedAt);
                  const switchingThis = busy === (isSelf ? 'switch:local' : `switch:${env.environmentId}`);
                  return (
                    <li key={env.environmentId} className="connect-env-item">
                      <div className="connect-env-lead">
                        <span className={'connect-env-icon-box' + (isSelfOnline || isActiveRemote ? ' is-online' : '')} aria-hidden="true">
                          <Icon name={isSelf ? 'laptop' : 'cloud'} size={15} />
                          {(isSelfOnline || isActiveRemote) && <span className="connect-env-online-dot" />}
                        </span>
                        <div className="connect-env-info">
                          <div className="connect-env-title">
                            <strong>{env.label}</strong>
                            {isSelf && <span className="connect-self-badge">{t('This computer')}</span>}
                            {isActiveRemote && <span className="connect-self-badge is-active">{t('Connected')}</span>}
                          </div>
                          {subtitle && <p className="connect-env-subtitle">{subtitle}</p>}
                        </div>
                      </div>
                      <div className="connect-row-actions">
                        {!connect.remote && !isCurrentView && (isSelf || env.endpoint.httpBaseUrl.startsWith('https://')) && (
                          <button
                            type="button"
                            className="connect-subtle-btn"
                            disabled={Boolean(busy)}
                            onClick={() => void switchToEnvironment(isSelf ? null : env.environmentId)}
                          >
                            {switchingThis ? t('Switching…') : t('Switch')}
                          </button>
                        )}
                        {!(connect.remote && isSelf) && (confirming ? (
                          <>
                            <button
                              type="button"
                              className="connect-ghost-danger-btn is-confirming"
                              disabled={Boolean(busy)}
                              onClick={() => void removeRemoteEnvironment(env.environmentId)}
                            >
                              {t('Confirm')}
                            </button>
                            <button
                              type="button"
                              className="connect-subtle-btn"
                              autoFocus
                              disabled={Boolean(busy)}
                              onClick={() => setConfirmRemoveId('')}
                            >
                              {t('Cancel')}
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="connect-ghost-danger-btn"
                            disabled={Boolean(busy)}
                            onClick={() => setConfirmRemoveId(env.environmentId)}
                          >
                            {t('Remove')}
                          </button>
                        ))}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
