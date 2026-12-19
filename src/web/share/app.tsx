import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ShareGuestComment,
  ShareGuestCommentCreate,
  ShareGuestView,
} from '../../share-contract.ts';
import type { Annotation, MarkKind } from '../../shared.ts';
import { Icon } from '../icons.tsx';
import { t, tn, useLanguage } from '../i18n.ts';
import type { OutlineItem, PdfHandle, PdfTool, Rect } from '../pdf-view.tsx';
import type { PdfNoteActions } from '../pdf-suggestion.tsx';
import {
  ShareApiError,
  createParticipant,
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
  commentToAnnotation,
  newClientId,
  normalizeBody,
  normalizeQuote,
  normalizeRect,
  normalizeRects,
  toShareKind,
} from './comment-model.ts';
import { CommentsPanel } from './comments-panel.tsx';
import { NameDialog } from './dialogs.tsx';
import { ShareStateScreen, SharedWithPapilotLink, type ShareScreenState } from './state-screen.tsx';
import {
  clearParticipant,
  enqueueCreate,
  enqueueDelete,
  enqueueEdit,
  isLocalStorageAvailable,
  loadParticipant,
  loadPreferredName,
  loadQueue,
  markQueuedOpFailed,
  mergeServerAndQueuedComments,
  removeQueuedOp,
  retryQueuedOps,
  saveParticipant,
  saveQueue,
  type CommentConflict,
  type CommentQueue,
  type StoredParticipant,
  type ViewerComment,
} from './storage.ts';
import { useShareTheme } from './theme.ts';
import { clearHashToken, readTokenFromHash, setHashToken } from './token.ts';

const PdfView = lazy(() => import('../pdf-view.tsx').then(module => ({ default: module.PdfView })));

const SHARE_RAIL_TOOLS: readonly PdfTool[] = ['note', 'region', 'point', 'delete', 'select', 'hand'];

interface PendingDraftCreate {
  snapshotId: string;
  page: number;
  rect: Rect;
  rects: Rect[];
  quote: string;
  body: string;
  kind?: MarkKind;
}

function isOutsideDialog(event: PointerEvent, dialog: HTMLDialogElement): boolean {
  const rect = dialog.getBoundingClientRect();
  return event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom;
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
      return error.message || t('Could not save');
  }
}

