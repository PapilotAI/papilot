import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { Snapshot, Task, TaskSyncResult, TaskSyncTarget } from '../shared.ts';
import type { ConversationApi } from './conversation.tsx';
import { errorText, t, tn } from './i18n.ts';
import { Icon } from './icons.tsx';
import { pruneChangedSubmissions, syncBatchRetries, syncTargetIds, unresolvedSyncTargets, type SyncDiscovery, type SyncRetry } from './refresh.ts';
import './task-sync.css';

function batchError(results: TaskSyncResult[], targets: TaskSyncTarget[]) {
  const failures = results.filter(result => result.status === 'error');
  const conflicts = results.filter(result => result.status === 'conflict');
  const messages = failures.map(result => {
    const title = targets.find(item => item.taskId === result.taskId)?.title || result.taskId;
    return [title, errorText(result.error || '')].join(' — ');
  });
  if (conflicts.length) {
    const parts = conflicts.map(c => {
      const title = targets.find(item => item.taskId === c.taskId)?.title || c.taskId;
      return t('“{title}” ({files})', { title, files: (c.conflicts || c.files).join(', ') });
    });
    messages.push(t('Overlapping edits prevented syncing {targets}. Resolve in those tasks without losing edits.', { targets: parts.join('; ') }));
  }
  return messages.join(' ');
}

type Selection = {
  selected: Set<string>;
  draft?: { revisions: Map<string, string | null>; text: string };
};

// A failed enqueue may issue a revision before discovery catches up.
// Explicit absence is a precondition too.
function notificationRevisions(targets: TaskSyncTarget[], failures: TaskSyncResult[]) {
  const revisions = new Map(targets.map(item => [item.taskId, item.pendingNotificationId ?? null]));
  for (const { taskId, pendingNotificationId } of failures) {
    if (pendingNotificationId !== undefined && revisions.has(taskId)) revisions.set(taskId, pendingNotificationId);
  }
  return revisions;
}

function retainSelection({ draft }: Selection, selected: Set<string>, current?: Map<string, string | null>): Selection {
  if (!draft) return { selected };
  const revisions = new Map(draft.revisions);
  for (const [id, revision] of revisions) {
    if (current && current.get(id) !== revision) selected.delete(id);
    if (!selected.has(id)) revisions.delete(id);
  }
  return { selected, draft: revisions.size ? { ...draft, revisions } : undefined };
}

export interface TaskSyncPushProps {
  task: Task;
  snapshot: Snapshot;
  /** Changes whenever tasks on this paper or manuscript revisions change. */
  revisionKey: string;
  api: ConversationApi;
  disabled?: boolean;
  onSynced: () => void;
}

