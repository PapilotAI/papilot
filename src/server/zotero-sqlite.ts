import fs from 'node:fs';
import path from 'node:path';
import { createHash, type Hash } from 'node:crypto';
import initSQLite, { type Database } from '@sqlite.org/sqlite-wasm';

// node:sqlite cannot install a VFS. Even a read-only SQLite connection can
// lock the database or create -shm, and immutable=1 skips the WAL entirely.
// Give SQLite only read handles to the two files. With exclusive locking
// inside this private VFS, SQLite builds its WAL index in memory, validating
// frame salts, checksums and commit records without consulting Zotero's -shm.
const { capi, wasm, oo1, vfs, config } = await initSQLite();
// SQLite also throws these errors. A truncating checkpoint during a read
// should trigger a retry without printing the whole query to the terminal.
config.warn = () => {};
const io = new capi.sqlite3_io_methods(), files = new capi.sqlite3_vfs();
type Source = { fd: number; size: number; verify?: { hash: Hash; reads: [number, number][] } };
const sources = new Map<string, Source>();
const handles = new Map<number, Source>();
Object.assign(io, { $iVersion: 1 });
files.$iVersion = 1;
files.$szOsFile = wasm.ptrSizeof;
files.$mxPathname = 128;
files.$zName = wasm.allocCString('zotero', false);
vfs.installVfs({
  vfs: { struct: files, methods: {
    xFullPathname(_, name, length, out) { wasm.cstrncpy(out, name, length); return 0; },
    xAccess(_, name, _flags, out) { wasm.poke32(out, Number(sources.has(wasm.cstrToJs(name)!))); return 0; },
    xOpen(_, name, file, _flags, out) {
      const source = sources.get(wasm.cstrToJs(name)!);
      if (!source) return capi.SQLITE_CANTOPEN;
      handles.set(file, source);
      wasm.pokePtr(file, io.pointer);
      if (out) wasm.poke32(out, capi.SQLITE_OPEN_READONLY);
      return 0;
    },
    xDelete: () => capi.SQLITE_READONLY,
  } },
  io: { struct: io, methods: {
    xClose(file) { handles.delete(file); return 0; },
    xFileSize(file, out) { wasm.poke64(out, handles.get(file)!.size); return 0; },
    xRead(file, out, length, offset) {
      const buffer = wasm.heap8u().subarray(out, out + length);
      try {
        const source = handles.get(file)!;
        const count = fs.readSync(source.fd, buffer, 0, length, Number(offset));
        if (source.verify) {
          source.verify.hash.update(buffer.subarray(0, count));
          source.verify.reads.push([Number(offset), count]);
        }
        if (count === length) return 0;
        buffer.fill(0, count);
        return capi.SQLITE_IOERR_SHORT_READ;
      } catch { return capi.SQLITE_IOERR_READ; }
    },
    xWrite: () => capi.SQLITE_READONLY, xTruncate: () => capi.SQLITE_READONLY,
    xLock: () => 0, xUnlock: () => 0, xSync: () => 0,
    xCheckReservedLock(_, out) { wasm.poke32(out, 0); return 0; },
    xFileControl: () => capi.SQLITE_NOTFOUND, xSectorSize: () => 0, xDeviceCharacteristics: () => 0,
  } },
});

export function readDatabase<T>(file: string, read: (db: Database) => T) {
  const name = path.basename(file);
  let db: Database | undefined;
  try {
    for (const suffix of ['', '-wal']) {
      const stat = fs.statSync(file + suffix, { throwIfNoEntry: false });
      if (stat) sources.set(name + suffix, { fd: fs.openSync(file + suffix, 'r'), size: stat.size });
    }
    const main = sources.get(name)!;
    const wal = sources.get(name + '-wal')?.size;
    if (wal) {
      // SQLite legitimately falls back to the last intact commit when it
      // encounters an incomplete frame. That snapshot cannot prove deletion.
      const page = prefix(file + '-wal', 32).readUInt32BE(8);
      if (page < 512 || page > 65536 || (page & (page - 1)) || (wal - 32) % (page + 24)) throw new Error('Incomplete Zotero WAL');
    } else main.verify = { hash: createHash('sha256'), reads: [] };
    // Without a WAL, tell SQLite it needn't try to create one on open.
    db = new oo1.DB(wal ? name : `file:${name}?immutable=1`, 'r', 'zotero');
    db.exec('PRAGMA locking_mode=EXCLUSIVE; PRAGMA temp_store=MEMORY; BEGIN');
    const result = read(db);
    // A transaction can begin, spill and roll back entirely between two
    // stamp checks, restoring the original header. Check the bytes SQLite
    // actually used again, after checking that no journal needs recovery.
    if (main.verify) {
      coldJournal(file);
      const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(65536);
      for (const [offset, length] of main.verify.reads) {
        if (fs.readSync(main.fd, buffer, 0, length, offset) !== length) throw new Error('Short Zotero read');
        hash.update(buffer.subarray(0, length));
      }
      if (!hash.digest().equals(main.verify.hash.digest())) throw new Error('Zotero changed during read');
    }
    return result;
  } finally {
    db?.close();
    for (const key of [name, name + '-wal']) {
      const source = sources.get(key);
      if (source) { sources.delete(key); fs.closeSync(source.fd); }
    }
  }
}

function prefix(file: string, length: number) {
  const fd = fs.openSync(file, 'r'), bytes = Buffer.allocUnsafe(length);
  try {
    if (fs.readSync(fd, bytes) !== length) throw new Error('Short Zotero read');
    return bytes;
  } finally { fs.closeSync(fd); }
}

// Spilled rollback writes can already be in the main file. Only a missing,
// truncated or zeroed (PERSIST) journal is safe to ignore.
function coldJournal(file: string) {
  const journal = fs.statSync(file + '-journal', { bigint: true, throwIfNoEntry: false });
  if (journal?.size && prefix(file + '-journal', 28).some(byte => byte !== 0)) throw new Error('Zotero journal is active');
  return journal;
}

function fingerprint(file: string, length: number) {
  const fd = fs.openSync(file, 'r');
  try {
    const hash = createHash('sha256'), chunk = Buffer.allocUnsafe(Math.min(length, 65536));
    for (let offset = 0; offset < length;) {
      const count = fs.readSync(fd, chunk, 0, Math.min(chunk.length, length - offset), offset);
      if (!count) throw new Error('Zotero database truncated during read');
      hash.update(chunk.subarray(0, count));
      offset += count;
    }
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

// A checkpoint within the same WAL generation only backfills pages already
// covered by the log. A reset changes the salts. Appends can reuse space and
// file times can lag on Windows, so include the log contents in the stamp.
export function zoteroStamp(location: { dataDir: string; base?: string | null }) {
  const stamps = ['zotero.sqlite', 'better-bibtex.sqlite'].map(name => {
    const file = path.join(location.dataDir, name);
    const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
    if (!stat) return null;
    const header = prefix(file, 100).toString('hex');
    const wal = fs.statSync(file + '-wal', { throwIfNoEntry: false });
    const log = wal && fingerprint(file + '-wal', wal.size);
    const journal = coldJournal(file);
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, header, log, journal?.mtimeNs, journal?.ctimeNs].join(':');
  });
  return JSON.stringify([location.dataDir, location.base, stamps]);
}
