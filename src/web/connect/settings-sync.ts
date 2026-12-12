import { useEffect, useRef } from 'react';
import type { ConnectSettingsSyncState, ConnectState } from '../../shared.ts';
import { browserStorage, onBrowserStorageWrite, storageKey, withoutBrowserStorageNotify } from '../storage.ts';
import { useConnectAuth } from './provider.tsx';

export const SYNCED_CLIENT_PREFERENCE_KEYS = [
  'papilot:language',
  'papilot:theme',
  'papilot:appearance',
  'papilot:editor-font-size',
  'papilot:notifications',
  'papilot:review:references',
  'papilot:advanced-git',
  'papilot:commit-message-language',
  'papilot:commit-message-agent',
  'papilot:conflict-resolution-agent',
  'papilot:note-sort',
  'papilot:agent',
] as const;

export const SYNCED_CLIENT_SHORTCUT_KEYS = [
  'papilot:review:shortcuts',
  'papilot:review:shortcut-bindings',
] as const;

const CLIENT_PREFERENCE_SET = new Set<string>(SYNCED_CLIENT_PREFERENCE_KEYS);
const CLIENT_SHORTCUT_SET = new Set<string>(SYNCED_CLIENT_SHORTCUT_KEYS);
const ALL_SYNCED_CLIENT_KEYS = new Set<string>([
  ...SYNCED_CLIENT_PREFERENCE_KEYS,
  ...SYNCED_CLIENT_SHORTCUT_KEYS,
]);

export type ClientSyncStrategy = 'merge' | 'replace-local' | 'replace-cloud';

export interface CloudSyncPreview {
  hasCloudData: boolean;
  version: number;
  clearGeneration: number;
  updatedAt: string | null;
  updatedByDevice: string | null;
}

export interface ClientSyncNowResponse {
  action: 'pulled' | 'pushed' | 'merged' | 'noop';
  state: ConnectSettingsSyncState;
  appliedClientSettings: Record<string, string | null> | null;
  syncedClientBaseline?: Record<string, string | null> | null;
  serverChanged: boolean;
  hasPendingLocalChanges?: boolean;
  hadInterveningClientEdits?: boolean;
}

const CLIENT_SYNC_BASELINE_KEY = 'papilot:connect:sync-client-baseline';
let clientSyncEpoch = 0;
let lastBaselineAccountId: string | null = null;

interface StoredClientBaseline {
  accountId: string;
  version: number;
  values: Record<string, string | null>;
}

function decodeJwtSubject(token: string | undefined): string {
  if (!token) return '';
  const parts = token.split('.');
  if (parts.length !== 3) return '';
  try {
    const padded = parts[1]!.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(parts[1]!.length / 4) * 4, '=');
    const parsed = JSON.parse(atob(padded)) as { sub?: unknown };
    return typeof parsed.sub === 'string' ? parsed.sub.trim() : '';
  } catch {
    return '';
  }
}

