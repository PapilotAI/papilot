export type PendingOpenTaskResolution =
  | { status: 'wait' }
  | { status: 'open'; taskId: string; projectId: string }
  | { status: 'drop' };

/**
 * Resolves a notification-clicked task ID against the loaded workspace snapshot.
 * Distinguishes "snapshot not loaded yet" (`wait`) from "snapshot loaded and
 * task is absent or deleting" (`drop`) so cold-window clicks are never dropped.
 */
export function resolvePendingOpenTask(
  pendingTaskId: string | null,
  tasks: readonly { id: string; projectId: string; status: string }[] | null | undefined,
): PendingOpenTaskResolution {
  if (!pendingTaskId) return { status: 'drop' };
  if (!tasks) return { status: 'wait' };
  const found = tasks.find(task => task.id === pendingTaskId && task.status !== 'deleting');
  if (!found) return { status: 'drop' };
  return { status: 'open', taskId: found.id, projectId: found.projectId };
}

/**
 * Returns true only when no newer manual navigation happened while an async
 * `takeOpenTask()` IPC request was in flight.
 */
export function shouldApplyOpenTask(requestedNavSeq: number, currentNavSeq: number): boolean {
  return requestedNavSeq === currentNavSeq;
}

/** An absent default must leave the next manual navigation unmarked. */
export function startupTaskSelection(tasks: readonly { id: string; archivedAt?: number | null }[], selected: string): string | null {
  if (selected) return null;
  return tasks.findLast(task => !task.archivedAt)?.id || null;
}
