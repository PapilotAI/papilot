import {
  SHARE_STORAGE_PREFIX,
  type ShareGuestComment,
  type ShareGuestCommentCreate,
} from '../../share-contract.ts';

export interface StoredParticipant {
  participantId: string;
  participantToken: string;
  displayName: string;
}

// One outbox entry per comment (clientId): the server state the reviewer's
// change builds on and the reviewer's latest intent for that comment. The app
// sends at most one request per comment, derived from the entry, and when a
// request settles it reconciles the entry against the intent as it is then
// (which may have changed meanwhile) instead of clearing it.
export type CommentIntent = { op: 'save'; body: string } | { op: 'delete' };

export interface OutboxEntry {
  clientId: string;
  /** Last server-confirmed revision; 0 while the comment is not known to exist on the server. */
  revision: number;
  /** Create payload, kept until the server confirms the comment. */
  create?: ShareGuestCommentCreate;
  /** The create may have reached the server, so retries resend this exact payload. */
  createSent?: boolean;
  intent: CommentIntent;
  /** Server version from a 409, shown until the reviewer chooses. Blocks sending. */
  conflict?: ShareGuestComment;
  error?: string;
  /** A failure that retrying the same request will not fix; waits for the reviewer. */
  paused?: boolean;
  createdAt: string;
  updatedAt: string;
}

export type Outbox = Record<string, OutboxEntry>;

export type OutboxRequest =
  | { op: 'create'; payload: ShareGuestCommentCreate }
  | { op: 'edit'; body: string; baseRevision: number }
  | { op: 'delete'; revision: number };

export interface CommentConflict {
  clientId: string;
  attemptedOp: 'edit' | 'delete';
  attemptedBody?: string;
  serverComment: ShareGuestComment;
}

export interface ViewerComment extends ShareGuestComment {
  pending?: 'create' | 'edit' | 'delete';
  failedError?: string;
  paused?: boolean;
}

export const NAME_STORAGE_KEY = `${SHARE_STORAGE_PREFIX}name`;
export const THEME_STORAGE_KEY = `${SHARE_STORAGE_PREFIX}theme`;
export const participantStorageKey = (shareId: string) => `${SHARE_STORAGE_PREFIX}${shareId}`;
// Each comment's entry has its own key, so tabs writing different comments never overwrite each other.
export const outboxKeyPrefix = (shareId: string, participantId: string) => `${SHARE_STORAGE_PREFIX}outbox:${shareId}:${participantId}:`;
export const outboxStorageKey = (shareId: string, participantId: string, clientId: string) => outboxKeyPrefix(shareId, participantId) + clientId;

const memoryStore = new Map<string, string>();
let storageProbe: boolean | null = null;

export function isLocalStorageAvailable(): boolean {
  if (storageProbe !== null) return storageProbe;
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      storageProbe = false;
      return false;
    }
    const probeKey = `${SHARE_STORAGE_PREFIX}__probe__`;
    window.localStorage.setItem(probeKey, '1');
    window.localStorage.removeItem(probeKey);
    storageProbe = true;
    return true;
  } catch {
    storageProbe = false;
    return false;
  }
}

export function resetStorageProbeForTests(): void {
  storageProbe = null;
  memoryStore.clear();
}

export function readStorage(key: string): string | null {
  // A value this tab could not persist stays authoritative here until a later write succeeds.
  const unsaved = memoryStore.get(key);
  if (unsaved !== undefined) return unsaved;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const value = window.localStorage.getItem(key);
      if (value !== null) return value;
    }
  } catch {
    // Blocked storage reads as empty.
  }
  return null;
}

/** Whether a value written in this tab is held only in tab memory because storage refused it. */
export function isUnsaved(key: string): boolean {
  return memoryStore.has(key);
}

/** Whether any value written in this tab is held only in tab memory. */
export function hasUnsavedStorage(): boolean {
  return memoryStore.size > 0;
}

export function writeStorage(key: string, value: string): boolean {
  memoryStore.set(key, value);
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(key, value);
      memoryStore.delete(key);
      return true;
    }
  } catch {
    // Tab memory keeps the session working even when storage is blocked.
  }
  return false;
}

export function removeStorage(key: string): void {
  memoryStore.delete(key);
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.removeItem(key);
    }
  } catch {
    // Ignore blocked storage.
  }
}

export function loadParticipant(shareId: string): StoredParticipant | null {
  const raw = readStorage(participantStorageKey(shareId));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredParticipant>;
    if (
      typeof parsed?.participantId === 'string' &&
      typeof parsed?.participantToken === 'string' &&
      typeof parsed?.displayName === 'string' &&
      parsed.participantId &&
      parsed.participantToken
    ) {
      return {
        participantId: parsed.participantId,
        participantToken: parsed.participantToken,
        displayName: parsed.displayName,
      };
    }
  } catch {
    // Corrupt entry is ignored.
  }
  return null;
}

