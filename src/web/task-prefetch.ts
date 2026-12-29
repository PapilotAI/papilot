import type { NoteResult, NoteReturnState, TaskStatus, TimelineItem } from '../shared.ts';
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

export interface TaskPrefetchMeta {
  status?: TaskStatus;
  updatedAt?: number;
  reviewRound?: number | null;
  reviewCounts?: unknown;
}

export interface PreparedTimelineRequest {
  since?: string;
  baselineItems?: TimelineItem[];
  observedSequence: number;
  generation: number;
  sequence: number;
}

interface TimelineListener {
  receive: (items: TimelineItem[]) => void;
  onError?: (message: string) => void;
  retry?: () => void;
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
  private readonly requests = new Map<string, {
    generation: number; committedSequence: number; revision?: string; pending: Set<number>;
    failure?: { failedSequence: number; message: string; resync: boolean };
    recovery?: AbortController;
  }>();
  private nextSequence = 1;
  private readonly listeners = new Map<string, Set<TimelineListener>>();

  constructor(limit: number = TIMELINE_CACHE_LIMIT) {
    this.limit = Math.max(1, limit);
  }

  subscribe(taskId: string, receive: TimelineListener['receive'], recovery?: Pick<TimelineListener, 'onError' | 'retry'>): () => void {
    const listener = { receive, ...recovery };
    const listeners = this.listeners.get(taskId) ?? new Set();
    this.listeners.set(taskId, listeners);
    listeners.add(listener);
    const current = this.get(taskId);
    if (current) receive(current);
    const error = this.getError(taskId);
    if (error) listener.onError?.(error);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.listeners.delete(taskId);
      this.retireIfIdle(taskId);
    };
  }

  getError(taskId: string): string | undefined {
    return this.requests.get(taskId)?.failure?.message;
  }

  needsResync(taskId: string): boolean {
    return this.requests.get(taskId)?.failure?.resync === true;
  }

  retryFailedResyncs(): void {
    for (const [id, listeners] of this.listeners) {
      if (!this.needsResync(id) || this.requests.get(id)?.pending.size) continue;
      // One full read publishes to every mounted copy of this conversation.
      for (const listener of listeners) {
        if (listener.retry) { listener.retry(); break; }
      }
    }
  }

  get(taskId: string): TimelineItem[] | undefined {
    return this.items.get(taskId);
  }

  has(taskId: string): boolean {
    return this.items.has(taskId);
  }

  getRevision(taskId: string): string | undefined {
    return this.has(taskId) ? this.requests.get(taskId)?.revision : undefined;
  }

  size(): number {
    return this.items.size;
  }

  keys(): string[] {
    return [...this.items.keys()];
  }

  prepareRequest(taskId: string, options: { full?: boolean } = {}): PreparedTimelineRequest {
    const sequence = this.nextSequence++;
    let state = this.requests.get(taskId);
    if (!state) {
      state = { generation: sequence, committedSequence: 0, pending: new Set() };
      this.requests.set(taskId, state);
    }
    state.pending.add(sequence);
    const baselineItems = options.full || state.failure?.resync ? undefined : this.items.get(taskId);
    return {
      since: baselineItems ? state.revision : undefined, baselineItems,
      observedSequence: state.committedSequence, generation: state.generation, sequence,
    };
  }

  // Prepare only when ReadRequest actually starts a fetch. Joined callers,
  // failed fetches and cancellation must never leave phantom pending reads.
  async read(
    taskId: string,
    signal: AbortSignal,
    fetch: (since: string | undefined, signal: AbortSignal) => Promise<PrefetchedTimelineResponse>,
    protectedTaskId: () => string | undefined,
    isForeground: () => boolean = () => true,
  ): Promise<TimelineApplyResult> {
    let full = this.needsResync(taskId);
    while (true) {
      const prepared = this.prepareRequest(taskId, { full });
      // Once two reads conflict, recovery belongs to the task. In particular,
      // leaving a hovered row cannot strand a mounted chat on an interim reply.
      const state = this.requests.get(taskId)!;
      const requestSignal = full ? (state.recovery ??= new AbortController()).signal : signal;
      let response: PrefetchedTimelineResponse;
      try {
        response = await fetch(prepared.since, requestSignal);
        if (full && response.partial && !requestSignal.aborted) throw new Error('Expected a full timeline');
      } catch (error) {
        // Both foreground readers and promoted hovers share this check. Only
        // an accepted read supersedes an ordinary failure. A newer delta alone
        // cannot resolve a conflict that still needs an authoritative snapshot.
        const superseded = full
          ? state.recovery?.signal !== requestSignal
          : prepared.sequence < state.committedSequence;
        if (requestSignal.aborted || prepared.generation !== state.generation || superseded) {
          this.finishRequest(taskId, prepared.sequence);
          return { status: 'obsolete' };
        }
        if (full || isForeground()) {
          const message = error instanceof Error ? error.message : String(error);
          const failure = state.failure && state.failure.failedSequence > prepared.sequence
            ? state.failure
            : { failedSequence: prepared.sequence, message, resync: state.failure?.resync ?? false };
          failure.resync ||= full;
          state.failure = failure;
          if (full) this.listeners.get(taskId)?.forEach(listener => listener.onError?.(failure.message));
        }
        this.finishRequest(taskId, prepared.sequence);
        throw error;
      }
      if (requestSignal.aborted) {
        this.finishRequest(taskId, prepared.sequence);
        return { status: 'obsolete' };
      }
      const result = this.applyResponse(taskId, prepared, response, { protectedTaskId: protectedTaskId() });
      if (result.status !== 'missing_baseline') return result;
      full = true;
    }
  }

  applyResponse(
    taskId: string,
    prepared: PreparedTimelineRequest,
    response: PrefetchedTimelineResponse,
    options: { protectedTaskId?: string } = {},
  ): TimelineApplyResult {
    const state = this.requests.get(taskId);
    if (!state?.pending.has(prepared.sequence)) return { status: 'obsolete' };
    try {
      if (prepared.generation !== state.generation) return { status: 'obsolete' };
      const superseded = prepared.sequence < state.committedSequence;
      const currentItems = this.items.get(taskId);
      let nextItems: TimelineItem[];
      if (response.partial) {
        if (!prepared.since || !prepared.baselineItems) return { status: 'missing_baseline' };
        if (!superseded && state.revision === prepared.since) {
          nextItems = mergeTimeline(currentItems ?? prepared.baselineItems, response.items);
        } else if (!superseded && response.revision && response.revision === state.revision) {
          // A newer read confirms the winner even if another reader already
          // applied its delta. Publish the confirmation without replaying it.
          nextItems = currentItems ?? mergeTimeline(prepared.baselineItems, response.items);
        } else {
          // Request order doesn't tell us which snapshot the server read last.
          // A different delta may contain the final reply. Never merge it onto
          // another baseline or wait for a finished task to poll again.
          if (response.revision && (response.revision === state.revision || response.revision === prepared.since)) {
            return { status: 'obsolete' };
          }
          return { status: 'missing_baseline' };
        }
      } else {
        // The server may answer ?since with a full snapshot. Request order
        // cannot order opaque revisions, even when both responses are full.
        if (prepared.observedSequence !== state.committedSequence && response.revision !== state.revision) {
          return { status: 'missing_baseline' };
        }
        if (superseded) return { status: 'obsolete' };
        nextItems = response.items;
        if (!prepared.since) state.recovery = undefined;
      }

      state.committedSequence = prepared.sequence;
      // A late hover can advance the baseline without answering a newer
      // foreground read. Keep Retry until a later request actually commits.
      const failure = state.failure;
      if (failure && state.committedSequence > failure.failedSequence && (!failure.resync || !prepared.since)) {
        state.failure = undefined;
      }
      state.revision = response.revision;
      this.items.delete(taskId);
      this.items.set(taskId, nextItems);
      this.evictIfNeeded(taskId, options.protectedTaskId);
      this.listeners.get(taskId)?.forEach(listener => listener.receive(nextItems));
      return { status: 'applied', items: nextItems, changed: currentItems !== nextItems };
    } finally {
      this.finishRequest(taskId, prepared.sequence);
    }
  }

  private finishRequest(taskId: string, sequence: number): void {
    this.requests.get(taskId)?.pending.delete(sequence);
    this.retireIfIdle(taskId);
  }

  private retireIfIdle(taskId: string): void {
    if (this.listeners.has(taskId) && this.getError(taskId) !== undefined) return;
    if (!this.items.has(taskId) && !this.requests.get(taskId)?.pending.size) this.requests.delete(taskId);
  }

  delete(taskId: string): void {
    this.items.delete(taskId);
    const state = this.requests.get(taskId);
    if (state) {
      state.generation = this.nextSequence++;
      state.committedSequence = 0;
      state.failure = undefined;
      state.revision = undefined;
      state.recovery?.abort();
      state.recovery = undefined;
      this.retireIfIdle(taskId);
    }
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
      this.retireIfIdle(candidate);
    }
  }
}

