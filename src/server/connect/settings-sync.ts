import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { QUICK_NOTE_LIMIT, validateQuickNotes, type ConnectSettingsSyncScopes, type ConnectSettingsSyncState } from '../../shared.ts';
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

type SnapshotScopeKey = 'preferences' | 'shortcuts' | 'quickNotes' | 'memory' | 'skills';

const SNAPSHOT_SCOPE_KEYS: readonly SnapshotScopeKey[] = [
  'preferences',
  'shortcuts',
  'quickNotes',
  'memory',
  'skills',
];

interface StoredSyncFile extends ConnectSettingsSyncState {
  accountId: string | null;
  lastSyncedSkillIds: string[];
  lastSyncedPayload: CloudSettingsSyncPayload | null;
  pendingScopeInit: SnapshotScopeKey[];
  pendingReconcileScopes: SnapshotScopeKey[];
  activityLastSeq: number;
}

type LocalReadResult<T> = { ok: true; value: T } | { ok: false; error: string };

export interface RelaySettingsSyncSnapshot {
  version: number;
  clearGeneration?: number;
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
    pendingScopeInit: [],
    pendingReconcileScopes: [],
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

function mergeInitialQuickNotes(local: unknown, remote: unknown): LocalReadResult<unknown> {
  const hasLocal = local !== undefined && local !== null && (!Array.isArray(local) || local.length > 0);
  const hasRemote = remote !== undefined && remote !== null && (!Array.isArray(remote) || remote.length > 0);
  if (!hasLocal) {
    if (!hasRemote) return { ok: true, value: null };
    const validRemote = validateQuickNotes(remote);
    if (!validRemote) return { ok: false, error: 'Quick notes exceed the sync limit.' };
    return { ok: true, value: validRemote };
  }
  if (!hasRemote) {
    const validLocal = validateQuickNotes(local);
    if (!validLocal) return { ok: false, error: 'Quick notes exceed the sync limit.' };
    return { ok: true, value: validLocal };
  }
  const validLocal = validateQuickNotes(local);
  const validRemote = validateQuickNotes(remote);
  if (!validLocal || !validRemote) {
    return { ok: false, error: 'Quick notes exceed the sync limit.' };
  }
  const seen = new Set<string>();
  const out = [...validRemote];
  for (const item of validRemote) seen.add(item.id);
  for (const item of validLocal) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  if (out.length > QUICK_NOTE_LIMIT) {
    return { ok: false, error: 'Quick notes exceed the sync limit.' };
  }
  return { ok: true, value: out };
}

function preserveSkippedScopeBaselines(
  nextBaseline: CloudSettingsSyncPayload,
  previousBaseline: CloudSettingsSyncPayload | null,
  skippedScopes: ReadonlySet<SnapshotScopeKey>,
): CloudSettingsSyncPayload {
  if (skippedScopes.size === 0) return nextBaseline;
  const out: CloudSettingsSyncPayload = { ...nextBaseline };
  const outRecord = out as unknown as Record<string, unknown>;
  const prevRecord = previousBaseline as unknown as Record<string, unknown> | null;
  for (const scope of skippedScopes) {
    if (prevRecord && Object.prototype.hasOwnProperty.call(prevRecord, scope)) {
      outRecord[scope] = prevRecord[scope];
    } else {
      delete outRecord[scope];
    }
  }
  return out;
}

function sanitizeActivityDataForSync(
  kind: ActivityEventKind,
  raw: Record<string, unknown> | null | undefined,
  projectName: string | null,
): Record<string, unknown> {
  const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out: Record<string, unknown> = {};
  if (projectName) out.projectName = projectName;
  if (data.cleared === true) out.cleared = true;

  switch (kind) {
    case 'task_started': {
      out.mode = data.mode === 'review' ? 'review' : 'edit';
      // Deliberately omit `title` / prompt-derived text from cloud statistics sync.
      break;
    }
    case 'agent_turn': {
      if (typeof data.role === 'string' && ['edit', 'review', 'worker', 'helper'].includes(data.role)) {
        out.role = data.role;
      }
      if (typeof data.status === 'string' && data.status.trim()) {
        out.status = data.status.trim().slice(0, 32);
      }
      if (typeof data.finishedAt === 'number' && Number.isFinite(data.finishedAt)) {
        out.finishedAt = Math.round(data.finishedAt);
      }
      break;
    }
    case 'token_usage': {
      const tokens = data.tokens && typeof data.tokens === 'object' && !Array.isArray(data.tokens)
        ? (data.tokens as Record<string, unknown>)
        : {};
      const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0);
      out.tokens = {
        input: num(tokens.input),
        cached: num(tokens.cached),
        cacheWrite: num(tokens.cacheWrite),
        output: num(tokens.output),
        reasoning: num(tokens.reasoning),
        total: num(tokens.total),
      };
      if (typeof data.costUsd === 'number' && Number.isFinite(data.costUsd) && data.costUsd >= 0) {
        out.costUsd = data.costUsd;
      }
      if (data.costSource === 'reported' || data.costSource === 'estimated' || data.costSource === 'unknown') {
        out.costSource = data.costSource;
      }
      break;
    }
    case 'review_decision': {
      if (data.action === 'accept' || data.action === 'reject' || data.action === 'comment') {
        out.action = data.action;
      }
      if (typeof data.count === 'number' && Number.isFinite(data.count) && data.count > 0) {
        out.count = Math.round(data.count);
      }
      if (typeof data.source === 'string' && data.source.trim()) {
        out.source = data.source.trim().slice(0, 32);
      }
      // Deliberately omit `restores` nested event payloads.
      break;
    }
    case 'annotation_created': {
      if (typeof data.source === 'string' && data.source.trim()) {
        out.source = data.source.trim().slice(0, 32);
      }
      break;
    }
    case 'annotations_sent': {
      if (typeof data.count === 'number' && Number.isFinite(data.count) && data.count > 0) {
        out.count = Math.round(data.count);
      }
      break;
    }
    case 'task_delivered': {
      if (typeof data.mode === 'string' && data.mode.trim()) {
        out.mode = data.mode.trim().slice(0, 32);
      }
      break;
    }
    case 'git_commit':
      break;
  }
  return out;
}

