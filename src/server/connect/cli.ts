import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  connectConfigPath,
  normalizeSecureRelayUrl,
  readPersistedConnectConfig,
  resolveConnectConfigForCli,
  writePersistedConnectConfig,
  type PersistedConnectConfig,
} from './config.ts';
import {
  installCloudflaredBinary,
  resolveCloudflaredBinary,
  type CloudflaredBinaryStatus,
  type TunnelRuntimeStatus,
  type TunnelSupervisor,
} from './cloudflared.ts';
import { readEnvironmentIdentity } from './crypto.ts';
import { acquireConnectOwnershipLock } from './lock.ts';
import { ConnectOAuthManager } from './oauth.ts';
import { ConnectService } from './service.ts';
import { ConnectStore, type RelayManagedEndpointRuntimeConfig } from './store.ts';

export const CONNECT_CLI_USAGE = `Usage: papilot connect <command> [options]

Commands:
  login    Sign in via browser device flow and link this computer for remote access
  status   Show Papilot Connect account, tunnel, and cloudflared status
  link     Link (or re-link) this computer using the saved Connect sign-in
  unlink   Unlink this computer and revoke remote sessions
  logout   Unlink this computer and sign out of Papilot Connect

Options:
  --label <name>           Set the computer label shown in Papilot Connect (login, link)
  --no-link                Sign in only without linking this computer yet (login)
  --no-install-cloudflared Skip downloading cloudflared automatically (login, link)
  --json                   Output status as JSON (status)
  --port <number>          Local Papilot port (PAPILOT_PORT, default 7274)
  --data <folder>          Papilot data folder (PAPILOT_DATA, default ~/.papilot)
  --help, -h               Show this help`;

export interface ConnectCliDeps {
  root?: string;
  dataDir?: string;
  port?: number;
  version?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  fetcher?: typeof fetch;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<boolean | void>;
  resolveCloudflared?: (dataDir: string, env?: NodeJS.ProcessEnv) => CloudflaredBinaryStatus;
  installCloudflared?: (dataDir: string, fetcher?: typeof fetch, env?: NodeJS.ProcessEnv) => Promise<CloudflaredBinaryStatus>;
  checkServerRunning?: (port: number) => Promise<boolean>;
  tunnel?: TunnelSupervisor;
  allowHttpLocalhost?: boolean;
  signal?: AbortSignal;
}

interface PendingRelayUnlinkRecord {
  environmentId: string;
  relayUrl: string;
  cloudUserId: string | null;
  reason: string;
  recordedAt: string;
  manualOnly?: boolean;
}

interface DetectedRunningServer {
  running: boolean;
  sameDataDir: boolean;
  port: number;
  pid: number | null;
}

class DryRunTunnelSupervisor implements TunnelSupervisor {
  private runtimeConfig: RelayManagedEndpointRuntimeConfig | null = null;

  constructor(
    private readonly dataDir: string,
    private readonly env: Record<string, string | undefined>,
    private readonly resolveBinary: (dataDir: string, env?: NodeJS.ProcessEnv) => CloudflaredBinaryStatus,
    private readonly installBinaryFn: (dataDir: string, fetcher?: typeof fetch, env?: NodeJS.ProcessEnv) => Promise<CloudflaredBinaryStatus>,
    private readonly fetcher: typeof fetch,
  ) {}

  async applyConfig(config: RelayManagedEndpointRuntimeConfig | null): Promise<TunnelRuntimeStatus> {
    this.runtimeConfig = config;
    return this.status();
  }

  status(): TunnelRuntimeStatus {
    const cloudflared = this.resolveBinary(this.dataDir, this.env);
    return {
      state: this.runtimeConfig ? (cloudflared.available ? 'disabled' : 'missing') : 'disabled',
      pid: null,
      protocol: null,
      readyConnections: 0,
      tunnelId: this.runtimeConfig?.tunnelId ?? null,
      tunnelName: this.runtimeConfig?.tunnelName ?? null,
      error: null,
      cloudflared,
    };
  }

  installBinary(): Promise<CloudflaredBinaryStatus> {
    return this.installBinaryFn(this.dataDir, this.fetcher, this.env);
  }

  async close(): Promise<void> {}
}

function defaultRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
}

function readPackageVersion(root: string): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

