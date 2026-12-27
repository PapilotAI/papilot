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
type Hunk = { removed: string[]; added: string[] };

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
    if (line.startsWith('@@')) hunks.push(hunk = { removed: [], added: [] });
    else if (hunk && line.startsWith('-')) hunk.removed.push(line.slice(1).replace(/\r$/, ''));
    else if (hunk && line.startsWith('+')) hunk.added.push(line.slice(1).replace(/\r$/, ''));
  }
  return hunks;
}

// Whether `part` is a contiguous run of `whole`.
function within(part: string[], whole: string[]) {
  if (!part.length) return true;
  for (let start = 0; start + part.length <= whole.length; start++)
    if (part.every((line, i) => whole[start + i] === line)) return true;
  return false;
}

const lineOf = (text: string, at: number) => text.slice(0, at).split('\n').length - 1;
// Whole lines, from the start of one to the end of another.
const wholeLines = (text: string, start: number, end: number) => end > start && (start === 0 || text[start - 1] === '\n') && text[end - 1] === '\n';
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
export function touched(unit: ChangeUnit, committed: string | null, current: string | null) {
  const exact = unit.text_ops?.[0];
  if (exact && committed !== null && current !== null) {
    const [, i, j, x, y] = exact;
    return { old: lineSpan(committed, i, j, !wholeLines(current, x, y)), next: lineSpan(current, x, y, !wholeLines(committed, i, j)) };
  }
  return {
    old: unit.old_text ? lines(committed ?? '').slice(unit.old_start - 1, Math.max(unit.old_start, unit.old_end)) : [],
    next: unit.new_text ? lines(current ?? '').slice(unit.new_start - 1, Math.max(unit.new_start, unit.new_end)) : [],
  };
}

export function fromTask(unit: { old: string[]; next: string[] }, hunks: Hunk[]) {
  if (!unit.old.length && !unit.next.length) return false;
  return hunks.some(hunk => within(unit.old, hunk.removed) && within(unit.next, hunk.added));
}

/** The tasks that together account for every line a change touches, latest
 *  first, or none. Blank lines prove nothing, so a change needs other lines. */
export function fromTasks(unit: { old: string[]; next: string[] }, tasks: Hunk[][]) {
  const used = new Set<number>(), wanted = [...unit.old.map(line => ['removed', line] as const), ...unit.next.map(line => ['added', line] as const)].filter(([, line]) => line.trim());
  if (!wanted.length) return [];
  for (const [side, line] of wanted) {
    const index = tasks.findIndex(hunks => hunks.some(hunk => hunk[side].includes(line)));
    if (index < 0) return [];
    used.add(index);
  }
  return [...used].sort((a, b) => a - b);
}

/** The task each change came from, for the changes between the committed
 *  tree `before` and the working-tree snapshot `after`. Only tasks applied
 *  without a commit can still have edits there; the latest applied wins. */
export async function changeOrigins(root: string, before: string, after: string, units: ChangeUnit[], tasks: Task[]): Promise<Record<string, ChangeOrigin[]>> {
  const applied = tasks
    .filter(task => task.delivery?.mode === 'workspace' && !task.delivery.pending && task.delivery.from && !task.archivedAt)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  if (!applied.length || !units.length) return {};
  const files = [...new Set(units.map(unit => unit.file))];
  const [committed, current, diffs] = await Promise.all([
    Promise.all(files.map(file => blob(root, before, file))),
    Promise.all(files.map(file => blob(root, after, file))),
    Promise.all(applied.map(task => git(root, ['diff', '--no-color', '--no-ext-diff', '--no-renames', '-U0', task.delivery!.from!, task.delivery!.accepted, '--', ...files]).catch(() => ''))),
  ]);
  // Each task's passages, by file.
  const passages = diffs.map(diff => {
    const byFile = new Map<string, Hunk[]>();
    for (const part of diff.split(/^diff --git /m).slice(1)) {
      const name = /^\+\+\+ b\/(.*)$/m.exec(part)?.[1] ?? /^--- a\/(.*)$/m.exec(part)?.[1];
      if (name) byFile.set(name, parseHunks(part));
    }
    return byFile;
  });
  const origins: Record<string, ChangeOrigin[]> = {}, origin = (index: number) => ({ task: applied[index].id, title: applied[index].title });
  for (const unit of units) {
    const at = files.indexOf(unit.file), lines = touched(unit, committed[at], current[at]), hunks = passages.map(byFile => byFile.get(unit.file) ?? []);
    const index = hunks.findIndex(each => fromTask(lines, each));
    const found = index >= 0 ? [index] : fromTasks(lines, hunks);
    if (found.length) origins[unit.id] = found.map(origin);
  }
  return origins;
}
