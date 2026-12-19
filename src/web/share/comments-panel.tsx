import { useEffect, useId, useRef, useState } from 'react';
import { Icon } from '../icons.tsx';
import { markText, NoteQuote } from '../note-content.tsx';
import { t } from '../i18n.ts';
import { bodyLengthMessage, bodyTooLong } from './comment-model.ts';
import type { CommentConflict, ViewerComment } from './storage.ts';
import { SharedWithPapilotLink } from './state-screen.tsx';

export type CommentsLoadState = 'loading' | 'ready' | 'error';

/**
 * An edit in progress: the draft, its message, and the revision and text it began from. The viewer keeps
 * these per share, so an edit survives its card or the whole panel leaving and coming back.
 */
export type CommentEdit = { draft: string; error: string; base: number; start: string };

function CommentCard({
  comment,
  number,
  active,
  editable,
  readOnly,
  conflict,
  onSelect,
  onEdit,
  onDelete,
  onRetry,
  onReapplyConflict,
  onKeepServerConflict,
  edits,
}: {
  comment: ViewerComment;
  number: number;
  active: boolean;
  editable: boolean;
  readOnly: boolean;
  conflict?: CommentConflict;
  onSelect: () => void;
  /** Throws when the edit was not saved; the editor then keeps it with the message. */
  onEdit: (body: string, baseRevision: number, startBody: string) => void;
  onDelete: () => void;
  onRetry: () => void;
  onReapplyConflict: () => void;
  onKeepServerConflict: () => void;
  edits: Map<string, CommentEdit>;
}) {
  const kept = edits.get(comment.clientId);
  const [editing, setEditing] = useState(Boolean(kept));
  const [draft, setDraft] = useState(kept?.draft ?? comment.body);
  const [editError, setEditError] = useState(kept?.error ?? '');
  // The revision the edit builds on, kept from when editing began.
  const [baseRevision, setBaseRevision] = useState(kept?.base ?? comment.revision);
  const [startBody, setStartBody] = useState(kept?.start ?? comment.body);

  useEffect(() => {
    if (editing) edits.set(comment.clientId, { draft, error: editError, base: baseRevision, start: startBody });
    else edits.delete(comment.clientId);
  }, [edits, comment.clientId, editing, draft, editError, baseRevision, startBody]);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const textareaId = useId();
  const errorId = useId();
  const deleting = comment.kind === 'delete';

  useEffect(() => {
    if (!editing) setDraft(comment.body);
  }, [comment.body, editing]);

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
    if (!editable) return;
    setBaseRevision(comment.revision);
    setStartBody(comment.body);
    setDraft(comment.body);
    setEditError('');
    setEditing(true);
  }

  function cancelEdit() {
    setEditing(false);
    setEditError('');
    setDraft(comment.body);
  }

  function submitEdit() {
    const trimmed = draft.trim();
    if (!deleting && !trimmed) return;
    // Keep the draft and say how to fix it rather than shortening the reviewer's text.
    if (bodyTooLong(trimmed)) {
      setEditError(bodyLengthMessage());
      textareaRef.current?.focus();
      return;
    }
    if (trimmed !== comment.body) {
      try {
        onEdit(trimmed, baseRevision, startBody);
      } catch (error) {
        setEditError(error instanceof Error ? error.message : String(error));
        textareaRef.current?.focus();
        return;
      }
    }
    setEditing(false);
    setEditError('');
  }

  const displayBody = deleting
    ? markText({ kind: 'delete', comment: comment.body })
    : comment.body;

  return (
    <li
      className={'share-comment-item' + (active ? ' active' : '') + (conflict ? ' has-conflict' : '')}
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
        {editable && !editing && !conflict && (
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
              setDraft(event.target.value);
              if (editError && !bodyTooLong(event.target.value)) setEditError('');
            }}
            onKeyDown={event => {
              if (event.key === 'Escape') {
                event.preventDefault();
                cancelEdit();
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
              onClick={cancelEdit}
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

      {comment.pending && !conflict && (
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

      {conflict && (
        <div className="share-conflict-box" role="alert">
          <div className="share-conflict-head">
            <Icon name="alert" size={14}/>
            <strong>{t('This comment was updated elsewhere.')}</strong>
          </div>
          <div className="share-conflict-compare">
            <div>
              <span className="share-conflict-label">{t('Server version')}</span>
              <p>{conflict.serverComment.body || markText({ kind: conflict.serverComment.kind ?? undefined, comment: '' })}</p>
            </div>
            {conflict.attemptedOp !== 'delete' && conflict.attemptedBody !== undefined && (
              <div>
                <span className="share-conflict-label">{t('Your version')}</span>
                <p>{conflict.attemptedBody || markText({ kind: comment.kind ?? undefined, comment: '' })}</p>
              </div>
            )}
          </div>
          {!readOnly && <div className="share-conflict-actions">
            <button
              type="button"
              className="button primary compact"
              onClick={onReapplyConflict}
            >
              {conflict.attemptedOp === 'delete' ? t('Delete anyway') : t('Reapply my edit')}
            </button>
            <button
              type="button"
              className="button secondary compact"
              onClick={onKeepServerConflict}
            >
              {t('Keep server version')}
            </button>
          </div>}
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
  conflicts,
  loadState,
  onReload,
  showClose,
  onSelectCurrent,
  onSelectEarlier,
  onEdit,
  onDelete,
  onRetry,
  onReapplyConflict,
  onKeepServerConflict,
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
  conflicts: Record<string, CommentConflict>;
  loadState: CommentsLoadState;
  onReload: () => void;
  showClose: boolean;
  onSelectCurrent: (comment: ViewerComment) => void;
  onSelectEarlier: (comment: ViewerComment) => void;
  onEdit: (comment: ViewerComment, body: string, baseRevision: number, startBody: string) => void;
  edits: Map<string, CommentEdit>;
  onDelete: (comment: ViewerComment) => void;
  onRetry: (clientId: string) => void;
  onReapplyConflict: (conflict: CommentConflict) => void;
  onKeepServerConflict: (clientId: string) => void;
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
                    conflict={conflicts[comment.clientId]}
                    onSelect={() => onSelectCurrent(comment)}
                    edits={edits}
                    onEdit={(body, base, start) => onEdit(comment, body, base, start)}
                    onDelete={() => onDelete(comment)}
                    onRetry={() => onRetry(comment.clientId)}
                    onReapplyConflict={() => {
                      const conflict = conflicts[comment.clientId];
                      if (conflict) onReapplyConflict(conflict);
                    }}
                    onKeepServerConflict={() => onKeepServerConflict(comment.clientId)}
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
                      conflict={conflicts[comment.clientId]}
                      onSelect={() => onSelectEarlier(comment)}
                      edits={edits}
                      onEdit={(body, base, start) => onEdit(comment, body, base, start)}
                      onDelete={() => onDelete(comment)}
                      onRetry={() => onRetry(comment.clientId)}
                      onReapplyConflict={() => {
                        const conflict = conflicts[comment.clientId];
                        if (conflict) onReapplyConflict(conflict);
                      }}
                      onKeepServerConflict={() => onKeepServerConflict(comment.clientId)}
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
