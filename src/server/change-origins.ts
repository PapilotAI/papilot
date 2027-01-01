import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Task } from '../shared.ts';

// Which applied task each uncommitted change came from. Applying a task
// merges its accepted edits into the paper folder, where the Uncommitted view
// shows them beside the author's own edits; without this they look alike.
// A change is the task's when the lines it touches now, and the committed
// lines it replaces, lie within one passage the task itself changed: an
// edit the author made on top of it, or beside it, is left unlabelled. Tasks
// applied one after another to the same passage make one change together; it
// is theirs when every line it touches is a line one of them removed or added.

const exec = promisify(execFile);

export interface ChangeUnit { id: string; file: string; old_start: number; old_end: number; new_start: number; new_end: number; old_text: string; new_text: string; text_ops?: [string, number, number, number, number][] }
export interface ChangeOrigin { task: string; title: string }
type Passage = { start: number; lines: string[] };
type Hunk = { removed: Passage; added: Passage };

async function git(root: string, args: string[]) {
  return (await exec('git', args, { cwd: root, timeout: 15_000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } })).stdout;
}
const lines = (text: string) => text.split('\n').map(line => line.replace(/\r$/, ''));
const blob = (root: string, rev: string, file: string) => git(root, ['show', `${rev}:${file}`]).catch(() => null);

// Each passage the task changed in one file, line by line.
export function parseHunks(diff: string): Hunk[] {
  const hunks: Hunk[] = [];
  let hunk: Hunk | null = null;
  for (const line of diff.split('\n')) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (header) hunks.push(hunk = { removed: { start: Number(header[1]), lines: [] }, added: { start: Number(header[2]), lines: [] } });
    else if (hunk && line.startsWith('-')) hunk.removed.lines.push(line.slice(1).replace(/\r$/, ''));
    else if (hunk && line.startsWith('+')) hunk.added.lines.push(line.slice(1).replace(/\r$/, ''));
  }
  return hunks;
}

// Git numbers a nonempty passage from one, and an insertion by the number
// of lines preceding it. Use the same zero-based boundary for both.
const position = (passage: Passage) => passage.start - (passage.lines.length ? 1 : 0);

