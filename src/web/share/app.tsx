import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ShareGuestComment, ShareGuestView } from '../../share-contract.ts';
import type { Annotation, MarkKind } from '../../shared.ts';
import { Icon } from '../icons.tsx';
import { t, tn, useLanguage } from '../i18n.ts';
import type { OutlineItem, PdfHandle, PdfTool, Rect } from '../pdf-view.tsx';
import type { PdfNoteActions } from '../pdf-suggestion.tsx';
import {
  ShareApiError,
  type ShareApiErrorCode,
  createParticipant,
  checkLink,
  deleteComment,
  fetchShareView,
  fetchSnapshotPdf,
  isRetryableError,
  isTerminalAccessError,
  listAllComments,
  putCreateComment,
  putEditComment,
  renameParticipant,
} from './api.ts';
import {
  bodyLengthMessage,
  bodyTooLong,
  commentToAnnotation,
  newClientId,
  normalizeBody,
  normalizeQuote,
  normalizeRect,
  normalizeRects,
  toShareKind,
} from './comment-model.ts';
import { CommentsPanel, type CommentEdit, type CommentsLoadState } from './comments-panel.tsx';
import { CommentsDrawer, NameDialog } from './dialogs.tsx';
import { ShareStateScreen, SharedWithPapilotLink, type ShareScreenState } from './state-screen.tsx';
import {
  ShareStore,
  addComment,
  deleteIntent,
  editIntent,
  loadPreferredName,
  markCreateSent,
  mergeServerAndOutbox,
  nextRequest,
  queueName,
  retryEntry,
  settleConflict,
  settleFailed,
  settleSaved,
  type OutboxEntry,
  type OutboxRequest,
  type Queue,
  type QueuedEntry,
  type ReadOnlyReason,
  type ServerComment,
  type StoredParticipant,
  type ViewerComment,
} from './storage.ts';
import { useShareTheme } from './theme.ts';
import { clearHashToken, readTokenFromHash, setHashToken } from './token.ts';

const PdfView = lazy(() => import('../pdf-view.tsx').then(module => ({ default: module.PdfView })));

const SHARE_RAIL_TOOLS: readonly PdfTool[] = ['note', 'region', 'point', 'delete', 'select', 'hand'];
const NARROW_QUERY = '(max-width: 900px)';
const FIRST_RETRY_MS = 2000;

// What the server said about each reviewer of this browser; a reviewer it has not answered for is unchecked.
type ReviewerChecks = ReadonlyMap<string, 'known' | 'unknown'>;

interface PendingDraftCreate {
  snapshotId: string;
  page: number;
  rect: Rect;
  rects: Rect[];
  quote: string;
  body: string;
  kind?: MarkKind;
}

// A new comment waiting for the reviewer's name. Its composer stays open until `done`; an error keeps the draft there.
type PendingJoin = { draft: PendingDraftCreate; done: (error?: Error) => void };

const storageFullMessage = () => t("This browser can't save your comments right now. Free up storage and reload to keep commenting.");
const readOnlyMessage = (reason: ReadOnlyReason) => (reason === 'locks'
  ? t("This browser can't save comments here. You can still read the paper and your comments.")
  : storageFullMessage());

function friendlyWriteError(error: ShareApiError): string {
  switch (error.code) {
    case 'rate_limited':
      return t('Too many requests. Please wait a moment and try again.');
    case 'quota_exceeded':
      return t('Comment limit reached for this share.');
    case 'too_large':
      return t('Comment is too long.');
    case 'closed':
      return t('Comments are closed. You can still read the paper and your comments.');
    case 'stale_snapshot':
      return t('A newer version of this PDF was published.');
    case 'network':
      return t('Offline — retrying…');
    default:
      return t('Could not save');
  }
}

function loadErrorMessage(error: unknown): string {
  if (error instanceof ShareApiError) {
    if (error.code === 'network') return t('Check your connection and try again.');
    if (error.code === 'rate_limited') return t('Too many requests. Please wait a moment and try again.');
  }
  return t('Request failed. Please try again.');
}

// The name dialog does not retry by itself, so a connection failure asks the reviewer to.
const nameErrorMessage = (error: ShareApiError) => (error.code === 'network' ? loadErrorMessage(error) : friendlyWriteError(error));

// A request the server definitely did not apply (as opposed to one that may have landed).
const rejectedCodes = new Set(['stale_snapshot', 'quota_exceeded', 'too_large', 'invalid_request']);

async function sendRequest(
  linkToken: string,
  participantToken: string,
  clientId: string,
  request: OutboxRequest,
): Promise<ShareGuestComment | null> {
  if (request.op === 'create') return putCreateComment(linkToken, participantToken, clientId, request.payload);
  if (request.op === 'edit') return putEditComment(linkToken, participantToken, clientId, { body: request.body, baseRevision: request.baseRevision });
  await deleteComment(linkToken, participantToken, clientId, request.revision);
  return null;
}

/** Applies one server answer about a comment (null: it is gone), never replacing a newer revision. */
function applyServerComment(list: ServerComment[], clientId: string, comment: ServerComment | null): ServerComment[] {
  if (!comment) return list.filter(item => item.clientId !== clientId);
  const existing = list.find(item => item.clientId === clientId);
  if (!existing) return [...list, comment];
  return existing.revision > comment.revision ? list : list.map(item => (item.clientId === clientId ? comment : item));
}

