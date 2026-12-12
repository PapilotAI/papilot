import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { ConnectSettingsSyncScopes, ConnectSettingsSyncState } from '../../shared.ts';
import type { ActivityEventKind, ActivityEventRow } from '../activity.ts';
import type { Store } from '../store.ts';
import type { Memory } from '../memory.ts';
import { CHATGPT_PRO_ENABLED } from '../manual-agent.ts';
import { SkillLibrary } from '../skill-library.ts';
import { parseSkill, skillFiles, SKILL_NAME } from '../skills.ts';

export const SYNCED_CLIENT_PREFERENCE_KEYS = [
  'papilot:language',
  'papilot:theme',
  'papilot:appearance',
  'papilot:editor-font-size',
  'papilot:notifications',
  'papilot:review:references',
  'papilot:advanced-git',
  'papilot:commit-message-language',
  'papilot:commit-message-agent',
  'papilot:conflict-resolution-agent',
  'papilot:note-sort',
  'papilot:agent',
] as const;

export const SYNCED_CLIENT_SHORTCUT_KEYS = [
  'papilot:review:shortcuts',
  'papilot:review:shortcut-bindings',
] as const;

export const SYNCED_SERVER_PREFERENCE_KEYS = [
  'indirect-changes',
  'note-alternatives',
  'note-alternative-range',
  'memory-learning',
  'memory-language',
  'quick-model',
  'agents-off',
  'hidden-models',
  'collaboration',
  'collaboration-settings',
  CHATGPT_PRO_ENABLED,
  'chatgpt-pro-auto-sync-github',
  'chatgpt-pro-executor',
] as const;

const CLIENT_PREFERENCE_SET = new Set<string>(SYNCED_CLIENT_PREFERENCE_KEYS);
const CLIENT_SHORTCUT_SET = new Set<string>(SYNCED_CLIENT_SHORTCUT_KEYS);
const SERVER_PREFERENCE_SET = new Set<string>(SYNCED_SERVER_PREFERENCE_KEYS);

const MAX_CLIENT_VALUE_BYTES = 32 * 1024;
const MAX_MEMORY_BYTES = 128 * 1024;
const MAX_SKILL_COUNT = 64;
const MAX_SKILLS_TOTAL_BYTES = 256 * 1024;
const ACTIVITY_SYNC_BATCH_SIZE = 500;

const VALID_ACTIVITY_KINDS = new Set<ActivityEventKind>([
  'task_started',
  'agent_turn',
  'token_usage',
  'review_decision',
  'annotation_created',
  'annotations_sent',
  'task_delivered',
  'git_commit',
]);

interface RelayActivityEventWire {
  seq: number;
  key: string;
  at: number;
  kind: string;
  projectId: string | null;
  projectName: string | null;
  taskId: string | null;
  agent: string | null;
  model: string | null;
  undoneAt: number | null;
  data: Record<string, unknown>;
  sourceDevice: string | null;
  updatedAt: string;
}

interface RelayActivityPullResponse {
  events: RelayActivityEventWire[];
  nextSeq: number;
  hasMore: boolean;
  totalCount: number;
}

export interface CloudSettingsSyncPayload {
  schemaVersion: 1;
  preferences?: {
    client: Record<string, string | null>;
    server: Record<string, unknown>;
  };
  shortcuts?: {
    client: Record<string, string | null>;
  };
  quickNotes?: unknown;
  memory?: string;
  skills?: Record<string, string>;
}

interface StoredSyncFile extends ConnectSettingsSyncState {
  accountId: string | null;
  lastSyncedSkillIds: string[];
  lastSyncedPayload: CloudSettingsSyncPayload | null;
  activityLastSeq: number;
}

type LocalReadResult<T> = { ok: true; value: T } | { ok: false; error: string };

export interface RelaySettingsSyncSnapshot {
  version: number;
  payload: Record<string, unknown> | null;
  updatedAt: string | null;
  updatedByDevice: string | null;
}

export type SyncStrategy = 'merge' | 'replace-local' | 'replace-cloud';

export interface CloudSyncPreview {
  hasCloudData: boolean;
  version: number;
  updatedAt: string | null;
  updatedByDevice: string | null;
}

export interface SyncNowResult {
  action: 'pulled' | 'pushed' | 'merged' | 'noop';
  state: ConnectSettingsSyncState;
  appliedClientSettings: Record<string, string | null> | null;
  serverChanged: boolean;
  hasPendingLocalChanges?: boolean;
}

export interface SettingsSyncServiceOptions {
  dataDir: string;
  getRelayUrl: () => string;
  getDeviceLabel: () => string;
  getCloudUserId?: () => string | null;
  getStore: () => Store | null;
  getMemory: () => Memory | null;
  getSkillLibrary: () => SkillLibrary | null;
  onServerPreferencesChanged?: () => void;
  fetcher?: typeof fetch;
}

export function defaultSyncScopes(): ConnectSettingsSyncScopes {
  return {
    preferences: true,
    shortcuts: true,
    quickNotes: true,
    memory: true,
    skills: true,
    statistics: true,
  };
}

function defaultStoredSync(): StoredSyncFile {
  return {
    enabled: false,
    accountId: null,
    scopes: defaultSyncScopes(),
    version: 0,
    lastSyncedAt: null,
    lastSyncedByDevice: null,
    lastError: null,
    lastSyncedSkillIds: [],
    lastSyncedPayload: null,
    activityLastSeq: 0,
  };
}

function decodeJwtSubUnverified(token: string): string | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const json = Buffer.from(parts[1]!, 'base64url').toString('utf8');
    const parsed = JSON.parse(json) as { sub?: unknown };
    return typeof parsed.sub === 'string' && parsed.sub.trim() ? parsed.sub.trim() : null;
  } catch {
    return null;
  }
}

function mergeInitialQuickNotes(local: unknown, remote: unknown): unknown {
  const hasLocal = local !== undefined && local !== null && (!Array.isArray(local) || local.length > 0);
  const hasRemote = remote !== undefined && remote !== null && (!Array.isArray(remote) || remote.length > 0);
  if (!hasLocal) return hasRemote ? remote : null;
  if (!hasRemote) return local;
  if (Array.isArray(local) && Array.isArray(remote)) {
    const seen = new Set<string>();
    const out: unknown[] = [];
    for (const item of remote) {
      const id = item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string'
        ? `id:${(item as { id: string }).id}`
        : `raw:${canonicalStringify(item)}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(item);
    }
    for (const item of local) {
      const id = item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string'
        ? `id:${(item as { id: string }).id}`
        : `raw:${canonicalStringify(item)}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(item);
    }
    return out;
  }
  return remote;
}

function atomicWriteJson(filePath: string, data: unknown) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tempPath, filePath);
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
}

function sanitizeClientMap(
  input: unknown,
  allowedKeys: Set<string>,
): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  if (!input || typeof input !== 'object') return out;
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (!allowedKeys.has(key)) continue;
    if (value === null) {
      out[key] = null;
    } else if (typeof value === 'string') {
      if (Buffer.byteLength(value, 'utf8') <= MAX_CLIENT_VALUE_BYTES) {
        out[key] = value;
      }
    }
  }
  return out;
}

function sanitizeServerPreferences(input: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!input || typeof input !== 'object') return out;
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (!SERVER_PREFERENCE_SET.has(key)) continue;
    out[key] = value;
  }
  return out;
}

function sanitizeMemoryText(input: unknown): string | undefined {
  if (typeof input !== 'string') return undefined;
  if (input.includes('\0')) return undefined;
  if (Buffer.byteLength(input, 'utf8') > MAX_MEMORY_BYTES) return undefined;
  return input;
}

function sanitizeSkillsMap(input: unknown): Record<string, string> | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  let totalBytes = 0;
  for (const [id, value] of Object.entries(input as Record<string, unknown>)) {
    if (count >= MAX_SKILL_COUNT) break;
    if (!SKILL_NAME.test(id)) continue;
    if (typeof value !== 'string' || !value.trim() || value.includes('\0')) continue;
    if (!parseSkill(value, id, 'user')) continue;
    const bytes = Buffer.byteLength(value, 'utf8');
    if (totalBytes + bytes > MAX_SKILLS_TOTAL_BYTES) continue;
    out[id] = value;
    count += 1;
    totalBytes += bytes;
  }
  return out;
}

export function sanitizeCloudPayload(raw: unknown): CloudSettingsSyncPayload {
  const result: CloudSettingsSyncPayload = { schemaVersion: 1 };
  if (!raw || typeof raw !== 'object') return result;
  const record = raw as Record<string, unknown>;

  if (record.preferences && typeof record.preferences === 'object') {
    const prefs = record.preferences as Record<string, unknown>;
    result.preferences = {
      client: sanitizeClientMap(prefs.client, CLIENT_PREFERENCE_SET),
      server: sanitizeServerPreferences(prefs.server),
    };
  }
  if (record.shortcuts && typeof record.shortcuts === 'object') {
    const shortcuts = record.shortcuts as Record<string, unknown>;
    result.shortcuts = {
      client: sanitizeClientMap(shortcuts.client, CLIENT_SHORTCUT_SET),
    };
  }
  if (Object.prototype.hasOwnProperty.call(record, 'quickNotes')) {
    if (record.quickNotes === null || (Array.isArray(record.quickNotes) && record.quickNotes.length <= 32)) {
      result.quickNotes = record.quickNotes;
    }
  }
  const memory = sanitizeMemoryText(record.memory);
  if (memory !== undefined) {
    result.memory = memory;
  }
  const skills = sanitizeSkillsMap(record.skills);
  if (skills !== undefined) {
    result.skills = skills;
  }
  return result;
}

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalStringify(v)}`).join(',')}}`;
}