async function isPapilotHealthOk(port: number, fetcher: typeof fetch): Promise<boolean> {
  try {
    const res = await fetcher(`http://127.0.0.1:${port}/api/health`, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return false;
    const health = (await res.json().catch(() => null)) as { ok?: unknown; name?: unknown } | null;
    return health?.ok === true && health?.name === 'Papilot';
  } catch {
    return false;
  }
}

async function readLiveEnvironmentId(port: number, fetcher: typeof fetch): Promise<string | null> {
  try {
    const res = await fetcher(`http://127.0.0.1:${port}/api/connect/status`, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as { environmentId?: unknown } | null;
    return typeof data?.environmentId === 'string' && data.environmentId.trim() ? data.environmentId.trim() : null;
  } catch {
    return null;
  }
}

async function detectRunningServer(options: {
  dataDir: string;
  port: number;
  expectedEnvironmentId: string | null;
  fetcher: typeof fetch;
  overrideCheck?: (port: number) => Promise<boolean>;
}): Promise<DetectedRunningServer> {
  const { dataDir, port, expectedEnvironmentId, fetcher, overrideCheck } = options;
  if (overrideCheck) {
    const running = await overrideCheck(port);
    return { running, sameDataDir: running, port, pid: null };
  }
  // 1. Check <dataDir>/server.json written by the running server for this exact data directory.
  //    If the recorded PID is alive and ownership cannot be ruled out (even if /api/health times
  //    out under heavy load), treat the matching server as live to prevent split-brain mutations.
  const runtimePath = path.join(dataDir, 'server.json');
  if (fs.existsSync(runtimePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(runtimePath, 'utf8')) as {
        pid?: unknown;
        port?: unknown;
        environmentId?: unknown;
      };
      const pid = typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : null;
      const runtimePort = typeof parsed.port === 'number' && Number.isInteger(parsed.port) && parsed.port >= 1 && parsed.port <= 65535
        ? parsed.port
        : port;
      const runtimeEnvId = typeof parsed.environmentId === 'string' && parsed.environmentId.trim()
        ? parsed.environmentId.trim()
        : null;
      if (pid && isPidAlive(pid)) {
        const envMatchesOrUnknown = !expectedEnvironmentId || !runtimeEnvId || runtimeEnvId === expectedEnvironmentId;
        if (envMatchesOrUnknown) {
          return { running: true, sameDataDir: true, port: runtimePort, pid };
        }
      }
    } catch {
      // Ignore corrupt or stale server.json.
    }
  }
  // 2. Fall back to probing the configured port directly.
  const healthy = await isPapilotHealthOk(port, fetcher);
  if (!healthy) {
    return { running: false, sameDataDir: false, port, pid: null };
  }
  const liveEnvId = await readLiveEnvironmentId(port, fetcher);
  return {
    running: true,
    sameDataDir: Boolean(expectedEnvironmentId && liveEnvId && liveEnvId === expectedEnvironmentId),
    port,
    pid: null,
  };
}

function pendingUnlinkPath(dataDir: string): string {
  return path.join(dataDir, 'connect', 'pending-unlink.json');
}

function pendingKey(environmentId: string, cloudUserId: string | null): string {
  return `${environmentId}:${cloudUserId ?? ''}`;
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

function readPendingUnlinks(dataDir: string): PendingRelayUnlinkRecord[] {
  const filePath = pendingUnlinkPath(dataDir);
  if (!fs.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    const rawList = Array.isArray(parsed) ? parsed : [parsed];
    const dedup = new Map<string, PendingRelayUnlinkRecord>();
    for (const item of rawList) {
      const rec = parsePendingRecord(item);
      if (rec) dedup.set(pendingKey(rec.environmentId, rec.cloudUserId), rec);
    }
    return [...dedup.values()];
  } catch {
    return [];
  }
}

function writePendingUnlinks(dataDir: string, records: PendingRelayUnlinkRecord[]): void {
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

function upsertPendingUnlink(dataDir: string, record: PendingRelayUnlinkRecord): void {
  const current = readPendingUnlinks(dataDir);
  const key = pendingKey(record.environmentId, record.cloudUserId);
  const next = current.filter(item => pendingKey(item.environmentId, item.cloudUserId) !== key);
  next.push(record);
  writePendingUnlinks(dataDir, next);
}

function removePendingUnlink(dataDir: string, environmentId: string, cloudUserId: string | null): void {
  const current = readPendingUnlinks(dataDir);
  if (current.length === 0) return;
  const next = current.filter(item => {
    if (item.environmentId !== environmentId) return true;
    if (cloudUserId && item.cloudUserId) return item.cloudUserId !== cloudUserId;
    if (!cloudUserId && !item.cloudUserId) return false;
    return true;
  });
  writePendingUnlinks(dataDir, next);
}

async function deleteRelayLinkDirect(options: {
  relayUrl: string;
  environmentId: string;
  token: string;
  fetcher: typeof fetch;
  allowHttpLocalhost?: boolean;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const relayBase = normalizeSecureRelayUrl(options.relayUrl, { allowHttpLocalhost: options.allowHttpLocalhost });
  if (!relayBase) return { ok: false, reason: 'Invalid Relay URL.' };
  try {
    const res = await options.fetcher(`${relayBase}/v1/client/environment-links/${encodeURIComponent(options.environmentId)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${options.token}` },
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok || res.status === 404) return { ok: true };
    return { ok: false, reason: `HTTP ${res.status}` };
  } catch (error) {
    return { ok: false, reason: formatError(error) };
  }
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface ParsedSubcommandArgs {
  label?: string;
  port?: number;
  dataDir?: string;
  noLink: boolean;
  noInstallCloudflared: boolean;
  json: boolean;
  help: boolean;
  error?: string;
}

function readOptionValue(rawArgs: string[], index: number, flag: string): { value: string | null; nextIndex: number } {
  const arg = rawArgs[index]!;
  if (arg === flag) {
    const next = rawArgs[index + 1];
    if (!next || next.startsWith('--') || next === '-h' || next === '-v') {
      return { value: null, nextIndex: index };
    }
    return { value: next, nextIndex: index + 1 };
  }
  return { value: arg.slice(flag.length + 1), nextIndex: index };
}

function parseSubcommandArgs(command: string, rawArgs: string[]): ParsedSubcommandArgs {
  const result: ParsedSubcommandArgs = {
    noLink: false,
    noInstallCloudflared: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i]!;
    if (arg === '--help' || arg === '-h') {
      result.help = true;
      return result;
    }
    if (arg === '--port' || arg.startsWith('--port=')) {
      const opt = readOptionValue(rawArgs, i, '--port');
      i = opt.nextIndex;
      const port = Number(opt.value);
      if (!opt.value || !Number.isInteger(port) || port < 1 || port > 65535) {
        result.error = '--port needs a number from 1 to 65535.';
        return result;
      }
      result.port = port;
      continue;
    }
    if (arg === '--data' || arg.startsWith('--data=')) {
      const opt = readOptionValue(rawArgs, i, '--data');
      i = opt.nextIndex;
      if (!opt.value || !opt.value.trim()) {
        result.error = '--data requires a folder path.';
        return result;
      }
      result.dataDir = path.resolve(opt.value);
      continue;
    }
    if ((command === 'login' || command === 'link') && (arg === '--label' || arg.startsWith('--label='))) {
      const opt = readOptionValue(rawArgs, i, '--label');
      i = opt.nextIndex;
      const trimmed = (opt.value || '').trim().slice(0, 64);
      if (!trimmed) {
        result.error = '--label requires a non-empty computer name.';
        return result;
      }
      result.label = trimmed;
      continue;
    }
    if (command === 'login' && arg === '--no-link') {
      result.noLink = true;
      continue;
    }
    if ((command === 'login' || command === 'link') && arg === '--no-install-cloudflared') {
      result.noInstallCloudflared = true;
      continue;
    }
    if (command === 'status' && arg === '--json') {
      result.json = true;
      continue;
    }
    result.error = `Unknown option for "papilot connect ${command}": ${arg}`;
    return result;
  }
  return result;
}

function persistConnectOptIn(
  dataDir: string,
  config: {
    clerkPublishableKey: string;
    relayUrl: string;
    clerkJwtTemplate: string;
    clerkOAuthClientId: string;
    hostedAppUrl: string;
  },
  label?: string,
): void {
  const existing = readPersistedConnectConfig(dataDir);
  const nextLabel = label || existing?.label;
  const next: PersistedConnectConfig = {
    enabled: true,
    ...(nextLabel ? { label: nextLabel } : {}),
    ...(config.clerkPublishableKey ? { clerkPublishableKey: config.clerkPublishableKey } : {}),
    ...(config.relayUrl ? { relayUrl: config.relayUrl } : {}),
    ...(config.clerkJwtTemplate ? { clerkJwtTemplate: config.clerkJwtTemplate } : {}),
    ...(config.clerkOAuthClientId ? { clerkOAuthClientId: config.clerkOAuthClientId } : {}),
    ...(config.hostedAppUrl ? { hostedAppUrl: config.hostedAppUrl } : {}),
  };
  writePersistedConnectConfig(dataDir, next);
}

function disablePersistedConnectOptIn(dataDir: string): { ok: true } | { ok: false; reason: string } {
  const filePath = connectConfigPath(dataDir);
  if (!fs.existsSync(filePath)) return { ok: true };
  try {
    // Read directly rather than swallowing EACCES/IO errors so unreadable opt-in configs fail loudly.
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, reason: 'Saved Papilot Connect configuration is invalid.' };
    }
    if (parsed.enabled !== true) return { ok: true };
    const existing = readPersistedConnectConfig(dataDir) ?? {};
    writePersistedConnectConfig(dataDir, {
      ...existing,
      enabled: false,
    });
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: formatError(error) };
  }
}

