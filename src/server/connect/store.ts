import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sha256Hex } from './crypto.ts';

export interface RelayManagedEndpoint {
  httpBaseUrl: string;
  wsBaseUrl: string;
  providerKind: 'manual' | 'cloudflare_tunnel' | 't3_relay';
}

export interface RelayManagedEndpointRuntimeConfig {
  providerKind: 'manual' | 'cloudflare_tunnel' | 't3_relay';
  connectorToken: string;
  tunnelId?: string;
  tunnelName?: string;
}

export interface PersistedConnectLink {
  cloudUserId: string;
  relayUrl: string;
  relayIssuer: string;
  environmentCredential: string;
  cloudMintPublicKey: string;
  endpoint: RelayManagedEndpoint;
  endpointRuntime: RelayManagedEndpointRuntimeConfig | null;
  linkedAt: string;
  revoked?: boolean;
}

export interface ConnectBootstrapCredential {
  tokenHash: string;
  proofKeyThumbprint: string;
  cloudUserId: string;
  expiresAtMs: number;
}

export interface ConnectSessionRecord {
  id: string;
  tokenHash: string;
  kind: 'cookie' | 'dpop';
  proofKeyThumbprint: string;
  cloudUserId: string;
  createdAt: string;
  expiresAtMs: number;
  userAgent?: string;
}

export const CONNECT_BOOTSTRAP_TTL_MS = 60 * 1000;
export const CONNECT_SESSION_TTL_MS = 60 * 60 * 1000; // 1 hour, non-renewable (T3 Connect invariant)
const REPLAY_GUARD_TTL_MS = 11 * 60 * 1000; // Strictly > 2 * DPOP_MAX_CLOCK_SKEW_SECONDS (10 min)
const MAX_REPLAY_ENTRIES = 10_000;

export class ConnectStore {
  private readonly linkFilePath: string;
  private linkCache: PersistedConnectLink | null;
  private readonly replayMarkers = new Map<string, number>();
  private readonly bootstrapCredentials = new Map<string, ConnectBootstrapCredential>();
  private readonly sessions = new Map<string, ConnectSessionRecord>();

  constructor(private readonly dataDir: string) {
    this.linkFilePath = path.join(dataDir, 'connect', 'link.json');
    this.linkCache = this.readLinkFromDisk();
  }

