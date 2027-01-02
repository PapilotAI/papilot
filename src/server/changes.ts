import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DATA, ENGINE } from './paths.ts';
import { sameText, withEolOf } from '../../engine/src/core/eol.ts';
import { mergeInProgress, workingTree } from './manuscript.ts';
import { includeUncommitted } from '../commit.ts';
import { checker, confirmations, engine as referenceEngine } from './references.ts';

// The manuscript's uncommitted changes as a PDF comparison: the last commit
// against the working tree, rendered by the review engine like a task's round
// and shown in its viewer. Stage and unstage affect only the Git index.
// Revert changes the working file and can be undone. The host offers both
// a staged-only commit and a commit of the entire working tree.

type Op = ['equal' | 'replace' | 'insert' | 'delete', number, number, number, number];
export interface Unit { id: string; file: string; status: 'added' | 'deleted' | 'modified'; kind: string; whole_file: boolean; ops: Op[]; text_ops?: Op[]; old_start: number; old_end: number; new_start: number; new_end: number; old_text: string; new_text: string; truncated: boolean }
type Decision = 'pending' | 'accepted' | 'rejected' | 'commented';
export type ChangeAction = 'stage' | 'unstage' | 'revert';
interface Round { number: number; before: string; after: string; key: string; units: Unit[]; folder: string; warnings: string[]; decisions: Record<string, Decision>; pdf?: string; pdfBefore?: string; markdown?: { file: string; before: string; after: string }; baselineErrors?: string[]; revisedErrors?: string[] }
// A job that failed because the folder's ignored files were not as its
// snapshot read them (`stale`) says nothing of the snapshot's comparison,
// which is built again when next asked for.
interface Job { key: string; snapshot: Snapshot; phase: 'build' | 'render'; status: 'running' | 'failed'; created: number; error?: string; details?: string[]; log?: string; stale?: boolean }
// `locals` are the ignored files the manuscript is compiled with (see the
// engine's local-inputs.ts), which both sides of a comparison compile with.
interface Snapshot { before: string | null; after: string; locals: { id: string; files: { path: string; hash: string }[] } | null }
interface Entry { mode: string; sha: string }
interface Revert { id: string; files: { path: string; disk: Buffer | null; diskMode: number | null; written: Buffer | null; index: Entry | null; indexAfter: Entry | null }[]; signatures: string[] }
interface Comparison { rounds: Round[]; job: Job | null; next: number; settingsVersion: number; undo: Revert | null; reverted: Set<string>; snapshot?: { at: number; value: Promise<Snapshot> }; current?: { key: string; units: Unit[] }; lookups?: { key: string; names: string[] } }
const comparisonKey = (snapshot: Snapshot, indirect: boolean, settings: number) =>
  `${snapshot.before}:${snapshot.after}:${snapshot.locals?.id}:${indirect}:${settings}`;

const conflict = (message: string) => Object.assign(new Error(message), { statusCode: 409 });

async function engine() {
  const load = (file: string) => import(pathToFileURL(path.join(ENGINE, file)).href);
  const [{ Builder, BuildError, buildDate }, { Repo }, { loadProject, isFigure }, { diffUnits, diffUnitsAsync, revertUnits, withUnits, splitLines, textOf }, { opcodes }, { textEdits }, { render, more, sourceComparison }, { manuscriptLocalInputs, comparisonBuilds }, { LocalInputUnreadable, LocalInputsChanged }] = await Promise.all(
    ['src/core/build.ts', 'src/core/git.ts', 'src/core/config.ts', 'src/core/changes.ts', 'src/core/diff.ts', 'src/core/text-edits.ts', 'src/core/publish.ts', 'src/core/local-build.ts', 'src/core/local-inputs.ts'].map(load));
  return { Builder, BuildError, buildDate, Repo, loadProject, isFigure, diffUnits, diffUnitsAsync, revertUnits, withUnits, splitLines, textOf, opcodes, textEdits, render, more, sourceComparison, manuscriptLocalInputs, comparisonBuilds, LocalInputUnreadable, LocalInputsChanged } as {
    Builder: any; BuildError: any; LocalInputUnreadable: any; LocalInputsChanged: any; Repo: any; loadProject: (root: string, overrides?: unknown, document?: string) => any; isFigure: (project: any, file: string) => boolean;
    buildDate: () => { SOURCE_DATE_EPOCH: string; FORCE_SOURCE_DATE?: string };
    diffUnits: (repo: any, before: string, after: string, isFigure: (file: string) => boolean) => Unit[];
    diffUnitsAsync: (repo: any, before: string, after: string, isFigure: (file: string) => boolean) => Promise<Unit[]>;
    revertUnits: (old: Buffer | null, next: Buffer | null, units: Unit[]) => Buffer | null;
    withUnits: (repo: any, before: string, after: string, units: Unit[]) => string;
    splitLines: (text: string) => string[]; textOf: (data: Buffer | null) => string | null;
    opcodes: (a: string[], b: string[]) => Op[];
    textEdits: (a: string, b: string) => Op[];
    render: (output: string, request: unknown, variant?: (units: Unit[]) => Promise<unknown>) => Promise<void>;
    more: (output: string, unit: string) => Promise<unknown[]>;
    sourceComparison: (units: Unit[]) => unknown;
    manuscriptLocalInputs: typeof import('../../engine/src/core/local-build.ts').manuscriptLocalInputs;
    comparisonBuilds: typeof import('../../engine/src/core/local-build.ts').comparisonBuilds;
  };
}

// A change is the same change in a later comparison when it replaces the same
// committed lines with the same text; reverting another change leaves both.
export const signature = (unit: Unit) => createHash('sha256').update(JSON.stringify([unit.file, unit.status, unit.old_start, unit.old_end, unit.old_text, unit.new_text, unit.text_ops?.map(op => [op[1], op[2]])])).digest('hex').slice(0, 24);

