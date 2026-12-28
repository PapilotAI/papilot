import type { NoteResult, TimelineItem } from '../shared.ts';
import { readNotesInstructions } from '../notes.ts';
import { mergeTimeline } from './refresh.ts';

export const PREFETCH_HOVER_DELAY_MS = 150;
export const PREFETCH_LEAVE_GRACE_MS = 1000;
export const PREFETCH_FRESH_MS = 3000;
export const TIMELINE_CACHE_LIMIT = 8;

export interface PrefetchedTimelineResponse {
  items: TimelineItem[];
  revision?: string;
  partial?: boolean;
}

export interface PrefetchedNotesEntry {
  cacheKey: string;
  notes: NoteResult[];
}

export interface TaskPrefetchMeta {
  updatedAt?: number;
  reviewRound?: number | null;
  reviewCounts?: unknown;
}

export interface PreparedTimelineRequest {
  since?: string;
  baselineItems?: TimelineItem[];
  baselineRevision?: string;
  generation: number;
  sequence: number;
}

export type TimelineApplyResult =
  | { status: 'applied'; items: TimelineItem[]; changed: boolean }
  | { status: 'obsolete' }
  | { status: 'missing_baseline' };

/**
 * Bounded LRU timeline cache that protects the currently active task from
 * speculative eviction, binds each incremental `?since=` request to its exact
 * baseline items/revision, rejects obsolete responses, and signals when a full
 * timeline reload is required because no matching baseline exists.
 */
export class TimelineCacheStore {
  private readonly limit: number;
  private readonly items = new Map<string, TimelineItem[]>();
  private readonly revisions = new Map<string, string>();
  private readonly generations = new Map<string, number>();
  private readonly latestSequence = new Map<string, number>();
  private nextSequence = 1;

  constructor(limit: number = TIMELINE_CACHE_LIMIT) {
    this.limit = Math.max(1, limit);
  }

  get(taskId: string): TimelineItem[] | undefined {
    return this.items.get(taskId);
  }

  has(taskId: string): boolean {
    return this.items.has(taskId);
  }

  getRevision(taskId: string): string | undefined {
    return this.revisions.get(taskId);
  }

  size(): number {
    return this.items.size;
  }

  keys(): string[] {
    return [...this.items.keys()];
  }

  prepareRequest(taskId: string, options: { full?: boolean } = {}): PreparedTimelineRequest {
    const generation = this.generations.get(taskId) ?? 0;
    const sequence = this.nextSequence++;
    if (options.full) {
      return { generation, sequence };
    }
    const baselineItems = this.items.get(taskId);
    const baselineRevision = baselineItems ? this.revisions.get(taskId) : undefined;
    return {
      since: baselineRevision,
      baselineItems,
      baselineRevision,
      generation,
      sequence,
    };
  }

  applyResponse(
    taskId: string,
    prepared: PreparedTimelineRequest,
    response: PrefetchedTimelineResponse,
    options: { protectedTaskId?: string } = {},
  ): TimelineApplyResult {
    const currentGeneration = this.generations.get(taskId) ?? 0;
    if (prepared.generation !== currentGeneration) return { status: 'obsolete' };

    const appliedSeq = this.latestSequence.get(taskId) ?? 0;
    if (prepared.sequence < appliedSeq) return { status: 'obsolete' };

    const currentItems = this.items.get(taskId);
    const currentRevision = this.revisions.get(taskId);
    let nextItems: TimelineItem[];

    if (response.partial) {
      if (!prepared.since || !prepared.baselineItems) {
        return { status: 'missing_baseline' };
      }
      if (currentItems !== undefined && currentRevision !== undefined && currentRevision !== prepared.baselineRevision) {
        // Cache already advanced to a different revision; this incremental delta is stale.
        return { status: 'obsolete' };
      }
      const base = currentItems !== undefined && currentRevision === prepared.baselineRevision
        ? currentItems
        : prepared.baselineItems;
      nextItems = mergeTimeline(base, response.items);
    } else {
      nextItems = response.items;
    }

    const changed = currentItems !== nextItems;
    this.latestSequence.set(taskId, prepared.sequence);
    if (response.revision) this.revisions.set(taskId, response.revision);
    else this.revisions.delete(taskId);

    this.items.delete(taskId);
    this.items.set(taskId, nextItems);
    this.evictIfNeeded(taskId, options.protectedTaskId);

    return { status: 'applied', items: nextItems, changed };
  }

  delete(taskId: string): void {
    this.items.delete(taskId);
    this.revisions.delete(taskId);
    this.latestSequence.delete(taskId);
    this.generations.set(taskId, (this.generations.get(taskId) ?? 0) + 1);
  }

