import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeSecureRelayUrl } from './config.ts';
import { readEnvironmentIdentity } from './crypto.ts';
import { ConnectStore, type PersistedConnectLink } from './store.ts';

export type LinkFileProbe =
  | { status: 'absent' }
  | { status: 'readable'; link: PersistedConnectLink }
  | { status: 'corrupt'; reason: string }
  | { status: 'unreadable'; reason: string };

export function probeLinkFile(dataDir: string): LinkFileProbe {
  const filePath = path.join(dataDir, 'connect', 'link.json');
  if (!fs.existsSync(filePath)) return { status: 'absent' };
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { status: 'absent' };
    return { status: 'unreadable', reason: error instanceof Error ? error.message : String(error) };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedConnectLink>;
    if (
      parsed && typeof parsed === 'object' && !Array.isArray(parsed) &&
      typeof parsed.cloudUserId === 'string' && parsed.cloudUserId.trim() &&
      typeof parsed.relayUrl === 'string' && parsed.relayUrl.trim() &&
      typeof parsed.relayIssuer === 'string' && parsed.relayIssuer.trim() &&
      typeof parsed.environmentCredential === 'string' && parsed.environmentCredential.trim() &&
      typeof parsed.cloudMintPublicKey === 'string' && parsed.cloudMintPublicKey.trim() &&
      parsed.endpoint && typeof parsed.endpoint.httpBaseUrl === 'string'
    ) {
      return { status: 'readable', link: parsed as PersistedConnectLink };
    }
    return { status: 'corrupt', reason: 'link.json is missing required fields.' };
  } catch (error) {
    return { status: 'corrupt', reason: error instanceof Error ? error.message : String(error) };
  }
}

export interface PendingRelayUnlinkRecord {
  environmentId: string;
  relayUrl: string;
  cloudUserId: string | null;
  reason: string;
  recordedAt: string;
  manualOnly?: boolean;
}

function normalizeRelayKey(relayUrl: string): string {
  const normalized = normalizeSecureRelayUrl(relayUrl, { allowHttpLocalhost: true });
  return (normalized || relayUrl.trim().replace(/\/+$/, '')).toLowerCase();
}

function pendingKey(environmentId: string, relayUrl: string, cloudUserId: string | null): string {
  return `${environmentId}|${normalizeRelayKey(relayUrl)}|${cloudUserId ?? ''}`;
}

export function pendingUnlinkPath(dataDir: string): string {
  return path.join(dataDir, 'connect', 'pending-unlink.json');
}

function parsePendingRecord(value: unknown): PendingRelayUnlinkRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const parsed = value as Partial<PendingRelayUnlinkRecord>;
  if (typeof parsed.environmentId !== 'string' || !parsed.environmentId || typeof parsed.relayUrl !== 'string' || !parsed.relayUrl) {
    return null;
  }
  return {
    environmentId: parsed.environmentId,
    relayUrl: parsed.relayUrl,
    cloudUserId: typeof parsed.cloudUserId === 'string' && parsed.cloudUserId.trim() ? parsed.cloudUserId.trim() : null,
    reason: typeof parsed.reason === 'string' ? parsed.reason : '',
    recordedAt: typeof parsed.recordedAt === 'string' ? parsed.recordedAt : '',
    ...(parsed.manualOnly === true || parsed.environmentId === 'unknown' ? { manualOnly: true } : {}),
  };
}

export function readPendingUnlinks(dataDir: string): PendingRelayUnlinkRecord[] {
  const filePath = pendingUnlinkPath(dataDir);
  if (!fs.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    const rawList = Array.isArray(parsed) ? parsed : [parsed];
    const dedup = new Map<string, PendingRelayUnlinkRecord>();
    for (const item of rawList) {
      const rec = parsePendingRecord(item);
      if (rec) dedup.set(pendingKey(rec.environmentId, rec.relayUrl, rec.cloudUserId), rec);
    }
    return [...dedup.values()];
  } catch {
    return [];
  }
}

