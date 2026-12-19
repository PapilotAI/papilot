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

// Every tab is an independent client with its own queue: one entry per comment
// (clientId) holding the latest server revision the tab knows and the
// reviewer's latest intent for that comment. The tab sends at most one request
// per comment, derived from the entry, and when a request settles it reconciles
// the entry against the intent as it is then (which may have changed meanwhile)
// instead of clearing it. Saves from different tabs meet at the server, where
// the latest save wins: a stale revision is rebased rather than shown.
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
  /** When the reviewer last changed the intent; the newest intent for a comment is the one sent. */
  updatedAt: string;
}

/** An entry in a tab's queue, written for the participant whose token sends it. */
export interface QueuedEntry extends OutboxEntry {
  participantId: string;
}

export type Outbox = Record<string, OutboxEntry>;
export type Queue = Record<string, QueuedEntry>;

/** The entry shown for a comment: the newest queued in this browser. Only this tab's own (`mine`) shows its errors. */
export type VisibleEntry = QueuedEntry & { mine: boolean };

export type OutboxRequest =
  | { op: 'create'; payload: ShareGuestCommentCreate }
  | { op: 'edit'; body: string; baseRevision: number }
  | { op: 'delete'; revision: number };

/** A comment as the server has it, with the participant it belongs to. */
export type ServerComment = ShareGuestComment & { participantId?: string };

export interface ViewerComment extends ServerComment {
  pending?: 'create' | 'edit' | 'delete';
  failedError?: string;
  paused?: boolean;
}

export const NAME_STORAGE_KEY = `${SHARE_STORAGE_PREFIX}name`;
export const THEME_STORAGE_KEY = `${SHARE_STORAGE_PREFIX}theme`;
/** The share's current reviewer in this browser: the one stored last. */
export const participantStorageKey = (shareId: string) => `${SHARE_STORAGE_PREFIX}${shareId}`;
/** Every reviewer this browser joined the share as. They are never removed, so a queued comment always finds its token. */
export const knownParticipantKey = (shareId: string, participantId: string) => `${SHARE_STORAGE_PREFIX}participant:${shareId}:${participantId}`;
/** A tab's queue, and the name of the Web Lock its writer holds. Each entry has its own key below it. */
export const queueName = (shareId: string, queueId: string) => `${SHARE_STORAGE_PREFIX}queue:${shareId}:${queueId}`;
export const queueEntryKey = (shareId: string, queueId: string, clientId: string) => `${queueName(shareId, queueId)}:${clientId}`;
/** Earlier builds kept one outbox per participant that every tab shared; each is read as a queue left by a closed tab. */
export const legacyOutboxKey = (shareId: string, participantId: string, clientId: string) => `${SHARE_STORAGE_PREFIX}outbox:${shareId}:${participantId}:${clientId}`;
export const legacyQueueId = (participantId: string) => `legacy-${participantId}`;
/** Marks a queue written without Web Locks: no tab can tell whether its writer is still open, so none adopts it. */
export const UNLOCKED_QUEUE_PREFIX = 'nolock-';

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

function storageKeys(): string[] {
  const keys: string[] = [];
  try {
    const storage = typeof window !== 'undefined' ? window.localStorage : undefined;
    for (let index = 0; storage && index < storage.length; index++) {
      const key = storage.key(index);
      if (key) keys.push(key);
    }
  } catch {
    // Blocked storage has no keys.
  }
  return keys;
}

function parseParticipant(raw: string | null): StoredParticipant | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredParticipant> | null;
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
  } catch {
    // A corrupt entry is ignored.
  }
  return null;
}

export function loadPreferredName(): string {
  return readStorage(NAME_STORAGE_KEY)?.trim() ?? '';
}

/** `participantId` comes from the key for an earlier build's outbox entry, which did not store it. */
function parseEntry(raw: string | null, clientId: string, participantId?: string): QueuedEntry | null {
  if (!raw) return null;
  let entry: Partial<QueuedEntry> | null;
  try {
    entry = JSON.parse(raw) as Partial<QueuedEntry> | null;
  } catch {
    return null;
  }
  const intent = entry?.intent;
  const validIntent = intent?.op === 'delete' || (intent?.op === 'save' && typeof intent.body === 'string');
  if (!entry || entry.clientId !== clientId || typeof entry.revision !== 'number' || typeof entry.updatedAt !== 'string' || !validIntent) return null;
  if (entry.revision === 0 && !entry.create) return null;
  const owner = participantId ?? entry.participantId;
  if (typeof owner !== 'string' || !owner) return null;
  // Earlier builds stopped an entry at a 409 with `conflict`; it is sent like any other now.
  const { conflict: _conflict, ...rest } = entry as QueuedEntry & { conflict?: unknown };
  return { ...rest, participantId: owner };
}

/** Splits `<queue or participant id>:<clientId>`; neither contains a colon. */
function splitKey(rest: string): [string, string] {
  const at = rest.indexOf(':');
  return at > 0 && at < rest.length - 1 ? [rest.slice(0, at), rest.slice(at + 1)] : ['', ''];
}