  private evictIfNeeded(justStoredId: string, protectedTaskId?: string): void {
    while (this.items.size > this.limit) {
      let candidate: string | undefined;
      for (const key of this.items.keys()) {
        if (key === protectedTaskId || key === justStoredId) continue;
        candidate = key;
        break;
      }
      if (!candidate) {
        // Fallback only if limit === 1 and every entry is protected.
        for (const key of this.items.keys()) {
          if (key !== justStoredId) {
            candidate = key;
            break;
          }
        }
      }
      if (!candidate) break;
      this.items.delete(candidate);
      this.revisions.delete(candidate);
    }
  }
}

export interface TaskPrefetchCallbacks {
  canPrefetch: (taskId: string) => boolean;
  loadTimeline: (taskId: string, signal: AbortSignal) => Promise<TimelineItem[] | null>;
  loadNoteResults?: (taskId: string, items: TimelineItem[], meta: TaskPrefetchMeta, signal: AbortSignal) => Promise<void>;
  now?: () => number;
  hoverDelayMs?: number;
  leaveGraceMs?: number;
  freshMs?: number;
}

/**
 * Returns true when a task's timeline contains user messages referencing review notes,
 * matching `NoteResultsProvider`'s fetch condition so we never request `/note-results`
 * for tasks without notes.
 */
export function hasNoteResultItems(items: readonly TimelineItem[]): boolean {
  return items.some(item => item.type === 'user' && (Boolean(item.meta?.notes?.length) || Boolean(readNotesInstructions(item.text))));
}

/**
 * Builds the cache freshness key for a task's lightweight note results metadata.
 */
export function noteResultsCacheKey(
  items: readonly TimelineItem[],
  meta: { updatedAt?: number; reviewRound?: number | null; reviewCounts?: unknown },
): string {
  const signature = items
    .filter(item => item.type === 'user' && (item.meta?.notes?.length || readNotesInstructions(item.text)))
    .map(item => item.id)
    .join(',');
  return JSON.stringify([meta.updatedAt ?? 0, meta.reviewRound ?? null, meta.reviewCounts ?? null, signature]);
}

interface InFlightPrefetch {
  controller: AbortController;
  promise: Promise<void>;
  leaveTimer: ReturnType<typeof setTimeout> | null;
  promoted: boolean;
}

/**
 * Pointer-intent task detail prefetcher:
 * - `onPointerEnter`: waits `150ms` before prefetching timeline & lightweight note metadata.
 * - `onPointerDown`: cancels hover delay and prefetches immediately.
 * - `onPointerLeave`: cancels unstarted hover timers immediately, while keeping an
 *   already-in-flight prefetch alive for `~1s` in case the pointer grazed off before clicking.
 * - `onTaskSelected`: promotes an in-flight prefetch to foreground ownership so moving the
 *   pointer off the selected row can never abort the active task's request.
 * - Never throws or surfaces error toasts; cancels cleanly when offline or switching papers.
 */
export class TaskPrefetcher {
  private readonly callbacks: TaskPrefetchCallbacks;
  private readonly now: () => number;
  private readonly hoverDelayMs: number;
  private readonly leaveGraceMs: number;
  private readonly freshMs: number;

  private hoverPending: { taskId: string; timer: ReturnType<typeof setTimeout> } | null = null;
  private inFlight = new Map<string, InFlightPrefetch>();
  private completed = new Map<string, { at: number; updatedAt: number }>();

  constructor(callbacks: TaskPrefetchCallbacks) {
    this.callbacks = callbacks;
    this.now = callbacks.now ?? (() => Date.now());
    this.hoverDelayMs = callbacks.hoverDelayMs ?? PREFETCH_HOVER_DELAY_MS;
    this.leaveGraceMs = callbacks.leaveGraceMs ?? PREFETCH_LEAVE_GRACE_MS;
    this.freshMs = callbacks.freshMs ?? PREFETCH_FRESH_MS;
  }

  onPointerEnter(taskId: string, meta: TaskPrefetchMeta = {}): void {
    this.cancelLeaveTimer(taskId);
    if (this.hoverPending && this.hoverPending.taskId !== taskId) {
      clearTimeout(this.hoverPending.timer);
      this.hoverPending = null;
    }
    if (!this.callbacks.canPrefetch(taskId)) return;
    if (this.inFlight.has(taskId) || this.isFresh(taskId, meta.updatedAt)) return;
    if (this.hoverPending?.taskId === taskId) return;

    const timer = setTimeout(() => {
      if (this.hoverPending?.taskId === taskId) this.hoverPending = null;
      this.start(taskId, meta);
    }, this.hoverDelayMs);
    this.hoverPending = { taskId, timer };
  }