export function ShareApp() {
  useLanguage();
  const theme = useShareTheme();

  const [token, setToken] = useState<string | null>(() => readTokenFromHash(window.location.hash));
  const [screen, setScreen] = useState<ShareScreenState>(() => (readTokenFromHash(window.location.hash) ? { kind: 'loading' } : { kind: 'missing_token' }));
  const [reloadTick, setReloadTick] = useState(0);

  // Every token change or reload opens the paper again (`paperRef`); PDF loads and reviewer answers from an earlier
  // opening are dropped. Comment work belongs to a generation of this tab's queue (`generationRef`), which also ends
  // when the page is hidden in the back/forward cache, so answers to requests sent before are ignored.
  const paperRef = useRef(0);
  const generationRef = useRef(0);

  const [share, setShare] = useState<ShareGuestView | null>(null);
  const shareRef = useRef<ShareGuestView | null>(null);
  // The open share's reviewers and queues; React state mirrors it for rendering.
  const storeRef = useRef<ShareStore | null>(null);
  const [activeStore, setActiveStore] = useState<ShareStore | null>(null);
  const [participant, setParticipant] = useState<StoredParticipant | null>(null);
  const [serverComments, setServerComments] = useState<ServerComment[]>([]);
  const serverCommentsRef = useRef<ServerComment[]>([]);
  const [commentsLoad, setCommentsLoad] = useState<CommentsLoadState>('ready');
  const commentsLoadRef = useRef<CommentsLoadState>('ready');
  // This tab's queue, and the entry shown for each comment from every queue in this browser.
  const [queue, setQueue] = useState<Queue>({});
  const [visible, setVisible] = useState<Queue>({});
  // Whether this tab writes its queue (it holds the queue's lock), and why it cannot (storage refused a write, or
  // the browser gives it no lock): read-only until the page reloads.
  const [ready, setReady] = useState(false);
  const [readOnly, setReadOnly] = useState<ReadOnlyReason | null>(null);
  // Whether the server confirmed each reviewer in this visit (a comment list loaded for them, or they joined or
  // renamed). Their saves wait until it has: with the link working, a 404 then means only "that comment is gone".
  // 'unknown' (the link works but the reviewer does not) waits for the reviewer to retry.
  const [reviewerChecks, setReviewerChecks] = useState<ReviewerChecks>(new Map());
  const reviewerChecksRef = useRef<ReviewerChecks>(new Map());

  const [notice, setNotice] = useState('');
  const [staleSnapshot, setStaleSnapshot] = useState(false);
  const [offline, setOffline] = useState(() => typeof navigator !== 'undefined' && navigator.onLine === false);
  const [flushing, setFlushing] = useState(false);

  const pdfCacheRef = useRef<Map<string, Uint8Array>>(new Map());
  const [viewingSnapshotId, setViewingSnapshotId] = useState<string>('');
  const [activePdfBytes, setActivePdfBytes] = useState<Uint8Array | null>(null);
  const [loadingVersion, setLoadingVersion] = useState(false);

  const [selectedId, setSelectedId] = useState('');
  const [region, setRegion] = useState(false);
  const [outline, setOutline] = useState<OutlineItem[]>([]);
  const [section, setSection] = useState(-1);

  const [narrow, setNarrow] = useState(() => typeof window !== 'undefined' && window.matchMedia(NARROW_QUERY).matches);
  const [sidebarOpen, setSidebarOpen] = useState(() => typeof window === 'undefined' || !window.matchMedia(NARROW_QUERY).matches);
  const [drawerOpen, setDrawerOpen] = useState(false);

  const [nameDialogMode, setNameDialogMode] = useState<'join' | 'rename' | null>(null);
  const [nameBusy, setNameBusy] = useState(false);
  // The name dialog's request in flight; the dialog shows only its own request as busy.
  const nameRequestRef = useRef<object | null>(null);
  const [nameError, setNameError] = useState('');
  const pendingJoinRef = useRef<PendingJoin | null>(null);
  // Whether a note card on the PDF is being written.
  const [pdfEditing, setPdfEditing] = useState(false);
  // Edits in progress in the comments panel, kept for the share so closing the panel loses none.
  const commentEditsRef = useRef(new Map<string, CommentEdit>());

  const pdfRef = useRef<PdfHandle>(null);
  const pendingRevealRef = useRef<{ snapshotId: string; page: number; rect: Rect } | null>(null);
  // The send loop running now, if any; cleared when the paper changes.
  const flushRunRef = useRef<object | null>(null);
  // The comment list load in flight; a load asked for meanwhile runs once it finishes.
  const commentsLoadingRef = useRef<{ generation: number; again: boolean } | null>(null);
  // Server answers received while a comment list is loading, applied on top of that list.
  const listLoadsRef = useRef(new Set<Map<string, ServerComment | null>>());
  // Starts waiting for the locks of queues other tabs wrote, once this tab writes its own.
  const watchQueuesRef = useRef<(() => void) | null>(null);
  // Saves a comment waiting for the reviewer's name once the paper has a reviewer and this tab writes its queue.
  const resumeJoinRef = useRef<() => void>(() => {});
  const retryTimerRef = useRef<number | undefined>(undefined);
  const backoffMsRef = useRef(FIRST_RETRY_MS);
  const tokenRef = useRef<string | null>(token);
  tokenRef.current = token;

  const wasmUrl = useMemo(() => {
    if (typeof window === 'undefined') return undefined;
    return new URL(`${import.meta.env.BASE_URL}pdf-wasm/`, window.location.origin).href;
  }, []);

  const putShare = useCallback((next: ShareGuestView | null) => {
    shareRef.current = next;
    setShare(next);
  }, []);
  /** Makes `next` the open share's store (null: none) and mirrors it into React state. */
  const syncStore = useCallback((next: ShareStore | null = storeRef.current) => {
    storeRef.current = next;
    setActiveStore(next);
    setParticipant(next?.participant ?? null);
    setQueue(next?.queue ?? {});
    setVisible(next?.visible() ?? {});
    setReady(Boolean(next?.ready));
    setReadOnly(next?.readOnly ?? null);
  }, []);
  const putReviewerChecks = useCallback((update: (checks: Map<string, 'known' | 'unknown'>) => void) => {
    const next = new Map(reviewerChecksRef.current);
    update(next);
    reviewerChecksRef.current = next;
    setReviewerChecks(next);
  }, []);
  const reviewerKnown = useCallback((participantId: string) => reviewerChecksRef.current.get(participantId) === 'known', []);
  const putServerComments = useCallback((update: (current: ServerComment[]) => ServerComment[]) => {
    const next = update(serverCommentsRef.current);
    serverCommentsRef.current = next;
    setServerComments(next);
  }, []);
  const recordServerComment = useCallback((clientId: string, comment: ServerComment | null) => {
    for (const answers of listLoadsRef.current) answers.set(clientId, comment);
    putServerComments(list => applyServerComment(list, clientId, comment));
  }, [putServerComments]);
  const putCommentsLoad = useCallback((next: CommentsLoadState) => {
    commentsLoadRef.current = next;
    setCommentsLoad(next);
  }, []);

  const clearRetryTimer = useCallback(() => {
    if (retryTimerRef.current !== undefined) window.clearTimeout(retryTimerRef.current);
    retryTimerRef.current = undefined;
  }, []);

  /** Stops sending: the send loop ends, no retry is scheduled, and answers to requests already sent are ignored. */
  const stopSending = useCallback(() => {
    generationRef.current += 1;
    clearRetryTimer();
    flushRunRef.current = null;
    setFlushing(false);
  }, [clearRetryTimer]);

  // Track responsive breakpoint for docked sidebar vs modal mobile drawer.
  useEffect(() => {
    const media = window.matchMedia(NARROW_QUERY);
    const sync = () => {
      setNarrow(media.matches);
      if (!media.matches) setDrawerOpen(false);
    };
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);

  // React to URL hash changes (e.g. user pastes a new URL in the address bar).
  useEffect(() => {
    const onHash = () => setToken(readTokenFromHash(window.location.hash));
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  // Keep document title unique and descriptive.
  useEffect(() => {
    document.title = share?.title ? `${share.title} — Papilot` : 'Papilot';
  }, [share?.title]);

  /**
   * Applies a transition to a comment's entry (see `ShareStore.apply`) and mirrors the result. A server answer
   * (`generation`) applies to this tab's own entry; a reviewer's change passes the `participantId` it is written
   * for. Returns false, changing nothing, once the paper has changed, while the tab does not write its queue, or
   * when storage refused the write, which leaves the store read-only.
   */
  const applyTo = useCallback((clientId: string, transition: (entry: QueuedEntry | undefined) => OutboxEntry | null, participantId?: string, generation = generationRef.current) => {
    const store = storeRef.current;
    if (generation !== generationRef.current || !store) return false;
    const applied = store.apply(clientId, transition, participantId);
    syncStore();
    return applied;
  }, [syncStore]);
  const applyEntry = useCallback((generation: number, clientId: string, transition: (entry: OutboxEntry | undefined) => OutboxEntry | null) => applyTo(clientId, transition, undefined, generation), [applyTo]);
  /** The server says the comment is gone: it leaves the list, and every tab drops its entries (see `ShareStore.gone`). */
  const applyGone = useCallback((generation: number, clientId: string) => {
    const store = storeRef.current;
    if (generation !== generationRef.current || !store) return false;
    recordServerComment(clientId, null);
    const applied = store.gone(clientId);
    syncStore();
    return applied;
  }, [recordServerComment, syncStore]);

  const takePendingJoin = useCallback(() => {
    const pending = pendingJoinRef.current;
    pendingJoinRef.current = null;
    return pending;
  }, []);

  /** Leaves the paper for a full-page screen, drops every request still in flight for it and stops sending. */
  const endShare = useCallback((next: ShareScreenState) => {
    paperRef.current += 1;
    generationRef.current += 1;
    clearRetryTimer();
    flushRunRef.current = null;
    setFlushing(false);
    setScreen(next);
    putShare(null);
    syncStore(null);
    putReviewerChecks(checks => checks.clear());
    takePendingJoin()?.done(new Error(''));
    setActivePdfBytes(null);
  }, [clearRetryTimer, putReviewerChecks, putShare, syncStore, takePendingJoin]);

  // Stored participants and queues are kept: after a link is replaced the
  // reviewer continues from the new link with the same identity and drafts.
  const handleTerminalError = useCallback((code: ShareApiErrorCode) => {
    endShare(code === 'revoked' || code === 'expired' ? { kind: code } : { kind: 'invalid' });
  }, [endShare]);

  /**
   * After a 404 on a request that also carried the participant token, asks once
   * whether the link still works. Returns true if it does. Otherwise it shows the
   * link's state, keeping the reviewers and every queued entry for a later valid
   * link, and returns false; it also returns false, changing nothing, once the
   * paper has changed. A failed check is thrown: it is no verdict.
   */
  const linkStillValid = useCallback(async (generation: number, linkToken: string) => {
    const verdict = await checkLink(linkToken);
    if (generation !== generationRef.current) return false;
    if (verdict === 'valid') return true;
    handleTerminalError(verdict);
    return false;
  }, [handleTerminalError]);

  // Sends one request at a time from this tab's own queue, with the token of the reviewer each entry was written
  // for, and reconciles the entry with the answer. Exits once the paper changes or an answer can no longer be
  // stored, so nothing is resent for a paper that has gone or from a read-only tab.
  const flush = useCallback(async () => {
    const generation = generationRef.current;
    const currentToken = tokenRef.current;
    const store = storeRef.current;
    if (flushRunRef.current || !currentToken || !shareRef.current || !store?.ready) return;
    const sendable = (entry: QueuedEntry) => Boolean(nextRequest(entry)) && store.participants.has(entry.participantId) && reviewerKnown(entry.participantId);
    if (!Object.values(store.queue).some(sendable)) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setOffline(true);
      return;
    }

    const run = {};
    flushRunRef.current = run;
    setFlushing(true);
    clearRetryTimer();
    let scheduleRetry = false;
    // A tab that stopped writing its queue (storage refused a write) ignores late answers: its queue is another tab's now.
    const current = () => generation === generationRef.current && store.ready;
    // What the server answered about a comment shows in the list, unless a confirmed save or the comment's deletion
    // seen meanwhile superseded the request: the answer may then be older than the server's comment, and showing
    // it could bring back a deleted comment. A deleted comment stays gone; otherwise the storage event that carried
    // the newer confirmed save reloads the list.
    const recordAnswer = (sent: QueuedEntry, comment: ShareGuestComment) => {
      if (!store.superseded(sent)) recordServerComment(sent.clientId, { ...comment, participantId: sent.participantId });
      else if (store.deleted(sent.clientId)) recordServerComment(sent.clientId, null);
    };

    try {
      for (;;) {
        if (!current()) return;
        const entry = Object.values(store.queue).find(sendable);
        if (!entry) break;
        const { clientId, participantId } = entry;
        // A confirmed save in another tab superseded the entry: it is dropped, never sent.
        if (store.superseded(entry)) {
          if (!applyEntry(generation, clientId, () => null)) return;
          continue;
        }
        const participantToken = store.participants.get(participantId)!.participantToken;
        const request = nextRequest(entry) as OutboxRequest;
        if (request.op === 'create' && !entry.createSent) {
          if (!applyEntry(generation, clientId, markCreateSent)) return;
        }

        try {
          const saved = await sendRequest(currentToken, participantToken, clientId, request);
          if (!current()) return;
          setOffline(false);
          backoffMsRef.current = FIRST_RETRY_MS;
          if (!saved) {
            // The delete landed: the comment is gone for good.
            if (!applyGone(generation, clientId)) return;
            continue;
          }
          recordAnswer(entry, saved);
          if (!applyEntry(generation, clientId, latest => settleSaved(latest, saved))) return;
        } catch (caught) {
          if (!current()) return;
          if (!(caught instanceof ShareApiError)) {
            if (!applyEntry(generation, clientId, latest => settleFailed(latest, request, { error: t('Could not save'), paused: false, rejected: false }))) return;
            scheduleRetry = true;
            break;
          }
          let error = caught;
          if (error.code === 'revoked' || error.code === 'expired') {
            handleTerminalError(error.code);
            return;
          }
          let gone = error.code === 'deleted';
          if (error.code === 'not_found') {
            // A reviewer only disappears with the share, so a working link means
            // only this comment is gone, which is as final as a tombstone.
            try {
              if (!await linkStillValid(generation, currentToken)) return;
              if (!current()) return;
              gone = true;
            } catch (checkError) {
              if (!current()) return;
              if (checkError instanceof ShareApiError && isRetryableError(checkError)) error = checkError;
            }
          }
          if (gone) {
            // Tombstones are terminal: whatever the reviewer intended, the comment is gone.
            if (!applyGone(generation, clientId)) return;
            if (request.op !== 'delete') setNotice(t('This comment was already deleted.'));
            continue;
          }
          if (error.code === 'revision_conflict' && error.current) {
            // The newer revision is the reviewer's own save from another tab: rebase and send again.
            const serverCurrent = error.current;
            recordAnswer(entry, serverCurrent);
            if (!applyEntry(generation, clientId, latest => settleConflict(latest, request, serverCurrent, t('Could not save')))) return;
            continue;
          }
          if (error.code === 'closed') putShare(shareRef.current ? { ...shareRef.current, acceptingComments: false } : null);
          if (error.code === 'stale_snapshot') setStaleSnapshot(true);
          // A not_found whose link check failed (offline) is no verdict: it is retried like the failed check.
          const retryable = isRetryableError(error) || error.code === 'not_found';
          if (!applyEntry(generation, clientId, latest => settleFailed(latest, request, {
            error: friendlyWriteError(error),
            paused: !retryable,
            rejected: rejectedCodes.has(error.code),
          }))) return;
          if (retryable) {
            if (error.code === 'network') setOffline(true);
            scheduleRetry = true;
            break;
          }
        }
      }
    } finally {
      if (flushRunRef.current === run) {
        flushRunRef.current = null;
        setFlushing(false);
      }
    }

    if (scheduleRetry && current() && Object.values(store.queue).some(sendable)) {
      const delay = backoffMsRef.current;
      backoffMsRef.current = Math.min(30_000, backoffMsRef.current * 2);
      retryTimerRef.current = window.setTimeout(() => {
        retryTimerRef.current = undefined;
        void flush();
      }, delay);
    }
  }, [applyEntry, applyGone, clearRetryTimer, handleTerminalError, linkStillValid, putShare, recordServerComment, reviewerKnown]);

  // Lists the comments of every reviewer this browser joined the share as.
  const loadCommentsOnce = useCallback(async (generation: number) => {
    const currentToken = tokenRef.current;
    const reviewers = [...(storeRef.current?.participants.values() ?? [])];
    if (generation !== generationRef.current || !currentToken || reviewers.length === 0) return;
    if (commentsLoadRef.current !== 'ready' || serverCommentsRef.current.length === 0) putCommentsLoad('loading');
    const answers = new Map<string, ServerComment | null>();
    listLoadsRef.current.add(answers);
    let listing = reviewers[0];
    try {
      let next: ServerComment[] = [];
      for (const reviewer of reviewers) {
        listing = reviewer;
        const comments = await listAllComments(currentToken, reviewer.participantToken);
        if (generation !== generationRef.current) return;
        next = next.concat(comments.map(comment => ({ ...comment, participantId: reviewer.participantId })));
      }
      for (const [clientId, comment] of answers) next = applyServerComment(next, clientId, comment);
      // The list may predate a deletion another tab saw meanwhile.
      const store = storeRef.current;
      putServerComments(() => (store ? store.withoutDeleted(next) : next));
      putCommentsLoad('ready');
      const confirmed = reviewers.filter(reviewer => !reviewerKnown(reviewer.participantId));
      if (confirmed.length > 0) {
        putReviewerChecks(checks => confirmed.forEach(reviewer => checks.set(reviewer.participantId, 'known')));
        void flush();
      }
    } catch (error) {
      if (generation !== generationRef.current) return;
      if (error instanceof ShareApiError && (error.code === 'revoked' || error.code === 'expired')) {
        handleTerminalError(error.code);
        return;
      }
      if (error instanceof ShareApiError && error.code === 'not_found') {
        try {
          if (!await linkStillValid(generation, currentToken)) return;
          putReviewerChecks(checks => checks.set(listing.participantId, 'unknown'));
        } catch {
          // The check failed (offline): show the load error with its retry.
        }
      }
      if (generation === generationRef.current) putCommentsLoad('error');
    } finally {
      listLoadsRef.current.delete(answers);
    }
  }, [flush, handleTerminalError, linkStillValid, putCommentsLoad, putReviewerChecks, putServerComments, reviewerKnown]);

  // Loads run one at a time, so an older list can never replace a newer one;
  // requests made during a load collapse into one more load after it.
  const loadComments = useCallback(async () => {
    const generation = generationRef.current;
    const running = commentsLoadingRef.current;
    if (running?.generation === generation) {
      running.again = true;
      return;
    }
    const load = { generation, again: true };
    commentsLoadingRef.current = load;
    try {
      while (load.again && generation === generationRef.current) {
        load.again = false;
        await loadCommentsOnce(generation);
      }
    } finally {
      if (commentsLoadingRef.current === load) commentsLoadingRef.current = null;
    }
  }, [loadCommentsOnce]);

  const flushRef = useRef(flush);
  flushRef.current = flush;

  // A tab writes its queue only while it holds the queue's Web Lock, and waits for the lock of every other queue
  // in storage. That lock frees when its tab closes, leaves the paper, turns read-only or is hidden in the
  // back/forward cache, and the one tab granted it adopts the queue and sends its entries. Without Web Locks, or
  // when the browser refuses the lock, the tab cannot tell whether it is the only writer, so it saves nothing.
  useEffect(() => {
    const store = activeStore;
    if (!store || readOnly) return;
    const lockless = () => {
      store.lockless();
      syncStore();
      // A comment waiting for the reviewer's name goes back to its composer, also when a join answered meanwhile
      // (after a return from the back/forward cache) already closed the name dialog.
      const pending = takePendingJoin();
      if (!pending) return;
      setNameDialogMode(mode => (mode === 'join' ? null : mode));
      pending.done(new Error(readOnlyMessage(store.readOnly ?? 'locks')));
    };
    const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
    if (!locks?.request) {
      lockless();
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const asked = new Set<string>();
    let release = () => {};
    const watch = () => {
      for (const queueId of store.adoptable()) {
        if (asked.has(queueId)) continue;
        asked.add(queueId);
        locks.request(queueName(store.shareId, queueId), { signal }, () => {
          // The queue's writer is gone for good: its entries move here, and the lock is let go at once.
          if (signal.aborted || !store.ready) return undefined;
          store.adopt(queueId);
          syncStore();
          void flushRef.current();
          return undefined;
        }).catch(() => {});
      }
    };
    locks.request(queueName(store.shareId, store.queueId), { signal }, () => {
      if (signal.aborted) return undefined;
      store.start();
      syncStore();
      watchQueuesRef.current = watch;
      watch();
      resumeJoinRef.current();
      void flushRef.current();
      return new Promise<void>(resolve => { release = resolve; });
    }).catch(() => {
      if (!signal.aborted) lockless();
    });
    const stop = () => {
      controller.abort();
      release();
      watchQueuesRef.current = null;
    };
    // A page the browser keeps in its back/forward cache stays alive but hidden: it stops sending and lets every
    // lock go, so another tab adopts its queue. Shown again, it starts over with a new queue (see 'pageshow').
    const onPageHide = () => {
      stop();
      stopSending();
    };
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      stop();
    };
  }, [activeStore, readOnly, stopSending, syncStore, takePendingJoin]);

  // Back from the back/forward cache, a tab opens a new queue and waits for its lock; the queue it wrote before is
  // adopted like any closed tab's once its lock is free. The comments may have changed meanwhile.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      const store = storeRef.current;
      if (!event.persisted || !store || !shareRef.current) return;
      syncStore(new ShareStore(store.shareId, newClientId()));
      void loadComments();
    };
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, [loadComments, syncStore]);

  // Retry saves and reload the comments, which may have changed meanwhile, as soon as the browser is back online.
  useEffect(() => {
    const onOnline = () => {
      setOffline(false);
      backoffMsRef.current = FIRST_RETRY_MS;
      if (!shareRef.current) return;
      if (storeRef.current?.participants.size) void loadComments();
      void flush();
    };
    const onOffline = () => setOffline(true);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [flush, loadComments]);

  // Reads what other tabs stored for the open share: their queues, confirmed saves, deleted comments and reviewers.
  const syncFromStorage = useCallback(() => {
    const store = storeRef.current;
    if (!store || !shareRef.current) return;
    store.reload();
    // Another tab's confirmed save may have superseded entries of this tab's queue.
    store.dropSuperseded();
    syncStore();
    // A comment another tab saw deleted leaves the list at once, even if the list then fails to load.
    putServerComments(list => store.withoutDeleted(list));
    // Another tab may have joined the share meanwhile.
    resumeJoinRef.current();
    watchQueuesRef.current?.();
    void loadComments();
  }, [loadComments, putServerComments, syncStore]);

  // Every tab shows the share's other queues and the comments other tabs
  // confirmed, follows the current reviewer and adopts queues as their tabs close.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      const store = storeRef.current;
      if (!store || (event.key !== null && !store.owns(event.key))) return;
      syncFromStorage();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [syncFromStorage]);

  // Load the share for the current token. A new token or reload resets all
  // reviewer state first, so nothing from the previous paper can show.
  useEffect(() => {
    const paper = ++paperRef.current;
    generationRef.current += 1;
    commentEditsRef.current = new Map();
    clearRetryTimer();
    flushRunRef.current = null;
    setFlushing(false);
    putShare(null);
    syncStore(null);
    putReviewerChecks(checks => checks.clear());
    putServerComments(() => []);
    putCommentsLoad('ready');
    setActivePdfBytes(null);
    setViewingSnapshotId('');
    setNotice('');
    setStaleSnapshot(false);
    setLoadingVersion(false);
    setSelectedId('');
    setOutline([]);
    setSection(-1);
    setDrawerOpen(false);
    setNameDialogMode(null);
    nameRequestRef.current = null;
    setNameBusy(false);
    setNameError('');
    takePendingJoin()?.done(new Error(''));
    pendingRevealRef.current = null;
    if (!token) {
      setScreen({ kind: 'missing_token' });
      return;
    }

    const controller = new AbortController();
    const current = () => paper === paperRef.current;
    setScreen({ kind: 'loading' });

    void (async () => {
      const view = await fetchShareView(token, controller.signal);
      if (!current()) return;
      if (view.status === 'revoked' || view.status === 'expired') {
        setScreen({ kind: view.status });
        return;
      }
      if (!view.snapshot) {
        setScreen({ kind: 'not_ready', title: view.title, authorName: view.authorName });
        return;
      }

      // A new queue for each opening; one this tab wrote before is adopted like any other.
      const store = new ShareStore(view.shareId, newClientId());
      putShare(view);
      syncStore(store);
      if (store.participants.size > 0) void loadComments();

      const snapshotId = view.snapshot.snapshotId;
      const bytes = pdfCacheRef.current.get(snapshotId) ?? await fetchSnapshotPdf(token, snapshotId, controller.signal);
      if (!current()) return;
      pdfCacheRef.current.set(snapshotId, bytes);
      setViewingSnapshotId(snapshotId);
      setActivePdfBytes(bytes);
    })().catch(error => {
      if (!current() || (error instanceof DOMException && error.name === 'AbortError')) return;
      // Saves already in flight for this paper are dropped, never resent, until it opens again.
      if (error instanceof ShareApiError && isTerminalAccessError(error.code)) handleTerminalError(error.code);
      else endShare({ kind: 'error', message: loadErrorMessage(error) });
    });

    return () => controller.abort();
  }, [token, reloadTick, clearRetryTimer, endShare, handleTerminalError, loadComments, putCommentsLoad, putReviewerChecks, putServerComments, putShare, syncStore, takePendingJoin]);

  useEffect(() => clearRetryTimer, [clearRetryTimer]);

  // After switching to an earlier version's PDF, jump to the selected comment's mark.
  useEffect(() => {
    const reveal = pendingRevealRef.current;
    if (!reveal || reveal.snapshotId !== viewingSnapshotId || !activePdfBytes) return;
    pendingRevealRef.current = null;
    requestAnimationFrame(() => {
      pdfRef.current?.showPlace(reveal.page, reveal.rect);
    });
  }, [viewingSnapshotId, activePdfBytes]);

  const latestSnapshotId = share?.snapshot?.snapshotId ?? '';
  const viewingEarlier = Boolean(share?.snapshot && viewingSnapshotId && viewingSnapshotId !== latestSnapshotId);
  const commentsOpenHere = Boolean(share?.acceptingComments && !viewingEarlier);
  // A tab changes comments once it writes its queue, until storage refuses a write.
  const canWrite = ready && !readOnly;
  const canCommentOnCurrentPdf = commentsOpenHere && canWrite;

  const allComments = useMemo(() => mergeServerAndOutbox(serverComments, visible), [serverComments, visible]);

  const currentVersionComments = useMemo(
    () => allComments.filter(comment => comment.snapshotId === latestSnapshotId),
    [allComments, latestSnapshotId],
  );

  const earlierVersionComments = useMemo(
    () => allComments.filter(comment => comment.snapshotId !== latestSnapshotId),
    [allComments, latestSnapshotId],
  );

  const visiblePdfNotes = useMemo(() => {
    const matching = allComments.filter(comment => comment.snapshotId === viewingSnapshotId);
    return matching.map((comment, index) => ({
      note: commentToAnnotation(comment),
      number: index + 1,
    }));
  }, [allComments, viewingSnapshotId]);

  const saveNewComment = useCallback((draft: PendingDraftCreate) => {
    const clientId = newClientId();
    const payload = {
      snapshotId: draft.snapshotId,
      kind: toShareKind(draft.kind),
      page: draft.page,
      rect: normalizeRect(draft.rect),
      rects: normalizeRects(draft.rects),
      quote: normalizeQuote(draft.quote),
      body: normalizeBody(draft.body),
    };
    const reviewer = storeRef.current?.participant;
    if (!reviewer || !applyTo(clientId, () => addComment(clientId, payload), reviewer.participantId)) throw new Error(t('Could not save'));
    setSelectedId(clientId);
    void flush();
  }, [applyTo, flush]);

  // Once the paper has a reviewer (this tab's join landed, or another tab joined), the name dialog asking to join
  // closes, and the comment waiting for it is saved as that reviewer as soon as this tab writes its queue.
  const resumeJoin = useCallback(() => {
    const store = storeRef.current;
    if (!store?.participant) return;
    setNameDialogMode(mode => (mode === 'join' ? null : mode));
    if (!store.ready) return;
    const pending = takePendingJoin();
    if (!pending) return;
    try {
      saveNewComment(pending.draft);
      pending.done();
    } catch (error) {
      pending.done(error instanceof Error ? error : new Error(String(error)));
    }
  }, [saveNewComment, takePendingJoin]);
  resumeJoinRef.current = resumeJoin;

  const handlePdfCreate = useCallback(async (
    page: number,
    rect: Rect,
    rects: Rect[],
    quote: string,
    comment: string,
    _group?: unknown,
    options?: { reveal?: boolean; quote?: boolean; kind?: MarkKind; stamp?: string; key?: string },
  ) => {
    const currentShare = shareRef.current;
    if (!currentShare?.snapshot || !currentShare.acceptingComments) return;
    // Throwing keeps the composer open with its draft and shows the message.
    if (bodyTooLong(comment)) throw new Error(bodyLengthMessage());
    if (!storeRef.current?.ready) throw new Error(t('Could not save'));
    const draft: PendingDraftCreate = {
      snapshotId: options?.key || currentShare.snapshot.snapshotId,
      page,
      rect,
      rects,
      quote,
      body: comment,
      kind: options?.kind,
    };
    if (storeRef.current?.participant) return saveNewComment(draft);
    takePendingJoin()?.done(new Error(''));
    return new Promise<void>((resolve, reject) => {
      pendingJoinRef.current = { draft, done: error => (error ? reject(error) : resolve()) };
      setNameError('');
      setNameDialogMode('join');
    });
  }, [saveNewComment, takePendingJoin]);

  /** The latest revision this tab knows of a comment, and the reviewer it belongs to. */
  const commentOwner = useCallback((comment: ViewerComment) => {
    const known = serverCommentsRef.current.find(item => item.clientId === comment.clientId);
    return {
      serverRevision: known?.revision ?? comment.revision,
      participantId: known?.participantId ?? comment.participantId ?? storeRef.current?.participant?.participantId ?? '',
    };
  }, []);

  /**
   * A comment another tab saw deleted (its storage event may not have arrived yet) is gone for good: a change to it
   * is not applied, the comment leaves the list and the reviewer is told, rather than the change vanishing silently.
   */
  const alreadyDeleted = useCallback((clientId: string) => {
    if (!storeRef.current?.deleted(clientId)) return false;
    recordServerComment(clientId, null);
    setSelectedId(current => (current === clientId ? '' : current));
    setNotice(t('This comment was already deleted.'));
    return true;
  }, [recordServerComment]);

  /** The reviewer's latest save wins: it is sent on the latest revision this tab knows, and a 409 rebases it. */
  const handleEditComment = useCallback((comment: ViewerComment, nextBody: string) => {
    if (bodyTooLong(nextBody)) throw new Error(bodyLengthMessage());
    if (alreadyDeleted(comment.clientId)) return;
    const body = normalizeBody(nextBody);
    const { serverRevision, participantId } = commentOwner(comment);
    if (!applyTo(comment.clientId, entry => editIntent(entry, comment.clientId, body, serverRevision), participantId)) throw new Error(t('Could not save'));
    void flush();
  }, [alreadyDeleted, applyTo, commentOwner, flush]);

  /** Returns false when storage refused it: the comment stays and the read-only notice explains why. */
  const handleDeleteComment = useCallback((comment: ViewerComment) => {
    if (alreadyDeleted(comment.clientId)) return true;
    const { serverRevision, participantId } = commentOwner(comment);
    if (!applyTo(comment.clientId, entry => deleteIntent(entry, comment.clientId, serverRevision), participantId)) return false;
    setSelectedId(current => (current === comment.clientId ? '' : current));
    void flush();
    return true;
  }, [alreadyDeleted, applyTo, commentOwner, flush]);

  const handleNameSubmit = useCallback(async (displayName: string) => {
    const paper = paperRef.current;
    const currentToken = tokenRef.current;
    const store = storeRef.current;
    // One name request at a time: a second join never starts while one is in flight for this paper.
    if (!currentToken || !store || nameRequestRef.current) return;
    // A participant answer belongs to the paper, not to one generation of this tab's queue: it lands in the paper's
    // store as it is when the answer comes, which is a new one if the page came back from the back/forward cache
    // meanwhile. Once the paper changed, the reviewer is still stored (the server has them), and only an opening of the
    // same share shows it.
    const current = () => paper === paperRef.current;
    const target = () => (current() && storeRef.current) || store;
    // A link replaced in this tab may reopen the same share. Its store hears nothing of a reviewer stored meanwhile
    // (a document gets no storage events for its own writes), so it reads them from storage like another tab's.
    const storedElsewhere = (into: ShareStore, stored: boolean) => {
      const open = storeRef.current;
      if (stored && open && open !== into && open.shareId === into.shareId) syncFromStorage();
    };
    const renaming = nameDialogMode === 'rename' ? store.participant : null;
    const confirmReviewer = (participantId: string) => {
      if (reviewerKnown(participantId)) return;
      putReviewerChecks(checks => checks.set(participantId, 'known'));
      void flush();
    };
    // The tab cannot write (storage refused a write, or it has no lock): the reviewer's name is not changed, and a
    // waiting comment goes back to its composer.
    const refused = (refusing: ShareStore) => {
      syncStore();
      const message = readOnlyMessage(refusing.readOnly ?? 'storage');
      const pending = takePendingJoin();
      if (!pending) return setNameError(message);
      setNameDialogMode(null);
      pending.done(new Error(message));
    };
    if (store.readOnly) return refused(store);
    const request = {};
    nameRequestRef.current = request;
    setNameBusy(true);
    setNameError('');
    try {
      if (renaming) {
        // No endpoint reports the name the server kept, so when tabs rename at once the latest answer wins here.
        const updated = await renameParticipant(currentToken, renaming.participantToken, displayName);
        const into = target();
        const stored = into.saveParticipant({ ...renaming, displayName: updated.displayName }, false);
        if (!current()) return storedElsewhere(into, stored);
        if (!stored) return refused(into);
        syncStore();
        setNameDialogMode(null);
        confirmReviewer(renaming.participantId);
        return;
      }
      // A reviewer this paper already has (another tab joined meanwhile) is not joined again.
      if (!store.participant) {
        // Another tab may join at the same moment: both reviewers are kept, and the one stored last is current.
        const created = await createParticipant(currentToken, displayName);
        const participant = { participantId: created.participantId, participantToken: created.participantToken, displayName: created.displayName };
        const into = target();
        const stored = into.saveParticipant(participant, true);
        if (!current()) return storedElsewhere(into, stored);
        if (!stored) return refused(into);
        confirmReviewer(participant.participantId);
      }
      syncStore();
      void loadComments();
      resumeJoin();
      void flush();
    } catch (error) {
      if (!current()) return;
      if (!(error instanceof ShareApiError)) {
        setNameError(t('Could not save'));
        return;
      }
      let failure = error;
      if (error.code === 'not_found' && renaming) {
        try {
          if (!await linkStillValid(generationRef.current, currentToken) || !current()) return;
          putReviewerChecks(checks => checks.set(renaming.participantId, 'unknown'));
          putCommentsLoad('error');
        } catch (checkError) {
          if (!current()) return;
          if (checkError instanceof ShareApiError) failure = checkError;
        }
      } else if (isTerminalAccessError(error.code)) {
        setNameDialogMode(null);
        handleTerminalError(error.code);
        return;
      }
      if (failure.code === 'closed') putShare(shareRef.current ? { ...shareRef.current, acceptingComments: false } : null);
      setNameError(nameErrorMessage(failure));
    } finally {
      if (nameRequestRef.current === request) {
        nameRequestRef.current = null;
        setNameBusy(false);
      }
    }
  }, [flush, handleTerminalError, linkStillValid, loadComments, nameDialogMode, putCommentsLoad, putReviewerChecks, putShare, resumeJoin, reviewerKnown, syncFromStorage, syncStore, takePendingJoin]);

  const openSnapshot = useCallback(async (snapshotId: string, reveal?: { page: number; rect: Rect }) => {
    const paper = paperRef.current;
    const currentToken = tokenRef.current;
    if (!currentToken) return;
    if (reveal) pendingRevealRef.current = { snapshotId, ...reveal };
    const cached = pdfCacheRef.current.get(snapshotId);
    if (cached) {
      setViewingSnapshotId(snapshotId);
      setActivePdfBytes(cached);
      if (snapshotId === viewingSnapshotId && reveal) {
        pendingRevealRef.current = null;
        pdfRef.current?.showPlace(reveal.page, reveal.rect);
      }
      return;
    }
    setLoadingVersion(true);
    setNotice('');
    try {
      const bytes = await fetchSnapshotPdf(currentToken, snapshotId);
      if (paper !== paperRef.current) return;
      pdfCacheRef.current.set(snapshotId, bytes);
      setViewingSnapshotId(snapshotId);
      setActivePdfBytes(bytes);
    } catch (error) {
      if (paper !== paperRef.current) return;
      pendingRevealRef.current = null;
      if (error instanceof ShareApiError && isTerminalAccessError(error.code)) {
        handleTerminalError(error.code);
        return;
      }
      setNotice(loadErrorMessage(error));
    } finally {
      if (paper === paperRef.current) setLoadingVersion(false);
    }
  }, [handleTerminalError, viewingSnapshotId]);

  const handleSelectCurrent = useCallback((comment: ViewerComment) => {
    setSelectedId(comment.clientId);
    if (narrow) setDrawerOpen(false);
    void openSnapshot(latestSnapshotId, { page: comment.page, rect: comment.rect });
  }, [latestSnapshotId, narrow, openSnapshot]);

  const handleSelectEarlier = useCallback((comment: ViewerComment) => {
    setSelectedId(comment.clientId);
    if (narrow) setDrawerOpen(false);
    void openSnapshot(comment.snapshotId, { page: comment.page, rect: comment.rect });
  }, [narrow, openSnapshot]);

  const handleRetryComment = useCallback((clientId?: string) => {
    backoffMsRef.current = FIRST_RETRY_MS;
    const queued = Object.values(storeRef.current?.queue ?? {});
    for (const entry of queued) if (!clientId || entry.clientId === clientId) applyEntry(generationRef.current, entry.clientId, retryEntry);
    // A reviewer's saves start once a comment list shows the server knows them.
    if (queued.some(entry => !reviewerKnown(entry.participantId))) void loadComments();
    void flush();
  }, [applyEntry, flush, loadComments, reviewerKnown]);

  // A read-only tab keeps the note card being written, so its text stays visible after a refused save.
  const noteActions = useMemo<PdfNoteActions | undefined>(() => {
    if (!commentsOpenHere || (!canWrite && !pdfEditing)) return undefined;
    return {
      // Returning true keeps Enter saving edits in place on existing PDF note popovers.
      has: () => true,
      toggle: () => {},
      remove: async (note: Annotation) => {
        const match = allComments.find(item => item.clientId === note.id);
        if (match && !handleDeleteComment(match)) throw new Error(t('Could not save'));
      },
      restore: async (note: Annotation) => {
        const currentShare = shareRef.current;
        if (!currentShare?.snapshot || !currentShare.acceptingComments) return;
        if (!storeRef.current?.participant) return;
        saveNewComment({
          snapshotId: note.key || currentShare.snapshot.snapshotId,
          page: note.page,
          rect: note.rect,
          rects: note.rects ?? [],
          quote: note.quote,
          body: note.comment,
          kind: note.kind,
        });
      },
      edit: async (note: Annotation, nextComment: string) => {
        const match = allComments.find(item => item.clientId === note.id);
        if (match) handleEditComment(match, nextComment);
      },
      onEditing: setPdfEditing,
      onBusy: () => {},
      disabled: false,
      saveLabel: t('Save comment'),
    };
  }, [allComments, canWrite, commentsOpenHere, pdfEditing, saveNewComment, handleDeleteComment, handleEditComment]);

  const handleSubmitPastedToken = useCallback((nextToken: string) => {
    setHashToken(nextToken);
    pdfCacheRef.current.clear();
    setToken(nextToken);
    setReloadTick(n => n + 1);
  }, []);

  const handleOpenPasteLink = useCallback(() => {
    clearHashToken();
    setToken(null);
  }, []);

  // Show full-page state screen whenever there is no active PDF ready to display.
  if (!share || !share.snapshot || !activePdfBytes) {
    return (
      <ShareStateScreen
        state={screen}
        theme={theme.resolved}
        onToggleTheme={theme.toggle}
        onSubmitToken={handleSubmitPastedToken}
        onOpenPasteLink={handleOpenPasteLink}
        onRetry={() => setReloadTick(n => n + 1)}
      />
    );
  }

  // Every comment still waiting to save in this browser counts; this tab retries only its own.
  const pendingCount = Object.keys(visible).length;
  // Saves that wait for a comment list to confirm their reviewer count as failed once that list failed.
  const reviewerBlocked = (participantId: string) => {
    const status = reviewerChecks.get(participantId);
    return status === 'unknown' || (!status && commentsLoad === 'error');
  };
  // A read-only tab sends and retries nothing; its notice says what to do instead.
  const failedCount = canWrite ? Object.values(queue).filter(entry => Boolean(entry.error) || reviewerBlocked(entry.participantId)).length : 0;
  const showSyncStatus = canWrite && (flushing || pendingCount > 0 || failedCount > 0 || offline);
  const totalCommentsCount = currentVersionComments.length + earlierVersionComments.length;

  const commentsPanelNode = (
    <CommentsPanel
      currentComments={currentVersionComments}
      earlierComments={earlierVersionComments}
      activeId={selectedId}
      viewingSnapshotId={viewingSnapshotId}
      latestSnapshotId={latestSnapshotId}
      acceptingComments={share.acceptingComments}
      readOnly={!canWrite}
      participantName={participant?.displayName ?? null}
      loadState={commentsLoad}
      onReload={() => void loadComments()}
      showClose={narrow || sidebarOpen}
      onSelectCurrent={handleSelectCurrent}
      onSelectEarlier={handleSelectEarlier}
      onEdit={handleEditComment}
      edits={commentEditsRef.current}
      onDelete={handleDeleteComment}
      onRetry={handleRetryComment}
      onRename={() => {
        setNameError('');
        setNameDialogMode('rename');
      }}
      onClose={() => {
        if (narrow) setDrawerOpen(false);
        else setSidebarOpen(false);
      }}
    />
  );

  return (
    <div className="share-app">
      <header className="share-header">
        <div className="share-header-title">
          <h1 title={share.title}>{share.title}</h1>
          <div className="share-header-meta">
            {share.authorName && <span>{t('Shared by {author}', { author: share.authorName })}</span>}
            {share.snapshot.version > 1 && (
              <span className="share-version-meta">{t('Version {n}', { n: share.snapshot.version })}</span>
            )}
          </div>
        </div>

        <div className="share-header-controls">
          {showSyncStatus && (
            <div
              className={'share-sync-pill' + (failedCount > 0 ? ' warning' : '')}
              role="status"
            >
              {offline && pendingCount > 0 ? (
                <>
                  <Icon name="alert" size={14}/>
                  <span>{t('Offline — retrying…')}</span>
                  <button type="button" className="share-inline-action" onClick={() => handleRetryComment()}>
                    {t('Retry now')}
                  </button>
                </>
              ) : failedCount > 0 ? (
                <>
                  <Icon name="alert" size={14}/>
                  <span>{t('Save failed')}</span>
                  <button type="button" className="share-inline-action" onClick={() => handleRetryComment()}>
                    {t('Retry now')}
                  </button>
                </>
              ) : pendingCount > 0 ? (
                <>
                  <span className="spinner" aria-hidden="true"/>
                  <span>{flushing ? t('Saving…') : tn(pendingCount, '{n} comment waiting to save', '{n} comments waiting to save')}</span>
                </>
              ) : offline ? (
                <>
                  <Icon name="alert" size={14}/>
                  <span>{t('Offline — retrying…')}</span>
                </>
              ) : null}
            </div>
          )}

          {!narrow && !sidebarOpen && <SharedWithPapilotLink/>}

          <button
            type="button"
            className="icon-button"
            aria-label={theme.resolved === 'dark' ? t('Switch to light theme') : t('Switch to dark theme')}
            title={theme.resolved === 'dark' ? t('Switch to light theme') : t('Switch to dark theme')}
            onClick={theme.toggle}
          >
            <Icon name={theme.resolved === 'dark' ? 'sun' : 'moon'} size={16}/>
          </button>

          <button
            type="button"
            className={'share-comments-toggle' + ((narrow ? drawerOpen : sidebarOpen) ? ' active' : '')}
            aria-expanded={narrow ? drawerOpen : sidebarOpen}
            aria-label={(narrow ? drawerOpen : sidebarOpen) ? t('Hide comments') : t('Show comments')}
            onClick={() => {
              if (narrow) setDrawerOpen(open => !open);
              else setSidebarOpen(open => !open);
            }}
          >
            <Icon name="notes" size={16}/>
            <span className="share-comments-toggle-label">{t('Comments')}</span>
            <span className="share-comments-toggle-count">{totalCommentsCount}</span>
            {failedCount > 0 && <span className="share-alert-dot" aria-hidden="true"/>}
          </button>
        </div>
      </header>

      {!share.acceptingComments && (
        <div className="share-banner" role="status">
          <Icon name="lock" size={14}/>
          <span>{t('Comments are closed. You can still read the paper and your comments.')}</span>
        </div>
      )}

      {viewingEarlier && (
        <div className="share-banner warning" role="status">
          <Icon name="clock" size={14}/>
          <span>{t('Viewing an earlier version (read-only).')}</span>
          <button
            type="button"
            className="button secondary compact"
            onClick={() => void openSnapshot(latestSnapshotId)}
          >
            {t('Return to latest version')}
          </button>
        </div>
      )}

      {staleSnapshot && (
        <div className="share-banner warning" role="alert">
          <Icon name="alert" size={14}/>
          <span>{t('A newer version of this PDF was published.')}</span>
          <button
            type="button"
            className="button primary compact"
            onClick={() => {
              pdfCacheRef.current.clear();
              setReloadTick(n => n + 1);
            }}
          >
            {t('Load latest version')}
          </button>
        </div>
      )}

      {readOnly && (
        <div className="share-banner warning" role="status">
          <Icon name="alert" size={14}/>
          <span>{readOnlyMessage(readOnly)}</span>
        </div>
      )}

      {(loadingVersion || notice) && (
        <div className="share-banner" role={notice ? 'alert' : 'status'}>
          {loadingVersion ? (
            <>
              <span className="spinner" aria-hidden="true"/>
              <span>{t('Opening earlier version…')}</span>
            </>
          ) : (
            <>
              <Icon name="info" size={14}/>
              <span>{notice}</span>
              <button type="button" className="icon-button" aria-label={t('Close')} onClick={() => setNotice('')}>
                <Icon name="close" size={14}/>
              </button>
            </>
          )}
        </div>
      )}

      <div className="share-body">
        <main className="share-pdf-pane">
          <Suspense fallback={<div className="review-loading"><p role="status">{t('Opening the PDF…')}</p></div>}>
            <PdfView
              ref={pdfRef}
              url={`snapshot:${viewingSnapshotId}`}
              pdfKey={viewingSnapshotId}
              data={activePdfBytes}
              useWasm={false}
              wasmUrl={wasmUrl}
              railTools={SHARE_RAIL_TOOLS}
              readOnly={!canCommentOnCurrentPdf}
              notes={visiblePdfNotes}
              active={selectedId}
              region={region}
              setRegion={setRegion}
              outline={outline}
              section={section}
              onOutline={setOutline}
              onSection={setSection}
              onCreate={handlePdfCreate}
              onSelect={note => setSelectedId(note.id)}
              onDeselect={() => setSelectedId('')}
              noteActions={noteActions}
            />
          </Suspense>
        </main>

        {!narrow && sidebarOpen && (
          <aside className="share-sidebar" aria-label={t('Your comments')}>
            {commentsPanelNode}
          </aside>
        )}
      </div>

      <CommentsDrawer open={narrow && drawerOpen} label={t('Your comments')} onClose={() => setDrawerOpen(false)}>
        {commentsPanelNode}
      </CommentsDrawer>

      <NameDialog
        open={nameDialogMode !== null}
        mode={nameDialogMode ?? 'join'}
        initialName={nameDialogMode === 'rename' ? (participant?.displayName ?? '') : loadPreferredName()}
        busy={nameBusy}
        error={nameError}
        onSubmit={handleNameSubmit}
        onClose={() => {
          takePendingJoin()?.done(new Error(''));
          setNameDialogMode(null);
          setNameError('');
        }}
      />
    </div>
  );
}