/** Where a key stores a queued entry of the share, if it does. */
function locateEntry(shareId: string, key: string): { queueId: string; clientId: string; participantId?: string } | null {
  const queuePrefix = `${SHARE_STORAGE_PREFIX}queue:${shareId}:`;
  const legacyPrefix = `${SHARE_STORAGE_PREFIX}outbox:${shareId}:`;
  if (key.startsWith(queuePrefix)) {
    const [queueId, clientId] = splitKey(key.slice(queuePrefix.length));
    return queueId ? { queueId, clientId } : null;
  }
  if (key.startsWith(legacyPrefix)) {
    const [participantId, clientId] = splitKey(key.slice(legacyPrefix.length));
    return participantId ? { queueId: legacyQueueId(participantId), clientId, participantId } : null;
  }
  return null;
}

interface StoredEntry {
  entry: QueuedEntry;
  key: string;
}

/** Merges two entries for one comment: the newer intent, on the later confirmed revision. */
function merge(newer: QueuedEntry, older: OutboxEntry | undefined): QueuedEntry {
  if (!older) return newer;
  if (older.revision > newer.revision) return { ...newer, revision: older.revision, create: undefined, createSent: undefined };
  return newer.create && older.createSent ? { ...newer, createSent: true } : newer;
}

// Shares whose storage refused a write in this tab; they stay read-only until the page reloads.
const readOnlyShares = new Set<string>();

/**
 * One tab's view of a share's reviewers and queues. The tab writes only its own queue (`queue`), while it holds
 * the queue's Web Lock or the browser has none (`ready`), writing every change through. Every other queue
 * (`others`) belongs to another open tab, or was left by a closed one until a tab takes its lock and adopts it.
 * When storage refuses a write, the change is not applied and the store turns read-only for the page's life: it
 * holds no queue, shows what is stored and leaves its former queue to be adopted.
 */
export class ShareStore {
  readonly shareId: string;
  queueId: string;
  readOnly: boolean;
  /** Whether this tab writes its queue. */
  ready = false;
  /** The current reviewer: the one stored last. */
  participant: StoredParticipant | null = null;
  /** Every reviewer this browser joined the share as. */
  participants = new Map<string, StoredParticipant>();
  queue: Queue = {};
  others = new Map<string, StoredEntry[]>();
  /** The newest entry for each comment in the other queues. */
  private elsewhere: Queue = {};

  constructor(shareId: string, queueId: string) {
    this.shareId = shareId;
    this.queueId = queueId;
    // Read before probing, so a full storage still shows the reviewer and their comments.
    this.reload();
    this.readOnly = readOnlyShares.has(shareId) || !isLocalStorageAvailable();
  }

  /** Whether a storage key belongs to this share's reviewers or queues. */
  owns(key: string): boolean {
    return key === participantStorageKey(this.shareId)
      || key.startsWith(`${SHARE_STORAGE_PREFIX}participant:${this.shareId}:`)
      || locateEntry(this.shareId, key) !== null;
  }

  /** Reads the reviewers and every other queue from storage; this tab's own queue is the one in memory. */
  reload(): void {
    const current = parseParticipant(readStorage(participantStorageKey(this.shareId)));
    const knownPrefix = `${SHARE_STORAGE_PREFIX}participant:${this.shareId}:`;
    const others = new Map<string, StoredEntry[]>();
    const elsewhere: Queue = {};
    for (const key of storageKeys()) {
      if (key.startsWith(knownPrefix)) {
        const known = parseParticipant(readStorage(key));
        if (known && key === knownParticipantKey(this.shareId, known.participantId)) this.participants.set(known.participantId, known);
        continue;
      }
      const place = locateEntry(this.shareId, key);
      if (!place || (this.ready && place.queueId === this.queueId)) continue;
      const entry = parseEntry(readStorage(key), place.clientId, place.participantId);
      if (!entry) continue;
      others.set(place.queueId, [...(others.get(place.queueId) ?? []), { entry, key }]);
      const newest = elsewhere[entry.clientId];
      if (!newest || entry.updatedAt > newest.updatedAt) elsewhere[entry.clientId] = entry;
    }
    this.others = others;
    this.elsewhere = elsewhere;
    // A reviewer is never forgotten, even if storage loses its key.
    this.participant = current ?? this.participant;
    if (this.participant) this.participants.set(this.participant.participantId, this.participant);
  }

  /**
   * Starts writing this tab's queue. `locks`: the tab holds the queue's Web Lock, so queues left by closed tabs can
   * be adopted. Without them the queue is marked as written without a lock, and an earlier build's outbox moves
   * into it. Returns false for a read-only store.
   */
  start(locks: boolean): boolean {
    if (this.readOnly) return false;
    if (!locks) this.queueId = UNLOCKED_QUEUE_PREFIX + this.queueId;
    this.ready = true;
    this.reload();
    for (const queueId of locks ? [] : [...this.others.keys()]) {
      if (queueId.startsWith('legacy-') && !this.adopt(queueId)) return false;
    }
    return true;
  }