// Where a change sits in the committed file and in the working file, as line ranges.
const headRange = (unit: Unit): [number, number] => [unit.ops[0][1], unit.ops[unit.ops.length - 1][2]];
const workRange = (unit: Unit): [number, number] => [unit.ops[0][3], unit.ops[unit.ops.length - 1][4]];
// Two line ranges meet when they overlap, or when one is empty and sits inside or at the edge of the other.
const meets = ([a, b]: [number, number], [c, d]: [number, number]) => a === b || c === d ? a <= d && c <= b : a < d && c < b;

// The index's lines with one change's working-tree lines staged: every
// difference between the index and the working file inside the change.
export function stageLines(index: string[], work: string[], range: [number, number], opcodes: (a: string[], b: string[]) => Op[]) {
  const result = [...index];
  for (const [tag, i, j, x, y] of opcodes(index, work).reverse()) if (tag !== 'equal' && meets([x, y], range)) result.splice(i, j - i, ...work.slice(x, y));
  return result;
}
// The index's lines with one change unstaged: the committed lines back in its place.
export function unstageLines(head: string[], index: string[], range: [number, number], opcodes: (a: string[], b: string[]) => Op[]) {
  const result = [...index];
  for (const [tag, i, j, x, y] of opcodes(head, index).reverse()) if (tag !== 'equal' && meets([i, j], range)) result.splice(x, y - x, ...head.slice(i, j));
  return result;
}
// A change is staged when the index already has the working tree's text there.
export const stagedLines = (index: string[], work: string[], range: [number, number], opcodes: (a: string[], b: string[]) => Op[]) =>
  !opcodes(index, work).some(([tag, , , x, y]) => tag !== 'equal' && meets([x, y], range));

// A path's index entry, if it has one.
function indexEntry(repo: any, file: string, env?: NodeJS.ProcessEnv): Entry | null {
  const [mode, sha] = repo.text(['ls-files', '-s', '-z', '--', file], { env }).split(/\s+/);
  return sha ? { mode, sha } : null;
}
const same = (a: Buffer | null, b: Buffer | null) => a === null || b === null ? a === b : a.equals(b);
const readBytes = (file: string) => { try { return fs.readFileSync(file); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; } };
// Removes the folder of a comparison that nothing shows any more, before
// anything else happens: a later comparison may take its number. A folder
// that cannot be removed now, as while a file in it is open, is no failure
// of the comparison shown instead: it goes when Papilot next starts.
const discard = (folder: string) => { try { fs.rmSync(folder, { recursive: true, force: true }); } catch { /* It stays until then. */ } };
function restoreDisk(root: string, file: Revert['files'][number]) {
  const absolute = path.join(root, file.path);
  if (file.disk === null) { fs.rmSync(absolute, { force: true }); return; }
  const current = fs.lstatSync(absolute, { throwIfNoEntry: false });
  const sameContent = current?.isFile() && same(readBytes(absolute), file.disk);
  if (!sameContent) {
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, file.disk, file.diskMode !== null && process.platform !== 'win32' ? { mode: file.diskMode } : undefined);
  }
  if (file.diskMode !== null && process.platform !== 'win32') {
    const after = sameContent ? current : fs.lstatSync(absolute, { throwIfNoEntry: false });
    if (after?.isFile() && (after.mode & 0o777) !== file.diskMode) fs.chmodSync(absolute, file.diskMode);
  }
}
function restoreIndex(repo: any, file: Revert['files'][number]) {
  const now = indexEntry(repo, file.path);
  if (now?.sha === file.indexAfter?.sha && now?.mode === file.indexAfter?.mode) {
    if (file.index) repo.run(['update-index', '--add', '--cacheinfo', `${file.index.mode},${file.index.sha},${file.path}`]);
    else if (now) repo.run(['update-index', '--force-remove', '--', file.path]);
  }
}

export class Changes {
  private contexts = new Map<string, { projectId: string; changes: Changes }>();
  /** The same comparison service, with an explicit compilation document. */
  forDocument(projectId: string, document?: string): Changes {
    if (document === undefined) return this;
    const key = createHash('sha256').update(JSON.stringify([projectId, document])).digest('hex');
    let context = this.contexts.get(key);
    if (!context) {
      const changes = new Changes(path.join(this.dir, 'documents', key), document);
      changes.indirectChanges = () => this.indirectChanges();
      changes.localInputs = (...args) => this.localInputs(...args);
      this.contexts.set(key, context = { projectId, changes });
    }
    return context.changes;
  }
  private comparisons = new Map<string, Comparison>();
  get busyForUpdate(): boolean { return [...this.contexts.values()].some(({ changes }) => changes.busyForUpdate) || [...this.comparisons.values()].some(comparison => comparison.job?.status === 'running'); }
  busyForProject(id: string): boolean { return this.comparisons.get(id)?.job?.status === 'running' || [...this.contexts.values()].some(context => context.projectId === id && context.changes.busyForProject(id)); }
  forgetProject(id: string) { this.comparisons.delete(id); for (const [key, context] of this.contexts) if (context.projectId === id) this.contexts.delete(key); }
  buildSettingsChanged(id: string) { for (const context of this.contexts.values()) if (context.projectId === id) context.changes.buildSettingsChanged(id); const comparison = this.comparisons.get(id); if (comparison) comparison.settingsVersion++; }
  // Whether the comparison lists each change's effects elsewhere (Settings).
  indirectChanges: () => boolean = () => false;
  /** The files Git ignores that both sides compile with. The app gives those
   *  the paper's own preview compiles with, which it reads again only when
   *  the folder changed or when they are asked for as they are now (`fresh`);
   *  on its own, a comparison reads those the document last named, every
   *  time. */
  localInputs: (projectId: string, root: string, document?: string, fresh?: boolean, names?: readonly string[]) => Promise<NonNullable<Snapshot['locals']>> = async (_projectId, root, document, _fresh, names) => {
    const { Repo, loadProject, manuscriptLocalInputs } = await engine();
    return manuscriptLocalInputs(new Repo(root), loadProject(root, undefined, document), names);
  };
  constructor(private dir = path.join(DATA, 'changes'), private document?: string) { fs.rmSync(dir, { recursive: true, force: true }); }

