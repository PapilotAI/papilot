import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type {
  ManuscriptUpdateSummary,
  PendingManuscriptSync,
  Task,
  TaskSyncResult,
  TimelineItem,
} from '../shared.ts';
import type { ConversationApi } from './conversation.tsx';
import { FileDiffs } from './file-changes.tsx';
import { errorText, t, tn } from './i18n.ts';
import { Icon } from './icons.tsx';
import './task-sync.css';

function isPointerOutside(event: PointerEvent, dialog: HTMLDialogElement): boolean {
  const rect = dialog.getBoundingClientRect();
  return event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom;
}

export interface TaskSyncDiffDialogProps {
  open: boolean;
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
export function TaskSyncDiffDialog({ open, loading, error, syncError, summary, busy, onClose, onSync }: TaskSyncDiffDialogProps) {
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
          disabled={busy !== null || loading || !summary?.ahead}
          onClick={() => onSync('context')}
        >
          {busy === 'context' ? t('Syncing…') : t('Sync context')}
        </button>
        <button
          type="button"
          className="task-sync-btn primary"
          disabled={busy !== null || loading || !summary?.ahead}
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
}

// Single-line pull banner above Task B's composer when the manuscript has
// accepted changes ahead of Task B's base. Zero chrome when up to date.
export function TaskSyncBanner({ task, revisionKey, api, disabled = false, onSynced }: TaskSyncBannerProps) {
  const [summary, setSummary] = useState<ManuscriptUpdateSummary | null>(null);
  const [diffOpen, setDiffOpen] = useState(false);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState('');
  const [diffDetail, setDiffDetail] = useState<ManuscriptUpdateSummary | null>(null);
  const [busy, setBusy] = useState<'context' | 'notify' | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    setError('');
    setDiffOpen(false);
    setDiffDetail(null);
  }, [task.id]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    void api<ManuscriptUpdateSummary>(
      `/tasks/${encodeURIComponent(task.id)}/manuscript-updates`,
      undefined,
      controller.signal,
    ).then(data => {
      if (!active) return;
      setSummary(data?.ahead ? data : null);
      if (!data?.ahead) {
        setError('');
      }
    }).catch(() => {
      if (active) setSummary(null);
    });
    return () => { active = false; controller.abort(); };
  }, [api, task.id, task.lastSyncedAt, revisionKey]);

  const openDiff = useCallback(() => {
    setDiffOpen(true);
    setDiffError('');
    setError('');
    setDiffLoading(true);
    void api<ManuscriptUpdateSummary>(`/tasks/${encodeURIComponent(task.id)}/manuscript-updates?diff=1`)
      .then(data => {
        setDiffDetail(data);
      })
      .catch(e => {
        setDiffError(errorText(e instanceof Error ? e.message : String(e)));
      })
      .finally(() => {
        setDiffLoading(false);
      });
  }, [api, task.id]);

  const runSync = useCallback(async (mode: 'context' | 'notify') => {
    if (busy || disabled) return;
    setBusy(mode);
    setError('');
    try {
      const singleSource = summary?.sources?.length === 1 ? summary.sources[0] : null;
      const result = await api<TaskSyncResult>(
        `/tasks/${encodeURIComponent(task.id)}/sync-manuscript`,
        {
          mode,
          ...(singleSource ? { sourceTaskId: singleSource.taskId } : {}),
        },
      );
      if (result.status === 'conflict') {
        const files = (result.conflicts || result.files).join(', ');
        setError(t('Overlapping edits in {files}. Sync stopped without overwriting either version.', { files }));
        setDiffOpen(false);
        return;
      }
      setSummary(null);
      setDiffOpen(false);
      setDiffDetail(null);
      onSynced();
    } catch (e) {
      setError(errorText(e instanceof Error ? e.message : String(e)));
      // A rejected notification may still have synchronized files and saved context.
      if (mode === 'notify') onSynced();
    } finally {
      setBusy(null);
    }
  }, [api, busy, disabled, onSynced, summary?.sources, task.id]);

  if (!summary?.ahead && !error) return null;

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
                onClick={openDiff}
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
        loading={diffLoading}
        error={diffError}
        syncError={error}
        summary={diffDetail ?? summary}
        busy={busy}
        onClose={() => setDiffOpen(false)}
        onSync={mode => void runSync(mode)}
      />
    </>
  );
}

// Removable context chip inside Task B's composer after silent Sync context.
export function PendingSyncChip({
  pending,
  disabled = false,
  onDismiss,
  onNotify,
}: {
  pending: PendingManuscriptSync;
  disabled?: boolean;
  onDismiss: () => void;
  onNotify: () => Promise<TaskSyncResult>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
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
      <button type="button" className="task-sync-btn ghost" disabled={disabled || busy} onClick={() => void notify()}>
        {busy ? t('Notifying…') : t('Sync & notify')}
      </button>
      {error && <p className="task-sync-alert" role="alert">{error}</p>}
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
