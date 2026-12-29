import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type {
  ManuscriptUpdateSummary,
  Task,
  TaskSyncResult,
  TimelineItem,
} from '../shared.ts';
import type { ConversationApi } from './conversation.tsx';
import { FileDiffs } from './file-changes.tsx';
import { errorText, t, tn } from './i18n.ts';
import { Icon } from './icons.tsx';
import { notificationPrecondition, pendingSyncNotification, pullPreviewError, syncResolved } from './refresh.ts';
import './task-sync.css';

function isPointerOutside(event: PointerEvent, dialog: HTMLDialogElement): boolean {
  const rect = dialog.getBoundingClientRect();
  return event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom;
}

export interface TaskSyncDiffDialogProps {
  open: boolean;
  disabled: boolean;
  loading: boolean;
  error: string;
  syncError?: string;
  summary: ManuscriptUpdateSummary | null;
  busy: 'context' | 'notify' | null;
  onClose: () => void;
  onSync: (mode: 'context' | 'notify') => void;
}

// Native modal <dialog> with closedby="any" + Safari pointerdown/pointerup fallback
// (Modern Web Guidance: dialog, light-dismiss-a-dialog).
export function TaskSyncDiffDialog({ open, disabled, loading, error, syncError, summary, busy, onClose, onSync }: TaskSyncDiffDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const handleClose = () => {
      dialog.returnValue = '';
      onClose();
    };
    dialog.addEventListener('close', handleClose);
    if ('closedBy' in HTMLDialogElement.prototype) {
      return () => { dialog.removeEventListener('close', handleClose); };
    }
    let pressedOutside = false;
    const onPointerDown = (event: PointerEvent) => {
      pressedOutside = dialog.open && isPointerOutside(event, dialog);
    };
    const onPointerUp = (event: PointerEvent) => {
      if (pressedOutside && dialog.open && isPointerOutside(event, dialog)) {
        dialog.close();
      }
      pressedOutside = false;
    };
    dialog.addEventListener('pointerdown', onPointerDown);
    dialog.addEventListener('pointerup', onPointerUp);
    return () => {
      dialog.removeEventListener('close', handleClose);
      dialog.removeEventListener('pointerdown', onPointerDown);
      dialog.removeEventListener('pointerup', onPointerUp);
    };
  }, [onClose]);

  const singleSource = summary?.sources?.length === 1 ? summary.sources[0] : null;
  const heading = singleSource
    ? t('Updated from “{title}”', { title: singleSource.title })
    : t('Manuscript updates');

  return (
    <dialog
      ref={dialogRef}
      closedby="any"
      className="task-sync-dialog"
      data-task-sync-dialog="true"
      aria-labelledby={titleId}
    >
      <div className="task-sync-dialog-head">
        <h2 id={titleId}>{heading}</h2>
        {summary && summary.ahead && (
          <span className="task-sync-delta" aria-label={t('{added} added, {removed} removed', { added: summary.added, removed: summary.removed })}>
            <ins>+{summary.added}</ins>
            <del>−{summary.removed}</del>
          </span>
        )}
        <button
          type="button"
          className="task-sync-dismiss"
          aria-label={t('Close')}
          onClick={() => dialogRef.current?.close()}
        >
          <Icon name="close" size={14}/>
        </button>
      </div>
      <div className="task-sync-dialog-body" tabIndex={0}>
        {syncError && <p className="task-sync-alert" data-task-sync-dialog-error="true" role="alert">{syncError}</p>}
        {loading && <p className="muted" role="status">{t('Loading diff…')}</p>}
        {error && <p className="task-sync-alert" role="alert">{error}</p>}
        {!loading && !error && summary && (
          <>
            {summary.places && summary.places.length > 0 && (
              <p className="task-sync-dialog-places">
                {t('Sections: {places}', { places: summary.places.join(', ') })}
              </p>
            )}
            <FileDiffs changes={summary.changes} files={summary.files}/>
          </>
        )}
      </div>
      <div className="task-sync-dialog-foot">
        <button
          type="button"
          className="task-sync-btn ghost"
          onClick={() => dialogRef.current?.close()}
        >
          {t('Close')}
        </button>
        <button
          type="button"
          className="task-sync-btn"
          disabled={disabled || busy !== null || loading || !summary?.ahead}
          onClick={() => onSync('context')}
        >
          {busy === 'context' ? t('Syncing…') : t('Sync context')}
        </button>
        <button
          type="button"
          className="task-sync-btn primary"
          disabled={disabled || busy !== null || loading || !summary?.ahead}
          onClick={() => onSync('notify')}
        >
          {busy === 'notify' ? t('Notifying…') : t('Sync & notify')}
        </button>
      </div>
    </dialog>
  );
}

