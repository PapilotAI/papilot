import fs from "node:fs";
import path from "node:path";
import type { App } from "../server.ts";
import type { Delivery } from "../types.ts";
import { merge3Async } from "./git.ts";
import { applyUnits } from "./changes.ts";
import { same } from "./files.ts";
import { planCurrentCommit, finishCurrentCommit, CommitNeedsReview } from "./current-commit.ts";
import type { SyncFiles } from "./sync-files.ts";
import { checkoutRules, isAttributeFile, prepareCheckout, rollbackCheckout } from "./checkout.ts";
import { safePath } from "./review.ts";

class DeliveryConflict extends Error {}

const encode = (data: Buffer | null) => data?.toString("base64") ?? null;
const decode = (data: string | null) => data === null ? null : Buffer.from(data, "base64");

// Acceptance stays in Git objects until the author chooses a destination.
// Persist the exact intended result before touching files or a branch so a
// lost response or a restart can finish the same operation without duplication.
export class Deliveries {
  constructor(public app: App) {}
  get(name: string) {
    return this.app.store.one<{ data: Delivery }>("SELECT data FROM deliveries WHERE task=?", name)?.data;
  }
  save(name: string, data: Delivery) {
    this.app.store.execute("INSERT OR REPLACE INTO deliveries(task,data) VALUES(?,?)", name, JSON.stringify(data));
  }
  /** What applying this task to the manuscript would write, if every change
   *  still pending in its latest round were accepted first: the new contents
   *  of each file it changes, merged with the files on disk exactly as an
   *  application merges them. Null while the result cannot be foreseen: a
   *  delivery or merge review is in progress, or a file would conflict. */
  async preview(name: string): Promise<Record<string, Buffer | null> | null> {
    const app = this.app, task = app.tasks.get(name), last = this.get(name), reconciliation = app.reconciliation.get(name);
    if (!task.deferred || (last && !last.done) || (reconciliation && !reconciliation.ready) || app.publisher.busy(name)) return null;
    const before = reconciliation?.base ?? (last && last.mode !== "branch" ? (last.syncedBase ?? last.accepted) : task.base);
    // The latest round's pending changes, accepted onto the accepted text.
    let accepted = task.accepted;
    const round = app.review.latestRound(name);
    if (round) {
      const decisions = app.review.decisions(name, round), groups: Record<string, typeof round.units> = {};
      for (const unit of round.units) if (decisions[unit.id] === "pending") (groups[unit.file] ??= []).push(unit);
      const files = Object.keys(groups);
      if (files.length) {
        const [old, next, records] = await Promise.all([round.before, round.after, task.accepted].map((rev) => app.repo.blobsAsync(rev, files)));
        const contents: Record<string, Buffer | null> = {};
        for (const file of files) {
          const [merged, conflict] = await merge3Async(records[file], old[file], applyUnits(old[file], next[file], groups[file]));
          if (conflict) return null;
          contents[file] = merged;
        }
        accepted = await app.repo.treeWithAsync(task.accepted, contents);
      }
    }
    const files = await app.repo.changedFilesAsync(before, accepted);
    const [base, result] = await Promise.all([app.repo.blobsAsync(before, files), app.repo.blobsAsync(accepted, files)]);
    try { return (await this.mergeFiles(files, base, result)).contents; }
    catch (error) {
      if (error instanceof DeliveryConflict) return null;
      throw error;
    }
  }
  // The branch destination already holds canonical blobs. For a manuscript
  // keep the original bytes for rollback and clean a separate copy for merge.
  private async mergeFiles(files: string[], base: Record<string, Buffer | null>, accepted: Record<string, Buffer | null>, branch?: string, commit = false) {
    const { repo, root } = this.app;
    const rules = branch ? undefined : await checkoutRules(repo, files);
    const current: Record<string, Buffer | null> = branch ? await repo.blobsAsync(branch, files) : Object.create(null);
    const contents: Record<string, Buffer | null> = Object.create(null);
    for (const file of files) {
      if (!branch) current[file] = await fs.promises.readFile(safePath(root, file)).catch(error => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      const bytes = current[file];
      const ours = !rules || bytes === null ? bytes : await repo.cleanFileAsync(file, bytes, rules.current);
      const [merged, conflict] = await merge3Async(ours, base[file], accepted[file]);
      if (conflict) throw new DeliveryConflict(`Cannot deliver ${file}: it conflicts with the destination. Nothing was written. Revise the task and try again.`);
      contents[file] = merged;
    }
    const oids = new Map<string, string>();
    if (!rules) return { current, contents, oids };
    const { source, extra } = await rules.destination(contents, commit);
    for (const [file, blob] of Object.entries(contents)) {
      if (blob === null) continue;
      const oid = await repo.hashObjectAsync(blob);
      oids.set(file, oid);
      contents[file] = await repo.checkoutBlobAsync(file, oid, source);
    }
    for (const [file, conversion] of extra) {
      current[file] = conversion.before;
      contents[file] = conversion.after;
      oids.set(file, conversion.oid);
    }
    return { current, contents, oids };
  }
  assertReady(name: string) {
    const last = this.get(name);
    if (last && !last.done) throw new Error("Finish the pending delivery before changing this review. Retry the same destination.");
  }
  /** Applies the task to the manuscript, with or without a commit. Runs
   *  after every other write of the review engine, never beside one. */
  apply(name: string, keepCurrent = false, mode?: "workspace" | "commit", message?: string, confirmation?: string, retry = false) {
    return this.app.exclusive(() => this.applyNow(name, keepCurrent, mode, message, confirmation, retry));
  }
  private async applyNow(name: string, keepCurrent: boolean, mode: "workspace" | "commit" | undefined, message: string | undefined, confirmation: string | undefined, retry: boolean) {
    const last = this.get(name);
    // Retrying a recorded commit finishes its exact saved result, including its message.
    if (retry) {
      if (mode !== "commit" || last?.mode !== "commit" || last.accepted !== this.app.tasks.get(name).accepted) throw new Error("There is no matching task commit to retry.");
      return { delivery: last.done ? this.result(last) : await this.finish(name, last) };
    }
    const active = this.app.reconciliation.get(name);
    mode ??= active?.intent?.mode ?? "workspace";
    message ??= active?.intent?.message ?? "";
    if (mode !== "workspace" && mode !== "commit") throw new Error("Choose a task commit or apply without committing.");
    if (mode === "commit" && (!message.trim() || message.length > 5000)) throw new Error("Write a commit message (at most 5,000 characters).");
    if (last && !last.done) {
      const delivery = await this.finish(name, last);
      if (last.mode !== "branch") return { delivery };
    }
    if (keepCurrent) {
      const task = this.app.tasks.get(name);
      if (!active?.ready || task.accepted !== active.reviewBase || (await this.app.repo.changedFilesAsync(task.accepted, await this.app.tasks.snapshotAsync(task))).length)
        throw new Error("Review the merge suggestion before applying it, or ask the agent to keep the latest wording.");
    }
    if (active) this.app.reconciliation.intent(name, { mode, message });
    if (!keepCurrent && active && (!active.ready || (this.app.review.latestRound(name)?.number ?? 0) <= active.round))
      return { reconciliation: await this.app.reconciliation.prepare(name, this.app.reconciliation.get(name)!) };
    try { return { delivery: await this.deliverNow(name, mode, message, keepCurrent, confirmation) }; }
    catch (error) {
      if (error instanceof CommitNeedsReview) return { commitReview: error.review };
      if (!(error instanceof DeliveryConflict)) throw error;
      const reconciliation = await this.app.reconciliation.start(name, keepCurrent, { mode, message });
      if (reconciliation) return { reconciliation };
      return { delivery: await this.deliverNow(name, mode, message, keepCurrent, confirmation) };
    }
  }
  /** Delivers the accepted changes to the working directory or a task branch. */
  deliver(name: string, mode: Delivery["mode"], message = "", keepCurrent = false, confirmation?: string) {
    return this.app.exclusive(() => this.deliverNow(name, mode, message, keepCurrent, confirmation));
  }
  private async deliverNow(name: string, mode: Delivery["mode"], message = "", keepCurrent = false, confirmation?: string) {
    const app = this.app, task = app.tasks.get(name), last = this.get(name);
    if (!task.deferred) throw new Error("This task already applies accepted changes to the manuscript.");
    if (mode !== "workspace" && mode !== "commit" && mode !== "branch") throw new Error("Choose a working directory or task branch.");
    const reconciliation = app.reconciliation.get(name);
    if (reconciliation && (!reconciliation.ready || mode === "branch" || (!keepCurrent && (app.review.latestRound(name)?.number ?? 0) <= reconciliation.round)))
      throw new Error("Review the merge suggestion before applying it to the manuscript.");
    // Older task-branch commits remain available, but can now be applied
    // through the same manuscript action. Never move or merge those branches.
    if (last && last.mode !== mode && (!last.done || mode === "branch"))
      throw new Error("Finish the pending delivery before applying to the manuscript.");
    if (last && last.mode === mode && (!last.done || (!reconciliation && last.accepted === task.accepted))) return this.finish(name, last);
    if (app.publisher.busy(name) || app.review.counts(name).pending) throw new Error("Finish reviewing every change before choosing a destination.");
    const before = reconciliation?.base ?? (last && last.mode !== "branch" ? (last.syncedBase ?? last.accepted) : task.base);
    const files = await app.repo.changedFilesAsync(before, task.accepted);
    if (!files.length && !reconciliation) throw new Error("This task has no accepted changes left to deliver.");
    const [base, accepted] = await Promise.all([app.repo.blobsAsync(before, files), app.repo.blobsAsync(task.accepted, files)]);
    // Consecutive applies accumulate. After a commit or cross-task sync, the
    // next apply starts at the latest baseline so other tasks' synced edits are
    // not attributed to this task.
    const from = reconciliation || !last || last.mode === "branch" || Boolean(last.syncedBase) || (mode === "workspace" && last.mode === "commit")
      ? before : last.from ?? before;
    const data: Delivery = { mode, accepted: task.accepted, from, seq: app.store.one<{ seq: number }>("SELECT MAX(seq) AS seq FROM actions WHERE task=?", name)!.seq, done: false, writes: [] };
    // A later commit takes only this round's delta. Earlier applied edits
    // can still be in Uncommitted, measured against the same base.
    if (mode === "commit" && last?.from === from)
      data.workspaceAccepted = last.mode === "workspace" ? last.accepted : last.workspaceAccepted;
    const origins = [...(last?.origins ?? [])];
    const earlier = last?.mode === "workspace" ? last.accepted : last?.workspaceAccepted;
    if (last?.from && earlier && last.from !== from) origins.push({ from: last.from, accepted: earlier });
    if (origins.length) data.origins = origins;
    if (mode === "branch") {
      if (!message.trim() || message.length > 5000) throw new Error("Write a commit message (at most 5,000 characters).");
      data.branch = `papilot/${name}`;
      data.previous = last?.commit;
      // The base snapshot may include the author's uncommitted edits. Apply
      // only the accepted delta onto its original HEAD, never commit those edits.
      data.parent = last?.commit ?? await app.repo.revAsync(`${task.base}^`);
      const ref = await app.repo.textAsync(["show-ref", "--verify", "--hash", `refs/heads/${data.branch}`], { check: false });
      if (ref !== (data.previous ?? "")) throw new Error("The task branch was changed outside Papilot. Nothing was committed.");
      await this.assertBranchAvailable(data.branch);
    } else {
      await this.assertNoMerge();
    }
    const { current, contents, oids } = await this.mergeFiles(files, base, accepted, data.parent, mode === "commit");
    if (mode !== "branch") {
      for (const [file, after] of Object.entries(contents)) {
        // Even a deletion already made on disk can remove index rules at commit.
        if (same(current[file], after) && !isAttributeFile(file)) continue;
        const beforeMode = current[file] === null ? undefined : fs.statSync(safePath(app.root, file)).mode & 0o7777;
        data.writes.push({ file, before: encode(current[file]), beforeMode, after: encode(after), checkoutOid: oids.get(file) });
      }
    }
    if (mode === "branch") {
      const tree = await app.repo.treeWithAsync(data.parent!, contents);
      const sign = await app.repo.commitSignArgsAsync();
      data.commit = await app.repo.textAsync(["commit-tree", ...sign, tree, "-p", data.parent!, "-m", message.trim()]);
    }
    if (mode === "commit" && (!message.trim() || message.length > 5000)) throw new Error("Write a commit message (at most 5,000 characters).");
    if (mode === "commit") await planCurrentCommit(app.repo, data, before, files, message, confirmation);
    this.save(name, data);
    return this.finish(name, data);
  }
  private async assertBranchAvailable(branch: string) {
    if ((await this.app.repo.textAsync(["worktree", "list", "--porcelain"])).split("\n").includes(`branch refs/heads/${branch}`))
      throw new Error("The task branch is checked out. Switch that worktree to another branch before committing here.");
  }
  private async assertNoMerge() {
    if (fs.existsSync(path.resolve(this.app.root, await this.app.repo.textAsync(["rev-parse", "--git-path", "MERGE_HEAD"]))))
      throw new Error("Finish or abort the merge before applying changes.");
  }
  // Re-run Git's conversion with today's inherited and local rules, overlaying
  // the journal's own attribute edits even after a partially completed write.
  private async prepareFiles(data: Delivery) {
    const { repo } = this.app;
    const rules = await checkoutRules(repo, data.writes.map(write => write.file));
    const writes = data.writes.map(write => ({ ...write, before: decode(write.before), after: decode(write.after) }));
    const contents = Object.fromEntries(writes.map(write => [write.file, write.after]));
    const { source, extra } = await rules.destination(contents, data.mode === "commit");
    const stale = (file: string) => new Error(`Cannot finish delivery: checkout rules changed for ${file}. Restore the previous Git attributes and retry.`);
    // A changed override can make a previously unaffected file need conversion.
    for (const file of extra.keys()) throw stale(file);
    for (const { file, after, checkoutOid } of writes) {
      if (after && checkoutOid && !await repo.matchesCheckoutAsync(file, checkoutOid, after, source)) throw stale(file);
    }
    return prepareCheckout(repo.root, writes, file =>
      new Error(`Cannot finish delivery: ${file} changed. Restore it to its state before delivery and retry.`));
  }
  // Completes a saved delivery. Callers hold the engine's write turn.
  private async finish(name: string, data: Delivery) {
    if (data.done) { if (data.mode !== "branch") this.app.reconciliation.clear(name); return this.result(data); }
    const app = this.app;
    if (data.mode === "branch") {
      const ref = `refs/heads/${data.branch}`;
      const current = await app.repo.textAsync(["show-ref", "--verify", "--hash", ref], { check: false });
      if (current !== data.commit) {
        await this.assertBranchAvailable(data.branch!);
        await app.repo.runAsync(["update-ref", ref, data.commit!, data.previous ?? "0".repeat(data.commit!.length)]);
      }
    } else {
      await this.assertNoMerge();
      let files: SyncFiles | undefined;
      const validate = async () => { files = await this.prepareFiles(data); };
      const applyFiles = () => files!.apply();
      try {
        if (data.mode === "commit") await finishCurrentCommit(app.repo, data, validate, applyFiles);
        else { await validate(); applyFiles(); }
      } catch (error) { rollbackCheckout(files, error); }
    }
    this.save(name, { ...data, done: true, writes: [] });
    if (data.mode !== "branch") this.app.reconciliation.clear(name);
    return this.result(data);
  }
  result(data: Delivery) {
    const { mode, accepted, from, syncedBase, workspaceAccepted, origins, branch, commit } = data;
    return { mode, accepted, ...(from ? { from } : {}), ...(syncedBase ? { syncedBase } : {}), ...(workspaceAccepted ? { workspaceAccepted } : {}), ...(origins ? { origins } : {}), ...(branch ? { branch, commit } : {}) };
  }
  // At start, before any other write.
  async recover() {
    for (const row of this.app.store.all<{ task: string; data: Delivery }>("SELECT * FROM deliveries")) {
      if (row.data.done && row.data.mode !== "branch" && this.app.reconciliation.get(row.task) && this.app.tasks.get(row.task).accepted === row.data.accepted)
        this.app.reconciliation.clear(row.task);
      else if (!row.data.done) try { await this.finish(row.task, row.data); } catch { /* Retain the journal for an explicit retry. */ }
    }
  }
}
