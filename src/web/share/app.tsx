import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { shareAuthorId, type ShareGuestComment, type ShareGuestCommentPut, type ShareGuestView, type ShareAccountView, type ShareSignIn } from '../../share-contract.ts';
import type { Annotation, Author, MarkKind } from '../../shared.ts';
import { Icon } from '../icons.tsx';
import { t, useLanguage } from '../i18n.ts';
import type { OutlineItem, PdfHandle, PdfTool, Rect } from '../pdf-view.tsx';
import type { NoteDraft, PdfNoteActions } from '../pdf-suggestion.tsx';
import {
  ACCOUNT_STORAGE_KEY,
  clearAccount,
  keepSignInTripComment,
  dismissSignInHint,
  randomSecret,
  readAccount,
  signInArrival,
  signInHintDismissed,
  signInUrl,
  writeAccount,
  writeSignInTrip,
  type PendingComment,
  type SignInTrip,
  type SignedIn,
} from './account.ts';
import {
  ShareApiError,
  claimParticipant,
  createParticipant,
  createSession,
  deleteComment,
  deleteSession,
  fetchAccount,
  fetchPdf,
  fetchShare,
  linkState,
  listComments,
  putCommentFollowing,
  renameParticipant,
  sendComments,
  type ShareAuth,
} from './api.ts';
import {
  afterSend,
  bodyLengthMessage,
  bodyTooLong,
  commentToAnnotation,
  commentsOn,
  formatWhen,
  latestVersion,
  markOf,
  markPlace,
  mergeLoaded,
  nextClientId,
  normalizeBody,
  normalizeQuote,
  normalizeRect,
  normalizeRects,
  placeOn,
  toShareKind,
  undoClientId,
  unsentCount,
  unsentText,
  versionOptions,
  withComment,
} from './comment-model.ts';
import { CommentsPanel, type CardState, type CommentBusy, type CommentsLoadState } from './comments-panel.tsx';
import { CommentsDrawer, NameDialog } from './dialogs.tsx';
import { ShareStateScreen, SharedWithPapilotLink, type ShareScreenState } from './state-screen.tsx';
import {
  isGuest, joinShare, readPreferredName, readReviewer, removeStorage, reviewerAuth, reviewerKey, sameReviewer, storageWritable, writeReviewer,
  type AccountReviewer, type GuestReviewer, type Reviewer,
} from './storage.ts';
import { useShareTheme } from './theme.ts';
import { clearHashToken, readTokenFromHash, setHashToken } from './token.ts';
import { VersionMenu } from './version-menu.tsx';

const PdfView = lazy(() => import('../pdf-view.tsx').then(module => ({ default: module.PdfView })));

const SHARE_RAIL_TOOLS: readonly PdfTool[] = ['note', 'region', 'point', 'delete', 'select', 'hand'];
const NARROW_QUERY = '(max-width: 900px)';
/** How long the page waits to be left for the account provider before it offers sign-in again. */
const SIGN_IN_LEAVE_MS = 8000;

/** A request for the open paper. Its answer counts only while that paper is still the one open. */
interface Session { paper: number; linkToken: string; auth: ShareAuth }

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
function failureReason(error: unknown, doing: 'save' | 'delete' | 'name' | 'load' | 'send'): string {
  const code = error instanceof ShareApiError ? error.code : 'unknown';
  if (code === 'network') return t('Check your connection and try again.');
  if (code === 'rate_limited') return t('Too many requests. Please wait a moment and try again.');
  if (code === 'quota_exceeded' && doing === 'save') return t('Comment limit reached for this share.');
  if (code === 'quota_exceeded' && doing === 'name') return t('This paper has reached its limit of reviewers.');
  if (code === 'too_large' && doing === 'save') return t('Comment is too long.');
  if (doing === 'load') return t('Request failed. Please try again.');
  // The foot says that nothing was sent; only a reason the reviewer can act on is added to it.
  if (doing === 'send') return '';
  return doing === 'delete' ? t('Could not delete') : t('Could not save');
}

/** What the panel's foot says when a send did not go through. Nothing was sent, and the button sends again. */
const sendFailure = (reason: string) => (reason ? `${t('Could not send your comments.')} ${reason}` : t('Could not send your comments.'));

const signedOutMessage = () => t('You were signed out. Sign in again to edit your comments.');
const signInFailedMessage = () => t('Sign-in did not complete. Please try again.');

const unstoredMessage = () => t("This browser is not keeping site data, so your comments can't be edited after you close this tab.");

/** The text of the new note being written on the PDF. */
const newNoteText = () => document.querySelector<HTMLTextAreaElement>('.share-pdf-pane .pdf-note-compose .pdf-note-input')?.value.trim() ?? '';

/** Whether an edit changed the text it began from. */
const edited = (edit: NoteDraft | undefined): edit is NoteDraft => edit !== undefined && normalizeBody(edit.text) !== edit.base;

