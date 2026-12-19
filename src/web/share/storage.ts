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

// One outbox entry per comment (clientId): the latest server revision the
// viewer knows and the reviewer's latest intent for that comment. The app sends
// at most one request per comment, derived from the entry, and when a request
// settles it reconciles the entry against the intent as it is then (which may
// have changed meanwhile) instead of clearing it.
//
// Only one tab per share in a browser, the editor tab, changes the outbox, so a
// newer server revision is the reviewer's own save from a tab that edited
// earlier: the latest save wins, and a stale revision is rebased rather than shown.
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

export interface ViewerComment extends ShareGuestComment {
  pending?: 'create' | 'edit' | 'delete';
  failedError?: string;
  paused?: boolean;
}

export const NAME_STORAGE_KEY = `${SHARE_STORAGE_PREFIX}name`;
export const THEME_STORAGE_KEY = `${SHARE_STORAGE_PREFIX}theme`;
export const participantStorageKey = (shareId: string) => `${SHARE_STORAGE_PREFIX}${shareId}`;
// Each comment's entry has its own key, so a write stores only what changed.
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

function validParticipant(value: unknown): StoredParticipant | null {
  const parsed = value as Partial<StoredParticipant> | null;
  if (
    typeof parsed?.participantId === 'string' &&
    typeof parsed?.participantToken === 'string' &&
    typeof parsed?.displayName === 'string' &&
    parsed.participantId &&
    parsed.participantToken
  ) {
    // Fields an earlier build stored besides these (such as `nameUpdatedAt`) are dropped.
    return { participantId: parsed.participantId, participantToken: parsed.participantToken, displayName: parsed.displayName };
  }
  return null;
}

function loadParticipant(shareId: string): StoredParticipant | null {
  const raw = readStorage(participantStorageKey(shareId));
  if (!raw) return null;
  try {
    return validParticipant(JSON.parse(raw));
  } catch {
    // Corrupt entry is ignored.
    return null;
  }
}

export function loadPreferredName(): string {
  return readStorage(NAME_STORAGE_KEY)?.trim() ?? '';
}

function validEntry(value: unknown, clientId: string): OutboxEntry | null {
  const entry = value as Partial<OutboxEntry> | null;
  const intent = entry?.intent;
  const validIntent = intent?.op === 'delete' || (intent?.op === 'save' && typeof intent.body === 'string');
  if (!entry || entry.clientId !== clientId || typeof entry.revision !== 'number' || typeof entry.updatedAt !== 'string' || !validIntent) return null;
  if (entry.revision === 0 && !entry.create) return null;
  // Earlier builds stopped an entry at a 409 with `conflict`; it is sent like any other now.
  const { conflict: _conflict, ...rest } = entry as OutboxEntry & { conflict?: unknown };
  return rest as OutboxEntry;
}