export function saveParticipant(shareId: string, participant: StoredParticipant): boolean {
  const ok = writeStorage(participantStorageKey(shareId), JSON.stringify(participant));
  writeStorage(NAME_STORAGE_KEY, participant.displayName);
  return ok;
}

export function clearParticipant(shareId: string): void {
  removeStorage(participantStorageKey(shareId));
}

export function loadPreferredName(): string {
  return readStorage(NAME_STORAGE_KEY)?.trim() ?? '';
}

export function listStorageKeys(prefix: string): string[] {
  const keys = new Set([...memoryStore.keys()].filter(key => key.startsWith(prefix)));
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      for (let index = 0; index < window.localStorage.length; index++) {
        const key = window.localStorage.key(index);
        if (key?.startsWith(prefix)) keys.add(key);
      }
    }
  } catch {
    // Blocked storage only has tab memory.
  }
  return [...keys];
}

function parseEntry(raw: string | null, clientId: string): OutboxEntry | null {
  if (!raw) return null;
  try {
    const entry = JSON.parse(raw) as Partial<OutboxEntry> | null;
    const intent = entry?.intent;
    const validIntent = intent?.op === 'delete' || (intent?.op === 'save' && typeof intent.body === 'string');
    if (!entry || entry.clientId !== clientId || typeof entry.revision !== 'number' || !validIntent) return null;
    if (entry.revision === 0 && !entry.create) return null;
    return entry as OutboxEntry;
  } catch {
    return null;
  }
}

export function loadOutbox(shareId: string, participantId: string): Outbox {
  const prefix = outboxKeyPrefix(shareId, participantId);
  const outbox: Outbox = {};
  for (const key of listStorageKeys(prefix)) {
    const clientId = key.slice(prefix.length);
    const entry = parseEntry(readStorage(key), clientId);
    if (entry) outbox[clientId] = entry;
  }
  return outbox;
}

/** Drops every stored entry of a participant whose token the server no longer accepts. */
export function clearOutbox(shareId: string, participantId: string): void {
  for (const key of listStorageKeys(outboxKeyPrefix(shareId, participantId))) removeStorage(key);
}

/** Applies a transition to the stored entry, re-read first so another tab's newer write is not lost. */
export function updateStoredEntry(
  shareId: string,
  participantId: string,
  clientId: string,
  transition: (entry: OutboxEntry | undefined) => OutboxEntry | null,
): OutboxEntry | null {
  const key = outboxStorageKey(shareId, participantId, clientId);
  const next = transition(parseEntry(readStorage(key), clientId) ?? undefined);
  if (next) writeStorage(key, JSON.stringify(next));
  else removeStorage(key);
  return next;
}

// Pure transitions. Reviewer actions change the intent; settle* functions apply a
// server answer and keep whatever the reviewer asked for meanwhile.

export function addComment(clientId: string, payload: ShareGuestCommentCreate, now = new Date().toISOString()): OutboxEntry {
  return { clientId, revision: 0, create: payload, intent: { op: 'save', body: payload.body }, createdAt: now, updatedAt: now };
}

export function editIntent(
  entry: OutboxEntry | undefined,
  clientId: string,
  body: string,
  serverRevision: number,
  now = new Date().toISOString(),
): OutboxEntry {
  if (!entry) return { clientId, revision: serverRevision, intent: { op: 'save', body }, createdAt: now, updatedAt: now };
  const create = entry.create && !entry.createSent ? { ...entry.create, body } : entry.create;
  return { ...entry, create, intent: { op: 'save', body }, error: undefined, paused: undefined, updatedAt: now };
}

/** Returns null when the comment never reached the server, so nothing needs sending. */
export function deleteIntent(
  entry: OutboxEntry | undefined,
  clientId: string,
  serverRevision: number,
  now = new Date().toISOString(),
): OutboxEntry | null {
  if (!entry) return { clientId, revision: serverRevision, intent: { op: 'delete' }, createdAt: now, updatedAt: now };
  if (entry.revision === 0 && !entry.createSent) return null;
  return { ...entry, intent: { op: 'delete' }, error: undefined, paused: undefined, updatedAt: now };
}

export function retryEntry(entry: OutboxEntry | undefined): OutboxEntry | null {
  return entry ? { ...entry, error: undefined, paused: undefined } : null;
}

/** Reapply the reviewer's intent on top of the server version shown in the conflict. */
export function keepMine(entry: OutboxEntry | undefined): OutboxEntry | null {
  if (!entry?.conflict) return entry ?? null;
  return { ...entry, revision: Math.max(entry.revision, entry.conflict.revision), conflict: undefined, error: undefined, paused: undefined };
}

