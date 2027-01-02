import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { CacheClearResult, CacheSettings, CacheSettingsState, RecoveryDraft, RecoveryDraftFile } from '../shared.ts';
import { DATA } from './paths.ts';
import type { Store } from './store.ts';

const PREFERENCE = 'cache-settings';
const DRAFT_PREFIX = 'papilot-recovery-';
const DEFAULT_INTERVAL_MINUTES = 10;
const MAX_INTERVAL_MINUTES = 120;
const MAX_DRAFT_FILE_BYTES = 32 * 1024 * 1024;

export const defaultCacheDirectory = () => path.join(DATA, 'cache', 'auto-recovery');

export function readCacheSettings(store: Pick<Store, 'preference'>): CacheSettings {
  const saved = store.preference<Partial<CacheSettings>>(PREFERENCE);
  return {
    enabled: typeof saved?.enabled === 'boolean' ? saved.enabled : true,
    intervalMinutes: Number.isInteger(saved?.intervalMinutes) && saved!.intervalMinutes! >= 1 && saved!.intervalMinutes! <= MAX_INTERVAL_MINUTES ? saved!.intervalMinutes! : DEFAULT_INTERVAL_MINUTES,
    directory: typeof saved?.directory === 'string' ? saved.directory : '',
    keepOnClose: typeof saved?.keepOnClose === 'boolean' ? saved.keepOnClose : true,
  };
}

export function resolveCacheDirectory(settings: Pick<CacheSettings, 'directory'>): string {
  const directory = settings.directory.trim();
  if (!directory) return defaultCacheDirectory();
  return path.isAbsolute(directory) ? path.normalize(directory) : path.resolve(DATA, directory);
}

export function validateCacheSettings(input: unknown): CacheSettings {
  if (!input || typeof input !== 'object') throw new Error('Send cache settings.');
  const body = input as Record<string, unknown>;
  if (typeof body.enabled !== 'boolean') throw new Error('Send enabled as true or false.');
  if (!Number.isInteger(body.intervalMinutes) || (body.intervalMinutes as number) < 1 || (body.intervalMinutes as number) > MAX_INTERVAL_MINUTES) {
    throw new Error(`Send intervalMinutes as a whole number from 1 to ${MAX_INTERVAL_MINUTES}.`);
  }
  if (typeof body.keepOnClose !== 'boolean') throw new Error('Send keepOnClose as true or false.');
  if (typeof body.directory !== 'string' || body.directory.length > 4000 || body.directory.includes('\0')) {
    throw new Error('Choose a valid cache folder.');
  }
  const directory = body.directory.trim();
  return {
    enabled: body.enabled,
    intervalMinutes: body.intervalMinutes as number,
    directory: directory ? (path.isAbsolute(directory) ? path.normalize(directory) : path.resolve(DATA, directory)) : '',
    keepOnClose: body.keepOnClose,
  };
}

function ensureCacheDirectory(directory: string) {
  try {
    fs.mkdirSync(directory, { recursive: true });
    fs.accessSync(directory, fs.constants.R_OK | fs.constants.W_OK);
  } catch {
    throw new Error('Could not use this cache folder. Choose a folder Papilot can write to.');
  }
  return directory;
}

export function saveCacheSettings(store: Pick<Store, 'preference' | 'savePreference'>, input: unknown): CacheSettingsState {
  const next = validateCacheSettings(input);
  ensureCacheDirectory(resolveCacheDirectory(next));
  store.savePreference(PREFERENCE, next);
  return cacheState(store);
}

function draftPrefixFiles(directory: string): string[] {
  let entries: string[];
  try { entries = fs.readdirSync(directory); } catch { return []; }
  return entries.filter(name => name.startsWith(DRAFT_PREFIX) && name.endsWith('.json')).map(name => path.join(directory, name));
}

function draftUsage(directory: string) {
  let draftCount = 0, draftSize = 0;
  for (const file of draftPrefixFiles(directory)) {
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile()) continue;
      draftCount++;
      draftSize += stat.size;
    } catch { /* A draft removed while counting. */ }
  }
  return { draftCount, draftSize };
}