export async function taskHunks(root: string, file: string, from: string, accepted: string, head: string) {
  const diff = async (to: string) => parseHunks(await git(root, ['--literal-pathspecs', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--ignore-submodules=none', '-U0', from, to, '--', file]));
  const hunks = await diff(accepted);
  if (!hunks.length || from === head) return hunks;
  // The task may have started with other edits, or a later round may have
  // committed lines above it. Translate its old-side anchors into HEAD.
  const changes = await diff(head);
  let shift = 0, i = 0;
  for (const hunk of hunks) {
    while (i < changes.length && position(changes[i].removed) + changes[i].removed.lines.length <= position(hunk.removed)) {
      const { added, removed } = changes[i++];
      shift += added.lines.length - removed.lines.length;
    }
    hunk.removed.start += shift;
  }
  return hunks;
}

// The old side locates the passage. Added lines can move as other edits
// accumulate above it, so match their text only within that passage.
const lineAt = (passage: Passage, number: number) => passage.lines[number - passage.start];
const anchored = (part: Passage, whole: Passage) => part.lines.length && whole.lines.length
  ? part.start < whole.start + whole.lines.length && whole.start < part.start + part.lines.length
  : position(part) === position(whole);
const contains = (whole: string[], part: string[]) => !part.length || whole.some((_, i) => part.every((line, j) => whole[i + j] === line));

const lineOf = (text: string, at: number) => text.slice(0, at).split('\n').length - 1;
// Whole lines, from the start of one to the end of another.
const wholeLines = (text: string, start: number, end: number) => end > start && (start === 0 || text[start - 1] === '\n') && (end === text.length || text[end - 1] === '\n');
// The lines holding [start, end) of a text. An empty span touches the line it
// sits in, the one an edit within a line changed, unless whole lines were
// added or removed on the other side.
function lineSpan(text: string | null, start: number, end: number, empty: boolean) {
  if (text === null) return [];
  const all = lines(text);
  if (end > start) return all.slice(lineOf(text, start), lineOf(text, end - 1) + 1);
  return empty ? [all[lineOf(text, start)]] : [];
}

/** The lines a change touches: in the committed version and as it is now. */
export function touched(unit: ChangeUnit, committed: string | null, current: string | null): Hunk {
  const exact = unit.text_ops?.[0];
  const passage = (old: string[], next: string[]) => ({
    removed: { start: old.length ? unit.old_start : exact && committed !== null ? lineOf(committed, exact[1]) : unit.old_start - 1, lines: old },
    added: { start: unit.new_start, lines: next },
  });
  if (exact && committed !== null && current !== null) {
    const [, i, j, x, y] = exact;
    return passage(lineSpan(committed, i, j, !wholeLines(current, x, y)), lineSpan(current, x, y, !wholeLines(committed, i, j)));
  }
  return passage(
    unit.old_text ? lines(committed ?? '').slice(unit.old_start - 1, Math.max(unit.old_start, unit.old_end)) : [],
    unit.new_text ? lines(current ?? '').slice(unit.new_start - 1, Math.max(unit.new_start, unit.new_end)) : [],
  );
}

export function fromTask(unit: Hunk, hunks: Hunk[]) {
  if (!unit.removed.lines.length && !unit.added.lines.length) return false;
  return hunks.some(hunk => anchored(unit.removed, hunk.removed)
    && unit.removed.lines.every((line, i) => lineAt(hunk.removed, unit.removed.start + i) === line)
    && contains(hunk.added.lines, unit.added.lines));
}

/** The tasks that together account for every line a change touches, latest
 *  first, or none. Blank lines prove nothing, so a change needs other lines. */
export function fromTasks(unit: Hunk, tasks: Hunk[][]) {
  const used = new Set<number>(), next = new Map<Hunk, number>();
  for (const side of ['removed', 'added'] as const) for (const [i, line] of unit[side].lines.entries()) {
    if (!line.trim()) continue;
    const index = tasks.findIndex(hunks => hunks.some(hunk => {
      if (side === 'removed') return lineAt(hunk.removed, unit.removed.start + i) === line;
      if (!anchored(unit.removed, hunk.removed)) return false;
      // Each task's lines must still occur in order, each at most once.
      const at = hunk.added.lines.indexOf(line, next.get(hunk));
      if (at < 0) return false;
      next.set(hunk, at + 1);
      return true;
    }));
    if (index < 0) return [];
    used.add(index);
  }
  return [...used].sort((a, b) => a - b);
}

/** The task each change came from, for the changes between the committed
 *  tree `before` and the working-tree snapshot `after`. Only tasks applied
 *  without a commit can still have edits there; the latest applied wins. */
export async function changeOrigins(root: string, before: string, after: string, units: ChangeUnit[], tasks: Task[]): Promise<Record<string, ChangeOrigin[]>> {
  const applied = tasks.flatMap(task => {
    const delivery = task.delivery;
    if (!delivery?.from || delivery.pending || task.archivedAt) return [];
    const accepted = delivery.mode === 'workspace' ? delivery.accepted : delivery.workspaceAccepted;
    const ranges = [...(delivery.origins ?? [])];
    if (accepted) ranges.push({ from: delivery.from, accepted });
    return ranges.map(range => ({ task, ...range }));
  }).sort((a, b) => b.task.updatedAt - a.task.updatedAt);
  if (!applied.length || !units.length) return {};
  const origins: Record<string, ChangeOrigin[]> = {}, origin = (index: number) => ({ task: applied[index].task.id, title: applied[index].task.title });
  for (const file of new Set(units.map(unit => unit.file))) {
    const [committed, current, hunks] = await Promise.all([
      blob(root, before, file), blob(root, after, file),
      Promise.all(applied.map(({ from, accepted }) => taskHunks(root, file, from, accepted, before).catch(() => []))),
    ]);
    for (const unit of units) {
      if (unit.file !== file) continue;
      const lines = touched(unit, committed, current);
      const index = hunks.findIndex(each => fromTask(lines, each));
      const found = index >= 0 ? [index] : fromTasks(lines, hunks);
      if (found.length) origins[unit.id] = [...new Map(found.map(origin).map(item => [item.task, item])).values()];
    }
  }
  return origins;
}
