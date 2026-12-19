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
  readOnlyShares.clear();
}

export function readStorage(key: string): string | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage.getItem(key);
  } catch {
    // Blocked storage reads as empty.
  }
  return null;
}

/** Returns false when storage refused the write. */
export function writeStorage(key: string, value: string): boolean {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(key, value);
      return true;
    }
  } catch {
    // Refused (full or blocked).
  }
  return false;
}

/** Returns false when storage refused the removal. */
export function removeStorage(key: string): boolean {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.removeItem(key);
      return true;
    }
  } catch {
    // Blocked storage.
  }
  return false;
}

function loadParticipant(shareId: string): StoredParticipant | null {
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

export function loadPreferredName(): string {
  return readStorage(NAME_STORAGE_KEY)?.trim() ?? '';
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

function loadOutbox(shareId: string, participantId: string): Outbox {
  const prefix = outboxKeyPrefix(shareId, participantId);
  const outbox: Outbox = {};
  try {
    const storage = typeof window !== 'undefined' ? window.localStorage : undefined;
    for (let index = 0; storage && index < storage.length; index++) {
      const key = storage.key(index);
      if (!key?.startsWith(prefix)) continue;
      const clientId = key.slice(prefix.length);
      const entry = parseEntry(storage.getItem(key), clientId);
      if (entry) outbox[clientId] = entry;
    }
  } catch {
    // Blocked storage has no entries.
  }
  return outbox;
}

// Shares whose storage refused a write in this tab; they stay read-only until the page reloads.
const readOnlyShares = new Set<string>();

/**
 * One tab's view of a share's reviewer and outbox, which every tab shares
 * through localStorage. Storage is required for writing: when it refuses a
 * write, the change is not applied and the store turns read-only for the rest
 * of the page's life. A read-only store still reads what is stored, but holds
 * no state of its own, so nothing it shows can differ from storage.
 */
export class ShareStore {
  readonly shareId: string;
  readOnly: boolean;
  participant: StoredParticipant | null = null;
  outbox: Outbox = {};

  constructor(shareId: string) {
    this.shareId = shareId;
    // Read before probing, so a full storage still shows the reviewer and their comments.
    this.reload();
    this.readOnly = readOnlyShares.has(shareId) || !isLocalStorageAvailable();
  }

  /** Picks up what other tabs stored. */
  reload(): void {
    this.participant ??= loadParticipant(this.shareId);
    this.outbox = this.participant ? loadOutbox(this.shareId, this.participant.participantId) : {};
  }

  private refuse(): false {
    this.readOnly = true;
    readOnlyShares.add(this.shareId);
    this.reload();
    return false;
  }

  /** Returns false, changing nothing, when storage refused the write. */
  setParticipant(participant: StoredParticipant): boolean {
    if (this.readOnly || !writeStorage(participantStorageKey(this.shareId), JSON.stringify(participant))) return this.refuse();
    writeStorage(NAME_STORAGE_KEY, participant.displayName);
    const joined = participant.participantId !== this.participant?.participantId;
    this.participant = participant;
    if (joined) this.outbox = loadOutbox(this.shareId, participant.participantId);
    return true;
  }

  /**
   * Applies a transition to one comment's entry, re-read from storage first so another tab's newer write is not lost.
   * Returns false, changing nothing, without a reviewer or when storage refused the write.
   */
  apply(clientId: string, transition: (entry: OutboxEntry | undefined) => OutboxEntry | null): boolean {
    const participant = this.participant;
    if (!participant) return false;
    if (this.readOnly) return this.refuse();
    const key = outboxStorageKey(this.shareId, participant.participantId, clientId);
    const next = transition(parseEntry(readStorage(key), clientId) ?? undefined);
    if (!(next ? writeStorage(key, JSON.stringify(next)) : removeStorage(key))) return this.refuse();
    const outbox = { ...this.outbox };
    if (next) outbox[clientId] = next;
    else delete outbox[clientId];
    this.outbox = outbox;
    return true;
  }
}

// Pure transitions. Reviewer actions change the intent; settle* functions apply a
// server answer and keep whatever the reviewer asked for meanwhile.

export function addComment(clientId: string, payload: ShareGuestCommentCreate, now = new Date().toISOString()): OutboxEntry {
  return { clientId, revision: 0, create: payload, intent: { op: 'save', body: payload.body }, createdAt: now, updatedAt: now };
}

/**
 * `baseRevision` is the server revision the reviewer's text was written against.
 * An entry confirmed past it is lowered to it, so the server answers with a
 * conflict instead of the stale text replacing a newer version. Returns null
 * when there is nothing to edit: no entry and no confirmed revision.
 */
export function editIntent(
  entry: OutboxEntry | undefined,
  clientId: string,
  body: string,
  baseRevision: number,
  now = new Date().toISOString(),
): OutboxEntry | null {
  if (!entry) return baseRevision > 0 ? { clientId, revision: baseRevision, intent: { op: 'save', body }, createdAt: now, updatedAt: now } : null;
  const create = entry.create && !entry.createSent ? { ...entry.create, body } : entry.create;
  const revision = Math.min(entry.revision, baseRevision || entry.revision);
  return { ...entry, revision, create, intent: { op: 'save', body }, error: undefined, paused: undefined, updatedAt: now };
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
      // The text shown builds on the entry's confirmed revision, which a stale comment list may not have yet.
      const revision = Math.max(comment.revision, entry.revision);
      merged.push({ ...comment, body: entry.intent.body, revision, updatedAt: entry.updatedAt, pending: 'edit', failedError: entry.error, paused: entry.paused });
    }
  }

  // A conflict stays shown with its choices even when the comment list no longer has the comment.
  for (const entry of Object.values(outbox)) {
    if (entry.conflict && !seen.has(entry.clientId)) merged.push(entry.conflict);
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
