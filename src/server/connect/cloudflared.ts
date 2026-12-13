import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { findExecutables, killTree, spawnCommand, spawnSyncCommand } from '../../../bin/agent-paths.mjs';
import {
  CLOUDFLARED_RELEASE_ASSETS,
  CLOUDFLARED_VERSION,
  cloudflaredBinaryName,
  installCloudflaredToPath,
} from '../../../bin/cloudflared-assets.mjs';
import type { RelayManagedEndpointRuntimeConfig } from './store.ts';

export { CLOUDFLARED_VERSION };

export type CloudflaredBinaryStatus =
  | { available: true; executablePath: string; source: 'override' | 'managed' | 'bundled' | 'path'; version: string | null }
  | { available: false; supported: boolean; reason: string };

export interface TunnelRuntimeStatus {
  state: 'disabled' | 'missing' | 'starting' | 'connected' | 'error';
  pid: number | null;
  protocol: string | null;
  readyConnections: number;
  tunnelId: string | null;
  tunnelName: string | null;
  error: string | null;
  cloudflared: CloudflaredBinaryStatus;
}

export interface TunnelSupervisor {
  applyConfig(config: RelayManagedEndpointRuntimeConfig | null): Promise<TunnelRuntimeStatus>;
  status(): TunnelRuntimeStatus;
  installBinary(): Promise<CloudflaredBinaryStatus>;
  close(): Promise<void>;
}

const VERSION_PATTERN = /\b(\d{4}\.\d{1,2}\.\d+)\b/;
const PROTOCOL_PATTERN = /\bprotocol=(quic|http2)\b/i;

