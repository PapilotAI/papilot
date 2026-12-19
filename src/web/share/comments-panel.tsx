import { useEffect, useId, useRef, useState } from 'react';
import { Icon } from '../icons.tsx';
import { markText, NoteQuote } from '../note-content.tsx';
import { t } from '../i18n.ts';
import { bodyLengthMessage, bodyTooLong } from './comment-model.ts';
import type { ViewerComment } from './storage.ts';
import { SharedWithPapilotLink } from './state-screen.tsx';

export type CommentsLoadState = 'loading' | 'ready' | 'error';

/**
 * An edit in progress: the text it started from, the draft and its message. The viewer keeps these per share,
 * so an edit (such as one whose save was refused) survives its card or the whole panel leaving and coming back.
 */
export type CommentEdit = { base: string; draft: string; error: string };

function CommentCard({
  comment,
  number,
  active,
  editable,
  readOnly,
  onSelect,
  onEdit,
  onDelete,
  onRetry,
  edits,
}: {
  comment: ViewerComment;
  number: number;
  active: boolean;
  editable: boolean;
  readOnly: boolean;
  onSelect: () => void;
  /** Throws when the edit was not saved; the editor then keeps it with the message. */
  onEdit: (body: string) => void;
  onDelete: () => void;
  onRetry: () => void;
  edits: Map<string, CommentEdit>;
}) {
  const [edit, setEdit] = useState<CommentEdit | null>(() => edits.get(comment.clientId) ?? null);
  // The share-level map changes in the same step as the card, so an edit that ended stays ended even if
  // the card unmounts before rendering again.
  const putEdit = (next: CommentEdit | null) => {
    if (next) edits.set(comment.clientId, next);
    else edits.delete(comment.clientId);
    setEdit(next);
  };
  const editing = edit !== null;
  const draft = edit?.draft ?? comment.body;
  const base = edit?.base ?? comment.body;
  const editError = edit?.error ?? '';
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const textareaId = useId();
  const errorId = useId();
  const deleting = comment.kind === 'delete';

  // A draft the reviewer has not changed follows the comment when it changes elsewhere, so it never saves the old text.
  useEffect(() => {
    if (edit && edit.draft === edit.base && comment.body !== edit.base) putEdit({ ...edit, base: comment.body, draft: comment.body });
  });

  useEffect(() => {
    if (!editing || !textareaRef.current) return;
    const el = textareaRef.current;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, [editing]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el || !editing) return;
    el.style.height = '0';
    el.style.height = `${Math.min(200, el.scrollHeight)}px`;
  }, [draft, editing]);

  function startEdit() {
    if (editable) putEdit({ base: comment.body, draft: comment.body, error: '' });
  }

  function submitEdit() {
    const trimmed = draft.trim();
    if (!deleting && !trimmed) return;
    // Keep the draft and say how to fix it rather than shortening the reviewer's text.
    if (bodyTooLong(trimmed)) {
      putEdit({ base, draft, error: bodyLengthMessage() });
      textareaRef.current?.focus();
      return;
    }
    // Only a change from the text the edit began from is sent: the shown text may lag what was saved or
    // change in another tab, so it alone never decides what to send.
    if (trimmed !== base) {
      try {
        onEdit(trimmed);
      } catch (error) {
        putEdit({ base, draft, error: error instanceof Error ? error.message : String(error) });
        textareaRef.current?.focus();
        return;
      }
    }
    putEdit(null);
  }

  const displayBody = deleting
    ? markText({ kind: 'delete', comment: comment.body })
    : comment.body;

  return (
    <li
      className={'share-comment-item' + (active ? ' active' : '')}
      data-comment={comment.clientId}
    >
      <div className="share-comment-head">
        <button
          type="button"
          className="share-comment-jump"
          onClick={onSelect}
          aria-current={active ? 'true' : undefined}
        >
          <span className="share-comment-num" data-kind={comment.kind ?? undefined}>{number}</span>
          <span className="share-comment-page">{t('Page {n}', { n: comment.page + 1 })}</span>
        </button>
        {editable && !editing && (
          <div className="share-comment-tools">
            <button
              type="button"
              className="icon-button"
              aria-label={t('Edit comment')}
              title={t('Edit comment')}
              onClick={startEdit}
            >
              <Icon name="pencil" size={14}/>
            </button>
            <button
              type="button"
              className="icon-button share-comment-delete"
              aria-label={t('Delete comment')}
              title={t('Delete comment')}
              onClick={onDelete}
            >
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

      {editing ? (
        <form
          className="share-comment-editor"
          onSubmit={event => {
            event.preventDefault();
            submitEdit();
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
            value={draft}
            aria-invalid={editError ? 'true' : undefined}
            aria-describedby={editError ? errorId : undefined}
            onChange={event => {
              const value = event.target.value;
              putEdit({ base, draft: value, error: editError && !bodyTooLong(value) ? '' : editError });
            }}
            onKeyDown={event => {
              if (event.key === 'Escape') {
                event.preventDefault();
                putEdit(null);
                return;
              }
              // IME-safe Enter-to-submit (MWG ime-safe-enter-submit: guard isComposing and Safari keyCode 229).
              if (event.key === 'Enter' && !event.shiftKey && !window.matchMedia('(pointer: coarse)').matches) {
                event.preventDefault();
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                submitEdit();
              }
            }}
          />
          {editError && (
            <p id={errorId} className="share-field-error" role="alert">
              <Icon name="alert" size={14}/>
              <span>{editError}</span>
            </p>
          )}
          <div className="share-comment-editor-actions">
            <button
              type="button"
              className="button secondary compact"
              onClick={() => putEdit(null)}
            >
              {t('Cancel')}
            </button>
            <button
              type="submit"
              className="button primary compact"
              disabled={readOnly || (!deleting && !draft.trim())}
            >
              {t('Save comment')}
            </button>
          </div>
        </form>
      ) : (
        <p className="share-comment-body" data-kind={comment.kind ?? undefined}>{displayBody}</p>
      )}

      {comment.pending && (
        <div className={'share-comment-sync' + (comment.failedError ? ' failed' : '')} role="status">
          {comment.failedError ? (
            <>
              <Icon name="alert" size={13}/>
              <span>{comment.failedError || t('Could not save')}</span>
              {!readOnly && <button type="button" className="share-inline-action" onClick={onRetry}>{t('Retry')}</button>}
            </>
          ) : (
            <>
              {!readOnly && <span className="spinner" aria-hidden="true"/>}
              <span>{t('Pending…')}</span>
            </>
          )}
        </div>
      )}

    </li>
  );
}

export function CommentsPanel({
  currentComments,
  earlierComments,
  activeId,
  viewingSnapshotId,
  latestSnapshotId,
  acceptingComments,
  readOnly,
  participantName,
  loadState,
  onReload,
  showClose,
  onSelectCurrent,
  onSelectEarlier,
  onEdit,
  onDelete,
  onRetry,
  onRename,
  onClose,
  edits,
}: {
  currentComments: ViewerComment[];
  earlierComments: ViewerComment[];
  activeId: string;
  viewingSnapshotId: string;
  latestSnapshotId: string;
  acceptingComments: boolean;
  readOnly: boolean;
  participantName: string | null;
  loadState: CommentsLoadState;
  onReload: () => void;
  showClose: boolean;
  onSelectCurrent: (comment: ViewerComment) => void;
  onSelectEarlier: (comment: ViewerComment) => void;
  onEdit: (comment: ViewerComment, body: string) => void;
  edits: Map<string, CommentEdit>;
  onDelete: (comment: ViewerComment) => void;
  onRetry: (clientId: string) => void;
  onRename: () => void;
  onClose: () => void;
}) {
  const totalCount = currentComments.length + earlierComments.length;
  const editable = acceptingComments && !readOnly;

  return (
    <div className="share-comments-panel">
      <div className="share-comments-head">
        <div className="share-comments-title-group">
          <h2>{t('Your comments')}</h2>
          <span className="share-comments-count">{totalCount}</span>
        </div>
        <div className="share-comments-head-actions">
          {participantName && (
            <button
              type="button"
              className="share-name-chip"
              title={t('Change your name')}
              aria-label={t('Change your name')}
              disabled={readOnly}
              onClick={onRename}
            >
              <span>{participantName}</span>
              <Icon name="pencil" size={12}/>
            </button>
          )}
          {showClose && (
            <button
              type="button"
              className="icon-button"
              aria-label={t('Close comments')}
              onClick={onClose}
            >
              <Icon name="close" size={16}/>
            </button>
          )}
        </div>
      </div>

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
        {totalCount === 0 ? (
          loadState === 'error' ? null : (
            <p className="share-comments-empty" role={loadState === 'loading' ? 'status' : undefined}>
              {loadState === 'loading' ? t('Loading…') : editable ? t('Select text or use a marking tool to leave a comment.') : ''}
            </p>
          )
        ) : (
          <>
            {currentComments.length > 0 && (
              <ol className="share-comment-list" role="list">
                {currentComments.map((comment, index) => (
                  <CommentCard
                    key={comment.clientId}
                    comment={comment}
                    number={index + 1}
                    active={activeId === comment.clientId && viewingSnapshotId === latestSnapshotId}
                    editable={editable}
                    readOnly={readOnly}
                    onSelect={() => onSelectCurrent(comment)}
                    edits={edits}
                    onEdit={body => onEdit(comment, body)}
                    onDelete={() => onDelete(comment)}
                    onRetry={() => onRetry(comment.clientId)}
                  />
                ))}
              </ol>
            )}

            {earlierComments.length > 0 && (
              <section className="share-earlier-section" aria-labelledby="share-earlier-heading">
                <h3 id="share-earlier-heading">{t('On an earlier version')}</h3>
                <ol className="share-comment-list" role="list">
                  {earlierComments.map((comment, index) => (
                    <CommentCard
                      key={comment.clientId}
                      comment={comment}
                      number={index + 1}
                      active={activeId === comment.clientId && viewingSnapshotId === comment.snapshotId}
                      editable={editable}
                      readOnly={readOnly}
                      onSelect={() => onSelectEarlier(comment)}
                      edits={edits}
                      onEdit={body => onEdit(comment, body)}
                      onDelete={() => onDelete(comment)}
                      onRetry={() => onRetry(comment.clientId)}
                    />
                  ))}
                </ol>
              </section>
            )}
          </>
        )}
      </div>

      <footer className="share-comments-footer">
        <SharedWithPapilotLink/>
      </footer>
    </div>
  );
}