function parseEntry(raw: string | null, clientId: string): OutboxEntry | null {
  if (!raw) return null;
  try {
    return validEntry(JSON.parse(raw), clientId);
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
 * One tab's view of a share's reviewer and outbox. Only the editor tab
 * (`editing`) changes them: it loads them from storage when it becomes the
 * editor, keeps them in memory and writes every change through to storage.
 * Other tabs only read what the editor stored. Storage is required for writing:
 * when it refuses a write, the change is not applied and the store turns
 * read-only for the rest of the page's life. A read-only store still reads what
 * is stored, but holds no state of its own, so nothing it shows can differ from storage.
 */
export class ShareStore {
  readonly shareId: string;
  readOnly: boolean;
  editing = false;
  participant: StoredParticipant | null = null;
  outbox: Outbox = {};

  constructor(shareId: string) {
    this.shareId = shareId;
    // Read before probing, so a full storage still shows the reviewer and their comments.
    this.reload();
    this.readOnly = readOnlyShares.has(shareId) || !isLocalStorageAvailable();
  }

  /** Reads what is stored: the editor tab's latest writes. */
  reload(): void {
    this.participant = loadParticipant(this.shareId) ?? this.participant;
    this.outbox = this.participant ? loadOutbox(this.shareId, this.participant.participantId) : {};
  }

  private refuse(): false {
    this.readOnly = true;
    this.editing = false;
    readOnlyShares.add(this.shareId);
    this.reload();
    return false;
  }

  /** Makes this tab the editor, starting from what is stored. Returns false for a read-only store. */
  startEditing(): boolean {
    if (this.readOnly) return false;
    this.editing = true;
    this.reload();
    return true;
  }

  /** Stops editing: from now on this tab writes nothing and follows what is stored. */
  stopEditing(): void {
    this.editing = false;
    this.reload();
  }

  /**
   * Stores the reviewer. Returns false, changing nothing, outside the editor tab or when storage refused the
   * write. `releasing` lets a tab that is handing editing over still store the answer to its own join or
   * rename, while it holds the lock and before the next editor loads storage.
   */
  setParticipant(participant: StoredParticipant, releasing = false): boolean {
    if (!this.editing && !releasing) return false;
    if (this.readOnly || !writeStorage(participantStorageKey(this.shareId), JSON.stringify(participant))) return this.refuse();
    writeStorage(NAME_STORAGE_KEY, participant.displayName);
    if (!this.editing) {
      this.reload();
      return true;
    }
    this.participant = participant;
    return true;
  }

  /**
   * Applies a transition to one comment's entry and writes the result through to storage.
   * Returns false, changing nothing, without a reviewer, outside the editor tab or when storage refused the write.
   */
  apply(clientId: string, transition: (entry: OutboxEntry | undefined) => OutboxEntry | null): boolean {
    const participant = this.participant;
    if (!participant || !this.editing) return false;
    if (this.readOnly) return this.refuse();
    const key = outboxStorageKey(this.shareId, participant.participantId, clientId);
    const next = transition(this.outbox[clientId]);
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
 * Records the reviewer's new text. Without an entry, the edit is sent on
 * `serverRevision`, the comment's latest known revision; a comment with none
 * known exists on the server only if its create was just confirmed, so its
 * first revision (1) stands in, and a 409 rebases it.
 */
export function editIntent(
  entry: OutboxEntry | undefined,
  clientId: string,
  body: string,
  serverRevision: number,
  now = new Date().toISOString(),
): OutboxEntry {
  if (!entry) return { clientId, revision: Math.max(serverRevision, 1), intent: { op: 'save', body }, createdAt: now, updatedAt: now };
  const create = entry.create && !entry.createSent ? { ...entry.create, body } : entry.create;
  return { ...entry, create, intent: { op: 'save', body }, error: undefined, paused: undefined, updatedAt: now };
}

/** Returns null when the comment never reached the server, so nothing needs sending. Without an entry, like `editIntent`. */
export function deleteIntent(
  entry: OutboxEntry | undefined,
  clientId: string,
  serverRevision: number,
  now = new Date().toISOString(),
): OutboxEntry | null {
  if (!entry) return { clientId, revision: Math.max(serverRevision, 1), intent: { op: 'delete' }, createdAt: now, updatedAt: now };
  if (entry.revision === 0 && !entry.createSent) return null;
  return { ...entry, intent: { op: 'delete' }, error: undefined, paused: undefined, updatedAt: now };
}

export function retryEntry(entry: OutboxEntry | undefined): OutboxEntry | null {
  return entry ? { ...entry, error: undefined, paused: undefined } : null;
}

/** The request that moves the comment toward the intent, or null while it waits for the reviewer. */
export function nextRequest(entry: OutboxEntry): OutboxRequest | null {
  if (entry.paused) return null;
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
  if (entry.intent.op === 'save' && entry.intent.body === saved.body) return null;
  return confirmed(entry, Math.max(entry.revision, saved.revision));
}

/** The revision a request was based on; a create has none (0). */
export function requestRevision(request: OutboxRequest): number {
  if (request.op === 'create') return 0;
  return request.op === 'edit' ? request.baseRevision : request.revision;
}

/**
 * 409 revision_conflict for `request`: the newer revision is the reviewer's own earlier save, so the
 * latest intent is rebased onto it and sent again; done if the server already has that text. A
 * conflict that is not newer than the request's revision would only repeat, so it pauses the entry
 * with `error` until the reviewer retries. An answer to a request older than the entry changes nothing.
 */
export function settleConflict(
  entry: OutboxEntry | undefined,
  request: OutboxRequest,
  current: ShareGuestComment,
  error: string,
): OutboxEntry | null {
  if (!entry) return null;
  const base = requestRevision(request);
  if (base < entry.revision) return entry;
  if (current.revision <= base) return { ...entry, error, paused: true };
  if (entry.intent.op === 'save' && entry.intent.body === current.body) return null;
  return confirmed(entry, current.revision);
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

export function mergeServerAndOutbox(serverComments: ShareGuestComment[], outbox: Outbox): ViewerComment[] {
  const merged: ViewerComment[] = [];
  const seen = new Set<string>();

  for (const comment of serverComments) {
    seen.add(comment.clientId);
    const entry = outbox[comment.clientId];
    if (!entry) {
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