export interface TaskPrefetchCallbacks {
  canPrefetch: (taskId: string) => boolean;
  loadTimeline: (taskId: string, signal: AbortSignal, isPromoted: () => boolean) => Promise<TimelineItem[] | null>;
  loadNoteResults?: (taskId: string, items: TimelineItem[], meta: TaskPrefetchMeta, signal: AbortSignal, promoted: boolean) => Promise<void>;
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
  meta: TaskPrefetchMeta,
): string {
  const signature = items
    .filter(item => item.type === 'user' && (item.meta?.notes?.length || readNotesInstructions(item.text)))
    .map(item => item.id)
    .join(',');
  return JSON.stringify([meta.updatedAt ?? 0, meta.status, meta.reviewRound ?? null, meta.reviewCounts ?? null, signature]);
}

type NoteResults = { notes: NoteResult[] };
interface ReturnUpdate { note: NoteResult; pending: boolean; error?: string }
interface NoteListener { reload: () => void; onReturn?: (update: ReturnUpdate) => void }

// Only speculative responses are retained, and only until the first foreground
// read. Explicit reloads after a decision or a return must see the server state.
export class NoteResultsCache {
  private readonly listeners = new Map<string, Set<NoteListener>>();
  private readonly returns = new Map<string, Map<string, ReturnUpdate>>();
  private readonly completed = new Map<string, { key: string; startedAt: number; result?: NoteResults }>();
  private readonly pending = new Map<string, {
    key: string; startedAt: number; promise: Promise<NoteResults>; controller: AbortController; claimed: boolean;
  }>();