  private comparison(projectId: string) {
    let comparison = this.comparisons.get(projectId);
    if (!comparison) this.comparisons.set(projectId, comparison = { rounds: [], job: null, next: 1, settingsVersion: 0, undo: null, reverted: new Set() });
    return comparison;
  }

  // The last commit's tree and the working tree, read at most once a second.
  private snapshot(projectId: string, root: string, fresh = false): Promise<Snapshot> {
    const comparison = this.comparison(projectId);
    if (!fresh && comparison.snapshot && Date.now() - comparison.snapshot.at < 1000) return comparison.snapshot.value;
    const value = (async () => {
      const { Repo, loadProject } = await engine(), repo = new Repo(root);
      // A folder without a document to compile has no comparison to build.
      // One of its files that cannot be read is an error, not a comparison without it.
      let project;
      try { project = loadProject(root, undefined, this.document); } catch { /* No document. */ }
      const [head, after] = await Promise.all([repo.textAsync(['rev-parse', '--verify', '--quiet', 'HEAD^{tree}'], { check: false }), workingTree(root)]);
      const known = comparison.lookups;
      const names = known?.key === `${head}:${after}:${comparison.settingsVersion}` ? known.names : undefined;
      const locals = project ? await this.localInputs(projectId, root, this.document, fresh, names) : null;
      return { before: head || null, after, locals };
    })();
    comparison.snapshot = { at: Date.now(), value };
    value.catch(() => { if (comparison.snapshot?.value === value) comparison.snapshot = undefined; });
    return value;
  }

  // The changes between the two trees, leaving out untracked build output,
  // which the Git panel offers to ignore.
  private async units(projectId: string, root: string, snapshot: Snapshot) {
    const comparison = this.comparison(projectId), key = `${snapshot.before}:${snapshot.after}:${comparison.settingsVersion}`;
    if (comparison.current?.key === key) return comparison.current.units;
    const { Repo, loadProject, isFigure, diffUnitsAsync } = await engine(), project = loadProject(root, undefined, this.document);
    const units = (await diffUnitsAsync(new Repo(root), snapshot.before!, snapshot.after, file => isFigure(project, file))).filter(unit => includeUncommitted(unit.file, unit.status === 'added'));
    comparison.current = { key, units };
    return units;
  }

  // Compare whole files (including their modes) without loading binary blobs.
  // For partial files each kind of diff is computed once per poll, not per edit.
  private async staged(root: string, snapshot: Snapshot, units: Unit[]) {
    const staged = new Set<string>();
    if (!units.length) return staged;
    const { Repo, splitLines, textOf, opcodes, textEdits } = await engine(), repo = new Repo(root);
    const names: Buffer = await repo.runAsync(['diff-index', '--cached', '--no-renames', '--name-only', '-z', snapshot.after, '--']);
    const different = new Set(names.toString().split('\0'));
    const files = [...new Set(units.filter(unit => !unit.whole_file && different.has(unit.file)).map(unit => unit.file))];
    const [work, index] = await Promise.all([repo.blobsAsync(snapshot.after, files), repo.blobsAsync('', files)]);
    const words = new Map<string, Op[]>(), lines = new Map<string, Op[]>();
    for (const unit of units) {
      const file = unit.file;
      if (!different.has(file)) { staged.add(unit.id); continue; }
      if (unit.whole_file || index[file] === null) continue;
      const byWord = unit.text_ops, cache = byWord ? words : lines;
      let ops = cache.get(file);
      if (!ops) {
        const left = textOf(index[file]) ?? '', right = textOf(work[file]) ?? '';
        ops = byWord ? textEdits(left, right) : opcodes(splitLines(left), splitLines(right));
        cache.set(file, ops);
      }
      if (!ops.some(([tag, , , x, y]) => tag !== 'equal' && (byWord
        ? byWord.some(u => meets([x, y], [u[3], u[4]]))
        : meets([x, y], workRange(unit))))) staged.add(unit.id);
    }
    return staged;
  }