export interface TaskSyncBannerProps {
  task: Task;
  revisionKey: string;
  api: ConversationApi;
  disabled?: boolean;
  onSynced: () => void;
  notificationError: string;
  onNotificationError: (message: string) => void;
}

// Single-line pull banner above Task B's composer when the manuscript has
// accepted changes ahead of Task B's base. Zero chrome when up to date.
export function TaskSyncBanner({ task, revisionKey, api, disabled = false, onSynced, notificationError, onNotificationError }: TaskSyncBannerProps) {
  const [summary, setSummary] = useState<ManuscriptUpdateSummary | null>(null);
  const [diffOpen, setDiffOpen] = useState(false);
  const [diff, setDiff] = useState<{ revisionKey: string; detail?: ManuscriptUpdateSummary; error?: string } | null>(null);
  const previewRequest = useRef(0);
  const diffRequest = useRef(0);
  const currentDiff = diff?.revisionKey === revisionKey ? diff : null;
  const [busy, setBusy] = useState<'context' | 'notify' | null>(null);
  const [syncError, setSyncError] = useState('');
  const previewErrorId = useId();
  const [previewError, setPreviewError] = useState('');
  const [retry, setRetry] = useState(0);
  const error = syncError || notificationError;

  useEffect(() => {
    setSyncError('');
    setPreviewError('');
    setSummary(null);
    setDiffOpen(false);
    setDiff(null);
  }, [task.id]);

  useEffect(() => {
    const request = ++previewRequest.current;
    const controller = new AbortController();
    void api<ManuscriptUpdateSummary>(
      `/tasks/${encodeURIComponent(task.id)}/manuscript-updates`,
      undefined,
      controller.signal,
    ).then(data => {
      if (request !== previewRequest.current) return;
      setPreviewError('');
      setSummary(data?.ahead ? data : null);
      if (data?.ahead === false) {
        setDiffOpen(false);
        setSyncError('');
        if (syncResolved(data.ahead, task.pendingManuscriptSync)) onNotificationError('');
      }
    }).catch(cause => {
      if (request === previewRequest.current) {
        setPreviewError(errorText(pullPreviewError(cause)));
        setSummary(null);
        setDiffOpen(false);
      }
    });
    return () => { previewRequest.current++; controller.abort(); };
  }, [api, task.id, task.lastSyncedAt, revisionKey, retry, onNotificationError]);

  useEffect(() => {
    if (!diffOpen) return;
    const request = ++diffRequest.current;
    const controller = new AbortController();
    setDiff(null);
    void api<ManuscriptUpdateSummary>(
      `/tasks/${encodeURIComponent(task.id)}/manuscript-updates?diff=1`,
      undefined,
      controller.signal,
    ).then(detail => {
      if (request !== diffRequest.current) return;
      if (!detail.ahead) {
        setSummary(null);
        setDiffOpen(false);
        setSyncError('');
        if (syncResolved(detail.ahead, task.pendingManuscriptSync)) onNotificationError('');
        return;
      }
      setDiff({ revisionKey, detail });
    }).catch(e => {
      if (request === diffRequest.current) setDiff({ revisionKey, error: errorText(e instanceof Error ? e.message : String(e)) });
    });
    return () => { diffRequest.current++; controller.abort(); };
  }, [api, diffOpen, task.id, task.lastSyncedAt, revisionKey, onNotificationError]);

  const sources = diffOpen ? currentDiff?.detail?.sources : summary?.sources;
  const runSync = useCallback(async (mode: 'context' | 'notify') => {
    if (busy || disabled) return;
    const preview = previewRequest.current;
    setBusy(mode);
    if (mode === 'notify') onNotificationError('');
    setSyncError('');
    try {
      const singleSource = sources?.length === 1 ? sources[0] : null;
      const result = await api<TaskSyncResult>(
        `/tasks/${encodeURIComponent(task.id)}/sync-manuscript`,
        {
          mode,
          ...(mode === 'notify' ? notificationPrecondition(task) : {}),
          ...(singleSource ? { sourceTaskId: singleSource.taskId } : {}),
        },
      );
      if (result.status === 'conflict') {
        const files = (result.conflicts || result.files).join(', ');
        setSyncError(t('Overlapping edits in {files}. Sync stopped without overwriting either version.', { files }));
        setDiffOpen(false);
        return;
      }
      // A newer preview may already show edits made after this Pull.
      // Recheck even if the workspace refresh returns the same revision.
      if (preview === previewRequest.current) setSummary(null);
      setRetry(value => value + 1);
      setDiffOpen(false);
      setDiff(null);
      // A rejected Pull may have failed before syncing any files. Only a
      // saved notification still needs its error beside Retry.
      if (mode === 'context' && !pendingSyncNotification(task.pendingManuscriptSync)) onNotificationError('');
      onSynced();
    } catch (e) {
      const message = errorText(e instanceof Error ? e.message : String(e));
      // Refresh may move this failure to the saved context's Retry control.
      if (mode === 'notify') {
        onNotificationError(message);
        onSynced();
      } else setSyncError(message);
    } finally {
      setBusy(null);
    }
  }, [api, busy, disabled, onSynced, onNotificationError, sources, task.id, task.pendingManuscriptSync]);

  if (!summary?.ahead && !error && !previewError) return null;

  const singleSource = summary?.sources?.length === 1 ? summary.sources[0] : null;
  const headline = singleSource
    ? t('Updated from “{title}”', { title: singleSource.title })
    : t('Manuscript updated');
  const fileLabel = summary
    ? (summary.files.length === 1 ? summary.files[0] : tn(summary.files.length, '{n} file', '{n} files'))
    : '';

  return (
    <>
      <section className="task-sync-banner" data-task-sync-banner="true" aria-label={t('Manuscript updates')}>
        {previewError && (
          <div className="task-sync-banner-row">
            <p id={previewErrorId} className="task-sync-alert" role="alert">{previewError}</p>
            <button type="button" className="task-sync-btn ghost" aria-describedby={previewErrorId} onClick={() => setRetry(value => value + 1)}>{t('Retry')}</button>
          </div>
        )}
        {summary?.ahead && (
          <div className="task-sync-banner-row">
            <div className="task-sync-banner-info">
              <Icon name="pull" size={14}/>
              <span className="task-sync-banner-title">{headline}</span>
              <span className="task-sync-delta" aria-label={t('{added} added, {removed} removed', { added: summary.added, removed: summary.removed })}>
                <ins>+{summary.added}</ins>
                <del>−{summary.removed}</del>
              </span>
              {fileLabel && <span className="task-sync-banner-meta">· {fileLabel}</span>}
            </div>
            <div className="task-sync-banner-actions">
              <button
                type="button"
                className="task-sync-btn ghost"
                data-sync-action="diff"
                onClick={() => { setSyncError(''); setDiff(null); setDiffOpen(true); }}
              >
                {t('Diff')}
              </button>
              <button
                type="button"
                className="task-sync-btn"
                data-sync-action="context"
                disabled={busy !== null || disabled}
                onClick={() => void runSync('context')}
              >
                {busy === 'context' ? t('Syncing…') : t('Sync context')}
              </button>
              <button
                type="button"
                className="task-sync-btn primary"
                data-sync-action="notify"
                disabled={busy !== null || disabled}
                onClick={() => void runSync('notify')}
              >
                {busy === 'notify' ? t('Notifying…') : t('Sync & notify')}
              </button>
            </div>
          </div>
        )}
        {error && <p className="task-sync-alert" role="alert">{error}</p>}
      </section>
      <TaskSyncDiffDialog
        open={diffOpen}
        disabled={disabled}
        loading={!currentDiff}
        error={currentDiff?.error ?? ''}
        syncError={error}
        summary={currentDiff?.detail ?? null}
        busy={busy}
        onClose={() => setDiffOpen(false)}
        onSync={mode => void runSync(mode)}
      />
    </>
  );
}