export function ShareApp() {
  useLanguage();
  const theme = useShareTheme();

  // How the reviewer came back from signing in, if they did. Read first: it puts the link back in the address.
  const [arrival] = useState(signInArrival);
  const [token, setToken] = useState<string | null>(() => readTokenFromHash(window.location.hash));
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const [screen, setScreen] = useState<ShareScreenState>(() => (token ? { kind: 'loading' } : { kind: 'missing_token' }));
  const [reloadTick, setReloadTick] = useState(0);
  // Every opening of a link is a new paper. Answers to requests sent for an earlier one are ignored.
  const paperRef = useRef(0);

  const [share, setShare, shareRef] = useLatest<ShareGuestView | null>(null);
  // The version of the paper on screen, with its PDF. The page opens on the latest one and shows another only when
  // the reviewer asks for it. `versionRef` names it from the moment the page begins to open it.
  const [shown, setShown, shownRef] = useLatest<{ version: number; bytes: Uint8Array } | null>(null);
  const versionRef = useRef(0);
  // The version being downloaded to be shown next, and the request that downloads it.
  const [opening, setOpening] = useState<number | null>(null);
  const openingRef = useRef<AbortController | null>(null);
  // The newest version the reviewer knows of: the one the page opened on, then each later one once they opened it or
  // closed its notice.
  const [knownLatest, setKnownLatest] = useState(0);
  const versionMenuRef = useRef<HTMLSelectElement>(null);
  // A comment to open on the pages of the version that is about to show.
  const revealRef = useRef<string | null>(null);
  const [reviewer, setReviewer, reviewerRef] = useLatest<Reviewer | null>(null);
  // Whether the service offers sign-in, and the account this browser is signed in with. A session being made from
  // the provider's answer replaces the stored one.
  const [signIn, setSignIn] = useState<ShareSignIn | null>(null);
  const [account, setAccount, accountRef] = useLatest<SignedIn | null>(arrival?.code ? null : readAccount());
  // Settles once the account is known: the provider's answer exchanged, or the stored session checked.
  const bootRef = useRef<Promise<void> | null>(null);
  // Set while the page leaves to sign in. Nothing asks whether to leave: what is unsaved travels with the trip.
  const leavingRef = useRef(false);
  const [leaving, setLeaving] = useState(false);
  const leaveTimerRef = useRef(0);
  /** The page that was leaving to sign in is still here: sign-in is offered again. */
  const stayedFromSignIn = useCallback(() => {
    // Said once per leaving: the wait for a page that came back early does not end the next one.
    window.clearTimeout(leaveTimerRef.current);
    leavingRef.current = false;
    setLeaving(false);
  }, []);
  const [hintDismissed, setHintDismissed] = useState(signInHintDismissed);
  // A first comment that came back from signing in and is not saved yet. `saving`: its save, or the name it waits for, is under way.
  const [resumed, setResumed, resumedRef] = useLatest<(PendingComment & { error?: string; saving?: boolean }) | null>(arrival?.pending ?? null);
  const resumedTokenRef = useRef(token);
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
  // Comments deleted on this page, as they were: undoing a deletion writes the comment again with its own mark.
  const removedRef = useRef(new Map<string, ShareGuestComment>());
  // Deletions of comments the author has, which the next send delivers.
  const [unsentDeletions, setUnsentDeletions, unsentDeletionsRef] = useLatest(0);
  // What this visit wrote, changed or deleted and has not sent: leaving the page asks first while there is any.
  const visitRef = useRef({ comments: new Set<string>(), deletions: 0 });
  // A send from its button to its outcome, why the last one failed, and whether one went through with nothing new since.
  // `sendStopped`: the last one was not made, because a comment could not be saved first.
  const sendingRef = useRef(false);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState('');
  const [sendStopped, setSendStopped] = useState(false);
  const [sent, setSent] = useState(false);
  // The send's request while it is in flight. A save or deletion made meanwhile waits for it: it is the reviewer's
  // next change, and what the send delivered is then known exactly.
  const deliveringRef = useRef<Promise<void> | null>(null);
  // Saves and deletions that failed, counted, and what waits for the last one in flight to settle.
  const failuresRef = useRef(0);
  const idleRef = useRef<Array<() => void>>([]);
  // What waits for the note being written on the PDF to close.
  const editingDoneRef = useRef<Array<() => void>>([]);

  const [selectedId, setSelectedId] = useState('');
  const selectedRef = useRef(selectedId);
  selectedRef.current = selectedId;
  const [region, setRegion] = useState(false);
  const [outline, setOutline] = useState<OutlineItem[]>([]);
  const [section, setSection] = useState(-1);
  const [narrow, setNarrow] = useState(() => window.matchMedia(NARROW_QUERY).matches);
  const [sidebarOpen, setSidebarOpen] = useState(() => !window.matchMedia(NARROW_QUERY).matches);
  const [drawerOpen, setDrawerOpen] = useState(false);

  const [nameDialog, setNameDialog] = useState<{ mode: 'join' | 'rename' | 'account'; remembered: boolean } | null>(null);
  const [nameBusy, setNameBusy] = useState(false);
  const [nameError, setNameError] = useState('');
  const [signInError, setSignInError] = useState('');
  const nameRequestRef = useRef<object | null>(null);
  // A new comment waiting for the reviewer's name. Its composer stays busy until the name dialog settles this.
  const joinRef = useRef<{ resolve: () => void; reject: (error: Error) => void } | null>(null);
  // That comment, under the clientId it will be saved with: signing in from the name dialog takes it along.
  const waitingRef = useRef<PendingComment | null>(null);
  // Whether a note is being written on the PDF.
  const [pdfEditing, setPdfEditing, pdfEditingRef] = useLatest(false);
  // Edits begun in a comment's note on the PDF, by clientId. They outlive the note, which a tool or another comment closes.
  const pdfDraftsRef = useRef<Record<string, NoteDraft>>({});
  const [pdfDrafted, setPdfDrafted] = useState(false);

  const pdfRef = useRef<PdfHandle | null>(null);
  // A place to show once the PDF view exists: a comment can be saved or listed before the paper has downloaded.
  const placeRef = useRef<{ page: number; rect: Rect } | null>(null);
  const attachPdf = useCallback((handle: PdfHandle | null) => {
    pdfRef.current = handle;
    const place = placeRef.current;
    if (!handle || !place) return;
    placeRef.current = null;
    handle.showPlace(place.page, place.rect);
  }, []);
  const showPlace = useCallback((page: number, rect: Rect) => {
    if (pdfRef.current) pdfRef.current.showPlace(page, rect);
    else placeRef.current = { page, rect };
  }, []);
  // The comment list load in flight. One runs at a time; `again` asks for one more after it. `touched` names the
  // comments a save was in flight for during the load and `renamed` a rename: the list may predate their answers.
  // `stale`: a send or a deletion went through during the load, so the list may say what is sent as it was before.
  const loadRef = useRef<{ paper: number; again: boolean; touched: Set<string>; renamed: boolean; stale: boolean } | null>(null);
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
  const unsavedTexts = useRef<(carried?: PendingComment | null) => string[]>(() => []);
  // Whether anything the reviewer made is not saved: such text, or a comment that waits for a name or in its banner,
  // which may have no text (a strike-through). `carried` is the one comment a trip to sign in takes along.
  const unsavedWork = useRef<(carried?: PendingComment | null) => boolean>(() => false);
  // Whether this visit saved something the author does not have yet.
  const unsentWork = useRef<() => boolean>(() => false);

  // A link pasted into the address bar, or reached with Back, opens like any other. The browser does not ask before
  // such a change as it does before leaving the page, so the viewer asks, and stays on the paper unless told to go.
  useEffect(() => {
    const onHash = () => {
      const next = readTokenFromHash(window.location.hash);
      if (next === tokenRef.current) return;
      const question = unsavedWork.current() ? t('Open the other paper? Your unsaved text will be lost.')
        : unsentWork.current() ? t('Open the other paper? Your comments on this one are not sent yet.') : '';
      if (question && !window.confirm(question)) {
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
    waitingRef.current = null;
    // No message: the comment stays in its composer, as the reviewer left it. A trip to sign in keeps it too: the
    // page may be on its way to the provider, and nothing says when it stays. What becomes of the comment here takes
    // it off the trip: it is saved, discarded, or its composer closes.
    waiting?.reject(new Error(''));
  }, []);

  /** The paper has its reviewer: a comment waiting for a name is saved as them, and the dialog that asked closes. */
  const settleJoin = useCallback(() => {
    const waiting = joinRef.current;
    if (!waiting) return;
    joinRef.current = null;
    waitingRef.current = null;
    setNameDialog(null);
    waiting.resolve();
  }, []);

  /**
   * Leaves the paper for a full-page screen. Requests still in flight for it are dropped when they answer. Text the
   * reviewer had not saved goes to that screen, and so do the comments they had not sent: a link that has ended takes
   * neither any more, and both can still be copied there.
   */
  const endPaper = useCallback((next: ShareScreenState) => {
    const unsaved = unsavedTexts.current();
    const unsent = commentsRef.current.filter(comment => comment.pending);
    const copies = {
      ...(unsaved.length ? { unsaved } : {}),
      ...(unsent.length ? { unsent: { count: unsent.length, text: unsentText(unsent, (shareRef.current?.versions.length ?? 0) > 1) } } : {}),
    };
    paperRef.current += 1;
    closeNameDialog();
    openingRef.current?.abort();
    openingRef.current = null;
    setOpening(null);
    setShare(null);
    setShown(null);
    setComments([]);
    setBusy({});
    setCards({});
    // Nothing of this paper is left to send.
    setUnsentDeletions(0);
    visitRef.current = { comments: new Set(), deletions: 0 };
    // A load that failed can be tried again, and the comment that came back from signing in is saved then.
    if (next.kind !== 'error') setResumed(null);
    setScreen(next.kind === 'invalid' || next.kind === 'revoked' || next.kind === 'expired' ? { ...next, ...copies } : next);
  }, [closeNameDialog, commentsRef, setBusy, setCards, setComments, setResumed, setShare, setShown, setUnsentDeletions, shareRef]);

  /** Forgets a session the service no longer knows. What is on screen stays; saving it needs a new sign-in. */
  const dropAccount = useCallback((sessionToken: string | undefined) => {
    const current = accountRef.current;
    if (!current || (sessionToken !== undefined && current.sessionToken !== sessionToken)) return;
    // Another tab signed in again since: its account is the browser's, and this tab takes it over from storage.
    const stored = readAccount();
    if (stored && stored.sessionToken !== current.sessionToken) return;
    clearAccount();
    setAccount(null);
    setNotice(signedOutMessage());
  }, [accountRef, setAccount]);

  /**
   * Settles a failed request. 'ended': the share stopped or expired, or the link stopped working, and its screen is
   * shown (also when the paper changed meanwhile), so the caller drops the answer. 'missing': the link works, but
   * the service does not know what the request named. Otherwise the reason to show.
   */
  const settleFailure = useCallback(async (error: unknown, session: Pick<Session, 'paper' | 'linkToken'> & { auth?: ShareAuth }, doing: Parameters<typeof failureReason>[1]): Promise<'ended' | 'missing' | string> => {
    const code = error instanceof ShareApiError ? error.code : 'unknown';
    if (code === 'signed_out') {
      dropAccount(session.auth?.sessionToken);
      // Signing in leaves the page, and text in an editor does not come along: the reviewer is told to keep it.
      return session.paper !== paperRef.current ? 'ended' : doing === 'save' ? t('You were signed out. Copy your text before you sign in again.') : signedOutMessage();
    }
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
  }, [dropAccount, endPaper]);

  // `identify`, which is defined after the list load it starts, and the latest of its runs, which a first comment
  // waits for: it is saved as whoever the reviewer turns out to be.
  const reclaimRef = useRef<((paper: number, linkToken: string, shareId: string) => Promise<void>) | null>(null);
  const identifyRef = useRef<Promise<void> | null>(null);
  const loadComments = useCallback(async () => {
    const paper = paperRef.current;
    const linkToken = tokenRef.current;
    // A guest's token, or the account's session: signed in, the list also says whether the account has commented here.
    const authNow = (): ShareAuth | null => {
      const who = reviewerRef.current, signedIn = accountRef.current;
      if (who && isGuest(who)) return reviewerAuth(who);
      // A session the service ended has nothing to load until the reviewer signs in again.
      return signedIn && (!who || who.sessionToken === signedIn.sessionToken) ? { sessionToken: signedIn.sessionToken } : null;
    };
    if (!linkToken || !shareRef.current || !authNow()) return;
    if (loadRef.current?.paper === paper) {
      loadRef.current.again = true;
      return;
    }
    const load = { paper, again: true, touched: new Set<string>(), renamed: false, reclaimed: false, stale: false };
    loadRef.current = load;
    try {
      while (load.again && paper === paperRef.current) {
        const who: Reviewer | null = reviewerRef.current;
        const auth = authNow();
        if (!auth) return;
        load.again = false;
        load.stale = false;
        load.touched = new Set(Object.keys(busyRef.current));
        load.renamed = nameRequestRef.current !== null;
        if (commentsLoadRef.current === 'error') setCommentsLoad('loading');
        try {
          const listed = await listComments(linkToken, auth);
          if (paper !== paperRef.current) return;
          // Another reviewer took over during the load (another tab's, or the account's): this list is not theirs.
          // Nor is it used when a send or a deletion went through meanwhile: what it says is sent may be older.
          if ((reviewerRef.current?.participantId ?? null) !== (who?.participantId ?? null) || load.stale) {
            load.again = true;
            continue;
          }
          if (auth.sessionToken && listed.participant?.participantId !== who?.participantId) {
            // The account's participant, found by its first list here; or none any more.
            setReviewer(listed.participant && { ...listed.participant, sessionToken: auth.sessionToken });
            if (listed.participant) settleJoin();
          }
          // A comment the reviewer has text for stays even if the server no longer lists it.
          const held = new Set([
            ...Object.keys(cardsRef.current).filter(id => cardsRef.current[id].edit),
            ...Object.keys(pdfDraftsRef.current).filter(id => edited(pdfDraftsRef.current[id]) && pdfDraftsRef.current[id].text.trim()),
          ]);
          if (pdfEditingRef.current) held.add(selectedRef.current);
          setComments(onScreen => mergeLoaded(listed.comments, onScreen, load.touched, held));
          setUnsentDeletions(listed.unsentDeletions);
          setCommentsLoad('ready');
          // The name the server has shows a rename made in another tab.
          const current = reviewerRef.current;
          if (current && listed.participant && !load.renamed && listed.participant.displayName !== current.displayName) {
            const renamed = { ...current, displayName: listed.participant.displayName };
            setReviewer(renamed);
            if (isGuest(renamed)) writeReviewer(shareRef.current!.shareId, renamed);
          }
        } catch (error) {
          const outcome = await settleFailure(error, { paper, linkToken, auth }, 'load');
          if (outcome === 'ended') return;
          // The service no longer knows this browser's guest while an account is signed in: the account took the
          // guest over, and the answer that said so was lost. Asking again is harmless and says who the reviewer
          // is now. Once per load, so a claim that keeps failing ends in the error with its Try again.
          const open = shareRef.current;
          if (outcome === 'missing' && auth.participantToken && accountRef.current && open && !load.reclaimed && reclaimRef.current) {
            load.reclaimed = true;
            identifyRef.current = reclaimRef.current(paper, linkToken, open.shareId);
            await identifyRef.current;
            load.again = true;
            continue;
          }
          // Signed out: the comments on screen stay as they are, with the notice that says why.
          setCommentsLoad(error instanceof ShareApiError && error.code === 'signed_out' ? 'ready' : 'error');
        }
      }
    } finally {
      if (loadRef.current === load) loadRef.current = null;
    }
  }, [accountRef, busyRef, cardsRef, commentsLoadRef, pdfEditingRef, reviewerRef, setComments, setCommentsLoad, setReviewer, settleFailure, settleJoin, shareRef]);

  /** Makes `next` this tab's reviewer: the one it joined as, or the one another tab stored. A comment waiting for a name is saved as them. */
  const adoptReviewer = useCallback((next: Reviewer, keep = false) => {
    const previous = reviewerRef.current;
    setReviewer(next);
    settleJoin();
    if (previous?.participantId === next.participantId) return;
    // The comments on screen were the previous reviewer's, unless the account took them over (`keep`).
    if (!keep) {
      setComments([]);
      setCards({});
      setUnsentDeletions(0);
      visitRef.current = { comments: new Set(), deletions: 0 };
    }
    void loadComments();
  }, [loadComments, reviewerRef, setCards, setComments, setReviewer, settleJoin]);

  /**
   * Finds who a signed-in reviewer is on the open paper: the account's participant. The guest this browser was is
   * handed to the account first and then forgotten here, so its comments are the account's from then on.
   */
  const identify = useCallback(async (paper: number, linkToken: string, shareId: string) => {
    await bootRef.current;
    if (paper !== paperRef.current) return;
    const signedIn = accountRef.current;
    const current = reviewerRef.current;
    // A reviewer storage refused lives in this tab only.
    const guest: GuestReviewer | null = readReviewer(shareId) ?? (current && isGuest(current) ? current : null);
    if (!current && (signedIn || guest)) setCommentsLoad('loading');
    if (!signedIn) {
      // Signing in did not complete: the browser is who it was.
      if (guest && !current) setReviewer(guest);
    } else if (guest) {
      try {
        const { participant } = await claimParticipant(linkToken, signedIn.sessionToken, guest.participantToken);
        if (paper !== paperRef.current) return;
        removeStorage(reviewerKey(shareId));
        if (participant) {
          adoptReviewer({ ...participant, sessionToken: signedIn.sessionToken }, true);
        } else {
          setReviewer(null);
          setCommentsLoad('ready');
        }
        return;
      } catch (error) {
        if (paper !== paperRef.current) return;
        if (error instanceof ShareApiError && error.code === 'signed_out') dropAccount(signedIn.sessionToken);
        // No answer, or refused: this browser stays the guest it was for this paper, and hands over the next time.
        if (!current) setReviewer(guest);
      }
    } else if (current && !isGuest(current) && current.sessionToken !== signedIn.sessionToken) {
      // Signed in again in another tab. The list says who that is here; comments that are not theirs leave with it,
      // except one that holds unsaved text.
      setReviewer(null);
    }
    void loadComments();
  }, [accountRef, adoptReviewer, dropAccount, loadComments, reviewerRef, setCommentsLoad, setReviewer]);
  useEffect(() => {
    reclaimRef.current = identify;
  }, [identify]);

  /** What the service says about accounts: whether it offers sign-in, and whether the session `stored` still lives. */
  const offerKnownRef = useRef(false);
  const applyOffer = useCallback((view: ShareAccountView, stored: SignedIn | null) => {
    offerKnownRef.current = true;
    setSignIn(view.signIn);
    if (!stored || accountRef.current?.sessionToken !== stored.sessionToken) return;
    if (view.account) {
      const next: SignedIn = { sessionToken: stored.sessionToken, name: view.account.name, email: view.account.email };
      writeAccount(next);
      setAccount(next);
    } else {
      dropAccount(stored.sessionToken);
    }
  }, [accountRef, dropAccount, setAccount]);

  // Once per page: turns the provider's answer into a session, and asks the service whether it offers sign-in and
  // whether the stored session still lives.
  useEffect(() => {
    if (bootRef.current) return;
    bootRef.current = (async () => {
      const stored = accountRef.current;
      const offered = fetchAccount(stored?.sessionToken).catch(() => null);
      if (arrival?.code) {
        try {
          const created = await createSession(arrival.code, arrival.verifier);
          const previous = readAccount();
          const next: SignedIn = { sessionToken: created.sessionToken, name: created.account.name, email: created.account.email };
          writeAccount(next);
          setAccount(next);
          if (previous && previous.sessionToken !== next.sessionToken) void deleteSession(previous.sessionToken).catch(() => undefined);
        } catch {
          setNotice(signInFailedMessage());
        }
      } else if (arrival?.failed) {
        setNotice(signInFailedMessage());
      }
      // Offline, or the service failing: sign-in is not offered for now, and the stored session is used as it is.
      const view = await offered;
      if (view) applyOffer(view, stored);
    })();
  }, [accountRef, applyOffer, arrival, setAccount]);

  // Opens the paper for the current link. Everything from the previous one is reset first, so nothing of it can show.
  useEffect(() => {
    const paper = ++paperRef.current;
    closeNameDialog();
    nameRequestRef.current = null;
    setNameBusy(false);
    retryRef.current = null;
    placeRef.current = null;
    revealRef.current = null;
    openingRef.current?.abort();
    openingRef.current = null;
    setOpening(null);
    setShare(null);
    setShown(null);
    pdfDraftsRef.current = {};
    setPdfDrafted(false);
    setReviewer(null);
    setComments([]);
    removedRef.current = new Map();
    setUnsentDeletions(0);
    visitRef.current = { comments: new Set(), deletions: 0 };
    setSendError('');
    setSendStopped(false);
    setSent(false);
    setCommentsLoad('ready');
    setBusy({});
    setCards({});
    // The first paper of the page has no earlier one, and may open with what became of signing in.
    if (paper > 1) setNotice('');
    setDeleted(null);
    setSelectedId('');
    setOutline([]);
    setSection(-1);
    setDrawerOpen(false);
    // A comment that came back from signing in belongs to the paper it was written on.
    if (token !== resumedTokenRef.current) setResumed(null);
    if (!token) {
      setScreen({ kind: 'missing_token' });
      return;
    }

    const controller = new AbortController();
    setScreen({ kind: 'loading' });
    void (async () => {
      const view = await fetchShare(token, controller.signal);
      if (paper !== paperRef.current) return;
      const latest = latestVersion(view.versions);
      if (latest === null) {
        setScreen({ kind: 'not_ready', title: view.title, authorName: view.authorName });
        return;
      }
      // The latest version, unless a comment came back from signing in: it was written on the version the page then
      // showed, which opens again. A newer one is then announced, as if it had just appeared.
      const written = resumedRef.current?.mark.version;
      const first = view.versions.some(version => version.version === written) ? written! : latest;
      versionRef.current = first;
      setKnownLatest(first);
      const stored = readReviewer(view.shareId);
      setShare(view);
      if (accountRef.current || arrival?.code) {
        // Signed in, or about to be: who the reviewer is here comes from the service.
        identifyRef.current = identify(paper, token, view.shareId);
      } else {
        setReviewer(stored);
        if (stored) {
          setCommentsLoad('loading');
          void loadComments();
        }
      }
      const bytes = await fetchPdf(token, first, controller.signal);
      if (paper === paperRef.current) setShown({ version: first, bytes });
    })().catch(error => {
      if (paper !== paperRef.current || (error instanceof DOMException && error.name === 'AbortError')) return;
      const code = error instanceof ShareApiError ? error.code : 'unknown';
      if (code === 'not_found') endPaper({ kind: 'invalid' });
      else if (code === 'revoked' || code === 'expired') endPaper({ kind: code });
      else endPaper({ kind: 'error', message: failureReason(error, 'load') });
    });
    return () => controller.abort();
  }, [token, reloadTick, accountRef, arrival, closeNameDialog, endPaper, identify, loadComments, resumedRef, setBusy, setCards, setComments, setCommentsLoad, setResumed, setReviewer, setShare, setShown]);

  // The share is the author's, so it is read again when the tab comes back to the reviewer and after a send: a newer
  // version may have been shared, or the link ended. A failure that says nothing about the link leaves the paper as it is.
  const refreshingRef = useRef(0);
  const refreshShare = useCallback(async () => {
    const paper = paperRef.current;
    const linkToken = tokenRef.current;
    if (!linkToken || !shareRef.current || refreshingRef.current === paper) return;
    refreshingRef.current = paper;
    try {
      const view = await fetchShare(linkToken);
      if (paper === paperRef.current && JSON.stringify(view) !== JSON.stringify(shareRef.current)) setShare(view);
    } catch (error) {
      const code = error instanceof ShareApiError ? error.code : 'unknown';
      if (paper !== paperRef.current) return;
      if (code === 'not_found') endPaper({ kind: 'invalid' });
      else if (code === 'revoked' || code === 'expired') endPaper({ kind: code });
    } finally {
      if (refreshingRef.current === paper) refreshingRef.current = 0;
    }
  }, [endPaper, setShare, shareRef]);

  // The list is the server's, so it is read again whenever it may have changed without this tab: the tab is shown
  // or focused again (another tab or device may have saved), or the browser is back online.
  const offerAskingRef = useRef(false);
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState !== 'visible') return;
      void loadComments();
      void refreshShare();
      // The service never said whether it offers sign-in (offline or failing when the page loaded): asked again.
      if (offerKnownRef.current || offerAskingRef.current || !bootRef.current) return;
      offerAskingRef.current = true;
      void bootRef.current.then(async () => {
        const stored = accountRef.current;
        applyOffer(await fetchAccount(stored?.sessionToken), stored);
      }).catch(() => undefined).finally(() => {
        offerAskingRef.current = false;
      });
    };
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    window.addEventListener('online', refresh);
    return () => {
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('online', refresh);
    };
  }, [accountRef, applyOffer, loadComments, refreshShare]);

  /**
   * Takes over the account another tab signed in with. Signed out there, what is on screen here stays, and saving it
   * asks to sign in again: nothing the reviewer wrote goes with a session.
   */
  const syncAccount = useCallback(() => {
    const next = readAccount();
    if (next?.sessionToken === accountRef.current?.sessionToken) return;
    setAccount(next);
    const open = shareRef.current, linkToken = tokenRef.current;
    if (next && open && linkToken) identifyRef.current = identify(paperRef.current, linkToken, open.shareId);
  }, [accountRef, identify, setAccount, shareRef]);

  // One browser is one reviewer: a reviewer another tab stored for this share (it joined, or renamed) is this tab's too,
  // and so is the account another tab signed in with.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === ACCOUNT_STORAGE_KEY) syncAccount();
      const open = shareRef.current;
      // Signed in, the reviewer is the account's, whatever a tab stored for the share.
      if (!open || accountRef.current || (event.key !== null && event.key !== reviewerKey(open.shareId))) return;
      const stored = readReviewer(open.shareId);
      if (!stored || sameReviewer(stored, reviewerRef.current)) return;
      adoptReviewer(stored);
    };
    // Back from the provider's page with this page as it was left (the browser kept it): nothing needs bringing
    // back. The provider's page is one Forward away, so the trip stays for its answer.
    const onShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      stayedFromSignIn();
      syncAccount();
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener('pageshow', onShow);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('pageshow', onShow);
    };
  }, [accountRef, adoptReviewer, reviewerRef, shareRef, stayedFromSignIn, syncAccount]);

  /** Starts a comment's request, or returns null while it has one in flight or the paper has no reviewer. */
  const begin = useCallback((clientId: string, kind: CommentBusy): Session | null => {
    const linkToken = tokenRef.current;
    const who = reviewerRef.current;
    if (!linkToken || !who || busyRef.current[clientId]) return null;
    setBusy(current => ({ ...current, [clientId]: kind }));
    loadRef.current?.touched.add(clientId);
    return { paper: paperRef.current, linkToken, auth: reviewerAuth(who) };
  }, [busyRef, reviewerRef, setBusy]);
  const end = useCallback((clientId: string) => {
    setBusy(({ [clientId]: _settled, ...rest }) => rest);
    if (Object.keys(busyRef.current).length === 0) idleRef.current.splice(0).forEach(resolve => resolve());
  }, [busyRef, setBusy]);
  /** Settles once no comment has a request in flight. */
  const whenIdle = useCallback(() => (Object.keys(busyRef.current).length === 0
    ? Promise.resolve()
    : new Promise<void>(resolve => { idleRef.current.push(resolve); })), [busyRef]);

  const removeFromList = useCallback((clientId: string) => {
    setComments(list => list.filter(comment => comment.clientId !== clientId));
    setSelectedId(current => (current === clientId ? '' : current));
  }, [setComments]);

  /**
   * Saves a comment with one PUT: a new `clientId` creates it, an existing one replaces its text. A comment the service
   * keeps deleted stays deleted, and its text is written as a new comment in its place: an edit of a comment another
   * tab deleted (`by` 'edit'), which the reviewer is told, or the undoing of a deletion ('undo'). Resolves with the
   * clientId the comment has, once the server has answered with it. Throws the reason otherwise; the caller keeps the
   * text in its editor to be saved again.
   */
  const saveComment = useCallback(async (clientId: string, mark: ShareGuestCommentPut, by: 'edit' | 'undo' = 'edit'): Promise<string> => {
    const session = begin(clientId, 'saving');
    if (!session) throw new Error(t('Could not save'));
    let savedAs = clientId;
    try {
      await deliveringRef.current;
      const answer = await putCommentFollowing(session.linkToken, session.auth, clientId, mark, by, next => {
        if (session.paper !== paperRef.current) return false;
        if (savedAs !== clientId) end(savedAs);
        savedAs = next;
        begin(savedAs, 'saving');
        return true;
      });
      // Saved, so a trip to sign in that still holds it (the page stayed, or came back) must not bring its old text
      // back over an edit made since.
      keepSignInTripComment(clientId);
      if (session.paper !== paperRef.current) return savedAs;
      // The author does not have what was just saved, so the foot no longer says that everything was sent.
      visitRef.current.comments.add(savedAs);
      if (answer.pending) setSent(false);
      setComments(list => withComment(list, answer, clientId));
      setSelectedId(current => (current === clientId ? savedAs : current));
      // An edit in the comments panel stays with the comment, unless one was begun there already, when a list load had
      // brought it. A deletion that failed no longer matters.
      setCards(({ [clientId]: card, ...rest }) => (card?.edit && !rest[savedAs]?.edit ? { ...rest, [savedAs]: card } : rest));
      if (savedAs !== clientId && by === 'edit') setNotice(t('This comment was deleted in another tab. Your text was added as a new comment.'));
    } catch (error) {
      failuresRef.current += 1;
      const outcome = await settleFailure(error, session, 'save');
      // A guest the service no longer knows may be the account's by now: the list finds out, for the next try.
      if (outcome === 'missing' && session.auth.participantToken && accountRef.current) void loadComments();
      if (outcome !== 'ended') throw new Error(outcome === 'missing' ? t('Could not save') : outcome);
    } finally {
      end(clientId);
      if (savedAs !== clientId) end(savedAs);
    }
    return savedAs;
  }, [accountRef, begin, end, loadComments, setCards, setComments, settleFailure]);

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
    let gone = false;
    try {
      await deliveringRef.current;
      await deleteComment(session.linkToken, session.auth, clientId);
    } catch (error) {
      failuresRef.current += 1;
      const outcome = await settleFailure(error, session, 'delete');
      if (outcome === 'ended') return;
      // A guest the service no longer knows may be the account's by now, with the comment still there: the list finds
      // out, as after a save, and the comment is not shown as deleted.
      if (outcome === 'missing' && session.auth.participantToken && accountRef.current) {
        void loadComments();
        throw new Error(t('Could not delete'));
      }
      if (outcome !== 'missing') throw new Error(outcome);
      gone = true;
    } finally {
      end(clientId);
    }
    if (session.paper !== paperRef.current) return;
    const comment = commentsRef.current.find(item => item.clientId === clientId);
    if (comment) removedRef.current.set(clientId, comment);
    visitRef.current.comments.delete(clientId);
    if (gone) {
      // Deleted already, in another tab: the list says whether the author is still to hear of it.
      void loadComments();
    } else if (comment && comment.sentAt !== null) {
      // The author has this comment until the deletion is sent. One it never had is gone for both.
      visitRef.current.deletions += 1;
      setUnsentDeletions(count => count + 1);
      setSent(false);
      if (loadRef.current) loadRef.current.stale = true;
    }
    removeFromList(clientId);
  }, [accountRef, begin, commentsRef, end, loadComments, removeFromList, settleFailure]);

  /**
   * Makes sure the paper has a reviewer before a first comment is saved. Signed in, they join as the account, under
   * its name. Otherwise the name dialog asks who is commenting, and this waits for it; closing the dialog rejects
   * with no message, so the comment stays where it is.
   */
  const ensureReviewer = useCallback(async (waiting: PendingComment) => {
    if (reviewerRef.current) return;
    await bootRef.current;
    await identifyRef.current;
    if (reviewerRef.current) return;
    const signedIn = accountRef.current;
    if (!signedIn) {
      await new Promise<void>((resolve, reject) => {
        joinRef.current?.reject(new Error(''));
        joinRef.current = { resolve, reject };
        waitingRef.current = waiting;
        setNameError('');
        setSignInError('');
        setNameDialog({ mode: 'join', remembered: storageWritable() });
      });
      return;
    }
    const paper = paperRef.current;
    const linkToken = tokenRef.current;
    if (!linkToken) throw new Error(t('Could not save'));
    try {
      // The service answers with the account's participant here if it has one already, from another device.
      const joined = await createParticipant(linkToken, signedIn.name, signedIn.sessionToken);
      if (paper !== paperRef.current) throw new Error('');
      if (!reviewerRef.current) adoptReviewer({ participantId: joined.participantId, displayName: joined.displayName, sessionToken: signedIn.sessionToken }, true);
    } catch (error) {
      if (!(error instanceof ShareApiError)) throw error;
      const outcome = await settleFailure(error, { paper, linkToken, auth: { sessionToken: signedIn.sessionToken } }, 'name');
      throw new Error(outcome === 'ended' ? '' : outcome === 'missing' ? t('Could not save') : outcome);
    }
  }, [accountRef, adoptReviewer, reviewerRef, settleFailure]);

  const handlePdfCreate = useCallback(async (
    page: number,
    rect: Rect,
    rects: Rect[],
    quote: string,
    comment: string,
    _group?: unknown,
    options?: { kind?: MarkKind; key?: string },
  ) => {
    // Throwing keeps the composer open with its text and shows the message.
    if (bodyTooLong(comment)) throw new Error(bodyLengthMessage());
    // The PDF view names the pages the mark was made on (`pdfKey`), which are the old ones while another version loads.
    const made = Number(options?.key);
    const mark: ShareGuestCommentPut = {
      version: Number.isInteger(made) && made > 0 ? made : versionRef.current,
      kind: toShareKind(options?.kind),
      page,
      rect: normalizeRect(rect),
      rects: normalizeRects(rects),
      quote: normalizeQuote(quote),
      body: normalizeBody(comment),
    };
    if (!reviewerRef.current) {
      // The first comment asks who is commenting; it is saved once the reviewer has joined. Its clientId is chosen
      // now, so that signing in from the name dialog can take the comment along and save it as the same one.
      const place = markPlace(mark);
      const waiting = { clientId: retryRef.current?.place === place ? retryRef.current.clientId : crypto.randomUUID(), mark };
      retryRef.current = { place, clientId: waiting.clientId };
      await ensureReviewer(waiting);
    }
    const clientId = await createComment(mark);
    if (commentsRef.current.some(item => item.clientId === clientId)) setSelectedId(clientId);
  }, [commentsRef, createComment, ensureReviewer, reviewerRef]);

  const handlePdfEditing = useCallback((editing: boolean) => {
    setPdfEditing(editing);
    if (editing) return;
    editingDoneRef.current.splice(0).forEach(resolve => resolve());
    // A composer that closed gave up its comment: a trip to sign in no longer brings it back, and the next one is a
    // new comment.
    if (retryRef.current) keepSignInTripComment(retryRef.current.clientId);
    retryRef.current = null;
  }, [setPdfEditing]);

  const handleNameSubmit = useCallback(async (displayName: string) => {
    const paper = paperRef.current;
    const linkToken = tokenRef.current;
    const open = shareRef.current;
    if (!linkToken || !open || !nameDialog || nameRequestRef.current) return;
    const renaming = nameDialog.mode === 'rename' ? reviewerRef.current : null;
    // Signed in from another tab while the dialog was open: the reviewer joins as the account.
    const signedIn = renaming ? null : accountRef.current;
    const request = {};
    nameRequestRef.current = request;
    if (loadRef.current) loadRef.current.renamed = true;
    setNameBusy(true);
    setNameError('');
    try {
      if (renaming) {
        const renamed = { ...renaming, displayName: (await renameParticipant(linkToken, reviewerAuth(renaming), displayName)).displayName };
        if (paper !== paperRef.current) return;
        if (isGuest(renamed)) writeReviewer(open.shareId, renamed);
        setReviewer(renamed);
        setNameDialog(null);
        return;
      }
      if (signedIn) {
        const created = await createParticipant(linkToken, displayName, signedIn.sessionToken);
        if (paper !== paperRef.current) return;
        adoptReviewer({ participantId: created.participantId, displayName: created.displayName, sessionToken: signedIn.sessionToken }, true);
        return;
      }
      const joined = await joinShare(open.shareId, async () => {
        const created = await createParticipant(linkToken, displayName);
        // Without a session the service always answers with the guest's token.
        if (!created.participantToken) throw new ShareApiError(0, 'unknown', 'The share service answered with something unexpected.');
        return { participantId: created.participantId, participantToken: created.participantToken, displayName: created.displayName };
      });
      if (paper !== paperRef.current) return;
      // The dialog promised later edits, and storage then refused the reviewer.
      if (!joined.stored && nameDialog.remembered) setNotice(unstoredMessage());
      adoptReviewer(joined.reviewer);
    } catch (error) {
      const auth = renaming ? reviewerAuth(renaming) : signedIn && { sessionToken: signedIn.sessionToken };
      const outcome = await settleFailure(error, { paper, linkToken, ...(auth ? { auth } : {}) }, 'name');
      if (outcome !== 'ended') setNameError(outcome === 'missing' ? t('Could not save') : outcome);
    } finally {
      if (nameRequestRef.current === request) {
        nameRequestRef.current = null;
        setNameBusy(false);
      }
    }
  }, [accountRef, adoptReviewer, nameDialog, reviewerRef, setReviewer, settleFailure, shareRef]);

  /**
   * Sends the reviewer to the account provider. The page is left, so a first comment waiting for a name travels with
   * the trip and is saved on the way back; other unsaved text would be lost, which is asked about first.
   */
  const startSignIn = useCallback(async () => {
    const linkToken = tokenRef.current;
    if (!signIn || !linkToken || leavingRef.current) return;
    const pending = waitingRef.current ?? (resumedRef.current && { clientId: resumedRef.current.clientId, mark: resumedRef.current.mark });
    // One comment travels. Whatever else is unsaved does not: a second comment beside the one in the banner, a draft.
    if ((Object.keys(busyRef.current).length || unsavedWork.current(pending || null)) && !window.confirm(t('Sign in now? Your unsaved text will be lost.'))) return;
    leavingRef.current = true;
    setLeaving(true);
    const trip: SignInTrip = { state: randomSecret(16), verifier: randomSecret(32), linkToken, ...(pending ? { pending } : {}) };
    const url = await signInUrl(signIn, trip, window.location.origin).catch(() => null);
    if (!url || !writeSignInTrip(trip)) {
      leavingRef.current = false;
      setLeaving(false);
      setSignInError(t('Sign-in is not available in this browser.'));
      return;
    }
    window.location.assign(url);
    // A navigation the reviewer stopped leaves this page as it is, and no event says so: sign-in is offered again.
    leaveTimerRef.current = window.setTimeout(stayedFromSignIn, SIGN_IN_LEAVE_MS);
  }, [busyRef, resumedRef, signIn, stayedFromSignIn]);

  /** Signs out here and on the service. The reviewer's comments stay with the paper, under their account. */
  const signOut = useCallback(() => {
    const signedIn = accountRef.current;
    if (!signedIn) return;
    if ((Object.keys(busyRef.current).length || unsavedWork.current()) && !window.confirm(t('Sign out now? Your unsaved text will be lost.'))) return;
    // A session the service could not be told about runs out on its own; this browser no longer has its token.
    void deleteSession(signedIn.sessionToken).catch(() => undefined);
    clearAccount();
    setAccount(null);
    closeNameDialog();
    setReviewer(null);
    setComments([]);
    setCards({});
    setDeleted(null);
    setResumed(null);
    setSelectedId('');
    pdfDraftsRef.current = {};
    setPdfDrafted(false);
    // What is not sent stays with the account, to be sent after signing in again. Signing out sends nothing.
    setUnsentDeletions(0);
    visitRef.current = { comments: new Set(), deletions: 0 };
    setSendError('');
    setSendStopped(false);
    setSent(false);
  }, [accountRef, busyRef, closeNameDialog, setAccount, setCards, setComments, setDeleted, setResumed, setReviewer]);

  /**
   * Saves the comment that came back from signing in: as the account when signing in worked, and otherwise once the
   * reviewer gives a name, as it would have been. A failure keeps it, with the reason, to be saved again or discarded.
   */
  const saveResumed = useCallback(async () => {
    const pending = resumedRef.current;
    if (!pending || pending.saving) return;
    setResumed({ clientId: pending.clientId, mark: pending.mark, saving: true });
    try {
      await ensureReviewer(pending);
      const savedAs = await saveComment(pending.clientId, pending.mark);
      setResumed(null);
      // Opened where it is on the version on screen. On another version only, it is listed under that heading.
      const saved = commentsRef.current.find(item => item.clientId === savedAs);
      const place = saved && placeOn(saved, versionRef.current);
      if (place) {
        setSelectedId(savedAs);
        showPlace(place.page, place.rect);
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      setResumed(current => current && { clientId: current.clientId, mark: current.mark, ...(reason ? { error: reason } : {}) });
    }
  }, [commentsRef, ensureReviewer, resumedRef, saveComment, setResumed, showPlace]);

  // Once per load of the paper: a load that failed and was tried again saves the comment after all.
  const resumeStartedRef = useRef(0);
  useEffect(() => {
    if (!share || !resumedRef.current || resumeStartedRef.current === paperRef.current) return;
    resumeStartedRef.current = paperRef.current;
    void saveResumed();
  }, [resumedRef, saveResumed, share]);

  // The comment that came back is saved, discarded or gone with its paper: a trip that is still open (the provider's
  // page is one Forward away) no longer brings it. The banner's buttons, and the name dialog it opens, go away with
  // what they did, and focus would be left on the page itself: it goes to the banner while the comment still waits,
  // and to the comments button once it does not.
  const resumedSaveRef = useRef<HTMLButtonElement>(null);
  const hadResumedRef = useRef<string | null>(null);
  useEffect(() => {
    const had = hadResumedRef.current;
    hadResumedRef.current = resumed?.clientId ?? null;
    if (!had) return;
    if (!resumed) keepSignInTripComment(had);
    if (document.activeElement && document.activeElement !== document.body) return;
    if (!resumed) toggleRef.current?.focus();
    else if (!resumed.saving && !nameDialog) resumedSaveRef.current?.focus();
  }, [nameDialog, resumed]);

  const openIdentity = useCallback(() => {
    setNameError('');
    setSignInError('');
    setNameDialog({ mode: reviewerRef.current ? 'rename' : 'account', remembered: true });
  }, [reviewerRef]);
  // From the hint that offers an account: the account alone, so Enter does not rename the reviewer instead.
  const openAccount = useCallback(() => {
    setSignInError('');
    setNameDialog({ mode: 'account', remembered: true });
  }, []);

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

  /** Saves every edit open in the panel that has no request in flight. Each result is false when its edit stays open. */
  const saveOpenEdits = useCallback(() => commentsRef.current.flatMap(comment => {
    const edit = cardsRef.current[comment.clientId]?.edit;
    if (!edit || busyRef.current[comment.clientId]) return [];
    if (edit.text.trim() || comment.kind === 'delete') return [handleCardSave(comment, edit)];
    setCard(comment.clientId, null);
    return [];
  }), [busyRef, cardsRef, commentsRef, handleCardSave, setCard]);

  // A click elsewhere saves an edit in the panel. One still open when the panel closes (Escape or the back gesture
  // in the drawer, or the window crossing its width) is saved the same way.
  const handlePanelLeave = useCallback(() => {
    void saveOpenEdits();
  }, [saveOpenEdits]);

  /**
   * Sends: the author gets everything the reviewer has that it does not have yet. What is still being written is
   * saved first, so a send delivers what is on screen, and a save that fails stops it. Until the service has answered,
   * nothing counts as sent; a send that fails changes nothing and can be repeated.
   */
  const handleSend = useCallback(async () => {
    if (sendingRef.current) return;
    const paper = paperRef.current;
    sendingRef.current = true;
    setSending(true);
    setSendError('');
    setSendStopped(false);
    try {
      const failures = failuresRef.current;
      const noteSaved = await pdfRef.current?.save() !== false;
      const editsSaved = await Promise.all(saveOpenEdits());
      await whenIdle();
      if (paper !== paperRef.current) return;
      if (!noteSaved || editsSaved.includes(false) || failuresRef.current !== failures) {
        setSendStopped(true);
        return;
      }
      const linkToken = tokenRef.current;
      const who = reviewerRef.current;
      // Saving what was open can leave nothing to deliver: an edit that put back the text the author has. The foot
      // then has nothing to say, and the panel gives the keyboard its heading.
      if (!linkToken || !who || unsentCount(commentsRef.current, unsentDeletionsRef.current) === 0) return;
      const session: Session = { paper, linkToken, auth: reviewerAuth(who) };
      const request = sendComments(linkToken, session.auth);
      deliveringRef.current = request.then(() => undefined, () => undefined);
      try {
        const answer = await request;
        if (paper !== paperRef.current) return;
        // Everything listed is the author's now. The list is read again, and shows the state the service has.
        setComments(list => afterSend(list, answer.sentAt));
        setUnsentDeletions(0);
        visitRef.current = { comments: new Set(), deletions: 0 };
        if (loadRef.current) loadRef.current.stale = true;
        setSent(true);
        void loadComments();
        // The author may have shared a version while the reviewer wrote: a send is a moment to hear of it.
        void refreshShare();
      } catch (error) {
        const signedOut = error instanceof ShareApiError && error.code === 'signed_out';
        const outcome = await settleFailure(error, session, 'send');
        if (outcome === 'ended') return;
        // A guest the service no longer knows may be the account's by now: the list finds out, for the next try.
        if (outcome === 'missing' && session.auth.participantToken && accountRef.current) void loadComments();
        // Signed out: the notice above the paper says so, and how to go on.
        setSendError(sendFailure(outcome === 'missing' || signedOut ? '' : outcome));
      } finally {
        deliveringRef.current = null;
      }
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }, [accountRef, commentsRef, loadComments, refreshShare, reviewerRef, saveOpenEdits, setComments, setUnsentDeletions, settleFailure, unsentDeletionsRef, whenIdle]);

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

  /**
   * Undoes a deletion, and returns the clientId the comment has. A comment the author has comes back as itself while
   * its deletion is not sent: the service takes the deletion back, and a send then has nothing to deliver for it. Any
   * other comment stays deleted (the author never had it, or has its deletion by now) and is written again as a new one.
   */
  const restoreComment = useCallback(async (comment: ShareGuestCommentPut & { clientId: string; sentAt?: string | null }) => {
    const paper = paperRef.current;
    const again = await nextClientId(comment.clientId, 'undo');
    // Back already, by an Undo whose answer was lost or from another tab: it is not written again over what the
    // reviewer made of it since.
    const back = commentsRef.current.find(item => item.clientId === comment.clientId || item.clientId === again);
    if (back) return back.clientId;
    const asked = await undoClientId(comment);
    const savedAs = await saveComment(asked, markOf(comment), 'undo');
    if (paper !== paperRef.current) return savedAs;
    if (savedAs === comment.clientId) {
      // The deletion is taken back, so it is no longer among what a send delivers.
      visitRef.current.deletions = Math.max(0, visitRef.current.deletions - 1);
      setUnsentDeletions(count => Math.max(0, count - 1));
      if (loadRef.current) loadRef.current.stale = true;
    } else if (asked === comment.clientId && unsentDeletionsRef.current > 0) {
      // The service kept it deleted, so its deletion was sent, and not from here: the list says what is left to send.
      void loadComments();
    }
    return savedAs;
  }, [commentsRef, loadComments, saveComment, setUnsentDeletions, unsentDeletionsRef]);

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

  /**
   * Shows another version of the paper, once the note open on the PDF is saved and the version has downloaded. The
   * version on screen stays until then, and stays for good when the download fails, which a notice says. `reveal` is
   * a comment to open on the new pages. Choosing the version on screen gives up a download that is under way.
   */
  const openVersion = useCallback(async (target: number, reveal?: string) => {
    const paper = paperRef.current;
    const linkToken = tokenRef.current;
    if (!linkToken || !shownRef.current) return;
    openingRef.current?.abort();
    openingRef.current = null;
    setOpening(null);
    if (target === shownRef.current.version) return;
    // A note being written belongs to the pages it is on: it is saved there first, and stays open if that fails.
    if (await pdfRef.current?.save() === false || paper !== paperRef.current || openingRef.current) return;
    const controller = new AbortController();
    const current = () => paper === paperRef.current && openingRef.current === controller;
    openingRef.current = controller;
    setOpening(target);
    try {
      const bytes = await fetchPdf(linkToken, target, controller.signal);
      // A note begun while the PDF downloaded is finished on the pages it was begun on.
      while (current() && pdfEditingRef.current) await new Promise<void>(resolve => { editingDoneRef.current.push(resolve); });
      if (!current()) return;
      versionRef.current = target;
      revealRef.current = reveal ?? null;
      setSelectedId('');
      setShown({ version: target, bytes });
      const latest = latestVersion(shareRef.current?.versions ?? []);
      if (target === latest) setKnownLatest(latest);
    } catch (error) {
      if (!current()) return;
      const outcome = await settleFailure(error, { paper, linkToken }, 'load');
      if (outcome === 'ended') return;
      const failed = t('Could not open version {n}.', { n: target });
      setNotice(outcome === 'missing' ? failed : `${failed} ${outcome}`);
    } finally {
      if (openingRef.current === controller) {
        openingRef.current = null;
        setOpening(null);
      }
    }
  }, [pdfEditingRef, setShown, settleFailure, shareRef, shownRef]);

  // Once the new version is on screen: the comment it was opened for is shown on its pages. The keyboard is given the
  // version menu when the control that asked has gone with the switch (the notice's button, a card that moved).
  const shownVersion = shown?.version ?? 0;
  const previousVersionRef = useRef(0);
  useEffect(() => {
    const previous = previousVersionRef.current;
    previousVersionRef.current = shownVersion;
    const reveal = revealRef.current;
    revealRef.current = null;
    if (!previous || !shownVersion || previous === shownVersion) return;
    const comment = reveal ? commentsRef.current.find(item => item.clientId === reveal) : undefined;
    const place = comment && placeOn(comment, shownVersion);
    if (comment && place) {
      setSelectedId(comment.clientId);
      showPlace(place.page, place.rect);
    }
    if (!document.activeElement || document.activeElement === document.body) (versionMenuRef.current ?? toggleRef.current)?.focus();
  }, [commentsRef, showPlace, shownVersion]);

  const handleSelect = useCallback(async (comment: ShareGuestComment) => {
    const place = placeOn(comment, versionRef.current);
    if (!place) {
      // On another version only: that version opens, with the comment shown on it.
      setDrawerOpen(false);
      await openVersion(comment.version, comment.clientId);
      return;
    }
    if (!await select(comment.clientId)) return;
    setDrawerOpen(false);
    pdfRef.current?.showPlace(place.page, place.rect);
  }, [openVersion, select]);

  const noteActions = useMemo<PdfNoteActions>(() => ({
    // The popover's main action saves the text; nothing here is sent to a task.
    has: () => true,
    toggle: () => {},
    remove: (note: Annotation) => removeComment(note.id),
    restore: async (note: Annotation) => {
      // The comment as it was made: on the version it belongs to, at its own mark. The note on the page may have
      // stood at a placement, which the author's Papilot finds again for the comment that comes back.
      const removed = removedRef.current.get(note.id);
      const clientId = await restoreComment(removed ?? {
        clientId: note.id, version: versionRef.current, kind: toShareKind(note.kind), page: note.page, rect: note.rect, rects: note.rects ?? [], quote: note.quote, body: note.comment,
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

  // The comments as the version on screen shows them: those with a place on it are marked on its pages.
  const listed = useMemo(() => commentsOn(comments, shownVersion), [comments, shownVersion]);
  const pdfNotes = useMemo(() => listed.here.map(({ comment, number, place }) => ({ note: commentToAnnotation(comment, place ?? comment), number })), [listed]);

  const shownCards = comments.flatMap(comment => cards[comment.clientId] ?? []);
  // A send that stopped at a save says so while a comment still shows it: text that is not saved, or the reason on
  // its card. Once the last of them is saved, discarded or deleted, the foot has nothing left to point at.
  const unsettled = shownCards.some(card => Boolean(card.error) || edited(card.edit)) || pdfDrafted || pdfEditing;
  const wasUnsettledRef = useRef(unsettled);
  useEffect(() => {
    const was = wasUnsettledRef.current;
    wasUnsettledRef.current = unsettled;
    if (was && !unsettled) setSendStopped(false);
  }, [unsettled]);
  // Every text that is not saved, or, with `carried`, every one but the comment a trip to sign in takes along.
  unsavedTexts.current = carried => {
    const edits = commentsRef.current.flatMap(({ clientId }) => [cardsRef.current[clientId]?.edit, pdfDraftsRef.current[clientId]].filter(edited));
    // A comment that came back from signing in is in no editor: it counts until it is saved or discarded. The comment
    // carried is that one, or else the new one whose composer is waiting for a name.
    const banner = resumedRef.current;
    const bannerCarried = Boolean(carried && banner && carried.clientId === banner.clientId);
    return [...edits.map(edit => edit.text), carried && !bannerCarried ? '' : newNoteText(), bannerCarried ? '' : banner?.mark.body ?? ''].filter(text => text);
  };
  unsavedWork.current = carried => unsavedTexts.current(carried).length > 0
    || [waitingRef.current, resumedRef.current].some(comment => comment !== null && comment.clientId !== carried?.clientId);
  // What this visit made and the author does not have: a comment it saved that is still pending, or a deletion of a
  // comment the author has. Comments left unsent by an earlier visit are not this visit's to ask about.
  unsentWork.current = () => (unsentDeletionsRef.current > 0 && visitRef.current.deletions > 0)
    || commentsRef.current.some(comment => comment.pending && visitRef.current.comments.has(comment.clientId));
  // Leaving the page asks first while a save is in flight, text is not saved, or this visit's work is not sent. The
  // listener is there only when one of them may be so. Each change to what the visit made also changes the comments
  // or the count of deletions, so this is read again when it matters.
  const mayAsk = Object.keys(busy).length > 0 || shownCards.some(card => edited(card.edit)) || pdfDrafted || pdfEditing || resumed !== null || nameDialog?.mode === 'join'
    || sending || (unsentDeletions > 0 && visitRef.current.deletions > 0) || comments.some(comment => comment.pending && visitRef.current.comments.has(comment.clientId));
  useEffect(() => {
    if (!mayAsk) return;
    const ask = (event: BeforeUnloadEvent) => {
      // Leaving to sign in was the reviewer's choice, made knowing what is unsaved. Signing in sends nothing, and
      // what is saved is there on the way back.
      if (leavingRef.current) return;
      if (Object.keys(busyRef.current).length || sendingRef.current || unsavedWork.current() || unsentWork.current()) event.preventDefault();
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

  if (!share || !shown) {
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
  // Signed in before the first comment here, the reviewer is known by their account's name.
  const author: Author | null = reviewer
    ? { id: shareAuthorId(share.shareId, reviewer.participantId), name: reviewer.displayName, kind: 'guest' }
    : account && { id: 'account', name: account.name, kind: 'guest' };
  const noticeNode = notice && (
    <div className="share-banner" role="alert">
      <Icon name="info" size={14}/>
      <span>{notice}</span>
      {/* The button goes with its notice: the keyboard is given the comments button, as when the banner below goes.
          Shown in the comments sheet, which is modal, that button is out of reach: the sheet's heading takes it. */}
      <button
        type="button"
        className="icon-button"
        aria-label={t('Close')}
        onClick={event => {
          const heading = event.currentTarget.closest('dialog')?.querySelector<HTMLElement>('h2');
          setNotice('');
          (heading ?? toggleRef.current)?.focus();
        }}
      >
        <Icon name="close" size={14}/>
      </button>
    </div>
  );

  // A version the author shared since the page opened. The page stays on the one the reviewer is reading until they
  // open the new one; closing the notice leaves it in the version menu. The notice waits while a note is being
  // written on the PDF: a bar above the paper resizes it, and the PDF view lays its pages out again, which takes the
  // keyboard from the note.
  const latest = latestVersion(share.versions) ?? shown.version;
  const newer = latest > knownLatest && latest !== shown.version ? latest : 0;
  const versionNode = newer > 0 && !pdfEditing && (
    <div className="share-banner share-version-notice" role="status">
      <Icon name="info" size={14}/>
      {/* The button wraps under the text where both do not fit, and the close button keeps its corner. */}
      <div className="share-banner-body">
        <span>{t('The author shared version {n}.', { n: newer })}</span>
        <button
          type="button"
          className="button secondary compact"
          aria-disabled={opening === newer}
          onClick={() => {
            if (opening === newer) return;
            setDrawerOpen(false);
            void openVersion(newer);
          }}
        >
          {t('Open version {n}', { n: newer })}
        </button>
      </div>
      <button
        type="button"
        className="icon-button"
        aria-label={t('Close')}
        onClick={event => {
          const heading = event.currentTarget.closest('dialog')?.querySelector<HTMLElement>('h2');
          setKnownLatest(newer);
          (heading ?? versionMenuRef.current ?? toggleRef.current)?.focus();
        }}
      >
        <Icon name="close" size={14}/>
      </button>
    </div>
  );

  // The comment that came back from signing in, while nothing is saving it and no dialog asks for its name.
  const resumedNode = resumed && !resumed.saving && !nameDialog && (
    <div className="share-banner share-resumed" role="alert">
      <Icon name="info" size={14}/>
      <span>
        {t('Your comment is not saved yet.')}{resumed.error ? ` ${resumed.error}` : ''}
        {resumed.mark.body && <q>{resumed.mark.body}</q>}
      </span>
      <span className="share-banner-actions">
        <button ref={resumedSaveRef} type="button" className="button secondary compact" onClick={() => void saveResumed()}>{t('Save comment')}</button>
        <button type="button" className="button secondary compact" onClick={() => setResumed(null)}>{t('Discard')}</button>
      </span>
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

  // What a send would deliver. While there is any, the panel's foot counts it and has the button that sends.
  const unsent = unsentCount(comments, unsentDeletions);
  const expires = Date.parse(share.expiresAt);
  const commentsPanel = (
    <CommentsPanel
      here={listed.here}
      elsewhere={listed.elsewhere}
      send={unsent > 0 ? {
        count: unsent,
        deletions: unsentDeletions > 0,
        // The day the link stops working, with the time once that is less than two days away.
        until: formatWhen(share.expiresAt, expires - Date.now() < 48 * 60 * 60 * 1000),
        sending,
        error: sendStopped ? t('One of your comments is not saved.') : sendError,
        onSend: handleSend,
      } : null}
      sent={sent}
      activeId={selectedId}
      busy={busy}
      cards={cards}
      reviewer={author}
      identityLabel={!reviewer ? t('Your account') : signIn || account ? t('Your name and account') : t('Change your name')}
      // Where sign-in is offered and no one is commenting yet, the name's place offers it: a reviewer who signed in
      // on another device finds their comments that way.
      canSignIn={signIn !== null && !account && !reviewer}
      // Once a guest has a comment, the panel says once what an account would change.
      signInHint={signIn !== null && !account && reviewer !== null && isGuest(reviewer) && comments.length > 0 && commentsLoad === 'ready' && !hintDismissed}
      onDismissSignInHint={() => {
        dismissSignInHint();
        setHintDismissed(true);
      }}
      loadState={commentsLoad}
      // Nothing is left to undo once the comment is back, as when a list load brings it after Undo's answer was lost.
      deleted={deleted !== null && (deleted.edit !== undefined || !comments.some(comment => comment.clientId === deleted.restoredAs || comment.clientId === deleted.comment.clientId))}
      undoing={undoing}
      // The drawer is modal, so a notice behind it would be neither seen nor announced.
      notice={narrow && drawerOpen ? <>{noticeNode}{versionNode}</> : null}
      onReload={() => void loadComments()}
      onSelect={handleSelect}
      onCardChange={setCard}
      onSave={handleCardSave}
      onDelete={handleCardDelete}
      onUndoDelete={handleUndoDelete}
      onLeave={handlePanelLeave}
      onIdentity={openIdentity}
      onAccount={openAccount}
      onClose={() => (narrow ? setDrawerOpen(false) : setSidebarOpen(false))}
    />
  );

  const heading = (
    <>
      <div className="share-heading">
        <h1 title={share.title}>{share.title}</h1>
        {share.authorName && <span>{t('Shared by {author}', { author: share.authorName })}</span>}
      </div>
      <VersionMenu
        options={versionOptions(share.versions)}
        shown={shown.version}
        opening={opening}
        selectRef={versionMenuRef}
        onOpen={version => void openVersion(version)}
      />
    </>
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
      {!(narrow && drawerOpen) && versionNode}
      {resumedNode}
      {failedNode}

      <div className="share-body">
        <main className="share-pdf-pane">
          <Suspense fallback={<div className="review-loading"><p role="status">{t('Opening the PDF…')}</p></div>}>
            <PdfView
              ref={attachPdf}
              // Each version is a document of its own; new marks name the version whose pages they were made on.
              url={`share:${share.shareId}:${shown.version}`}
              pdfKey={String(shown.version)}
              data={shown.bytes}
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
        account={signIn || account ? {
          signedIn: account && (account.email ?? account.name),
          canSignIn: signIn !== null,
          leaving,
          error: signInError,
          onSignIn: () => void startSignIn(),
          onSignOut: signOut,
        } : undefined}
        onSubmit={handleNameSubmit}
        onClose={closeNameDialog}
      />
    </div>
  );
}