  // Compile both trees once the working tree, the last commit or the choice
  // of indirect changes changes, and render their comparison. The previous
  // comparison stays readable meanwhile.
  private schedule(projectId: string, root: string, snapshot: Snapshot) {
    const indirect = this.indirectChanges(), comparison = this.comparison(projectId), latest = comparison.rounds.at(-1), settings = comparison.settingsVersion, key = comparisonKey(snapshot, indirect, settings);
    if (!snapshot.before || comparison.job?.status === 'running') return;
    if (latest?.key === key) {
      // The folder is as the latest comparison shows it again: a comparison
      // of what it was in between, which failed, is not about it.
      if (comparison.job) comparison.job = null;
      return;
    }
    if (comparison.job?.key === key && !comparison.job.stale) return;
    const job: Job = { key, snapshot, phase: 'build', status: 'running', created: Date.now() };
    comparison.job = job;
    let stale = (_error: unknown) => false, attempt: string | undefined;
    void (async () => {
      const { Builder, BuildError, buildDate, Repo, loadProject, withUnits, render, sourceComparison, LocalInputUnreadable, LocalInputsChanged, comparisonBuilds } = await engine();
      stale = error => error instanceof LocalInputsChanged || error instanceof LocalInputUnreadable;
      const project = loadProject(root, undefined, this.document), repo = new Repo(root), number = comparison.next++;
      const units = await this.units(projectId, root, snapshot), folder = attempt = path.join(this.dir, projectId, String(number));
      let warnings: string[] = [], pdf: string | undefined, pdfBefore: string | undefined, markdown: Round['markdown'], baselineErrors: string[] | undefined, revisedErrors: string[] | undefined;
      fs.rmSync(folder, { recursive: true, force: true }); fs.mkdirSync(folder, { recursive: true });
      if (project.format === 'markdown') {
        markdown = {
          file: project.main,
          before: repo.blob(snapshot.before!, project.main)?.toString('utf8') ?? '',
          after: repo.blob(snapshot.after, project.main)?.toString('utf8') ?? '',
        };
        fs.writeFileSync(path.join(folder, 'round.json'), JSON.stringify(units.length ? sourceComparison(units) : { units: {}, sections: [], loose: [] }));
      } else if (units.length) {
        const date = buildDate();
        const { builder, builds, lookups } = await comparisonBuilds(new Builder(project, repo, snapshot.locals ?? undefined),
          (current, force) => Promise.allSettled([snapshot.before!, snapshot.after].map(tree => current.build(tree, ['full'], null, { date, force }))));
        if (lookups) {
          comparison.lookups = { key: `${snapshot.before}:${snapshot.after}:${settings}`, names: lookups };
          snapshot.locals = builder.locals!;
          job.key = comparisonKey(snapshot, indirect, settings);
          comparison.snapshot = undefined;
        }
        const result = (index: number, what: string) => {
          const build = builds[index];
          if (build.status === 'fulfilled') return build.value;
          const error = build.reason;
          throw error instanceof BuildError ? Object.assign(new Error(what), { details: error.details, log: error.log }) : error;
        };
        const old = result(0, 'The last commit could not be compiled.'), next = result(1, 'The working tree could not be compiled.');
        job.phase = 'render';
        // With indirect changes tracked, the engine compiles the commit with
        // some of the changes when it must tell which of them changes the PDF
        // elsewhere, such as a macro's uses.
        await render(folder, { main: project.main, source_dir: project.source_dir, figures: project.figures, old, new: next, units, indirect },
          indirect ? (subset: Unit[]) => builder.build(withUnits(repo, snapshot.before!, snapshot.after, subset), ['full'], null, { date }) : undefined);
        warnings = next.warnings.filter((warning: string) => !old.warnings.includes(warning));
        baselineErrors = old.errors;
        revisedErrors = next.errors;
        // The last commit compiled in full too, for side by side.
        pdfBefore = old.pdf;
        pdf = next.pdf;
      } else fs.writeFileSync(path.join(folder, 'round.json'), JSON.stringify({ units: {}, sections: [], loose: [] }));
      comparison.rounds.push({ number, before: snapshot.before!, after: snapshot.after, key: job.key, units, folder, warnings, decisions: {}, pdf, pdfBefore, markdown, baselineErrors, revisedErrors });
      // The viewer may still show the round before; older ones go.
      for (const old of comparison.rounds.splice(0, Math.max(0, comparison.rounds.length - 3))) discard(old.folder);
      if (comparison.job === job) comparison.job = null;
    })().catch(error => {
      const detail = error as { message?: string; details?: string[]; log?: string };
      Object.assign(job, { status: 'failed', error: detail.message || 'The comparison could not be built.', details: detail.details || [], ...(detail.log ? { log: detail.log } : {}), ...(stale(error) ? { stale: true } : {}) });
      // Nothing shows what a comparison that failed had rendered by then.
      if (attempt) discard(attempt);
    });
  }

  // What the viewer polls, in the review engine's page state shape: the
  // latest comparison, and for the round it shows, which changes are staged
  // (accepted), unstaged (pending), reverted (rejected) or edited since.
  async state(projectId: string, root: string, csrf: string, number?: number) {
    const comparison = this.comparison(projectId), snapshot = await this.snapshot(projectId, root);
    this.schedule(projectId, root, snapshot);
    const latest = comparison.rounds.at(-1) ?? null, round = comparison.rounds.find(item => item.number === number) ?? latest;
    let decisionLock: string | null = mergeInProgress(root) ? 'Finish or abort the merge in the Git panel before staging or reverting changes.' : null;
    if (round && snapshot.before && round.before === snapshot.before) {
      const units = await this.units(projectId, root, snapshot), staged = await this.staged(root, snapshot, units);
      const current = new Map(units.map(unit => [signature(unit), unit]));
      round.decisions = Object.fromEntries(round.units.map(unit => {
        const key = signature(unit), found = current.get(key);
        return [unit.id, found ? (staged.has(found.id) ? 'accepted' : 'pending') : comparison.reverted.has(key) ? 'rejected' : 'commented'];
      }));
    } else if (round) decisionLock ??= 'The last commit changed. The comparison is being updated.';
    const job = comparison.job, decisions = round?.decisions ?? {}, values = Object.values(decisions);
    const building = job?.status === 'running' && job.key !== latest?.key;
    const undo = comparison.undo && round ? round.units.filter(unit => comparison.undo!.signatures.includes(signature(unit))).map(unit => unit.id) : [];
    return {
      csrf, task: 'changes', title: 'Uncommitted changes', closed: false, decisionLock, commentLock: null,
      state: !snapshot.before ? 'build_failed' : building || (!latest && job?.status !== 'failed') ? 'building' : job?.status === 'failed' ? 'build_failed' : values.includes('pending') ? 'reviewing' : 'done',
      latest: latest?.number ?? null, round: round?.number ?? null, revision: round?.after ?? null,
      decisions, comments: {},
      undo: comparison.undo ? { id: comparison.undo.id, kind: 'reject', changes: undo } : null,
      job: !snapshot.before ? { id: 'changes', status: 'failed', phase: 'build', created: 0, ahead: 0, error: 'This repository has no commits yet. Commit once to compare later changes in the PDF.' }
        : job ? { id: job.key, status: job.status === 'running' ? 'running' : 'failed', phase: job.phase, created: job.created, ahead: 0, ...(job.error ? { error: job.error, details: job.details, log: job.log } : {}) } : null,
    };
  }

