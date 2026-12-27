import { useEffect, useId, useRef, type ReactNode } from 'react';
import type { ShareGuestComment } from '../../share-contract.ts';
import { Icon } from '../icons.tsx';
import { markText, NoteQuote } from '../note-content.tsx';
import { t } from '../i18n.ts';
import { SharedWithPapilotLink } from './state-screen.tsx';

export type CommentsLoadState = 'loading' | 'ready' | 'error';

/** The request in flight for a comment. */
export type CommentBusy = 'saving' | 'deleting';

/**
 * What the panel holds for a comment besides the comment itself: an edit in progress (the text, and the comment
 * text it began from) and why the last save or delete failed. The viewer keeps these, so an edit survives its
 * card, or the whole panel, leaving the screen and coming back.
 */
export interface CardState {
  edit?: { base: string; text: string };
  error?: string;
}

function CommentCard({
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
  onSave: (edit: NonNullable<CardState['edit']>) => void;
  onDelete: () => void;
}) {
  const edit = state?.edit;
  const error = state?.error ?? '';
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const textareaId = useId();
  const errorId = useId();
  const deleting = comment.kind === 'delete';
  const editing = edit !== undefined;
  // A delete mark's text is an optional replacement; any other comment needs text.
  const savable = Boolean(edit && (deleting || edit.text.trim()));

  useEffect(() => {
    const element = textareaRef.current;
    if (!editing || !element) return;
    element.focus();
    element.setSelectionRange(element.value.length, element.value.length);
  }, [editing]);

  useEffect(() => {
    const element = textareaRef.current;
    if (!element) return;
    element.style.height = '0';
    element.style.height = `${Math.min(200, element.scrollHeight)}px`;
  }, [edit?.text]);

  function submit() {
    // The request in flight settles first: a comment sends one at a time.
    if (!edit || busy || !savable) return;
    onSave(edit);
    textareaRef.current?.focus();
  }

  return (
    <li className={'share-comment-item' + (active ? ' active' : '')} data-comment={comment.clientId} aria-busy={busy ? 'true' : undefined}>
      <div className="share-comment-head">
        <button type="button" className="share-comment-jump" onClick={onSelect} aria-current={active ? 'true' : undefined}>
          <span className="share-comment-num" data-kind={comment.kind ?? undefined}>{number}</span>
          <span className="share-comment-page">{t('Page {n}', { n: comment.page + 1 })}</span>
        </button>
        {!editing && !busy && (
          <div className="share-comment-tools">
            <button
              type="button"
              className="icon-button"
              aria-label={t('Edit comment')}
              title={t('Edit comment')}
              onClick={() => onChange({ edit: { base: comment.body, text: comment.body } })}
            >
              <Icon name="pencil" size={14}/>
            </button>
            <button type="button" className="icon-button share-comment-delete" aria-label={t('Delete comment')} title={t('Delete comment')} onClick={onDelete}>
              <Icon name="trash" size={14}/>
            </button>
          </div>
        )}
      </div>

      <button type="button" className="share-comment-quote-btn" onClick={onSelect}>
        {comment.quote
          ? <NoteQuote text={comment.quote} kind={comment.kind ?? undefined}/>
          : <span className="share-comment-kind-label">{comment.kind === 'point' ? t('Sticky note') : t('Marked region')}</span>}
      </button>

      {edit ? (
        <form
          className="share-comment-editor"
          onSubmit={event => {
            event.preventDefault();
            submit();
          }}
        >
          <label htmlFor={textareaId} className="sr-only">
            {deleting ? t('Replacement text (leave empty to delete)') : t('Comment text')}
          </label>
          <textarea
            ref={textareaRef}
            id={textareaId}
            className="share-comment-textarea"
            rows={2}
            placeholder={deleting ? t('Replacement text (leave empty to delete)') : t('Comment text')}
            value={edit.text}
            // Read-only, not disabled, while saving: the field keeps focus, and the text stays selectable.
            readOnly={Boolean(busy)}
            aria-invalid={error ? 'true' : 'false'}
            aria-describedby={error ? errorId : undefined}
            onChange={event => onChange({ edit: { base: edit.base, text: event.target.value } })}
            onKeyDown={event => {
              if (event.key === 'Escape') {
                event.preventDefault();
                if (!busy) onChange(null);
                return;
              }
              // Enter saves except while an IME composes: isComposing, and keyCode 229 for Safari.
              if (event.key === 'Enter' && !event.shiftKey && !window.matchMedia('(pointer: coarse)').matches) {
                event.preventDefault();
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                submit();
              }
            }}
          />
          {error && (
            <p id={errorId} className="share-field-error" role="alert">
              <Icon name="alert" size={14}/>
              <span>{error}</span>
            </p>
          )}
          <div className="share-comment-editor-actions">
            {busy && (
              <span className="share-comment-status">
                <span className="spinner" aria-hidden="true"/>
                {t('Saving…')}
              </span>
            )}
            <button type="button" className="button secondary compact" aria-disabled={busy ? 'true' : undefined} onClick={() => { if (!busy) onChange(null); }}>
              {t('Cancel')}
            </button>
            {/* aria-disabled keeps the button focusable while its request is in flight; submit() ignores it then. */}
            <button type="submit" className="button primary compact" aria-disabled={busy || !savable ? 'true' : undefined}>
              {t('Save comment')}
            </button>
          </div>
        </form>
      ) : (
        <>
          <p className="share-comment-body" data-kind={comment.kind ?? undefined}>
            {deleting ? markText({ kind: 'delete', comment: comment.body }) : comment.body}
          </p>
          {busy && (
            <p className="share-comment-status">
              <span className="spinner" aria-hidden="true"/>
              {busy === 'deleting' ? t('Deleting…') : t('Saving…')}
            </p>
          )}
          {error && !busy && (
            <p className="share-field-error" role="alert">
              <Icon name="alert" size={14}/>
              <span>{error}</span>
            </p>
          )}
        </>
      )}
    </li>
  );
}

