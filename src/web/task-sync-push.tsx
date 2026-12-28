import { useEffect, useId, useRef, useState } from 'react';
import type { Task, TaskSyncResult, TaskSyncTarget } from '../shared.ts';
import type { ConversationApi } from './conversation.tsx';
import { errorText, t, tn } from './i18n.ts';
import { Icon } from './icons.tsx';
import './task-sync.css';

export interface TaskSyncPushProps {
  task: Task;
  /** Changes whenever tasks on this paper or manuscript revisions change. */
  revisionKey: string;
  api: ConversationApi;
  disabled?: boolean;
  onSynced: () => void;
}

// Inline push sync row rendered directly below TaskSaved when other active
// tasks on the same paper are behind the manuscript. Renders nothing when no
// other active tasks need syncing (Motivated UI).
export function TaskSyncPush({ task, revisionKey, api, disabled = false, onSynced }: TaskSyncPushProps) {
  const noteId = useId();
  const [targets, setTargets] = useState<TaskSyncTarget[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState<'context' | 'notify' | null>(null);
  const [confirmation, setConfirmation] = useState('');
  const [error, setError] = useState('');
  const initializedFor = useRef('');
  // A failed enqueue may have already synced the target, removing it from
  // the server's ahead list. Keep it available for a notification retry.
  const retryTargets = useRef<TaskSyncTarget[]>([]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    void api<{ targets: TaskSyncTarget[]; sourceFiles: string[] }>(
      `/projects/${encodeURIComponent(task.projectId)}/tasks/${encodeURIComponent(task.id)}/sync-targets`,
      undefined,
      controller.signal,
    ).then(data => {
      if (!active) return;
      const initKey = `${task.id}:${task.delivery?.accepted ?? ''}`;
      const list = [...(data?.targets ?? [])];
      if (initializedFor.current !== initKey) retryTargets.current = [];
      for (const retry of retryTargets.current) if (!list.some(item => item.taskId === retry.taskId)) list.push(retry);
      setTargets(list);
      setSelected(prev => {
        if (initializedFor.current !== initKey) {
          initializedFor.current = initKey;
          return new Set(list.filter(item => item.overlapping).map(item => item.taskId));
        }
        const valid = new Set(list.map(item => item.taskId));
        const next = new Set<string>();
        for (const id of prev) if (valid.has(id)) next.add(id);
        return next;
      });
    }).catch(() => {
      if (active) setTargets([]);
    });
    return () => { active = false; controller.abort(); };
  }, [api, task.id, task.projectId, task.delivery?.accepted, revisionKey]);

  useEffect(() => {
    if (!confirmation || targets.length > 0 || error) return;
    const timer = window.setTimeout(() => setConfirmation(''), 5000);
    return () => window.clearTimeout(timer);
  }, [confirmation, targets.length, error]);

  const toggleTarget = (taskId: string) => {
    setError('');
    setConfirmation('');
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(taskId)) next.delete(taskId);
      else next.add(taskId);
      return next;
    });
  };

  const runSync = async (mode: 'context' | 'notify') => {
    const taskIds = targets.filter(item => selected.has(item.taskId)).map(item => item.taskId);
    if (!taskIds.length || busy || disabled) return;
    setBusy(mode);
    setError('');
    setConfirmation('');
    try {
      const response = await api<{ results: TaskSyncResult[] }>(
        `/projects/${encodeURIComponent(task.projectId)}/sync-manuscript`,
        {
          sourceTaskId: task.id,
          taskIds,
          mode,
          ...(note.trim() ? { note: note.trim() } : {}),
        },
      );
      const results = response?.results ?? [];
      const synced = results.filter(r => r.status === 'synced');
      const resolved = new Set(results.filter(r => r.status === 'synced' || r.status === 'up_to_date').map(r => r.taskId));
      const conflicts = results.filter(r => r.status === 'conflict');
      const remaining = targets.filter(item => !resolved.has(item.taskId));
      setTargets(remaining);
      const failures = results.filter(r => r.status === 'error');
      const retry = new Set([...conflicts, ...failures].map(r => r.taskId));
      retryTargets.current = remaining.filter(item => retry.has(item.taskId));
      setSelected(retry);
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
      setError(messages.join(' '));
      if (synced.length) {
        if (!retry.size) setNote('');
        setConfirmation(mode === 'notify'
          ? tn(synced.length, 'Synced and notified {n} task', 'Synced and notified {n} tasks')
          : tn(synced.length, 'Synced to {n} task', 'Synced to {n} tasks'));
      }
      onSynced();
    } catch (e) {
      setError(errorText(e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(null);
    }
  };

  if (!targets.length && !confirmation && !error) return null;

  const selectedCount = targets.filter(item => selected.has(item.taskId)).length;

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
                      onChange={event => setNote(event.target.value)}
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
          {error && <p className="task-sync-alert" role="alert">{error}</p>}
        </>
      )}
    </section>
  );
}
