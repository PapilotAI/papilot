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

export type QueuedCommentOp =
  | {
      op: 'create';
      clientId: string;
      payload: ShareGuestCommentCreate;
      createdAt: string;
      updatedAt: string;
      attempts: number;
      paused?: boolean;
      lastError?: string;
    }
  | {
      op: 'edit';
      clientId: string;
      body: string;
      baseRevision: number;
      updatedAt: string;
      attempts: number;
      paused?: boolean;
      lastError?: string;
    }
  | {
      op: 'delete';
      clientId: string;
      revision: number;
      attempts: number;
      paused?: boolean;
      lastError?: string;
    };

export type CommentQueue = Record<string, QueuedCommentOp>;

export interface CommentConflict {
  clientId: string;
  attemptedOp: 'create' | 'edit' | 'delete';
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
export const queueStorageKey = (shareId: string) => `${SHARE_STORAGE_PREFIX}queue:${shareId}`;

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
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const value = window.localStorage.getItem(key);
      if (value !== null) return value;
    }
  } catch {
    // Fall back to tab memory when storage is unavailable.
  }
  return memoryStore.get(key) ?? null;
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

export function loadQueue(shareId: string): CommentQueue {
  const raw = readStorage(queueStorageKey(shareId));
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const valid: CommentQueue = {};
    for (const [clientId, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (!entry || typeof entry !== 'object') continue;
      const op = entry as Partial<QueuedCommentOp>;
      if (op.op === 'create' && op.payload && typeof op.clientId === 'string') {
        valid[clientId] = {
          op: 'create',
          clientId: op.clientId,
          payload: op.payload,
          createdAt: typeof op.createdAt === 'string' ? op.createdAt : new Date().toISOString(),
          updatedAt: typeof op.updatedAt === 'string' ? op.updatedAt : new Date().toISOString(),
          attempts: typeof op.attempts === 'number' ? op.attempts : 0,
          ...(op.paused ? { paused: true } : {}),
          ...(typeof op.lastError === 'string' ? { lastError: op.lastError } : {}),
        };
      } else if (op.op === 'edit' && typeof op.body === 'string' && typeof op.baseRevision === 'number' && typeof op.clientId === 'string') {
        valid[clientId] = {
          op: 'edit',
          clientId: op.clientId,
          body: op.body,
          baseRevision: op.baseRevision,
          updatedAt: typeof op.updatedAt === 'string' ? op.updatedAt : new Date().toISOString(),
          attempts: typeof op.attempts === 'number' ? op.attempts : 0,
          ...(op.paused ? { paused: true } : {}),
          ...(typeof op.lastError === 'string' ? { lastError: op.lastError } : {}),
        };
      } else if (op.op === 'delete' && typeof op.revision === 'number' && typeof op.clientId === 'string') {
        valid[clientId] = {
          op: 'delete',
          clientId: op.clientId,
          revision: op.revision,
          attempts: typeof op.attempts === 'number' ? op.attempts : 0,
          ...(op.paused ? { paused: true } : {}),
          ...(typeof op.lastError === 'string' ? { lastError: op.lastError } : {}),
        };
      }
    }
    return valid;
  } catch {
    return {};
  }
}

export function saveQueue(shareId: string, queue: CommentQueue): void {
  if (Object.keys(queue).length === 0) {
    removeStorage(queueStorageKey(shareId));
    return;
  }
  writeStorage(queueStorageKey(shareId), JSON.stringify(queue));
}

// Pure queue transitions preserve exact API retry semantics:
// - create has no baseRevision
// - edit keeps the server-confirmed baseRevision across local edits
// - delete of an unsent create cancels locally; delete of an edited comment uses its baseRevision
export function enqueueCreate(
  queue: CommentQueue,
  clientId: string,
  payload: ShareGuestCommentCreate,
  now = new Date().toISOString(),
): CommentQueue {
  return {
    ...queue,
    [clientId]: {
      op: 'create',
      clientId,
      payload,
      createdAt: now,
      updatedAt: now,
      attempts: 0,
    },
  };
}