class ServerRunningConflictError extends Error {
  constructor(readonly server: DetectedRunningServer) {
    super();
  }
}

function printPostLinkHints(options: {
  stdout: (line: string) => void;
  platform: NodeJS.Platform;
}): void {
  const { stdout, platform } = options;
  stdout('');
  stdout('Next steps:');
  stdout('  Run in foreground:  papilot --headless');
  if (platform === 'darwin' || platform === 'linux') {
    stdout('  Run in background:  papilot service install');
  }
}

async function ensureCloudflared(options: {
  dataDir: string;
  env: Record<string, string | undefined>;
  fetcher: typeof fetch;
  noInstall: boolean;
  resolveBinary: (dataDir: string, env?: NodeJS.ProcessEnv) => CloudflaredBinaryStatus;
  installBinary: (dataDir: string, fetcher?: typeof fetch, env?: NodeJS.ProcessEnv) => Promise<CloudflaredBinaryStatus>;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}): Promise<CloudflaredBinaryStatus> {
  const current = options.resolveBinary(options.dataDir, options.env);
  if (current.available || options.noInstall) return current;
  if (!current.supported) {
    options.stderr(`Warning: ${current.reason}`);
    return current;
  }
  options.stdout('Downloading cloudflared for managed remote tunnels...');
  try {
    const installed = await options.installBinary(options.dataDir, options.fetcher, options.env);
    if (installed.available) {
      options.stdout(`Installed cloudflared${installed.version ? ` ${installed.version}` : ''} at ${installed.executablePath}`);
    }
    return installed;
  } catch (error) {
    options.stderr(`Warning: Could not download cloudflared automatically: ${formatError(error)}`);
    options.stderr('You can install cloudflared manually or set PAPILOT_CLOUDFLARED_PATH before starting Papilot.');
    return current;
  }
}