function inspectBinary(executablePath: string, env: NodeJS.ProcessEnv = process.env): { usable: true; version: string | null } | { usable: false; reason: string } {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(executablePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return { usable: false, reason: code === 'ENOENT' ? 'does not exist' : (error instanceof Error ? error.message : String(error)) };
  }
  if (!stat.isFile()) {
    return { usable: false, reason: 'is not a regular file' };
  }
  if (process.platform !== 'win32') {
    try {
      fs.accessSync(executablePath, fs.constants.X_OK);
    } catch {
      return { usable: false, reason: 'is not executable' };
    }
  }
  try {
    const out = spawnSyncCommand(executablePath, ['--version'], { encoding: 'utf8', timeout: 5000, windowsHide: true, env });
    if (out.error) {
      return { usable: false, reason: out.error.message };
    }
    if (out.status !== 0) {
      return { usable: false, reason: `exited with status ${out.status ?? out.signal ?? 'unknown'}` };
    }
    const text = `${out.stdout || ''} ${out.stderr || ''}`;
    return { usable: true, version: VERSION_PATTERN.exec(text)?.[1] ?? null };
  } catch (error) {
    return { usable: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

function canonicalBinaryKey(filePath: string): string {
  let resolved = path.resolve(filePath);
  try {
    resolved = fs.realpathSync(filePath);
  } catch {
    // Keep resolved path when realpath fails.
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function resolveCloudflaredBinary(dataDir: string, env: NodeJS.ProcessEnv = process.env): CloudflaredBinaryStatus {
  const override = env.PAPILOT_CLOUDFLARED_PATH?.trim();
  if (override) {
    const check = inspectBinary(override, env);
    if (check.usable) {
      return { available: true, executablePath: override, source: 'override', version: check.version };
    }
    return {
      available: false,
      supported: false,
      reason: check.reason === 'does not exist'
        ? `PAPILOT_CLOUDFLARED_PATH does not exist: ${override}`
        : `PAPILOT_CLOUDFLARED_PATH is not usable (${check.reason}): ${override}`,
    };
  }
  const rejected = new Set<string>();
  const managedPath = path.join(dataDir, 'connect', 'bin', cloudflaredBinaryName());
  const managedCheck = inspectBinary(managedPath, env);
  if (managedCheck.usable) {
    return { available: true, executablePath: managedPath, source: 'managed', version: managedCheck.version };
  }
  rejected.add(canonicalBinaryKey(managedPath));

  const bundled = env.PAPILOT_BUNDLED_CLOUDFLARED_PATH?.trim();
  if (bundled) {
    const bundledCheck = inspectBinary(bundled, env);
    if (bundledCheck.usable) {
      return { available: true, executablePath: bundled, source: 'bundled', version: bundledCheck.version };
    }
    rejected.add(canonicalBinaryKey(bundled));
  }

  for (const candidate of findExecutables('cloudflared', env)) {
    const key = canonicalBinaryKey(candidate);
    if (rejected.has(key)) continue;
    const pathCheck = inspectBinary(candidate, env);
    if (pathCheck.usable) {
      return { available: true, executablePath: candidate, source: 'path', version: pathCheck.version };
    }
    rejected.add(key);
  }
  const key = `${process.platform}-${process.arch}`;
  const supported = Boolean(CLOUDFLARED_RELEASE_ASSETS[key]);
  return {
    available: false,
    supported,
    reason: supported ? 'cloudflared is not installed yet.' : `cloudflared is not available for ${key}.`,
  };
}

export async function installCloudflaredBinary(
  dataDir: string,
  fetcher: typeof fetch = fetch,
  env: NodeJS.ProcessEnv = process.env,
  options?: { timeoutMs?: number; maxBytes?: number },
): Promise<CloudflaredBinaryStatus> {
  const targetPath = path.join(dataDir, 'connect', 'bin', cloudflaredBinaryName());
  try {
    await installCloudflaredToPath({
      targetPath,
      dirMode: 0o700,
      fetcher,
      env,
      timeoutMs: options?.timeoutMs,
      maxBytes: options?.maxBytes,
    });
  } catch (error) {
    const code = (error as { code?: string; status?: number } | null)?.code;
    if (code === 'CLOUDFLARED_CHECKSUM_MISMATCH') {
      throw new Error('Downloaded cloudflared checksum did not match the pinned release.');
    }
    if (code === 'CLOUDFLARED_ARCHIVE_MISSING_BINARY') {
      throw new Error('Extracted cloudflared archive did not contain the binary.');
    }
    if (code === 'CLOUDFLARED_DOWNLOAD_TIMEOUT') {
      throw new Error('Downloading cloudflared timed out. Check your connection or proxy settings and try again.');
    }
    if (code === 'CLOUDFLARED_INVALID_REDIRECT' || code === 'CLOUDFLARED_INSECURE_REDIRECT' || code === 'CLOUDFLARED_TOO_MANY_REDIRECTS') {
      throw new Error('Could not download cloudflared: invalid download redirect.');
    }
    if (code === 'CLOUDFLARED_TOO_LARGE') {
      throw new Error('Downloaded cloudflared binary exceeded the maximum allowed size.');
    }
    throw error;
  }
  return resolveCloudflaredBinary(dataDir, env);
}

function isRejectedTunnelOutput(line: string): boolean {
  return (
    /\bRegister tunnel error from server side\b/i.test(line) &&
    /error="(?:Unauthorized:[^"]*|Failed to get tunnel|Tunnel not found|Record for tunnel not found|Invalid tunnel secret)"/i.test(line)
  );
}

function isQuicRegistrationFailure(line: string): boolean {
  return (
    (line.includes('initial tunnel connection failed') &&
      /context deadline exceeded|rpc: connection closed/i.test(line)) ||
    /\btimeout: (?:no recent network activity|handshake did not complete in time)\b/i.test(line) ||
    /\bFailed to dial a quic connection\b/i.test(line)
  );
}

const QUIC_STARTUP_FALLBACK_MS = 12_000;

export class CloudflaredSupervisor implements TunnelSupervisor {
  private child: ChildProcess | null = null;
  private config: RelayManagedEndpointRuntimeConfig | null = null;
  private configKey = '';
  private state: TunnelRuntimeStatus['state'] = 'disabled';
  private protocol: string | null = null;
  private readyConnections = 0;
  private lastError: string | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private quicFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  private restartDelayMs = 1500;
  private quicFailures = 0;
  private useHttp2Fallback = false;
  private rejectedRegistrations = 0;
  private closed = false;
  private onRecoveryNeeded?: (config: RelayManagedEndpointRuntimeConfig) => void;
  private readonly env?: Record<string, string | undefined>;
  private cachedBinary: { value: CloudflaredBinaryStatus; at: number } | null = null;
  private lifecycleQueue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly dataDir: string,
    options?: {
      env?: Record<string, string | undefined>;
      onRecoveryNeeded?: (config: RelayManagedEndpointRuntimeConfig) => void;
    },
  ) {
    this.env = options?.env;
    this.onRecoveryNeeded = options?.onRecoveryNeeded;
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const next = this.lifecycleQueue.then(work, work);
    this.lifecycleQueue = next.catch(() => undefined);
    return next;
  }

  private getBinaryStatus(forceRefresh = false): CloudflaredBinaryStatus {
    const now = Date.now();
    if (!forceRefresh && this.cachedBinary && now - this.cachedBinary.at < 30_000) {
      return this.cachedBinary.value;
    }
    const value = resolveCloudflaredBinary(this.dataDir, this.env ?? process.env);
    this.cachedBinary = { value, at: now };
    return value;
  }

  private clearRestartTimer(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.quicFallbackTimer) {
      clearTimeout(this.quicFallbackTimer);
      this.quicFallbackTimer = null;
    }
  }

  private switchToHttp2Now(): void {
    if (this.closed || !this.config || this.useHttp2Fallback || process.env.TUNNEL_TRANSPORT_PROTOCOL) return;
    this.useHttp2Fallback = true;
    this.quicFailures = 0;
    void this.enqueue(async () => {
      await this.stopChild();
      if (!this.closed && this.config) this.spawnConnector();
    });
  }

  private async stopChild(): Promise<void> {
    this.clearRestartTimer();
    const child = this.child;
    this.child = null;
    this.readyConnections = 0;
    this.protocol = null;
    if (!child || child.exitCode !== null) return;
    await new Promise<void>(resolve => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const killer = setTimeout(() => {
        try {
          if (child.pid) killTree(child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch { /* ignore */ }
        done();
      }, 4000);
      killer.unref();
      child.once('exit', () => {
        clearTimeout(killer);
        done();
      });
      try {
        if (child.pid) killTree(child.pid, 'SIGTERM');
        else child.kill('SIGTERM');
      } catch {
        clearTimeout(killer);
        done();
      }
    });
  }

  async applyConfig(config: RelayManagedEndpointRuntimeConfig | null): Promise<TunnelRuntimeStatus> {
    return this.enqueue(async () => {
      if (this.closed) return this.status();
      if (!config || config.providerKind !== 'cloudflare_tunnel') {
        this.config = null;
        this.configKey = '';
        this.state = 'disabled';
        this.lastError = null;
        await this.stopChild();
        return this.status();
      }
      const nextKey = JSON.stringify({
        providerKind: config.providerKind,
        connectorToken: config.connectorToken,
        tunnelId: config.tunnelId ?? null,
        tunnelName: config.tunnelName ?? null,
      });
      if (nextKey === this.configKey && this.child && this.child.exitCode === null) {
        return this.status();
      }
      this.config = config;
      this.configKey = nextKey;
      this.restartDelayMs = 1500;
      this.rejectedRegistrations = 0;
      await this.stopChild();
      this.spawnConnector();
      return this.status();
    });
  }

  private spawnConnector(): void {
    this.clearRestartTimer();
    if (this.closed || !this.config) return;
    const binary = this.getBinaryStatus(true);
    if (!binary.available) {
      this.state = 'missing';
      this.lastError = binary.reason;
      return;
    }
    const config = this.config;
    const args = [
      'tunnel',
      '--no-autoupdate',
      '--loglevel', 'info',
      '--output', 'default',
      '--metrics', '127.0.0.1:0',
      ...(this.useHttp2Fallback && !process.env.TUNNEL_TRANSPORT_PROTOCOL ? ['--protocol', 'http2'] : []),
      'run',
    ];
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(process.env.TUNNEL_POST_QUANTUM?.trim() ? {} : { TUNNEL_POST_QUANTUM: 'true' }),
      TUNNEL_TOKEN: config.connectorToken,
    };
    this.state = 'starting';
    this.lastError = null;
    this.readyConnections = 0;
    this.protocol = null;

    let child: ChildProcess;
    try {
      child = spawnCommand(binary.executablePath, args, {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      this.state = 'error';
      this.lastError = error instanceof Error ? error.message : String(error);
      return;
    }
    this.child = child;
    const startedAt = Date.now();
    if (!this.useHttp2Fallback && !process.env.TUNNEL_TRANSPORT_PROTOCOL) {
      this.quicFallbackTimer = setTimeout(() => {
        this.quicFallbackTimer = null;
        if (this.child === child && this.readyConnections === 0) {
          this.switchToHttp2Now();
        }
      }, QUIC_STARTUP_FALLBACK_MS);
      this.quicFallbackTimer.unref();
    }
    const createLineHandler = () => {
      let remainder = '';
      return (chunk: Buffer) => {
        if (this.child !== child) return;
        const text = remainder + chunk.toString('utf8');
        const lines = text.split(/\r?\n/);
        remainder = lines.pop() ?? '';
        for (const raw of lines) {
          const line = raw.trim();
          if (!line) continue;
          if (/\bRegistered tunnel connection\b/i.test(line)) {
            if (this.quicFallbackTimer) {
              clearTimeout(this.quicFallbackTimer);
              this.quicFallbackTimer = null;
            }
            this.readyConnections += 1;
            this.rejectedRegistrations = 0;
            this.quicFailures = 0;
            const proto = PROTOCOL_PATTERN.exec(line)?.[1]?.toLowerCase() ?? null;
            if (proto) this.protocol = proto;
            this.state = 'connected';
            this.lastError = null;
          } else if (/\bUnregistered tunnel connection\b/i.test(line)) {
            this.readyConnections = Math.max(0, this.readyConnections - 1);
            if (this.readyConnections === 0 && this.state === 'connected') this.state = 'starting';
          } else if (isRejectedTunnelOutput(line)) {
            this.rejectedRegistrations += 1;
            this.lastError = 'Cloudflare rejected the tunnel token; requesting recovery.';
            if (this.rejectedRegistrations >= 4 && this.config) {
              this.rejectedRegistrations = 0;
              this.onRecoveryNeeded?.(this.config);
            }
          } else if (isQuicRegistrationFailure(line)) {
            this.quicFailures += 1;
            if (this.quicFailures >= 2 && !this.useHttp2Fallback) {
              this.switchToHttp2Now();
            }
          }
        }
      };
    };
    child.stdout?.on('data', createLineHandler());
    child.stderr?.on('data', createLineHandler());
    child.on('error', error => {
      if (this.child !== child) return;
      this.clearRestartTimer();
      this.child = null;
      this.state = 'error';
      this.lastError = error.message;
    });
    child.on('exit', (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      this.readyConnections = 0;
      if (this.closed || !this.config) return;
      const uptime = Date.now() - startedAt;
      if (uptime > 30_000) this.restartDelayMs = 1500;
      this.state = 'error';
      this.lastError = `cloudflared exited (${signal || (code ?? 'unknown')}). Reconnecting…`;
      const delay = this.restartDelayMs;
      this.restartDelayMs = Math.min(this.restartDelayMs * 2, 60_000);
      this.clearRestartTimer();
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        void this.enqueue(async () => {
          if (!this.closed && this.config && !this.child) this.spawnConnector();
        });
      }, delay);
      this.restartTimer.unref();
    });
  }

  status(): TunnelRuntimeStatus {
    return {
      state: this.state,
      pid: this.child?.pid ?? null,
      protocol: this.protocol,
      readyConnections: this.readyConnections,
      tunnelId: this.config?.tunnelId ?? null,
      tunnelName: this.config?.tunnelName ?? null,
      error: this.lastError,
      cloudflared: this.getBinaryStatus(false),
    };
  }

  async installBinary(): Promise<CloudflaredBinaryStatus> {
    const installed = await installCloudflaredBinary(this.dataDir, fetch, this.env);
    await this.enqueue(async () => {
      this.cachedBinary = { value: installed, at: Date.now() };
      if (!this.closed && installed.available && this.config && (!this.child || this.child.exitCode !== null)) {
        this.spawnConnector();
      }
    });
    return installed;
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.enqueue(async () => {
      await this.stopChild();
    });
  }
}