export function cacheState(store: Pick<Store, 'preference'>): CacheSettingsState {
  const settings = readCacheSettings(store);
  const resolvedDirectory = resolveCacheDirectory(settings);
  return { ...settings, defaultDirectory: defaultCacheDirectory(), resolvedDirectory, ...draftUsage(resolvedDirectory) };
}

function draftFile(directory: string, projectId: string) {
  return path.join(directory, `${DRAFT_PREFIX}${projectId.replace(/[^\w-]/g, '_')}.json`);
}

export function readRecoveryDraft(store: Pick<Store, 'preference'>, projectId: string): RecoveryDraft | null {
  const file = draftFile(resolveCacheDirectory(readCacheSettings(store)), projectId);
  let text: string;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
  try {
    const value = JSON.parse(text) as Partial<RecoveryDraft>;
    if (!value || !Number.isFinite(value.savedAt) || typeof value.document !== 'string' || !Array.isArray(value.files)) return null;
    const files = value.files.filter((item): item is RecoveryDraftFile => Boolean(item) && typeof item.file === 'string' && typeof item.text === 'string' && typeof item.revision === 'string');
    if (!files.length) return null;
    return { savedAt: value.savedAt as number, document: value.document, files };
  } catch {
    return null;
  }
}

function writeAtomic(file: string, data: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, data, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temporary, file);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

export function saveRecoveryDraft(store: Pick<Store, 'preference'>, projectId: string, input: unknown): RecoveryDraft | null {
  const body = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  if (typeof body.document !== 'string' || !body.document || body.document.length > 1024 || body.document.includes('\0')) throw new Error('Invalid recovery draft.');
  if (!Array.isArray(body.files) || body.files.length > 200) throw new Error('Invalid recovery draft.');
  const seen = new Set<string>();
  const files: RecoveryDraftFile[] = body.files.map(item => {
    const file = (item as Record<string, unknown> | null)?.file, text = (item as Record<string, unknown> | null)?.text, revision = (item as Record<string, unknown> | null)?.revision;
    if (typeof file !== 'string' || !file || file.length > 1000 || file.includes('\0') || seen.has(file)
      || typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_DRAFT_FILE_BYTES || text.includes('\0')
      || typeof revision !== 'string' || !/^[0-9a-f]{64}$/.test(revision)) throw new Error('Invalid recovery draft.');
    seen.add(file);
    return { file, text, revision };
  });
  if (!files.length) {
    clearRecoveryDraft(store, projectId);
    return null;
  }
  const directory = ensureCacheDirectory(resolveCacheDirectory(readCacheSettings(store)));
  const draft: RecoveryDraft = { savedAt: Date.now(), document: body.document, files };
  writeAtomic(draftFile(directory, projectId), JSON.stringify(draft));
  return draft;
}

export function clearRecoveryDraft(store: Pick<Store, 'preference'>, projectId: string) {
  const file = draftFile(resolveCacheDirectory(readCacheSettings(store)), projectId);
  try { fs.rmSync(file, { force: true }); } catch { /* Nothing to clear. */ }
}

export function clearRecoveryDrafts(store: Pick<Store, 'preference'>): CacheSettingsState {
  const directory = resolveCacheDirectory(readCacheSettings(store));
  for (const file of draftPrefixFiles(directory)) {
    try { fs.rmSync(file, { force: true }); } catch { /* Leave a file another process still holds. */ }
  }
  return cacheState(store);
}

const PROJECT_CACHE_SECTIONS = ['builds', 'renders', 'option-previews', 'mixed-previews'];
const RECENT_CACHE_GRACE_MS = 30_000;

function emptyClearResult(): CacheClearResult {
  return { freedBytes: 0, removed: 0, skipped: 0 };
}

