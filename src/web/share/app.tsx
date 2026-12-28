import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { shareAuthorId, type ShareGuestComment, type ShareGuestCommentPut, type ShareGuestView } from '../../share-contract.ts';
import type { Annotation, Author, MarkKind } from '../../shared.ts';
import { Icon } from '../icons.tsx';
import { t, useLanguage } from '../i18n.ts';
import type { OutlineItem, PdfHandle, PdfTool, Rect } from '../pdf-view.tsx';
import type { NoteDraft, PdfNoteActions } from '../pdf-suggestion.tsx';
import {
  ShareApiError,
  createParticipant,
  deleteComment,
  fetchPdf,
  fetchShare,
  linkState,
  listComments,
  putComment,
  renameParticipant,
} from './api.ts';
import {
  bodyLengthMessage,
  bodyTooLong,
  commentToAnnotation,
  markOf,
  markPlace,
  mergeLoaded,
  nextClientId,
  normalizeBody,
  normalizeQuote,
  normalizeRect,
  normalizeRects,
  toShareKind,
  withComment,
} from './comment-model.ts';
import { CommentsPanel, type CardState, type CommentBusy, type CommentsLoadState } from './comments-panel.tsx';
import { CommentsDrawer, NameDialog } from './dialogs.tsx';
import { ShareStateScreen, SharedWithPapilotLink, type ShareScreenState } from './state-screen.tsx';
import { joinShare, readPreferredName, readReviewer, reviewerKey, storageWritable, writeReviewer, type Reviewer } from './storage.ts';
import { useShareTheme } from './theme.ts';
import { clearHashToken, readTokenFromHash, setHashToken } from './token.ts';

const PdfView = lazy(() => import('../pdf-view.tsx').then(module => ({ default: module.PdfView })));

const SHARE_RAIL_TOOLS: readonly PdfTool[] = ['note', 'region', 'point', 'delete', 'select', 'hand'];
const NARROW_QUERY = '(max-width: 900px)';

/** A request for the open paper. Its answer counts only while that paper is still the one open. */
interface Session { paper: number; linkToken: string; participantToken: string }

/** State that handlers and late answers also read at its latest value, through the ref. */
function useLatest<T>(initial: T) {
  const [value, setValue] = useState(initial);
  const ref = useRef(initial);
  const set = useCallback((next: T | ((current: T) => T)) => {
    ref.current = typeof next === 'function' ? (next as (current: T) => T)(ref.current) : next;
    setValue(ref.current);
  }, []);
  return [value, set, ref] as const;
}

/** Why a request failed, as the reviewer reads it beside what they were doing. */
function failureReason(error: unknown, doing: 'save' | 'delete' | 'name' | 'load'): string {
  const code = error instanceof ShareApiError ? error.code : 'unknown';
  if (code === 'network') return t('Check your connection and try again.');
  if (code === 'rate_limited') return t('Too many requests. Please wait a moment and try again.');
  if (code === 'quota_exceeded' && doing === 'save') return t('Comment limit reached for this share.');
  if (code === 'quota_exceeded' && doing === 'name') return t('This paper has reached its limit of reviewers.');
  if (code === 'too_large' && doing === 'save') return t('Comment is too long.');
  if (doing === 'load') return t('Request failed. Please try again.');
  return doing === 'delete' ? t('Could not delete') : t('Could not save');
}

const unstoredMessage = () => t("This browser is not keeping site data, so your comments can't be edited after you close this tab.");

/** The text of the new note being written on the PDF. */
const newNoteText = () => document.querySelector<HTMLTextAreaElement>('.share-pdf-pane .pdf-note-compose .pdf-note-input')?.value.trim() ?? '';

/** Whether an edit changed the text it began from. */
const edited = (edit: NoteDraft | undefined): edit is NoteDraft => edit !== undefined && normalizeBody(edit.text) !== edit.base;

