import { randomUUID } from "node:crypto";
import type { App } from "../server.ts";
import { REFS, Repo, merge3Async } from "./git.ts";
import { readBytes, same } from "./files.ts";
import { checkoutRules, prepareCheckout, rollbackCheckout } from "./checkout.ts";
import { safePath } from "./review.ts";
import { GENERATED, revisionReaderAsync } from "./tasks.ts";
import { buildOutline, resolveSections, selectedRanges } from "./outline.ts";

export interface Reconciliation {
  id: string;
  round: number;
  files: string[];
  sourceBase: string;
  sourceAccepted: string;
  base: string;
  reviewBase: string;
  worktreeBefore: string;
  ready: boolean;
  intent?: { mode: "workspace" | "commit"; message: string };
}

// A conflict is another proposal in the same task. The manuscript and its
// index stay untouched; only the private proposal is rebased for PDF review.
export class Reconciliations {
  constructor(public app: App) {}
  get(name: string) {
    return this.app.store.one<{ data: Reconciliation }>("SELECT data FROM reconciliations WHERE task=?", name)?.data;
  }
  intent(name: string, intent: NonNullable<Reconciliation["intent"]>) {
    const data = { ...this.get(name)!, intent };
    this.app.store.execute("UPDATE reconciliations SET data=? WHERE task=?", JSON.stringify(data), name);
    return data;
  }
  clear(name: string) {
    this.app.store.execute("DELETE FROM reconciliations WHERE task=?", name);
  }
  // Callers hold the engine's write turn.
  async start(name: string, force = false, intent?: Reconciliation["intent"]) {
    const app = this.app, task = app.tasks.get(name), previous = this.get(name);
    if (previous && (!previous.ready || (!force && (app.review.latestRound(name)?.number ?? 0) <= previous.round)))
      return this.prepare(name, previous);
    const worktreeBefore = await app.tasks.snapshotAsync(task);
    if ((await app.repo.changedFilesAsync(task.accepted, worktreeBefore)).length)
      throw new Error("Review the latest task edits before applying the manuscript changes.");
    const delivered = app.delivery.get(name);
    const sourceBase = previous?.base ?? (delivered && delivered.mode !== "branch" ? (delivered.syncedBase ?? delivered.accepted) : task.base);
    const base = await app.repo.snapshotAsync([app.projectOf(task).source_dir, ...task.scope.paths], GENERATED);
    const changed = await app.repo.changedFilesAsync(sourceBase, task.accepted);
    const [old, accepted, current] = await Promise.all([sourceBase, task.accepted, base].map((rev) => app.repo.blobsAsync(rev, changed)));
    const files: string[] = [], contents: Record<string, Buffer | null> = {};
    for (const file of changed) {
      const [merged, conflict] = await merge3Async(current[file], old[file], accepted[file]);
      if (!conflict) contents[file] = merged;
      else {
        files.push(file);
        // Keep clean hunks even in a file with conflicts. At overlapping
        // hunks keep the latest manuscript as the baseline for human review.
        const [kept, failed] = await merge3Async(current[file], old[file], accepted[file], true);
        contents[file] = failed ? current[file] : kept;
      }
    }
    if (!files.length) return null; // The author may have resolved it meanwhile.
    const reviewBase = await app.repo.commitWithAsync(base, contents, "Papilot: prepare merge review");
    const data: Reconciliation = { id: randomUUID(), round: app.review.latestRound(name)?.number ?? 0, files, sourceBase, sourceAccepted: task.accepted, base, reviewBase, worktreeBefore, ready: false, ...(intent ? { intent } : {}) };
    for (const file of await app.repo.changedFilesAsync(worktreeBefore, reviewBase)) safePath(task.worktree, file);
    // Keep the three versions available to the agent and across Git GC.
    for (const [kind, rev] of Object.entries({ original: sourceBase, proposed: task.accepted, current: base, before: worktreeBefore, review: reviewBase }))
      await app.repo.updateRefAsync(`${REFS}${name}/merge/${data.id}/${kind}`, rev);
    app.store.execute("INSERT OR REPLACE INTO reconciliations(task,data) VALUES(?,?)", name, JSON.stringify(data));
    return this.prepare(name, data);
  }
  async prepare(name: string, data: Reconciliation) {
    if (data.ready) return data;
    const app = this.app, task = app.tasks.get(name);
    const files = await app.repo.changedFilesAsync(data.worktreeBefore, data.reviewBase);
    const [before, after] = await Promise.all([app.repo.blobsAsync(data.worktreeBefore, files), app.repo.blobsAsync(data.reviewBase, files)]);
    const worktree = new Repo(task.worktree);
    const rules = await checkoutRules(worktree, files);
    const { source, extra } = await rules.destination(after);
    const changed = () => new Error("The task changed while preparing its merge review. Keep those edits and retry after reviewing them.");
    const writes = [];
    for (const file of files) {
      const target = safePath(task.worktree, file), current = readBytes(target);
      // Compare snapshots in Git's canonical representation, but keep the
      // original bytes for the race check and materialize with the task's rules.
      const clean = current === null ? null : await worktree.cleanFileAsync(file, current, rules.current);
      if (!same(clean, before[file]) && !same(clean, after[file])) throw changed();
      const next = after[file] === null ? null : await worktree.checkoutBlobAsync(file,
        await app.repo.textAsync(["rev-parse", "--verify", `${data.reviewBase}:${file}`]), source);
      writes.push({ file, before: current, after: next });
    }
    for (const [file, conversion] of extra) {
      writes.push({ file, before: conversion.before, after: conversion.after });
    }
    let scope = task.scope;
    if (scope.sections.length) {
      const project = app.projectOf(task);
      const folder = project.format === "typst" ? project.source_dir : project.doc_dir;
      const outline = buildOutline(await revisionReaderAsync(app.repo, data.reviewBase, folder), project.main, project.source_dir);
      const [ranges, sections] = selectedRanges(outline.nodes, resolveSections(outline.nodes, scope.sections.map(section => section.id.replace(/^label:/, ""))));
      scope = { ranges, sections, paths: Object.keys(ranges).sort() };
    }
    // Keep attribute files and their dependent conversions together on failure.
    const checkout = prepareCheckout(task.worktree, writes, changed);
    try { checkout.apply(); }
    catch (error) { rollbackCheckout(checkout, error); }
    await app.repo.updateRefAsync(`${REFS}${name}/base`, data.reviewBase);
    await app.repo.updateRefAsync(`${REFS}${name}/accepted`, data.reviewBase);
    app.store.transaction(() => {
      // Preserve the expected checkout across repeated reviews. Reading HEAD
      // here would silently bless a commit the author made in the task.
      app.store.execute("UPDATE tasks SET worktreeBase=?,base=?,accepted=?,scope=? WHERE name=?", app.tasks.checkoutBase(task), data.reviewBase, data.reviewBase, JSON.stringify(scope), name);
      app.store.execute("UPDATE reconciliations SET data=? WHERE task=?", JSON.stringify({ ...data, ready: true }), name);
    });
    return { ...data, ready: true };
  }
  // At start, before any other write.
  async recover() {
    for (const row of this.app.store.all<{ task: string; data: Reconciliation }>("SELECT * FROM reconciliations"))
      if (!row.data.ready) try { await this.prepare(row.task, row.data); } catch { /* Retry without overwriting intervening edits. */ }
  }
}