// Saved context and pending notifications survive preview refreshes.
export function PendingSyncChip({
  pending,
  notificationError,
  disabled = false,
  onDismiss,
  onNotify,
}: {
  pending: NonNullable<Task['pendingManuscriptSync']>;
  notificationError?: string;
  disabled?: boolean;
  onDismiss: () => void;
  onNotify: () => Promise<TaskSyncResult>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const retry = Boolean(pendingSyncNotification(pending));
  const alertId = useId();
  const notify = async () => {
    setBusy(true);
    setError('');
    try {
      const result = await onNotify();
      if (result.status === 'conflict') {
        const files = (result.conflicts || result.files).join(', ');
        setError(t('Overlapping edits in {files}. Sync stopped without overwriting either version.', { files }));
      }
    } catch (e) {
      setError(errorText(e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(false);
    }
  };
  const fileLabel = pending.files.length === 1
    ? pending.files[0]
    : tn(pending.files.length, '{n} file', '{n} files');
  return (
    <div className="task-sync-chip-row" data-pending-sync-chip="true">
      <span className="task-sync-chip">
        <Icon name="pull" size={12}/>
        <span className="task-sync-chip-label">
          {pending.sourceTitle
            ? t('Synced from “{title}”', { title: pending.sourceTitle })
            : t('Synced changes')}
        </span>
        <span className="task-sync-delta">
          <ins>+{pending.added}</ins>
          <del>−{pending.removed}</del>
        </span>
        <span className="task-sync-banner-meta">· {fileLabel}</span>
        <button
          type="button"
          className="task-sync-chip-remove"
          aria-label={t('Remove synced context')}
          title={t('Remove synced context from next message')}
          disabled={disabled || busy}
          onClick={onDismiss}
        >
          <Icon name="close" size={11}/>
        </button>
      </span>
      {(retry || error) && (
        <p id={alertId} className="task-sync-alert" role="alert">
          {retry && t('Agent notification pending.')} {error || notificationError}
        </p>
      )}
      <button type="button" className="task-sync-btn ghost" disabled={disabled || busy}
        aria-describedby={retry || error ? alertId : undefined} onClick={() => void notify()}>
        {busy ? t('Notifying…') : retry ? t('Retry') : t('Sync & notify')}
      </button>
    </div>
  );
}

// Compact 1-line disclosure in Task B's conversation stream showing what was
// synced from the manuscript, expanding to the compact per-file diff.
export function SyncTimelineItem({ item }: { item: TimelineItem }) {
  const meta = item.meta?.manuscriptSync;
  if (!meta) return null;
  const label = meta.sourceTitle
    ? t('Synced changes from “{title}”', { title: meta.sourceTitle })
    : t('Synced manuscript updates');
  const fileLabel = meta.files.length === 1
    ? meta.files[0]
    : tn(meta.files.length, '{n} file', '{n} files');
  const modeLabel = meta.mode === 'notify' ? t('Notified') : t('Context synced');

  return (
    <details className="sync-event" data-sync-event="true" data-item-id={item.id}>
      <summary>
        <Icon name="pull" size={13}/>
        <span className="sync-event-label">{label}</span>
        <span className="task-sync-delta">
          <ins>+{meta.added}</ins>
          <del>−{meta.removed}</del>
        </span>
        <span className="sync-event-files">· {fileLabel}</span>
        <span className="sync-event-mode">{modeLabel}</span>
        <span className="sync-event-chevron" aria-hidden="true">
          <Icon name="chevronDown" size={13}/>
        </span>
      </summary>
      <div className="sync-event-body">
        {meta.note && <p className="sync-event-note">{meta.note}</p>}
        <FileDiffs changes={item.changes} files={meta.files}/>
      </div>
    </details>
  );
}
