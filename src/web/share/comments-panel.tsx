import { useEffect, useId, useRef, useState } from 'react';
import { SHARE_LIMITS } from '../../share-contract.ts';
import { Icon } from '../icons.tsx';
import { markText, NoteQuote } from '../note-content.tsx';
import { t } from '../i18n.ts';
import type { CommentConflict, ViewerComment } from './storage.ts';
import { SharedWithPapilotLink } from './state-screen.tsx';

function CommentCard({
  comment,
  number,
  active,
  acceptingComments,
  conflict,
  onSelect,
  onEdit,
  onDelete,
  onRetry,
  onReapplyConflict,
  onKeepServerConflict,
}: {
  comment: ViewerComment;
  number: number;
  active: boolean;
  acceptingComments: boolean;
  conflict?: CommentConflict;
  onSelect: () => void;
  onEdit: (body: string) => void;
  onDelete: () => void;
  onRetry: () => void;
  onReapplyConflict: (body?: string) => void;
  onKeepServerConflict: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(comment.body);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const textareaId = useId();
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
    if (!acceptingComments) return;
    setDraft(comment.body);
    setEditing(true);
  }

  function submitEdit() {
    const trimmed = draft.trim();
    if (!deleting && !trimmed) return;
    setEditing(false);
    if (trimmed !== comment.body) onEdit(trimmed);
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
        {acceptingComments && !editing && !conflict && (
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
            maxLength={SHARE_LIMITS.bodyChars}
            placeholder={deleting ? t('Replacement text (leave empty to delete)') : t('Comment text')}
            value={draft}
            onChange={event => setDraft(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Escape') {
                event.preventDefault();
                setEditing(false);
                setDraft(comment.body);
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
          <div className="share-comment-editor-actions">
            <button
              type="button"
              className="button secondary compact"
              onClick={() => {
                setEditing(false);
                setDraft(comment.body);
              }}
            >
              {t('Cancel')}
            </button>
            <button
              type="submit"
              className="button primary compact"
              disabled={!deleting && !draft.trim()}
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
              <button type="button" className="share-inline-action" onClick={onRetry}>{t('Retry')}</button>
            </>
          ) : (
            <>
              <span className="spinner" aria-hidden="true"/>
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
          <div className="share-conflict-actions">
            <button
              type="button"
              className="button primary compact"
              onClick={() => onReapplyConflict(conflict.attemptedBody)}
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
          </div>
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
  participantName,
  conflicts,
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
}: {
  currentComments: ViewerComment[];
  earlierComments: ViewerComment[];
  activeId: string;
  viewingSnapshotId: string;
  latestSnapshotId: string;
  acceptingComments: boolean;
  participantName: string | null;
  conflicts: Record<string, CommentConflict>;
  showClose: boolean;
  onSelectCurrent: (comment: ViewerComment) => void;
  onSelectEarlier: (comment: ViewerComment) => void;
  onEdit: (comment: ViewerComment, body: string) => void;
  onDelete: (comment: ViewerComment) => void;
  onRetry: (clientId: string) => void;
  onReapplyConflict: (conflict: CommentConflict, body?: string) => void;
  onKeepServerConflict: (clientId: string) => void;
  onRename: () => void;
  onClose: () => void;
}) {
  const totalCount = currentComments.length + earlierComments.length;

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
        {totalCount === 0 ? (
          <p className="share-comments-empty">
            {acceptingComments ? t('Select text or use a marking tool to leave a comment.') : ''}
          </p>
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
                    acceptingComments={acceptingComments}
                    conflict={conflicts[comment.clientId]}
                    onSelect={() => onSelectCurrent(comment)}
                    onEdit={body => onEdit(comment, body)}
                    onDelete={() => onDelete(comment)}
                    onRetry={() => onRetry(comment.clientId)}
                    onReapplyConflict={body => {
                      const conflict = conflicts[comment.clientId];
                      if (conflict) onReapplyConflict(conflict, body);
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
                      acceptingComments={acceptingComments}
                      conflict={conflicts[comment.clientId]}
                      onSelect={() => onSelectEarlier(comment)}
                      onEdit={body => onEdit(comment, body)}
                      onDelete={() => onDelete(comment)}
                      onRetry={() => onRetry(comment.clientId)}
                      onReapplyConflict={body => {
                        const conflict = conflicts[comment.clientId];
                        if (conflict) onReapplyConflict(conflict, body);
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