  private async describeSnapshotForCli(projectId: string, root: string, snapshot: Snapshot) {
    const comparison = this.comparison(projectId);
    const { Repo } = await engine();
    const repo = new Repo(root);
    const headCommit = (await repo.textAsync(['rev-parse', '--verify', '--quiet', 'HEAD'], { check: false })).trim() || null;
    const units = snapshot.before ? await this.units(projectId, root, snapshot) : [];
    const dirtyFiles = [...new Set(units.map(unit => unit.file))];
    const merging = mergeInProgress(root);
    const indirect = this.indirectChanges();
    const targetKey = comparisonKey(snapshot, indirect, comparison.settingsVersion);
    const matchingRound = comparison.rounds.find(item => item.key === targetKey) ?? null;
    const latest = comparison.rounds.at(-1) ?? null;
    const job = comparison.job;
    const state = !snapshot.before
      ? 'no_commits'
      : matchingRound
        ? 'ready'
        : job?.status === 'running' && job.key === targetKey
          ? 'building'
          : job?.status === 'failed' && job.key === targetKey
            ? 'build_failed'
            : 'stale';
    return {
      scope: 'head-to-working-tree' as const,
      base: { kind: 'HEAD' as const, commit: headCommit },
      beforeTree: snapshot.before,
      afterTree: snapshot.after,
      dirty: dirtyFiles.length > 0,
      dirtyFiles,
      mergeInProgress: merging,
      state,
      round: matchingRound?.number ?? null,
      latestRound: latest?.number ?? null,
      unitCount: units.length,
      units: units.slice(0, 60).map(u => ({ id: u.id, file: u.file, status: u.status, kind: u.kind, oldLines: [u.old_start, u.old_end], newLines: [u.new_start, u.new_end] })),
      truncatedUnits: units.length > 60,
      warnings: matchingRound?.warnings ?? [],
      ...(job?.status === 'failed' && job.key === targetKey ? { error: job.error || 'The comparison could not be built.', errorDetails: job.details ?? [] } : {}),
    };
  }

  /**
   * Read-only CLI status of HEAD-to-working-tree comparison.
   * Always takes a fresh snapshot (bypassing the 1s cache) without triggering a build.
   */
  async statusForCli(projectId: string, root: string, document?: string) {
    const target = document !== undefined ? this.forDocument(projectId, document) : this;
    const snapshot = await target.snapshot(projectId, root, true);
    return target.describeSnapshotForCli(projectId, root, snapshot);
  }

  /**
   * Forces a fresh snapshot and schedules a HEAD-to-working-tree comparison build.
   * When wait=true, waits strictly until the round matching that exact snapshot
   * finishes and reports status for that exact snapshot (never drifting or timing out silently).
   */
  async buildForCli(projectId: string, root: string, wait = false, document?: string) {
    const target = document !== undefined ? this.forDocument(projectId, document) : this;
    const comparison = target.comparison(projectId);
    let snapshot = await target.snapshot(projectId, root, true);
    if (!snapshot.before) return target.describeSnapshotForCli(projectId, root, snapshot);
    const indirect = target.indirectChanges();
    const settings = comparison.settingsVersion;
    target.schedule(projectId, root, snapshot);
    if (wait) {
      const deadline = Date.now() + 170_000;
      let settled = false;
      while (Date.now() < deadline) {
        const targetKey = comparisonKey(snapshot, indirect, settings);
        const matched = comparison.rounds.find(item => item.key === targetKey);
        if (matched) { settled = true; break; }
        const job = comparison.job;
        if (job?.status === 'failed' && job.key === targetKey) {
          settled = true;
          break;
        }
        // Nothing is being compared, or what failed was the folder as it was before.
        if (job?.status !== 'running') target.schedule(projectId, root, snapshot);
        // An in-flight comparison can discover further inputs. Follow its
        // snapshot only if it started from the exact version we asked for.
        if (comparison.job?.key === targetKey) snapshot = comparison.job.snapshot;
        await new Promise(resolve => setTimeout(resolve, 150));
      }
      if (!settled) {
        throw Object.assign(new Error('Comparison build timed out before finishing the requested snapshot.'), { code: 'BUILD_TIMEOUT', statusCode: 504 });
      }
    }
    return target.describeSnapshotForCli(projectId, root, snapshot);
  }

  detail(projectId: string, number: number) {
    const round = this.comparison(projectId).rounds.find(item => item.number === number);
    if (!round) throw Object.assign(new Error('This comparison is out of date. Refresh the page.'), { statusCode: 404 });
    const render = this.rendered(round);
    return {
      task: 'changes', round: round.number, before: round.before, after: round.after,
      units: round.units.map(unit => ({ ...unit, ...render.units[unit.id] })), sections: render.sections, loose: render.loose,
      warnings: round.warnings, files: `/review/${projectId}/changes/files/${round.number}/`,
      ...(round.baselineErrors?.length ? { baselineErrors: round.baselineErrors } : {}),
      ...(round.revisedErrors?.length ? { revisedErrors: round.revisedErrors } : {}),
      // Serve both PDFs already compiled for this exact comparison round.
      ...(round.pdf ? { pdf: `/review/${projectId}/changes/pdf/${round.number}` } : {}),
      ...(round.pdf && round.pdfBefore ? { pdfBefore: `/review/${projectId}/changes/pdf/${round.number}?version=before` } : {}),
      ...(round.markdown ? { markdown: round.markdown } : {}),
      ...(render.references ? { references: render.references } : {}),
      ...(render.pageColumns?.length ? { pageColumns: render.pageColumns } : {}),
    };
  }
  private rendered(round: Round): { units: Record<string, object>; sections: unknown[]; loose: unknown[]; references?: unknown; pageColumns?: unknown[] } {
    try { return JSON.parse(fs.readFileSync(path.join(round.folder, 'round.json'), 'utf8')); } catch { return { units: {}, sections: [], loose: [] }; } // An empty comparison has no render.
  }

