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

/** Record intent at the time of navigation, even between two manuscripts
 * (both have an empty task ID). Snapshot defaults bypass manual selection. */
export function createTaskNavigation(
  select: (id: string) => void,
  setProject: (id: string) => void,
  setPending: (id: string | null) => void,
) {
  let manualNavSeq = 0;
  function setSelected(id: string) {
    manualNavSeq++;
    setPending(null);
    select(id);
  }
  return {
    setSelected,
    switchProject(id: string) {
      setProject(id);
      setSelected('');
    },
    async takeOpenTask(pull: () => Promise<string | null>) {
      const startedSeq = manualNavSeq;
      const id = await pull();
      if (id && startedSeq === manualNavSeq) setPending(id);
    },
  };
}

/** An absent default must leave the next manual navigation unmarked. */
export function startupTaskSelection(tasks: readonly { id: string; archivedAt?: number | null }[], selected: string): string | null {
  if (selected) return null;
  return tasks.findLast(task => !task.archivedAt)?.id || null;
}