function enumerateUserSkillFilesStrict(
  root: string,
): LocalReadResult<Array<{ id: string; file: string; folder?: string }>> {
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { ok: true, value: [] };
    }
    return { ok: false, error: 'Could not read all personal skills for sync.' };
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { ok: false, error: 'Could not read all personal skills for sync.' };
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return { ok: false, error: 'Could not read all personal skills for sync.' };
  }
  const results: Array<{ id: string; file: string; folder?: string }> = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const id = entry.name.replace(/\.md$/i, '').toLowerCase();
    if (!SKILL_NAME.test(id)) continue;
    const fullPath = path.join(root, entry.name);
    if (entry.isSymbolicLink()) {
      return { ok: false, error: 'Could not read all personal skills for sync.' };
    }
    if (entry.isDirectory()) {
      const skillMd = path.join(fullPath, 'SKILL.md');
      try {
        const st = fs.lstatSync(skillMd);
        if (st.isSymbolicLink() || !st.isFile()) {
          return { ok: false, error: 'Could not read all personal skills for sync.' };
        }
        results.push({ id, file: skillMd, folder: fullPath });
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
        return { ok: false, error: 'Could not read all personal skills for sync.' };
      }
    } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
      results.push({ id, file: fullPath });
    }
  }
  return { ok: true, value: results };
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

function validateMergedSkills(
  merged: Record<string, string>,
): { ok: true; value: Record<string, string> } | { ok: false; error: string } {
  const entries = Object.entries(merged);
  if (entries.length > MAX_SKILL_COUNT) {
    return { ok: false, error: 'Personal skills exceed the sync count limit.' };
  }
  let totalBytes = 0;
  for (const [, content] of entries) {
    totalBytes += Buffer.byteLength(content, 'utf8');
    if (totalBytes > MAX_SKILLS_TOTAL_BYTES) {
      return { ok: false, error: 'Personal skills exceed the sync size limit.' };
    }
  }
  return { ok: true, value: merged };
}

