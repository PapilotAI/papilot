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
  deleteComment,
  diagnoseNotFound,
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
import { CommentsPanel, type CommentsLoadState } from './comments-panel.tsx';
import { CommentsDrawer, NameDialog } from './dialogs.tsx';
import { ShareStateScreen, SharedWithPapilotLink, type ShareScreenState } from './state-screen.tsx';
import {
  addComment,
  clearOutbox,
  clearParticipant,
  deleteIntent,
  editIntent,
  hasUnsavedStorage,
  isLocalStorageAvailable,
  isUnsaved,
  keepMine,
  loadOutbox,
  loadParticipant,
  loadPreferredName,
  markCreateSent,
  mergeServerAndOutbox,
  nextRequest,
  outboxConflicts,
  outboxKeyPrefix,
  outboxStorageKey,
  participantStorageKey,
  retryEntry,
  saveParticipant,
  settleConflict,
  settleFailed,
  settleSaved,
  type CommentConflict,
  type Outbox,
  type OutboxEntry,
  type OutboxRequest,
  type StoredParticipant,
  type ViewerComment,
  updateStoredEntry,
} from './storage.ts';
import { useShareTheme } from './theme.ts';
import { clearHashToken, readTokenFromHash, setHashToken } from './token.ts';

const PdfView = lazy(() => import('../pdf-view.tsx').then(module => ({ default: module.PdfView })));

const SHARE_RAIL_TOOLS: readonly PdfTool[] = ['note', 'region', 'point', 'delete', 'select', 'hand'];
const NARROW_QUERY = '(max-width: 900px)';
const FIRST_RETRY_MS = 2000;