  constructor(
    private readonly load: (taskId: string, signal: AbortSignal, background: boolean) => Promise<NoteResults>,
    private readonly now: () => number = () => Date.now(),
  ) {}

  subscribe(taskId: string, reload: () => void, onReturn?: NoteListener['onReturn']): () => void {
    const listener = { reload, onReturn };
    const listeners = this.listeners.get(taskId) ?? new Set();
    this.listeners.set(taskId, listeners);
    listeners.add(listener);
    if (onReturn) this.returns.get(taskId)?.forEach(onReturn);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.listeners.delete(taskId);
    };
  }

  hasPendingReturns(): boolean {
    for (const notes of this.returns.values()) {
      for (const update of notes.values()) if (update.pending) return true;
    }
    return false;
  }

  // Ownership can transfer between chat providers at either side of the POST.
  // Keep receipts until a fresh GET and POST errors until retry or a changed disposition.
  beginReturn(taskId: string, note: NoteResult) {
    const id = note.note.id;
    if (!id) return;
    const notes = this.returns.get(taskId) ?? new Map<string, ReturnUpdate>();
    const previous = notes.get(id);
    if (previous?.pending || (previous && previous.note.returned !== note.returned)) return;
    const pending = { note, pending: true };
    this.returns.set(taskId, notes);
    notes.set(id, pending);
    this.listeners.get(taskId)?.forEach(listener => listener.onReturn?.(pending));
    return (result?: NoteReturnState, error?: string) => {
      if (this.returns.get(taskId)?.get(id) !== pending) return;
      // A GET may already have confirmed the requested disposition in another
      // session. Retire the pending action without rolling back that receipt.
      const confirmed = pending.note.returned === !note.returned;
      let update: ReturnUpdate | undefined;
      if (result) {
        update = { note: { ...note, returned: result.returned, undoReturnAt: result.undoReturnAt }, pending: false };
      } else if (!confirmed) {
        update = error ? { note: pending.note, pending: false, error } : previous;
      }
      if (update) notes.set(id, update);
      else notes.delete(id);
      if (!notes.size) this.returns.delete(taskId);
      this.listeners.get(taskId)?.forEach(listener => listener.onReturn?.(update ?? { note: pending.note, pending: false }));
      if (result) this.invalidateNoteResults(taskId);
    };
  }

  retryFailedRevalidations(): void {
    for (const [id, listeners] of this.listeners) {
      const notes = this.returns.get(id);
      if (notes && !this.pending.has(id) && [...notes.values()].some(update => !update.pending && !update.error)) {
        listeners.forEach(listener => listener.reload());
      }
    }
  }

  private revalidated(taskId: string, result: NoteResults): void {
    const notes = this.returns.get(taskId);
    if (!notes) return;
    for (const [id, update] of notes) {
      const fresh = result.notes.find(item => item.note.id === id);
      if (update.pending) {
        if (fresh) update.note = fresh;
        continue;
      }
      if (update.error) {
        if (fresh && fresh.returned === update.note.returned) {
          update.note = fresh;
          continue;
        }
        this.listeners.get(taskId)?.forEach(listener => listener.onReturn?.({ note: fresh ?? update.note, pending: false }));
      }
      notes.delete(id);
    }
    if (!notes.size) this.returns.delete(taskId);
  }

  async prefetch(taskId: string, key: string, signal: AbortSignal, promoted: boolean): Promise<void> {
    // The selected chat can finish loading notes from its cached timeline
    // before the incremental response arrives. Only skip the matching follow-up.
    const last = this.completed.get(taskId);
    if (promoted && last?.key === key && this.now() - last.startedAt < PREFETCH_FRESH_MS) return;
    await this.read(taskId, key, signal);
  }

  read(taskId: string, key: string, speculative?: AbortSignal): Promise<NoteResults> {
    // Hover metadata predates the timeline fetch. A delayed prefetch can join
    // existing work, but only a foreground reader can change its freshness key.
    // A response can already be stale when it arrives, even if the task's
    // revision hasn't changed (another session can return a note).
    const startedAt = this.now();
    const cached = this.completed.get(taskId);
    if (cached) {
      const fresh = startedAt - cached.startedAt < PREFETCH_FRESH_MS;
      if (speculative && fresh && cached.result) return Promise.resolve(cached.result);
      if (fresh && cached.key === key && cached.result) {
        const result = cached.result;
        cached.result = undefined;
        this.revalidated(taskId, result);
        return Promise.resolve(result);
      }
      this.completed.delete(taskId);
    }
    const active = this.pending.get(taskId);
    if (active && !active.controller.signal.aborted) {
      if (speculative) return active.promise;
      if (active.key === key && startedAt - active.startedAt < PREFETCH_FRESH_MS) {
        active.claimed = true;
        return active.promise;
      }
      // Retire the old generation even if its transport ignores cancellation.
      active.controller.abort();
    }
    const controller = new AbortController();
    const abort = () => { if (!entry.claimed) controller.abort(); };
    const promise = this.load(taskId, controller.signal, Boolean(speculative)).then(result => {
      if (!controller.signal.aborted && Array.isArray(result.notes)) {
        this.completed.set(taskId, { key, startedAt, result: entry.claimed ? undefined : result });
        if (this.completed.size > TIMELINE_CACHE_LIMIT) this.completed.delete(this.completed.keys().next().value!);
        if (entry.claimed) this.revalidated(taskId, result);
      }
      return result;
    }).finally(() => {
      speculative?.removeEventListener('abort', abort);
      if (this.pending.get(taskId) === entry) this.pending.delete(taskId);
    });
    const entry = { key, startedAt, controller, promise, claimed: !speculative };
    this.pending.set(taskId, entry);
    speculative?.addEventListener('abort', abort, { once: true });
    return promise;
  }

  invalidateNoteResults(taskId: string): void {
    this.discardReads(taskId);
    // Reload synchronously so providers supersede the aborted read before
    // its rejection can clear loading state or surface an error.
    this.listeners.get(taskId)?.forEach(listener => listener.reload());
  }

  delete(taskId: string): void {
    this.returns.delete(taskId);
    this.discardReads(taskId);
  }

  private discardReads(taskId: string): void {
    this.completed.delete(taskId);
    const active = this.pending.get(taskId);
    // Detach before aborting so a synchronous reload starts a new generation.
    this.pending.delete(taskId);
    active?.controller.abort();
  }
}