  onPointerDown(taskId: string, meta: TaskPrefetchMeta = {}): void {
    if (this.hoverPending) {
      clearTimeout(this.hoverPending.timer);
      this.hoverPending = null;
    }
    this.cancelLeaveTimer(taskId);
    if (!this.callbacks.canPrefetch(taskId)) return;
    this.start(taskId, meta);
  }

  onPointerLeave(taskId: string): void {
    if (this.hoverPending?.taskId === taskId) {
      clearTimeout(this.hoverPending.timer);
      this.hoverPending = null;
    }
    const active = this.inFlight.get(taskId);
    // A promoted request belongs to the currently selected task and must not be aborted on leave.
    if (!active || active.promoted || active.leaveTimer !== null) return;
    active.leaveTimer = setTimeout(() => {
      active.leaveTimer = null;
      if (this.inFlight.get(taskId) === active && !active.promoted) {
        active.controller.abort();
        this.inFlight.delete(taskId);
      }
    }, this.leaveGraceMs);
  }

  onTaskSelected(taskId: string): void {
    if (this.hoverPending?.taskId === taskId) {
      clearTimeout(this.hoverPending.timer);
      this.hoverPending = null;
    }
    // Demote/cancel any previously promoted foreground request for a different task.
    for (const [id, active] of this.inFlight.entries()) {
      if (id !== taskId && active.promoted) {
        if (active.leaveTimer !== null) clearTimeout(active.leaveTimer);
        active.controller.abort();
        this.inFlight.delete(id);
      }
    }
    if (!taskId) return;
    const current = this.inFlight.get(taskId);
    if (current) {
      current.promoted = true;
      this.cancelLeaveTimer(taskId);
    }
  }

  getInFlight(taskId: string): Promise<void> | undefined {
    return this.inFlight.get(taskId)?.promise;
  }

  isPromoted(taskId: string): boolean {
    return Boolean(this.inFlight.get(taskId)?.promoted);
  }

  isPendingHover(taskId: string): boolean {
    return this.hoverPending?.taskId === taskId;
  }

  isInFlight(taskId: string): boolean {
    return this.inFlight.has(taskId);
  }

  forget(taskId: string): void {
    this.completed.delete(taskId);
    if (this.hoverPending?.taskId === taskId) {
      clearTimeout(this.hoverPending.timer);
      this.hoverPending = null;
    }
    const active = this.inFlight.get(taskId);
    if (active) {
      if (active.leaveTimer !== null) clearTimeout(active.leaveTimer);
      active.controller.abort();
      this.inFlight.delete(taskId);
    }
  }

  cancelAll(): void {
    if (this.hoverPending) {
      clearTimeout(this.hoverPending.timer);
      this.hoverPending = null;
    }
    for (const active of this.inFlight.values()) {
      if (active.leaveTimer !== null) clearTimeout(active.leaveTimer);
      active.controller.abort();
    }
    this.inFlight.clear();
  }

  private cancelLeaveTimer(taskId: string): void {
    const active = this.inFlight.get(taskId);
    if (active && active.leaveTimer !== null) {
      clearTimeout(active.leaveTimer);
      active.leaveTimer = null;
    }
  }

  private isFresh(taskId: string, updatedAt?: number): boolean {
    const record = this.completed.get(taskId);
    if (!record) return false;
    if ((updatedAt ?? 0) !== record.updatedAt) return false;
    return this.now() - record.at < this.freshMs;
  }

  private start(taskId: string, meta: TaskPrefetchMeta): void {
    if (!this.callbacks.canPrefetch(taskId)) return;
    if (this.inFlight.has(taskId) || this.isFresh(taskId, meta.updatedAt)) return;

    const controller = new AbortController();
    const entry: InFlightPrefetch = {
      controller,
      promise: Promise.resolve(),
      leaveTimer: null,
      promoted: false,
    };
    this.inFlight.set(taskId, entry);

    entry.promise = (async () => {
      try {
        const items = await this.callbacks.loadTimeline(taskId, controller.signal);
        if (controller.signal.aborted || !items) return;
        this.completed.set(taskId, { at: this.now(), updatedAt: meta.updatedAt ?? 0 });
        if (this.completed.size > 16) this.completed.delete(this.completed.keys().next().value!);
        if (this.callbacks.loadNoteResults && hasNoteResultItems(items) && (entry.promoted || this.callbacks.canPrefetch(taskId))) {
          await this.callbacks.loadNoteResults(taskId, items, meta, controller.signal);
        }
      } catch {
        // Prefetch is strictly speculative and must never raise error toasts or alter offline UI.
      } finally {
        const current = this.inFlight.get(taskId);
        if (current?.controller === controller) {
          if (current.leaveTimer !== null) clearTimeout(current.leaveTimer);
          this.inFlight.delete(taskId);
        }
      }
    })();
  }
}