export async function runConnectCli(args: string[], deps: ConnectCliDeps = {}): Promise<number> {
  const stdout = deps.stdout ?? ((line: string) => console.log(line));
  const stderr = deps.stderr ?? ((line: string) => console.error(line));
  const root = deps.root ?? defaultRoot();
  const baseEnv = deps.env ?? process.env;
  const dataDir = deps.dataDir ?? baseEnv.PAPILOT_DATA ?? path.join(os.homedir(), '.papilot');
  const parsedPort = Number(deps.port ?? baseEnv.PAPILOT_PORT ?? 7274);
  const port = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : 7274;
  const version = deps.version ?? readPackageVersion(root);
  const platform = deps.platform ?? process.platform;
  const fetcher = deps.fetcher ?? fetch;
  const sleep = deps.sleep ?? defaultSleep;
  const resolveBinary = deps.resolveCloudflared ?? resolveCloudflaredBinary;
  const installBinary = deps.installCloudflared ?? installCloudflaredBinary;

  const subcommand = args[0] || '';
  if (!subcommand || subcommand === '--help' || subcommand === '-h' || subcommand === 'help') {
    stdout(CONNECT_CLI_USAGE);
    return 0;
  }
  if (!['login', 'status', 'link', 'unlink', 'logout'].includes(subcommand)) {
    stderr(`Unknown connect command: ${subcommand}\n`);
    stdout(CONNECT_CLI_USAGE);
    return 1;
  }

  const parsed = parseSubcommandArgs(subcommand, args.slice(1));
  if (parsed.help) {
    stdout(CONNECT_CLI_USAGE);
    return 0;
  }
  if (parsed.error) {
    stderr(parsed.error);
    return 1;
  }

  const effectiveDataDir = parsed.dataDir ?? dataDir;
  const effectivePort = parsed.port ?? port;

  const allowDefaultProd = subcommand !== 'status';
  const { env: resolvedEnv, config } = resolveConnectConfigForCli(root, effectiveDataDir, baseEnv, {
    allowDefaultProd,
    allowHttpLocalhost: deps.allowHttpLocalhost,
  });
  const explicitLabel = parsed.label || baseEnv.PAPILOT_CONNECT_LABEL?.trim().slice(0, 64) || undefined;
  const effectiveLabel = (explicitLabel || resolvedEnv.PAPILOT_CONNECT_LABEL || os.hostname() || 'Papilot').trim().slice(0, 64) || 'Papilot';

  // Strictly read-only status path: never constructs ConnectService or creates/regenerates identity.json.
  if (subcommand === 'status') {
    const identityProbe = readEnvironmentIdentity(effectiveDataDir);
    const environmentId = identityProbe.status === 'valid' ? identityProbe.identity.environmentId : null;
    const store = new ConnectStore(effectiveDataDir);
    const oauth = new ConnectOAuthManager(effectiveDataDir, config, fetcher);
    const link = store.getLink();
    const session = oauth.getSession();
    const cloudflared = resolveBinary(effectiveDataDir, resolvedEnv);
    const pendingUnlinks = readPendingUnlinks(effectiveDataDir);
    const persistedConfigExists = fs.existsSync(connectConfigPath(effectiveDataDir));
    const liveServer = await detectRunningServer({
      dataDir: effectiveDataDir,
      port: effectivePort,
      expectedEnvironmentId: environmentId,
      fetcher,
      overrideCheck: deps.checkServerRunning,
    });
    const linked = Boolean(link && !link.revoked);
    const linkRevoked = Boolean(link?.revoked);
    const tunnelUrl = linked && link?.endpoint?.httpBaseUrl ? link.endpoint.httpBaseUrl : null;
    const relayUrl = link?.relayUrl || config.relayUrl || null;
    const payload = {
      enabled: config.enabled,
      configPersisted: persistedConfigExists,
      relayUrl,
      environmentId,
      identityStatus: identityProbe.status,
      label: effectiveLabel,
      signedIn: session.signedIn,
      account: session.user ? {
        id: session.user.id,
        name: session.user.name,
        email: session.user.email,
      } : null,
      linked,
      linkRevoked,
      linkedAt: link?.linkedAt ?? null,
      tunnelUrl,
      pendingRelayUnlink: pendingUnlinks[0] ?? null,
      pendingRelayUnlinks: pendingUnlinks,
      cloudflared,
      localServer: {
        port: liveServer.port,
        running: liveServer.running,
        sameDataDir: liveServer.sameDataDir,
      },
    };
    if (parsed.json) {
      stdout(JSON.stringify(payload, null, 2));
      return 0;
    }
    stdout(`Papilot Connect:  ${config.enabled ? 'enabled' : 'disabled'}`);
    stdout(`Computer label:   ${effectiveLabel}`);
    stdout(`Environment ID:   ${environmentId ?? (identityProbe.status === 'invalid' ? 'invalid (corrupt identity.json)' : 'not initialized')}`);
    if (relayUrl) stdout(`Relay:            ${relayUrl}`);
    if (session.signedIn && session.user) {
      const who = session.user.email
        ? (session.user.name && session.user.name !== session.user.email ? `${session.user.name} <${session.user.email}>` : session.user.email)
        : (session.user.name || session.user.id);
      stdout(`Account:          ${who}`);
    } else {
      stdout('Account:          not signed in');
    }
    if (linked && tunnelUrl) {
      stdout(`Linked:           yes (${tunnelUrl})`);
    } else if (linkRevoked) {
      stdout('Linked:           revoked (run `papilot connect link` to re-link)');
    } else {
      stdout('Linked:           no');
    }
    if (pendingUnlinks.length > 0) {
      stdout(`Relay cleanup:    pending (${pendingUnlinks.length} item${pendingUnlinks.length > 1 ? 's' : ''}; remove in Papilot Connect or retry unlink)`);
    }
    if (cloudflared.available) {
      stdout(`cloudflared:      ${cloudflared.executablePath}${cloudflared.version ? ` (${cloudflared.version})` : ''}`);
    } else {
      stdout(`cloudflared:      not installed (${cloudflared.reason})`);
    }
    stdout(`Local server:     ${liveServer.running ? `running on http://127.0.0.1:${liveServer.port}` : `not running on port ${liveServer.port}`}`);
    return 0;
  }

  if ((subcommand === 'login' || subcommand === 'link') && !config.enabled) {
    stderr('Papilot Connect configuration is invalid. Check PAPILOT_CLERK_PUBLISHABLE_KEY and PAPILOT_RELAY_URL.');
    return 1;
  }

  if (subcommand === 'login' && deps.signal?.aborted) {
    stderr('Sign-in cancelled.');
    return 130;
  }

  const reportRunningServerConflict = (server: DetectedRunningServer) => {
    stderr(`Papilot is currently running for this data folder (http://127.0.0.1:${server.port}${server.pid ? `, pid ${server.pid}` : ''}).`);
    if (platform === 'darwin' || platform === 'linux') {
      stderr(`Stop Papilot first (for example \`papilot service stop\`), then run \`papilot connect ${subcommand}\` again.`);
    } else {
      stderr(`Stop the running Papilot process first, then run \`papilot connect ${subcommand}\` again.`);
    }
  };

  // Acquire the exclusive per-data-directory ownership lock FIRST so no other CLI mutation or
  // server startup can change identity.json / link.json while we inspect and mutate state.
  const lockAttempt = acquireConnectOwnershipLock(effectiveDataDir, { kind: 'cli', command: subcommand, port: effectivePort });
  if (!lockAttempt.ok) {
    const holder = lockAttempt.holder;
    if (holder?.kind === 'server') {
      reportRunningServerConflict({
        running: true,
        sameDataDir: true,
        port: holder.port ?? effectivePort,
        pid: holder.pid,
      });
    } else {
      stderr('Another Papilot Connect command is already running for this data folder. Wait for it to finish and try again.');
    }
    return 1;
  }
  const cliLock = lockAttempt.lock;

  let connect: ConnectService | null = null;
  try {
    const preIdentity = readEnvironmentIdentity(effectiveDataDir);
    const preEnvId = preIdentity.status === 'valid' ? preIdentity.identity.environmentId : null;
    const liveServer = await detectRunningServer({
      dataDir: effectiveDataDir,
      port: effectivePort,
      expectedEnvironmentId: preEnvId,
      fetcher,
      overrideCheck: deps.checkServerRunning,
    });
    if (liveServer.running && liveServer.sameDataDir) {
      reportRunningServerConflict(liveServer);
      return 1;
    }

    // Handle unlink/logout when identity.json is missing or corrupt WITHOUT regenerating a replacement
    // environment ID (which would send DELETE to the wrong ID and receive a misleading 404).
    if ((subcommand === 'unlink' || subcommand === 'logout') && preIdentity.status !== 'valid') {
      const store = new ConnectStore(effectiveDataDir);
      const oauth = new ConnectOAuthManager(effectiveDataDir, config, fetcher);
      const existingLink = store.getLink();
      const hadLink = Boolean(existingLink);
      const wasActiveLink = Boolean(existingLink && !existingLink.revoked);
      let localLinkError: string | null = null;
      let localOAuthError: string | null = null;
      let optOutError: string | null = null;

      try {
        store.clearLink();
      } catch (error) {
        localLinkError = formatError(error);
      }

      if (subcommand === 'logout') {
        try {
          await oauth.signOut({ skipHooks: true });
        } catch (error) {
          localOAuthError = formatError(error);
        }
        try {
          fs.rmSync(path.join(effectiveDataDir, 'connect', 'settings-sync.json'), { force: true });
        } catch {
          // Best-effort sync cursor cleanup.
        }
        const optOutRes = disablePersistedConnectOptIn(effectiveDataDir);
        if (!optOutRes.ok) optOutError = optOutRes.reason;
      }

      const linkStillOnDisk = fs.existsSync(path.join(effectiveDataDir, 'connect', 'link.json'));
      const oauthStillOnDisk = subcommand === 'logout' && (
        oauth.hasSession()
        || Boolean(oauth.pendingCredentialRemovalAccountId())
        || fs.existsSync(path.join(effectiveDataDir, 'connect', 'oauth.json'))
      );

      // Record unresolved remote cleanup BEFORE returning on local errors so a combined
      // missing-identity + local teardown failure never loses the remote cleanup warning on retry.
      if (wasActiveLink && !linkStillOnDisk && existingLink?.relayUrl) {
        upsertPendingUnlink(effectiveDataDir, {
          environmentId: 'unknown',
          relayUrl: existingLink.relayUrl,
          cloudUserId: existingLink.cloudUserId ?? null,
          reason: `identity.json is ${preIdentity.status}`,
          recordedAt: new Date().toISOString(),
          manualOnly: true,
        });
      }

      if (linkStillOnDisk || oauthStillOnDisk || localLinkError || localOAuthError || optOutError) {
        const remaining: string[] = [];
        if (linkStillOnDisk) remaining.push('link.json');
        if (oauthStillOnDisk) remaining.push('oauth.json');
        if (optOutError) remaining.push('config.json');
        stderr(`Local ${subcommand} did not complete cleanly (${localLinkError || localOAuthError || optOutError || 'filesystem error'}${remaining.length ? `; remaining: ${remaining.join(', ')}` : ''}).`);
        if (wasActiveLink) {
          stderr(`Warning: Remote Relay cleanup also could not run because identity.json is ${preIdentity.status}. Remove this computer manually in Papilot Connect to free its tunnel slot.`);
        }
        return 1;
      }

      if (wasActiveLink) {
        stdout(subcommand === 'logout'
          ? 'Signed out locally and disabled persisted Papilot Connect opt-in.'
          : 'Removed local Papilot Connect link.');
        stderr(`Warning: Remote Relay cleanup could not run because identity.json is ${preIdentity.status}. Remove this computer manually in Papilot Connect to free its tunnel slot.`);
        return 1;
      }

      const stillPending = readPendingUnlinks(effectiveDataDir);
      if (stillPending.length > 0) {
        stdout(subcommand === 'logout'
          ? 'Signed out locally and disabled persisted Papilot Connect opt-in.'
          : (hadLink ? 'Removed local Papilot Connect link.' : 'This computer was not linked.'));
        stderr(`Warning: Remote Relay cleanup from an earlier link is still pending (${stillPending.length} item${stillPending.length > 1 ? 's' : ''}). Remove this computer in Papilot Connect if it still appears.`);
        return 1;
      }

      stdout(subcommand === 'logout'
        ? 'Signed out of Papilot Connect and cleared local remote sessions.'
        : (hadLink ? 'Removed local Papilot Connect link.' : 'This computer was not linked.'));
      return 0;
    }

    // Before constructing ConnectService (which creates/regenerates identity.json when missing or
    // corrupt), preserve any active existing link as a manual-only cleanup obligation and remove
    // the orphaned link.json so regeneration cannot silently orphan the old Relay link.
    if (preIdentity.status !== 'valid') {
      const orphanStore = new ConnectStore(effectiveDataDir);
      const orphanLink = orphanStore.getLink();
      if (orphanLink && !orphanLink.revoked && orphanLink.relayUrl) {
        upsertPendingUnlink(effectiveDataDir, {
          environmentId: 'unknown',
          relayUrl: orphanLink.relayUrl,
          cloudUserId: orphanLink.cloudUserId ?? null,
          reason: `identity.json was ${preIdentity.status} before identity regeneration`,
          recordedAt: new Date().toISOString(),
          manualOnly: true,
        });
        try {
          orphanStore.clearLink();
        } catch (error) {
          stderr(`Could not clear orphaned local link before regenerating identity.json (${formatError(error)}).`);
          return 1;
        }
        stderr(`Warning: Existing remote link could not be matched because identity.json was ${preIdentity.status}. Remove the previous entry manually in Papilot Connect to free its tunnel slot.`);
      }
    }

    const tunnel = deps.tunnel ?? new DryRunTunnelSupervisor(effectiveDataDir, resolvedEnv, resolveBinary, installBinary, fetcher);
    const service = new ConnectService({
      dataDir: effectiveDataDir,
      version,
      label: effectiveLabel,
      env: resolvedEnv,
      config,
      getLocalOrigin: () => `http://127.0.0.1:${effectivePort}`,
      fetcher,
      tunnel,
      beforeOAuthPersist: async () => {
        const serverNow = await detectRunningServer({
          dataDir: effectiveDataDir,
          port: effectivePort,
          expectedEnvironmentId: service.identity.environmentId,
          fetcher,
          overrideCheck: deps.checkServerRunning,
        });
        if (serverNow.running && serverNow.sameDataDir) {
          throw new ServerRunningConflictError(serverNow);
        }
      },
    });
    connect = service;
    if (subcommand === 'login') {
      // Snapshot any existing linked account before starting a new sign-in so switching accounts
      // can clean up (or record pending cleanup for) the previous account's Relay link.
      const priorLink = connect.store.getLink();
      let priorAccount: { userId: string | null; relayUrl: string; token: string | null } | null = null;
      if (priorLink && !priorLink.revoked && priorLink.relayUrl) {
        let token: string | null = null;
        if (connect.oauth.hasSession()) {
          const priorSession = connect.oauth.getSession();
          if (priorSession.user?.id && priorSession.user.id === priorLink.cloudUserId) {
            try {
              token = await connect.oauth.getAccessToken();
            } catch {
              token = null;
            }
          }
        }
        priorAccount = { userId: priorLink.cloudUserId ?? null, relayUrl: priorLink.relayUrl, token };
      }

      const flow = await connect.oauth.startDeviceAuthorization();
      if (deps.signal?.aborted) {
        connect.oauth.cancelDeviceAuthorization(flow.flowId);
        stderr('Sign-in cancelled.');
        return 130;
      }
      stdout('');
      stdout('Sign in to Papilot Connect from any browser (laptop or phone):');
      stdout(`  ${flow.verificationUriComplete}`);
      stdout('');
      stdout(`Or open ${flow.verificationUri} and enter code: ${flow.userCode}`);
      stdout('');
      stdout('Waiting for authorization... (Press Ctrl+C to cancel)');

      const controller = new AbortController();
      const cancelFlow = () => {
        service.oauth.cancelDeviceAuthorization(flow.flowId);
        controller.abort();
      };
      deps.signal?.addEventListener('abort', cancelFlow, { once: true });
      const attachProcessSignals = !deps.signal;
      if (attachProcessSignals) {
        process.on('SIGINT', cancelFlow);
        process.on('SIGTERM', cancelFlow);
      }

      let intervalSeconds = flow.intervalSeconds;
      const expiresAtMs = Date.parse(flow.expiresAt) || (Date.now() + 10 * 60 * 1000);
      let authorizedUser: { id: string; name: string; email: string } | null = null;
      try {
        while (true) {
          if (controller.signal.aborted) {
            stderr('Sign-in cancelled.');
            return 130;
          }
          const remainingMs = expiresAtMs - Date.now();
          if (remainingMs <= 0) {
            stderr('Sign-in code expired. Run `papilot connect login` to try again.');
            return 1;
          }
          const slept = await sleep(Math.min(intervalSeconds * 1000, remainingMs), controller.signal);
          if (slept === false || controller.signal.aborted) {
            connect.oauth.cancelDeviceAuthorization(flow.flowId);
            stderr('Sign-in cancelled.');
            return 130;
          }
          // Re-check before polling in case a Papilot server started for this data folder while
          // waiting for browser authorization.
          const serverDuringAuth = await detectRunningServer({
            dataDir: effectiveDataDir,
            port: effectivePort,
            expectedEnvironmentId: connect.identity.environmentId,
            fetcher,
            overrideCheck: deps.checkServerRunning,
          });
          if (serverDuringAuth.running && serverDuringAuth.sameDataDir) {
            connect.oauth.cancelDeviceAuthorization(flow.flowId);
            reportRunningServerConflict(serverDuringAuth);
            return 1;
          }
          let poll;
          try {
            poll = await connect.oauth.pollDeviceAuthorization(flow.flowId);
          } catch (error) {
            if (error instanceof ServerRunningConflictError) {
              connect.oauth.cancelDeviceAuthorization(flow.flowId);
              reportRunningServerConflict(error.server);
              return 1;
            }
            if (controller.signal.aborted) {
              stderr('Sign-in cancelled.');
              return 130;
            }
            if ((error as { retryable?: boolean })?.retryable === true) {
              continue;
            }
            throw error;
          }
          if (controller.signal.aborted) {
            stderr('Sign-in cancelled.');
            return 130;
          }
          if (poll.status === 'pending') {
            intervalSeconds = poll.intervalSeconds;
            continue;
          }
          if (poll.status === 'authorized') {
            authorizedUser = poll.user;
            break;
          }
          stderr(poll.error);
          return 1;
        }
      } finally {
        deps.signal?.removeEventListener('abort', cancelFlow);
        if (attachProcessSignals) {
          process.off('SIGINT', cancelFlow);
          process.off('SIGTERM', cancelFlow);
        }
      }

      // Immediately persist the previous account's cleanup obligation right after OAuth persistence
      // so no subsequent early exit (such as a concurrent server detection) can drop it.
      const switchedAccount = Boolean(priorAccount && priorAccount.userId !== authorizedUser.id);
      if (switchedAccount && priorAccount) {
        if (preIdentity.status !== 'valid') {
          upsertPendingUnlink(effectiveDataDir, {
            environmentId: 'unknown',
            relayUrl: priorAccount.relayUrl,
            cloudUserId: priorAccount.userId,
            reason: `identity.json was ${preIdentity.status} during account switch`,
            recordedAt: new Date().toISOString(),
            manualOnly: true,
          });
        } else {
          upsertPendingUnlink(effectiveDataDir, {
            environmentId: connect.identity.environmentId,
            relayUrl: priorAccount.relayUrl,
            cloudUserId: priorAccount.userId,
            reason: priorAccount.token
              ? 'Account switch Relay cleanup in progress.'
              : 'No valid token for the previous account was available during account switch.',
            recordedAt: new Date().toISOString(),
          });
        }
      }

      const serverAfterAuth = await detectRunningServer({
        dataDir: effectiveDataDir,
        port: effectivePort,
        expectedEnvironmentId: connect.identity.environmentId,
        fetcher,
        overrideCheck: deps.checkServerRunning,
      });
      if (serverAfterAuth.running && serverAfterAuth.sameDataDir) {
        reportRunningServerConflict(serverAfterAuth);
        return 1;
      }

      if (switchedAccount && priorAccount) {
        // Ensure the previous account's local link.json is actually removed on disk before reporting
        // success (onAccountSignedIn fires unlink asynchronously and swallows disk removal errors).
        let localPrevLinkError: string | null = null;
        if (fs.existsSync(path.join(effectiveDataDir, 'connect', 'link.json'))) {
          try {
            connect.store.clearLink();
          } catch (error) {
            localPrevLinkError = formatError(error);
          }
        }
        if (preIdentity.status !== 'valid') {
          stderr(`Warning: Previous account link could not be unregistered on Relay automatically because identity.json was ${preIdentity.status}. Remove this computer under the previous account in Papilot Connect to free its tunnel slot.`);
        } else if (priorAccount.token) {
          const deleted = await deleteRelayLinkDirect({
            relayUrl: priorAccount.relayUrl,
            environmentId: connect.identity.environmentId,
            token: priorAccount.token,
            fetcher,
            allowHttpLocalhost: deps.allowHttpLocalhost,
          });
          if (!deleted.ok) {
            upsertPendingUnlink(effectiveDataDir, {
              environmentId: connect.identity.environmentId,
              relayUrl: priorAccount.relayUrl,
              cloudUserId: priorAccount.userId,
              reason: deleted.reason,
              recordedAt: new Date().toISOString(),
            });
            stderr(`Warning: Could not remove the previous account's remote link on Relay (${deleted.reason}). Remove this computer in Papilot Connect to free its tunnel slot.`);
          } else {
            removePendingUnlink(effectiveDataDir, connect.identity.environmentId, priorAccount.userId);
          }
        } else {
          stderr('Warning: Previous account link could not be unregistered on Relay automatically because no valid token was available. Remove this computer under the previous account in Papilot Connect to free its tunnel slot.');
        }
        if (localPrevLinkError || fs.existsSync(path.join(effectiveDataDir, 'connect', 'link.json'))) {
          stderr(`Could not remove the previous account's local link from disk (${localPrevLinkError || 'link.json still exists'}). Fix permissions and run \`papilot connect unlink\` before starting Papilot.`);
          return 1;
        }
      }

      persistConnectOptIn(effectiveDataDir, config, explicitLabel);
      const displayUser = authorizedUser.email
        ? (authorizedUser.name && authorizedUser.name !== authorizedUser.email ? `${authorizedUser.name} <${authorizedUser.email}>` : authorizedUser.email)
        : (authorizedUser.name || authorizedUser.id);
      stdout(`Signed in as ${displayUser}.`);

      if (parsed.noLink) {
        stdout('Skipped linking (--no-link). Run `papilot connect link` when ready.');
        return 0;
      }

      await ensureCloudflared({
        dataDir: effectiveDataDir,
        env: resolvedEnv,
        fetcher,
        noInstall: parsed.noInstallCloudflared,
        resolveBinary,
        installBinary,
        stdout,
        stderr,
      });

      const accessToken = await connect.oauth.getAccessToken();
      const serverBeforeLoginLink = await detectRunningServer({
        dataDir: effectiveDataDir,
        port: effectivePort,
        expectedEnvironmentId: connect.identity.environmentId,
        fetcher,
        overrideCheck: deps.checkServerRunning,
      });
      if (serverBeforeLoginLink.running && serverBeforeLoginLink.sameDataDir) {
        reportRunningServerConflict(serverBeforeLoginLink);
        return 1;
      }
      const linked = await connect.linkWithClerkToken({
        clerkToken: accessToken,
        expectedUserId: authorizedUser.id,
      });
      removePendingUnlink(effectiveDataDir, connect.identity.environmentId, linked.cloudUserId);
      stdout('');
      stdout(`Linked "${linked.label}" (${linked.environmentId})`);
      if (linked.tunnelUrl) {
        stdout(`Remote URL: ${linked.tunnelUrl}`);
      }
      printPostLinkHints({ stdout, platform });
      return 0;
    }

    if (subcommand === 'link') {
      const session = connect.oauth.getSession();
      if (!session.signedIn || !session.user) {
        stderr('Not signed in to Papilot Connect. Run `papilot connect login` first.');
        return 1;
      }
      await ensureCloudflared({
        dataDir: effectiveDataDir,
        env: resolvedEnv,
        fetcher,
        noInstall: parsed.noInstallCloudflared,
        resolveBinary,
        installBinary,
        stdout,
        stderr,
      });
      const accessToken = await connect.oauth.getAccessToken();
      const serverBeforeLink = await detectRunningServer({
        dataDir: effectiveDataDir,
        port: effectivePort,
        expectedEnvironmentId: connect.identity.environmentId,
        fetcher,
        overrideCheck: deps.checkServerRunning,
      });
      if (serverBeforeLink.running && serverBeforeLink.sameDataDir) {
        reportRunningServerConflict(serverBeforeLink);
        return 1;
      }
      const linked = await connect.linkWithClerkToken({
        clerkToken: accessToken,
        expectedUserId: session.user.id,
      });
      removePendingUnlink(effectiveDataDir, connect.identity.environmentId, linked.cloudUserId);
      persistConnectOptIn(effectiveDataDir, config, explicitLabel);
      stdout(`Linked "${linked.label}" (${linked.environmentId})`);
      if (linked.tunnelUrl) {
        stdout(`Remote URL: ${linked.tunnelUrl}`);
      }
      printPostLinkHints({ stdout, platform });
      return 0;
    }

    if (subcommand === 'unlink') {
      let clerkToken: string | undefined;
      const sessionUserId = connect.oauth.getSession().user?.id ?? null;
      if (connect.oauth.hasSession()) {
        try {
          clerkToken = await connect.oauth.getAccessToken();
        } catch {
          // Proceed with local unlink even if the saved OAuth session expired.
        }
      }
      const serverBeforeUnlink = await detectRunningServer({
        dataDir: effectiveDataDir,
        port: effectivePort,
        expectedEnvironmentId: connect.identity.environmentId,
        fetcher,
        overrideCheck: deps.checkServerRunning,
      });
      if (serverBeforeUnlink.running && serverBeforeUnlink.sameDataDir) {
        reportRunningServerConflict(serverBeforeUnlink);
        return 1;
      }
      const existingLink = connect.store.getLink();
      const before = connect.status();
      const hadLink = before.linked || before.linkRevoked;
      let unlinkError: string | null = null;

      try {
        await connect.unlink(clerkToken ? { clerkToken } : undefined);
      } catch (error) {
        unlinkError = formatError(error);
      }

      const linkStillOnDisk = fs.existsSync(path.join(effectiveDataDir, 'connect', 'link.json'));
      if (linkStillOnDisk) {
        stderr(`Could not remove local Papilot Connect link from disk (${unlinkError || 'link.json still exists'}).`);
        return 1;
      }

      if (unlinkError) {
        if (existingLink?.relayUrl) {
          upsertPendingUnlink(effectiveDataDir, {
            environmentId: connect.identity.environmentId,
            relayUrl: existingLink.relayUrl,
            cloudUserId: existingLink.cloudUserId ?? null,
            reason: unlinkError,
            recordedAt: new Date().toISOString(),
          });
        }
        stdout('Removed local Papilot Connect link.');
        stderr(`Warning: Relay cleanup failed (${unlinkError}). Run \`papilot connect unlink\` again to retry or remove this computer in Papilot Connect.`);
        return 1;
      }

      const tokenMatchesLinkOwner = Boolean(
        clerkToken
        && existingLink
        && (!existingLink.cloudUserId || (sessionUserId && existingLink.cloudUserId === sessionUserId)),
      );

      if (before.linked && !tokenMatchesLinkOwner && existingLink?.relayUrl) {
        upsertPendingUnlink(effectiveDataDir, {
          environmentId: connect.identity.environmentId,
          relayUrl: existingLink.relayUrl,
          cloudUserId: existingLink.cloudUserId ?? null,
          reason: clerkToken
            ? 'Signed-in Connect account did not match the linked account during unlink.'
            : 'No valid Connect token was available during unlink.',
          recordedAt: new Date().toISOString(),
        });
        stdout('Removed local Papilot Connect link.');
        stderr(clerkToken
          ? 'Warning: The removed local link belonged to another Connect account, so it could not be unregistered on Relay automatically. Remove it under that account in Papilot Connect.'
          : 'Warning: No valid Connect token was available to unregister this computer on Relay. Remove it in Papilot Connect if it still appears.');
        return clerkToken ? 1 : 0;
      }

      if (hadLink && tokenMatchesLinkOwner && existingLink && !connect.hasPendingRelayUnlinkFor(existingLink.cloudUserId ?? null)) {
        removePendingUnlink(effectiveDataDir, connect.identity.environmentId, existingLink.cloudUserId ?? null);
      }

      // Retry any pending Relay cleanups belonging to the currently signed-in account.
      // Never send DELETE for manualOnly / unknown-identity entries (a 404 on "unknown" is not cleanup).
      const remainingPending = readPendingUnlinks(effectiveDataDir);
      let pendingFailures = 0;
      for (const item of remainingPending) {
        if (item.manualOnly || item.environmentId === 'unknown') continue;
        const tokenMatches = Boolean(clerkToken && (!item.cloudUserId || (sessionUserId && item.cloudUserId === sessionUserId)));
        if (tokenMatches && clerkToken) {
          const retried = await deleteRelayLinkDirect({
            relayUrl: item.relayUrl,
            environmentId: item.environmentId,
            token: clerkToken,
            fetcher,
            allowHttpLocalhost: deps.allowHttpLocalhost,
          });
          if (retried.ok) {
            removePendingUnlink(effectiveDataDir, item.environmentId, item.cloudUserId);
          } else {
            pendingFailures += 1;
            upsertPendingUnlink(effectiveDataDir, { ...item, reason: retried.reason, recordedAt: new Date().toISOString() });
            stderr(`Warning: Pending Relay cleanup still failed (${retried.reason}). Retry \`papilot connect unlink\` or remove this computer in Papilot Connect.`);
          }
        }
      }

      const stillPending = readPendingUnlinks(effectiveDataDir);
      if (pendingFailures > 0) return 1;
      if (!hadLink && remainingPending.length > 0 && stillPending.length === 0) {
        stdout('Completed pending Papilot Connect Relay cleanup.');
        return 0;
      }
      if (hadLink) {
        stdout('Unlinked this computer from Papilot Connect.');
      } else if (stillPending.length === 0) {
        stdout('This computer was not linked.');
      }
      if (stillPending.length > 0) {
        stderr(`Warning: Remote Relay cleanup is still pending for ${stillPending.length} earlier account link${stillPending.length > 1 ? 's' : ''}. Remove this computer under that account in Papilot Connect.`);
        if (!hadLink) return 1;
      }
      return 0;
    }

    // logout
    let clerkToken: string | undefined;
    const sessionUserId = connect.oauth.getSession().user?.id ?? null;
    if (connect.oauth.hasSession()) {
      try {
        clerkToken = await connect.oauth.getAccessToken();
      } catch {
        // Proceed with local teardown even if token refresh fails.
      }
    }
    const serverBeforeLogout = await detectRunningServer({
      dataDir: effectiveDataDir,
      port: effectivePort,
      expectedEnvironmentId: connect.identity.environmentId,
      fetcher,
      overrideCheck: deps.checkServerRunning,
    });
    if (serverBeforeLogout.running && serverBeforeLogout.sameDataDir) {
      reportRunningServerConflict(serverBeforeLogout);
      return 1;
    }
    const existingLink = connect.store.getLink();
    const wasLinked = connect.status().linked;
    let teardownError: string | null = null;
    let optOutError: string | null = null;
    try {
      await connect.signOutLocalSession(clerkToken ? { clerkToken } : undefined);
    } catch (error) {
      teardownError = formatError(error);
    }
    const optOutRes = disablePersistedConnectOptIn(effectiveDataDir);
    if (!optOutRes.ok) optOutError = optOutRes.reason;

    const linkStillOnDisk = fs.existsSync(path.join(effectiveDataDir, 'connect', 'link.json'));
    const oauthStillOnDisk = connect.oauth.hasSession()
      || Boolean(connect.oauth.pendingCredentialRemovalAccountId())
      || fs.existsSync(path.join(effectiveDataDir, 'connect', 'oauth.json'));
    const tokenMatchesLinkOwner = Boolean(
      clerkToken
      && existingLink
      && (!existingLink.cloudUserId || (sessionUserId && existingLink.cloudUserId === sessionUserId)),
    );
    const relayUnlinkPending = connect.hasPendingRelayUnlinkFor(existingLink?.cloudUserId ?? null)
      || (wasLinked && !tokenMatchesLinkOwner);

    // Persist any outstanding Relay cleanup obligation BEFORE returning on local teardown errors
    // so a combined Relay + local failure never drops the remote cleanup record.
    if (!linkStillOnDisk && existingLink?.relayUrl && relayUnlinkPending) {
      upsertPendingUnlink(effectiveDataDir, {
        environmentId: connect.identity.environmentId,
        relayUrl: existingLink.relayUrl,
        cloudUserId: existingLink.cloudUserId ?? null,
        reason: teardownError || (clerkToken
          ? 'Signed-in Connect account did not match the linked account during logout.'
          : 'No valid Connect token was available during logout.'),
        recordedAt: new Date().toISOString(),
      });
    }

    if (linkStillOnDisk || oauthStillOnDisk || optOutError) {
      const remaining: string[] = [];
      if (linkStillOnDisk) remaining.push('link.json');
      if (oauthStillOnDisk) remaining.push('oauth.json');
      if (optOutError) remaining.push('config.json');
      stderr(`Local sign-out did not complete cleanly (${teardownError || optOutError || 'filesystem error'}; remaining: ${remaining.join(', ')}).`);
      return 1;
    }

    if (teardownError) {
      stdout('Signed out locally and disabled persisted Papilot Connect opt-in.');
      stderr(`Warning: Remote Relay cleanup did not complete (${teardownError}). Remove this computer in Papilot Connect to free its tunnel slot.`);
      return 1;
    }

    if (wasLinked && !tokenMatchesLinkOwner && existingLink?.relayUrl) {
      stdout('Signed out locally and disabled persisted Papilot Connect opt-in.');
      stderr(clerkToken
        ? 'Warning: The removed local link belonged to another Connect account, so it could not be unregistered on Relay automatically. Remove it under that account in Papilot Connect.'
        : 'Warning: No valid Connect token was available to unregister this computer on Relay. Remove it in Papilot Connect if it still appears.');
      return clerkToken ? 1 : 0;
    }

    if (wasLinked && tokenMatchesLinkOwner && existingLink && !connect.hasPendingRelayUnlinkFor(existingLink.cloudUserId ?? null)) {
      removePendingUnlink(effectiveDataDir, connect.identity.environmentId, existingLink.cloudUserId ?? null);
    }

    // Retry any matching pending Relay cleanups with the token captured before OAuth sign-out.
    // Never send DELETE for manualOnly / unknown-identity entries.
    const remainingPending = readPendingUnlinks(effectiveDataDir);
    let pendingFailures = 0;
    for (const item of remainingPending) {
      if (item.manualOnly || item.environmentId === 'unknown') continue;
      const tokenMatches = Boolean(clerkToken && (!item.cloudUserId || (sessionUserId && item.cloudUserId === sessionUserId)));
      if (tokenMatches && clerkToken) {
        const retried = await deleteRelayLinkDirect({
          relayUrl: item.relayUrl,
          environmentId: item.environmentId,
          token: clerkToken,
          fetcher,
          allowHttpLocalhost: deps.allowHttpLocalhost,
        });
        if (retried.ok) {
          removePendingUnlink(effectiveDataDir, item.environmentId, item.cloudUserId);
        } else {
          pendingFailures += 1;
          upsertPendingUnlink(effectiveDataDir, { ...item, reason: retried.reason, recordedAt: new Date().toISOString() });
          stderr(`Warning: Pending Relay cleanup still failed (${retried.reason}). Remove this computer in Papilot Connect to free its tunnel slot.`);
        }
      }
    }

    const stillPending = readPendingUnlinks(effectiveDataDir);
    if (pendingFailures > 0) {
      stdout('Signed out locally and disabled persisted Papilot Connect opt-in.');
      return 1;
    }
    if (stillPending.length > 0) {
      stdout('Signed out locally and disabled persisted Papilot Connect opt-in.');
      stderr(`Warning: Remote Relay cleanup from an earlier account link is still pending (${stillPending.length} item${stillPending.length > 1 ? 's' : ''}). Remove this computer in Papilot Connect if it still appears.`);
      return 1;
    }

    stdout('Signed out of Papilot Connect and cleared local remote sessions.');
    return 0;
  } catch (error) {
    stderr(`Papilot Connect error: ${formatError(error)}`);
    return 1;
  } finally {
    if (connect) await connect.close();
    cliLock.release();
  }
}