function isSafeRegularPath(file: string, root: string): boolean {
  const boundary = path.resolve(root);
  const target = path.resolve(file);
  if (!target.startsWith(boundary + path.sep)) return false;
  let cursor = boundary;
  for (const part of ['', ...path.relative(boundary, target).split(path.sep)]) {
    if (part) cursor = path.join(cursor, part);
    try {
      const stat = fs.lstatSync(cursor);
      if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1)) return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
  }
  return true;
}

export class SettingsSyncService {
  private readonly filePath: string;
  private readonly getRelayUrl: () => string;
  private readonly getDeviceLabel: () => string;
  private readonly getCloudUserId?: () => string | null;
  private readonly getStore: () => Store | null;
  private readonly getMemory: () => Memory | null;
  private readonly getSkillLibrary: () => SkillLibrary | null;
  private readonly onServerPreferencesChanged?: () => void;
  private readonly fetcher: typeof fetch;
  private queue: Promise<unknown> = Promise.resolve();
  private fileCache: StoredSyncFile | null = null;
  private syncGeneration = 0;

  constructor(options: SettingsSyncServiceOptions) {
    this.filePath = path.join(options.dataDir, 'connect', 'settings-sync.json');
    this.getRelayUrl = options.getRelayUrl;
    this.getDeviceLabel = options.getDeviceLabel;
    this.getCloudUserId = options.getCloudUserId;
    this.getStore = options.getStore;
    this.getMemory = options.getMemory;
    this.getSkillLibrary = options.getSkillLibrary;
    this.onServerPreferencesChanged = options.onServerPreferencesChanged;
    this.fetcher = options.fetcher ?? fetch;
  }

  private resolveAccountId(clerkToken: string): string {
    const jwtSub = decodeJwtSubUnverified(clerkToken);
    if (jwtSub) return jwtSub;
    const fromSession = this.getCloudUserId?.()?.trim();
    if (fromSession) return fromSession;
    return `tok:${createHash('sha256').update(clerkToken).digest('hex').slice(0, 24)}`;
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private loadFile(): StoredSyncFile {
    if (this.fileCache) {
      return {
        ...this.fileCache,
        scopes: { ...this.fileCache.scopes },
        lastSyncedSkillIds: [...this.fileCache.lastSyncedSkillIds],
      };
    }
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<StoredSyncFile>;
      const defaults = defaultStoredSync();
      const loaded: StoredSyncFile = {
        enabled: Boolean(raw.enabled),
        accountId: typeof raw.accountId === 'string' && raw.accountId.trim() ? raw.accountId.trim() : null,
        scopes: {
          preferences: raw.scopes?.preferences ?? defaults.scopes.preferences,
          shortcuts: raw.scopes?.shortcuts ?? defaults.scopes.shortcuts,
          quickNotes: raw.scopes?.quickNotes ?? defaults.scopes.quickNotes,
          memory: raw.scopes?.memory ?? defaults.scopes.memory,
          skills: raw.scopes?.skills ?? defaults.scopes.skills,
          statistics: raw.scopes?.statistics ?? defaults.scopes.statistics,
        },
        version: typeof raw.version === 'number' && Number.isInteger(raw.version) && raw.version >= 0 ? raw.version : 0,
        lastSyncedAt: typeof raw.lastSyncedAt === 'string' ? raw.lastSyncedAt : null,
        lastSyncedByDevice: typeof raw.lastSyncedByDevice === 'string' ? raw.lastSyncedByDevice : null,
        lastError: typeof raw.lastError === 'string' ? raw.lastError : null,
        lastSyncedSkillIds: Array.isArray(raw.lastSyncedSkillIds)
          ? raw.lastSyncedSkillIds.filter((id): id is string => typeof id === 'string' && SKILL_NAME.test(id))
          : [],
        lastSyncedPayload: raw.lastSyncedPayload && typeof raw.lastSyncedPayload === 'object'
          ? sanitizeCloudPayload(raw.lastSyncedPayload)
          : null,
        activityLastSeq: typeof raw.activityLastSeq === 'number' && Number.isInteger(raw.activityLastSeq) && raw.activityLastSeq >= 0
          ? raw.activityLastSeq
          : 0,
      };
      this.fileCache = loaded;
      return {
        ...loaded,
        scopes: { ...loaded.scopes },
        lastSyncedSkillIds: [...loaded.lastSyncedSkillIds],
      };
    } catch {
      const defaults = defaultStoredSync();
      this.fileCache = defaults;
      return { ...defaults, scopes: { ...defaults.scopes }, lastSyncedSkillIds: [] };
    }
  }

  private saveFile(next: StoredSyncFile, preserveLatestConfig = false, forceEnable = false): ConnectSettingsSyncState {
    const latest = preserveLatestConfig && this.fileCache ? this.fileCache : null;
    const merged: StoredSyncFile = latest
      ? { ...next, enabled: forceEnable ? true : latest.enabled, scopes: { ...latest.scopes } }
      : { ...next, ...(forceEnable ? { enabled: true } : {}) };
    atomicWriteJson(this.filePath, merged);
    this.fileCache = {
      ...merged,
      scopes: { ...merged.scopes },
      lastSyncedSkillIds: [...merged.lastSyncedSkillIds],
    };
    return this.toPublicState(merged);
  }

  private toPublicState(file: StoredSyncFile): ConnectSettingsSyncState {
    return {
      enabled: file.enabled,
      scopes: { ...file.scopes },
      version: file.version,
      lastSyncedAt: file.lastSyncedAt,
      lastSyncedByDevice: file.lastSyncedByDevice,
      lastError: file.lastError,
    };
  }

  status(): ConnectSettingsSyncState {
    return this.toPublicState(this.loadFile());
  }

  updateConfig(input: {
    enabled?: boolean;
    scopes?: Partial<ConnectSettingsSyncScopes>;
  }): ConnectSettingsSyncState {
    const current = this.loadFile();
    const nextScopes: ConnectSettingsSyncScopes = {
      preferences: input.scopes?.preferences ?? current.scopes.preferences,
      shortcuts: input.scopes?.shortcuts ?? current.scopes.shortcuts,
      quickNotes: input.scopes?.quickNotes ?? current.scopes.quickNotes,
      memory: input.scopes?.memory ?? current.scopes.memory,
      skills: input.scopes?.skills ?? current.scopes.skills,
      statistics: input.scopes?.statistics ?? current.scopes.statistics,
    };
    const anyScopeChanged =
      current.scopes.preferences !== nextScopes.preferences ||
      current.scopes.shortcuts !== nextScopes.shortcuts ||
      current.scopes.quickNotes !== nextScopes.quickNotes ||
      current.scopes.memory !== nextScopes.memory ||
      current.scopes.skills !== nextScopes.skills ||
      current.scopes.statistics !== nextScopes.statistics;
    const reenabledSnapshotScope =
      (!current.scopes.preferences && nextScopes.preferences) ||
      (!current.scopes.shortcuts && nextScopes.shortcuts) ||
      (!current.scopes.quickNotes && nextScopes.quickNotes) ||
      (!current.scopes.memory && nextScopes.memory) ||
      (!current.scopes.skills && nextScopes.skills);
    if (reenabledSnapshotScope || anyScopeChanged || input.enabled === false) {
      // Cancel any in-flight sync so disabling sync or toggling a scope cannot overwrite
      // local or cloud data with a stale run, and reset baseline on re-enabled scopes.
      this.syncGeneration += 1;
    }
    const next: StoredSyncFile = {
      ...current,
      enabled: input.enabled ?? current.enabled,
      scopes: nextScopes,
      ...(reenabledSnapshotScope ? {
        version: 0,
        lastSyncedPayload: null,
        ...(!current.scopes.skills && nextScopes.skills ? { lastSyncedSkillIds: [] } : {}),
      } : {}),
      lastError: input.enabled === false ? null : current.lastError,
    };
    return this.saveFile(next);
  }

  resetSyncCursor(): ConnectSettingsSyncState {
    this.syncGeneration += 1;
    const current = this.loadFile();
    this.getStore()?.clearImportedActivity();
    return this.saveFile({
      ...current,
      enabled: false,
      accountId: null,
      version: 0,
      lastSyncedAt: null,
      lastSyncedByDevice: null,
      lastError: null,
      lastSyncedSkillIds: [],
      lastSyncedPayload: null,
      activityLastSeq: 0,
    });
  }

  private readLocalServerPreferences(): Record<string, unknown> {
    const store = this.getStore();
    if (!store) return {};
    const out: Record<string, unknown> = {};
    for (const key of SYNCED_SERVER_PREFERENCE_KEYS) {
      const value = store.preference(key);
      if (value !== undefined) out[key] = value;
    }
    return out;
  }

