import { isSyncEligibleTask, pendingNotificationId, pendingSyncNotification, type Snapshot, type Task, type TaskSyncResult, type TaskSyncTarget } from '../shared.ts';

// Web and VS Code share the same triggers for refreshing an open task's preview.
export function taskSyncRevision(snapshot: Snapshot | null, task?: Task) {
  if (!snapshot?.supportsTaskSync || !task) return;
  const { projectId } = task;
  const project = snapshot.projects.find(item => item.id === projectId);
  if (!project || !isSyncEligibleTask(task, project.path)) return;
  const tasks = snapshot.tasks.filter(item => item.projectId === projectId)
    .map(item => [
      item.id, item.archivedAt ? 1 : 0, item.delivery?.accepted, item.delivery?.mode,
      item.delivery?.pending ? 'pending' : 'complete', item.lastSyncedAt, item.status,
      pendingNotificationId(item.pendingManuscriptSync),
    ].join(':'))
    .join(',');
  return `${snapshot.taskSyncRevisions?.[projectId] ?? ''}:${snapshot.paperRevisions?.[projectId] ?? 0}:${snapshot.manuscriptRevision ?? 0}:${tasks}`;
}

export { pendingSyncNotification };

export function notificationPrecondition(task: Task) {
  const revision = pendingNotificationId(task.pendingManuscriptSync);
  return revision ? { expectedNotificationIds: { [task.id]: revision } } : {};
}

export function syncResolved(ahead: boolean, pending: Task['pendingManuscriptSync']) {
  return !ahead && !pendingSyncNotification(pending);
}

export type SyncDiscovery = { targets: TaskSyncTarget[]; tasks: Task[] };

// Remove a recipient permanently for this POST once discovery advances.
// Comparing just the first and last read would miss a completed notification.
export function pruneChangedSubmissions(unchanged: Map<string, string | null>, before: SyncDiscovery, after: SyncDiscovery) {
  for (const [id, revision] of unchanged) {
    const previous = before.targets.find(item => item.taskId === id);
    const target = after.targets.find(item => item.taskId === id);
    const task = after.tasks.find(item => item.id === id);
    const pending = target ? target.pendingNotificationId : pendingNotificationId(task?.pendingManuscriptSync);
    if (!task || Boolean(previous) !== Boolean(target) || previous?.ahead !== target?.ahead
      || before.tasks.find(item => item.id === id)?.lastSyncedAt !== task.lastSyncedAt
      || (pending ?? null) !== revision) unchanged.delete(id);
  }
}

// A new edit can put a recipient back in discovery after its notification
// was resolved elsewhere. Only retry the notification that actually failed.
export function unresolvedSyncTargets<T extends { taskId: string; failure?: TaskSyncResult }>(
  retries: T[], targets: Pick<TaskSyncTarget, 'taskId' | 'pendingNotificationId'>[], tasks: Task[],
  submitted?: ReadonlyMap<string, string | null>,
) {
  const ahead = new Map(targets.map(target => [target.taskId, target]));
  return retries.filter(({ taskId, failure }) => {
    const task = tasks.find(item => item.id === taskId);
    if (!task) return false;
    const target = ahead.get(taskId);
    const pending = target ? target.pendingNotificationId : pendingNotificationId(task.pendingManuscriptSync);
    // A read overlapping a failed enqueue can still see the precondition
    // we submitted. It cannot retire the revision issued by that enqueue.
    if (failure?.pendingNotificationId && submitted?.get(taskId) === (pending ?? null)) return true;
    // null is a precondition too. A new notification belongs to a different draft.
    if (failure?.pendingNotificationId !== undefined && (pending ?? null) !== failure.pendingNotificationId) return false;
    return Boolean(target || pending);
  });
}

export type SyncRetry = TaskSyncTarget & { failure: TaskSyncResult };