  // Online checks of the bibliography entries the uncommitted changes add or
  // modify, as for a task's round; check asks for lookups to start.
  async references(projectId: string, root: string, number: number, check: boolean, retry: boolean) {
    const inputs = await this.entryInputs(projectId, number);
    return { ...(await checker()).lookup(inputs, check, retry), confirmed: (await confirmations(root)).of(inputs) };
  }
  // The author checked an entry by hand, or takes that back.
  async confirmReference(projectId: string, root: string, number: number, id: string, on: boolean) {
    const inputs = await this.entryInputs(projectId, number), input = inputs.find(item => item.id === id);
    if (!input) throw Object.assign(new Error('This entry is no longer among the changes. Refresh the page.'), { statusCode: 404 });
    (await confirmations(root)).set(input, on);
    return this.references(projectId, root, number, false, false);
  }
  private async entryInputs(projectId: string, number: number) {
    const round = this.comparison(projectId).rounds.find(item => item.number === number);
    if (!round) throw Object.assign(new Error('This comparison is out of date. Refresh the page.'), { statusCode: 404 });
    return (await referenceEngine()).checkInputs(this.rendered(round).references);
  }

  // The places a change alters away from its own lines, past those the
  // comparison rendered, rendered into its folder when first asked for.
  async effects(projectId: string, number: number, unit: string) {
    const round = this.comparison(projectId).rounds.find(item => item.number === number);
    if (!round || !/^c\d+$/.test(unit)) throw Object.assign(new Error('This comparison is out of date. Refresh the page.'), { statusCode: 404 });
    const { more } = await engine();
    return { places: await more(round.folder, unit) };
  }

  pdf(projectId: string, number: number, before = false) {
    const round = this.comparison(projectId).rounds.find(item => item.number === number), file = before ? round?.pdfBefore : round?.pdf;
    if (!file || !fs.existsSync(file)) throw Object.assign(new Error('This comparison is out of date. Refresh the page.'), { statusCode: 404 });
    return file;
  }

  file(projectId: string, number: number, name: string) {
    const round = this.comparison(projectId).rounds.find(item => item.number === number);
    const file = round && /^[\w.-]+\.(svg|png)$/.test(name) ? path.join(round.folder, name) : '';
    if (!file || !fs.existsSync(file)) throw Object.assign(new Error('No such file.'), { statusCode: 404 });
    return file;
  }

  // The chosen changes of a round the viewer shows, found again among the
  // changes on disk now. Each must still be there exactly as shown.
  private async chosen(projectId: string, root: string, number: number, ids: string[]) {
    const comparison = this.comparison(projectId), round = comparison.rounds.find(item => item.number === number);
    if (!round) throw conflict('This comparison is out of date. Wait for it to update.');
    const snapshot = await this.snapshot(projectId, root, true);
    if (round.before !== snapshot.before) throw conflict('The last commit changed. Wait for the comparison to update.');
    if (mergeInProgress(root)) throw conflict('Finish or abort the merge in the Git panel before staging or reverting changes.');
    const current = new Map((await this.units(projectId, root, snapshot)).map(unit => [signature(unit), unit]));
    const units = ids.map(id => {
      const shown = round.units.find(unit => unit.id === id);
      const found = shown && current.get(signature(shown));
      if (!found) throw conflict(shown ? `${shown.file} changed since this comparison. Wait for it to update.` : 'Select a change from this comparison.');
      return found;
    });
    if (!units.length) throw new Error('Select at least one change.');
    // Excerpts do not identify binary data or the tail of a long replacement.
    if (round.after !== snapshot.after && units.some(unit => unit.whole_file || unit.truncated)) {
      const { Repo } = await engine();
      const changed: Buffer = await new Repo(root).runAsync(['diff-tree', '-r', '--no-renames', '--name-only', '-z', round.after, snapshot.after, '--']);
      const paths = new Set(changed.toString().split('\0'));
      for (const unit of units) if ((unit.whole_file || unit.truncated) && paths.has(unit.file))
        throw conflict(`${unit.file} changed since this comparison. Wait for it to update.`);
    }
    return { comparison, snapshot, units };
  }