  private applyLocalServerPreferences(prefs: Record<string, unknown>): boolean {
    const store = this.getStore();
    if (!store) return false;
    let changed = false;
    for (const key of SYNCED_SERVER_PREFERENCE_KEYS) {
      const hasIncoming = Object.prototype.hasOwnProperty.call(prefs, key);
      const next = hasIncoming ? prefs[key] : undefined;
      const current = store.preference(key);
      if (canonicalStringify(current) !== canonicalStringify(next)) {
        store.savePreference(key, next);
        changed = true;
      }
    }
    if (changed) this.onServerPreferencesChanged?.();
    return changed;
  }

  private readLocalQuickNotes(): unknown {
    const store = this.getStore();
    if (!store) return undefined;
    return store.preference('quick-notes');
  }

  private applyLocalQuickNotes(value: unknown): boolean {
    const store = this.getStore();
    if (!store) return false;
    const normalized = value === null ? undefined : value;
    const current = store.preference('quick-notes');
    if (canonicalStringify(current) === canonicalStringify(normalized)) return false;
    store.savePreference('quick-notes', normalized);
    return true;
  }

  private personalMemoryPath(): string | null {
    const memory = this.getMemory();
    if (!memory) return null;
    return path.join(memory.roots.user, memory.roots.file || 'memory.md');
  }

