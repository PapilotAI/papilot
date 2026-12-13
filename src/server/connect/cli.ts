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
import { ConnectService } from './service.ts';
import type { RelayManagedEndpointRuntimeConfig } from './store.ts';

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

async function defaultCheckServerRunning(port: number, fetcher: typeof fetch): Promise<boolean> {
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
    if (!next || next.startsWith('--')) return { value: null, nextIndex: index };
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

function disablePersistedConnectOptIn(dataDir: string): void {
  const existing = readPersistedConnectConfig(dataDir);
  if (!existing || !existing.enabled) return;
  writePersistedConnectConfig(dataDir, {
    ...existing,
    enabled: false,
  });
}

function printPostLinkHints(options: {
  stdout: (line: string) => void;
  running: boolean;
  port: number;
  platform: NodeJS.Platform;
}): void {
  const { stdout, running, port, platform } = options;
  stdout('');
  if (running) {
    stdout(`Papilot is already running on http://127.0.0.1:${port}.`);
    if (platform === 'darwin' || platform === 'linux') {
      stdout('Restart it (for example `papilot service restart`) to start the tunnel with the updated link.');
    } else {
      stdout('Restart the running Papilot process to start the tunnel with the updated link.');
    }
    return;
  }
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
  const checkServerRunning = deps.checkServerRunning ?? ((p: number) => defaultCheckServerRunning(p, fetcher));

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
  if ((subcommand === 'login' || subcommand === 'link') && !config.enabled) {
    stderr('Papilot Connect configuration is invalid. Check PAPILOT_CLERK_PUBLISHABLE_KEY and PAPILOT_RELAY_URL.');
    return 1;
  }
  const explicitLabel = parsed.label || baseEnv.PAPILOT_CONNECT_LABEL?.trim().slice(0, 64) || undefined;
  const effectiveLabel = explicitLabel || resolvedEnv.PAPILOT_CONNECT_LABEL || undefined;
  const tunnel = deps.tunnel ?? new DryRunTunnelSupervisor(effectiveDataDir, resolvedEnv, resolveBinary, installBinary, fetcher);
  const connect = new ConnectService({
    dataDir: effectiveDataDir,
    version,
    label: effectiveLabel,
    env: resolvedEnv,
    config,
    getLocalOrigin: () => `http://127.0.0.1:${effectivePort}`,
    fetcher,
    tunnel,
  });

  try {
    if (subcommand === 'status') {
      const snap = connect.status();
      const session = connect.oauth.getSession();
      const cloudflared = resolveBinary(effectiveDataDir, resolvedEnv);
      const running = await checkServerRunning(effectivePort);
      const persistedConfigExists = fs.existsSync(connectConfigPath(effectiveDataDir));
      const payload = {
        enabled: snap.enabled,
        configPersisted: persistedConfigExists,
        relayUrl: snap.relayUrl || null,
        environmentId: snap.environmentId,
        label: snap.label,
        signedIn: session.signedIn,
        account: session.user ? {
          id: session.user.id,
          name: session.user.name,
          email: session.user.email,
        } : null,
        linked: snap.linked,
        linkRevoked: snap.linkRevoked,
        linkedAt: snap.linkedAt,
        tunnelUrl: snap.tunnelUrl,
        cloudflared,
        localServer: {
          port: effectivePort,
          running,
        },
      };
      if (parsed.json) {
        stdout(JSON.stringify(payload, null, 2));
        return 0;
      }
      stdout(`Papilot Connect:  ${snap.enabled ? 'enabled' : 'disabled'}`);
      stdout(`Computer label:   ${snap.label}`);
      stdout(`Environment ID:   ${snap.environmentId}`);
      if (snap.relayUrl) stdout(`Relay:            ${snap.relayUrl}`);
      if (session.signedIn && session.user) {
        const who = session.user.email
          ? (session.user.name && session.user.name !== session.user.email ? `${session.user.name} <${session.user.email}>` : session.user.email)
          : (session.user.name || session.user.id);
        stdout(`Account:          ${who}`);
      } else {
        stdout('Account:          not signed in');
      }
      if (snap.linked && snap.tunnelUrl) {
        stdout(`Linked:           yes (${snap.tunnelUrl})`);
      } else if (snap.linkRevoked) {
        stdout('Linked:           revoked (run `papilot connect link` to re-link)');
      } else {
        stdout('Linked:           no');
      }
      if (cloudflared.available) {
        stdout(`cloudflared:      ${cloudflared.executablePath}${cloudflared.version ? ` (${cloudflared.version})` : ''}`);
      } else {
        stdout(`cloudflared:      not installed (${cloudflared.reason})`);
      }
      stdout(`Local server:     ${running ? `running on http://127.0.0.1:${effectivePort}` : `not running on port ${effectivePort}`}`);
      return 0;
    }

    if (subcommand === 'login') {
      // Snapshot any existing linked account before starting a new sign-in so switching accounts
      // can clean up the previous account's Relay link instead of leaving an orphaned tunnel slot.
      const priorLink = connect.store.getLink();
      let priorAccount: { userId: string; relayUrl: string; token: string } | null = null;
      if (priorLink && !priorLink.revoked && priorLink.relayUrl && connect.oauth.hasSession()) {
        const priorSession = connect.oauth.getSession();
        if (priorSession.user?.id && priorSession.user.id === priorLink.cloudUserId) {
          try {
            const token = await connect.oauth.getAccessToken();
            priorAccount = { userId: priorSession.user.id, relayUrl: priorLink.relayUrl, token };
          } catch {
            // Best-effort prior cleanup only.
          }
        }
      }

      const flow = await connect.oauth.startDeviceAuthorization();
      stdout('');
      stdout('Sign in to Papilot Connect from any browser (laptop or phone):');
      stdout(`  ${flow.verificationUriComplete}`);
      stdout('');
      stdout(`Or open ${flow.verificationUri} and enter code: ${flow.userCode}`);
      stdout('');
      stdout('Waiting for authorization... (Press Ctrl+C to cancel)');

      const controller = new AbortController();
      const onExternalAbort = () => controller.abort();
      deps.signal?.addEventListener('abort', onExternalAbort, { once: true });
      const onSignal = () => {
        connect.oauth.cancelDeviceAuthorization(flow.flowId);
        controller.abort();
      };
      const attachProcessSignals = !deps.signal;
      if (attachProcessSignals) {
        process.on('SIGINT', onSignal);
        process.on('SIGTERM', onSignal);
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
          let poll;
          try {
            poll = await connect.oauth.pollDeviceAuthorization(flow.flowId);
          } catch {
            // Retry transient network errors until the device code expires or the user cancels.
            if (controller.signal.aborted) {
              stderr('Sign-in cancelled.');
              return 130;
            }
            continue;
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
        deps.signal?.removeEventListener('abort', onExternalAbort);
        if (attachProcessSignals) {
          process.off('SIGINT', onSignal);
          process.off('SIGTERM', onSignal);
        }
      }

      if (priorAccount && priorAccount.userId !== authorizedUser.id) {
        const relayBase = normalizeSecureRelayUrl(priorAccount.relayUrl, { allowHttpLocalhost: deps.allowHttpLocalhost });
        if (relayBase) {
          try {
            await fetcher(`${relayBase}/v1/client/environment-links/${encodeURIComponent(connect.identity.environmentId)}`, {
              method: 'DELETE',
              headers: { Authorization: `Bearer ${priorAccount.token}` },
              redirect: 'manual',
              signal: AbortSignal.timeout(10_000),
            });
          } catch {
            stderr('Warning: Could not remove the previous account\'s remote link automatically.');
          }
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
      const linked = await connect.linkWithClerkToken({
        clerkToken: accessToken,
        expectedUserId: authorizedUser.id,
      });
      stdout('');
      stdout(`Linked "${linked.label}" (${linked.environmentId})`);
      if (linked.tunnelUrl) {
        stdout(`Remote URL: ${linked.tunnelUrl}`);
      }
      const running = await checkServerRunning(effectivePort);
      printPostLinkHints({ stdout, running, port: effectivePort, platform });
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
      const linked = await connect.linkWithClerkToken({
        clerkToken: accessToken,
        expectedUserId: session.user.id,
      });
      persistConnectOptIn(effectiveDataDir, config, explicitLabel);
      stdout(`Linked "${linked.label}" (${linked.environmentId})`);
      if (linked.tunnelUrl) {
        stdout(`Remote URL: ${linked.tunnelUrl}`);
      }
      const running = await checkServerRunning(effectivePort);
      printPostLinkHints({ stdout, running, port: effectivePort, platform });
      return 0;
    }

    if (subcommand === 'unlink') {
      let clerkToken: string | undefined;
      if (connect.oauth.hasSession()) {
        try {
          clerkToken = await connect.oauth.getAccessToken();
        } catch {
          // Proceed with local unlink even if the saved OAuth session expired.
        }
      }
      const before = connect.status();
      const hadLink = before.linked || before.linkRevoked;
      await connect.unlink(clerkToken ? { clerkToken } : undefined);
      stdout(hadLink ? 'Unlinked this computer from Papilot Connect.' : 'This computer was not linked.');
      if (before.linked && !clerkToken) {
        stderr('Warning: Removed local link, but no valid Connect token was available to unregister it on Relay. Remove this computer in Papilot Connect if it still appears.');
      }
      if (before.linked && await checkServerRunning(effectivePort)) {
        stdout(`Papilot is running on http://127.0.0.1:${effectivePort}. Restart it to stop the active tunnel.`);
      }
      return 0;
    }

    // logout
    let clerkToken: string | undefined;
    if (connect.oauth.hasSession()) {
      try {
        clerkToken = await connect.oauth.getAccessToken();
      } catch {
        // Proceed with local teardown even if token refresh fails.
      }
    }
    const wasLinked = connect.status().linked;
    await connect.signOutLocalSession(clerkToken ? { clerkToken } : undefined);
    disablePersistedConnectOptIn(effectiveDataDir);
    stdout('Signed out of Papilot Connect and cleared local remote sessions.');
    if (wasLinked && !clerkToken) {
      stderr('Warning: Signed out locally, but no valid Connect token was available to unregister this computer on Relay. Remove it in Papilot Connect if it still appears.');
    }
    if (wasLinked && await checkServerRunning(effectivePort)) {
      stdout(`Papilot is running on http://127.0.0.1:${effectivePort}. Restart it to stop the active tunnel.`);
    }
    return 0;
  } catch (error) {
    stderr(`Papilot Connect error: ${formatError(error)}`);
    return 1;
  } finally {
    await connect.close();
  }
}