  // Stage or unstage writes the index only; revert writes the files too, and
  // keeps what it replaced for undo.
  async act(
    projectId: string,
    root: string,
    csrf: string,
    action: ChangeAction,
    number: number,
    ids: string[],
    onApplied?: (applied: { base: string; signatures: string[]; revertId?: string }) => void,
  ) {
    const { comparison, snapshot, units } = await this.chosen(projectId, root, number, ids);
    const { Repo, splitLines, textOf, opcodes, textEdits, revertUnits } = await engine(), repo = new Repo(root);
    if (!['stage', 'unstage', 'revert'].includes(action)) throw new Error('Choose stage, unstage or revert.');
    const files = [...new Set(units.map(unit => unit.file))];
    const head = repo.blobs(snapshot.before, files), work = repo.blobs(snapshot.after, files), index = repo.blobs('', files);
    const lines = (data: Buffer | null) => splitLines(textOf(data) ?? '');
    // A third version of the selected passage may exist only in the index.
    // Check every file before the first write, including the unstage in revert.
    for (const file of files) {
      const staged = index[file];
      // New files use git rm --cached on revert, with Git's staged-content check.
      if (action === 'revert' && head[file] === null) continue;
      if (same(staged, head[file]) || same(staged, work[file])) continue;
      const before = textOf(head[file]), current = textOf(staged), after = textOf(work[file]);
      const part = units.filter(unit => unit.file === file);
      const unsafe = () => conflict(`${file} has overlapping staged edits. Review the Git index before changing this selection.`);
      if (!staged || before === null || current === null || after === null || part.some(unit => unit.whole_file)) throw unsafe();
      // Diffing the index can coalesce adjacent edits. Never apply the part
      // outside the selected span, even when the edits touch different words.
      const overlaps = (left: Op[], right: Op[], oldRange: [number, number], newRange: [number, number]) => {
        const fromHead = left.filter(([tag, i, j]) => tag !== 'equal' && meets([i, j], oldRange));
        const toWork = right.filter(([tag, , , x, y]) => tag !== 'equal' && meets([x, y], newRange));
        if (fromHead.length && toWork.length) return true;
        return action === 'stage'
          ? toWork.some(([, , , i, j]) => i < newRange[0] || j > newRange[1])
          : fromHead.some(([, i, j]) => i < oldRange[0] || j > oldRange[1]);
      };
      if (part.some(unit => unit.text_ops)) {
        const left = textEdits(before, current), right = textEdits(current, after);
        if (part.some(unit => unit.text_ops?.some(([, i, j, x, y]) => overlaps(left, right, [i, j], [x, y])))) throw unsafe();
      }
      if (part.some(unit => !unit.text_ops)) {
        const left = opcodes(splitLines(before), splitLines(current)), right = opcodes(splitLines(current), splitLines(after));
        if (part.some(unit => !unit.text_ops && overlaps(left, right, headRange(unit), workRange(unit)))) throw unsafe();
      }
    }
    // Git coordinates index updates through index.lock. Apply the selection
    // to that copy and publish it only after the entire batch succeeds.
    const indexPath = path.resolve(root, repo.text(['rev-parse', '--git-path', 'index']));
    const lock = indexPath + '.lock', env = { ...process.env, GIT_INDEX_FILE: lock };
    const runIndex = (args: string[]) => repo.run(args, { env });
    const editIndex = (edit: () => void) => {
      const fd = fs.openSync(lock, 'wx');
      let installed = false;
      try {
        fs.closeSync(fd);
        if (fs.existsSync(indexPath)) {
          const stat = fs.statSync(indexPath);
          fs.copyFileSync(indexPath, lock);
          fs.utimesSync(lock, stat.atime, stat.mtime);
        } else runIndex(['read-tree', '--empty']);
        const locked = repo.blobs('', files);
        for (const file of files) {
          // Whole-file actions replace the mode too. Reject an externally
          // staged chmod even when the index blob itself has not changed.
          const mode = units.some(unit => unit.file === file && unit.whole_file) ? entry(file)?.mode : undefined;
          if (!same(index[file], locked[file]) || (mode && mode !== repo.mode(snapshot.before, file) && mode !== repo.mode(snapshot.after, file))) throw conflict(`${file} was staged elsewhere. Refresh the Git panel and try again.`);
        }
        edit();
        fs.renameSync(lock, indexPath);
        installed = true;
      } finally {
        if (!installed) fs.rmSync(lock, { force: true });
      }
    };
    const entry = (file: string) => indexEntry(repo, file, env);
    const writeIndex = (file: string, text: string[]) => {
      const mode = entry(file)?.mode || repo.mode(snapshot.before, file) || '100644';
      runIndex(['update-index', '--add', '--cacheinfo', `${mode},${repo.hashObject(Buffer.from(text.join('')))},${file}`]);
    };
    const unstage = (file: string, part: Unit[]) => {
      if (part.some(unit => unit.whole_file)) { runIndex(['reset', '-q', 'HEAD', '--', file]); return; }
      if (index[file] === null) return;
      let next = lines(index[file]);
      for (const unit of part) {
        if (unit.text_ops) {
          const source = textOf(head[file]) ?? ''; let text = next.join('');
          for (const [, i, j, x, y] of textEdits(source, text).reverse())
            if (unit.text_ops.some(u => meets([i, j], [u[1], u[2]]))) text = text.slice(0, x) + source.slice(i, j) + text.slice(y);
          next = [text];
        } else next = unstageLines(lines(head[file]), next, headRange(unit), opcodes);
      }
      if (next.join('') !== lines(index[file]).join('')) writeIndex(file, next);
    };
    const signatures = units.map(signature);
    if (action !== 'revert') {
      editIndex(() => {
        for (const file of files) {
          const part = units.filter(unit => unit.file === file), whole = part.some(unit => unit.whole_file);
          if (action === 'stage') {
            if (whole) {
              // Stage the reviewed object using the repository's own line endings.
              // A second git add could pick up a newer edit from disk.
              if (work[file] === null) runIndex(['update-index', '--force-remove', '--', file]);
              else {
                const mode = repo.mode(snapshot.after, file);
                const sha = repo.text(['rev-parse', snapshot.after + ':' + file]);
                runIndex(['update-index', '--add', '--cacheinfo', [mode, sha, file].join(',')]);
              }
            } else {
              let next = index[file] === null ? lines(head[file]) : lines(index[file]);
              for (const unit of part) {
                if (unit.text_ops) {
                  const target = textOf(work[file]) ?? ''; let text = next.join('');
                  for (const [, i, j, x, y] of textEdits(text, target).reverse())
                    if (unit.text_ops.some(u => meets([x, y], [u[3], u[4]]))) text = text.slice(0, i) + target.slice(x, y) + text.slice(j);
                  next = [text];
                } else next = stageLines(next, lines(work[file]), workRange(unit), opcodes);
              }
              writeIndex(file, next);
            }
          } else unstage(file, part);
        }
      });
      onApplied?.({ base: snapshot.before || 'root', signatures });
      comparison.snapshot = undefined;
      return this.state(projectId, root, csrf, number);
    }
    const revert: Revert = { id: randomUUID(), files: [], signatures };
    // The file on disk is the one compared when its bytes are the snapshot's,
    // or when Git, under the repository's own line-ending rules for it, would
    // store it as the snapshot's text; then the two differ in line endings alone.
    const onDisk = (file: string, absolute: string, disk: Buffer | null): 'exact' | 'normalized' | null => {
      if (same(disk, work[file])) return 'exact';
      if (!sameText(disk, work[file])) return null;
      const stored = execFileSync('git', ['hash-object', '--path', file, '--', absolute], { cwd: root }).toString().trim();
      return stored === repo.text(['rev-parse', `${snapshot.after}:${file}`]) ? 'normalized' : null;
    };
    // Validate and compute every file's revert before mutating disk or the index.
    const planned = files.map(file => {
      const part = units.filter(unit => unit.file === file), whole = part.some(unit => unit.whole_file);
      const absolute = path.join(root, file);
      const stat = fs.lstatSync(absolute, { throwIfNoEntry: false });
      if (stat && !stat.isFile()) throw new Error(`${file} is not a regular file, so it cannot be reverted here.`);
      const headMode = head[file] === null ? null : repo.mode(snapshot.before, file);
      if (headMode && headMode !== '100644' && headMode !== '100755') throw new Error(`${file} is not a regular file, so it cannot be reverted here.`);
      const disk = readBytes(absolute);
      // The snapshot has Git's stored text, which may differ from disk in line endings alone.
      const state = onDisk(file, absolute, disk);
      if (!state) throw conflict(`${file} changed on disk since this comparison. Wait for it to update.`);
      const next = head[file] !== null && !whole ? revertUnits(head[file], work[file], part) : null;
      if (head[file] !== null && !whole && next === null) throw conflict(`${file} changed on disk since this comparison. Wait for it to update.`);
      // Where Git converts this file's line endings, the reverted text takes
      // the file's; otherwise it is Git's exactly.
      const normalized = state === 'normalized';
      return { file, part, whole, absolute, normalized, next: next && normalized ? withEolOf(next, disk) : next };
    });
    const applied: Revert['files'] = [];
    try {
      editIndex(() => {
        for (const item of planned) {
          // Re-check right before mutating each file so a concurrent edit
          // during an earlier file's revert is detected and never overwritten.
          const stat = fs.lstatSync(item.absolute, { throwIfNoEntry: false });
          if (stat && !stat.isFile()) throw new Error(`${item.file} is not a regular file, so it cannot be reverted here.`);
          const disk = readBytes(item.absolute);
          if (!onDisk(item.file, item.absolute, disk)) throw conflict(`${item.file} changed on disk since this comparison. Wait for it to update.`);
          const record: Revert['files'][number] = {
            path: item.file,
            disk,
            diskMode: stat ? stat.mode & 0o777 : null,
            written: null,
            index: entry(item.file),
            indexAfter: null,
          };
          applied.push(record);
          if (head[item.file] === null) { runIndex(['rm', '--cached', '-q', '--ignore-unmatch', '--', item.file]); fs.rmSync(item.absolute, { force: true }); }
          else if (item.whole) {
            runIndex(['checkout', 'HEAD', '--', item.file]);
            const restored = item.normalized && readBytes(item.absolute), text = restored && withEolOf(restored, disk);
            if (text && restored && !text.equals(restored)) fs.writeFileSync(item.absolute, text);
          }
          else { fs.writeFileSync(item.absolute, item.next!); unstage(item.file, item.part); }
          record.written = readBytes(item.absolute);
          record.indexAfter = entry(item.file);
        }
      });
    } catch (error) {
      comparison.snapshot = undefined;
      for (const record of applied.reverse()) {
        try { restoreDisk(root, record); } catch { /* Best-effort rollback of already-mutated files. */ }
      }
      throw error;
    }
    revert.files.push(...applied);
    comparison.undo = revert; revert.signatures.forEach(key => comparison.reverted.add(key));
    onApplied?.({ base: snapshot.before || 'root', signatures: revert.signatures, revertId: revert.id });
    comparison.snapshot = undefined;
    return this.state(projectId, root, csrf, number);
  }

  // Undo puts back what the last revert replaced, unless a file changed since.
  async undo(projectId: string, root: string, csrf: string, id: string) {
    const comparison = this.comparison(projectId), revert = comparison.undo;
    if (!revert || revert.id !== id) throw conflict('There is no revert to undo.');
    const { Repo } = await engine(), repo = new Repo(root);
    for (const file of revert.files) {
      const absolute = path.join(root, file.path);
      const stat = fs.lstatSync(absolute, { throwIfNoEntry: false });
      if ((stat && !stat.isFile()) || !same(readBytes(absolute), file.written)) throw conflict(`${file.path} changed after the revert, so it was not restored.`);
    }
    for (const file of revert.files) {
      restoreDisk(root, file);
      restoreIndex(repo, file);
    }
    comparison.undo = null;
    revert.signatures.forEach(key => comparison.reverted.delete(key));
    comparison.snapshot = undefined;
    const latest = comparison.rounds.at(-1);
    return { ...(await this.state(projectId, root, csrf)), restored: latest ? latest.units.filter(unit => revert.signatures.includes(signature(unit))).map(unit => unit.id) : [] };
  }
}