// A batch only settles the recipients it reports on. Keep retry details
// independently of selection so another batch cannot reselect a recipient.
export function syncBatchRetries(previous: SyncRetry[], targets: TaskSyncTarget[], results: TaskSyncResult[], tasks: Task[]) {
  const retries = new Map(previous.map(item => [item.taskId, item]));
  const resolved = new Set<string>();
  const selected = new Set<string>();
  for (const result of results) {
    const id = result.taskId;
    if (result.status === 'error' || result.status === 'conflict') {
      const target = targets.find(item => item.taskId === id);
      if (target) {
        // A failed enqueue can issue a new revision. A conflict or an
        // earlier failure must keep the revision submitted with the draft.
        const previous = retries.get(id)?.failure.pendingNotificationId;
        const original = previous === undefined ? target.pendingNotificationId : previous;
        const issued = result.status === 'error' && result.mode === 'notify' && result.pendingNotificationId !== undefined;
        const failure = issued || original === undefined ? result : { ...result, pendingNotificationId: original };
        retries.set(id, { ...target, failure });
      }
      selected.add(id);
    } else if (result.mode === 'context' && retries.has(id)
      && pendingSyncNotification(tasks.find(item => item.id === id)?.pendingManuscriptSync)) {
      // A silent sync can leave an earlier notification pending.
      selected.add(id);
    } else {
      retries.delete(id);
      resolved.add(id);
    }
  }
  return { retries: [...retries.values()], resolved, selected };
}

export function pullPreviewError(error: unknown) {
  const status = error instanceof Error && 'status' in error ? error.status : undefined;
  if (status === 404 || status === 405 || status === 501) return '';
  return error instanceof Error ? error.message : String(error);
}

// A failed notification may no longer be ahead, but its task must still
// be an eligible recipient in the current workspace snapshot.
export function syncTargetIds(source: Task, snapshot: Pick<Snapshot, 'projects' | 'tasks'>) {
  const project = snapshot.projects.find(item => item.id === source.projectId);
  return new Set(snapshot.tasks.filter(item => project && item.projectId === project.id && item.id !== source.id
    && item.status !== 'uncertain' && isSyncEligibleTask(item, project.path)).map(item => item.id));
}

// Each resource has one request in flight. Replacing its key cancels obsolete
// work and prevents even an already-resolving response from updating the UI.
export class ReadRequest<T> {
  private current: { key: string; controller: AbortController; promise: Promise<void> } | null = null;

  run(key: string, load: (signal: AbortSignal) => Promise<T>, apply: (value: T) => void): Promise<void> {
    if (this.current?.key === key) return this.current.promise;
    this.cancel();
    const controller = new AbortController();
    const promise = Promise.resolve()
      .then(() => load(controller.signal))
      .then(value => { if (!controller.signal.aborted) apply(value); })
      .catch(error => { if (!controller.signal.aborted) throw error; })
      .finally(() => { if (this.current?.controller === controller) this.current = null; });
    this.current = { key, controller, promise };
    return promise;
  }

  cancel() { this.current?.controller.abort(); this.current = null; }
}

// HTTP/1 browsers share a small connection pool across tabs. Long-lived event
// streams can fill that pool and block navigation, assets, and API requests.
export function canStreamUpdates(protocol: string) { return protocol === 'h2' || protocol === 'h3'; }

// A partial timeline read returns only the items written since the last one.
// Changed items replace their earlier version in place, new ones join in time
// order, and every unchanged item keeps its identity so its message is not
// rendered again.
export function mergeTimeline<T extends { id: string; createdAt: number }>(items: T[], changed: T[]): T[] {
  if (!changed.length) return items;
  const updates = new Map(changed.map(item => [item.id, item]));
  const merged = items.map(item => { const next = updates.get(item.id); if (next) updates.delete(item.id); return next || item; });
  return updates.size ? [...merged, ...updates.values()].sort((a, b) => a.createdAt - b.createdAt) : merged;
}

// Old Claude adapters stored a streamed block and its final envelope under
// different indexes. Only unmarked legacy copies are hidden; new streamed replies
// have explicit status, even after interruption. Final records may have been
// overwritten in place, so their position cannot identify the matching copy.
export function visibleTimeline<T extends { id: string; type: string; text: string; status?: string }>(items: T[]): T[] {
  const message = (item: T) => item.type === 'assistant' ? /^(.*:msg_[^:]+):\d+$/.exec(item.id)?.[1] : undefined;
  const completed = new Map<string, Set<string>>();
  for (const item of items) {
    const key = message(item);
    if (key && item.status === 'completed') {
      const texts = completed.get(key) || new Set<string>(); texts.add(item.text); completed.set(key, texts);
    }
  }
  return items.filter(item => {
    if (item.type === 'assistant' && !item.text.trim()) return false;
    const key = message(item);
    return item.status !== undefined || !key || !completed.get(key)?.has(item.text);
  });
}