export function enqueueEdit(
  queue: CommentQueue,
  clientId: string,
  body: string,
  serverRevision: number,
  now = new Date().toISOString(),
): CommentQueue {
  const existing = queue[clientId];
  if (existing?.op === 'create') {
    return {
      ...queue,
      [clientId]: {
        ...existing,
        payload: { ...existing.payload, body },
        updatedAt: now,
        paused: false,
        lastError: undefined,
      },
    };
  }
  const baseRevision = existing?.op === 'edit' ? existing.baseRevision : serverRevision;
  return {
    ...queue,
    [clientId]: {
      op: 'edit',
      clientId,
      body,
      baseRevision,
      updatedAt: now,
      attempts: 0,
    },
  };
}

export function enqueueDelete(
  queue: CommentQueue,
  clientId: string,
  serverRevision: number,
): { queue: CommentQueue; cancelledLocalCreate: boolean } {
  const existing = queue[clientId];
  if (existing?.op === 'create') {
    const next = { ...queue };
    delete next[clientId];
    return { queue: next, cancelledLocalCreate: true };
  }
  const revision = existing?.op === 'edit' ? existing.baseRevision : existing?.op === 'delete' ? existing.revision : serverRevision;
  return {
    queue: {
      ...queue,
      [clientId]: {
        op: 'delete',
        clientId,
        revision,
        attempts: 0,
      },
    },
    cancelledLocalCreate: false,
  };
}

export function removeQueuedOp(queue: CommentQueue, clientId: string): CommentQueue {
  if (!(clientId in queue)) return queue;
  const next = { ...queue };
  delete next[clientId];
  return next;
}

export function markQueuedOpFailed(
  queue: CommentQueue,
  clientId: string,
  lastError: string,
  paused = false,
): CommentQueue {
  const existing = queue[clientId];
  if (!existing) return queue;
  return {
    ...queue,
    [clientId]: {
      ...existing,
      attempts: existing.attempts + 1,
      paused,
      lastError,
    },
  };
}

export function retryQueuedOps(queue: CommentQueue, clientId?: string): CommentQueue {
  const next: CommentQueue = {};
  for (const [id, entry] of Object.entries(queue)) {
    if (!clientId || id === clientId) {
      next[id] = { ...entry, paused: false, lastError: undefined };
    } else {
      next[id] = entry;
    }
  }
  return next;
}

export function mergeServerAndQueuedComments(
  serverComments: ShareGuestComment[],
  queue: CommentQueue,
): ViewerComment[] {
  const merged: ViewerComment[] = [];
  const seenClientIds = new Set<string>();

  for (const comment of serverComments) {
    seenClientIds.add(comment.clientId);
    const pending = queue[comment.clientId];
    if (pending?.op === 'delete') {
      // Hide pending deletes from the active list unless they failed and paused.
      if (pending.paused && pending.lastError) {
        merged.push({
          ...comment,
          pending: 'delete',
          failedError: pending.lastError,
          paused: true,
        });
      }
      continue;
    }
    if (pending?.op === 'edit') {
      merged.push({
        ...comment,
        body: pending.body,
        updatedAt: pending.updatedAt,
        pending: 'edit',
        failedError: pending.lastError,
        paused: pending.paused,
      });
      continue;
    }
    merged.push(comment);
  }

  const pendingCreates = Object.values(queue)
    .filter((entry): entry is Extract<QueuedCommentOp, { op: 'create' }> => entry.op === 'create' && !seenClientIds.has(entry.clientId))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  for (const entry of pendingCreates) {
    merged.push({
      commentId: `pending:${entry.clientId}`,
      clientId: entry.clientId,
      snapshotId: entry.payload.snapshotId,
      kind: entry.payload.kind,
      page: entry.payload.page,
      rect: entry.payload.rect,
      rects: entry.payload.rects,
      quote: entry.payload.quote,
      body: entry.payload.body,
      revision: 0,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      pending: 'create',
      failedError: entry.lastError,
      paused: entry.paused,
    });
  }

  return merged;
}