/** The request that moves the comment toward the intent, or null while it waits for the reviewer. */
export function nextRequest(entry: OutboxEntry): OutboxRequest | null {
  if (entry.conflict || entry.paused) return null;
  if (entry.revision === 0) return entry.create ? { op: 'create', payload: entry.create } : null;
  if (entry.intent.op === 'delete') return { op: 'delete', revision: entry.revision };
  return { op: 'edit', body: entry.intent.body, baseRevision: entry.revision };
}

/** Freeze the create payload before sending: once it may have landed, retries must be identical. */
export function markCreateSent(entry: OutboxEntry | undefined): OutboxEntry | null {
  return entry ? { ...entry, createSent: true } : null;
}

function confirmed(entry: OutboxEntry, revision: number): OutboxEntry {
  return { ...entry, revision, create: undefined, createSent: undefined, error: undefined, paused: undefined };
}

/** A create or edit succeeded; done only if the reviewer still wants exactly what the server now has. */
export function settleSaved(entry: OutboxEntry | undefined, saved: ShareGuestComment): OutboxEntry | null {
  if (!entry) return null;
  // A late answer older than the confirmed revision says nothing about what the server has now.
  if (saved.revision < entry.revision) return entry;
  if (entry.intent.op === 'save' && entry.intent.body === saved.body && !entry.conflict) return null;
  return confirmed(entry, Math.max(entry.revision, saved.revision));
}

/** 409 revision_conflict: keep the latest intent and show it against the server version. */
export function settleConflict(entry: OutboxEntry | undefined, current: ShareGuestComment): OutboxEntry | null {
  if (!entry) return null;
  if (current.revision < entry.revision) return entry;
  if (entry.intent.op === 'save' && entry.intent.body === current.body) return null;
  return { ...confirmed(entry, current.revision), conflict: current };
}

export function settleFailed(
  entry: OutboxEntry | undefined,
  request: OutboxRequest,
  failure: { error: string; paused: boolean; rejected: boolean },
): OutboxEntry | null {
  if (!entry) return null;
  if (request.op === 'create' && failure.rejected && entry.revision === 0 && entry.create) {
    // The server refused to store the comment, so its text may change again and a delete is local.
    if (entry.intent.op === 'delete') return null;
    return { ...entry, create: { ...entry.create, body: entry.intent.body }, createSent: false, error: failure.error, paused: failure.paused };
  }
  return { ...entry, error: failure.error, paused: failure.paused };
}

export function outboxConflicts(outbox: Outbox): Record<string, CommentConflict> {
  const conflicts: Record<string, CommentConflict> = {};
  for (const entry of Object.values(outbox)) {
    if (!entry.conflict) continue;
    conflicts[entry.clientId] = {
      clientId: entry.clientId,
      attemptedOp: entry.intent.op === 'delete' ? 'delete' : 'edit',
      ...(entry.intent.op === 'save' ? { attemptedBody: entry.intent.body } : {}),
      serverComment: entry.conflict,
    };
  }
  return conflicts;
}

export function mergeServerAndOutbox(serverComments: ShareGuestComment[], outbox: Outbox): ViewerComment[] {
  const merged: ViewerComment[] = [];
  const seen = new Set<string>();

  for (const comment of serverComments) {
    seen.add(comment.clientId);
    const entry = outbox[comment.clientId];
    if (!entry || entry.conflict) {
      merged.push(comment);
    } else if (entry.intent.op === 'delete') {
      // A pending delete hides the comment unless it failed for good.
      if (entry.paused && entry.error) merged.push({ ...comment, pending: 'delete', failedError: entry.error, paused: true });
    } else {
      merged.push({ ...comment, body: entry.intent.body, updatedAt: entry.updatedAt, pending: 'edit', failedError: entry.error, paused: entry.paused });
    }
  }

  const unconfirmed = Object.values(outbox)
    .filter(entry => entry.revision === 0 && entry.create && entry.intent.op === 'save' && !seen.has(entry.clientId))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  for (const entry of unconfirmed) {
    const payload = entry.create!;
    merged.push({
      commentId: `pending:${entry.clientId}`,
      clientId: entry.clientId,
      snapshotId: payload.snapshotId,
      kind: payload.kind,
      page: payload.page,
      rect: payload.rect,
      rects: payload.rects,
      quote: payload.quote,
      body: entry.intent.op === 'save' ? entry.intent.body : payload.body,
      revision: 0,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      pending: 'create',
      failedError: entry.error,
      paused: entry.paused,
    });
  }
  return merged;
}