export function ShareApp() {
  useLanguage();
  const theme = useShareTheme();

  const [token, setToken] = useState<string | null>(() => readTokenFromHash(window.location.hash));
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const [screen, setScreen] = useState<ShareScreenState>(() => (token ? { kind: 'loading' } : { kind: 'missing_token' }));
  const [reloadTick, setReloadTick] = useState(0);
  // Every opening of a link is a new paper. Answers to requests sent for an earlier one are ignored.
  const paperRef = useRef(0);

  const [share, setShare, shareRef] = useLatest<ShareGuestView | null>(null);
  const [pdf, setPdf] = useState<Uint8Array | null>(null);
  const [reviewer, setReviewer, reviewerRef] = useLatest<Reviewer | null>(null);
  // The reviewer's comments as the server last answered: the comment list, and each save's own answer since.
  const [comments, setComments, commentsRef] = useLatest<ShareGuestComment[]>([]);
  const [commentsLoad, setCommentsLoad, commentsLoadRef] = useLatest<CommentsLoadState>('ready');
  // The request in flight for each comment. A comment sends one at a time: while it is here, nothing else is sent for it.
  const [busy, setBusy, busyRef] = useLatest<Record<string, CommentBusy>>({});
  // Edits and failures of the comments panel, kept here so closing the panel loses none.
  const [cards, setCards, cardsRef] = useLatest<Record<string, CardState>>({});
  const [notice, setNotice] = useState('');
  // The comment last deleted from the comments panel, with the edit it held. Its deletion can be undone until the next one.
  const [deleted, setDeleted, deletedRef] = useLatest<{ comment: ShareGuestComment; edit?: NoteDraft; restoredAs: string } | null>(null);
  const [undoing, setUndoing, undoingRef] = useLatest(false);

  const [selectedId, setSelectedId] = useState('');
  const selectedRef = useRef(selectedId);
  selectedRef.current = selectedId;
  const [region, setRegion] = useState(false);
  const [outline, setOutline] = useState<OutlineItem[]>([]);
  const [section, setSection] = useState(-1);
  const [narrow, setNarrow] = useState(() => window.matchMedia(NARROW_QUERY).matches);
  const [sidebarOpen, setSidebarOpen] = useState(() => !window.matchMedia(NARROW_QUERY).matches);
  const [drawerOpen, setDrawerOpen] = useState(false);

  const [nameDialog, setNameDialog] = useState<{ mode: 'join' | 'rename'; remembered: boolean } | null>(null);
  const [nameBusy, setNameBusy] = useState(false);
  const [nameError, setNameError] = useState('');
  const nameRequestRef = useRef<object | null>(null);
  // A new comment waiting for the reviewer's name. Its composer stays busy until the name dialog settles this.
  const joinRef = useRef<{ resolve: () => void; reject: (error: Error) => void } | null>(null);
  // Whether a note is being written on the PDF.
  const [pdfEditing, setPdfEditing, pdfEditingRef] = useLatest(false);
  // Edits begun in a comment's note on the PDF, by clientId. They outlive the note, which a tool or another comment closes.
  const pdfDraftsRef = useRef<Record<string, NoteDraft>>({});
  const [pdfDrafted, setPdfDrafted] = useState(false);

  const pdfRef = useRef<PdfHandle>(null);
  // The comment list load in flight. One runs at a time; `again` asks for one more after it. `touched` names the
  // comments a save was in flight for during the load and `renamed` a rename: the list may predate their answers.
  const loadRef = useRef<{ paper: number; again: boolean; touched: Set<string>; renamed: boolean } | null>(null);
  // The new comment whose save failed last, by where it marks the paper. Its answer may have been lost, so saving
  // it again uses the same clientId, which the server answers with the comment if it did land.
  const retryRef = useRef<{ place: string; clientId: string } | null>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);

  const wasmUrl = useMemo(() => new URL(`${import.meta.env.BASE_URL}pdf-wasm/`, window.location.origin).href, []);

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

  // Text the reviewer wrote that is not saved, read when something is about to replace the paper.
  const unsavedTexts = useRef<() => string[]>(() => []);

  // A link pasted into the address bar, or reached with Back, opens like any other. The browser does not ask before
  // such a change as it does before leaving the page, so the viewer asks, and stays on the paper unless told to go.
  useEffect(() => {
    const onHash = () => {
      const next = readTokenFromHash(window.location.hash);
      if (next === tokenRef.current) return;
      if (unsavedTexts.current().length && !window.confirm(t('Open the other paper? Your unsaved text will be lost.'))) {
        if (tokenRef.current) setHashToken(tokenRef.current);
        else clearHashToken();
        return;
      }
      setToken(next);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    document.title = share?.title ? `${share.title} — Papilot` : 'Papilot';
  }, [share?.title]);

  const closeNameDialog = useCallback(() => {
    setNameDialog(null);
    setNameError('');
    const waiting = joinRef.current;
    joinRef.current = null;
    // No message: the comment stays in its composer, as the reviewer left it.
    waiting?.reject(new Error(''));
  }, []);

  /**
   * Leaves the paper for a full-page screen. Requests still in flight for it are dropped when they answer. Text the
   * reviewer had not saved goes to that screen, where it can still be copied.
   */
  const endPaper = useCallback((next: ShareScreenState) => {
    const unsaved = unsavedTexts.current();
    paperRef.current += 1;
    closeNameDialog();
    setShare(null);
    setPdf(null);
    setComments([]);
    setBusy({});
    setCards({});
    setScreen(unsaved.length && (next.kind === 'invalid' || next.kind === 'revoked' || next.kind === 'expired') ? { ...next, unsaved } : next);
  }, [closeNameDialog, setBusy, setCards, setComments, setShare]);

  /**
   * Settles a failed request. 'ended': the share stopped or expired, or the link stopped working, and its screen is
   * shown (also when the paper changed meanwhile), so the caller drops the answer. 'missing': the link works, but
   * the service does not know what the request named. Otherwise the reason to show.
   */
  const settleFailure = useCallback(async (error: unknown, session: Pick<Session, 'paper' | 'linkToken'>, doing: Parameters<typeof failureReason>[1]): Promise<'ended' | 'missing' | string> => {
    const code = error instanceof ShareApiError ? error.code : 'unknown';
    let ended: 'invalid' | 'revoked' | 'expired' | null = code === 'revoked' || code === 'expired' ? code : null;
    let outcome: 'missing' | string = failureReason(error, doing);
    if (code === 'not_found') {
      // The service answers not_found alike for an unknown link, reviewer or comment. One request with the link alone tells which.
      try {
        const state = await linkState(session.linkToken);
        if (state === 'live') outcome = 'missing';
        else ended = state;
      } catch (checkError) {
        // The check failed too, so nothing is known about the link: an ordinary failure.
        outcome = failureReason(checkError, doing);
      }
    }
    if (session.paper !== paperRef.current) return 'ended';
    if (!ended) return outcome;
    endPaper({ kind: ended });
    return 'ended';
  }, [endPaper]);

  const loadComments = useCallback(async () => {
    const paper = paperRef.current;
    const linkToken = tokenRef.current;
    if (!linkToken || !shareRef.current || !reviewerRef.current) return;
    if (loadRef.current?.paper === paper) {
      loadRef.current.again = true;
      return;
    }
    const load = { paper, again: true, touched: new Set<string>(), renamed: false };
    loadRef.current = load;
    try {
      while (load.again && paper === paperRef.current) {
        const who: Reviewer | null = reviewerRef.current;
        if (!who) return;
        load.again = false;
        load.touched = new Set(Object.keys(busyRef.current));
        load.renamed = nameRequestRef.current !== null;
        if (commentsLoadRef.current === 'error') setCommentsLoad('loading');
        try {
          const listed = await listComments(linkToken, who.participantToken);
          if (paper !== paperRef.current) return;
          // Another tab's reviewer took over during the load: this list is not theirs.
          if (reviewerRef.current?.participantId !== who.participantId) {
            load.again = true;
            continue;
          }
          // A comment the reviewer has text for stays even if the server no longer lists it.
          const held = new Set([
            ...Object.keys(cardsRef.current).filter(id => cardsRef.current[id].edit),
            ...Object.keys(pdfDraftsRef.current).filter(id => edited(pdfDraftsRef.current[id]) && pdfDraftsRef.current[id].text.trim()),
          ]);
          if (pdfEditingRef.current) held.add(selectedRef.current);
          setComments(shown => mergeLoaded(listed.comments, shown, load.touched, held));
          setCommentsLoad('ready');
          // The name the server has shows a rename made in another tab.
          const current = reviewerRef.current;
          if (!load.renamed && listed.participant.displayName !== current.displayName) {
            const renamed = { ...current, displayName: listed.participant.displayName };
            setReviewer(renamed);
            writeReviewer(shareRef.current!.shareId, renamed);
          }
        } catch (error) {
          if (await settleFailure(error, { paper, linkToken }, 'load') === 'ended') return;
          setCommentsLoad('error');
        }
      }
    } finally {
      if (loadRef.current === load) loadRef.current = null;
    }
  }, [busyRef, cardsRef, commentsLoadRef, pdfEditingRef, reviewerRef, setComments, setCommentsLoad, setReviewer, settleFailure, shareRef]);

  /** Makes `next` this tab's reviewer: the one it joined as, or the one another tab stored. A comment waiting for a name is saved as them. */
  const adoptReviewer = useCallback((next: Reviewer) => {
    const previous = reviewerRef.current;
    setReviewer(next);
    const waiting = joinRef.current;
    if (waiting) {
      joinRef.current = null;
      setNameDialog(null);
      waiting.resolve();
    }
    if (previous?.participantId === next.participantId) return;
    // The comments on screen were the previous reviewer's.
    setComments([]);
    setCards({});
    void loadComments();
  }, [loadComments, reviewerRef, setCards, setComments, setReviewer]);

  // Opens the paper for the current link. Everything from the previous one is reset first, so nothing of it can show.
  useEffect(() => {
    const paper = ++paperRef.current;
    closeNameDialog();
    nameRequestRef.current = null;
    setNameBusy(false);
    retryRef.current = null;
    setShare(null);
    setPdf(null);
    pdfDraftsRef.current = {};
    setPdfDrafted(false);
    setReviewer(null);
    setComments([]);
    setCommentsLoad('ready');
    setBusy({});
    setCards({});
    setNotice('');
    setDeleted(null);
    setSelectedId('');
    setOutline([]);
    setSection(-1);
    setDrawerOpen(false);
    if (!token) {
      setScreen({ kind: 'missing_token' });
      return;
    }

    const controller = new AbortController();
    setScreen({ kind: 'loading' });
    void (async () => {
      const view = await fetchShare(token, controller.signal);
      if (paper !== paperRef.current) return;
      if (!view.pdf) {
        setScreen({ kind: 'not_ready', title: view.title, authorName: view.authorName });
        return;
      }
      const stored = readReviewer(view.shareId);
      setShare(view);
      setReviewer(stored);
      if (stored) {
        setCommentsLoad('loading');
        void loadComments();
      }
      const bytes = await fetchPdf(token, controller.signal);
      if (paper === paperRef.current) setPdf(bytes);
    })().catch(error => {
      if (paper !== paperRef.current || (error instanceof DOMException && error.name === 'AbortError')) return;
      const code = error instanceof ShareApiError ? error.code : 'unknown';
      if (code === 'not_found') endPaper({ kind: 'invalid' });
      else if (code === 'revoked' || code === 'expired') endPaper({ kind: code });
      else endPaper({ kind: 'error', message: failureReason(error, 'load') });
    });
    return () => controller.abort();
  }, [token, reloadTick, closeNameDialog, endPaper, loadComments, setBusy, setCards, setComments, setCommentsLoad, setReviewer, setShare]);

  // The list is the server's, so it is read again whenever it may have changed without this tab: the tab is shown
  // or focused again (another tab or device may have saved), or the browser is back online.
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === 'visible') void loadComments();
    };
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    window.addEventListener('online', refresh);
    return () => {
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('online', refresh);
    };
  }, [loadComments]);

  // One browser is one reviewer: a reviewer another tab stored for this share (it joined, or renamed) is this tab's too.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      const open = shareRef.current;
      if (!open || (event.key !== null && event.key !== reviewerKey(open.shareId))) return;
      const stored = readReviewer(open.shareId);
      const current = reviewerRef.current;
      if (!stored || (current && stored.participantId === current.participantId && stored.participantToken === current.participantToken && stored.displayName === current.displayName)) return;
      adoptReviewer(stored);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [adoptReviewer, reviewerRef, shareRef]);

  /** Starts a comment's request, or returns null while it has one in flight or the paper has no reviewer. */
  const begin = useCallback((clientId: string, kind: CommentBusy): Session | null => {
    const linkToken = tokenRef.current;
    const who = reviewerRef.current;
    if (!linkToken || !who || busyRef.current[clientId]) return null;
    setBusy(current => ({ ...current, [clientId]: kind }));
    loadRef.current?.touched.add(clientId);
    return { paper: paperRef.current, linkToken, participantToken: who.participantToken };
  }, [busyRef, reviewerRef, setBusy]);
  const end = useCallback((clientId: string) => {
    setBusy(({ [clientId]: _settled, ...rest }) => rest);
  }, [setBusy]);

  const removeFromList = useCallback((clientId: string) => {
    setComments(list => list.filter(comment => comment.clientId !== clientId));
    setSelectedId(current => (current === clientId ? '' : current));
  }, [setComments]);

  /**
   * Saves a comment with one PUT: a new `clientId` creates it, an existing one replaces its text. A comment another tab
   * deleted stays deleted, and its text is written as a new comment in its place, which the reviewer is told. Resolves
   * with the clientId the comment has, once the server has answered with it. Throws the reason otherwise; the caller
   * keeps the text in its editor to be saved again.
   */
  const saveComment = useCallback(async (clientId: string, mark: ShareGuestCommentPut): Promise<string> => {
    const session = begin(clientId, 'saving');
    if (!session) throw new Error(t('Could not save'));
    let savedAs = clientId;
    try {
      let saved: ShareGuestComment | null = null;
      while (!saved) {
        try {
          saved = await putComment(session.linkToken, session.participantToken, savedAs, mark);
        } catch (error) {
          if (session.paper !== paperRef.current || !(error instanceof ShareApiError && error.code === 'deleted')) throw error;
          if (savedAs !== clientId) end(savedAs);
          savedAs = await nextClientId(savedAs, 'edit');
          begin(savedAs, 'saving');
        }
      }
      if (session.paper !== paperRef.current) return savedAs;
      const answer = saved;
      setComments(list => withComment(list, answer, clientId));
      setSelectedId(current => (current === clientId ? savedAs : current));
      // An edit in the comments panel stays with the comment, unless one was begun there already, when a list load had
      // brought it. A deletion that failed no longer matters.
      setCards(({ [clientId]: card, ...rest }) => (card?.edit && !rest[savedAs]?.edit ? { ...rest, [savedAs]: card } : rest));
      if (savedAs !== clientId) setNotice(t('This comment was deleted in another tab. Your text was added as a new comment.'));
    } catch (error) {
      const outcome = await settleFailure(error, session, 'save');
      if (outcome !== 'ended') throw new Error(outcome === 'missing' ? t('Could not save') : outcome);
    } finally {
      end(clientId);
      if (savedAs !== clientId) end(savedAs);
    }
    return savedAs;
  }, [begin, end, setCards, setComments, settleFailure]);

  /** Saves a new comment and returns its clientId. One whose save failed is sent again as the same request. */
  const createComment = useCallback(async (mark: ShareGuestCommentPut) => {
    const place = markPlace(mark);
    const clientId = retryRef.current?.place === place ? retryRef.current.clientId : crypto.randomUUID();
    try {
      const savedAs = await saveComment(clientId, mark);
      retryRef.current = null;
      return savedAs;
    } catch (error) {
      retryRef.current = { place, clientId };
      throw error;
    }
  }, [saveComment]);

  /** Deletes a comment with one DELETE. A comment the server no longer has counts as deleted. Throws the reason otherwise. */
  const removeComment = useCallback(async (clientId: string) => {
    const session = begin(clientId, 'deleting');
    if (!session) throw new Error(t('Could not delete'));
    try {
      await deleteComment(session.linkToken, session.participantToken, clientId);
    } catch (error) {
      const outcome = await settleFailure(error, session, 'delete');
      if (outcome === 'ended') return;
      if (outcome !== 'missing') throw new Error(outcome);
    } finally {
      end(clientId);
    }
    if (session.paper === paperRef.current) removeFromList(clientId);
  }, [begin, end, removeFromList, settleFailure]);

  const handlePdfCreate = useCallback(async (
    page: number,
    rect: Rect,
    rects: Rect[],
    quote: string,
    comment: string,
    _group?: unknown,
    options?: { kind?: MarkKind },
  ) => {
    // Throwing keeps the composer open with its text and shows the message.
    if (bodyTooLong(comment)) throw new Error(bodyLengthMessage());
    const mark: ShareGuestCommentPut = {
      kind: toShareKind(options?.kind),
      page,
      rect: normalizeRect(rect),
      rects: normalizeRects(rects),
      quote: normalizeQuote(quote),
      body: normalizeBody(comment),
    };
    if (!reviewerRef.current) {
      // The first comment asks who is commenting; it is saved once the reviewer has joined.
      await new Promise<void>((resolve, reject) => {
        joinRef.current?.reject(new Error(''));
        joinRef.current = { resolve, reject };
        setNameError('');
        setNameDialog({ mode: 'join', remembered: storageWritable() });
      });
    }
    const clientId = await createComment(mark);
    if (commentsRef.current.some(item => item.clientId === clientId)) setSelectedId(clientId);
  }, [commentsRef, createComment, reviewerRef]);

  const handlePdfEditing = useCallback((editing: boolean) => {
    setPdfEditing(editing);
    // A composer that closed gave up its failed comment: the next one is a new comment.
    if (!editing) retryRef.current = null;
  }, [setPdfEditing]);

  const handleNameSubmit = useCallback(async (displayName: string) => {
    const paper = paperRef.current;
    const linkToken = tokenRef.current;
    const open = shareRef.current;
    if (!linkToken || !open || !nameDialog || nameRequestRef.current) return;
    const renaming = nameDialog.mode === 'rename' ? reviewerRef.current : null;
    const request = {};
    nameRequestRef.current = request;
    if (loadRef.current) loadRef.current.renamed = true;
    setNameBusy(true);
    setNameError('');
    try {
      if (renaming) {
        const renamed = { ...renaming, displayName: (await renameParticipant(linkToken, renaming.participantToken, displayName)).displayName };
        if (paper !== paperRef.current) return;
        writeReviewer(open.shareId, renamed);
        setReviewer(renamed);
        setNameDialog(null);
        return;
      }
      const joined = await joinShare(open.shareId, () => createParticipant(linkToken, displayName));
      if (paper !== paperRef.current) return;
      // The dialog promised later edits, and storage then refused the reviewer.
      if (!joined.stored && nameDialog.remembered) setNotice(unstoredMessage());
      adoptReviewer(joined.reviewer);
    } catch (error) {
      const outcome = await settleFailure(error, { paper, linkToken }, 'name');
      if (outcome !== 'ended') setNameError(outcome === 'missing' ? t('Could not save') : outcome);
    } finally {
      if (nameRequestRef.current === request) {
        nameRequestRef.current = null;
        setNameBusy(false);
      }
    }
  }, [adoptReviewer, nameDialog, reviewerRef, setReviewer, settleFailure, shareRef]);

  const setCard = useCallback((clientId: string, next: CardState | null) => {
    setCards(({ [clientId]: _previous, ...rest }) => (next ? { ...rest, [clientId]: next } : rest));
  }, [setCards]);

  /** Saves an edit made in the comments panel. False keeps its editor open, with the text and the reason. */
  const handleCardSave = useCallback(async (comment: ShareGuestComment, edit: NoteDraft): Promise<boolean> => {
    // Text over the limit stays in the editor with how to fix it, rather than being shortened.
    if (bodyTooLong(edit.text)) {
      setCard(comment.clientId, { edit, error: bodyLengthMessage() });
      return false;
    }
    const body = normalizeBody(edit.text);
    // Only a change from the text the edit began from is the reviewer's to save.
    if (body === edit.base) {
      setCard(comment.clientId, null);
      return true;
    }
    setCard(comment.clientId, { edit });
    try {
      const savedAs = await saveComment(comment.clientId, { ...markOf(comment), body });
      setCards(({ [savedAs]: card, ...rest }) => (card && card.edit !== edit ? { ...rest, [savedAs]: card } : rest));
      return true;
    } catch (error) {
      setCard(comment.clientId, { edit, error: error instanceof Error ? error.message : String(error) });
      return false;
    }
  }, [saveComment, setCard, setCards]);

  // A click elsewhere saves an edit in the panel. One still open when the panel closes (Escape or the back gesture
  // in the drawer, or the window crossing its width) is saved the same way.
  const handlePanelLeave = useCallback(() => {
    for (const comment of commentsRef.current) {
      const edit = cardsRef.current[comment.clientId]?.edit;
      if (!edit || busyRef.current[comment.clientId]) continue;
      if (edit.text.trim() || comment.kind === 'delete') void handleCardSave(comment, edit);
      else setCard(comment.clientId, null);
    }
  }, [busyRef, cardsRef, commentsRef, handleCardSave, setCard]);

  const handleCardDelete = useCallback(async (comment: ShareGuestComment) => {
    const paper = paperRef.current;
    const edit = cardsRef.current[comment.clientId]?.edit;
    try {
      await removeComment(comment.clientId);
      setCard(comment.clientId, null);
      // One click deletes, so the panel offers to undo it, as the note's popover on the PDF does.
      const restoredAs = await nextClientId(comment.clientId, 'undo');
      if (paper === paperRef.current) setDeleted({ comment, edit, restoredAs });
    } catch (error) {
      setCards(current => ({ ...current, [comment.clientId]: { ...current[comment.clientId], error: error instanceof Error ? error.message : String(error) } }));
    }
  }, [cardsRef, removeComment, setCard, setCards, setDeleted]);

  /** A deletion is final on the server, so undoing one writes the comment again as a new one, and returns its clientId. */
  const restoreComment = useCallback(async (comment: ShareGuestCommentPut & { clientId: string }) => {
    const clientId = await nextClientId(comment.clientId, 'undo');
    // Back already, by an Undo whose answer was lost: it is not written again over what the reviewer made of it since.
    if (commentsRef.current.some(item => item.clientId === clientId)) return clientId;
    return saveComment(clientId, markOf(comment));
  }, [commentsRef, saveComment]);

  /** Brings back the comment last deleted, with the edit that was open in it. A failure leaves it on offer and says why. */
  const handleUndoDelete = useCallback(async (): Promise<string | undefined> => {
    const paper = paperRef.current;
    const offer = deletedRef.current;
    if (!offer || undoingRef.current) return undefined;
    setUndoing(true);
    setNotice('');
    try {
      const clientId = await restoreComment(offer.comment);
      if (paper !== paperRef.current) return undefined;
      if (offer.edit) setCard(clientId, { edit: offer.edit });
      setDeleted(current => (current === offer ? null : current));
      return clientId;
    } catch (error) {
      setDeleted(offer);
      setNotice(error instanceof Error ? error.message : String(error));
      return undefined;
    } finally {
      setUndoing(false);
    }
  }, [deletedRef, restoreComment, setCard, setDeleted, setUndoing, undoingRef]);

  /**
   * Selects a comment once the note open on the PDF is saved. One whose save fails stays open with its text and
   * the reason, so a failure is never shown on another comment or left behind a closed card.
   */
  const select = useCallback(async (clientId: string) => {
    if (clientId !== selectedRef.current && await pdfRef.current?.save() === false) return false;
    setSelectedId(clientId);
    return true;
  }, []);

  const handleSelect = useCallback(async (comment: ShareGuestComment) => {
    if (!await select(comment.clientId)) return;
    setDrawerOpen(false);
    pdfRef.current?.showPlace(comment.page, comment.rect);
  }, [select]);

  const noteActions = useMemo<PdfNoteActions>(() => ({
    // The popover's main action saves the text; nothing here is sent to a task.
    has: () => true,
    toggle: () => {},
    remove: (note: Annotation) => removeComment(note.id),
    restore: async (note: Annotation) => {
      const clientId = await restoreComment({
        clientId: note.id, kind: toShareKind(note.kind), page: note.page, rect: note.rect, rects: note.rects ?? [], quote: note.quote, body: note.comment,
      });
      // Open again, as it was when it was deleted, unless another comment has been opened since.
      if (commentsRef.current.some(comment => comment.clientId === clientId)) setSelectedId(current => current || clientId);
      return clientId;
    },
    edit: async (note: Annotation, text: string) => {
      const comment = commentsRef.current.find(item => item.clientId === note.id);
      if (!comment) return;
      if (bodyTooLong(text)) throw new Error(bodyLengthMessage());
      await saveComment(comment.clientId, { ...markOf(comment), body: normalizeBody(text) });
    },
    onEditing: handlePdfEditing,
    onDrafts: drafts => {
      pdfDraftsRef.current = drafts;
      setPdfDrafted(Object.values(drafts).some(edited));
    },
    onBusy: () => {},
    // The selected comment's popover waits while a request made from the comments panel is in flight for it.
    disabled: Boolean(busy[selectedId]),
    saveLabel: t('Save comment'),
  }), [busy, commentsRef, handlePdfEditing, removeComment, restoreComment, saveComment, selectedId]);

  const pdfNotes = useMemo(() => comments.map((comment, index) => ({ note: commentToAnnotation(comment), number: index + 1 })), [comments]);

  const shownCards = comments.flatMap(comment => cards[comment.clientId] ?? []);
  unsavedTexts.current = () => {
    const edits = commentsRef.current.flatMap(({ clientId }) => [cardsRef.current[clientId]?.edit, pdfDraftsRef.current[clientId]].filter(edited));
    return [...edits.map(edit => edit.text), newNoteText()].filter(text => text);
  };
  // Leaving the page asks first while a save is in flight or text is not saved. The listener is there only when one of
  // them may be so.
  const mayAsk = Object.keys(busy).length > 0 || shownCards.some(card => edited(card.edit)) || pdfDrafted || pdfEditing;
  useEffect(() => {
    if (!mayAsk) return;
    const ask = (event: BeforeUnloadEvent) => {
      if (Object.keys(busyRef.current).length || unsavedTexts.current().length) event.preventDefault();
    };
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, [busyRef, mayAsk]);

  const openLink = useCallback((next: string | null) => {
    if (next) setHashToken(next);
    else clearHashToken();
    setToken(next);
    setReloadTick(tick => tick + 1);
  }, []);

  if (!share || !pdf) {
    return (
      <ShareStateScreen
        state={screen}
        theme={theme.resolved}
        onToggleTheme={theme.toggle}
        onSubmitToken={openLink}
        onOpenPasteLink={() => openLink(null)}
        onRetry={() => setReloadTick(tick => tick + 1)}
      />
    );
  }

  const panelOpen = narrow ? drawerOpen : sidebarOpen;
  const themeLabel = theme.resolved === 'dark' ? t('Switch to light theme') : t('Switch to dark theme');
  const panelLabel = panelOpen ? t('Hide comments') : t('Show comments');
  const author: Author | null = reviewer && { id: shareAuthorId(share.shareId, reviewer.participantId), name: reviewer.displayName, kind: 'guest' };
  const noticeNode = notice && (
    <div className="share-banner" role="alert">
      <Icon name="info" size={14}/>
      <span>{notice}</span>
      <button type="button" className="icon-button" aria-label={t('Close')} onClick={() => setNotice('')}>
        <Icon name="close" size={14}/>
      </button>
    </div>
  );

  // A request can fail with the panel closed: an edit is also saved as it closes. The card, with the text and the
  // reason, is then out of sight.
  const failed = panelOpen ? undefined : shownCards.find(card => card.error && card.edit) ?? shownCards.find(card => card.error);
  const failedNode = failed && (
    <div className="share-banner" role="alert">
      <Icon name="info" size={14}/>
      <span>{failed.edit ? t('One of your comments is not saved.') : failed.error}</span>
      <button
        type="button"
        className="button secondary compact"
        onClick={() => {
          toggleRef.current?.focus();
          if (narrow) setDrawerOpen(true);
          else setSidebarOpen(true);
        }}
      >
        {t('Show comments')}
      </button>
    </div>
  );

  const commentsPanel = (
    <CommentsPanel
      comments={comments}
      activeId={selectedId}
      busy={busy}
      cards={cards}
      reviewer={author}
      loadState={commentsLoad}
      // Nothing is left to undo once the comment is back, as when a list load brings it after Undo's answer was lost.
      deleted={deleted !== null && (deleted.edit !== undefined || !comments.some(comment => comment.clientId === deleted.restoredAs))}
      undoing={undoing}
      // The drawer is modal, so a notice behind it would be neither seen nor announced.
      notice={narrow && drawerOpen ? noticeNode : null}
      onReload={() => void loadComments()}
      onSelect={handleSelect}
      onCardChange={setCard}
      onSave={handleCardSave}
      onDelete={handleCardDelete}
      onUndoDelete={handleUndoDelete}
      onLeave={handlePanelLeave}
      onRename={() => {
        setNameError('');
        setNameDialog({ mode: 'rename', remembered: true });
      }}
      onClose={() => (narrow ? setDrawerOpen(false) : setSidebarOpen(false))}
    />
  );

  const heading = (
    <div className="share-heading">
      <h1 title={share.title}>{share.title}</h1>
      {share.authorName && <span>{t('Shared by {author}', { author: share.authorName })}</span>}
    </div>
  );
  const controls = (
    <>
      {/* The panel's foot has the link while the panel is open; a phone's bar has no room for it. */}
      {!narrow && !sidebarOpen && <SharedWithPapilotLink/>}
      <button type="button" className="icon-button" aria-label={themeLabel} title={themeLabel} onClick={theme.toggle}>
        <Icon name={theme.resolved === 'dark' ? 'sun' : 'moon'} size={16}/>
      </button>
      {/* The workspace's notes button: its badge counts the comments. */}
      <button
        ref={toggleRef}
        type="button"
        className={'icon-button share-comments-toggle' + (panelOpen ? ' active' : '')}
        data-notes-home="library"
        aria-expanded={panelOpen}
        aria-label={panelLabel}
        title={panelLabel}
        onClick={() => (narrow ? setDrawerOpen(open => !open) : setSidebarOpen(open => !open))}
      >
        <Icon name="notes" size={16}/>
        {comments.length > 0 && <span className="notes-count" aria-hidden="true">{comments.length}</span>}
      </button>
    </>
  );

  return (
    <div className="share-app">
      {!(narrow && drawerOpen) && noticeNode}
      {failedNode}

      <div className="share-body">
        <main className="share-pdf-pane">
          <Suspense fallback={<div className="review-loading"><p role="status">{t('Opening the PDF…')}</p></div>}>
            <PdfView
              ref={pdfRef}
              url={`share:${share.shareId}`}
              pdfKey={share.shareId}
              data={pdf}
              useWasm={false}
              wasmUrl={wasmUrl}
              railTools={SHARE_RAIL_TOOLS}
              lead={heading}
              tools={controls}
              notes={pdfNotes}
              active={selectedId}
              region={region}
              setRegion={setRegion}
              outline={outline}
              section={section}
              onOutline={setOutline}
              onSection={setSection}
              onCreate={handlePdfCreate}
              onSelect={note => void select(note.id)}
              onDeselect={() => setSelectedId('')}
              noteActions={noteActions}
            />
          </Suspense>
        </main>

        {!narrow && sidebarOpen && (
          <aside className="share-sidebar pdf-reading-notes" aria-label={t('Your comments')}>
            {commentsPanel}
          </aside>
        )}
      </div>

      <CommentsDrawer open={narrow && drawerOpen} label={t('Your comments')} onClose={() => setDrawerOpen(false)}>
        {commentsPanel}
      </CommentsDrawer>

      <NameDialog
        open={nameDialog !== null}
        mode={nameDialog?.mode ?? 'join'}
        initialName={nameDialog?.mode === 'rename' ? (reviewer?.displayName ?? '') : readPreferredName()}
        hint={nameDialog?.mode === 'rename' ? '' : nameDialog?.remembered === false ? unstoredMessage() : t('Your comments can be edited later from this browser.')}
        busy={nameBusy}
        error={nameError}
        onSubmit={handleNameSubmit}
        onClose={closeNameDialog}
      />
    </div>
  );
}