function sanitizeSkillsMap(input: unknown): Record<string, string> | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  // Validate individual skill entries WITHOUT silently truncating over-limit collections here;
  // callers validate MAX_SKILL_COUNT / MAX_SKILLS_TOTAL_BYTES via validateMergedSkills() so an
  // oversized incoming collection is rejected with a warning and preserved intact on unrelated writes.
  const out: Record<string, string> = {};
  for (const [id, value] of Object.entries(input as Record<string, unknown>)) {
    if (!SKILL_NAME.test(id)) continue;
    if (typeof value !== 'string' || !value.trim() || value.includes('\0')) continue;
    if (!parseSkill(value, id, 'user')) continue;
    out[id] = value;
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
        pendingScopeInit: [...this.fileCache.pendingScopeInit],
        pendingReconcileScopes: [...this.fileCache.pendingReconcileScopes],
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
        pendingScopeInit: Array.isArray(raw.pendingScopeInit)
          ? raw.pendingScopeInit.filter((k): k is SnapshotScopeKey => SNAPSHOT_SCOPE_KEYS.includes(k as SnapshotScopeKey))
          : [],
        pendingReconcileScopes: Array.isArray(raw.pendingReconcileScopes)
          ? raw.pendingReconcileScopes.filter((k): k is SnapshotScopeKey => SNAPSHOT_SCOPE_KEYS.includes(k as SnapshotScopeKey))
          : [],
        activityLastSeq: typeof raw.activityLastSeq === 'number' && Number.isInteger(raw.activityLastSeq) && raw.activityLastSeq >= 0
          ? raw.activityLastSeq
          : 0,
      };
      this.fileCache = loaded;
      return {
        ...loaded,
        scopes: { ...loaded.scopes },
        lastSyncedSkillIds: [...loaded.lastSyncedSkillIds],
        pendingScopeInit: [...loaded.pendingScopeInit],
        pendingReconcileScopes: [...loaded.pendingReconcileScopes],
      };
    } catch {
      const defaults = defaultStoredSync();
      this.fileCache = defaults;
      return {
        ...defaults,
        scopes: { ...defaults.scopes },
        lastSyncedSkillIds: [],
        pendingScopeInit: [],
        pendingReconcileScopes: [],
      };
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
      pendingScopeInit: [...merged.pendingScopeInit],
      pendingReconcileScopes: [...merged.pendingReconcileScopes],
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
    const reenabledScopes: SnapshotScopeKey[] = [];
    for (const key of SNAPSHOT_SCOPE_KEYS) {
      if (!current.scopes[key] && nextScopes[key]) reenabledScopes.push(key);
    }
    if (reenabledScopes.length > 0 || anyScopeChanged || input.enabled === false) {
      // Cancel any in-flight sync so disabling sync or toggling a scope cannot overwrite
      // local or cloud data with a stale run.
      this.syncGeneration += 1;
    }
    let nextBaseline = current.lastSyncedPayload ? { ...current.lastSyncedPayload } : null;
    const pendingInitSet = new Set<SnapshotScopeKey>(
      current.pendingScopeInit.filter(key => nextScopes[key]),
    );
    const pendingReconcileSet = new Set<SnapshotScopeKey>(
      current.pendingReconcileScopes.filter(key => nextScopes[key]),
    );
    for (const key of reenabledScopes) {
      pendingInitSet.add(key);
      pendingReconcileSet.delete(key);
      if (nextBaseline) delete (nextBaseline as unknown as Record<string, unknown>)[key];
    }
    const next: StoredSyncFile = {
      ...current,
      enabled: input.enabled ?? current.enabled,
      scopes: nextScopes,
      lastSyncedPayload: nextBaseline,
      pendingScopeInit: [...pendingInitSet],
      pendingReconcileScopes: [...pendingReconcileSet],
      ...(!current.scopes.skills && nextScopes.skills ? { lastSyncedSkillIds: [] } : {}),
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
      pendingScopeInit: [],
      pendingReconcileScopes: [],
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
    const enumerated = enumerateUserSkillFilesStrict(root);
    if (!enumerated.ok) return enumerated;
    const out: Record<string, string> = {};
    let count = 0;
    let totalBytes = 0;
    for (const { id, file } of enumerated.value) {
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
      clearGeneration: typeof data.clearGeneration === 'number' && Number.isInteger(data.clearGeneration) && data.clearGeneration >= 0 ? data.clearGeneration : 0,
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
    | { ok: true; version: number; clearGeneration: number; updatedAt: string; updatedByDevice: string | null }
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
          clearGeneration: typeof data.clearGeneration === 'number' && Number.isInteger(data.clearGeneration) && data.clearGeneration >= 0
            ? data.clearGeneration
            : 0,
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
    const data = await response.json() as { version: number; clearGeneration?: number; updatedAt: string; updatedByDevice: string | null };
    return {
      ok: true,
      version: data.version,
      clearGeneration: typeof data.clearGeneration === 'number' && Number.isInteger(data.clearGeneration) && data.clearGeneration >= 0 ? data.clearGeneration : 0,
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
    skippedScopes?: Set<SnapshotScopeKey>,
    excludedScopes?: ReadonlySet<SnapshotScopeKey>,
  ): CloudSettingsSyncPayload {
    const next: CloudSettingsSyncPayload = { ...baseRemote, schemaVersion: 1 };

    if (scopes.preferences && !excludedScopes?.has('preferences')) {
      const localClient = clientSettings ? sanitizeClientMap(clientSettings, CLIENT_PREFERENCE_SET) : undefined;
      const localServer = this.readLocalServerPreferences();
      next.preferences = {
        client: localClient ?? baseRemote.preferences?.client ?? {},
        server: localServer,
      };
    }
    if (scopes.shortcuts && !excludedScopes?.has('shortcuts')) {
      const localClient = clientSettings ? sanitizeClientMap(clientSettings, CLIENT_SHORTCUT_SET) : undefined;
      next.shortcuts = {
        client: localClient ?? baseRemote.shortcuts?.client ?? {},
      };
    }
    if (scopes.quickNotes && !excludedScopes?.has('quickNotes')) {
      if (baseRemote.quickNotes !== undefined && baseRemote.quickNotes !== null && !validateQuickNotes(baseRemote.quickNotes)) {
        warnings?.push('Quick notes exceed the sync limit.');
        skippedScopes?.add('quickNotes');
      } else {
        const localQuickNotes = this.readLocalQuickNotes();
        if (localQuickNotes !== undefined) {
          const valid = validateQuickNotes(localQuickNotes);
          if (!valid) {
            warnings?.push('Quick notes exceed the sync limit.');
            skippedScopes?.add('quickNotes');
          } else {
            next.quickNotes = valid;
          }
        } else if (!preserveRemoteIfLocalEmpty) {
          next.quickNotes = null;
        }
      }
    }
    if (scopes.memory && !excludedScopes?.has('memory')) {
      const localMemoryRes = this.readLocalMemory();
      if (!localMemoryRes.ok) {
        warnings?.push(localMemoryRes.error);
        skippedScopes?.add('memory');
      } else if (localMemoryRes.value || !preserveRemoteIfLocalEmpty || !baseRemote.memory) {
        next.memory = localMemoryRes.value;
      }
    }
    if (scopes.skills && !excludedScopes?.has('skills')) {
      const remoteSkillsCheck = baseRemote.skills ? validateMergedSkills(baseRemote.skills) : null;
      if (remoteSkillsCheck && !remoteSkillsCheck.ok) {
        warnings?.push(remoteSkillsCheck.error);
        skippedScopes?.add('skills');
      } else {
        const localSkillsRes = this.readLocalUserSkills();
        if (!localSkillsRes.ok) {
          warnings?.push(localSkillsRes.error);
          skippedScopes?.add('skills');
        } else {
          const candidateSkills = preserveRemoteIfLocalEmpty && baseRemote.skills
            ? { ...baseRemote.skills, ...localSkillsRes.value }
            : localSkillsRes.value;
          const checkedSkills = validateMergedSkills(candidateSkills);
          if (!checkedSkills.ok) {
            warnings?.push(checkedSkills.error);
            skippedScopes?.add('skills');
          } else {
            next.skills = checkedSkills.value;
          }
        }
      }
    }

    return next;
  }

  private resolveActivityProjectName(event: ActivityEventRow, projectNames?: ReadonlyMap<string, string>): string | null {
    if (event.projectId) {
      const fromMap = projectNames?.get(event.projectId);
      if (fromMap) return fromMap;
      if (!projectNames) {
        const found = this.getStore()?.projects().find(p => p.id === event.projectId)?.name;
        if (found) return found;
      }
    }
    return typeof event.data?.projectName === 'string' && event.data.projectName.trim()
      ? event.data.projectName.trim()
      : null;
  }

  private activityEventFingerprint(event: ActivityEventRow, projectNames?: ReadonlyMap<string, string>): string {
    const projectName = this.resolveActivityProjectName(event, projectNames);
    return canonicalStringify({
      at: Math.round(event.at),
      kind: event.kind,
      projectId: event.projectId ?? null,
      taskId: event.taskId ?? null,
      agent: event.agent ?? null,
      model: event.model ?? null,
      undoneAt: event.undoneAt === null ? null : Math.round(event.undoneAt),
      data: sanitizeActivityDataForSync(event.kind, event.data, projectName),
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
    expectedClearGeneration?: number,
  ): Promise<{ accepted: number; latestSeq: number; conflict?: false } | { conflict: true } | null> {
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
        ...(expectedClearGeneration !== undefined ? { expectedClearGeneration } : {}),
        events,
      }),
      redirect: 'manual',
      signal: AbortSignal.timeout(25_000),
    });
    if (response.status === 404) return null;
    if (response.status === 409) return { conflict: true };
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
    expectedClearGeneration?: number,
  ): Promise<{ activityLastSeq: number; importedCount: number; pushedCount: number; cloudCleared: boolean }> {
    const store = this.getStore();
    if (!file.scopes.statistics || !store || isStale()) {
      return { activityLastSeq: file.activityLastSeq, importedCount: 0, pushedCount: 0, cloudCleared: false };
    }
    const projectNames = new Map<string, string>(
      store.projects().map(project => [project.id, project.name]),
    );
    const fp = (event: ActivityEventRow) => this.activityEventFingerprint(event, projectNames);

    // 1. Pull all new/updated events incrementally in pages of ACTIVITY_SYNC_BATCH_SIZE.
    let cursor = file.activityLastSeq;
    let importedCount = 0;
    const MAX_ACTIVITY_PAGES = 200;
    for (let pageIndex = 0; pageIndex < MAX_ACTIVITY_PAGES; pageIndex += 1) {
      if (isStale()) return { activityLastSeq: cursor, importedCount, pushedCount: 0, cloudCleared: false };
      const page = await this.pullCloudActivityPage(clerkToken, cursor, ACTIVITY_SYNC_BATCH_SIZE);
      if (!page || isStale()) {
        return { activityLastSeq: cursor, importedCount, pushedCount: 0, cloudCleared: false };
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
            data: sanitizeActivityDataForSync(event.kind, event.data, projectName ?? null),
          };
        });
        const res = await this.pushCloudActivityBatch(clerkToken, batch, expectedClearGeneration);
        if (!res || isStale()) break;
        if (res.conflict) {
          return { activityLastSeq: cursor, importedCount, pushedCount, cloudCleared: true };
        }
        store.markActivitySynced(slice.map(({ event, fingerprint }) => ({ key: event.key, fingerprint })), fp, accountId);
        pushedCount += res.accepted;
      }
    }

    return { activityLastSeq: cursor, importedCount, pushedCount, cloudCleared: false };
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
    warnings?: string[],
    skippedScopes?: Set<SnapshotScopeKey>,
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
      if (remotePayload.quickNotes === null) {
        if (this.applyLocalQuickNotes(null)) serverChanged = true;
      } else {
        const validRemote = validateQuickNotes(remotePayload.quickNotes);
        if (!validRemote) {
          warnings?.push('Quick notes exceed the sync limit.');
          skippedScopes?.add('quickNotes');
        } else if (this.applyLocalQuickNotes(validRemote)) {
          serverChanged = true;
        }
      }
    }
    if (scopes.memory && typeof remotePayload.memory === 'string') {
      if (this.applyLocalMemory(remotePayload.memory)) serverChanged = true;
    }
    let syncedSkillIds = previouslySyncedSkillIds;
    if (scopes.skills && remotePayload.skills) {
      const checkedSkills = validateMergedSkills(remotePayload.skills);
      if (!checkedSkills.ok) {
        warnings?.push(checkedSkills.error);
        skippedScopes?.add('skills');
      } else {
        if (this.applyLocalUserSkills(checkedSkills.value, previouslySyncedSkillIds, allowSkillRemoval, replaceAllSkills)) {
          serverChanged = true;
        }
        syncedSkillIds = Object.keys(checkedSkills.value).sort();
      }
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
    skippedScopes?: Set<SnapshotScopeKey>,
    excludedScopes?: ReadonlySet<SnapshotScopeKey>,
    localOverrides?: {
      memory?: LocalReadResult<string>;
      hasQuickNotes?: boolean;
      quickNotes?: unknown;
      skills?: LocalReadResult<Record<string, string>>;
      serverPrefs?: Record<string, unknown>;
    },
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

    if (scopes.preferences && !excludedScopes?.has('preferences')) {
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
      const localServer = localOverrides?.serverPrefs ?? this.readLocalServerPreferences();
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

    if (scopes.shortcuts && !excludedScopes?.has('shortcuts')) {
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

    if (scopes.quickNotes && !excludedScopes?.has('quickNotes')) {
      const localQuickNotes = localOverrides?.hasQuickNotes
        ? localOverrides.quickNotes
        : this.readLocalQuickNotes();
      const mergedNotesRes = mergeInitialQuickNotes(localQuickNotes, remote.quickNotes);
      if (!mergedNotesRes.ok) {
        warnings?.push(mergedNotesRes.error);
        skippedScopes?.add('quickNotes');
      } else {
        if (this.applyLocalQuickNotes(mergedNotesRes.value)) serverChanged = true;
        next.quickNotes = mergedNotesRes.value;
      }
    }

    if (scopes.memory && !excludedScopes?.has('memory')) {
      const localMemoryRes = localOverrides?.memory ?? this.readLocalMemory();
      const remoteMemory = typeof remote.memory === 'string' ? remote.memory : '';
      if (!localMemoryRes.ok) {
        warnings?.push(localMemoryRes.error);
        skippedScopes?.add('memory');
      } else {
        const localMemory = localMemoryRes.value;
        if (localMemory && remoteMemory && localMemory !== remoteMemory) {
          const combined = `${remoteMemory.trimEnd()}\n\n${localMemory.trimStart()}`;
          if (Buffer.byteLength(combined, 'utf8') <= MAX_MEMORY_BYTES) {
            if (this.applyLocalMemory(combined)) serverChanged = true;
            next.memory = combined;
          } else {
            warnings?.push('Personal memory exceeds the sync size limit.');
            skippedScopes?.add('memory');
          }
        } else {
          const mergedMemory = remoteMemory || localMemory;
          if (this.applyLocalMemory(mergedMemory)) {
            serverChanged = true;
          }
          next.memory = mergedMemory;
        }
      }
    }

    let syncedSkillIds = Object.keys(remote.skills ?? {}).sort();
    if (scopes.skills && !excludedScopes?.has('skills')) {
      const localSkillsRes = localOverrides?.skills ?? this.readLocalUserSkills();
      if (!localSkillsRes.ok) {
        warnings?.push(localSkillsRes.error);
        skippedScopes?.add('skills');
      } else {
        const remoteSkills = remote.skills ?? {};
        const mergedSkills: Record<string, string> = { ...localSkillsRes.value, ...remoteSkills };
        const checkedSkills = validateMergedSkills(mergedSkills);
        if (!checkedSkills.ok) {
          warnings?.push(checkedSkills.error);
          skippedScopes?.add('skills');
        } else {
          if (this.applyLocalUserSkills(checkedSkills.value, [], false)) {
            serverChanged = true;
          }
          next.skills = checkedSkills.value;
          syncedSkillIds = Object.keys(checkedSkills.value).sort();
        }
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
    skippedScopes?: Set<SnapshotScopeKey>,
    pendingInitScopes?: ReadonlySet<SnapshotScopeKey>,
    excludedScopes?: ReadonlySet<SnapshotScopeKey>,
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

    const initScopes = pendingInitScopes ?? new Set<SnapshotScopeKey>();
    if (initScopes.size > 0) {
      const singleInitScopes: ConnectSettingsSyncScopes = {
        preferences: scopes.preferences && initScopes.has('preferences') && !excludedScopes?.has('preferences'),
        shortcuts: scopes.shortcuts && initScopes.has('shortcuts') && !excludedScopes?.has('shortcuts'),
        quickNotes: scopes.quickNotes && initScopes.has('quickNotes') && !excludedScopes?.has('quickNotes'),
        memory: scopes.memory && initScopes.has('memory') && !excludedScopes?.has('memory'),
        skills: scopes.skills && initScopes.has('skills') && !excludedScopes?.has('skills'),
        statistics: false,
      };
      const initResult = this.mergeInitialPayload(remote, singleInitScopes, clientSettings, warnings, skippedScopes, excludedScopes);
      if (initResult.serverChanged) serverChanged = true;
      if (initResult.appliedClientSettings) {
        Object.assign(appliedClient, initResult.appliedClientSettings);
        hasClientUpdates = true;
      }
      if (singleInitScopes.preferences) next.preferences = initResult.mergedPayload.preferences;
      if (singleInitScopes.shortcuts) next.shortcuts = initResult.mergedPayload.shortcuts;
      if (singleInitScopes.quickNotes) next.quickNotes = initResult.mergedPayload.quickNotes;
      if (singleInitScopes.memory) next.memory = initResult.mergedPayload.memory;
      if (singleInitScopes.skills) next.skills = initResult.mergedPayload.skills;
    }

    if (scopes.preferences && !initScopes.has('preferences') && !excludedScopes?.has('preferences')) {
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

    if (scopes.shortcuts && !initScopes.has('shortcuts') && !excludedScopes?.has('shortcuts')) {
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

    if (scopes.quickNotes && !initScopes.has('quickNotes') && !excludedScopes?.has('quickNotes')) {
      const b = base.quickNotes === null ? undefined : base.quickNotes;
      const l = this.readLocalQuickNotes();
      const hasRemote = Object.prototype.hasOwnProperty.call(remote, 'quickNotes');
      const r = hasRemote ? (remote.quickNotes === null ? undefined : remote.quickNotes) : b;
      if (hasRemote && r !== undefined && !validateQuickNotes(r)) {
        warnings?.push('Quick notes exceed the sync limit.');
        skippedScopes?.add('quickNotes');
      } else if (canonicalStringify(l) !== canonicalStringify(b)) {
        if (l === undefined) {
          next.quickNotes = null;
        } else {
          const validLocal = validateQuickNotes(l);
          if (!validLocal) {
            warnings?.push('Quick notes exceed the sync limit.');
            skippedScopes?.add('quickNotes');
          } else {
            next.quickNotes = validLocal;
          }
        }
      } else if (hasRemote && canonicalStringify(r) !== canonicalStringify(b)) {
        if (r === undefined) {
          if (this.applyLocalQuickNotes(null)) serverChanged = true;
          next.quickNotes = null;
        } else {
          const validRemote = validateQuickNotes(r);
          if (!validRemote) {
            warnings?.push('Quick notes exceed the sync limit.');
            skippedScopes?.add('quickNotes');
          } else {
            if (this.applyLocalQuickNotes(validRemote)) serverChanged = true;
            next.quickNotes = validRemote;
          }
        }
      } else {
        next.quickNotes = l === undefined ? null : l;
      }
    }

    if (scopes.memory && !initScopes.has('memory') && !excludedScopes?.has('memory')) {
      const b = typeof base.memory === 'string' ? base.memory : '';
      const localMemoryRes = this.readLocalMemory();
      const r = typeof remote.memory === 'string' ? remote.memory : b;
      if (!localMemoryRes.ok) {
        warnings?.push(localMemoryRes.error);
        skippedScopes?.add('memory');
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

    let syncedSkillIds = Object.keys(next.skills ?? remote.skills ?? base.skills ?? {}).sort();
    if (scopes.skills && !initScopes.has('skills') && !excludedScopes?.has('skills')) {
      const remoteSkillsCheck = remote.skills ? validateMergedSkills(remote.skills) : null;
      if (remoteSkillsCheck && !remoteSkillsCheck.ok) {
        warnings?.push(remoteSkillsCheck.error);
        skippedScopes?.add('skills');
      } else {
        const baseSkills = base.skills ?? {};
        const localSkillsRes = this.readLocalUserSkills();
        if (!localSkillsRes.ok) {
          warnings?.push(localSkillsRes.error);
          skippedScopes?.add('skills');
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
          const checkedSkills = validateMergedSkills(mergedSkills);
          if (!checkedSkills.ok) {
            warnings?.push(checkedSkills.error);
            skippedScopes?.add('skills');
          } else {
            if (this.applyLocalUserSkills(checkedSkills.value, removedByRemote, removedByRemote.length > 0)) {
              serverChanged = true;
            }
            next.skills = checkedSkills.value;
            syncedSkillIds = Object.keys(checkedSkills.value).sort();
          }
        }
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
      const skippedScopes = new Set<SnapshotScopeKey>();
      const formatWarnings = () => {
        const unique = [...new Set(warnings.filter(Boolean))];
        return unique.length > 0 ? unique.join(' ') : null;
      };
      // Bind sync consent strictly to the account: if a different account is now signed in
      // and this is not an explicit user activation, disable sync and clear previous account state
      // immediately before reading or uploading anything.
      if (rawFile.accountId && rawFile.accountId !== accountId && !activate) {
        const resetState = this.resetSyncCursor();
        return {
          action: 'noop',
          state: resetState,
          appliedClientSettings: null,
          serverChanged: false,
        };
      }
      try {
        const remote = await this.fetchCloudSnapshot(input.clerkToken);
        if (isStale()) return staleNoop();
        const remotePayload = sanitizeCloudPayload(remote.payload);
        const strategy: SyncStrategy = input.strategy ?? 'merge';

        let file = rawFile;
        if (file.accountId && file.accountId !== accountId) {
          this.getStore()?.clearImportedActivity(accountId);
          file = {
            ...file,
            accountId,
            version: 0,
            lastSyncedSkillIds: [],
            lastSyncedPayload: null,
            pendingScopeInit: [],
            pendingReconcileScopes: [],
            activityLastSeq: 0,
          };
        } else {
          this.getStore()?.clearImportedActivity(accountId);
          if (!file.accountId) {
            file = { ...file, accountId };
          }
        }

        // If another device explicitly cleared cloud data (`remote.payload === null`),
        // treat the tombstone as a synchronization boundary on synced peers: turn off sync locally
        // and clear sync cursor/ledger without deleting local files so peers never silently
        // recreate cleared cloud data.
        const cloudIsCleared = !remote.payload;
        if (file.version > 0 && cloudIsCleared && !activate) {
          const resetState = this.resetSyncCursor();
          return {
            action: 'noop',
            state: resetState,
            appliedClientSettings: null,
            serverChanged: false,
            hasPendingLocalChanges: false,
          };
        }
        if (file.version > 0 && (cloudIsCleared || remote.version < file.version)) {
          this.getStore()?.clearActivitySyncLedger(accountId);
          file = {
            ...file,
            version: 0,
            lastSyncedSkillIds: [],
            lastSyncedPayload: null,
            pendingScopeInit: [],
            pendingReconcileScopes: [],
            activityLastSeq: 0,
          };
        }

        const pendingInitSet = new Set<SnapshotScopeKey>(
          file.pendingScopeInit.filter(key => file.scopes[key]),
        );
        const pendingReconcileSet = new Set<SnapshotScopeKey>(
          file.pendingReconcileScopes.filter(key => file.scopes[key]),
        );
        const needsScopeReconcile = pendingInitSet.size > 0 || pendingReconcileSet.size > 0;
        const nextPendingInit = () =>
          [...skippedScopes].filter(key => file.scopes[key] && (pendingInitSet.has(key) || !file.lastSyncedPayload));
        const nextPendingReconcile = () =>
          [...skippedScopes].filter(key => file.scopes[key] && !(pendingInitSet.has(key) || !file.lastSyncedPayload));
        const hasPendingActivity = () => {
          const store = this.getStore();
          if (!file.scopes.statistics || !store) return false;
          const projectNames = new Map<string, string>(store.projects().map(p => [p.id, p.name]));
          return store.unsyncedActivityEvents(ev => this.activityEventFingerprint(ev, projectNames), accountId).length > 0;
        };

        // REPLACE-LOCAL STRATEGY ("Use cloud"): apply cloud snapshot over local and stop.
        if (strategy === 'replace-local') {
          const applied = remote.version > 0 && remote.payload
            ? this.applyRemotePayload(
              remotePayload,
              file.scopes,
              file.lastSyncedSkillIds,
              true,
              true,
              warnings,
              skippedScopes,
            )
            : { appliedClientSettings: null, serverChanged: false, syncedSkillIds: file.lastSyncedSkillIds };
          const activity = await this.syncActivityIncremental(input.clerkToken, file, accountId, false, isStale);
          if (isStale()) return staleNoop();
          const nextBaseline = remote.version > 0 && remote.payload
            ? preserveSkippedScopeBaselines(remotePayload, file.lastSyncedPayload, skippedScopes)
            : null;
          const state = this.saveFile({
            ...file,
            accountId,
            version: remote.payload ? remote.version : 0,
            lastSyncedAt: remote.updatedAt ?? new Date().toISOString(),
            lastSyncedByDevice: remote.updatedByDevice,
            lastError: formatWarnings(),
            lastSyncedSkillIds: applied.syncedSkillIds,
            lastSyncedPayload: nextBaseline,
            pendingScopeInit: nextPendingInit(),
            pendingReconcileScopes: nextPendingReconcile(),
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
        // baseline-aware 3-way merge and detect unsynced local settings/activity even on equal version.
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
              pendingScopeInit: [],
              pendingReconcileScopes: [],
              lastError: formatWarnings(),
              activityLastSeq: activity.activityLastSeq,
              ...(activity.importedCount > 0 ? { lastSyncedAt: new Date().toISOString() } : {}),
            }, true, activate);
            return {
              action: activity.importedCount > 0 ? 'pulled' : 'noop',
              state,
              appliedClientSettings: null,
              serverChanged: activity.importedCount > 0,
              hasPendingLocalChanges: hasPendingActivity(),
            };
          }
          if (remote.version !== file.version || file.version === 0 || needsScopeReconcile) {
            const allowSkillRemoval = file.version > 0 && (remote.version > file.version || pendingReconcileSet.has('skills'));
            const merged = file.version > 0 && file.lastSyncedPayload
              ? this.applyAndMergeThreeWay(
                file.lastSyncedPayload,
                remotePayload,
                file.scopes,
                input.clientSettings,
                allowSkillRemoval,
                warnings,
                skippedScopes,
                pendingInitSet,
              )
              : this.mergeInitialPayload(remotePayload, file.scopes, input.clientSettings, warnings, skippedScopes);
            const hasPendingLocalChanges =
              canonicalStringify(merged.mergedPayload) !== canonicalStringify(remotePayload) ||
              hasPendingActivity();
            const nextBaseline = preserveSkippedScopeBaselines(remotePayload, file.lastSyncedPayload, skippedScopes);
            const state = this.saveFile({
              ...file,
              accountId,
              version: remote.version,
              lastSyncedAt: remote.updatedAt ?? new Date().toISOString(),
              lastSyncedByDevice: remote.updatedByDevice,
              lastError: formatWarnings(),
              lastSyncedSkillIds: skippedScopes.has('skills') ? file.lastSyncedSkillIds : merged.syncedSkillIds,
              lastSyncedPayload: nextBaseline,
              pendingScopeInit: nextPendingInit(),
              pendingReconcileScopes: nextPendingReconcile(),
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
          // Equal-version pull: detect local edits made offline or before exit so caller pushes them.
          const baseline = file.lastSyncedPayload ?? remotePayload;
          const localSnapshot = this.buildPayloadForPush(baseline, file.scopes, input.clientSettings, false, warnings, skippedScopes);
          const hasLocalSettingsDrift = canonicalStringify(localSnapshot) !== canonicalStringify(baseline);
          const hasPendingLocalChanges = hasLocalSettingsDrift || hasPendingActivity();
          const state = this.saveFile({
            ...file,
            accountId,
            lastError: formatWarnings(),
            pendingScopeInit: nextPendingInit(),
            pendingReconcileScopes: nextPendingReconcile(),
            activityLastSeq: activity.activityLastSeq,
            ...(activity.importedCount > 0 ? { lastSyncedAt: new Date().toISOString() } : {}),
          }, true, activate);
          return {
            action: activity.importedCount > 0 ? 'pulled' : 'noop',
            state,
            appliedClientSettings: null,
            serverChanged: activity.importedCount > 0,
            hasPendingLocalChanges,
          };
        }

        // AUTO / PUSH MODE when cloud differs from our cursor OR a scope was re-enabled / skipped
        // (and strategy !== 'replace-cloud'): pull & merge first so unseen changes survive!
        if (
          (input.mode === 'auto' || input.mode === 'push') &&
          strategy !== 'replace-cloud' &&
          remote.version > 0 &&
          (remote.version !== file.version || needsScopeReconcile) &&
          remote.payload
        ) {
          const isInitialDevice = file.version === 0;
          const allowSkillRemoval = !isInitialDevice && (remote.version > file.version || pendingReconcileSet.has('skills'));

          let mergedPayload: CloudSettingsSyncPayload;
          let appliedClientSettings: Record<string, string | null> | null;
          let serverChanged: boolean;
          let syncedSkillIds: string[];
          let pushBasePayload: CloudSettingsSyncPayload | null = file.lastSyncedPayload;
          let pushClientSettings = input.clientSettings;
          let initialLocalOverrides: {
            memory?: LocalReadResult<string>;
            hasQuickNotes?: boolean;
            quickNotes?: unknown;
            skills?: LocalReadResult<Record<string, string>>;
            serverPrefs?: Record<string, unknown>;
          } | undefined;

          if (!isInitialDevice && file.lastSyncedPayload) {
            const merged = this.applyAndMergeThreeWay(
              file.lastSyncedPayload,
              remotePayload,
              file.scopes,
              input.clientSettings,
              allowSkillRemoval,
              warnings,
              skippedScopes,
              pendingInitSet,
            );
            mergedPayload = merged.mergedPayload;
            appliedClientSettings = merged.appliedClientSettings;
            serverChanged = merged.serverChanged;
            syncedSkillIds = merged.syncedSkillIds;
            pushBasePayload = preserveSkippedScopeBaselines(remotePayload, file.lastSyncedPayload, skippedScopes);
            pushClientSettings = merged.appliedClientSettings
              ? { ...(input.clientSettings ?? {}), ...merged.appliedClientSettings }
              : input.clientSettings;
          } else {
            // Capture original local state BEFORE applying the initial merge to disk
            // so a 409 conflict retry merges against the original local input without duplicating text.
            initialLocalOverrides = {
              memory: this.readLocalMemory(),
              hasQuickNotes: true,
              quickNotes: this.readLocalQuickNotes(),
              skills: this.readLocalUserSkills(),
              serverPrefs: this.readLocalServerPreferences(),
            };
            const merged = this.mergeInitialPayload(
              remotePayload,
              file.scopes,
              input.clientSettings,
              warnings,
              skippedScopes,
              undefined,
              initialLocalOverrides,
            );
            mergedPayload = merged.mergedPayload;
            appliedClientSettings = merged.appliedClientSettings;
            serverChanged = merged.serverChanged;
            syncedSkillIds = merged.syncedSkillIds;
            // On an initial-device merge, a 409 retry must re-run initial merge (with skipped scopes
            // excluded) using the original local client settings rather than post-merge client values.
            pushBasePayload = null;
            pushClientSettings = input.clientSettings;
          }

          if (canonicalStringify(mergedPayload) !== canonicalStringify(remotePayload)) {
            const pushed = await this.pushWithRetry(
              input.clerkToken,
              remote,
              mergedPayload,
              file.scopes,
              pushClientSettings,
              true,
              !activate,
              syncedSkillIds,
              pushBasePayload,
              accountId,
              warnings,
              skippedScopes,
              pendingInitSet,
              isStale,
              initialLocalOverrides,
            );
            if (!pushed || isStale()) return staleNoop();
            if (pushed.abortedOnClear) {
              const resetState = this.resetSyncCursor();
              return {
                action: 'noop',
                state: resetState,
                appliedClientSettings: null,
                serverChanged: false,
                hasPendingLocalChanges: false,
              };
            }
            const activity = await this.syncActivityIncremental(
              input.clerkToken,
              file,
              accountId,
              true,
              isStale,
              pushed.clearGeneration ?? remote.clearGeneration ?? 0,
            );
            if (isStale()) return staleNoop();
            if (activity.cloudCleared && !activate) {
              const resetState = this.resetSyncCursor();
              return {
                action: 'noop',
                state: resetState,
                appliedClientSettings: null,
                serverChanged: false,
                hasPendingLocalChanges: false,
              };
            }
            const finalAppliedClientSettings = pushed.appliedClientSettings
              ? { ...(appliedClientSettings ?? {}), ...pushed.appliedClientSettings }
              : appliedClientSettings;
            const nextBaseline = preserveSkippedScopeBaselines(pushed.payload, file.lastSyncedPayload, skippedScopes);
            const state = this.saveFile({
              ...file,
              accountId,
              version: pushed.version,
              lastSyncedAt: pushed.updatedAt,
              lastSyncedByDevice: pushed.updatedByDevice,
              lastError: formatWarnings(),
              lastSyncedSkillIds: file.scopes.skills && !skippedScopes.has('skills')
                ? Object.keys(pushed.payload.skills ?? {}).sort()
                : file.lastSyncedSkillIds,
              lastSyncedPayload: nextBaseline,
              pendingScopeInit: nextPendingInit(),
              pendingReconcileScopes: nextPendingReconcile(),
              activityLastSeq: pushed.cloudCleared ? 0 : activity.activityLastSeq,
            }, true, activate);
            return {
              action: 'merged',
              state,
              appliedClientSettings: finalAppliedClientSettings,
              serverChanged: serverChanged || pushed.serverChanged || activity.importedCount > 0,
            };
          }
          const activity = await this.syncActivityIncremental(
            input.clerkToken,
            file,
            accountId,
            true,
            isStale,
            remote.clearGeneration ?? 0,
          );
          if (isStale()) return staleNoop();
          if (activity.cloudCleared && !activate) {
            const resetState = this.resetSyncCursor();
            return {
              action: 'noop',
              state: resetState,
              appliedClientSettings: null,
              serverChanged: false,
              hasPendingLocalChanges: false,
            };
          }
          const nextBaseline = preserveSkippedScopeBaselines(remotePayload, file.lastSyncedPayload, skippedScopes);
          const state = this.saveFile({
            ...file,
            accountId,
            version: remote.version,
            lastSyncedAt: activity.pushedCount > 0 ? new Date().toISOString() : (remote.updatedAt ?? new Date().toISOString()),
            lastSyncedByDevice: activity.pushedCount > 0 ? this.getDeviceLabel() : remote.updatedByDevice,
            lastError: formatWarnings(),
            lastSyncedSkillIds: file.scopes.skills && !skippedScopes.has('skills') ? syncedSkillIds : file.lastSyncedSkillIds,
            lastSyncedPayload: nextBaseline,
            pendingScopeInit: nextPendingInit(),
            pendingReconcileScopes: nextPendingReconcile(),
            activityLastSeq: activity.activityLastSeq,
          }, true, activate);
          return {
            action: activity.pushedCount > 0 ? 'merged' : 'pulled',
            state,
            appliedClientSettings,
            serverChanged: serverChanged || activity.importedCount > 0,
          };
        }

        // PUSH MODE (or AUTO when cloud is empty/cleared or at our version)
        const nextPayload = this.buildPayloadForPush(remotePayload, file.scopes, input.clientSettings, false, warnings, skippedScopes);
        if (remote.version > 0 && remote.payload && canonicalStringify(nextPayload) === canonicalStringify(remotePayload)) {
          const activity = await this.syncActivityIncremental(
            input.clerkToken,
            file,
            accountId,
            true,
            isStale,
            remote.clearGeneration ?? 0,
          );
          if (isStale()) return staleNoop();
          if (activity.cloudCleared && !activate) {
            const resetState = this.resetSyncCursor();
            return {
              action: 'noop',
              state: resetState,
              appliedClientSettings: null,
              serverChanged: false,
              hasPendingLocalChanges: false,
            };
          }
          const activityChanged = activity.importedCount > 0 || activity.pushedCount > 0;
          const nextBaseline = preserveSkippedScopeBaselines(nextPayload, file.lastSyncedPayload, skippedScopes);
          const state = this.saveFile({
            ...file,
            accountId,
            version: remote.version,
            lastSyncedAt: activityChanged ? new Date().toISOString() : (remote.updatedAt ?? new Date().toISOString()),
            lastSyncedByDevice: activity.pushedCount > 0 ? this.getDeviceLabel() : remote.updatedByDevice,
            lastError: formatWarnings(),
            lastSyncedSkillIds: file.scopes.skills && !skippedScopes.has('skills')
              ? Object.keys(nextPayload.skills ?? {}).sort()
              : file.lastSyncedSkillIds,
            lastSyncedPayload: nextBaseline,
            pendingScopeInit: nextPendingInit(),
            pendingReconcileScopes: nextPendingReconcile(),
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
          !activate && strategy !== 'replace-cloud',
          file.lastSyncedSkillIds,
          strategy !== 'replace-cloud' ? file.lastSyncedPayload : null,
          accountId,
          warnings,
          skippedScopes,
          pendingInitSet,
          isStale,
        );
        if (!pushed || isStale()) return staleNoop();
        if (pushed.abortedOnClear) {
          const resetState = this.resetSyncCursor();
          return {
            action: 'noop',
            state: resetState,
            appliedClientSettings: null,
            serverChanged: false,
            hasPendingLocalChanges: false,
          };
        }
        const activity = await this.syncActivityIncremental(
          input.clerkToken,
          file,
          accountId,
          true,
          isStale,
          pushed.clearGeneration ?? remote.clearGeneration ?? 0,
        );
        if (isStale()) return staleNoop();
        if (activity.cloudCleared && !activate) {
          const resetState = this.resetSyncCursor();
          return {
            action: 'noop',
            state: resetState,
            appliedClientSettings: null,
            serverChanged: false,
            hasPendingLocalChanges: false,
          };
        }
        const nextBaseline = preserveSkippedScopeBaselines(pushed.payload, file.lastSyncedPayload, skippedScopes);
        const state = this.saveFile({
          ...file,
          accountId,
          version: pushed.version,
          lastSyncedAt: pushed.updatedAt,
          lastSyncedByDevice: pushed.updatedByDevice,
          lastError: formatWarnings(),
          lastSyncedSkillIds: file.scopes.skills && !skippedScopes.has('skills')
            ? Object.keys(pushed.payload.skills ?? {}).sort()
            : file.lastSyncedSkillIds,
          lastSyncedPayload: nextBaseline,
          pendingScopeInit: nextPendingInit(),
          pendingReconcileScopes: nextPendingReconcile(),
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
    abortOnClear: boolean,
    lastSyncedSkillIds: string[],
    basePayload: CloudSettingsSyncPayload | null,
    accountId: string,
    warnings: string[],
    skippedScopes: Set<SnapshotScopeKey>,
    pendingInitScopes: ReadonlySet<SnapshotScopeKey>,
    isStale: () => boolean,
    initialLocalOverrides?: {
      memory?: LocalReadResult<string>;
      hasQuickNotes?: boolean;
      quickNotes?: unknown;
      skills?: LocalReadResult<Record<string, string>>;
      serverPrefs?: Record<string, unknown>;
    },
  ): Promise<{
    version: number;
    clearGeneration: number;
    updatedAt: string;
    updatedByDevice: string | null;
    payload: CloudSettingsSyncPayload;
    appliedClientSettings: Record<string, string | null> | null;
    serverChanged: boolean;
    cloudCleared: boolean;
    abortedOnClear?: boolean;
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
    // Exclude any scopes already skipped before the 409 so conflict retries never overwrite
    // preserved oversize/over-limit/unreadable collections in cloud or local state.
    const excludedScopes = new Set<SnapshotScopeKey>(skippedScopes);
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
    // If another device explicitly cleared cloud data while our write was in flight,
    // respect the clear tombstone boundary instead of recreating cloud settings.
    if (!first.conflict.payload && abortOnClear) {
      return {
        version: first.conflict.version,
        clearGeneration: first.conflict.clearGeneration ?? 0,
        updatedAt: '',
        updatedByDevice: null,
        payload,
        appliedClientSettings: null,
        serverChanged: false,
        cloudCleared: true,
        abortedOnClear: true,
      };
    }
    if (first.conflict.version === 0 || !first.conflict.payload) {
      merged = this.buildPayloadForPush(latestRemotePayload, scopes, clientSettings, false, warnings, skippedScopes, excludedScopes);
    } else if (preserveRemoteIfLocalEmpty && basePayload) {
      const allowSkillRemoval = first.conflict.version > remote.version;
      const threeWay = this.applyAndMergeThreeWay(
        basePayload,
        latestRemotePayload,
        scopes,
        clientSettings,
        allowSkillRemoval,
        warnings,
        skippedScopes,
        pendingInitScopes,
        excludedScopes,
      );
      merged = threeWay.mergedPayload;
      appliedClientSettings = threeWay.appliedClientSettings;
      serverChanged = threeWay.serverChanged;
    } else if (preserveRemoteIfLocalEmpty) {
      const initial = this.mergeInitialPayload(
        latestRemotePayload,
        scopes,
        clientSettings,
        warnings,
        skippedScopes,
        excludedScopes,
        initialLocalOverrides,
      );
      merged = initial.mergedPayload;
      appliedClientSettings = initial.appliedClientSettings;
      serverChanged = initial.serverChanged;
    } else {
      merged = this.buildPayloadForPush(latestRemotePayload, scopes, clientSettings, false, warnings, skippedScopes, excludedScopes);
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