export function CommentsPanel({
  comments,
  activeId,
  busy,
  cards,
  reviewerName,
  loadState,
  notice,
  onReload,
  onSelect,
  onCardChange,
  onSave,
  onDelete,
  onRename,
  onClose,
}: {
  comments: ShareGuestComment[];
  activeId: string;
  busy: Record<string, CommentBusy>;
  cards: Record<string, CardState>;
  reviewerName: string | null;
  loadState: CommentsLoadState;
  notice: ReactNode;
  onReload: () => void;
  onSelect: (comment: ShareGuestComment) => void;
  onCardChange: (clientId: string, next: CardState | null) => void;
  onSave: (comment: ShareGuestComment, edit: NonNullable<CardState['edit']>) => void;
  onDelete: (comment: ShareGuestComment) => void;
  onRename: () => void;
  onClose: () => void;
}) {
  return (
    <div className="share-comments-panel">
      <div className="share-comments-head">
        <div className="share-comments-title-group">
          <h2>{t('Your comments')}</h2>
          <span className="share-comments-count">{comments.length}</span>
        </div>
        <div className="share-comments-head-actions">
          {reviewerName !== null && (
            <button type="button" className="share-name-chip" title={t('Change your name')} aria-label={t('Change your name')} onClick={onRename}>
              <span>{reviewerName}</span>
              <Icon name="pencil" size={12}/>
            </button>
          )}
          <button type="button" className="icon-button" aria-label={t('Close comments')} onClick={onClose}>
            <Icon name="close" size={16}/>
          </button>
        </div>
      </div>

      {notice}

      <div className="share-comments-scroll">
        {loadState === 'error' && (
          <div className="share-comments-error" role="alert">
            <p>
              <Icon name="alert" size={14}/>
              <span>{t('Could not load your comments.')}</span>
            </p>
            <button type="button" className="button secondary compact" onClick={onReload}>
              {t('Try again')}
            </button>
          </div>
        )}
        {comments.length > 0 ? (
          <ol className="share-comment-list" role="list">
            {comments.map((comment, index) => (
              <CommentCard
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
        ) : loadState !== 'error' && (
          <p className="share-comments-empty">
            {loadState === 'loading' ? t('Loading…') : t('Select text or use a marking tool to leave a comment.')}
          </p>
        )}
      </div>

      <footer className="share-comments-footer">
        <SharedWithPapilotLink/>
      </footer>
    </div>
  );
}