  /** Queues another tab wrote that this tab may adopt once their writer's lock frees; only a tab with Web Locks adopts. */
  adoptable(): string[] {
    const locked = (queueId: string) => !queueId.startsWith(UNLOCKED_QUEUE_PREFIX);
    return this.ready && locked(this.queueId) ? [...this.others.keys()].filter(locked) : [];
  }

  /**
   * Moves a queue whose lock this tab now holds into this tab's queue, keeping each comment's newest intent, so
   * only this tab writes or sends its entries from now on. Returns false when storage refused a write.
   */
  adopt(queueId: string): boolean {
    if (!this.ready || this.readOnly || queueId === this.queueId) return false;
    this.reload();
    for (const { entry, key } of this.others.get(queueId) ?? []) {
      const own = this.queue[entry.clientId];
      if ((!own || entry.updatedAt > own.updatedAt) && !this.write(entry.clientId, merge(entry, own))) return false;
      if (!removeStorage(key)) return this.refuse();
    }
    this.reload();
    return true;
  }

  /**
   * The entry a reviewer's change builds on: the newest queued for the comment in this browser, on the latest
   * revision any of them confirmed. Another tab may already have sent its create, so a create from there counts
   * as sent: deleting the comment is sent rather than dropped, and an edit follows the identical create.
   */
  latest(clientId: string): QueuedEntry | undefined {
    const own = this.queue[clientId];
    const newest = this.elsewhere[clientId];
    if (!newest) return own;
    const merged = own && own.updatedAt >= newest.updatedAt ? merge(own, newest) : merge(newest, own);
    return merged.create ? { ...merged, createSent: true } : merged;
  }

  /** The entry shown for each comment: the newest queued in this browser. Another tab's errors are its own to show. */
  visible(): Record<string, VisibleEntry> {
    const shown: Record<string, VisibleEntry> = {};
    for (const entry of Object.values(this.elsewhere)) shown[entry.clientId] = { ...entry, error: undefined, paused: undefined, mine: false };
    for (const entry of Object.values(this.queue)) {
      const current = shown[entry.clientId];
      if (!current || entry.updatedAt >= current.updatedAt) shown[entry.clientId] = { ...entry, mine: true };
    }
    return shown;
  }

  private write(clientId: string, next: QueuedEntry | null): boolean {
    const key = queueEntryKey(this.shareId, this.queueId, clientId);
    if (!(next ? writeStorage(key, JSON.stringify(next)) : removeStorage(key))) return this.refuse();
    const queue = { ...this.queue };
    if (next) queue[clientId] = next;
    else delete queue[clientId];
    this.queue = queue;
    return true;
  }

  private refuse(): false {
    this.readOnly = true;
    this.ready = false;
    readOnlyShares.add(this.shareId);
    this.queue = {};
    this.reload();
    return false;
  }

  /**
   * Applies a transition to one comment's entry and writes the result to this tab's queue. A reviewer's change
   * passes the participant a new entry is written for, and builds on `latest`; a server answer applies to this
   * tab's own entry. Returns false, changing nothing, while the tab does not write its queue or when storage
   * refused the write.
   */
  apply(clientId: string, transition: (entry: QueuedEntry | undefined) => OutboxEntry | null, participantId?: string): boolean {
    if (!this.ready) return false;
    const base = participantId ? this.latest(clientId) : this.queue[clientId];
    let next = transition(base);
    const owner = base?.participantId ?? participantId;
    if (!next) return this.queue[clientId] ? this.write(clientId, null) : true;
    if (!owner) return false;
    // A reviewer's change is the newest intent for the comment, even if the clock went back.
    if (participantId && base && next.updatedAt <= base.updatedAt) next = { ...next, updatedAt: new Date(Date.parse(base.updatedAt) + 1).toISOString() };
    return this.write(clientId, { ...next, participantId: owner });
  }

  /**
   * Stores a reviewer this tab joined as (`current`) or renamed. They are kept for good under their own key, and
   * become the current reviewer when they join or already are. Returns false, changing nothing, while the tab
   * does not write or when storage refused the write.
   */
  saveParticipant(participant: StoredParticipant, current: boolean): boolean {
    if (!this.ready) return false;
    const value = JSON.stringify(participant);
    if (!writeStorage(knownParticipantKey(this.shareId, participant.participantId), value)) return this.refuse();
    const makeCurrent = current || this.participant?.participantId === participant.participantId;
    if (makeCurrent && !writeStorage(participantStorageKey(this.shareId), value)) return this.refuse();
    writeStorage(NAME_STORAGE_KEY, participant.displayName);
    this.participants.set(participant.participantId, participant);
    if (makeCurrent) this.participant = participant;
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

/** Shows the server's comments with each comment's queued intent; `participantId` comes from either. */
export function mergeServerAndOutbox(serverComments: ServerComment[], outbox: Record<string, OutboxEntry & { participantId?: string }>): ViewerComment[] {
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
      participantId: entry.participantId,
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
