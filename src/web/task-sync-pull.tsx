import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type {
  ManuscriptUpdateSummary,
  Task,
  TaskSyncResult,
  TimelineItem,
} from '../shared.ts';
import { ActionMenu } from './action-menu.tsx';
import type { ConversationApi } from './conversation.tsx';
import { FileDiffs } from './file-changes.tsx';
import { errorText, t, tn } from './i18n.ts';
import { Icon } from './icons.tsx';
import {
  manuscriptUpdateFingerprint,
  notificationPrecondition,
  pendingSyncNotification,
  pullPreviewError,
  syncResolved,
} from './refresh.ts';
import './task-sync.css';

// Revision-scoped dismissal maps shared across task switches in the current session.
// Dismissing hides only the exact update state shown; any newer manuscript edit
// produces a new fingerprint and resurfaces the banner automatically.
const dismissedUpdates = new Map<string, string>();
const dismissedPreviewErrors = new Map<string, string>();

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
// accepted changes ahead of Task B's base. Zero chrome when up to date or dismissed.
export function TaskSyncBanner({ task, revisionKey, api, disabled = false, onSynced, notificationError, onNotificationError }: TaskSyncBannerProps) {
  const [summary, setSummary] = useState<ManuscriptUpdateSummary | null>(null);
  const [dismissedFingerprint, setDismissedFingerprint] = useState(() => dismissedUpdates.get(task.id) ?? '');
  const [dismissedErrorKey, setDismissedErrorKey] = useState(() => dismissedPreviewErrors.get(task.id) ?? '');
  const previewRequest = useRef(0);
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
    setDismissedFingerprint(dismissedUpdates.get(task.id) ?? '');
    setDismissedErrorKey(dismissedPreviewErrors.get(task.id) ?? '');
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
      dismissedPreviewErrors.delete(task.id);
      setDismissedErrorKey('');
      if (data?.ahead) {
        const fingerprint = manuscriptUpdateFingerprint(data);
        const dismissed = dismissedUpdates.get(task.id) ?? '';
        if (dismissed && dismissed !== fingerprint) {
          dismissedUpdates.delete(task.id);
          setDismissedFingerprint('');
        }
        setSummary(data);
      } else {
        dismissedUpdates.delete(task.id);
        setDismissedFingerprint('');
        setSummary(null);
        setSyncError('');
        if (data?.ahead === false && syncResolved(data.ahead, task.pendingManuscriptSync)) onNotificationError('');
      }
    }).catch(cause => {
      if (request === previewRequest.current) {
        const message = errorText(pullPreviewError(cause));
        setPreviewError(message);
        setSummary(null);
        if (!message) {
          dismissedPreviewErrors.delete(task.id);
          setDismissedErrorKey('');
        }
      }
    });
    return () => { previewRequest.current++; controller.abort(); };
  }, [api, task.id, task.lastSyncedAt, revisionKey, retry, onNotificationError]);

  const sources = summary?.sources;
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
        return;
      }
      // A newer preview may already show edits made after this Pull.
      // Recheck even if the workspace refresh returns the same revision.
      if (preview === previewRequest.current) setSummary(null);
      dismissedUpdates.delete(task.id);
      setDismissedFingerprint('');
      setRetry(value => value + 1);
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

  const currentFingerprint = summary?.ahead ? manuscriptUpdateFingerprint(summary) : '';
  const showSummary = Boolean(summary?.ahead && (!dismissedFingerprint || dismissedFingerprint !== currentFingerprint));
  const previewErrorKey = previewError ? `${revisionKey}:${previewError}` : '';
  const showPreviewError = Boolean(previewError && (!dismissedErrorKey || dismissedErrorKey !== previewErrorKey));

  if (!showSummary && !error && !showPreviewError) return null;

  const singleSource = summary?.sources?.length === 1 ? summary.sources[0] : null;
  const headline = singleSource
    ? t('Updated from “{title}”', { title: singleSource.title })
    : t('Manuscript updated');
  const fileLabel = summary
    ? (summary.files.length === 1 ? summary.files[0] : tn(summary.files.length, '{n} file', '{n} files'))
    : '';
  const detailLabel = summary?.places?.length ? summary.places.join(', ') : fileLabel;

  const dismissSummary = () => {
    if (!currentFingerprint) return;
    dismissedUpdates.set(task.id, currentFingerprint);
    setDismissedFingerprint(currentFingerprint);
    setSyncError('');
  };

  const dismissPreviewError = () => {
    if (!previewErrorKey) return;
    dismissedPreviewErrors.set(task.id, previewErrorKey);
    setDismissedErrorKey(previewErrorKey);
  };

  return (
    <div className="task-sync-banner" data-task-sync-banner="true" role="group" aria-label={t('Manuscript updates')}>
      {showPreviewError && (
        <div className="task-sync-banner-row">
          <p id={previewErrorId} className="task-sync-alert" role="alert">{previewError}</p>
          <div className="task-sync-banner-actions">
            <button type="button" className="task-sync-btn ghost" aria-describedby={previewErrorId} onClick={() => setRetry(value => value + 1)}>{t('Retry')}</button>
            <button
              type="button"
              className="task-sync-dismiss"
              data-sync-action="dismiss"
              aria-label={t('Dismiss')}
              title={t('Dismiss')}
              onClick={dismissPreviewError}
            >
              <Icon name="close" size={14}/>
            </button>
          </div>
        </div>
      )}
      {showSummary && summary && (
        <div className="task-sync-banner-row">
          <div className="task-sync-banner-info">
            <Icon name="pull" size={14}/>
            <span className="task-sync-banner-title">{headline}</span>
            <span className="task-sync-delta" aria-label={t('{added} added, {removed} removed', { added: summary.added, removed: summary.removed })}>
              <ins>+{summary.added}</ins>
              <del>−{summary.removed}</del>
            </span>
            {detailLabel && (
              <span className="task-sync-banner-meta">
                <span className="task-sync-sep" aria-hidden="true">·</span>
                <span className="task-sync-banner-meta-text">{detailLabel}</span>
              </span>
            )}
          </div>
          <div className="task-sync-banner-actions">
            <div className="task-sync-split">
              <button
                type="button"
                className="task-sync-btn primary task-sync-split-main"
                data-sync-action="context"
                disabled={busy !== null || disabled}
                onClick={() => void runSync('context')}
              >
                {busy === 'notify' ? t('Notifying…') : busy === 'context' ? t('Syncing…') : t('Sync')}
              </button>
              <ActionMenu
                align="end"
                label={t('Sync options')}
                className="task-sync-btn primary task-sync-split-trigger"
                menuClassName="task-sync-menu"
                disabled={busy !== null || disabled}
                actions={[
                  {
                    id: 'context',
                    label: t('Sync'),
                    detail: t('Update files for your next message'),
                    select: () => void runSync('context'),
                  },
                  {
                    id: 'notify',
                    label: t('Sync & notify agent'),
                    detail: t('Update files and ask the agent to check them now'),
                    select: () => void runSync('notify'),
                  },
                ]}
              >
                <Icon name="chevronDown" size={12}/>
              </ActionMenu>
            </div>
            <button
              type="button"
              className="task-sync-dismiss"
              data-sync-action="dismiss"
              aria-label={t('Dismiss')}
              title={t('Dismiss')}
              disabled={busy !== null}
              onClick={dismissSummary}
            >
              <Icon name="close" size={14}/>
            </button>
          </div>
        </div>
      )}
      {error && <p className="task-sync-alert" role="alert">{error}</p>}
    </div>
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
        {busy ? t('Notifying…') : retry ? t('Retry') : t('Notify agent')}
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
