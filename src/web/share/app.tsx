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
  loadPreferredName,
  markCreateSent,
  mergeServerAndOutbox,
  nextRequest,
  outboxKeyPrefix,
  participantStorageKey,
  retryEntry,
  settleConflict,
  settleFailed,
  settleSaved,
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
// How long a tab handing editing over waits for its join or rename to settle before it lets the next editor in.
const PARTICIPANT_SETTLE_MS = 3000;
// How long "Use here" waits for the editor tab to hand editing over before it takes the lock (a frozen tab cannot answer).
const TAKEOVER_MS = 5000;

type ReviewerStatus = 'unchecked' | 'known' | 'unknown';
// What the server said about a reviewer; it says nothing about any other reviewer.
type ReviewerCheck = { participantId: string; status: 'known' | 'unknown' };
const reviewerStatusOf = (check: ReviewerCheck | null, participant: StoredParticipant | null | undefined): ReviewerStatus =>
  participant && check?.participantId === participant.participantId ? check.status : 'unchecked';
// Whether this tab is the share's editor: the one tab per share in this browser that changes the
// reviewer's comments. 'waiting' tabs show them read-only and become the editor when it closes.
type EditorRole = 'pending' | 'editor' | 'waiting';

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

// A join or rename in flight. A tab handing editing over still stores its answer while `storable`.
type ParticipantRequest = { storable: boolean; settled: Promise<void> };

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

  // Every token change or reload opens the paper again; PDF loads from an earlier opening are dropped.
  const paperRef = useRef(0);
  // Opening the paper, and every change of this tab's editor role or of the reviewer it shows, starts a new
  // generation; reviewer and comment work from an earlier generation is dropped when it completes.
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
  // Storage refused a write: read-only until the page reloads.
  const [readOnly, setReadOnly] = useState(false);
  const [editorRole, setEditorRole] = useState<EditorRole>('pending');
  const editorRoleRef = useRef<EditorRole>('pending');
  // Asks for the editor role from another tab ("Use here"); set while this tab waits for it.
  const takeOverRef = useRef<(() => void) | null>(null);
  // Whether the server has confirmed the stored reviewer in this generation (a
  // comment list loaded for them, or they joined or renamed). Saves wait until it
  // has: with the link working, a 404 for a save reads as "that comment is gone",
  // which is only true for a reviewer the server knows. 'unknown' (not expected:
  // the link works but the reviewer does not) waits for the reviewer to retry.
  const [reviewerCheck, setReviewerCheck] = useState<ReviewerCheck | null>(null);
  const reviewerCheckRef = useRef<ReviewerCheck | null>(null);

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
  const participantRequestRef = useRef<ParticipantRequest | null>(null);
  const [nameError, setNameError] = useState('');
  const pendingJoinRef = useRef<PendingJoin | null>(null);
  // Whether a note card on the PDF is being written.
  const [pdfEditing, setPdfEditing] = useState(false);
  // Edits in progress in the comments panel, kept for the share so closing the panel loses none. A fresh
  // start clears them and remounts the panel (`editsKey`).
  const commentEditsRef = useRef(new Map<string, CommentEdit>());
  const [editsKey, setEditsKey] = useState(0);

  const pdfRef = useRef<PdfHandle>(null);
  const pendingRevealRef = useRef<{ snapshotId: string; page: number; rect: Rect } | null>(null);
  // The send loop running now, if any; cleared when the paper or the editor role changes.
  const flushRunRef = useRef<object | null>(null);
  // The comment list load in flight; a load asked for meanwhile runs once it finishes.
  const commentsLoadingRef = useRef<{ generation: number; participantId: string; again: boolean } | null>(null);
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
  const putReviewerCheck = useCallback((next: ReviewerCheck | null) => {
    reviewerCheckRef.current = next;
    setReviewerCheck(next);
  }, []);
  const reviewerKnown = useCallback((participant: StoredParticipant | null | undefined) =>
    reviewerStatusOf(reviewerCheckRef.current, participant) === 'known', []);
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
    if (!applyEntry(generationRef.current, clientId, transition) && !storeRef.current?.editing) throw new Error(t('Could not save'));
  }, [applyEntry]);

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
    putReviewerCheck(null);
    takePendingJoin()?.done(new Error(''));
    setActivePdfBytes(null);
  }, [clearRetryTimer, putReviewerCheck, putShare, syncStore, takePendingJoin]);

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

  // The editor tab sends one request at a time, each derived from a comment's
  // outbox entry, and reconciles the entry with the answer. Exits as soon as the
  // generation changes, the tab stops being the editor or an answer can no
  // longer be stored, so a request is never sent again for a paper that has gone
  // or from a read-only tab, and a late answer there changes nothing.
  const flush = useCallback(async () => {
    const generation = generationRef.current;
    const currentToken = tokenRef.current;
    const store = storeRef.current;
    if (flushRunRef.current || !currentToken || !shareRef.current || !store?.participant || !store.editing || !reviewerKnown(store.participant)) return;
    const sendable = (entry: OutboxEntry) => Boolean(nextRequest(entry));
    if (!Object.values(store.outbox).some(sendable)) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setOffline(true);
      return;
    }

    const run = {};
    flushRunRef.current = run;
    setFlushing(true);
    clearRetryTimer();
    let scheduleRetry = false;
    const current = () => generation === generationRef.current;

    try {
      for (;;) {
        const currentParticipant = store.participant;
        if (!current() || !currentParticipant || !store.editing || !reviewerKnown(currentParticipant)) return;
        const entry = Object.values(store.outbox).find(sendable);
        if (!entry) break;
        const request = nextRequest(entry) as OutboxRequest;
        const { clientId } = entry;
        if (request.op === 'create' && !entry.createSent) {
          if (!applyEntry(generation, clientId, markCreateSent)) return;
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
              if (!current()) return;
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
            // The newer revision is the reviewer's own earlier save: rebase and send again.
            const serverCurrent = error.current;
            recordServerComment(clientId, serverCurrent);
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

    if (scheduleRetry && current() && Object.values(store.outbox).some(sendable)) {
      const delay = backoffMsRef.current;
      backoffMsRef.current = Math.min(30_000, backoffMsRef.current * 2);
      retryTimerRef.current = window.setTimeout(() => {
        retryTimerRef.current = undefined;
        void flush();
      }, delay);
    }
  }, [applyEntry, clearRetryTimer, handleTerminalError, linkStillValid, putShare, recordServerComment, reviewerKnown]);

  const loadCommentsOnce = useCallback(async (generation: number) => {
    const currentToken = tokenRef.current;
    const currentParticipant = storeRef.current?.participant;
    if (generation !== generationRef.current || !currentToken || !currentParticipant) return;
    if (commentsLoadRef.current !== 'ready' || serverCommentsRef.current.length === 0) putCommentsLoad('loading');
    const answers = new Map<string, ShareGuestComment | null>();
    listLoadsRef.current.add(answers);
    try {
      const comments = await listAllComments(currentToken, currentParticipant.participantToken);
      // A list for a reviewer this tab no longer shows is dropped; whatever changed the reviewer loads theirs.
      if (generation !== generationRef.current || storeRef.current?.participant?.participantId !== currentParticipant.participantId) return;
      let next = comments;
      for (const [clientId, comment] of answers) next = applyServerComment(next, clientId, comment);
      putServerComments(() => next);
      putCommentsLoad('ready');
      if (!reviewerKnown(currentParticipant)) {
        putReviewerCheck({ participantId: currentParticipant.participantId, status: 'known' });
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
          putReviewerCheck({ participantId: currentParticipant.participantId, status: 'unknown' });
        } catch {
          // The check failed (offline): show the load error with its retry.
        }
      }
      if (generation === generationRef.current) putCommentsLoad('error');
    } finally {
      listLoadsRef.current.delete(answers);
    }
  }, [flush, handleTerminalError, linkStillValid, putCommentsLoad, putReviewerCheck, putServerComments, reviewerKnown]);

  // Loads run one at a time, so an older list can never replace a newer one;
  // requests made during a load collapse into one more load after it. With
  // `reuse`, a load already running for this generation and reviewer is enough:
  // nothing changed since it started.
  const loadComments = useCallback(async (reuse = false) => {
    const generation = generationRef.current;
    const participantId = storeRef.current?.participant?.participantId ?? '';
    const running = commentsLoadingRef.current;
    if (running?.generation === generation && running.participantId === participantId) {
      if (!reuse) running.again = true;
      return;
    }
    const load = { generation, participantId, again: true };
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

  /**
   * Starts this tab's view of the reviewer afresh, as opening the share does, without loading the PDF again:
   * work in flight is dropped, the reviewer and outbox are read from storage, and the comment list, the
   * reviewer's confirmation and kept edits are cleared until the list loads again.
   */
  const startFresh = useCallback(() => {
    generationRef.current += 1;
    clearRetryTimer();
    flushRunRef.current = null;
    setFlushing(false);
    commentEditsRef.current = new Map();
    setEditsKey(key => key + 1);
    putReviewerCheck(null);
    putServerComments(() => []);
    putCommentsLoad('ready');
    syncStore();
    // Saves start once the list confirms the reviewer.
    if (storeRef.current?.participant) void loadComments(true);
  }, [clearRetryTimer, loadComments, putCommentsLoad, putReviewerCheck, putServerComments, syncStore]);

  /**
   * Makes this tab the share's editor or takes the role away. A tab that becomes the editor starts afresh
   * from storage and the server, sends, and is the only tab that writes the reviewer and outbox. A tab that
   * stops editing stops at once: it drops what it was sending, ignores late answers and follows storage.
   */
  const putEditorRole = useCallback((next: EditorRole) => {
    const previous = editorRoleRef.current;
    if (previous === next) return;
    editorRoleRef.current = next;
    setEditorRole(next);
    const store = storeRef.current;
    if (next === 'editor') {
      store?.startEditing();
      backoffMsRef.current = FIRST_RETRY_MS;
      startFresh();
      return;
    }
    if (previous !== 'editor') {
      // A tab that opens as a waiting tab shows what the editor stores.
      if (next === 'waiting') startFresh();
      return;
    }
    store?.stopEditing();
    generationRef.current += 1;
    clearRetryTimer();
    flushRunRef.current = null;
    setFlushing(false);
    syncStore();
    // The name dialog's request no longer belongs to it.
    nameRequestRef.current = null;
    setNameBusy(false);
    if (next === 'waiting') {
      // Another tab took over: a new comment waiting for the reviewer's name goes back to its composer.
      setNameDialogMode(null);
      takePendingJoin()?.done(new Error(t('Could not save')));
    }
  }, [clearRetryTimer, startFresh, syncStore, takePendingJoin]);
  const putEditorRoleRef = useRef(putEditorRole);
  putEditorRoleRef.current = putEditorRole;

  /** Waits, at most PARTICIPANT_SETTLE_MS, for this tab's join or rename to settle and store its answer; a later answer is not stored. */
  const settleParticipantRequest = useCallback(async () => {
    const request = participantRequestRef.current;
    if (request) {
      let timer: number | undefined;
      await Promise.race([request.settled, new Promise<void>(resolve => { timer = window.setTimeout(resolve, PARTICIPANT_SETTLE_MS); })]);
      window.clearTimeout(timer);
    }
    if (participantRequestRef.current) participantRequestRef.current.storable = false;
  }, []);
  const settleParticipantRequestRef = useRef(settleParticipantRequest);
  settleParticipantRequestRef.current = settleParticipantRequest;

  // One tab per share in this browser is the editor: it holds this Web Lock for
  // as long as it shows the share and can write storage. Other tabs wait in the
  // lock's queue, so the next one becomes the editor when it closes.
  //
  // "Use here" asks the editor on the share's BroadcastChannel to hand editing
  // over, and this tab keeps waiting in the queue. The editor stops editing at
  // once, lets a join or rename in flight settle and store its answer, then
  // releases the lock and waits in line again, so the next editor loads storage
  // only after the old one's last write. A tab granted the lock just after
  // another tab asked passes it on once, so the tab that asked gets it, and the
  // latest "Use here" wins. An editor that does not answer (a frozen tab) loses
  // the lock to a steal after TAKEOVER_MS; without BroadcastChannel "Use here"
  // steals at once. Without Web Locks, or when the browser refuses the lock, the
  // tab acts as the only one.
  const editorShareId = share && !readOnly ? share.shareId : '';
  useEffect(() => {
    if (!editorShareId) return;
    const putRole = (next: EditorRole) => putEditorRoleRef.current(next);
    const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
    if (!locks?.request) {
      putRole('editor');
      return () => putRole('pending');
    }
    const name = `${SHARE_STORAGE_PREFIX}editor:${editorShareId}`;
    const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(name) : null;
    let disposed = false;
    let queued: AbortController | null = null;
    // This tab's request that holds the lock, if any, and whether it is handing editing over.
    let held: { release: () => void } | null = null;
    let handingOver = false;
    // While this tab asks for editing: the timer that steals the lock if the editor does not hand it over.
    let takeover: number | undefined;
    // When another tab last asked for editing; this tab passes a lock it is granted soon after on to it.
    let askedElsewhereAt = -Infinity;
    const request = (options: LockOptions) => {
      const ticket = { granted: false, release: () => {} };
      locks.request(name, options, lock => {
        if (!lock || disposed) return undefined;
        if (takeover === undefined && !options.steal && performance.now() - askedElsewhereAt < TAKEOVER_MS) {
          askedElsewhereAt = -Infinity;
          return undefined;
        }
        window.clearTimeout(takeover);
        takeover = undefined;
        ticket.granted = true;
        held = ticket;
        putRole('editor');
        return new Promise<void>(resolve => { ticket.release = resolve; });
      }).then(() => {
        // Not granted (`ifAvailable` found another tab holding it, or it was passed on) or handed over: wait in line.
        if (!disposed) wait();
      }, () => {
        if (disposed || options.signal?.aborted) return;
        if (ticket.granted) {
          // Stolen by a tab this one did not answer in time (it may have begun handing over meanwhile):
          // read-only from now on, back in line.
          if (held === ticket) held = null;
          if (participantRequestRef.current) participantRequestRef.current.storable = false;
          ticket.release();
          wait();
        } else if (!held) {
          putRole('editor');
        }
      });
    };
    const wait = () => {
      putRole('waiting');
      queued = new AbortController();
      request({ signal: queued.signal });
    };
    const handOver = async () => {
      const ticket = held;
      if (!ticket || handingOver) return;
      handingOver = true;
      putRole('waiting');
      await settleParticipantRequestRef.current();
      handingOver = false;
      if (held !== ticket || disposed) return;
      held = null;
      ticket.release();
    };
    if (channel) {
      channel.onmessage = event => {
        if ((event.data as { type?: unknown } | null)?.type !== 'release') return;
        if (held) {
          void handOver();
          return;
        }
        window.clearTimeout(takeover);
        takeover = undefined;
        askedElsewhereAt = performance.now();
      };
    }
    takeOverRef.current = () => {
      if (held || takeover !== undefined) return;
      const steal = () => {
        takeover = undefined;
        if (held || disposed) return;
        queued?.abort();
        queued = null;
        request({ steal: true });
      };
      if (!channel) return steal();
      channel.postMessage({ type: 'release' });
      takeover = window.setTimeout(steal, TAKEOVER_MS);
    };
    request({ ifAvailable: true });
    return () => {
      disposed = true;
      takeOverRef.current = null;
      window.clearTimeout(takeover);
      queued?.abort();
      if (participantRequestRef.current) participantRequestRef.current.storable = false;
      held?.release();
      putRole('pending');
      channel?.close();
    };
  }, [editorShareId]);

  // Retry saves and reload the comments, which may have changed meanwhile, as soon as the browser is back online.
  useEffect(() => {
    const onOnline = () => {
      setOffline(false);
      backoffMsRef.current = FIRST_RETRY_MS;
      if (!shareRef.current) return;
      if (storeRef.current?.participant) void loadComments();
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

  // A tab that is not the editor follows what the editor stores, and the
  // comments it confirmed, so every tab shows the same review. When the stored
  // reviewer changes, it starts afresh, so it never shows one reviewer's name
  // with another's comments.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      const store = storeRef.current;
      if (!store || !shareRef.current || store.editing) return;
      const reviewer = store.participant?.participantId;
      const outboxPrefix = reviewer ? outboxKeyPrefix(store.shareId, reviewer) : null;
      if (event.key !== null && event.key !== participantStorageKey(store.shareId) && !(outboxPrefix && event.key.startsWith(outboxPrefix))) return;
      store.reload();
      if (store.participant?.participantId !== reviewer) return startFresh();
      syncStore();
      if (store.participant) void loadComments();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [loadComments, startFresh, syncStore]);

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
    putReviewerCheck(null);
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

      const store = new ShareStore(view.shareId);
      putShare(view);
      syncStore(store);
      // Taking an editor role loads the comment list; a read-only tab takes none.
      if (store.readOnly && store.participant) void loadComments(true);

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
  }, [token, reloadTick, clearRetryTimer, endShare, handleTerminalError, loadComments, putCommentsLoad, putReviewerCheck, putServerComments, putShare, syncStore, takePendingJoin]);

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
  // Only the editor tab, with storage that accepts writes, changes comments; other tabs show them read-only.
  const canWrite = editorRole === 'editor' && !readOnly;
  const canCommentOnCurrentPdf = commentsOpenHere && canWrite;

  const allComments = useMemo(() => mergeServerAndOutbox(serverComments, outbox), [serverComments, outbox]);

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
    if (!storeRef.current?.editing) throw new Error(t('Could not save'));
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

  /** The reviewer's latest save wins: it is sent on the latest revision this tab knows, and a 409 rebases it. */
  const handleEditComment = useCallback((comment: ViewerComment, nextBody: string) => {
    if (bodyTooLong(nextBody)) throw new Error(bodyLengthMessage());
    const body = normalizeBody(nextBody);
    const serverRevision = serverCommentsRef.current.find(item => item.clientId === comment.clientId)?.revision ?? comment.revision;
    applyChange(comment.clientId, entry => editIntent(entry, comment.clientId, body, serverRevision));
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
    const paper = paperRef.current;
    const currentToken = tokenRef.current;
    const store = storeRef.current;
    if (!currentToken || !store) return;
    // Answers that arrive after this tab stopped being the editor change nothing here, except as `stored` says.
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
    const request = {};
    nameRequestRef.current = request;
    let settle = () => {};
    const participantRequest: ParticipantRequest = { storable: true, settled: new Promise<void>(resolve => { settle = resolve; }) };
    participantRequestRef.current = participantRequest;
    // The server's answer after this tab began handing editing over: it is stored before the next editor loads
    // storage, so both tabs show it; the tab then follows the reviewer it stored.
    const storeWhileHandingOver = (participant: StoredParticipant) => {
      if (!participantRequest.storable || paper !== paperRef.current || storeRef.current !== store) return;
      const before = store.participant?.participantId;
      if (store.setParticipant(participant, true) && store.participant?.participantId !== before) startFresh();
      else syncStore();
    };
    setNameBusy(true);
    setNameError('');
    try {
      if (renaming) {
        const updated = await renameParticipant(currentToken, renaming.participantToken, displayName);
        const renamed = { ...renaming, displayName: updated.displayName };
        if (!current()) return storeWhileHandingOver(renamed);
        if (!store.setParticipant(renamed)) return refused();
        syncStore();
        setNameDialogMode(null);
        if (!reviewerKnown(renamed)) {
          putReviewerCheck({ participantId: renamed.participantId, status: 'known' });
          void flush();
        }
        return;
      }
      if (!store.participant) {
        const created = await createParticipant(currentToken, displayName);
        const participant = { participantId: created.participantId, participantToken: created.participantToken, displayName: created.displayName };
        if (!current()) return storeWhileHandingOver(participant);
        if (!store.setParticipant(participant)) return refused();
        putReviewerCheck({ participantId: participant.participantId, status: 'known' });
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
          if (!await linkStillValid(generation, currentToken) || !current()) return;
          putReviewerCheck({ participantId: renaming.participantId, status: 'unknown' });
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
      settle();
      if (participantRequestRef.current === participantRequest) participantRequestRef.current = null;
      if (nameRequestRef.current === request) {
        nameRequestRef.current = null;
        setNameBusy(false);
      }
    }
  }, [saveNewComment, flush, handleTerminalError, linkStillValid, loadComments, nameDialogMode, putCommentsLoad, putReviewerCheck, putShare, reviewerKnown, startFresh, syncStore, takePendingJoin]);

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
    const ids = clientId ? [clientId] : Object.keys(storeRef.current?.outbox ?? {});
    for (const id of ids) applyEntry(generationRef.current, id, retryEntry);
    // Sending starts once a comment list shows the server knows the reviewer.
    if (reviewerKnown(storeRef.current?.participant)) void flush();
    else void loadComments();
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
        if (match && !handleDeleteComment(match) && !storeRef.current?.editing) throw new Error(t('Could not save'));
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

  const entries = Object.values(outbox);
  const pendingCount = entries.length;
  const reviewerStatus = reviewerStatusOf(reviewerCheck, participant);
  // Saves that wait for a comment list to confirm the reviewer count as failed once that list failed.
  const reviewerBlocked = reviewerStatus === 'unknown' || (reviewerStatus === 'unchecked' && commentsLoad === 'error');
  // A read-only tab sends and retries nothing; its notice says what to do instead.
  const failedCount = canWrite ? entries.filter(entry => Boolean(entry.error)).length + (reviewerBlocked ? pendingCount : 0) : 0;
  const showSyncStatus = canWrite && (flushing || pendingCount > 0 || failedCount > 0 || offline);
  const totalCommentsCount = currentVersionComments.length + earlierVersionComments.length;

  const commentsPanelNode = (
    <CommentsPanel
      key={editsKey}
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

      {readOnly ? (
        <div className="share-banner warning" role="status">
          <Icon name="alert" size={14}/>
          <span>{storageFullMessage()}</span>
        </div>
      ) : editorRole === 'waiting' && (
        <div className="share-banner" role="status">
          <Icon name="info" size={14}/>
          <span>{t('Your comments are open in another tab.')}</span>
          <button type="button" className="button secondary compact" onClick={() => takeOverRef.current?.()}>
            {t('Use here')}
          </button>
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
