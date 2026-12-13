import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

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
  } catch (error) {
    // EPERM means the process exists under another user; only ESRCH confirms it is dead.
    return (error as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function openOwnershipDb(dbPath: string): DatabaseSync {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 250;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS connect_ownership (
      slot INTEGER PRIMARY KEY CHECK (slot = 1),
      id TEXT NOT NULL,
      pid INTEGER NOT NULL,
      kind TEXT NOT NULL,
      command TEXT,
      port INTEGER,
      acquired_at TEXT NOT NULL
    );
  `);
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(dbPath, 0o600);
    } catch {
      // Non-fatal permission tightening.
    }
  }
  return db;
}

/**
 * Acquires the exclusive per-data-directory Connect ownership lock shared between
 * server startup and mutating CLI commands (`login`, `link`, `unlink`, `logout`).
 * Uses a SQLite `BEGIN IMMEDIATE` transaction so mutual exclusion and stale-PID
 * replacement are serialized by the OS kernel without lockfile recovery races.
 */
export function acquireConnectOwnershipLock(
  dataDir: string,
  owner: { kind: 'server' | 'cli'; command?: string; port?: number },
): { ok: true; lock: ConnectOwnershipLock } | { ok: false; holder: ConnectOwnershipHolder | null } {
  const dbPath = path.join(dataDir, 'connect', 'owner.sqlite');
  const lockId = randomUUID();
  const acquiredAt = new Date().toISOString();
  let db: DatabaseSync | null = null;
  let inTx = false;
  try {
    db = openOwnershipDb(dbPath);
    db.exec('BEGIN IMMEDIATE');
    inTx = true;
    const row = db.prepare(
      'SELECT id, pid, kind, command, port, acquired_at FROM connect_ownership WHERE slot = 1',
    ).get() as {
      id?: unknown;
      pid?: unknown;
      kind?: unknown;
      command?: unknown;
      port?: unknown;
      acquired_at?: unknown;
    } | undefined;

    if (row) {
      const pid = typeof row.pid === 'number' && Number.isInteger(row.pid) && row.pid > 0 ? row.pid : null;
      if (pid && isPidAlive(pid)) {
        db.exec('ROLLBACK');
        inTx = false;
        return {
          ok: false,
          holder: {
            id: typeof row.id === 'string' ? row.id : '',
            pid,
            kind: row.kind === 'server' ? 'server' : 'cli',
            ...(typeof row.command === 'string' && row.command ? { command: row.command } : {}),
            ...(typeof row.port === 'number' && Number.isInteger(row.port) ? { port: row.port } : {}),
            acquiredAt: typeof row.acquired_at === 'string' ? row.acquired_at : '',
          },
        };
      }
    }

    db.prepare(`
      INSERT INTO connect_ownership (slot, id, pid, kind, command, port, acquired_at)
      VALUES (1, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(slot) DO UPDATE SET
        id = excluded.id,
        pid = excluded.pid,
        kind = excluded.kind,
        command = excluded.command,
        port = excluded.port,
        acquired_at = excluded.acquired_at
    `).run(
      lockId,
      process.pid,
      owner.kind,
      owner.command ?? null,
      owner.port ?? null,
      acquiredAt,
    );
    db.exec('COMMIT');
    inTx = false;

    return {
      ok: true,
      lock: {
        release: () => {
          let relDb: DatabaseSync | null = null;
          let relTx = false;
          try {
            if (!fs.existsSync(dbPath)) return;
            relDb = new DatabaseSync(dbPath);
            relDb.exec('PRAGMA busy_timeout = 250;');
            relDb.exec('BEGIN IMMEDIATE');
            relTx = true;
            relDb.prepare('DELETE FROM connect_ownership WHERE slot = 1 AND id = ?').run(lockId);
            relDb.exec('COMMIT');
            relTx = false;
          } catch {
            if (relDb && relTx) {
              try { relDb.exec('ROLLBACK'); } catch { /* ignore */ }
            }
          } finally {
            if (relDb) {
              try { relDb.close(); } catch { /* ignore */ }
            }
          }
        },
      },
    };
  } catch {
    // Fail closed on indeterminate filesystem/SQLite I/O or lock contention errors.
    if (db && inTx) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    }
    return { ok: false, holder: null };
  } finally {
    if (db) {
      try { db.close(); } catch { /* ignore */ }
    }
  }
}