function readStoredClientBaseline(accountId: string): StoredClientBaseline | null {
  try {
    const raw = browserStorage.getItem(CLIENT_SYNC_BASELINE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredClientBaseline>;
    if (
      typeof parsed.accountId === 'string'
      && parsed.accountId === accountId
      && typeof parsed.version === 'number'
      && parsed.values
      && typeof parsed.values === 'object'
    ) {
      return {
        accountId: parsed.accountId,
        version: parsed.version,
        values: parsed.values as Record<string, string | null>,
      };
    }
  } catch { /* ignore */ }
  return null;
}

function writeStoredClientBaseline(record: StoredClientBaseline): void {
  if (lastBaselineAccountId !== null && lastBaselineAccountId !== record.accountId) {
    clientSyncEpoch += 1;
  }
  lastBaselineAccountId = record.accountId;
  withoutBrowserStorageNotify(() => {
    browserStorage.setItem(CLIENT_SYNC_BASELINE_KEY, JSON.stringify(record));
  });
}

export function clearClientSyncBaseline(): void {
  clientSyncEpoch += 1;
  lastBaselineAccountId = null;
  withoutBrowserStorageNotify(() => {
    browserStorage.removeItem(CLIENT_SYNC_BASELINE_KEY);
    browserStorage.removeItem('papilot:connect:sync-client-init');
  });
}

export function readLocalClientSettings(): Record<string, string | null> {
  const result: Record<string, string | null> = {};
  for (const key of ALL_SYNCED_CLIENT_KEYS) {
    result[key] = browserStorage.getItem(key);
  }
  return result;
}

export function applyRemoteClientSettings(
  incoming: Record<string, string | null> | null | undefined,
  expectedCurrent?: Record<string, string | null>,
): { changed: boolean; skippedDirty: boolean } {
  if (!incoming) return { changed: false, skippedDirty: false };
  const changedKeys: string[] = [];
  let skippedDirty = false;
  withoutBrowserStorageNotify(() => {
    for (const [key, value] of Object.entries(incoming)) {
      if (!ALL_SYNCED_CLIENT_KEYS.has(key)) continue;
      const current = browserStorage.getItem(key);
      if (
        expectedCurrent
        && Object.prototype.hasOwnProperty.call(expectedCurrent, key)
        && current !== expectedCurrent[key]
      ) {
        // The user changed this preference while the sync request was in flight; preserve it.
        skippedDirty = true;
        continue;
      }
      if (value === null) {
        if (current !== null) {
          browserStorage.removeItem(key);
          changedKeys.push(key);
        }
      } else if (typeof value === 'string' && current !== value) {
        browserStorage.setItem(key, value);
        changedKeys.push(key);
      }
    }
  });
  if (typeof window !== 'undefined') {
    for (const key of changedKeys) {
      try {
        window.dispatchEvent(new StorageEvent('storage', { key: storageKey(key) }));
      } catch {
        window.dispatchEvent(new Event('storage'));
      }
    }
  }
  return { changed: changedKeys.length > 0, skippedDirty };
}

export type SyncApiCaller = <T = any>(route: string, body?: unknown) => Promise<T>;

export async function previewCloudSync({
  api,
  clerkToken,
  expectedUserId,
}: {
  api: SyncApiCaller;
  clerkToken?: string;
  expectedUserId?: string;
}): Promise<CloudSyncPreview> {
  return api<CloudSyncPreview>('/connect/sync/preview', {
    ...(clerkToken ? { clerkToken } : {}),
    ...(expectedUserId ? { expectedUserId } : {}),
  });
}

export async function clearCloudSync({
  api,
  clerkToken,
  expectedUserId,
}: {
  api: SyncApiCaller;
  clerkToken?: string;
  expectedUserId?: string;
}): Promise<ConnectSettingsSyncState> {
  return api<ConnectSettingsSyncState>('/connect/sync/clear', {
    ...(clerkToken ? { clerkToken } : {}),
    ...(expectedUserId ? { expectedUserId } : {}),
  });
}

export async function runSettingsSync({
  api,
  clerkToken,
  accountId,
  expectedClearGeneration,
  mode,
  strategy,
  activate,
  isCurrent,
}: {
  api: SyncApiCaller;
  clerkToken?: string;
  accountId?: string;
  expectedClearGeneration?: number;
  mode: 'auto' | 'pull' | 'push';
  strategy?: ClientSyncStrategy;
  activate?: boolean;
  isCurrent?: () => boolean;
}): Promise<ClientSyncNowResponse> {
  const clientSettings = readLocalClientSettings();
  const accountKey = accountId || decodeJwtSubject(clerkToken) || 'default';
  const startEpoch = clientSyncEpoch;
  // Preserve browser initialization semantics during merge activation so re-enabling sync
  // from a fresh browser hydrates cloud preferences instead of replacing them with nulls.
  const storedBaseline = strategy !== 'replace-cloud' ? readStoredClientBaseline(accountKey) : null;
  const clientUninitialized = strategy !== 'replace-cloud' && !storedBaseline;
  const result = await api<ClientSyncNowResponse>('/connect/sync/now', {
    ...(clerkToken ? { clerkToken } : {}),
    ...(accountId ? { expectedUserId: accountId } : {}),
    ...(typeof expectedClearGeneration === 'number' ? { expectedClearGeneration } : {}),
    mode,
    ...(strategy ? { strategy } : {}),
    ...(activate ? { activate: true } : {}),
    ...(storedBaseline ? { clientBaseline: storedBaseline.values } : {}),
    ...(clientUninitialized ? { clientUninitialized: true } : {}),
    clientSettings,
  });
  const epochChanged = clientSyncEpoch !== startEpoch;
  const ownerChanged = lastBaselineAccountId !== null && lastBaselineAccountId !== accountKey;
  if ((isCurrent && !isCurrent()) || epochChanged || ownerChanged) {
    return {
      ...result,
      action: 'noop',
      appliedClientSettings: null,
      syncedClientBaseline: null,
      serverChanged: false,
      hasPendingLocalChanges: false,
      hadInterveningClientEdits: false,
    };
  }
  let hadInterveningClientEdits = false;
  if (result.appliedClientSettings) {
    const applied = applyRemoteClientSettings(result.appliedClientSettings, clientSettings);
    hadInterveningClientEdits = applied.skippedDirty;
  }
  if (result.state.enabled && result.state.version > 0 && result.syncedClientBaseline) {
    writeStoredClientBaseline({
      accountId: accountKey,
      version: result.state.version,
      values: result.syncedClientBaseline,
    });
  } else if (!result.state.enabled) {
    clearClientSyncBaseline();
  }
  return { ...result, hadInterveningClientEdits };
}

const FOCUS_PULL_MIN_INTERVAL_MS = 60_000;
const PUSH_DEBOUNCE_MS = 2_500;

export function shouldClearClientSyncBaseline(
  connect: ConnectState | undefined,
  auth: { configured: boolean; loaded: boolean; loadError?: string; signedIn: boolean },
): boolean {
  return Boolean(
    connect?.enabled
    && !connect.remote
    && !connect.activeRemote
    && auth.configured
    && auth.loaded
    && !auth.loadError
    && (!auth.signedIn || connect.sync?.enabled === false),
  );
}

export function SettingsSyncAgent({
  connect,
  api,
  onChanged,
}: {
  connect?: ConnectState;
  api: SyncApiCaller;
  onChanged: () => Promise<void>;
}) {
  const auth = useConnectAuth();
  const lastSyncRevision = useRef<number | null>(null);
  const pushTimer = useRef<number | null>(null);
  const schedulePushRef = useRef<(() => void) | null>(null);
  const latestRef = useRef({ api, auth, onChanged, connect });
  latestRef.current = { api, auth, onChanged, connect };

  const active = Boolean(
    connect?.enabled &&
    !connect.remote &&
    !connect.activeRemote &&
    connect.sync?.enabled &&
    auth.loaded &&
    auth.signedIn,
  );
  const syncRevision = connect?.syncRevision ?? 0;

  useEffect(() => {
    if (!active) {
      lastSyncRevision.current = null;
      // Preserve the per-browser baseline during initial startup, remote viewing, or transient
      // auth refresh errors; clear only on confirmed local sign-out or confirmed local sync disable.
      if (shouldClearClientSyncBaseline(connect, auth)) {
        clearClientSyncBaseline();
      }
      return;
    }
    // Scope in-flight state, queued pushes, and focus pull throttling strictly to this active
    // account generation so an old cancelled request can never suppress the next account's pull.
    let cancelled = false;
    let inFlight = false;
    let pendingPush = false;
    let lastPullAt = 0;

    const triggerSync = async (mode: 'pull' | 'push') => {
      const current = latestRef.current;
      if (cancelled || !current.connect?.sync?.enabled || current.connect.activeRemote) return;
      if (typeof navigator !== 'undefined' && !navigator.onLine) return;
      if (inFlight) {
        if (mode === 'push') pendingPush = true;
        return;
      }
      inFlight = true;
      if (mode === 'pull') lastPullAt = Date.now();
      try {
        const initiatingUserId = current.auth.user?.id ?? null;
        const isCurrent = () =>
          !cancelled
          && latestRef.current.auth.signedIn
          && (latestRef.current.auth.user?.id ?? null) === initiatingUserId
          && Boolean(latestRef.current.connect?.sync?.enabled)
          && !latestRef.current.connect?.activeRemote;
        const clerkToken = await current.auth.getRelayToken(current.connect.clerkJwtTemplate, initiatingUserId ?? undefined).catch(() => null);
        if (!clerkToken || !isCurrent()) return;
        const result = await runSettingsSync({
          api: current.api,
          clerkToken,
          accountId: initiatingUserId ?? undefined,
          mode,
          isCurrent,
        });
        if (!isCurrent()) return;
        if (result.hadInterveningClientEdits || (mode === 'pull' && result.hasPendingLocalChanges)) {
          pendingPush = true;
        }
        if (result.serverChanged || result.action !== 'noop') {
          void current.onChanged();
        }
      } catch {
        // Background sync errors are recorded in sync.lastError on the server.
      } finally {
        inFlight = false;
        if (!cancelled && pendingPush) {
          pendingPush = false;
          void triggerSync('push');
        }
      }
    };

    const schedulePush = () => {
      if (pushTimer.current !== null) window.clearTimeout(pushTimer.current);
      pushTimer.current = window.setTimeout(() => {
        pushTimer.current = null;
        void triggerSync('push');
      }, PUSH_DEBOUNCE_MS);
    };
    schedulePushRef.current = schedulePush;

    // Initial background pull on startup / sign-in.
    void triggerSync('pull');

    // Pull on window focus (throttled).
    const onFocus = () => {
      if (document.visibilityState === 'hidden') return;
      if (Date.now() - lastPullAt < FOCUS_PULL_MIN_INTERVAL_MS) return;
      void triggerSync('pull');
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);

    // Pull (and push any offline local changes) immediately when network connectivity returns.
    const onOnline = () => {
      void triggerSync('pull');
    };
    window.addEventListener('online', onOnline);

    // Push on local client preference/shortcut writes (only for enabled scopes).
    const offStorage = onBrowserStorageWrite(key => {
      const scopes = latestRef.current.connect?.sync?.scopes;
      if (CLIENT_PREFERENCE_SET.has(key) && scopes?.preferences) schedulePush();
      else if (CLIENT_SHORTCUT_SET.has(key) && scopes?.shortcuts) schedulePush();
    });

    // Push on local server preference/memory/skill/statistics writes notified via SSE.
    const onServerDirty = () => {
      const scopes = latestRef.current.connect?.sync?.scopes;
      if (scopes?.preferences || scopes?.quickNotes || scopes?.memory || scopes?.skills || scopes?.statistics) schedulePush();
    };
    window.addEventListener('papilot:settings-sync-dirty', onServerDirty);

    return () => {
      cancelled = true;
      pendingPush = false;
      schedulePushRef.current = null;
      if (pushTimer.current !== null) {
        window.clearTimeout(pushTimer.current);
        pushTimer.current = null;
      }
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('papilot:settings-sync-dirty', onServerDirty);
      offStorage();
    };
  }, [active, auth.user?.id]);

  // Also observe server-side synced writes (preferences, notes, memory, skills, activity)
  // via the polled `connect.syncRevision` counter so HTTP/1 desktop sessions without SSE still sync.
  useEffect(() => {
    if (!active) return;
    if (lastSyncRevision.current === null) {
      lastSyncRevision.current = syncRevision;
      return;
    }
    if (syncRevision > lastSyncRevision.current) {
      lastSyncRevision.current = syncRevision;
      const scopes = latestRef.current.connect?.sync?.scopes;
      if (scopes?.preferences || scopes?.quickNotes || scopes?.memory || scopes?.skills || scopes?.statistics) {
        schedulePushRef.current?.();
      }
    }
  }, [active, syncRevision]);

  return null;
}