type TimelinePrefetchResult = { ok: true } | { ok: false; error: unknown } | 'cancelled' | void;

interface TimelineStamp {
  startedAt: number;
  updatedAt?: number;
  status?: TaskStatus;
}

interface InFlightPrefetch {
  stamp: TimelineStamp;
  controller: AbortController;
  timeline?: Promise<TimelinePrefetchResult>;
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
  private completed = new Map<string, TimelineStamp>();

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
    if (this.inFlight.has(taskId) || this.isFresh(this.completed.get(taskId), meta)) return;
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

  onTaskSelected(taskId: string, meta: TaskPrefetchMeta = {}): void {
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
    // Only speculative timelines expire. Reselecting the active chat does
    // not restart its selection effect, so it must keep its foreground read.
    if (!current || current.promoted) return;
    if (current.timeline && !this.isFresh(current.stamp, meta)) {
      this.forget(taskId);
      return;
    }
    current.promoted = true;
    this.cancelLeaveTimer(taskId);
  }

  getInFlight(taskId: string): Promise<TimelinePrefetchResult> | undefined {
    return this.inFlight.get(taskId)?.timeline;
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

  private isFresh(stamp: TimelineStamp | undefined, meta: TaskPrefetchMeta): boolean {
    return !!stamp && stamp.updatedAt === meta.updatedAt && stamp.status === meta.status
      && this.now() - stamp.startedAt < this.freshMs;
  }

  private start(taskId: string, meta: TaskPrefetchMeta): void {
    if (!this.callbacks.canPrefetch(taskId)) return;
    if (this.inFlight.has(taskId) || this.isFresh(this.completed.get(taskId), meta)) return;

    const controller = new AbortController();
    const entry: InFlightPrefetch = {
      stamp: { startedAt: this.now(), updatedAt: meta.updatedAt, status: meta.status },
      controller,
      leaveTimer: null,
      promoted: false,
    };
    this.inFlight.set(taskId, entry);

    // The leave timer still owns speculative notes after the timeline resolves.
    // Polling only joins the timeline and resumes normal reads as soon as it lands.
    const finish = () => {
      if (this.inFlight.get(taskId) !== entry) return;
      if (entry.leaveTimer !== null) clearTimeout(entry.leaveTimer);
      this.inFlight.delete(taskId);
    };
    entry.timeline = (async (): Promise<TimelinePrefetchResult> => {
      try {
        const items = await this.callbacks.loadTimeline(taskId, controller.signal, () => entry.promoted);
        if (controller.signal.aborted || !items) {
          finish();
          return controller.signal.aborted ? 'cancelled' : undefined;
        }
        this.completed.set(taskId, entry.stamp);
        if (this.completed.size > 16) this.completed.delete(this.completed.keys().next().value!);
        if (this.callbacks.loadNoteResults && hasNoteResultItems(items) && (entry.promoted || this.callbacks.canPrefetch(taskId))) {
          entry.timeline = undefined;
          void this.callbacks.loadNoteResults(taskId, items, meta, controller.signal, entry.promoted).then(finish, finish);
        } else {
          finish();
        }
        return { ok: true };
      } catch (error) {
        finish();
        // Only the selected chat owns an error. A hover has no UI to update.
        if (controller.signal.aborted) return 'cancelled';
        if (entry.promoted) return { ok: false, error };
      }
    })();
  }
}