  private readLinkFromDisk(): PersistedConnectLink | null {
    if (!fs.existsSync(this.linkFilePath)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.linkFilePath, 'utf8')) as Partial<PersistedConnectLink>;
      if (
        typeof parsed.cloudUserId === 'string' && parsed.cloudUserId.trim() &&
        typeof parsed.relayUrl === 'string' && parsed.relayUrl.trim() &&
        typeof parsed.relayIssuer === 'string' && parsed.relayIssuer.trim() &&
        typeof parsed.environmentCredential === 'string' && parsed.environmentCredential.trim() &&
        typeof parsed.cloudMintPublicKey === 'string' && parsed.cloudMintPublicKey.trim() &&
        parsed.endpoint && typeof parsed.endpoint.httpBaseUrl === 'string'
      ) {
        return parsed as PersistedConnectLink;
      }
      return null;
    } catch {
      return null;
    }
  }

  getLink(): PersistedConnectLink | null {
    return this.linkCache;
  }

  saveLink(link: PersistedConnectLink): void {
    const dir = path.dirname(this.linkFilePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.linkFilePath}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(link, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, this.linkFilePath);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    this.linkCache = link;
  }

  markLinkRevoked(): void {
    if (!this.linkCache) return;
    this.saveLink({ ...this.linkCache, revoked: true });
    this.revokeAllSessions();
  }

  clearLink(): void {
    this.linkCache = null;
    try {
      fs.rmSync(this.linkFilePath, { force: true });
    } catch {
      // Ignore missing file.
    }
    this.revokeAllSessions();
  }

  /** Atomically consumes a set of replay keys; returns false if any key was already seen. */
  consumeReplayKeys(keys: readonly string[], nowMs = Date.now()): boolean {
    this.pruneReplayMarkers(nowMs);
    for (const key of keys) {
      const existing = this.replayMarkers.get(key);
      if (existing !== undefined && existing > nowMs) return false;
    }
    const expiresAt = nowMs + REPLAY_GUARD_TTL_MS;
    for (const key of keys) this.replayMarkers.set(key, expiresAt);
    return true;
  }

  private pruneReplayMarkers(nowMs: number): void {
    if (this.replayMarkers.size < MAX_REPLAY_ENTRIES / 2) return;
    for (const [key, exp] of this.replayMarkers) {
      if (exp <= nowMs) this.replayMarkers.delete(key);
    }
    if (this.replayMarkers.size > MAX_REPLAY_ENTRIES) {
      const overflow = this.replayMarkers.size - MAX_REPLAY_ENTRIES;
      let removed = 0;
      for (const key of this.replayMarkers.keys()) {
        this.replayMarkers.delete(key);
        if (++removed >= overflow) break;
      }
    }
  }

  issueBootstrapCredential(input: {
    proofKeyThumbprint: string;
    cloudUserId: string;
    nowMs?: number;
  }): { credential: string; expiresAt: string; expiresAtSeconds: number } {
    const nowMs = input.nowMs ?? Date.now();
    this.pruneExpiredCredentials(nowMs);
    const credential = `pbc_${randomBytes(32).toString('base64url')}`;
    const expiresAtSeconds = Math.floor((nowMs + CONNECT_BOOTSTRAP_TTL_MS) / 1000);
    const expiresAtMs = expiresAtSeconds * 1000;
    const tokenHash = sha256Hex(credential);
    this.bootstrapCredentials.set(tokenHash, {
      tokenHash,
      proofKeyThumbprint: input.proofKeyThumbprint,
      cloudUserId: input.cloudUserId,
      expiresAtMs,
    });
    return {
      credential,
      expiresAt: new Date(expiresAtMs).toISOString(),
      expiresAtSeconds,
    };
  }

  /** Checks whether a bootstrap credential is valid and matches `proofKeyThumbprint` without consuming it. */
  peekBootstrapCredential(credential: string, proofKeyThumbprint: string, nowMs = Date.now()): ConnectBootstrapCredential | null {
    this.pruneExpiredCredentials(nowMs);
    const tokenHash = sha256Hex(credential);
    const record = this.bootstrapCredentials.get(tokenHash);
    if (!record) return null;
    if (record.expiresAtMs <= nowMs) {
      this.bootstrapCredentials.delete(tokenHash);
      return null;
    }
    if (record.proofKeyThumbprint !== proofKeyThumbprint) return null;
    return record;
  }

  /** Consumes a one-time bootstrap credential only if valid, unexpired, and matching `proofKeyThumbprint`. */
  consumeBootstrapCredential(credential: string, proofKeyThumbprint: string, nowMs = Date.now()): ConnectBootstrapCredential | null {
    const record = this.peekBootstrapCredential(credential, proofKeyThumbprint, nowMs);
    if (!record) return null;
    this.bootstrapCredentials.delete(record.tokenHash);
    return record;
  }

  private pruneExpiredCredentials(nowMs: number): void {
    for (const [hash, record] of this.bootstrapCredentials) {
      if (record.expiresAtMs <= nowMs) this.bootstrapCredentials.delete(hash);
    }
  }

  createSession(input: {
    kind: 'cookie' | 'dpop';
    proofKeyThumbprint: string;
    cloudUserId: string;
    userAgent?: string;
    nowMs?: number;
  }): { token: string; session: ConnectSessionRecord } {
    const nowMs = input.nowMs ?? Date.now();
    this.pruneExpiredSessions(nowMs);
    const token = `pcs_${randomBytes(32).toString('base64url')}`;
    const tokenHash = sha256Hex(token);
    const session: ConnectSessionRecord = {
      id: randomUUID(),
      tokenHash,
      kind: input.kind,
      proofKeyThumbprint: input.proofKeyThumbprint,
      cloudUserId: input.cloudUserId,
      createdAt: new Date(nowMs).toISOString(),
      expiresAtMs: nowMs + CONNECT_SESSION_TTL_MS,
      ...(input.userAgent ? { userAgent: input.userAgent } : {}),
    };
    this.sessions.set(tokenHash, session);
    return { token, session };
  }

  lookupSession(token: string, expectedKind?: 'cookie' | 'dpop', nowMs = Date.now()): ConnectSessionRecord | null {
    const tokenHash = sha256Hex(token);
    const session = this.sessions.get(tokenHash);
    if (!session) return null;
    if (session.expiresAtMs <= nowMs) {
      this.sessions.delete(tokenHash);
      return null;
    }
    if (expectedKind && session.kind !== expectedKind) return null;
    return session;
  }

  revokeSessionByToken(token: string): boolean {
    return this.sessions.delete(sha256Hex(token));
  }

  revokeAllSessions(): number {
    const count = this.sessions.size;
    this.sessions.clear();
    this.bootstrapCredentials.clear();
    return count;
  }

  activeSessionCount(nowMs = Date.now()): number {
    this.pruneExpiredSessions(nowMs);
    return this.sessions.size;
  }

  private pruneExpiredSessions(nowMs: number): void {
    for (const [hash, session] of this.sessions) {
      if (session.expiresAtMs <= nowMs) this.sessions.delete(hash);
    }
  }
}
