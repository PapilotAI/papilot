import { useEffect, useId, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import type { ShareGuestComment } from '../../share-contract.ts';
import type { Author } from '../../shared.ts';
import { Icon } from '../icons.tsx';
import { NoteQuote } from '../note-content.tsx';
import { NoteAuthorAvatar } from '../note-author.tsx';
import '../note-controls.css';
import { PdfNoteCard, type NoteDraft } from '../pdf-suggestion.tsx';
import { t, tn } from '../i18n.ts';
import { commentToAnnotation, sendState, type ListedComment } from './comment-model.ts';
import { SharedWithPapilotLink } from './state-screen.tsx';

export type CommentsLoadState = 'loading' | 'ready' | 'error';

/** The request in flight for a comment. */
export type CommentBusy = 'saving' | 'deleting';

/**
 * What the panel holds for a comment besides the comment itself: an edit in progress and why the last save or
 * delete failed. The viewer keeps these, so an edit survives its card, or the whole panel, leaving the screen and
 * coming back.
 */
export interface CardState {
  edit?: NoteDraft;
  error?: string;
}

/** What the panel's foot needs to offer a send. */
export interface SendOffer {
  /** How many changes a send would deliver. */
  count: number;
  /** Whether deletions are among them: they are changes, not comments. */
  deletions: boolean;
  /** Until when the link works, and so until when a send is possible. */
  until: string;
  sending: boolean;
  /** Why the last send did not go through. */
  error: string;
  /** Settles when the send has ended, however it went. */
  onSend: () => Promise<void>;
}

/**
 * Where a comment is, and what marks it when it quotes no text. On the version on screen that is its page there, and
 * the version it comes from when that is another one. A comment that is on other versions only names its own.
 */
function commentWhere({ comment, place }: ListedComment): string {
  const page = t('Page {n}', { n: (place ?? comment).page + 1 });
  const mark = comment.quote ? page : `${page} · ${comment.kind === 'point' ? t('Sticky note') : t('Marked region')}`;
  // The version leads: the line is cut short where the card is narrow, and the version is what the reviewer needs of it.
  if (!place) return `${t('Version {n}', { n: comment.version })} · ${mark}`;
  return place.from === null ? mark : `${t('From version {n}', { n: place.from })} · ${mark}`;
}

/** One comment, on the card the workspace lists its notes with. */
function CommentRow({
  item,
  active,
  busy,
  state,
  onSelect,
  onChange,
  onSave,
  onDelete,
}: {
  item: ListedComment;
  active: boolean;
  busy: CommentBusy | undefined;
  state: CardState | undefined;
  onSelect: () => void;
  onChange: (next: CardState | null) => void;
  onSave: (edit: NoteDraft) => Promise<boolean>;
  onDelete: () => void;
}) {
  const { comment, number, place } = item;
  const edit = state?.edit ?? null;
  const where = commentWhere(item);
  const unsent = sendState(comment);
  // The number is the control that shows the passage; a click on the quote beside it does the same.
  const show = (event: MouseEvent<HTMLElement>) => {
    if (event.target instanceof Element && event.target.closest('button')) return;
    if (window.getSelection()?.isCollapsed === false) return;
    onSelect();
  };
  // A deletion brings the next card's Delete under the pointer, where a double-click's second click would press it.
  const oneDelete = (event: MouseEvent<HTMLElement>) => {
    if (event.detail > 1 && event.target instanceof Element && event.target.closest('.pdf-note-delete')) event.stopPropagation();
  };
  return (
    <li className={active ? 'active' : undefined} data-note={comment.clientId} aria-busy={busy ? 'true' : undefined} onClickCapture={oneDelete}>
      <PdfNoteCard
        inline
        note={commentToAnnotation(comment, place ?? comment)}
        number={number}
        index={0}
        total={1}
        selected={false}
        busy={Boolean(busy)}
        error={busy ? '' : state?.error ?? ''}
        draft={edit}
        onDraftChange={draft => onChange(draft && { edit: draft })}
        onSave={body => onSave({ base: edit?.base ?? comment.body, text: body })}
        onDismiss={onDelete}
        saveLabel={t('Save comment')}
        header={
          <div className="note-card-context" onClick={show}>
            <div className="note-head">
              {/* A comment that is on another version only is shown there: its number opens that version. */}
              <button
                type="button"
                className="note-number"
                aria-label={place ? t('Show note {n} on the page', { n: number }) : t('Open version {version} to show note {n}', { version: comment.version, n: number })}
                aria-current={active ? 'true' : undefined}
                onClick={onSelect}
              >
                {number}
              </button>
              <span className="note-where" title={where}>{where}</span>
              {/* In a row that is there anyway: a line of its own would move the cards below it with every save. A
                  comment at rest says only what the author does not have of it; one the author has says nothing. */}
              {busy ? <span className="share-comment-status" role="status">{busy === 'deleting' ? t('Deleting…') : t('Saving…')}</span>
                : unsent !== 'sent' && <span className="share-comment-status share-comment-unsent" data-unsent={unsent}>{unsent === 'new' ? t('Not sent') : t('Edited, not sent')}</span>}
            </div>
            {comment.quote && <NoteQuote text={comment.quote} kind={comment.kind ?? undefined}/>}
          </div>
        }
      />
    </li>
  );
}

export function CommentsPanel({
  here,
  elsewhere,
  send,
  sent,
  activeId,
  busy,
  cards,
  reviewer,
  identityLabel,
  canSignIn,
  signInHint,
  loadState,
  deleted,
  undoing,
  notice,
  onReload,
  onSelect,
  onCardChange,
  onSave,
  onDelete,
  onUndoDelete,
  onLeave,
  onIdentity,
  onSignIn,
  onDismissSignInHint,
  onClose,
}: {
  /** The comments with a place on the version on screen, */
  here: ListedComment[];
  /** and those that are on other versions only. */
  elsewhere: ListedComment[];
  /** What a send would deliver, while there is anything: the foot then counts it and has the button. */
  send: SendOffer | null;
  /** Whether a send went through and nothing has been written since. */
  sent: boolean;
  activeId: string;
  busy: Record<string, CommentBusy>;
  cards: Record<string, CardState>;
  /** The reviewer, as the author sees them. */
  reviewer: Author | null;
  /** What the reviewer's name opens: their name, and their account where the service has accounts. */
  identityLabel: string;
  /** No one is commenting yet and signing in is offered: the name's place offers it. */
  canSignIn: boolean;
  /** Says that the comments belong to this browser, and offers signing in, until it is closed once. */
  signInHint: boolean;
  loadState: CommentsLoadState;
  /** Whether a comment was deleted here and can be brought back. */
  deleted: boolean;
  /** Whether it is being brought back. */
  undoing: boolean;
  notice: ReactNode;
  onReload: () => void;
  onSelect: (comment: ShareGuestComment) => void;
  onCardChange: (clientId: string, next: CardState | null) => void;
  onSave: (comment: ShareGuestComment, edit: NoteDraft) => Promise<boolean>;
  onDelete: (comment: ShareGuestComment) => void;
  /** Resolves with the clientId the comment came back with, or nothing when it did not. */
  onUndoDelete: () => Promise<string | undefined>;
  /** The panel is leaving the screen, with whatever is being edited in it. */
  onLeave: () => void;
  /** Opens the dialog with the reviewer's name and account. */
  onIdentity: () => void;
  onSignIn: () => void;
  onDismissSignInHint: () => void;
  onClose: () => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const otherId = useId();
  const offerId = useId();
  const disclosure = t('When you sign in, the author sees your email with your comments.');
  // In the order they are listed, and so in the order of their numbers.
  const comments = [...here, ...elsewhere].map(item => item.comment);
  const leave = useRef(onLeave);
  leave.current = onLeave;
  useEffect(() => () => leave.current(), []);

  // A panel that opens on a comment that is not saved shows it. The drawer is in view only once its own effect opened it.
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const list = listRef.current;
      (list?.querySelector('.pdf-note-input') ?? list?.querySelector('.inline-error'))?.closest('li')?.scrollIntoView({ block: 'nearest' });
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  // The control that holds focus in a card, and the card's place in the list. A request disables the card's buttons,
  // which drops focus to the page: it goes back to the control once the request settles, or, when that deleted the
  // comment, to the card now in its place or the panel's heading.
  const focusedRef = useRef<{ id: string; index: number; control: HTMLElement } | null>(null);
  const wasBusy = useRef(busy);
  useLayoutEffect(() => {
    const held = focusedRef.current;
    const settled = held && wasBusy.current[held.id] && !busy[held.id];
    wasBusy.current = busy;
    if (!held) return;
    const listed = comments.some(comment => comment.clientId === held.id);
    if (listed && !settled) return;
    if (!listed) focusedRef.current = null;
    if (document.activeElement && document.activeElement !== document.body) return;
    if (listed) {
      if (held.control.isConnected) held.control.focus({ preventScroll: true });
      return;
    }
    const next = listRef.current?.querySelectorAll<HTMLElement>('.note-number')[Math.min(held.index, comments.length - 1)];
    (next ?? titleRef.current)?.focus();
  // Every change to the comments is a new list from the viewer, and so new groups here.
  }, [busy, here, elsewhere]);

  // Undo leaves with the comment it brings back, so that comment takes the focus and is brought into view, unless the
  // reviewer has gone on to something else.
  // Each Undo is its own event: a comment can come back twice under one clientId.
  const [restored, setRestored] = useState<{ id: string } | null>(null);
  useLayoutEffect(() => {
    const row = restored ? listRef.current?.querySelector<HTMLElement>(`[data-note="${restored.id}"]`) : null;
    if (!row) return;
    if (!document.activeElement || document.activeElement === document.body) row.querySelector<HTMLElement>('.note-number')?.focus();
    if (row.contains(document.activeElement)) row.scrollIntoView({ block: 'nearest' });
  }, [restored]);

  // A comment chosen under "On other versions" opens its version, where its card is among those on the page: a new
  // card, which takes the focus the old one held.
  const openedRef = useRef('');
  useLayoutEffect(() => {
    const row = openedRef.current && here.some(item => item.comment.clientId === openedRef.current)
      ? listRef.current?.querySelector<HTMLElement>(`[data-note="${openedRef.current}"]`) : null;
    if (!row) return;
    openedRef.current = '';
    if (!document.activeElement || document.activeElement === document.body) row.querySelector<HTMLElement>('.note-number')?.focus({ preventScroll: true });
    row.scrollIntoView({ block: 'nearest' });
  }, [here]);

  // The button that sends goes away when a send leaves nothing to deliver. The line that says the comments were sent
  // takes the focus it held. A send can also find nothing to deliver, once it has saved what was open (an edit that
  // put back the text the author has): no line says anything then, and the panel's heading takes the focus.
  const sentRef = useRef<HTMLParagraphElement>(null);
  const [sendEnded, setSendEnded] = useState<object | null>(null);
  useLayoutEffect(() => {
    if (!sendEnded || send || (document.activeElement && document.activeElement !== document.body)) return;
    (sentRef.current ?? titleRef.current)?.focus();
  }, [sendEnded]);

  const row = (item: ListedComment) => (
    <CommentRow
      key={item.comment.clientId}
      item={item}
      active={activeId === item.comment.clientId}
      busy={busy[item.comment.clientId]}
      state={cards[item.comment.clientId]}
      onSelect={() => {
        if (!item.place) openedRef.current = item.comment.clientId;
        onSelect(item.comment);
      }}
      onChange={next => onCardChange(item.comment.clientId, next)}
      onSave={edit => onSave(item.comment, edit)}
      onDelete={() => onDelete(item.comment)}
    />
  );

  return (
    <>
      <div className="pdf-reading-notes-head">
        <h2 ref={titleRef} tabIndex={-1}>{t('Your comments')}</h2>
        <div className="pdf-reading-notes-actions">
          {reviewer ? (
            <button type="button" data-keep-note-open className="share-name-chip" title={identityLabel} aria-label={identityLabel} onClick={onIdentity}>
              <NoteAuthorAvatar author={reviewer}/>
              <span>{reviewer.name}</span>
            </button>
          ) : canSignIn && (
            <button type="button" className="button secondary compact" data-keep-note-open aria-describedby={offerId} onClick={onSignIn}>{t('Sign in')}</button>
          )}
          <button type="button" className="icon-button" aria-label={t('Close comments')} title={t('Close comments')} onClick={onClose}>
            <Icon name="close" size={16}/>
          </button>
        </div>
      </div>

      {notice}

      <div className="notes-panel">
        {loadState === 'error' && (
          <div className="share-comments-error" role="alert">
            <p>{t('Could not load your comments.')}</p>
            <button type="button" className="button secondary compact" onClick={onReload}>{t('Try again')}</button>
          </div>
        )}
        {comments.length > 0 ? (
          <div
            ref={listRef}
            className="share-comment-lists"
            onFocus={event => {
              const control = event.target as HTMLElement;
              const id = control.closest<HTMLElement>('[data-note]')?.dataset.note;
              focusedRef.current = id ? { id, index: comments.findIndex(comment => comment.clientId === id), control } : null;
            }}
            // Focus that moves to another control leaves the list. An element that is removed or disabled names no next one.
            onBlur={event => { if (event.relatedTarget) focusedRef.current = null; }}
          >
            {here.length > 0 && <ol className="note-list">{here.map(row)}</ol>}
            {/* Comments without a place on the version on screen: made on another one, and not found here, or not looked for yet. */}
            {elsewhere.length > 0 && (
              <section className="share-other-versions" aria-labelledby={otherId}>
                <h3 id={otherId}>{t('On other versions')}</h3>
                <ol className="note-list">{elsewhere.map(row)}</ol>
              </section>
            )}
          </div>
        ) : loadState !== 'error' && !deleted && (
          <div className="share-comments-empty">
            {loadState !== 'loading' && <span className="share-comments-empty-icon" aria-hidden="true"><Icon name="notes" size={16}/></span>}
            <p>{loadState === 'loading' ? t('Loading…') : t('Select text or use a marking tool to leave a comment.')}</p>
            {canSignIn && <p id={offerId}>{disclosure}</p>}
          </div>
        )}
      </div>

      {/* Outside the list's scroller, so it is in view wherever the list is scrolled to. */}
      {deleted && (
        <div className="note-dismissed" role="status">
          {t('Note deleted.')}{' '}
          <button type="button" aria-disabled={undoing} onClick={() => void onUndoDelete().then(id => { if (id) setRestored({ id }); })}>{t('Undo')}</button>
        </div>
      )}

      {/* The panel has one foot. While the author does not have everything, it counts what a send would deliver, says
          until when the link takes one, and has the button: the panel's one primary action. Otherwise it says that the
          comments were sent, until something is written again, and what an account would change, until the reviewer
          closes that or signs in. With neither, the brand line. */}
      {send ? (
        <footer className="pdf-reading-notes-foot share-send">
          <div>
            <p className="share-send-count">
              {send.deletions
                ? tn(send.count, '{n} change not sent', '{n} changes not sent', { n: send.count })
                : tn(send.count, '{n} comment not sent', '{n} comments not sent', { n: send.count })}
            </p>
            {send.until && <p>{t('This link works until {date}.', { date: send.until })}</p>}
            {send.error && <p className="share-send-error" role="alert">{send.error}</p>}
          </div>
          {/* Not disabled while it sends: the button keeps the focus, and a second press does nothing. */}
          <button type="button" className="button primary" aria-disabled={send.sending} onClick={() => { if (!send.sending) void send.onSend().then(() => setSendEnded({})); }}>
            {send.sending ? t('Sending…') : t('Send')}
          </button>
        </footer>
      ) : sent || signInHint ? (
        <footer className="pdf-reading-notes-foot share-foot-notes">
          {sent && <p ref={sentRef} tabIndex={-1} className="share-sent" role="status"><Icon name="check" size={14}/>{t('Sent to the author.')}</p>}
          {signInHint && (
            <div className="share-sign-in-hint">
              <span id={offerId}>{t('Your comments can be edited in this browser only.')} {disclosure}</span>
              <button type="button" className="button secondary compact" data-keep-note-open aria-describedby={offerId} onClick={onSignIn}>{t('Sign in')}</button>
              <button
                type="button"
                className="icon-button"
                aria-label={t('Close')}
                title={t('Close')}
                // The button goes with the line it closes, so the keyboard is given the panel's heading.
                onClick={() => { onDismissSignInHint(); titleRef.current?.focus(); }}
              >
                <Icon name="close" size={14}/>
              </button>
            </div>
          )}
        </footer>
      ) : (
        <footer className="pdf-reading-notes-foot">
          <SharedWithPapilotLink/>
        </footer>
      )}
    </>
  );
}