export function writePendingUnlinks(dataDir: string, records: PendingRelayUnlinkRecord[]): void {
  const filePath = pendingUnlinkPath(dataDir);
  if (records.length === 0) {
    fs.rmSync(filePath, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(records, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function upsertPendingUnlink(dataDir: string, record: PendingRelayUnlinkRecord): void {
  const current = readPendingUnlinks(dataDir);
  const key = pendingKey(record.environmentId, record.relayUrl, record.cloudUserId);
  const next = current.filter(item => pendingKey(item.environmentId, item.relayUrl, item.cloudUserId) !== key);
  next.push(record);
  writePendingUnlinks(dataDir, next);
}

export function removePendingUnlink(
  dataDir: string,
  environmentId: string,
  relayUrl: string,
  cloudUserId: string | null,
): void {
  const current = readPendingUnlinks(dataDir);
  if (current.length === 0) return;
  const targetRelay = normalizeRelayKey(relayUrl);
  const next = current.filter(item => {
    if (item.environmentId !== environmentId) return true;
    if (normalizeRelayKey(item.relayUrl) !== targetRelay) return true;
    if (cloudUserId && item.cloudUserId) return item.cloudUserId !== cloudUserId;
    if (!cloudUserId && !item.cloudUserId) return false;
    return true;
  });
  writePendingUnlinks(dataDir, next);
}

/**
 * Preserves any active persisted link as a manual-only cleanup obligation and clears the
 * orphaned link.json BEFORE regenerating a missing or corrupt identity.json.
 * Centralized so both server startup and CLI commands cannot silently orphan a Relay link.
 */
export function preserveOrphanLinkBeforeIdentityRegen(
  dataDir: string,
  options?: { fallbackRelayUrl?: string; recordUnreadableAsPending?: boolean },
): {
  orphaned: boolean;
  identityStatus: 'valid' | 'missing' | 'invalid';
  unreadableLinkReason: string | null;
  clearError: string | null;
} {
  const identity = readEnvironmentIdentity(dataDir);
  if (identity.status === 'valid') {
    return { orphaned: false, identityStatus: 'valid', unreadableLinkReason: null, clearError: null };
  }
  const linkProbe = probeLinkFile(dataDir);
  if (linkProbe.status === 'unreadable') {
    if (options?.recordUnreadableAsPending) {
      upsertPendingUnlink(dataDir, {
        environmentId: 'unknown',
        relayUrl: options.fallbackRelayUrl?.trim() || 'unknown',
        cloudUserId: null,
        reason: `identity.json was ${identity.status} and link.json was unreadable (${linkProbe.reason})`,
        recordedAt: new Date().toISOString(),
        manualOnly: true,
      });
    }
    return { orphaned: false, identityStatus: identity.status, unreadableLinkReason: linkProbe.reason, clearError: null };
  }
  if (linkProbe.status !== 'readable' || linkProbe.link.revoked || !linkProbe.link.relayUrl) {
    return { orphaned: false, identityStatus: identity.status, unreadableLinkReason: null, clearError: null };
  }
  const link = linkProbe.link;
  upsertPendingUnlink(dataDir, {
    environmentId: 'unknown',
    relayUrl: link.relayUrl,
    cloudUserId: link.cloudUserId ?? null,
    reason: `identity.json was ${identity.status} before identity regeneration`,
    recordedAt: new Date().toISOString(),
    manualOnly: true,
  });
  const store = new ConnectStore(dataDir);
  try {
    store.clearLink();
    return { orphaned: true, identityStatus: identity.status, unreadableLinkReason: null, clearError: null };
  } catch (error) {
    return {
      orphaned: true,
      identityStatus: identity.status,
      unreadableLinkReason: null,
      clearError: error instanceof Error ? error.message : String(error),
    };
  }
}