export function ShareApp() {
  useLanguage();
  const theme = useShareTheme();
  const storageAvailable = useMemo(() => isLocalStorageAvailable(), []);

  const [token, setToken] = useState<string | null>(() => readTokenFromHash(window.location.hash));
  const [screen, setScreen] = useState<ShareScreenState>(() => (readTokenFromHash(window.location.hash) ? { kind: 'loading' } : { kind: 'missing_token' }));
  const [reloadTick, setReloadTick] = useState(0);

  const [share, setShare] = useState<ShareGuestView | null>(null);
  const [participant, setParticipant] = useState<StoredParticipant | null>(null);
  const participantRef = useRef<StoredParticipant | null>(null);
  participantRef.current = participant;

  const [serverComments, setServerComments] = useState<ShareGuestComment[]>([]);
  const serverCommentsRef = useRef<ShareGuestComment[]>([]);
  serverCommentsRef.current = serverComments;

  const [queue, setQueue] = useState<CommentQueue>({});
  const queueRef = useRef<CommentQueue>({});
  queueRef.current = queue;

  const [conflicts, setConflicts] = useState<Record<string, CommentConflict>>({});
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

  const [narrow, setNarrow] = useState(() => typeof window !== 'undefined' && window.matchMedia('(max-width: 900px)').matches);
  const [sidebarOpen, setSidebarOpen] = useState(() => typeof window === 'undefined' || !window.matchMedia('(max-width: 900px)').matches);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const drawerRef = useRef<HTMLDialogElement>(null);

  const [nameDialogMode, setNameDialogMode] = useState<'join' | 'rename' | null>(null);
  const [nameBusy, setNameBusy] = useState(false);
  const [nameError, setNameError] = useState('');
  const pendingCreateRef = useRef<PendingDraftCreate | null>(null);

  const pdfRef = useRef<PdfHandle>(null);
  const pendingRevealRef = useRef<{ snapshotId: string; page: number; rect: Rect } | null>(null);
  const flushRunningRef = useRef(false);
  const retryTimerRef = useRef<number | undefined>(undefined);
  const backoffMsRef = useRef(2000);
  const shareRef = useRef<ShareGuestView | null>(null);
  shareRef.current = share;
  const tokenRef = useRef<string | null>(token);
  tokenRef.current = token;

  const wasmUrl = useMemo(() => {
    if (typeof window === 'undefined') return undefined;
    return new URL(`${import.meta.env.BASE_URL}pdf-wasm/`, window.location.origin).href;
  }, []);

  // Track responsive breakpoint for docked sidebar vs modal mobile drawer.
  useEffect(() => {
    const media = window.matchMedia('(max-width: 900px)');
    const sync = () => {
      setNarrow(media.matches);
      if (!media.matches) setDrawerOpen(false);
    };
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);

  // Sync mobile comments drawer with native <dialog>.showModal().
  useEffect(() => {
    const dialog = drawerRef.current;
    if (!dialog) return;
    if (narrow && drawerOpen && !dialog.open) {
      dialog.showModal();
    } else if ((!narrow || !drawerOpen) && dialog.open) {
      dialog.close();
    }
  }, [narrow, drawerOpen]);

  // Safari fallback for mobile drawer light-dismiss.
  useEffect(() => {
    const dialog = drawerRef.current;
    if (!dialog || 'closedBy' in HTMLDialogElement.prototype) return;
    let pressedOutside = false;
    const onDown = (event: PointerEvent) => { pressedOutside = isOutsideDialog(event, dialog); };
    const onUp = (event: PointerEvent) => {
      if (pressedOutside && isOutsideDialog(event, dialog)) dialog.close();
      pressedOutside = false;
    };
    dialog.addEventListener('pointerdown', onDown);
    dialog.addEventListener('pointerup', onUp);
    return () => {
      dialog.removeEventListener('pointerdown', onDown);
      dialog.removeEventListener('pointerup', onUp);
    };
  }, []);

  // React to URL hash changes (e.g. user pastes a new URL in the address bar).
  useEffect(() => {
    const onHash = () => {
      const next = readTokenFromHash(window.location.hash);
      setToken(next);
      if (!next) {
        setShare(null);
        setActivePdfBytes(null);
        setScreen({ kind: 'missing_token' });
      }
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  // Keep document title unique and descriptive.
  useEffect(() => {
    if (share?.title) {
      document.title = `${share.title} — Papilot`;
    } else {
      document.title = 'Papilot';
    }
  }, [share?.title]);

  const updateQueue = useCallback((updater: (current: CommentQueue) => CommentQueue) => {
    const currentShare = shareRef.current;
    const next = updater(queueRef.current);
    queueRef.current = next;
    setQueue(next);
    if (currentShare) saveQueue(currentShare.shareId, next);
    return next;
  }, []);

  const handleTerminalError = useCallback((error: ShareApiError) => {
    if (error.code === 'revoked') setScreen({ kind: 'revoked' });
    else if (error.code === 'expired') setScreen({ kind: 'expired' });
    else setScreen({ kind: 'invalid' });
    setShare(null);
    setActivePdfBytes(null);
  }, []);

  const flushQueue = useCallback(async () => {
    if (flushRunningRef.current) return;
    const currentToken = tokenRef.current;
    const currentShare = shareRef.current;
    const currentParticipant = participantRef.current;
    if (!currentToken || !currentShare || !currentParticipant) return;

    const runnableIds = () =>
      Object.values(queueRef.current)
        .filter(op => !op.paused)
        .map(op => op.clientId);

    if (runnableIds().length === 0) return;

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setOffline(true);
      return;
    }

    flushRunningRef.current = true;
    setFlushing(true);
    if (retryTimerRef.current !== undefined) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = undefined;
    }

    let shouldScheduleRetry = false;

    try {
      for (;;) {
        const nextId = runnableIds()[0];
        if (!nextId) break;
        const op = queueRef.current[nextId];
        if (!op || op.paused) continue;

        try {
          if (op.op === 'create') {
            const saved = await putCreateComment(
              currentToken,
              currentParticipant.participantToken,
              op.clientId,
              op.payload,
            );
            setOffline(false);
            backoffMsRef.current = 2000;
            setServerComments(current => {
              const filtered = current.filter(item => item.clientId !== saved.clientId);
              const next = [...filtered, saved];
              serverCommentsRef.current = next;
              return next;
            });
            updateQueue(current => {
              const latestOp = current[op.clientId];
              // If the user edited the comment again while the create request was in flight,
              // convert it to a queued edit against the newly confirmed revision.
              if (latestOp?.op === 'create' && latestOp.payload.body !== op.payload.body) {
                return {
                  ...current,
                  [op.clientId]: {
                    op: 'edit',
                    clientId: op.clientId,
                    body: latestOp.payload.body,
                    baseRevision: saved.revision,
                    updatedAt: latestOp.updatedAt,
                    attempts: 0,
                  },
                };
              }
              return removeQueuedOp(current, op.clientId);
            });
          } else if (op.op === 'edit') {
            const saved = await putEditComment(
              currentToken,
              currentParticipant.participantToken,
              op.clientId,
              { body: op.body, baseRevision: op.baseRevision },
            );
            setOffline(false);
            backoffMsRef.current = 2000;
            setServerComments(current => {
              const next = current.map(item => (item.clientId === saved.clientId ? saved : item));
              serverCommentsRef.current = next;
              return next;
            });
            updateQueue(current => {
              const latestOp = current[op.clientId];
              if (latestOp?.op === 'edit' && latestOp.body !== op.body) {
                return {
                  ...current,
                  [op.clientId]: { ...latestOp, baseRevision: saved.revision, attempts: 0 },
                };
              }
              return removeQueuedOp(current, op.clientId);
            });
          } else if (op.op === 'delete') {
            await deleteComment(
              currentToken,
              currentParticipant.participantToken,
              op.clientId,
              op.revision,
            );
            setOffline(false);
            backoffMsRef.current = 2000;
            setServerComments(current => {
              const next = current.filter(item => item.clientId !== op.clientId);
              serverCommentsRef.current = next;
              return next;
            });
            updateQueue(current => removeQueuedOp(current, op.clientId));
          }
        } catch (error) {
          if (!(error instanceof ShareApiError)) {
            shouldScheduleRetry = true;
            updateQueue(current => markQueuedOpFailed(current, op.clientId, t('Could not save'), false));
            break;
          }

          if (isTerminalAccessError(error.code)) {
            handleTerminalError(error);
            return;
          }

          if (error.code === 'closed') {
            setShare(current => (current ? { ...current, acceptingComments: false } : current));
            updateQueue(current => markQueuedOpFailed(current, op.clientId, friendlyWriteError(error), true));
            continue;
          }

          if (error.code === 'stale_snapshot') {
            setStaleSnapshot(true);
            updateQueue(current => markQueuedOpFailed(current, op.clientId, friendlyWriteError(error), true));
            continue;
          }

          if (error.code === 'deleted') {
            setServerComments(current => {
              const next = current.filter(item => item.clientId !== op.clientId);
              serverCommentsRef.current = next;
              return next;
            });
            updateQueue(current => removeQueuedOp(current, op.clientId));
            setConflicts(current => {
              if (!(op.clientId in current)) return current;
              const next = { ...current };
              delete next[op.clientId];
              return next;
            });
            setNotice(t('This comment was already deleted.'));
            continue;
          }

          if (error.code === 'revision_conflict' && error.current) {
            const serverCurrent = error.current;
            setServerComments(current => {
              const exists = current.some(item => item.clientId === serverCurrent.clientId);
              const next = exists
                ? current.map(item => (item.clientId === serverCurrent.clientId ? serverCurrent : item))
                : [...current, serverCurrent];
              serverCommentsRef.current = next;
              return next;
            });
            updateQueue(current => removeQueuedOp(current, op.clientId));
            // If a retried edit already converged to the exact same body on the server
            // (e.g. page reloaded while the response was in flight), accept it silently.
            if (op.op === 'edit' && serverCurrent.body === op.body) {
              continue;
            }
            setConflicts(current => ({
              ...current,
              [op.clientId]: {
                clientId: op.clientId,
                attemptedOp: op.op,
                attemptedBody: op.op === 'create' ? op.payload.body : op.op === 'edit' ? op.body : undefined,
                serverComment: serverCurrent,
              },
            }));
            continue;
          }

          if (isRetryableError(error)) {
            if (error.code === 'network') setOffline(true);
            updateQueue(current => markQueuedOpFailed(current, op.clientId, friendlyWriteError(error), false));
            shouldScheduleRetry = true;
            break;
          }

          // Deterministic client error (quota_exceeded, too_large, invalid_request).
          updateQueue(current => markQueuedOpFailed(current, op.clientId, friendlyWriteError(error), true));
        }
      }
    } finally {
      flushRunningRef.current = false;
      setFlushing(false);
    }

    if (shouldScheduleRetry && Object.values(queueRef.current).some(op => !op.paused)) {
      const delay = backoffMsRef.current;
      backoffMsRef.current = Math.min(30_000, backoffMsRef.current * 2);
      retryTimerRef.current = window.setTimeout(() => {
        retryTimerRef.current = undefined;
        void flushQueue();
      }, delay);
    }
  }, [handleTerminalError, updateQueue]);

  // Listen to online/offline events to retry queued saves immediately on reconnect.
  useEffect(() => {
    const onOnline = () => {
      setOffline(false);
      backoffMsRef.current = 2000;
      void flushQueue();
    };
    const onOffline = () => setOffline(true);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      if (retryTimerRef.current !== undefined) window.clearTimeout(retryTimerRef.current);
    };
  }, [flushQueue]);

  // Initial share & PDF load.
  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    let cancelled = false;
    setScreen({ kind: 'loading' });
    setNotice('');
    setStaleSnapshot(false);

    void (async () => {
      const view = await fetchShareView(token, controller.signal);
      if (cancelled) return;

      if (view.status === 'revoked') {
        setShare(null);
        setScreen({ kind: 'revoked' });
        return;
      }
      if (view.status === 'expired') {
        setShare(null);
        setScreen({ kind: 'expired' });
        return;
      }
      if (!view.snapshot) {
        setShare(null);
        setScreen({ kind: 'not_ready', title: view.title, authorName: view.authorName });
        return;
      }

      const snapshotId = view.snapshot.snapshotId;
      const storedParticipant = loadParticipant(view.shareId);
      const storedQueue = loadQueue(view.shareId);

      // Fetch the latest PDF bytes and (if returning reviewer) their comments in parallel.
      const pdfPromise = pdfCacheRef.current.has(snapshotId)
        ? Promise.resolve(pdfCacheRef.current.get(snapshotId)!)
        : fetchSnapshotPdf(token, snapshotId, controller.signal).then(bytes => {
            pdfCacheRef.current.set(snapshotId, bytes);
            return bytes;
          });

      const commentsPromise: Promise<{ participant: StoredParticipant | null; comments: ShareGuestComment[] }> = storedParticipant
        ? listAllComments(token, storedParticipant.participantToken, controller.signal)
            .then(comments => ({ participant: storedParticipant, comments }))
            .catch(error => {
              if (error instanceof ShareApiError && (error.code === 'revoked' || error.code === 'expired')) throw error;
              if (error instanceof ShareApiError && error.code === 'not_found') {
                // Share itself loaded; participant token is no longer recognized.
                clearParticipant(view.shareId);
                return { participant: null, comments: [] };
              }
              // Offline or transient failure loading comments: keep participant & local queue.
              return { participant: storedParticipant, comments: [] };
            })
        : Promise.resolve({ participant: null, comments: [] });

      const [pdfBytes, commentData] = await Promise.all([pdfPromise, commentsPromise]);
      if (cancelled) return;

      shareRef.current = view;
      setShare(view);
      participantRef.current = commentData.participant;
      setParticipant(commentData.participant);
      serverCommentsRef.current = commentData.comments;
      setServerComments(commentData.comments);
      queueRef.current = storedQueue;
      setQueue(storedQueue);
      setConflicts({});
      setViewingSnapshotId(snapshotId);
      setActivePdfBytes(pdfBytes);
      setSelectedId('');
      setOutline([]);
      setSection(-1);
      setScreen({ kind: 'loading' }); // cleared below via share + activePdfBytes

      if (commentData.participant && Object.keys(storedQueue).length > 0) {
        void flushQueue();
      }
    })().catch(error => {
      if (cancelled || (error instanceof DOMException && error.name === 'AbortError')) return;
      if (error instanceof ShareApiError) {
        if (error.code === 'revoked') { setScreen({ kind: 'revoked' }); return; }
        if (error.code === 'expired') { setScreen({ kind: 'expired' }); return; }
        if (error.code === 'not_found') { setScreen({ kind: 'invalid' }); return; }
        setScreen({ kind: 'error', message: error.message });
        return;
      }
      setScreen({ kind: 'error', message: error instanceof Error ? error.message : t('Could not load this paper') });
    });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [token, reloadTick, flushQueue]);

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

  const allComments = useMemo(
    () => mergeServerAndQueuedComments(serverComments, queue),
    [serverComments, queue],
  );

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

  const enqueueAndFlushCreate = useCallback((draft: PendingDraftCreate) => {
    const clientId = newClientId();
    const payload: ShareGuestCommentCreate = {
      snapshotId: draft.snapshotId,
      kind: toShareKind(draft.kind),
      page: draft.page,
      rect: normalizeRect(draft.rect),
      rects: normalizeRects(draft.rects),
      quote: normalizeQuote(draft.quote),
      body: normalizeBody(draft.body),
    };
    updateQueue(current => enqueueCreate(current, clientId, payload));
    setSelectedId(clientId);
    void flushQueue();
  }, [flushQueue, updateQueue]);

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
    enqueueAndFlushCreate(draft);
  }, [enqueueAndFlushCreate]);

  const handleEditComment = useCallback((comment: ViewerComment, nextBody: string) => {
    const normalized = normalizeBody(nextBody);
    const serverItem = serverCommentsRef.current.find(item => item.clientId === comment.clientId);
    updateQueue(current => enqueueEdit(current, comment.clientId, normalized, serverItem?.revision ?? comment.revision));
    setConflicts(current => {
      if (!(comment.clientId in current)) return current;
      const next = { ...current };
      delete next[comment.clientId];
      return next;
    });
    void flushQueue();
  }, [flushQueue, updateQueue]);

  const handleDeleteComment = useCallback((comment: ViewerComment) => {
    const serverItem = serverCommentsRef.current.find(item => item.clientId === comment.clientId);
    let cancelledLocal = false;
    updateQueue(current => {
      const result = enqueueDelete(current, comment.clientId, serverItem?.revision ?? comment.revision);
      cancelledLocal = result.cancelledLocalCreate;
      return result.queue;
    });
    setConflicts(current => {
      if (!(comment.clientId in current)) return current;
      const next = { ...current };
      delete next[comment.clientId];
      return next;
    });
    if (selectedId === comment.clientId) setSelectedId('');
    if (!cancelledLocal) void flushQueue();
  }, [flushQueue, selectedId, updateQueue]);

  const handleNameSubmit = useCallback(async (displayName: string) => {
    const currentToken = tokenRef.current;
    const currentShare = shareRef.current;
    if (!currentToken || !currentShare) return;
    setNameBusy(true);
    setNameError('');
    try {
      if (nameDialogMode === 'rename' && participantRef.current) {
        const updated = await renameParticipant(currentToken, participantRef.current.participantToken, displayName);
        const nextParticipant: StoredParticipant = {
          ...participantRef.current,
          displayName: updated.displayName,
        };
        participantRef.current = nextParticipant;
        setParticipant(nextParticipant);
        saveParticipant(currentShare.shareId, nextParticipant);
        setNameDialogMode(null);
      } else {
        const created = await createParticipant(currentToken, displayName);
        const nextParticipant: StoredParticipant = {
          participantId: created.participantId,
          participantToken: created.participantToken,
          displayName: created.displayName,
        };
        participantRef.current = nextParticipant;
        setParticipant(nextParticipant);
        saveParticipant(currentShare.shareId, nextParticipant);
        setNameDialogMode(null);
        const pending = pendingCreateRef.current;
        pendingCreateRef.current = null;
        if (pending) enqueueAndFlushCreate(pending);
      }
    } catch (error) {
      if (error instanceof ShareApiError) {
        if (isTerminalAccessError(error.code)) {
          setNameDialogMode(null);
          handleTerminalError(error);
          return;
        }
        if (error.code === 'closed') {
          setShare(current => (current ? { ...current, acceptingComments: false } : current));
          setNameError(friendlyWriteError(error));
          return;
        }
        setNameError(friendlyWriteError(error));
      } else {
        setNameError(error instanceof Error ? error.message : t('Could not save'));
      }
    } finally {
      setNameBusy(false);
    }
  }, [enqueueAndFlushCreate, handleTerminalError, nameDialogMode]);

  const openSnapshot = useCallback(async (snapshotId: string, reveal?: { page: number; rect: Rect }) => {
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
      pdfCacheRef.current.set(snapshotId, bytes);
      setViewingSnapshotId(snapshotId);
      setActivePdfBytes(bytes);
    } catch (error) {
      pendingRevealRef.current = null;
      if (error instanceof ShareApiError && isTerminalAccessError(error.code)) {
        handleTerminalError(error);
        return;
      }
      setNotice(error instanceof Error ? error.message : t('Could not load this paper'));
    } finally {
      setLoadingVersion(false);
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
    backoffMsRef.current = 2000;
    updateQueue(current => retryQueuedOps(current, clientId));
    void flushQueue();
  }, [flushQueue, updateQueue]);

  const handleReapplyConflict = useCallback((conflict: CommentConflict, body?: string) => {
    setConflicts(current => {
      const next = { ...current };
      delete next[conflict.clientId];
      return next;
    });
    if (conflict.attemptedOp === 'delete') {
      updateQueue(current => enqueueDelete(current, conflict.clientId, conflict.serverComment.revision).queue);
    } else {
      const nextBody = normalizeBody(body ?? conflict.attemptedBody ?? '');
      updateQueue(current => enqueueEdit(current, conflict.clientId, nextBody, conflict.serverComment.revision));
    }
    void flushQueue();
  }, [flushQueue, updateQueue]);

  const handleKeepServerConflict = useCallback((clientId: string) => {
    setConflicts(current => {
      const next = { ...current };
      delete next[clientId];
      return next;
    });
  }, []);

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
        enqueueAndFlushCreate({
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
  }, [allComments, canCommentOnCurrentPdf, enqueueAndFlushCreate, handleDeleteComment, handleEditComment]);

  const handleSubmitPastedToken = useCallback((nextToken: string) => {
    setHashToken(nextToken);
    pdfCacheRef.current.clear();
    setToken(nextToken);
    setReloadTick(n => n + 1);
  }, []);

  const handleOpenPasteLink = useCallback(() => {
    clearHashToken();
    setToken(null);
    setShare(null);
    setActivePdfBytes(null);
    setScreen({ kind: 'missing_token' });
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

  const queuedEntries = Object.values(queue);
  const failedCount = queuedEntries.filter(op => Boolean(op.lastError)).length;
  const pendingCount = queuedEntries.length;
  const conflictCount = Object.keys(conflicts).length;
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

      {!storageAvailable && (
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

      <dialog
        ref={drawerRef}
        className="share-comments-drawer"
        closedby="any"
        aria-label={t('Your comments')}
        onClose={() => {
          if (drawerRef.current) drawerRef.current.returnValue = '';
          setDrawerOpen(false);
        }}
      >
        {narrow && drawerOpen && commentsPanelNode}
      </dialog>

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
