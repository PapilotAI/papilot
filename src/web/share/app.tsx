import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SHARE_STORAGE_PREFIX, type ShareGuestComment, type ShareGuestView } from '../../share-contract.ts';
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
  keepMine,
  loadPreferredName,
  markCreateSent,
  mergeServerAndOutbox,
  nextRequest,
  outboxConflicts,
  outboxKeyPrefix,
  participantStorageKey,
  retryEntry,
  settleConflict,
  settleFailed,
  settleSaved,
  type CommentConflict,
  type Outbox,
  type OutboxEntry,
  type OutboxRequest,
  type StoredParticipant,
  type ViewerComment,
} from './storage.ts';
import { useShareTheme } from './theme.ts';
import { clearHashToken, readTokenFromHash, setHashToken } from './token.ts';

const PdfView = lazy(() => import('../pdf-view.tsx').then(module => ({ default: module.PdfView })));

const SHARE_RAIL_TOOLS: readonly PdfTool[] = ['note', 'region', 'point', 'delete', 'select', 'hand'];
const NARROW_QUERY = '(max-width: 900px)';
const FIRST_RETRY_MS = 2000;

type ReviewerStatus = 'unchecked' | 'known' | 'unknown';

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
function applyServerComment(list: ShareGuestComment[], clientId: string, comment: ShareGuestComment | null): ShareGuestComment[] {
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

  // Every token change or reload starts a new generation; async work from an
  // earlier generation is dropped when it completes.
  const generationRef = useRef(0);

  const [share, setShare] = useState<ShareGuestView | null>(null);
  const shareRef = useRef<ShareGuestView | null>(null);
  // The open share's reviewer and outbox; React state mirrors it for rendering.
  const storeRef = useRef<ShareStore | null>(null);
  const [participant, setParticipant] = useState<StoredParticipant | null>(null);
  const [serverComments, setServerComments] = useState<ShareGuestComment[]>([]);
  const serverCommentsRef = useRef<ShareGuestComment[]>([]);
  const [commentsLoad, setCommentsLoad] = useState<CommentsLoadState>('ready');
  const commentsLoadRef = useRef<CommentsLoadState>('ready');
  const [outbox, setOutbox] = useState<Outbox>({});
  const [readOnly, setReadOnly] = useState(false);
  // Whether the server has confirmed the reviewer in this generation (a comment
  // list loaded, or they joined or renamed). Saves wait until it has: with the
  // link working, a 404 for a save reads as "that comment is gone", which is only
  // true for a reviewer the server knows. 'unknown' (not expected: the link works
  // but the reviewer does not) waits for the reviewer to retry.
  const [reviewerStatus, setReviewerStatus] = useState<ReviewerStatus>('unchecked');
  const reviewerStatusRef = useRef<ReviewerStatus>('unchecked');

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
  const [nameError, setNameError] = useState('');
  const pendingJoinRef = useRef<PendingJoin | null>(null);
  // Whether a note card on the PDF is being written, and the revision of each comment when it began.
  const [pdfEditing, setPdfEditing] = useState(false);
  const pdfEditBaseRef = useRef(new Map<string, { revision: number; body: string }>());
  // Edits in progress in the comments panel, kept for the share so closing the panel loses none.
  const commentEditsRef = useRef(new Map<string, CommentEdit>());

  const pdfRef = useRef<PdfHandle>(null);
  const pendingRevealRef = useRef<{ snapshotId: string; page: number; rect: Rect } | null>(null);
  const flushGenerationRef = useRef<number | null>(null);
  // One tab per share and reviewer sends the outbox (see the sender effect); the others watch storage.
  const senderRef = useRef(false);
  // The comment list load in flight; a load asked for meanwhile runs once it finishes.
  const commentsLoadingRef = useRef<{ generation: number; again: boolean } | null>(null);
  // Server answers received while a comment list is loading, applied on top of that list.
  const listLoadsRef = useRef(new Set<Map<string, ShareGuestComment | null>>());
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
    setParticipant(next?.participant ?? null);
    setOutbox(next?.outbox ?? {});
    setReadOnly(Boolean(next?.readOnly));
  }, []);
  const putReviewerStatus = useCallback((next: ReviewerStatus) => {
    reviewerStatusRef.current = next;
    setReviewerStatus(next);
  }, []);
  const putServerComments = useCallback((update: (current: ShareGuestComment[]) => ShareGuestComment[]) => {
    const next = update(serverCommentsRef.current);
    serverCommentsRef.current = next;
    setServerComments(next);
  }, []);
  const recordServerComment = useCallback((clientId: string, comment: ShareGuestComment | null) => {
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
   * Applies a transition to one comment's outbox entry and mirrors the result.
   * Returns false, changing nothing, once the generation has moved on or when
   * storage refused the write, which leaves the store read-only.
   */
  const applyEntry = useCallback((generation: number, clientId: string, transition: (entry: OutboxEntry | undefined) => OutboxEntry | null) => {
    const store = storeRef.current;
    if (generation !== generationRef.current || !store) return false;
    const applied = store.apply(clientId, transition);
    syncStore();
    return applied;
  }, [syncStore]);

  /** Applies a reviewer's change. Throws when storage refused it, so a composer keeps the text and says why. */
  const applyChange = useCallback((clientId: string, transition: (entry: OutboxEntry | undefined) => OutboxEntry | null) => {
    if (!applyEntry(generationRef.current, clientId, transition) && storeRef.current?.readOnly) throw new Error(t('Could not save'));
  }, [applyEntry]);

  const takePendingJoin = useCallback(() => {
    const pending = pendingJoinRef.current;
    pendingJoinRef.current = null;
    return pending;
  }, []);

  /** Leaves the paper for a full-page screen, drops every request still in flight for it and stops sending. */
  const endShare = useCallback((next: ShareScreenState) => {
    generationRef.current += 1;
    clearRetryTimer();
    flushGenerationRef.current = null;
    setFlushing(false);
    setScreen(next);
    putShare(null);
    syncStore(null);
    putReviewerStatus('unchecked');
    takePendingJoin()?.done(new Error(''));
    setActivePdfBytes(null);
  }, [clearRetryTimer, putReviewerStatus, putShare, syncStore, takePendingJoin]);

  // Stored participants and outboxes are kept: after a link is replaced the
  // reviewer continues from the new link with the same identity and drafts.
  const handleTerminalError = useCallback((code: ShareApiErrorCode) => {
    endShare(code === 'revoked' || code === 'expired' ? { kind: code } : { kind: 'invalid' });
  }, [endShare]);

  /**
   * After a 404 on a request that also carried the participant token, asks once
   * whether the link still works. Returns true if it does. Otherwise it shows the
   * link's state, keeping the reviewer and every outbox entry for a later valid
   * link, and returns false; it also returns false, changing nothing, once the
   * generation has moved on. A failed check is thrown: it is no verdict.
   */
  const linkStillValid = useCallback(async (generation: number, linkToken: string) => {
    const verdict = await checkLink(linkToken);
    if (generation !== generationRef.current) return false;
    if (verdict === 'valid') return true;
    handleTerminalError(verdict);
    return false;
  }, [handleTerminalError]);

  // The sender tab sends one request at a time, each derived from a comment's
  // outbox entry, and reconciles the entry with the answer. Exits as soon as the
  // generation changes or an answer can no longer be stored, so a request is
  // never sent again for a paper that has gone or from a read-only tab.
  const flush = useCallback(async () => {
    const generation = generationRef.current;
    const currentToken = tokenRef.current;
    const store = storeRef.current;
    if (flushGenerationRef.current === generation || !currentToken || !shareRef.current || !store?.participant || store.readOnly || reviewerStatusRef.current !== 'known') return;
    const sendable = (entry: OutboxEntry) => senderRef.current && Boolean(nextRequest(entry));
    if (!Object.values(store.outbox).some(sendable)) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setOffline(true);
      return;
    }

    flushGenerationRef.current = generation;
    setFlushing(true);
    clearRetryTimer();
    let scheduleRetry = false;
    const current = () => generation === generationRef.current;

    try {
      for (;;) {
        const currentParticipant = store.participant;
        if (!current() || !currentParticipant || store.readOnly || reviewerStatusRef.current !== 'known') return;
        // Storage, not this tab's copy, says what to send: another tab may have changed or removed the entry
        // before its storage event reached this one.
        store.reload();
        syncStore();
        const entry = Object.values(store.outbox).find(sendable);
        if (!entry) break;
        const request = nextRequest(entry) as OutboxRequest;
        const { clientId } = entry;
        if (request.op === 'create' && !entry.createSent) {
          if (!applyEntry(generation, clientId, markCreateSent)) return;
          if (!store.outbox[clientId]) continue;
        }

        try {
          const saved = await sendRequest(currentToken, currentParticipant.participantToken, clientId, request);
          if (!current()) return;
          setOffline(false);
          backoffMsRef.current = FIRST_RETRY_MS;
          recordServerComment(clientId, saved);
          if (!applyEntry(generation, clientId, latest => (saved ? settleSaved(latest, saved) : null))) return;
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
              gone = true;
            } catch (checkError) {
              if (!current()) return;
              if (checkError instanceof ShareApiError && isRetryableError(checkError)) error = checkError;
            }
          }
          if (gone) {
            // Tombstones are terminal: whatever the reviewer intended, the comment is gone.
            recordServerComment(clientId, null);
            if (!applyEntry(generation, clientId, () => null)) return;
            if (request.op !== 'delete') setNotice(t('This comment was already deleted.'));
            continue;
          }
          if (error.code === 'revision_conflict' && error.current) {
            const serverCurrent = error.current;
            recordServerComment(clientId, serverCurrent);
            if (!applyEntry(generation, clientId, latest => settleConflict(latest, serverCurrent))) return;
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
      if (flushGenerationRef.current === generation) {
        flushGenerationRef.current = null;
        setFlushing(false);
      }
    }

    if (scheduleRetry && current() && Object.values(store.outbox).some(sendable)) {
      const delay = backoffMsRef.current;
      backoffMsRef.current = Math.min(30_000, backoffMsRef.current * 2);
      retryTimerRef.current = window.setTimeout(() => {
        retryTimerRef.current = undefined;
        void flush();
      }, delay);
    }
  }, [applyEntry, clearRetryTimer, handleTerminalError, linkStillValid, putShare, recordServerComment, syncStore]);

  const loadCommentsOnce = useCallback(async (generation: number) => {
    const currentToken = tokenRef.current;
    const currentParticipant = storeRef.current?.participant;
    if (generation !== generationRef.current || !currentToken || !currentParticipant) return;
    if (commentsLoadRef.current !== 'ready' || serverCommentsRef.current.length === 0) putCommentsLoad('loading');
    const answers = new Map<string, ShareGuestComment | null>();
    listLoadsRef.current.add(answers);
    try {
      const comments = await listAllComments(currentToken, currentParticipant.participantToken);
      if (generation !== generationRef.current) return;
      let next = comments;
      for (const [clientId, comment] of answers) next = applyServerComment(next, clientId, comment);
      putServerComments(() => next);
      putCommentsLoad('ready');
      if (reviewerStatusRef.current !== 'known') {
        putReviewerStatus('known');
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
          putReviewerStatus('unknown');
        } catch {
          // The check failed (offline): show the load error with its retry.
        }
      }
      if (generation === generationRef.current) putCommentsLoad('error');
    } finally {
      listLoadsRef.current.delete(answers);
    }
  }, [flush, handleTerminalError, linkStillValid, putCommentsLoad, putReviewerStatus, putServerComments]);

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

  // The sender role for the stored outbox: with Web Locks exactly one tab per
  // share and reviewer holds it, and when that tab closes, leaves the paper or
  // turns read-only the next tab takes over and sends whatever is still
  // pending in storage. Without Web Locks, or when the lock request fails, every
  // tab sends; settlement re-reads storage and ignores late answers, so the
  // outcome is the same with more requests.
  const senderKey = share && participant && !readOnly ? `${share.shareId}:${participant.participantId}` : '';
  useEffect(() => {
    if (!senderKey) return;
    const send = () => {
      senderRef.current = true;
      void flush();
    };
    const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
    if (!locks?.request) {
      send();
      return () => {
        senderRef.current = false;
      };
    }
    const controller = new AbortController();
    locks.request(`${SHARE_STORAGE_PREFIX}sender:${senderKey}`, { signal: controller.signal }, () => new Promise<void>(release => {
      if (controller.signal.aborted) return release();
      controller.signal.addEventListener('abort', () => release(), { once: true });
      send();
    })).catch(() => {
      // Only this tab giving up the lock means another tab sends; any other failure falls back to sending here.
      if (!controller.signal.aborted) send();
    });
    return () => {
      senderRef.current = false;
      controller.abort();
    };
  }, [senderKey, flush]);

  // Retry saves and a failed comment load as soon as the browser is back online.
  useEffect(() => {
    const onOnline = () => {
      setOffline(false);
      backoffMsRef.current = FIRST_RETRY_MS;
      if (!shareRef.current) return;
      if (commentsLoadRef.current === 'error') void loadComments();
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

  // Other tabs on the same share write their own entries; pick them up, and the
  // comments they confirmed, so every tab shows the same review. The sender
  // also sends what other tabs asked for.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      const store = storeRef.current;
      if (!store || !shareRef.current) return;
      const known = store.participant;
      if (known) {
        if (event.key !== null && !event.key.startsWith(outboxKeyPrefix(store.shareId, known.participantId))) return;
        store.reload();
        syncStore();
        void flush();
        void loadComments();
        return;
      }
      if (event.key !== null && event.key !== participantStorageKey(store.shareId)) return;
      store.reload();
      if (!store.participant) return;
      syncStore();
      void loadComments();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [flush, loadComments, syncStore]);

  // Load the share for the current token. A new token or reload resets all
  // reviewer state first, so nothing from the previous paper can show.
  useEffect(() => {
    const generation = ++generationRef.current;
    commentEditsRef.current = new Map();
    clearRetryTimer();
    flushGenerationRef.current = null;
    setFlushing(false);
    putShare(null);
    syncStore(null);
    putReviewerStatus('unchecked');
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
    setNameBusy(false);
    setNameError('');
    takePendingJoin()?.done(new Error(''));
    pendingRevealRef.current = null;
    if (!token) {
      setScreen({ kind: 'missing_token' });
      return;
    }

    const controller = new AbortController();
    const current = () => generation === generationRef.current;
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

      const store = new ShareStore(view.shareId);
      putShare(view);
      syncStore(store);
      // Saves start once the list confirms the reviewer.
      if (store.participant) void loadComments();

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
  }, [token, reloadTick, clearRetryTimer, endShare, handleTerminalError, loadComments, putCommentsLoad, putReviewerStatus, putServerComments, putShare, syncStore, takePendingJoin]);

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
  const canCommentOnCurrentPdf = commentsOpenHere && !readOnly;

  const allComments = useMemo(() => mergeServerAndOutbox(serverComments, outbox), [serverComments, outbox]);
  const conflicts = useMemo(() => outboxConflicts(outbox), [outbox]);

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
    applyChange(clientId, () => addComment(clientId, payload));
    setSelectedId(clientId);
    void flush();
  }, [applyChange, flush]);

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
    if (storeRef.current?.readOnly) throw new Error(t('Could not save'));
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

  /**
   * `baseRevision` and `startBody`: the comment's revision and text when the reviewer began editing it.
   * While the comment still shows that text, the edit builds on its current revision, which includes the
   * reviewer's own saves that landed meanwhile. Once it shows other text, the edit builds on the revision
   * it began from (1 for a comment whose create was unconfirmed), so the newer version meets a conflict.
   */
  const handleEditComment = useCallback((comment: ViewerComment, nextBody: string, baseRevision = comment.revision, startBody = comment.body) => {
    if (bodyTooLong(nextBody)) throw new Error(bodyLengthMessage());
    const body = normalizeBody(nextBody);
    const current = allCommentsRef.current.find(item => item.clientId === comment.clientId) ?? comment;
    const base = current.body === startBody ? current.revision : (baseRevision || 1);
    applyChange(comment.clientId, entry => editIntent(entry, comment.clientId, body, base));
    void flush();
  }, [applyChange, flush]);

  /** Returns false when storage refused it: the comment stays and the read-only notice explains why. */
  const handleDeleteComment = useCallback((comment: ViewerComment) => {
    const serverRevision = serverCommentsRef.current.find(item => item.clientId === comment.clientId)?.revision ?? comment.revision;
    if (!applyEntry(generationRef.current, comment.clientId, entry => deleteIntent(entry, comment.clientId, serverRevision))) return false;
    setSelectedId(current => (current === comment.clientId ? '' : current));
    void flush();
    return true;
  }, [applyEntry, flush]);

  const handleNameSubmit = useCallback(async (displayName: string) => {
    const generation = generationRef.current;
    const currentToken = tokenRef.current;
    const store = storeRef.current;
    if (!currentToken || !store) return;
    const current = () => generation === generationRef.current;
    const renaming = nameDialogMode === 'rename' ? store.participant : null;
    // Storage refused a write: the reviewer's name is not changed, and a waiting comment goes back to its composer.
    const refused = () => {
      syncStore();
      const pending = takePendingJoin();
      if (!pending) return setNameError(storageFullMessage());
      setNameDialogMode(null);
      pending.done(new Error(storageFullMessage()));
    };
    if (store.readOnly) return refused();
    setNameBusy(true);
    setNameError('');
    try {
      if (renaming) {
        const updated = await renameParticipant(currentToken, renaming.participantToken, displayName);
        if (!current() || !store.participant) return;
        if (!store.setParticipant({ ...store.participant, displayName: updated.displayName })) return refused();
        syncStore();
        setNameDialogMode(null);
        if (reviewerStatusRef.current !== 'known') {
          putReviewerStatus('known');
          void flush();
        }
        return;
      }
      // Another tab may have joined meanwhile; reuse its participant so both tabs edit the same comments.
      store.reload();
      if (!store.participant) {
        const created = await createParticipant(currentToken, displayName);
        if (!current()) return;
        store.reload();
        if (!store.participant) {
          if (!store.setParticipant({ participantId: created.participantId, participantToken: created.participantToken, displayName: created.displayName })) return refused();
          putReviewerStatus('known');
        }
      }
      syncStore();
      setNameDialogMode(null);
      void loadComments();
      const pending = takePendingJoin();
      if (!pending) {
        void flush();
        return;
      }
      try {
        saveNewComment(pending.draft);
        pending.done();
      } catch (error) {
        pending.done(error instanceof Error ? error : new Error(String(error)));
      }
    } catch (error) {
      if (!current()) return;
      if (!(error instanceof ShareApiError)) {
        setNameError(t('Could not save'));
        return;
      }
      let failure = error;
      if (error.code === 'not_found' && renaming) {
        try {
          if (!await linkStillValid(generation, currentToken)) return;
          putReviewerStatus('unknown');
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
      if (current()) setNameBusy(false);
    }
  }, [saveNewComment, flush, handleTerminalError, linkStillValid, loadComments, nameDialogMode, putCommentsLoad, putReviewerStatus, putShare, syncStore, takePendingJoin]);

  const openSnapshot = useCallback(async (snapshotId: string, reveal?: { page: number; rect: Rect }) => {
    const generation = generationRef.current;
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
      if (generation !== generationRef.current) return;
      pdfCacheRef.current.set(snapshotId, bytes);
      setViewingSnapshotId(snapshotId);
      setActivePdfBytes(bytes);
    } catch (error) {
      if (generation !== generationRef.current) return;
      pendingRevealRef.current = null;
      if (error instanceof ShareApiError && isTerminalAccessError(error.code)) {
        handleTerminalError(error.code);
        return;
      }
      setNotice(loadErrorMessage(error));
    } finally {
      if (generation === generationRef.current) setLoadingVersion(false);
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
    const ids = clientId ? [clientId] : Object.keys(storeRef.current?.outbox ?? {});
    for (const id of ids) applyEntry(generationRef.current, id, retryEntry);
    // Sending starts once a comment list shows the server knows the reviewer.
    if (reviewerStatusRef.current === 'known') void flush();
    else void loadComments();
  }, [applyEntry, flush, loadComments]);

  const handleReapplyConflict = useCallback((conflict: CommentConflict) => {
    applyEntry(generationRef.current, conflict.clientId, keepMine);
    void flush();
  }, [applyEntry, flush]);

  const handleKeepServerConflict = useCallback((clientId: string) => {
    applyEntry(generationRef.current, clientId, () => null);
  }, [applyEntry]);

  const allCommentsRef = useRef(allComments);
  allCommentsRef.current = allComments;
  // Stable, so a note card reports only when its editing starts or ends.
  const handlePdfEditing = useCallback((editing: boolean) => {
    if (editing) pdfEditBaseRef.current = new Map(allCommentsRef.current.map(comment => [comment.clientId, { revision: comment.revision, body: comment.body }]));
    setPdfEditing(editing);
  }, []);

  // A read-only tab keeps the note card being written, so its text stays visible after a refused save.
  const noteActions = useMemo<PdfNoteActions | undefined>(() => {
    if (!commentsOpenHere || (readOnly && !pdfEditing)) return undefined;
    return {
      // Returning true keeps Enter saving edits in place on existing PDF note popovers.
      has: () => true,
      toggle: () => {},
      remove: async (note: Annotation) => {
        const match = allComments.find(item => item.clientId === note.id);
        if (match && !handleDeleteComment(match) && storeRef.current?.readOnly) throw new Error(t('Could not save'));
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
        const began = pdfEditBaseRef.current.get(note.id);
        if (match) handleEditComment(match, nextComment, began?.revision ?? match.revision, began?.body ?? match.body);
      },
      onEditing: handlePdfEditing,
      onBusy: () => {},
      disabled: false,
      saveLabel: t('Save comment'),
    };
  }, [allComments, commentsOpenHere, pdfEditing, readOnly, saveNewComment, handleDeleteComment, handleEditComment, handlePdfEditing]);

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

  const entries = Object.values(outbox);
  const conflictCount = Object.keys(conflicts).length;
  const pendingCount = entries.length - conflictCount;
  // Saves that wait for a comment list to confirm the reviewer count as failed once that list failed.
  const reviewerBlocked = reviewerStatus === 'unknown' || (reviewerStatus === 'unchecked' && commentsLoad === 'error');
  const failedCount = entries.filter(entry => Boolean(entry.error)).length + (reviewerBlocked ? pendingCount : 0);
  // A read-only tab sends and retries nothing; its notice says what to do instead.
  const showSyncStatus = !readOnly && (flushing || pendingCount > 0 || failedCount > 0 || conflictCount > 0 || offline);
  const totalCommentsCount = currentVersionComments.length + earlierVersionComments.length;

  const commentsPanelNode = (
    <CommentsPanel
      currentComments={currentVersionComments}
      earlierComments={earlierVersionComments}
      activeId={selectedId}
      viewingSnapshotId={viewingSnapshotId}
      latestSnapshotId={latestSnapshotId}
      acceptingComments={share.acceptingComments}
      readOnly={readOnly}
      participantName={participant?.displayName ?? null}
      conflicts={conflicts}
      loadState={commentsLoad}
      onReload={() => void loadComments()}
      showClose={narrow || sidebarOpen}
      onSelectCurrent={handleSelectCurrent}
      onSelectEarlier={handleSelectEarlier}
      onEdit={handleEditComment}
      edits={commentEditsRef.current}
      onDelete={handleDeleteComment}
      onRetry={handleRetryComment}
      onReapplyConflict={handleReapplyConflict}
      onKeepServerConflict={handleKeepServerConflict}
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
              className={'share-sync-pill' + (conflictCount > 0 || failedCount > 0 ? ' warning' : '')}
              role="status"
            >
              {conflictCount > 0 ? (
                <>
                  <Icon name="alert" size={14}/>
                  <span>{tn(conflictCount, '{n} conflict to resolve', '{n} conflicts to resolve')}</span>
                </>
              ) : offline && pendingCount > 0 ? (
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
            {(conflictCount > 0 || failedCount > 0) && <span className="share-alert-dot" aria-hidden="true"/>}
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
          <span>{storageFullMessage()}</span>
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
