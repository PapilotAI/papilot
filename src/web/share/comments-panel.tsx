import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import type { ShareGuestComment } from '../../share-contract.ts';
import type { Author } from '../../shared.ts';
import { Icon } from '../icons.tsx';
import { NoteQuote } from '../note-content.tsx';
import { NoteAuthorAvatar } from '../note-author.tsx';
import '../note-controls.css';
import { PdfNoteCard, type NoteDraft } from '../pdf-suggestion.tsx';
import { t } from '../i18n.ts';
import { commentToAnnotation } from './comment-model.ts';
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

/** Where a comment is, and what marks it when it quotes no text. */
function commentWhere(comment: ShareGuestComment): string {
  const page = t('Page {n}', { n: comment.page + 1 });
  return comment.quote ? page : `${page} · ${comment.kind === 'point' ? t('Sticky note') : t('Marked region')}`;
}

/** One comment, on the card the workspace lists its notes with. */
function CommentRow({
  comment,
  number,
  active,
  busy,
  state,
  onSelect,
  onChange,
  onSave,
  onDelete,
}: {
  comment: ShareGuestComment;
  number: number;
  active: boolean;
  busy: CommentBusy | undefined;
  state: CardState | undefined;
  onSelect: () => void;
  onChange: (next: CardState | null) => void;
  onSave: (edit: NoteDraft) => Promise<boolean>;
  onDelete: () => void;
}) {
  const edit = state?.edit ?? null;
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
        note={commentToAnnotation(comment)}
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
              <button type="button" className="note-number" aria-label={t('Show note {n} on the page', { n: number })} aria-current={active ? 'true' : undefined} onClick={onSelect}>{number}</button>
              <span className="note-where">{commentWhere(comment)}</span>
              {/* In a row that is there anyway: a line of its own would move the cards below it with every save. */}
              {busy && <span className="share-comment-status" role="status">{busy === 'deleting' ? t('Deleting…') : t('Saving…')}</span>}
            </div>
            {comment.quote && <NoteQuote text={comment.quote} kind={comment.kind ?? undefined}/>}
          </div>
        }
      />
    </li>
  );
}

export function CommentsPanel({
  comments,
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
  onAccount,
  onDismissSignInHint,
  onClose,
}: {
  comments: ShareGuestComment[];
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
  onAccount: () => void;
  onDismissSignInHint: () => void;
  onClose: () => void;
}) {
  const listRef = useRef<HTMLOListElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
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
  }, [busy, comments]);

  // Undo leaves with the comment it brings back, so that comment takes the focus and is brought into view, unless the
  // reviewer has gone on to something else.
  const [restored, setRestored] = useState('');
  useLayoutEffect(() => {
    const row = restored ? listRef.current?.querySelector<HTMLElement>(`[data-note="${restored}"]`) : null;
    if (!row) return;
    if (!document.activeElement || document.activeElement === document.body) row.querySelector<HTMLElement>('.note-number')?.focus();
    if (row.contains(document.activeElement)) row.scrollIntoView({ block: 'nearest' });
  }, [restored]);

  return (
    <>
      <div className="pdf-reading-notes-head">
        <h2 ref={titleRef} tabIndex={-1}>{t('Your comments')}</h2>
        <div className="pdf-reading-notes-actions">
          {reviewer ? (
            <button type="button" className="share-name-chip" title={identityLabel} aria-label={identityLabel} onClick={onIdentity}>
              <NoteAuthorAvatar author={reviewer}/>
              <span>{reviewer.name}</span>
            </button>
          ) : canSignIn && (
            <button type="button" className="button secondary compact" onClick={onIdentity}>{t('Sign in')}</button>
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
          <ol
            ref={listRef}
            className="note-list"
            onFocus={event => {
              const control = event.target as HTMLElement;
              const id = control.closest<HTMLElement>('[data-note]')?.dataset.note;
              focusedRef.current = id ? { id, index: comments.findIndex(comment => comment.clientId === id), control } : null;
            }}
            // Focus that moves to another control leaves the list. An element that is removed or disabled names no next one.
            onBlur={event => { if (event.relatedTarget) focusedRef.current = null; }}
          >
            {comments.map((comment, index) => (
              <CommentRow
                key={comment.clientId}
                comment={comment}
                number={index + 1}
                active={activeId === comment.clientId}
                busy={busy[comment.clientId]}
                state={cards[comment.clientId]}
                onSelect={() => onSelect(comment)}
                onChange={next => onCardChange(comment.clientId, next)}
                onSave={edit => onSave(comment, edit)}
                onDelete={() => onDelete(comment)}
              />
            ))}
          </ol>
        ) : loadState !== 'error' && !deleted && (
          <div className="share-comments-empty">
            {loadState !== 'loading' && <span className="share-comments-empty-icon" aria-hidden="true"><Icon name="notes" size={16}/></span>}
            <p>{loadState === 'loading' ? t('Loading…') : t('Select text or use a marking tool to leave a comment.')}</p>
          </div>
        )}
      </div>

      {/* Outside the list's scroller, so it is in view wherever the list is scrolled to. */}
      {deleted && (
        <div className="note-dismissed" role="status">
          {t('Note deleted.')}{' '}
          <button type="button" aria-disabled={undoing} onClick={() => void onUndoDelete().then(id => { if (id) setRestored(id); })}>{t('Undo')}</button>
        </div>
      )}

      {/* The panel has one foot. What an account would change takes it until the reviewer closes that or signs in. */}
      {signInHint ? (
        <footer className="pdf-reading-notes-foot share-sign-in-hint">
          <span>{t('Your comments can be edited in this browser only.')}</span>
          <button type="button" className="button secondary compact" onClick={onAccount}>{t('Sign in')}</button>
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
        </footer>
      ) : (
        <footer className="pdf-reading-notes-foot">
          <SharedWithPapilotLink/>
        </footer>
      )}
    </>
  );
}