// Inline push sync row rendered directly below TaskSaved when other active
// tasks on the same paper are behind the manuscript. Renders nothing when no
// other active tasks need syncing (Motivated UI).
export function TaskSyncPush({ task, snapshot, revisionKey, api, disabled = false, onSynced }: TaskSyncPushProps) {
  const noteId = useId();
  const [candidates, setCandidates] = useState<TaskSyncTarget[]>([]);
  // A retry can outlive the server's target list. Use live status for both
  // the visible controls and the IDs submitted by the batch actions.
  const eligible = useMemo(() => syncTargetIds(task, snapshot), [task, snapshot]);
  const targets = candidates.filter(item => item.status !== 'uncertain' && eligible.has(item.taskId));
  const [{ selected, draft }, setSelection] = useState<Selection>({ selected: new Set() });
  const recipients = targets.filter(item => selected.has(item.taskId));
  // Never extend an existing note to a recipient selected by discovery.
  const activeDraft = draft && recipients.every(item => draft.revisions.has(item.taskId)) ? draft : undefined;
  const note = activeDraft?.text ?? '';
  const [busy, setBusy] = useState<'context' | 'notify' | null>(null);
  const [confirmation, setConfirmation] = useState('');
  const discoveryErrorId = useId();
  const [retry, setRetry] = useState(0);
  const [discoveryError, setDiscoveryError] = useState('');
  const [syncError, setSyncError] = useState('');
  const [batchErrors, setBatchErrors] = useState<TaskSyncResult[]>([]);
  const error = discoveryError || syncError || batchError(batchErrors, targets);
  const initializedFor = useRef('');
  const discovery = useRef<SyncDiscovery | null>(null);
  // Only an uninterrupted run of reads showing the submitted state can
  // predate an enqueue. A recipient can disappear and return with no ID.
  const unchangedDuringPush = useRef<Map<string, string | null> | null>(null);
  // Record only submissions that settled during this particular read.
  const submissionsDuringRead = useRef<Map<string, string | null> | null>(null);
  // A failed enqueue may have already synced the target, removing it from
  // the server's ahead list. Keep it available for a notification retry.
  const retryTargets = useRef<SyncRetry[]>([]);
  const updateRetries = (retries: SyncRetry[]) => {
    retryTargets.current = retries;
    setBatchErrors(retries.map(item => item.failure));
  };

  const reconcile = (retries: SyncRetry[], ahead: TaskSyncTarget[], tasks: Task[], initialize = false, submitted?: Map<string, string | null>) => {
    const retained = unresolvedSyncTargets(retries, ahead, tasks, submitted);
    updateRetries(retained);
    const list = [...ahead];
    for (const retry of retained) if (!list.some(item => item.taskId === retry.taskId)) list.push(retry);
    setCandidates(list);
    // Keep a newly behind recipient available without inheriting a stale
    // selection, draft or error from an earlier notification.
    const retired = new Set(retries.filter(item => !retained.includes(item)).map(item => item.taskId));
    const retryIds = new Set(retained.map(item => item.taskId));
    const current = notificationRevisions(list, retained.map(item => item.failure));
    setSelection(prev => {
      const next = new Set<string>();
      for (const { taskId, overlapping } of list) {
        if (retired.has(taskId)) continue;
        const select = initialize && !submitted?.has(taskId) && !retryIds.has(taskId) ? overlapping : prev.selected.has(taskId);
        if (select) next.add(taskId);
      }
      return retainSelection(prev, next, current);
    });
  };

  useEffect(() => {
    // Also prune a stale batch response arriving after a recipient disappeared.
    const live = (item: TaskSyncTarget) => eligible.has(item.taskId);
    if (candidates.every(live) && retryTargets.current.every(live)) return;
    const hadRetries = retryTargets.current.length > 0;
    updateRetries(retryTargets.current.filter(live));
    setCandidates(candidates.filter(live));
    setSelection(prev => retainSelection(prev, new Set([...prev.selected].filter(id => eligible.has(id)))));
    if (hadRetries && !retryTargets.current.length) setSyncError('');
  }, [eligible, candidates]);

  useEffect(() => {
    const controller = new AbortController();
    const submitted = new Map<string, string | null>();
    submissionsDuringRead.current = submitted;
    void api<{ targets: TaskSyncTarget[]; sourceFiles: string[] }>(
      `/projects/${encodeURIComponent(task.projectId)}/tasks/${encodeURIComponent(task.id)}/sync-targets`,
      undefined,
      controller.signal,
    ).then(data => {
      if (controller.signal.aborted) return;
      submissionsDuringRead.current = null;
      setDiscoveryError('');
      const initKey = `${task.id}:${task.delivery?.accepted ?? ''}`;
      const list = data?.targets ?? [];
      const next = { targets: list, tasks: snapshot.tasks };
      if (unchangedDuringPush.current && discovery.current)
        pruneChangedSubmissions(unchangedDuringPush.current, discovery.current, next);
      discovery.current = next;
      const initialize = initializedFor.current !== initKey;
      initializedFor.current = initKey;
      reconcile(retryTargets.current, list, snapshot.tasks, initialize, submitted);
    }).catch(cause => {
      if (controller.signal.aborted) return;
      submissionsDuringRead.current = null;
      setCandidates([]);
      setDiscoveryError(errorText(cause instanceof Error ? cause.message : String(cause)));
    });
    return () => { submissionsDuringRead.current = null; controller.abort(); };
  }, [api, task.id, task.projectId, task.delivery?.accepted, revisionKey, retry]);

  useEffect(() => {
    if (!confirmation || targets.length > 0 || error) return;
    const timer = window.setTimeout(() => setConfirmation(''), 5000);
    return () => window.clearTimeout(timer);
  }, [confirmation, targets.length, error]);

  const toggleTarget = (taskId: string) => {
    setSyncError('');
    setConfirmation('');
    setSelection(prev => {
      const next = new Set(prev.selected);
      if (next.has(taskId)) next.delete(taskId);
      else next.add(taskId);
      return { selected: next };
    });
  };

  const runSync = async (mode: 'context' | 'notify') => {
    const taskIds = recipients.map(item => item.taskId);
    if (!taskIds.length || busy || disabled) return;
    const before = discovery.current;
    const revisions = activeDraft?.revisions ?? notificationRevisions(recipients, batchErrors);
    const unchanged = new Map(revisions);
    unchangedDuringPush.current = unchanged;
    const expectedNotificationIds = Object.fromEntries(taskIds.flatMap(id => {
      const revision = revisions.get(id);
      return revision ? [[id, revision]] : [];
    }));
    const settle = (results: TaskSyncResult[]) => {
      const latest = discovery.current;
      const batch = syncBatchRetries(retryTargets.current, recipients, results, latest?.tasks ?? snapshot.tasks);
      for (const [id, revision] of unchanged) submissionsDuringRead.current?.set(id, revision);
      // Only the direct response can advance a submitted draft to an issued
      // revision. Reconcile that result with any intervening discovery below.
      const remaining = recipients.filter(item => batch.selected.has(item.taskId));
      const draft = activeDraft && remaining.length ? {
        text: activeDraft.text,
        revisions: notificationRevisions(remaining, batch.retries.map(item => item.failure)),
      } : undefined;
      setSelection({ selected: batch.selected, draft });
      if (latest && latest !== before) {
        reconcile(batch.retries, latest.targets, latest.tasks, false, unchanged);
      } else {
        setCandidates(targets.filter(item => !batch.resolved.has(item.taskId)));
        updateRetries(batch.retries);
      }
    };
    setBusy(mode);
    setSyncError('');
    setConfirmation('');
    try {
      const response = await api<{ results: TaskSyncResult[] }>(
        `/projects/${encodeURIComponent(task.projectId)}/sync-manuscript`,
        {
          sourceTaskId: task.id,
          taskIds,
          mode,
          ...(mode === 'notify' && Object.keys(expectedNotificationIds).length ? { expectedNotificationIds } : {}),
          ...(mode === 'notify' && note.trim() ? { note: note.trim() } : {}),
        },
      );
      const results = response?.results ?? [];
      const synced = results.filter(r => r.status === 'synced');
      settle(results);
      if (synced.length) {
        setConfirmation(mode === 'notify'
          ? tn(synced.length, 'Synced and notified {n} task', 'Synced and notified {n} tasks')
          : tn(synced.length, 'Synced to {n} task', 'Synced to {n} tasks'));
      }
      onSynced();
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      if (mode === 'notify') {
        // A lost response gives us no new revisions. Bind each retry to
        // exactly what we sent, including the absence of a notification.
        const failures: TaskSyncResult[] = taskIds.map(taskId => ({
          taskId, mode, status: 'error', files: [], error,
          pendingNotificationId: expectedNotificationIds[taskId] ?? null,
        }));
        settle(failures);
      } else setSyncError(errorText(error));
    } finally {
      unchangedDuringPush.current = null;
      setBusy(null);
    }
  };

  if (!targets.length && !confirmation && !error) return null;

  const selectedCount = recipients.length;

  return (
    <section className="task-sync-push" data-task-sync-push="true" aria-label={t('Sync to other tasks')}>
      {confirmation && !targets.length && !error ? (
        <div className="task-sync-confirmed">
          <span className="task-sync-confirmed-text" role="status">
            <Icon name="check" size={13}/>
            <span>{confirmation}</span>
          </span>
          <button
            type="button"
            className="task-sync-dismiss"
            aria-label={t('Dismiss')}
            onClick={() => setConfirmation('')}
          >
            <Icon name="close" size={13}/>
          </button>
        </div>
      ) : (
        <>
          {targets.length > 0 && (
            <>
              <div className="task-sync-push-row">
                <span className="task-sync-push-label">
                  <Icon name="pull" size={13}/>
                  <span>{t('Sync to other tasks')}</span>
                </span>
                <div className="task-sync-targets" role="group" aria-label={t('Active tasks')}>
                  {targets.map(target => {
                    const isSelected = selected.has(target.taskId);
                    return (
                      <button
                        key={target.taskId}
                        type="button"
                        className="task-sync-target"
                        data-sync-target={target.taskId}
                        data-overlapping={target.overlapping ? 'true' : undefined}
                        aria-pressed={isSelected}
                        disabled={busy !== null || disabled}
                        onClick={() => toggleTarget(target.taskId)}
                      >
                        <span className="task-sync-target-check" aria-hidden="true">
                          {isSelected && <Icon name="check" size={10}/>}
                        </span>
                        <span className="task-sync-target-title">{target.title}</span>
                        {target.overlapping && (
                          <span className="task-sync-overlap">{t('overlap')}</span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
              <div className="task-sync-push-controls">
                {selectedCount > 0 && (
                  <>
                    <label htmlFor={noteId} className="task-sync-sr">{t('Optional note when notifying')}</label>
                    <input
                      id={noteId}
                      type="text"
                      className="task-sync-note"
                      value={note}
                      disabled={busy !== null || disabled}
                      placeholder={t('Optional note when notifying…')}
                      onChange={event => {
                        const text = event.target.value;
                        setSelection({ selected, draft: text ? { revisions: notificationRevisions(recipients, batchErrors), text } : undefined });
                      }}
                    />
                  </>
                )}
                <div className="task-sync-actions">
                  <button
                    type="button"
                    className="task-sync-btn"
                    data-sync-action="context"
                    disabled={busy !== null || disabled || selectedCount === 0}
                    onClick={() => void runSync('context')}
                  >
                    {busy === 'context' ? t('Syncing…') : t('Sync context')}
                  </button>
                  <button
                    type="button"
                    className="task-sync-btn primary"
                    data-sync-action="notify"
                    disabled={busy !== null || disabled || selectedCount === 0}
                    onClick={() => void runSync('notify')}
                  >
                    {busy === 'notify' ? t('Notifying…') : t('Sync & notify')}
                  </button>
                </div>
              </div>
            </>
          )}
          {confirmation && (
            <div className="task-sync-confirmed">
              <span className="task-sync-confirmed-text" role="status">
                <Icon name="check" size={13}/>
                <span>{confirmation}</span>
              </span>
            </div>
          )}
          {error && (
            <div className="task-sync-push-row">
              <p id={discoveryErrorId} className="task-sync-alert" role="alert">{error}</p>
              {discoveryError && (
                <button type="button" className="task-sync-btn ghost" aria-describedby={discoveryErrorId} onClick={() => setRetry(value => value + 1)}>{t('Retry')}</button>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