interface PendingDraftCreate {
  snapshotId: string;
  page: number;
  rect: Rect;
  rects: Rect[];
  quote: string;
  body: string;
  kind?: MarkKind;
}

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
  const storageAvailable = useMemo(() => isLocalStorageAvailable(), []);

  const [token, setToken] = useState<string | null>(() => readTokenFromHash(window.location.hash));
  const [screen, setScreen] = useState<ShareScreenState>(() => (readTokenFromHash(window.location.hash) ? { kind: 'loading' } : { kind: 'missing_token' }));
  const [reloadTick, setReloadTick] = useState(0);

  // Every token change or reload starts a new generation; async work from an
  // earlier generation is dropped when it completes.
  const generationRef = useRef(0);

  const [share, setShare] = useState<ShareGuestView | null>(null);
  const shareRef = useRef<ShareGuestView | null>(null);
  const [participant, setParticipant] = useState<StoredParticipant | null>(null);
  const participantRef = useRef<StoredParticipant | null>(null);
  const [serverComments, setServerComments] = useState<ShareGuestComment[]>([]);
  const serverCommentsRef = useRef<ShareGuestComment[]>([]);
  const [commentsLoad, setCommentsLoad] = useState<CommentsLoadState>('ready');
  const commentsLoadRef = useRef<CommentsLoadState>('ready');
  const [outbox, setOutbox] = useState<Outbox>({});
  const outboxRef = useRef<Outbox>({});

  const [notice, setNotice] = useState('');
  const [staleSnapshot, setStaleSnapshot] = useState(false);
  const [offline, setOffline] = useState(() => typeof navigator !== 'undefined' && navigator.onLine === false);
  const [flushing, setFlushing] = useState(false);
  const [storageFailed, setStorageFailed] = useState(false);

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
  const pendingCreateRef = useRef<PendingDraftCreate | null>(null);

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
  const putParticipant = useCallback((next: StoredParticipant | null) => {
    participantRef.current = next;
    setParticipant(next);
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
  const putOutbox = useCallback((next: Outbox) => {
    outboxRef.current = next;
    setOutbox(next);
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
   * Applies a transition to one comment's stored entry and mirrors the result.
   * Returns false, changing nothing, once the generation has moved on.
   */
  const applyEntry = useCallback((generation: number, clientId: string, transition: (entry: OutboxEntry | undefined) => OutboxEntry | null) => {
    const currentShare = shareRef.current;
    const currentParticipant = participantRef.current;
    if (generation !== generationRef.current || !currentShare || !currentParticipant) return false;
    const next = updateStoredEntry(currentShare.shareId, currentParticipant.participantId, clientId, transition);
    const copy = { ...outboxRef.current };
    if (next) copy[clientId] = next;
    else delete copy[clientId];
    putOutbox(copy);
    setStorageFailed(hasUnsavedStorage());
    return true;
  }, [putOutbox]);

  /** Leaves the paper for a full-page screen and drops every request still in flight for it. */
  const endShare = useCallback((next: ShareScreenState) => {
    generationRef.current += 1;
    clearRetryTimer();
    flushGenerationRef.current = null;
    setFlushing(false);
    setScreen(next);
    putShare(null);
    setActivePdfBytes(null);
  }, [clearRetryTimer, putShare]);

  // Stored participants and outboxes are kept: after a link is replaced the
  // reviewer continues from the new link with the same identity and drafts.
  const handleTerminalError = useCallback((code: ShareApiErrorCode) => {
    endShare(code === 'revoked' || code === 'expired' ? { kind: code } : { kind: 'invalid' });
  }, [endShare]);

  const forgetParticipant = useCallback((shareId: string, participantId: string) => {
    clearParticipant(shareId);
    clearOutbox(shareId, participantId);
    putParticipant(null);
    putOutbox({});
    putServerComments(() => []);
    putCommentsLoad('ready');
  }, [putCommentsLoad, putOutbox, putParticipant, putServerComments]);

  /**
   * Handles not_found on a participant request. Returns 'resource' when only the
   * comment is missing, 'unknown' when the cause could not be checked, and
   * 'handled' when the link or participant is gone (or the generation moved on).
   */
  const resolveNotFound = useCallback(async (generation: number, linkToken: string, shareId: string, participant: StoredParticipant) => {
    let cause: Awaited<ReturnType<typeof diagnoseNotFound>>;
    try {
      cause = await diagnoseNotFound(linkToken, participant.participantToken);
    } catch (error) {
      if (generation !== generationRef.current) return 'handled';
      if (error instanceof ShareApiError && isTerminalAccessError(error.code)) {
        handleTerminalError(error.code);
        return 'handled';
      }
      return 'unknown';
    }
    if (generation !== generationRef.current) return 'handled';
    if (cause === 'link') handleTerminalError('not_found');
    else if (cause === 'participant') forgetParticipant(shareId, participant.participantId);
    else return 'resource';
    return 'handled';
  }, [forgetParticipant, handleTerminalError]);

  const loadCommentsOnce = useCallback(async (generation: number) => {
    const currentToken = tokenRef.current;
    const currentShare = shareRef.current;
    const currentParticipant = participantRef.current;
    if (generation !== generationRef.current || !currentToken || !currentShare || !currentParticipant) return;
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
    } catch (error) {
      if (generation !== generationRef.current) return;
      if (error instanceof ShareApiError && (error.code === 'revoked' || error.code === 'expired')) {
        handleTerminalError(error.code);
        return;
      }
      if (error instanceof ShareApiError && error.code === 'not_found'
        && await resolveNotFound(generation, currentToken, currentShare.shareId, currentParticipant) === 'handled') return;
      if (generation === generationRef.current) putCommentsLoad('error');
    } finally {
      listLoadsRef.current.delete(answers);
    }
  }, [handleTerminalError, putCommentsLoad, putServerComments, resolveNotFound]);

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

  // Sends one request at a time, each derived from a comment's outbox entry, and
  // reconciles the entry with the answer. Only the sender tab sends; another tab
  // sends just the entries storage refused, which no other tab can see. Exits as
  // soon as the generation changes or an answer can no longer be applied, so a
  // request is never sent again for a paper that has gone.
  const flush = useCallback(async () => {
    const generation = generationRef.current;
    const currentToken = tokenRef.current;
    const currentShare = shareRef.current;
    if (flushGenerationRef.current === generation || !currentToken || !currentShare || !participantRef.current) return;
    const sendable = (entry: OutboxEntry) => Boolean(nextRequest(entry)) && (senderRef.current
      || isUnsaved(outboxStorageKey(currentShare.shareId, participantRef.current?.participantId ?? '', entry.clientId)));
    if (!Object.values(outboxRef.current).some(sendable)) return;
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
        const currentParticipant = participantRef.current;
        if (!current() || !currentParticipant) return;
        const entry = Object.values(outboxRef.current).find(sendable);
        if (!entry) break;
        const request = nextRequest(entry) as OutboxRequest;
        const { clientId } = entry;
        if (request.op === 'create' && !entry.createSent && !applyEntry(generation, clientId, markCreateSent)) return;

        try {
          const saved = await sendRequest(currentToken, currentParticipant.participantToken, clientId, request);
          if (!current()) return;
          setOffline(false);
          backoffMsRef.current = FIRST_RETRY_MS;
          recordServerComment(clientId, saved);
          if (!applyEntry(generation, clientId, latest => (saved ? settleSaved(latest, saved) : null))) return;
        } catch (error) {
          if (!current()) return;
          if (!(error instanceof ShareApiError)) {
            if (!applyEntry(generation, clientId, latest => settleFailed(latest, request, { error: t('Could not save'), paused: false, rejected: false }))) return;
            scheduleRetry = true;
            break;
          }
          if (error.code === 'revoked' || error.code === 'expired') {
            handleTerminalError(error.code);
            return;
          }
          let gone = error.code === 'deleted';
          if (error.code === 'not_found') {
            const cause = await resolveNotFound(generation, currentToken, currentShare.shareId, currentParticipant);
            if (cause === 'handled' || !current()) return;
            // Only the comment is missing (removed on the server), which is as final as a tombstone.
            gone = cause === 'resource';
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
          // A not_found whose cause could not be checked (offline) is retried like any network failure.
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

    if (scheduleRetry && current() && Object.values(outboxRef.current).some(sendable)) {
      const delay = backoffMsRef.current;
      backoffMsRef.current = Math.min(30_000, backoffMsRef.current * 2);
      retryTimerRef.current = window.setTimeout(() => {
        retryTimerRef.current = undefined;
        void flush();
      }, delay);
    }
  }, [applyEntry, clearRetryTimer, handleTerminalError, putShare, recordServerComment, resolveNotFound]);

  // The sender role: with Web Locks exactly one tab per share and reviewer holds
  // it, and when that tab closes or leaves the paper the next tab takes over
  // and sends whatever is still pending in storage. Without Web Locks every tab
  // sends; settlement re-reads storage and ignores late answers, so the outcome
  // is the same with more requests.
  const senderKey = share && participant ? `${share.shareId}:${participant.participantId}` : '';
  useEffect(() => {
    if (!senderKey) return;
    const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
    if (!locks?.request) {
      senderRef.current = true;
      void flush();
      return () => {
        senderRef.current = false;
      };
    }
    const controller = new AbortController();
    locks.request(`${SHARE_STORAGE_PREFIX}sender:${senderKey}`, { signal: controller.signal }, () => new Promise<void>(release => {
      if (controller.signal.aborted) return release();
      controller.signal.addEventListener('abort', () => release(), { once: true });
      senderRef.current = true;
      void flush();
    })).catch(() => {
      // Aborted before the lock was granted.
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
      const currentShare = shareRef.current;
      if (!currentShare) return;
      const currentParticipant = participantRef.current;
      if (!currentParticipant) {
        const joined = event.key === null || event.key === participantStorageKey(currentShare.shareId) ? loadParticipant(currentShare.shareId) : null;
        if (!joined) return;
        putParticipant(joined);
        putOutbox(loadOutbox(currentShare.shareId, joined.participantId));
        void loadComments();
        return;
      }
      if (event.key !== null && !event.key.startsWith(outboxKeyPrefix(currentShare.shareId, currentParticipant.participantId))) return;
      putOutbox(loadOutbox(currentShare.shareId, currentParticipant.participantId));
      void loadComments();
      void flush();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [flush, loadComments, putOutbox, putParticipant]);

  // Load the share for the current token. A new token or reload resets all
  // reviewer state first, so nothing from the previous paper can show.
  useEffect(() => {
    const generation = ++generationRef.current;
    clearRetryTimer();
    flushGenerationRef.current = null;
    setFlushing(false);
    putShare(null);
    putParticipant(null);
    putServerComments(() => []);
    putCommentsLoad('ready');
    putOutbox({});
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
    pendingCreateRef.current = null;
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

      const storedParticipant = loadParticipant(view.shareId);
      putShare(view);
      putParticipant(storedParticipant);
      putOutbox(storedParticipant ? loadOutbox(view.shareId, storedParticipant.participantId) : {});
      if (storedParticipant) void loadComments();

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
  }, [token, reloadTick, clearRetryTimer, endShare, handleTerminalError, loadComments, putCommentsLoad, putOutbox, putParticipant, putServerComments, putShare]);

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
  const canCommentOnCurrentPdf = Boolean(share?.acceptingComments && !viewingEarlier);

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
    applyEntry(generationRef.current, clientId, () => addComment(clientId, payload));
    setSelectedId(clientId);
    void flush();
  }, [applyEntry, flush]);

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
    const draft: PendingDraftCreate = {
      snapshotId: options?.key || currentShare.snapshot.snapshotId,
      page,
      rect,
      rects,
      quote,
      body: comment,
      kind: options?.kind,
    };
    if (!participantRef.current) {
      pendingCreateRef.current = draft;
      setNameError('');
      setNameDialogMode('join');
      return;
    }
    saveNewComment(draft);
  }, [saveNewComment]);

  const handleEditComment = useCallback((comment: ViewerComment, nextBody: string) => {
    if (bodyTooLong(nextBody)) throw new Error(bodyLengthMessage());
    const body = normalizeBody(nextBody);
    const serverRevision = serverCommentsRef.current.find(item => item.clientId === comment.clientId)?.revision ?? comment.revision;
    applyEntry(generationRef.current, comment.clientId, entry => editIntent(entry, comment.clientId, body, serverRevision));
    void flush();
  }, [applyEntry, flush]);

  const handleDeleteComment = useCallback((comment: ViewerComment) => {
    const serverRevision = serverCommentsRef.current.find(item => item.clientId === comment.clientId)?.revision ?? comment.revision;
    applyEntry(generationRef.current, comment.clientId, entry => deleteIntent(entry, comment.clientId, serverRevision));
    setSelectedId(current => (current === comment.clientId ? '' : current));
    void flush();
  }, [applyEntry, flush]);

  const handleNameSubmit = useCallback(async (displayName: string) => {
    const generation = generationRef.current;
    const currentToken = tokenRef.current;
    const currentShare = shareRef.current;
    if (!currentToken || !currentShare) return;
    setNameBusy(true);
    setNameError('');
    try {
      if (nameDialogMode === 'rename' && participantRef.current) {
        const updated = await renameParticipant(currentToken, participantRef.current.participantToken, displayName);
        if (generation !== generationRef.current || !participantRef.current) return;
        const nextParticipant: StoredParticipant = { ...participantRef.current, displayName: updated.displayName };
        putParticipant(nextParticipant);
        saveParticipant(currentShare.shareId, nextParticipant);
        setStorageFailed(hasUnsavedStorage());
        setNameDialogMode(null);
        return;
      }
      // Another tab may have joined meanwhile; reuse its participant so both tabs edit the same comments.
      let nextParticipant = loadParticipant(currentShare.shareId);
      if (!nextParticipant) {
        const created = await createParticipant(currentToken, displayName);
        if (generation !== generationRef.current) return;
        nextParticipant = loadParticipant(currentShare.shareId) ?? {
          participantId: created.participantId,
          participantToken: created.participantToken,
          displayName: created.displayName,
        };
        saveParticipant(currentShare.shareId, nextParticipant);
        setStorageFailed(hasUnsavedStorage());
      }
      putParticipant(nextParticipant);
      putOutbox(loadOutbox(currentShare.shareId, nextParticipant.participantId));
      setNameDialogMode(null);
      void loadComments();
      const pending = pendingCreateRef.current;
      pendingCreateRef.current = null;
      if (pending) saveNewComment(pending);
      else void flush();
    } catch (error) {
      if (generation !== generationRef.current) return;
      if (error instanceof ShareApiError) {
        const renaming = participantRef.current;
        if (error.code === 'not_found' && renaming
          && await resolveNotFound(generation, currentToken, currentShare.shareId, renaming) === 'handled') {
          setNameDialogMode(null);
          return;
        }
        if (isTerminalAccessError(error.code)) {
          setNameDialogMode(null);
          handleTerminalError(error.code);
          return;
        }
        if (error.code === 'closed') putShare(shareRef.current ? { ...shareRef.current, acceptingComments: false } : null);
        setNameError(friendlyWriteError(error));
      } else {
        setNameError(t('Could not save'));
      }
    } finally {
      if (generation === generationRef.current) setNameBusy(false);
    }
  }, [saveNewComment, flush, handleTerminalError, loadComments, nameDialogMode, putOutbox, putParticipant, putShare, resolveNotFound]);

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
    const ids = clientId ? [clientId] : Object.keys(outboxRef.current);
    for (const id of ids) applyEntry(generationRef.current, id, retryEntry);
    void flush();
  }, [applyEntry, flush]);

  const handleReapplyConflict = useCallback((conflict: CommentConflict) => {
    applyEntry(generationRef.current, conflict.clientId, keepMine);
    void flush();
  }, [applyEntry, flush]);

  const handleKeepServerConflict = useCallback((clientId: string) => {
    applyEntry(generationRef.current, clientId, () => null);
  }, [applyEntry]);

  const noteActions = useMemo<PdfNoteActions | undefined>(() => {
    if (!canCommentOnCurrentPdf) return undefined;
    return {
      // Returning true keeps Enter saving edits in place on existing PDF note popovers.
      has: () => true,
      toggle: () => {},
      remove: async (note: Annotation) => {
        const match = allComments.find(item => item.clientId === note.id);
        if (match) handleDeleteComment(match);
      },
      restore: async (note: Annotation) => {
        const currentShare = shareRef.current;
        if (!currentShare?.snapshot || !currentShare.acceptingComments) return;
        if (!participantRef.current) return;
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
      onEditing: () => {},
      onBusy: () => {},
      disabled: false,
      saveLabel: t('Save comment'),
    };
  }, [allComments, canCommentOnCurrentPdf, saveNewComment, handleDeleteComment, handleEditComment]);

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
  const failedCount = entries.filter(entry => Boolean(entry.error)).length;
  const conflictCount = Object.keys(conflicts).length;
  const pendingCount = entries.length - conflictCount;
  const showSyncStatus = flushing || pendingCount > 0 || failedCount > 0 || conflictCount > 0 || offline;
  const totalCommentsCount = currentVersionComments.length + earlierVersionComments.length;

  const commentsPanelNode = (
    <CommentsPanel
      currentComments={currentVersionComments}
      earlierComments={earlierVersionComments}
      activeId={selectedId}
      viewingSnapshotId={viewingSnapshotId}
      latestSnapshotId={latestSnapshotId}
      acceptingComments={share.acceptingComments}
      participantName={participant?.displayName ?? null}
      conflicts={conflicts}
      loadState={commentsLoad}
      onReload={() => void loadComments()}
      showClose={narrow || sidebarOpen}
      onSelectCurrent={handleSelectCurrent}
      onSelectEarlier={handleSelectEarlier}
      onEdit={handleEditComment}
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

      {(!storageAvailable || storageFailed) && (
        <div className="share-banner" role="status">
          <Icon name="info" size={14}/>
          <span>{t('Browser storage is unavailable. You can comment in this session, but you will not be able to edit comments later.')}</span>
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
        storageAvailable={storageAvailable}
        busy={nameBusy}
        error={nameError}
        onSubmit={handleNameSubmit}
        onClose={() => {
          pendingCreateRef.current = null;
          setNameDialogMode(null);
          setNameError('');
        }}
      />
    </div>
  );
}