// A custom recovery folder can sit under any cache entry, even after the
// author switches folders. Never recursively delete an entry containing a
// draft or a pending atomic draft write. Only the draft controls remove them.
function removableBytes(target: string): number | null {
  if (path.basename(target).startsWith(DRAFT_PREFIX)) return null;
  let stat: fs.Stats;
  try { stat = fs.lstatSync(target); } catch { return null; }
  if (stat.isSymbolicLink()) return 0;
  if (stat.isFile()) return stat.size;
  if (!stat.isDirectory()) return 0;
  let total = 0;
  try {
    for (const name of fs.readdirSync(target)) {
      const bytes = removableBytes(path.join(target, name));
      if (bytes === null) return null;
      total += bytes;
    }
  } catch { return null; }
  return total;
}

function removeEntry(target: string): boolean {
  try {
    if (fs.lstatSync(target).isSymbolicLink()) fs.unlinkSync(target);
    else fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    return true;
  } catch { return false; }
}

function isRecent(target: string, now: number) {
  try { return now - fs.lstatSync(target).mtimeMs < RECENT_CACHE_GRACE_MS; } catch { return false; }
}

function clearContainer(container: string, keep: Set<string>, keepPrefixes: Set<string>, result: CacheClearResult, now: number) {
  let stat: fs.Stats;
  try { stat = fs.lstatSync(container); } catch { return; }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return;
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(container, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (keep.has(entry.name) || [...keepPrefixes].some(prefix => entry.name.startsWith(prefix + '.'))) {
      result.skipped++;
      continue;
    }
    const full = path.join(container, entry.name);
    // A lock target with a live lock directory beside it is kept. An old
    // orphan left by a finished build is just another cache marker.
    if (entry.name.endsWith('.lock')) {
      if (fs.existsSync(full + '.lock') || isRecent(full, now)) result.skipped++;
      else {
        const bytes = removableBytes(full);
        if (bytes !== null && removeEntry(full)) { result.removed++; result.freedBytes += bytes; }
        else result.skipped++;
      }
      continue;
    }
    if (isRecent(full, now)) {
      result.skipped++;
      continue;
    }
    const bytes = removableBytes(full);
    if (bytes === null || !removeEntry(full)) {
      result.skipped++;
      continue;
    }
    result.removed++;
    result.freedBytes += bytes;
    // Drop the empty lock target of a build folder that was just cleared.
    if (entry.isDirectory() && !fs.existsSync(full + '.lock.lock')) {
      try { fs.rmSync(full + '.lock', { force: true }); } catch { /* A live lock keeps its target. */ }
    }
  }
}

/** Clears a paper's derived build and review caches while leaving the sources,
 *  Git state, task data and any build currently used for reading untouched. */
export function clearProjectCache(cacheRoot: string, protectedPaths: string[]): CacheClearResult {
  const result = emptyClearResult();
  let stat: fs.Stats;
  try { stat = fs.lstatSync(cacheRoot); } catch { return result; }
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('The project cache folder cannot be cleared safely.');
  const protectedSections = new Map<string, Set<string>>();
  for (const protectedPath of protectedPaths) {
    const relative = path.relative(cacheRoot, path.resolve(protectedPath));
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) continue;
    const [section, entry] = relative.split(path.sep);
    if (!section || !entry) continue;
    const entries = protectedSections.get(section) ?? new Set<string>();
    entries.add(entry);
    protectedSections.set(section, entries);
  }
  const now = Date.now();
  for (const section of PROJECT_CACHE_SECTIONS) {
    const entries = protectedSections.get(section) ?? new Set<string>();
    const container = path.join(cacheRoot, section);
    let sectionStat: fs.Stats;
    try { sectionStat = fs.lstatSync(container); } catch { continue; }
    if (!sectionStat.isDirectory() || sectionStat.isSymbolicLink()) continue;
    clearContainer(container, entries, entries, result, now);
  }
  return result;
}

/** Clears derived application caches under Papilot's data folder. Papers,
 *  settings, library PDFs and AutoRecover drafts are never touched. */
export function clearSystemCache(dataDirectory = DATA): CacheClearResult {
  const result = emptyClearResult();
  const now = Date.now();
  clearContainer(path.join(dataDirectory, 'cache'), new Set(['auto-recovery']), new Set(), result, now);
  clearContainer(path.join(dataDirectory, 'library', 'text'), new Set(), new Set(), result, now);
  return result;
}
