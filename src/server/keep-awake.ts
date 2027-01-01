import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** Grace period to keep sleep inhibition active after computing stops,
 *  bridging back-to-back queued turns and review compiles without flapping. */
export const RELEASE_GRACE_MS = 60_000;

export interface KeepAwakeHandle {
  release(): void;
}

export interface KeepAwakeBackend {
  acquire(): KeepAwakeHandle | null;
}

export interface KeepAwakeChild {
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  readonly stdin?: { end(): unknown; on(event: 'error', listener: (error: Error) => void): unknown } | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: 'error', listener: (error: Error) => void): unknown;
  unref?(): unknown;
}

export type KeepAwakeSpawn = (
  command: string,
  args: readonly string[],
  options: { stdio: 'ignore' | ['pipe', 'ignore', 'ignore']; windowsHide: true },
) => KeepAwakeChild;

export interface OsKeepAwakeOptions {
  platform?: NodeJS.Platform;
  pid?: number;
  spawn?: KeepAwakeSpawn;
  hasCommand?: (command: string) => boolean;
  env?: NodeJS.ProcessEnv;
}

/** Checks whether an executable command exists on PATH (never throws). */
export function hasCommandOnPath(command: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!command || command.includes('/') || command.includes('\\')) {
    try {
      fs.accessSync(command, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
  const pathValue = env.PATH || env.Path || '';
  for (const dir of pathValue.split(path.delimiter)) {
    if (!dir) continue;
    try {
      fs.accessSync(path.join(dir, command), fs.constants.X_OK);
      return true;
    } catch {
      // keep searching
    }
  }
  return false;
}

function terminateChild(child: KeepAwakeChild, closeStdin: boolean): void {
  if (closeStdin) {
    try { child.stdin?.end(); } catch { /* ignore */ }
  }
  if (child.exitCode !== null || child.signalCode !== null) return;
  try { child.kill('SIGTERM'); } catch { /* already exited */ }
}

/**
 * Platform keep-awake backend using zero-dependency OS utilities:
 * - macOS: `caffeinate -i -w <pid>` (auto-exits if this process crashes)
 * - Linux: `systemd-inhibit --what=idle:sleep ... cat` (only when available)
 * - Windows / others: no-op (Electron desktop uses `powerSaveBlocker` via IPC)
 */
export function createOsKeepAwakeBackend(options: OsKeepAwakeOptions = {}): KeepAwakeBackend {
  const platform = options.platform ?? process.platform;
  const pid = options.pid ?? process.pid;
  const env = options.env ?? process.env;
  const spawnProcess: KeepAwakeSpawn = options.spawn ?? ((command, args, spawnOptions) => spawn(command, [...args], spawnOptions));
  const hasCommand = options.hasCommand ?? ((cmd: string) => hasCommandOnPath(cmd, env));

  return {
    acquire(): KeepAwakeHandle | null {
      if (platform === 'darwin') {
        const command = hasCommand('caffeinate')
          ? 'caffeinate'
          : (!options.hasCommand && hasCommandOnPath('/usr/bin/caffeinate', env) ? '/usr/bin/caffeinate' : '');
        if (!command) return null;
        try {
          const child = spawnProcess(command, ['-i', '-w', String(pid)], {
            stdio: 'ignore',
            windowsHide: true,
          });
          child.on('error', () => { /* ignore missing or transient spawn error */ });
          child.unref?.();
          let released = false;
          return {
            release() {
              if (released) return;
              released = true;
              terminateChild(child, false);
            },
          };
        } catch {
          return null;
        }
      }

      if (platform === 'linux') {
        if (!hasCommand('systemd-inhibit')) return null;
        try {
          const child = spawnProcess(
            'systemd-inhibit',
            ['--what=idle:sleep', '--who=Papilot', '--why=Active task or build', '--mode=block', 'cat'],
            { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true },
          );
          child.on('error', () => { /* ignore spawn error */ });
          child.stdin?.on('error', () => { /* ignore EPIPE on early exit */ });
          child.unref?.();
          let released = false;
          return {
            release() {
              if (released) return;
              released = true;
              terminateChild(child, true);
            },
          };
        } catch {
          return null;
        }
      }

      return null;
    },
  };
}

/**
 * Callback-backed inhibitor used by Electron desktop (delegating to
 * `powerSaveBlocker.start('prevent-app-suspension')` over IPC so we never
 * spawn duplicate OS processes) and by deterministic unit tests.
 */
export function createCallbackKeepAwakeBackend(onToggle: (active: boolean) => void): KeepAwakeBackend {
  return {
    acquire(): KeepAwakeHandle | null {
      try {
        onToggle(true);
      } catch {
        return null;
      }
      let released = false;
      return {
        release() {
          if (released) return;
          released = true;
          try { onToggle(false); } catch { /* ignore */ }
        },
      };
    },
  };
}

export interface KeepAwakeControllerOptions {
  backend?: KeepAwakeBackend;
  graceMs?: number;
  setTimer?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

/**
 * Holds OS sleep inhibition while active computation is running, with a
 * release grace timer to bridge rapid idle -> computing transitions.
 * Waiting for user input/approval never holds the inhibitor.
 */
export class KeepAwakeController {
  private readonly backend: KeepAwakeBackend;
  private readonly graceMs: number;
  private readonly setTimer: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (timer: ReturnType<typeof setTimeout>) => void;
  private handle: KeepAwakeHandle | null = null;
  private computing = false;
  private closed = false;
  private releaseTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: KeepAwakeControllerOptions = {}) {
    this.backend = options.backend ?? createOsKeepAwakeBackend();
    this.graceMs = options.graceMs ?? RELEASE_GRACE_MS;
    this.setTimer = options.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
    this.clearTimer = options.clearTimer ?? (timer => clearTimeout(timer));
  }

  get active(): boolean {
    return this.handle !== null;
  }

  get pendingRelease(): boolean {
    return this.releaseTimer !== null;
  }

  /**
   * Updates sleep inhibition from either a boolean or `workspace.busyStatus()`.
   * Only `computing` inhibits sleep; `waitingForUser` intentionally does not.
   */
  update(status: boolean | { computing: boolean; waitingForUser?: boolean }): void {
    if (this.closed) return;
    const nextComputing = typeof status === 'boolean' ? status : Boolean(status.computing);
    this.computing = nextComputing;

    if (nextComputing) {
      if (this.releaseTimer !== null) {
        this.clearTimer(this.releaseTimer);
        this.releaseTimer = null;
      }
      if (!this.handle) {
        try {
          this.handle = this.backend.acquire();
        } catch {
          this.handle = null;
        }
      }
      return;
    }

    if (!this.handle) return;
    if (this.graceMs <= 0) {
      this.releaseNow();
      return;
    }
    if (this.releaseTimer !== null) return;
    const timer = this.setTimer(() => {
      this.releaseTimer = null;
      if (!this.computing && !this.closed) {
        this.releaseNow();
      }
    }, this.graceMs);
    timer?.unref?.();
    this.releaseTimer = timer;
  }

  /** Releases any active inhibitor immediately (used on shutdown/exit). */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.computing = false;
    this.releaseNow();
  }

  private releaseNow(): void {
    if (this.releaseTimer !== null) {
      this.clearTimer(this.releaseTimer);
      this.releaseTimer = null;
    }
    const handle = this.handle;
    this.handle = null;
    if (handle) {
      try { handle.release(); } catch { /* ignore */ }
    }
  }
}