  private readLocalMemory(): LocalReadResult<string> {
    const file = this.personalMemoryPath();
    if (!file) return { ok: true, value: '' };
    try {
      const text = fs.readFileSync(file, 'utf8');
      const sanitized = sanitizeMemoryText(text);
      if (sanitized === undefined) {
        return { ok: false, error: 'Personal memory exceeds the sync size limit.' };
      }
      return { ok: true, value: sanitized };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { ok: true, value: '' };
      }
      return { ok: false, error: 'Could not read personal memory for sync.' };
    }
  }

  private applyLocalMemory(text: string): boolean {
    const file = this.personalMemoryPath();
    if (!file) return false;
    const current = this.readLocalMemory();
    if (current.ok && current.value === text) return false;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let target = file;
    try { target = fs.realpathSync(file); } catch { /* New personal memory file. */ }
    const temporary = path.join(path.dirname(target), `.memory-sync-${randomUUID()}.tmp`);
    let mode = 0o600;
    try { mode = fs.statSync(target).mode & 0o777; } catch { /* New file. */ }
    try {
      fs.writeFileSync(temporary, text, { flag: 'wx', mode });
      fs.renameSync(temporary, target);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
    return true;
  }

  private readLocalUserSkills(): LocalReadResult<Record<string, string>> {
    const library = this.getSkillLibrary();
    if (!library) return { ok: true, value: {} };
    const root = library.roots.user;
    const out: Record<string, string> = {};
    let count = 0;
    let totalBytes = 0;
    for (const { id, file } of skillFiles(root)) {
      if (!SKILL_NAME.test(id)) continue;
      if (!isSafeRegularPath(file, root)) {
        return { ok: false, error: 'Could not read all personal skills for sync.' };
      }
      let content: string;
      try {
        content = fs.readFileSync(file, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
        return { ok: false, error: 'Could not read all personal skills for sync.' };
      }
      if (!content.trim() || content.includes('\0')) continue;
      if (!parseSkill(content, id, 'user')) continue;
      if (count >= MAX_SKILL_COUNT) {
        return { ok: false, error: 'Personal skills exceed the sync count limit.' };
      }
      const bytes = Buffer.byteLength(content, 'utf8');
      if (totalBytes + bytes > MAX_SKILLS_TOTAL_BYTES) {
        return { ok: false, error: 'Personal skills exceed the sync size limit.' };
      }
      out[id] = content;
      count += 1;
      totalBytes += bytes;
    }
    return { ok: true, value: out };
  }

  private applyLocalUserSkills(
    incoming: Record<string, string>,
    previouslySyncedIds: string[],
    allowRemoval: boolean,
    replaceAll = false,
  ): boolean {
    const library = this.getSkillLibrary();
    if (!library) return false;
    const root = library.roots.user;
    let changed = false;

    for (const [id, content] of Object.entries(incoming)) {
      if (!SKILL_NAME.test(id)) continue;
      if (!parseSkill(content, id, 'user')) continue;
      const existingMatches = skillFiles(root).filter(entry => entry.id === id && fs.existsSync(entry.file));
      const target = existingMatches[0]?.file || path.join(root, id, 'SKILL.md');
      if (!isSafeRegularPath(target, root)) continue;
      let existingContent: string | null = null;
      try { existingContent = fs.readFileSync(target, 'utf8'); } catch { /* New skill. */ }
      if (existingContent === content) continue;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const temporary = path.join(path.dirname(target), `.skill-sync-${randomUUID()}.tmp`);
      let mode = 0o600;
      try { mode = fs.statSync(target).mode & 0o777; } catch { /* New file. */ }
      try {
        fs.writeFileSync(temporary, content, { flag: 'wx', mode });
        fs.renameSync(temporary, target);
      } finally {
        fs.rmSync(temporary, { force: true });
      }
      changed = true;
    }

    if (allowRemoval || replaceAll) {
      const incomingSet = new Set(Object.keys(incoming));
      const removalIds = replaceAll
        ? [...new Set(skillFiles(root).map(entry => entry.id).filter(id => SKILL_NAME.test(id)))]
        : previouslySyncedIds;
      for (const oldId of removalIds) {
        if (incomingSet.has(oldId)) continue;
        const existingMatches = skillFiles(root).filter(entry => entry.id === oldId && fs.existsSync(entry.file));
        for (const match of existingMatches) {
          if (!isSafeRegularPath(match.file, root)) continue;
          try {
            fs.unlinkSync(match.file);
            if (match.folder && fs.readdirSync(match.folder).length === 0) fs.rmdirSync(match.folder);
            changed = true;
          } catch {
            // Ignore already removed files.
          }
        }
      }
    }

    return changed;
  }

  private async fetchCloudSnapshot(clerkToken: string): Promise<RelaySettingsSyncSnapshot> {
    const relayUrl = this.getRelayUrl().replace(/\/+$/, '');
    if (!relayUrl) throw new Error('Papilot Connect relay URL is not configured.');
    const response = await this.fetcher(`${relayUrl}/v1/client/settings-sync`, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${clerkToken}`,
        accept: 'application/json',
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(25_000),
    });
    if (response.status === 401) {
      throw Object.assign(new Error('Sign in to Papilot Connect to sync settings.'), { statusCode: 401 });
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw Object.assign(new Error(text || `Settings sync failed (${response.status}).`), { statusCode: 502 });
    }
    const data = await response.json() as Partial<RelaySettingsSyncSnapshot>;
    return {
      version: typeof data.version === 'number' ? data.version : 0,
      payload: data.payload && typeof data.payload === 'object' ? data.payload as Record<string, unknown> : null,
      updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : null,
      updatedByDevice: typeof data.updatedByDevice === 'string' ? data.updatedByDevice : null,
    };
  }

  private async pushCloudSnapshot(
    clerkToken: string,
    body: {
      expectedVersion: number;
      updatedByDevice: string;
      payload: CloudSettingsSyncPayload;
    },
  ): Promise<
    | { ok: true; version: number; updatedAt: string; updatedByDevice: string | null }
    | { ok: false; conflict: RelaySettingsSyncSnapshot }
  > {
    const relayUrl = this.getRelayUrl().replace(/\/+$/, '');
    if (!relayUrl) throw new Error('Papilot Connect relay URL is not configured.');
    const response = await this.fetcher(`${relayUrl}/v1/client/settings-sync`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${clerkToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(body),
      redirect: 'manual',
      signal: AbortSignal.timeout(25_000),
    });
    if (response.status === 409) {
      const data = await response.json().catch(() => ({})) as Partial<RelaySettingsSyncSnapshot>;
      return {
        ok: false,
        conflict: {
          version: typeof data.version === 'number' ? data.version : 0,
          payload: data.payload && typeof data.payload === 'object' ? data.payload as Record<string, unknown> : null,
          updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : null,
          updatedByDevice: typeof data.updatedByDevice === 'string' ? data.updatedByDevice : null,
        },
      };
    }
    if (response.status === 413) {
      throw Object.assign(new Error('Synced settings exceed the cloud size limit (512 KB).'), { statusCode: 413 });
    }
    if (response.status === 401) {
      throw Object.assign(new Error('Sign in to Papilot Connect to sync settings.'), { statusCode: 401 });
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw Object.assign(new Error(text || `Settings sync failed (${response.status}).`), { statusCode: 502 });
    }
    const data = await response.json() as { version: number; updatedAt: string; updatedByDevice: string | null };
    return {
      ok: true,
      version: data.version,
      updatedAt: data.updatedAt,
      updatedByDevice: data.updatedByDevice ?? null,
    };
  }

  private buildPayloadForPush(
    baseRemote: CloudSettingsSyncPayload,
    scopes: ConnectSettingsSyncScopes,
    clientSettings: Record<string, string | null> | undefined,
    preserveRemoteIfLocalEmpty: boolean,
    warnings?: string[],
  ): CloudSettingsSyncPayload {
    const next: CloudSettingsSyncPayload = { ...baseRemote, schemaVersion: 1 };

    if (scopes.preferences) {
      const localClient = clientSettings ? sanitizeClientMap(clientSettings, CLIENT_PREFERENCE_SET) : undefined;
      const localServer = this.readLocalServerPreferences();
      next.preferences = {
        client: localClient ?? baseRemote.preferences?.client ?? {},
        server: localServer,
      };
    }
    if (scopes.shortcuts) {
      const localClient = clientSettings ? sanitizeClientMap(clientSettings, CLIENT_SHORTCUT_SET) : undefined;
      next.shortcuts = {
        client: localClient ?? baseRemote.shortcuts?.client ?? {},
      };
    }
    if (scopes.quickNotes) {
      const localQuickNotes = this.readLocalQuickNotes();
      if (localQuickNotes !== undefined) {
        next.quickNotes = localQuickNotes;
      } else if (!preserveRemoteIfLocalEmpty) {
        next.quickNotes = null;
      }
    }
    if (scopes.memory) {
      const localMemoryRes = this.readLocalMemory();
      if (!localMemoryRes.ok) {
        warnings?.push(localMemoryRes.error);
      } else if (localMemoryRes.value || !preserveRemoteIfLocalEmpty || !baseRemote.memory) {
        next.memory = localMemoryRes.value;
      }
    }
    if (scopes.skills) {
      const localSkillsRes = this.readLocalUserSkills();
      if (!localSkillsRes.ok) {
        warnings?.push(localSkillsRes.error);
      } else {
        next.skills = preserveRemoteIfLocalEmpty && baseRemote.skills
          ? { ...baseRemote.skills, ...localSkillsRes.value }
          : localSkillsRes.value;
      }
    }

    return next;
  }

  private activityEventFingerprint(event: ActivityEventRow): string {
    return canonicalStringify({
      at: Math.round(event.at),
      kind: event.kind,
      projectId: event.projectId ?? null,
      taskId: event.taskId ?? null,
      agent: event.agent ?? null,
      model: event.model ?? null,
      undoneAt: event.undoneAt === null ? null : Math.round(event.undoneAt),
      data: event.data ?? {},
    });
  }

  private async pullCloudActivityPage(
    clerkToken: string,
    afterSeq: number,
    limit: number,
  ): Promise<RelayActivityPullResponse | null> {
    const relayUrl = this.getRelayUrl().replace(/\/+$/, '');
    if (!relayUrl) throw new Error('Papilot Connect relay URL is not configured.');
    const response = await this.fetcher(
      `${relayUrl}/v1/client/activity-sync?afterSeq=${encodeURIComponent(String(afterSeq))}&limit=${encodeURIComponent(String(limit))}`,
      {
        method: 'GET',
        headers: {
          authorization: `Bearer ${clerkToken}`,
          accept: 'application/json',
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(25_000),
      },
    );
    if (response.status === 404) return null;
    if (response.status === 401) {
      throw Object.assign(new Error('Sign in to Papilot Connect to sync settings.'), { statusCode: 401 });
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw Object.assign(new Error(text || `Activity sync failed (${response.status}).`), { statusCode: 502 });
    }
    const raw = await response.json().catch(() => ({})) as Partial<RelayActivityPullResponse>;
    return {
      events: Array.isArray(raw.events) ? raw.events : [],
      nextSeq: typeof raw.nextSeq === 'number' && Number.isFinite(raw.nextSeq) ? raw.nextSeq : afterSeq,
      hasMore: Boolean(raw.hasMore),
      totalCount: typeof raw.totalCount === 'number' && Number.isFinite(raw.totalCount) ? raw.totalCount : 0,
    };
  }

  private async pushCloudActivityBatch(
    clerkToken: string,
    events: Array<{
      key: string;
      at: number;
      kind: string;
      projectId: string | null;
      projectName: string | null;
      taskId: string | null;
      agent: string | null;
      model: string | null;
      undoneAt: number | null;
      data: Record<string, unknown>;
    }>,
  ): Promise<{ accepted: number; latestSeq: number } | null> {
    const relayUrl = this.getRelayUrl().replace(/\/+$/, '');
    if (!relayUrl) throw new Error('Papilot Connect relay URL is not configured.');
    const response = await this.fetcher(`${relayUrl}/v1/client/activity-sync`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${clerkToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        deviceLabel: this.getDeviceLabel(),
        events,
      }),
      redirect: 'manual',
      signal: AbortSignal.timeout(25_000),
    });
    if (response.status === 404) return null;
    if (response.status === 401) {
      throw Object.assign(new Error('Sign in to Papilot Connect to sync settings.'), { statusCode: 401 });
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw Object.assign(new Error(text || `Activity sync failed (${response.status}).`), { statusCode: 502 });
    }
    const raw = await response.json().catch(() => ({})) as { accepted?: number; latestSeq?: number };
    return {
      accepted: typeof raw.accepted === 'number' ? raw.accepted : events.length,
      latestSeq: typeof raw.latestSeq === 'number' ? raw.latestSeq : 0,
    };
  }

  private async deleteCloudActivity(clerkToken: string): Promise<void> {
    const relayUrl = this.getRelayUrl().replace(/\/+$/, '');
    if (!relayUrl) return;
    const response = await this.fetcher(`${relayUrl}/v1/client/activity-sync`, {
      method: 'DELETE',
      headers: {
        authorization: `Bearer ${clerkToken}`,
        accept: 'application/json',
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(25_000),
    });
    if (response.status === 404) return;
    if (response.status === 401) {
      throw Object.assign(new Error('Sign in to Papilot Connect to sync settings.'), { statusCode: 401 });
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw Object.assign(new Error(text || `Activity sync failed (${response.status}).`), { statusCode: 502 });
    }
  }

  private async syncActivityIncremental(
    clerkToken: string,
    file: StoredSyncFile,
    accountId: string,
    pushLocal: boolean,
    isStale: () => boolean,
  ): Promise<{ activityLastSeq: number; importedCount: number; pushedCount: number }> {
    const store = this.getStore();
    if (!file.scopes.statistics || !store || isStale()) {
      return { activityLastSeq: file.activityLastSeq, importedCount: 0, pushedCount: 0 };
    }
    const fp = (event: ActivityEventRow) => this.activityEventFingerprint(event);

    // 1. Pull all new/updated events incrementally in pages of ACTIVITY_SYNC_BATCH_SIZE.
    let cursor = file.activityLastSeq;
    let importedCount = 0;
    const MAX_ACTIVITY_PAGES = 200;
    for (let pageIndex = 0; pageIndex < MAX_ACTIVITY_PAGES; pageIndex += 1) {
      if (isStale()) return { activityLastSeq: cursor, importedCount, pushedCount: 0 };
      const page = await this.pullCloudActivityPage(clerkToken, cursor, ACTIVITY_SYNC_BATCH_SIZE);
      if (!page || isStale()) {
        return { activityLastSeq: cursor, importedCount, pushedCount: 0 };
      }
      if (page.events.length > 0) {
        const rows: ActivityEventRow[] = [];
        for (const wire of page.events) {
          if (!VALID_ACTIVITY_KINDS.has(wire.kind as ActivityEventKind)) continue;
          if (typeof wire.key !== 'string' || !wire.key.trim()) continue;
          if (typeof wire.at !== 'number' || !Number.isFinite(wire.at)) continue;
          if (wire.undoneAt !== null && wire.undoneAt !== undefined && (typeof wire.undoneAt !== 'number' || !Number.isFinite(wire.undoneAt))) continue;
          const data: Record<string, unknown> =
            wire.data && typeof wire.data === 'object' && !Array.isArray(wire.data)
              ? { ...wire.data }
              : {};
          if (wire.projectName && typeof data.projectName !== 'string') {
            data.projectName = wire.projectName;
          }
          rows.push({
            key: wire.key,
            at: wire.at,
            kind: wire.kind as ActivityEventKind,
            projectId: typeof wire.projectId === 'string' ? wire.projectId : null,
            taskId: typeof wire.taskId === 'string' ? wire.taskId : null,
            agent: typeof wire.agent === 'string' ? wire.agent : null,
            model: typeof wire.model === 'string' ? wire.model : null,
            undoneAt: wire.undoneAt === null || wire.undoneAt === undefined ? null : wire.undoneAt,
            data,
          });
        }
        importedCount += store.importSyncedActivityEvents(rows, fp, accountId);
      }
      if (page.nextSeq <= cursor) break;
      cursor = page.nextSeq;
      if (!page.hasMore || page.events.length === 0) break;
    }

    // 2. Push locally unsynced events in batches of ACTIVITY_SYNC_BATCH_SIZE (zero total cap!).
    // Note: never jump `cursor` to `res.latestSeq` here — another device may have written events
    // between our last pull and this push; leaving `cursor` at the last pulled `nextSeq` ensures
    // those concurrent events are picked up on the next pull while our own events deduplicate cleanly.
    let pushedCount = 0;
    if (pushLocal && !isStale()) {
      const projectNames = new Map<string, string>(
        store.projects().map(project => [project.id, project.name]),
      );
      const unsynced = store.unsyncedActivityEvents(fp, accountId);
      for (let i = 0; i < unsynced.length; i += ACTIVITY_SYNC_BATCH_SIZE) {
        if (isStale()) break;
        const slice = unsynced.slice(i, i + ACTIVITY_SYNC_BATCH_SIZE);
        const batch = slice.map(({ event }) => {
          const projectName =
            (event.projectId ? projectNames.get(event.projectId) : undefined) ??
            (typeof event.data?.projectName === 'string' ? event.data.projectName : null);
          return {
            key: event.key,
            at: event.at,
            kind: event.kind,
            projectId: event.projectId ?? null,
            projectName: projectName ?? null,
            taskId: event.taskId ?? null,
            agent: event.agent ?? null,
            model: event.model ?? null,
            undoneAt: event.undoneAt ?? null,
            data: event.data && typeof event.data === 'object' ? event.data : {},
          };
        });
        const res = await this.pushCloudActivityBatch(clerkToken, batch);
        if (!res || isStale()) break;
        store.markActivitySynced(slice.map(({ event, fingerprint }) => ({ key: event.key, fingerprint })), fp, accountId);
        pushedCount += res.accepted;
      }
    }

    return { activityLastSeq: cursor, importedCount, pushedCount };
  }

  private async deleteCloudSnapshot(clerkToken: string): Promise<void> {
    const relayUrl = this.getRelayUrl().replace(/\/+$/, '');
    if (!relayUrl) throw new Error('Papilot Connect relay URL is not configured.');
    const response = await this.fetcher(`${relayUrl}/v1/client/settings-sync`, {
      method: 'DELETE',
      headers: {
        authorization: `Bearer ${clerkToken}`,
        accept: 'application/json',
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(25_000),
    });
    if (response.status === 401) {
      throw Object.assign(new Error('Sign in to Papilot Connect to sync settings.'), { statusCode: 401 });
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw Object.assign(new Error(text || `Settings sync failed (${response.status}).`), { statusCode: 502 });
    }
  }

  async previewCloud(clerkToken: string): Promise<CloudSyncPreview> {
    if (!clerkToken) {
      throw Object.assign(new Error('Sign in to Papilot Connect to sync settings.'), { statusCode: 401 });
    }
    const remote = await this.fetchCloudSnapshot(clerkToken);
    let hasCloudData = remote.version > 0 && Boolean(remote.payload);
    if (!hasCloudData) {
      const activityPeek = await this.pullCloudActivityPage(clerkToken, 0, 1).catch(() => null);
      if (activityPeek && activityPeek.totalCount > 0) {
        hasCloudData = true;
      }
    }
    return {
      hasCloudData,
      version: remote.version,
      updatedAt: remote.updatedAt,
      updatedByDevice: remote.updatedByDevice,
    };
  }

  async clearCloud(clerkToken: string): Promise<ConnectSettingsSyncState> {
    const generation = this.syncGeneration;
    return this.serial(async () => {
      if (this.syncGeneration !== generation) return this.status();
      if (!clerkToken) {
        throw Object.assign(new Error('Sign in to Papilot Connect to sync settings.'), { statusCode: 401 });
      }
      await this.deleteCloudSnapshot(clerkToken);
      if (this.syncGeneration !== generation) return this.status();
      await this.deleteCloudActivity(clerkToken);
      if (this.syncGeneration !== generation) return this.status();
      return this.resetSyncCursor();
    });
  }

  private applyRemotePayload(
    remotePayload: CloudSettingsSyncPayload,
    scopes: ConnectSettingsSyncScopes,
    previouslySyncedSkillIds: string[],
    allowSkillRemoval: boolean,
    replaceAllSkills = false,
  ): { appliedClientSettings: Record<string, string | null> | null; serverChanged: boolean; syncedSkillIds: string[] } {
    let serverChanged = false;
    const appliedClient: Record<string, string | null> = {};
    let hasClientUpdates = false;

    if (scopes.preferences && remotePayload.preferences) {
      if (this.applyLocalServerPreferences(remotePayload.preferences.server)) serverChanged = true;
      for (const [key, value] of Object.entries(remotePayload.preferences.client)) {
        appliedClient[key] = value;
        hasClientUpdates = true;
      }
    }
    if (scopes.shortcuts && remotePayload.shortcuts) {
      for (const [key, value] of Object.entries(remotePayload.shortcuts.client)) {
        appliedClient[key] = value;
        hasClientUpdates = true;
      }
    }
    if (scopes.quickNotes && Object.prototype.hasOwnProperty.call(remotePayload, 'quickNotes')) {
      if (this.applyLocalQuickNotes(remotePayload.quickNotes)) serverChanged = true;
    }
    if (scopes.memory && typeof remotePayload.memory === 'string') {
      if (this.applyLocalMemory(remotePayload.memory)) serverChanged = true;
    }
    let syncedSkillIds = previouslySyncedSkillIds;
    if (scopes.skills && remotePayload.skills) {
      if (this.applyLocalUserSkills(remotePayload.skills, previouslySyncedSkillIds, allowSkillRemoval, replaceAllSkills)) {
        serverChanged = true;
      }
      syncedSkillIds = Object.keys(remotePayload.skills).sort();
    }

    return {
      appliedClientSettings: hasClientUpdates ? appliedClient : null,
      serverChanged,
      syncedSkillIds,
    };
  }

  /**
   * Collects local state FIRST and merges it non-destructively with `remote` for a first-time
   * "Merge" sync (no prior baseline): local-only keys, notes, memory, and skills are preserved
   * alongside cloud data rather than overwritten before collection.
   */
  private mergeInitialPayload(
    remote: CloudSettingsSyncPayload,
    scopes: ConnectSettingsSyncScopes,
    clientSettings: Record<string, string | null> | undefined,
    warnings?: string[],
  ): {
    mergedPayload: CloudSettingsSyncPayload;
    appliedClientSettings: Record<string, string | null> | null;
    serverChanged: boolean;
    syncedSkillIds: string[];
  } {
    const next: CloudSettingsSyncPayload = { ...remote, schemaVersion: 1 };
    const appliedClient: Record<string, string | null> = {};
    let hasClientUpdates = false;
    let serverChanged = false;

    if (scopes.preferences) {
      const remoteClient = remote.preferences?.client ?? {};
      const localClient = clientSettings ? sanitizeClientMap(clientSettings, CLIENT_PREFERENCE_SET) : {};
      const mergedClient: Record<string, string | null> = {};
      for (const key of SYNCED_CLIENT_PREFERENCE_KEYS) {
        const r = remoteClient[key] ?? null;
        const l = localClient[key] ?? null;
        if (r !== null) {
          mergedClient[key] = r;
          if (l !== r) {
            appliedClient[key] = r;
            hasClientUpdates = true;
          }
        } else if (l !== null) {
          mergedClient[key] = l;
        }
      }

      const remoteServer = remote.preferences?.server ?? {};
      const localServer = this.readLocalServerPreferences();
      const mergedServer: Record<string, unknown> = {};
      const store = this.getStore();
      let serverPrefChanged = false;
      for (const key of SYNCED_SERVER_PREFERENCE_KEYS) {
        const hasR = Object.prototype.hasOwnProperty.call(remoteServer, key) && remoteServer[key] !== undefined;
        const hasL = Object.prototype.hasOwnProperty.call(localServer, key) && localServer[key] !== undefined;
        if (hasR) {
          mergedServer[key] = remoteServer[key];
          if (store && canonicalStringify(localServer[key]) !== canonicalStringify(remoteServer[key])) {
            store.savePreference(key, remoteServer[key]);
            serverPrefChanged = true;
          }
        } else if (hasL) {
          mergedServer[key] = localServer[key];
        }
      }
      if (serverPrefChanged) {
        serverChanged = true;
        this.onServerPreferencesChanged?.();
      }
      next.preferences = { client: mergedClient, server: mergedServer };
    }

    if (scopes.shortcuts) {
      const remoteClient = remote.shortcuts?.client ?? {};
      const localClient = clientSettings ? sanitizeClientMap(clientSettings, CLIENT_SHORTCUT_SET) : {};
      const mergedClient: Record<string, string | null> = {};
      for (const key of SYNCED_CLIENT_SHORTCUT_KEYS) {
        const r = remoteClient[key] ?? null;
        const l = localClient[key] ?? null;
        if (r !== null) {
          mergedClient[key] = r;
          if (l !== r) {
            appliedClient[key] = r;
            hasClientUpdates = true;
          }
        } else if (l !== null) {
          mergedClient[key] = l;
        }
      }
      next.shortcuts = { client: mergedClient };
    }

    if (scopes.quickNotes) {
      const localQuickNotes = this.readLocalQuickNotes();
      const mergedNotes = mergeInitialQuickNotes(localQuickNotes, remote.quickNotes);
      if (this.applyLocalQuickNotes(mergedNotes)) serverChanged = true;
      next.quickNotes = mergedNotes;
    }

    if (scopes.memory) {
      const localMemoryRes = this.readLocalMemory();
      const remoteMemory = typeof remote.memory === 'string' ? remote.memory : '';
      if (!localMemoryRes.ok) {
        warnings?.push(localMemoryRes.error);
      } else {
        const localMemory = localMemoryRes.value;
        let mergedMemory = remoteMemory || localMemory;
        if (localMemory && remoteMemory && localMemory !== remoteMemory) {
          const combined = `${remoteMemory.trimEnd()}\n\n${localMemory.trimStart()}`;
          if (Buffer.byteLength(combined, 'utf8') <= MAX_MEMORY_BYTES) {
            mergedMemory = combined;
          } else {
            warnings?.push('Personal memory exceeds the sync size limit.');
          }
        }
        if (mergedMemory !== localMemory && this.applyLocalMemory(mergedMemory)) {
          serverChanged = true;
        }
        next.memory = mergedMemory;
      }
    }

    let syncedSkillIds = Object.keys(remote.skills ?? {}).sort();
    if (scopes.skills) {
      const localSkillsRes = this.readLocalUserSkills();
      if (!localSkillsRes.ok) {
        warnings?.push(localSkillsRes.error);
      } else {
        const remoteSkills = remote.skills ?? {};
        const mergedSkills: Record<string, string> = { ...localSkillsRes.value, ...remoteSkills };
        if (this.applyLocalUserSkills(mergedSkills, [], false)) {
          serverChanged = true;
        }
        next.skills = mergedSkills;
        syncedSkillIds = Object.keys(mergedSkills).sort();
      }
    }

    return {
      mergedPayload: next,
      appliedClientSettings: hasClientUpdates ? appliedClient : null,
      serverChanged,
      syncedSkillIds,
    };
  }

  /**
   * Performs a per-key 3-way merge of local state against `base` (last synced snapshot)
   * and `remote` (newer cloud snapshot):
   * - Keys modified locally since `base` win locally and are pushed to cloud.
   * - Keys modified on `remote` while untouched locally are applied locally and preserved in the merged payload.
   */
  private applyAndMergeThreeWay(
    base: CloudSettingsSyncPayload,
    remote: CloudSettingsSyncPayload,
    scopes: ConnectSettingsSyncScopes,
    clientSettings: Record<string, string | null> | undefined,
    allowSkillRemoval: boolean,
    warnings?: string[],
  ): {
    mergedPayload: CloudSettingsSyncPayload;
    appliedClientSettings: Record<string, string | null> | null;
    serverChanged: boolean;
    syncedSkillIds: string[];
  } {
    const next: CloudSettingsSyncPayload = { ...remote, schemaVersion: 1 };
    const appliedClient: Record<string, string | null> = {};
    let hasClientUpdates = false;
    let serverChanged = false;

    if (scopes.preferences) {
      const baseClient = base.preferences?.client ?? {};
      const hasRemotePrefs = Boolean(remote.preferences);
      const remoteClient = hasRemotePrefs ? (remote.preferences?.client ?? {}) : baseClient;
      const localClient = clientSettings ? sanitizeClientMap(clientSettings, CLIENT_PREFERENCE_SET) : undefined;
      const mergedClient: Record<string, string | null> = {};
      for (const key of SYNCED_CLIENT_PREFERENCE_KEYS) {
        const b = baseClient[key] ?? null;
        const r = remoteClient[key] ?? null;
        const hasLocal = localClient !== undefined && Object.prototype.hasOwnProperty.call(localClient, key);
        const l = hasLocal ? (localClient[key] ?? null) : b;
        if (l !== b) {
          mergedClient[key] = l;
        } else if (hasRemotePrefs && r !== b) {
          mergedClient[key] = r;
          appliedClient[key] = r;
          hasClientUpdates = true;
        } else if (
          Object.prototype.hasOwnProperty.call(remoteClient, key) ||
          Object.prototype.hasOwnProperty.call(baseClient, key) ||
          hasLocal
        ) {
          mergedClient[key] = b;
        }
      }

      const baseServer = base.preferences?.server ?? {};
      const remoteServer = hasRemotePrefs ? (remote.preferences?.server ?? {}) : baseServer;
      const localServer = this.readLocalServerPreferences();
      const mergedServer: Record<string, unknown> = {};
      const store = this.getStore();
      let serverPrefChanged = false;
      for (const key of SYNCED_SERVER_PREFERENCE_KEYS) {
        const b = Object.prototype.hasOwnProperty.call(baseServer, key) ? baseServer[key] : undefined;
        const r = Object.prototype.hasOwnProperty.call(remoteServer, key) ? remoteServer[key] : undefined;
        const l = Object.prototype.hasOwnProperty.call(localServer, key) ? localServer[key] : undefined;
        if (canonicalStringify(l) !== canonicalStringify(b)) {
          if (l !== undefined) mergedServer[key] = l;
        } else if (hasRemotePrefs && canonicalStringify(r) !== canonicalStringify(b)) {
          if (store) {
            store.savePreference(key, r);
            serverPrefChanged = true;
          }
          if (r !== undefined) mergedServer[key] = r;
        } else if (l !== undefined) {
          mergedServer[key] = l;
        }
      }
      if (serverPrefChanged) {
        serverChanged = true;
        this.onServerPreferencesChanged?.();
      }
      next.preferences = { client: mergedClient, server: mergedServer };
    }

    if (scopes.shortcuts) {
      const baseClient = base.shortcuts?.client ?? {};
      const hasRemoteShortcuts = Boolean(remote.shortcuts);
      const remoteClient = hasRemoteShortcuts ? (remote.shortcuts?.client ?? {}) : baseClient;
      const localClient = clientSettings ? sanitizeClientMap(clientSettings, CLIENT_SHORTCUT_SET) : undefined;
      const mergedClient: Record<string, string | null> = {};
      for (const key of SYNCED_CLIENT_SHORTCUT_KEYS) {
        const b = baseClient[key] ?? null;
        const r = remoteClient[key] ?? null;
        const hasLocal = localClient !== undefined && Object.prototype.hasOwnProperty.call(localClient, key);
        const l = hasLocal ? (localClient[key] ?? null) : b;
        if (l !== b) {
          mergedClient[key] = l;
        } else if (hasRemoteShortcuts && r !== b) {
          mergedClient[key] = r;
          appliedClient[key] = r;
          hasClientUpdates = true;
        } else if (
          Object.prototype.hasOwnProperty.call(remoteClient, key) ||
          Object.prototype.hasOwnProperty.call(baseClient, key) ||
          hasLocal
        ) {
          mergedClient[key] = b;
        }
      }
      next.shortcuts = { client: mergedClient };
    }

    if (scopes.quickNotes) {
      const b = base.quickNotes === null ? undefined : base.quickNotes;
      const l = this.readLocalQuickNotes();
      const hasRemote = Object.prototype.hasOwnProperty.call(remote, 'quickNotes');
      const r = hasRemote ? (remote.quickNotes === null ? undefined : remote.quickNotes) : b;
      if (canonicalStringify(l) !== canonicalStringify(b)) {
        next.quickNotes = l === undefined ? null : l;
      } else if (hasRemote && canonicalStringify(r) !== canonicalStringify(b)) {
        if (this.applyLocalQuickNotes(r === undefined ? null : r)) serverChanged = true;
        next.quickNotes = r === undefined ? null : r;
      } else {
        next.quickNotes = l === undefined ? null : l;
      }
    }

    if (scopes.memory) {
      const b = typeof base.memory === 'string' ? base.memory : '';
      const localMemoryRes = this.readLocalMemory();
      const r = typeof remote.memory === 'string' ? remote.memory : b;
      if (!localMemoryRes.ok) {
        warnings?.push(localMemoryRes.error);
      } else {
        const l = localMemoryRes.value;
        if (l !== b) {
          next.memory = l;
        } else if (r !== b) {
          if (this.applyLocalMemory(r)) serverChanged = true;
          next.memory = r;
        } else {
          next.memory = l;
        }
      }
    }

    let syncedSkillIds = Object.keys(remote.skills ?? base.skills ?? {}).sort();
    if (scopes.skills) {
      const baseSkills = base.skills ?? {};
      const localSkillsRes = this.readLocalUserSkills();
      if (!localSkillsRes.ok) {
        warnings?.push(localSkillsRes.error);
      } else {
        const localSkills = localSkillsRes.value;
        const hasRemoteSkills = Boolean(remote.skills);
        const remoteSkills = hasRemoteSkills ? (remote.skills ?? {}) : baseSkills;
        const mergedSkills: Record<string, string> = {};
        const removedByRemote: string[] = [];
        const allIds = new Set([
          ...Object.keys(baseSkills),
          ...Object.keys(localSkills),
          ...Object.keys(remoteSkills),
        ]);
        for (const id of allIds) {
          const b = baseSkills[id];
          const l = localSkills[id];
          const r = remoteSkills[id];
          if (l !== b) {
            if (l !== undefined) mergedSkills[id] = l;
          } else if (r !== b) {
            if (r !== undefined) {
              mergedSkills[id] = r;
            } else if (allowSkillRemoval) {
              removedByRemote.push(id);
            } else if (l !== undefined) {
              mergedSkills[id] = l;
            }
          } else if (l !== undefined) {
            mergedSkills[id] = l;
          }
        }
        if (this.applyLocalUserSkills(mergedSkills, removedByRemote, removedByRemote.length > 0)) {
          serverChanged = true;
        }
        next.skills = mergedSkills;
        syncedSkillIds = Object.keys(mergedSkills).sort();
      }
    }

    return {
      mergedPayload: next,
      appliedClientSettings: hasClientUpdates ? appliedClient : null,
      serverChanged,
      syncedSkillIds,
    };
  }

  async syncNow(input: {
    clerkToken: string;
    mode: 'auto' | 'pull' | 'push';
    strategy?: SyncStrategy;
    activate?: boolean;
    clientSettings?: Record<string, string | null>;
  }): Promise<SyncNowResult> {
    const generation = this.syncGeneration;
    const isStale = () => this.syncGeneration !== generation;
    const staleNoop = (): SyncNowResult => ({
      action: 'noop',
      state: this.status(),
      appliedClientSettings: null,
      serverChanged: false,
    });
    return this.serial(async () => {
      if (isStale()) return staleNoop();
      const rawFile = this.loadFile();
      // Reject all background pulls and pushes while sync is disabled; only an explicit
      // user-initiated `activate: true` call may perform initial sync and enable sync.
      if (!rawFile.enabled && !input.activate) {
        return { action: 'noop', state: this.toPublicState(rawFile), appliedClientSettings: null, serverChanged: false };
      }
      if (!input.clerkToken) {
        throw Object.assign(new Error('Sign in to Papilot Connect to sync settings.'), { statusCode: 401 });
      }
      const activate = input.activate === true;
      const accountId = this.resolveAccountId(input.clerkToken);
      const warnings: string[] = [];
      const formatWarnings = () => {
        const unique = [...new Set(warnings.filter(Boolean))];
        return unique.length > 0 ? unique.join(' ') : null;
      };
      try {
        const remote = await this.fetchCloudSnapshot(input.clerkToken);
        if (isStale()) return staleNoop();
        const remotePayload = sanitizeCloudPayload(remote.payload);
        const strategy: SyncStrategy = input.strategy ?? 'merge';

        let file = rawFile;
        // Partition sync state and imported activity strictly by account so switching accounts
        // on the same machine never uploads another account's imported rows or reuses its cursor.
        if (file.accountId && file.accountId !== accountId) {
          this.getStore()?.clearImportedActivity(accountId);
          file = {
            ...file,
            accountId,
            version: 0,
            lastSyncedSkillIds: [],
            lastSyncedPayload: null,
            activityLastSeq: 0,
          };
        } else {
          this.getStore()?.clearImportedActivity(accountId);
          if (!file.accountId) {
            file = { ...file, accountId };
          }
        }

        // If another device cleared cloud data (version dropped to 0 or below our cursor),
        // reset our local version, baseline payload, and activity sync ledger/cursor before proceeding.
        if (file.version > 0 && (remote.version === 0 || remote.version < file.version)) {
          this.getStore()?.clearActivitySyncLedger(accountId);
          file = {
            ...file,
            version: 0,
            lastSyncedSkillIds: [],
            lastSyncedPayload: null,
            activityLastSeq: 0,
          };
        }

        // REPLACE-LOCAL STRATEGY ("Use cloud"): apply cloud snapshot over local and stop.
        if (strategy === 'replace-local') {
          const applied = remote.version > 0 && remote.payload
            ? this.applyRemotePayload(
              remotePayload,
              file.scopes,
              file.lastSyncedSkillIds,
              true,
              true,
            )
            : { appliedClientSettings: null, serverChanged: false, syncedSkillIds: file.lastSyncedSkillIds };
          const activity = await this.syncActivityIncremental(input.clerkToken, file, accountId, false, isStale);
          if (isStale()) return staleNoop();
          const state = this.saveFile({
            ...file,
            accountId,
            version: remote.version,
            lastSyncedAt: remote.updatedAt ?? new Date().toISOString(),
            lastSyncedByDevice: remote.updatedByDevice,
            lastError: formatWarnings(),
            lastSyncedSkillIds: applied.syncedSkillIds,
            lastSyncedPayload: remote.version > 0 && remote.payload ? remotePayload : null,
            activityLastSeq: activity.activityLastSeq,
          }, true, activate);
          return {
            action: (remote.version > 0 && remote.payload) || activity.importedCount > 0 ? 'pulled' : 'noop',
            state,
            appliedClientSettings: applied.appliedClientSettings,
            serverChanged: applied.serverChanged || activity.importedCount > 0,
          };
        }

        // PULL-ONLY MODE (startup / window focus): always preserve unsynced local edits via
        // baseline-aware 3-way merge instead of overwriting dirty local values with remote.
        if (input.mode === 'pull') {
          const activity = await this.syncActivityIncremental(input.clerkToken, file, accountId, false, isStale);
          if (isStale()) return staleNoop();
          if (remote.version === 0 || !remote.payload) {
            const state = this.saveFile({
              ...file,
              accountId,
              version: 0,
              lastSyncedSkillIds: [],
              lastSyncedPayload: null,
              lastError: formatWarnings(),
              activityLastSeq: activity.activityLastSeq,
              ...(activity.importedCount > 0 ? { lastSyncedAt: new Date().toISOString() } : {}),
            }, true, activate);
            return {
              action: activity.importedCount > 0 ? 'pulled' : 'noop',
              state,
              appliedClientSettings: null,
              serverChanged: activity.importedCount > 0,
            };
          }
          if (remote.version !== file.version || file.version === 0) {
            const allowSkillRemoval = file.version > 0 && remote.version > file.version;
            const merged = file.version > 0 && file.lastSyncedPayload
              ? this.applyAndMergeThreeWay(
                file.lastSyncedPayload,
                remotePayload,
                file.scopes,
                input.clientSettings,
                allowSkillRemoval,
                warnings,
              )
              : this.mergeInitialPayload(remotePayload, file.scopes, input.clientSettings, warnings);
            const hasPendingLocalChanges =
              canonicalStringify(merged.mergedPayload) !== canonicalStringify(remotePayload);
            const state = this.saveFile({
              ...file,
              accountId,
              version: remote.version,
              lastSyncedAt: remote.updatedAt ?? new Date().toISOString(),
              lastSyncedByDevice: remote.updatedByDevice,
              lastError: formatWarnings(),
              lastSyncedSkillIds: merged.syncedSkillIds,
              lastSyncedPayload: remotePayload,
              activityLastSeq: activity.activityLastSeq,
            }, true, activate);
            return {
              action: 'pulled',
              state,
              appliedClientSettings: merged.appliedClientSettings,
              serverChanged: merged.serverChanged || activity.importedCount > 0,
              hasPendingLocalChanges,
            };
          }
          const state = this.saveFile({
            ...file,
            accountId,
            lastError: formatWarnings(),
            activityLastSeq: activity.activityLastSeq,
            ...(activity.importedCount > 0 ? { lastSyncedAt: new Date().toISOString() } : {}),
          }, true, activate);
          return {
            action: activity.importedCount > 0 ? 'pulled' : 'noop',
            state,
            appliedClientSettings: null,
            serverChanged: activity.importedCount > 0,
          };
        }

        // AUTO / PUSH MODE when cloud differs from our cursor (and strategy !== 'replace-cloud'):
        // pull & merge first so unseen changes from another device are never silently overwritten!
        if (
          (input.mode === 'auto' || input.mode === 'push') &&
          strategy !== 'replace-cloud' &&
          remote.version > 0 &&
          remote.version !== file.version &&
          remote.payload
        ) {
          const isInitialDevice = file.version === 0;
          const allowSkillRemoval = !isInitialDevice && remote.version > file.version;
          const activity = await this.syncActivityIncremental(input.clerkToken, file, accountId, true, isStale);
          if (isStale()) return staleNoop();

          let mergedPayload: CloudSettingsSyncPayload;
          let appliedClientSettings: Record<string, string | null> | null;
          let serverChanged: boolean;
          let syncedSkillIds: string[];
          let pushBasePayload: CloudSettingsSyncPayload | null = file.lastSyncedPayload;
          let pushClientSettings = input.clientSettings;

          if (!isInitialDevice && file.lastSyncedPayload) {
            // True 3-way merge against our last synced baseline so local edits and remote edits both survive.
            const merged = this.applyAndMergeThreeWay(
              file.lastSyncedPayload,
              remotePayload,
              file.scopes,
              input.clientSettings,
              allowSkillRemoval,
              warnings,
            );
            mergedPayload = merged.mergedPayload;
            appliedClientSettings = merged.appliedClientSettings;
            serverChanged = merged.serverChanged;
            syncedSkillIds = merged.syncedSkillIds;
            // After applying remotePayload into local state, remotePayload is now the common ancestor for any 409 retry.
            pushBasePayload = remotePayload;
            pushClientSettings = merged.appliedClientSettings
              ? { ...(input.clientSettings ?? {}), ...merged.appliedClientSettings }
              : input.clientSettings;
          } else {
            // Initial merge: collect local values BEFORE applying cloud so local-only settings,
            // quick notes, personal memory, and skills are preserved and uploaded to cloud.
            const merged = this.mergeInitialPayload(
              remotePayload,
              file.scopes,
              input.clientSettings,
              warnings,
            );
            mergedPayload = merged.mergedPayload;
            appliedClientSettings = merged.appliedClientSettings;
            serverChanged = merged.serverChanged;
            syncedSkillIds = merged.syncedSkillIds;
            pushBasePayload = remotePayload;
            pushClientSettings = merged.appliedClientSettings
              ? { ...(input.clientSettings ?? {}), ...merged.appliedClientSettings }
              : input.clientSettings;
          }

          if (canonicalStringify(mergedPayload) !== canonicalStringify(remotePayload)) {
            const pushed = await this.pushWithRetry(
              input.clerkToken,
              remote,
              mergedPayload,
              file.scopes,
              pushClientSettings,
              true,
              syncedSkillIds,
              pushBasePayload,
              accountId,
              warnings,
              isStale,
            );
            if (!pushed || isStale()) return staleNoop();
            const finalAppliedClientSettings = pushed.appliedClientSettings
              ? { ...(appliedClientSettings ?? {}), ...pushed.appliedClientSettings }
              : appliedClientSettings;
            const state = this.saveFile({
              ...file,
              accountId,
              version: pushed.version,
              lastSyncedAt: pushed.updatedAt,
              lastSyncedByDevice: pushed.updatedByDevice,
              lastError: formatWarnings(),
              lastSyncedSkillIds: file.scopes.skills ? Object.keys(pushed.payload.skills ?? {}).sort() : file.lastSyncedSkillIds,
              lastSyncedPayload: pushed.payload,
              activityLastSeq: pushed.cloudCleared ? 0 : activity.activityLastSeq,
            }, true, activate);
            return {
              action: 'merged',
              state,
              appliedClientSettings: finalAppliedClientSettings,
              serverChanged: serverChanged || pushed.serverChanged || activity.importedCount > 0,
            };
          }
          const state = this.saveFile({
            ...file,
            accountId,
            version: remote.version,
            lastSyncedAt: activity.pushedCount > 0 ? new Date().toISOString() : (remote.updatedAt ?? new Date().toISOString()),
            lastSyncedByDevice: activity.pushedCount > 0 ? this.getDeviceLabel() : remote.updatedByDevice,
            lastError: formatWarnings(),
            lastSyncedSkillIds: file.scopes.skills ? syncedSkillIds : file.lastSyncedSkillIds,
            lastSyncedPayload: remotePayload,
            activityLastSeq: activity.activityLastSeq,
          }, true, activate);
          return {
            action: activity.pushedCount > 0 ? 'merged' : 'pulled',
            state,
            appliedClientSettings,
            serverChanged: serverChanged || activity.importedCount > 0,
          };
        }

        // PUSH MODE (or AUTO when cloud is empty or at our version)
        const activity = await this.syncActivityIncremental(input.clerkToken, file, accountId, true, isStale);
        if (isStale()) return staleNoop();
        const nextPayload = this.buildPayloadForPush(remotePayload, file.scopes, input.clientSettings, false, warnings);
        if (remote.version > 0 && canonicalStringify(nextPayload) === canonicalStringify(remotePayload)) {
          const activityChanged = activity.importedCount > 0 || activity.pushedCount > 0;
          const state = this.saveFile({
            ...file,
            accountId,
            version: remote.version,
            lastSyncedAt: activityChanged ? new Date().toISOString() : (remote.updatedAt ?? new Date().toISOString()),
            lastSyncedByDevice: activity.pushedCount > 0 ? this.getDeviceLabel() : remote.updatedByDevice,
            lastError: formatWarnings(),
            lastSyncedSkillIds: file.scopes.skills ? Object.keys(nextPayload.skills ?? {}).sort() : file.lastSyncedSkillIds,
            lastSyncedPayload: nextPayload,
            activityLastSeq: activity.activityLastSeq,
          }, true, activate);
          return {
            action: activity.importedCount > 0 && activity.pushedCount > 0
              ? 'merged'
              : activity.pushedCount > 0
              ? 'pushed'
              : activity.importedCount > 0
              ? 'pulled'
              : 'noop',
            state,
            appliedClientSettings: null,
            serverChanged: activity.importedCount > 0,
          };
        }

        const pushed = await this.pushWithRetry(
          input.clerkToken,
          remote,
          nextPayload,
          file.scopes,
          input.clientSettings,
          strategy !== 'replace-cloud',
          file.lastSyncedSkillIds,
          strategy !== 'replace-cloud' ? file.lastSyncedPayload : null,
          accountId,
          warnings,
          isStale,
        );
        if (!pushed || isStale()) return staleNoop();
        const state = this.saveFile({
          ...file,
          accountId,
          version: pushed.version,
          lastSyncedAt: pushed.updatedAt,
          lastSyncedByDevice: pushed.updatedByDevice,
          lastError: formatWarnings(),
          lastSyncedSkillIds: file.scopes.skills ? Object.keys(pushed.payload.skills ?? {}).sort() : file.lastSyncedSkillIds,
          lastSyncedPayload: pushed.payload,
          activityLastSeq: pushed.cloudCleared ? 0 : activity.activityLastSeq,
        }, true, activate);
        return {
          action: activity.importedCount > 0 || pushed.serverChanged || Boolean(pushed.appliedClientSettings) ? 'merged' : 'pushed',
          state,
          appliedClientSettings: pushed.appliedClientSettings,
          serverChanged: activity.importedCount > 0 || pushed.serverChanged,
        };
      } catch (error) {
        if (isStale()) return staleNoop();
        const message = error instanceof Error ? error.message : String(error);
        this.saveFile({ ...rawFile, lastError: message }, true);
        throw error;
      }
    });
  }

  private async pushWithRetry(
    clerkToken: string,
    remote: RelaySettingsSyncSnapshot,
    payload: CloudSettingsSyncPayload,
    scopes: ConnectSettingsSyncScopes,
    clientSettings: Record<string, string | null> | undefined,
    preserveRemoteIfLocalEmpty: boolean,
    lastSyncedSkillIds: string[],
    basePayload: CloudSettingsSyncPayload | null,
    accountId: string,
    warnings: string[],
    isStale: () => boolean,
  ): Promise<{
    version: number;
    updatedAt: string;
    updatedByDevice: string | null;
    payload: CloudSettingsSyncPayload;
    appliedClientSettings: Record<string, string | null> | null;
    serverChanged: boolean;
    cloudCleared: boolean;
  } | null> {
    const deviceLabel = this.getDeviceLabel();
    const first = await this.pushCloudSnapshot(clerkToken, {
      expectedVersion: remote.version,
      updatedByDevice: deviceLabel,
      payload,
    });
    if (isStale()) return null;
    if (first.ok) {
      return { ...first, payload, appliedClientSettings: null, serverChanged: false, cloudCleared: false };
    }

    // One automatic conflict-resolution retry using the latest remote payload as base.
    const latestRemotePayload = sanitizeCloudPayload(first.conflict.payload);
    let merged: CloudSettingsSyncPayload;
    let appliedClientSettings: Record<string, string | null> | null = null;
    let serverChanged = false;
    const cloudCleared =
      first.conflict.version === 0 ||
      !first.conflict.payload ||
      (remote.version > 0 && first.conflict.version < remote.version);
    if (cloudCleared) {
      this.getStore()?.clearActivitySyncLedger(accountId);
    }
    if (first.conflict.version === 0 || !first.conflict.payload) {
      // Another device cleared cloud data while our push was in flight: preserve all local state
      // instead of merging against an empty remote snapshot.
      merged = this.buildPayloadForPush(latestRemotePayload, scopes, clientSettings, false, warnings);
    } else if (preserveRemoteIfLocalEmpty && basePayload) {
      const allowSkillRemoval = first.conflict.version > remote.version;
      const threeWay = this.applyAndMergeThreeWay(basePayload, latestRemotePayload, scopes, clientSettings, allowSkillRemoval, warnings);
      merged = threeWay.mergedPayload;
      appliedClientSettings = threeWay.appliedClientSettings;
      serverChanged = threeWay.serverChanged;
    } else if (preserveRemoteIfLocalEmpty) {
      const initial = this.mergeInitialPayload(latestRemotePayload, scopes, clientSettings, warnings);
      merged = initial.mergedPayload;
      appliedClientSettings = initial.appliedClientSettings;
      serverChanged = initial.serverChanged;
    } else {
      merged = this.buildPayloadForPush(latestRemotePayload, scopes, clientSettings, false, warnings);
    }
    if (isStale()) return null;
    const second = await this.pushCloudSnapshot(clerkToken, {
      expectedVersion: first.conflict.version,
      updatedByDevice: deviceLabel,
      payload: merged,
    });
    if (isStale()) return null;
    if (second.ok) {
      return { ...second, payload: merged, appliedClientSettings, serverChanged, cloudCleared };
    }
    throw Object.assign(new Error('Settings changed on another device while syncing. Try again.'), { statusCode: 409 });
  }
}
