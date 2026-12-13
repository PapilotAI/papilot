import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface ConnectOwnershipLock {
  release: () => void;
}

export interface ConnectOwnershipHolder {
  id: string;
  pid: number;
  kind: 'server' | 'cli';
  command?: string;
  port?: number;
  acquiredAt: string;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function tryAtomicLinkLock(targetPath: string, payload: string): { ok: true } | { ok: false; code?: string } {
  const tmpPath = `${targetPath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, payload, { mode: 0o600 });
    fs.linkSync(tmpPath, targetPath);
    return { ok: true };
  } catch (error) {
    return { ok: false, code: (error as NodeJS.ErrnoException)?.code };
  } finally {
    fs.rmSync(tmpPath, { force: true });
  }
}

type InspectLockResult =
  | { status: 'missing' }
  | { status: 'live'; holder: ConnectOwnershipHolder; ino: number }
  | { status: 'dead'; holder: ConnectOwnershipHolder; ino: number }
  | { status: 'corrupt'; ino: number };

function inspectLockFile(lockPath: string): InspectLockResult {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(lockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { status: 'missing' };
    return { status: 'corrupt', ino: -1 };
  }
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    if (!raw.trim()) return { status: 'corrupt', ino: stat.ino };
    const parsed = JSON.parse(raw) as Partial<ConnectOwnershipHolder>;
    const pid = typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : null;
    if (!pid || typeof parsed.id !== 'string' || !parsed.id) {
      return { status: 'corrupt', ino: stat.ino };
    }
    const holder: ConnectOwnershipHolder = {
      id: parsed.id,
      pid,
      kind: parsed.kind === 'server' ? 'server' : 'cli',
      ...(typeof parsed.command === 'string' ? { command: parsed.command } : {}),
      ...(typeof parsed.port === 'number' ? { port: parsed.port } : {}),
      acquiredAt: typeof parsed.acquiredAt === 'string' ? parsed.acquiredAt : '',
    };
    return isPidAlive(pid)
      ? { status: 'live', holder, ino: stat.ino }
      : { status: 'dead', holder, ino: stat.ino };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { status: 'missing' };
    return { status: 'corrupt', ino: stat.ino };
  }
}

/**
 * Acquires the exclusive per-data-directory Connect ownership lock shared between
 * server startup and mutating CLI commands (`login`, `link`, `unlink`, `logout`).
 */
export function acquireConnectOwnershipLock(
  dataDir: string,
  owner: { kind: 'server' | 'cli'; command?: string; port?: number },
): { ok: true; lock: ConnectOwnershipLock } | { ok: false; holder: ConnectOwnershipHolder | null } {
  const lockPath = path.join(dataDir, 'connect', 'owner.lock');
  const recoverPath = `${lockPath}.recover`;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const lockId = randomUUID();
  const payload = JSON.stringify({
    id: lockId,
    pid: process.pid,
    kind: owner.kind,
    ...(owner.command ? { command: owner.command } : {}),
    ...(owner.port ? { port: owner.port } : {}),
    acquiredAt: new Date().toISOString(),
  }) + '\n';

  for (let attempt = 0; attempt < 3; attempt++) {
    const acquired = tryAtomicLinkLock(lockPath, payload);
    if (acquired.ok) {
      return {
        ok: true,
        lock: {
          release: () => {
            try {
              const current = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { id?: unknown };
              if (current?.id === lockId) fs.rmSync(lockPath, { force: true });
            } catch {
              // Already removed or unreadable.
            }
          },
        },
      };
    }
    if (acquired.code !== 'EEXIST') {
      throw Object.assign(new Error(), { code: acquired.code });
    }

    const initial = inspectLockFile(lockPath);
    if (initial.status === 'missing') {
      continue;
    }
    if (initial.status === 'live') {
      return { ok: false, holder: initial.holder };
    }

    // Serialize stale/corrupt lock recovery through an exclusive recovery mutex and re-verify
    // the exact file identity (status + inode) before unlinking so a newly acquired live lock
    // can never be removed by a racing recovery attempt.
    const recoverPayload = JSON.stringify({ id: lockId, pid: process.pid, kind: owner.kind }) + '\n';
    const recoverLock = tryAtomicLinkLock(recoverPath, recoverPayload);
    if (!recoverLock.ok) {
      if (recoverLock.code === 'EEXIST') {
        const recState = inspectLockFile(recoverPath);
        if (recState.status === 'dead' || recState.status === 'corrupt') {
          fs.rmSync(recoverPath, { force: true });
        }
      }
      const after = inspectLockFile(lockPath);
      return { ok: false, holder: after.status === 'live' ? after.holder : null };
    }
    try {
      const rechecked = inspectLockFile(lockPath);
      if (rechecked.status === 'missing') {
        // Already cleared by another process; loop back to acquire without touching lockPath.
        continue;
      }
      if (rechecked.status === 'live') {
        return { ok: false, holder: rechecked.holder };
      }
      if (rechecked.ino === initial.ino && (rechecked.status === 'dead' || rechecked.status === 'corrupt')) {
        fs.rmSync(lockPath, { force: true });
      }
    } finally {
      try {
        const curRec = JSON.parse(fs.readFileSync(recoverPath, 'utf8')) as { id?: unknown };
        if (curRec?.id === lockId) fs.rmSync(recoverPath, { force: true });
      } catch {
        // Ignore cleanup failure.
      }
    }
  }
  const finalState = inspectLockFile(lockPath);
  return { ok: false, holder: finalState.status === 'live' ? finalState.holder : null };
}
