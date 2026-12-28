import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { App } from "../server.ts";
import { REFS, Repo, merge3Async, within } from "./git.ts";
import { same } from "./files.ts";
import { sameText, withEolOf } from "./eol.ts";
import { SyncFiles, inspectPath, taskChanged, type DiskEntry } from "./sync-files.ts";
import { syncPreview, type TaskSyncPreview } from "./sync-diff.ts";
export type { TaskSyncPreview } from "./sync-diff.ts";
import { SyncIndex } from "./sync-index.ts";
import { GENERATED, revisionReaderAsync } from "./tasks.ts";
import { buildOutline, resolveSections, selectedRanges } from "./outline.ts";

export interface TaskSyncResult {
  status: "synced" | "up_to_date" | "conflict";
  base: string;
  target: string;
  files: string[];
  conflicts?: string[];
  worktreeUpdated?: boolean;
  preview?: TaskSyncPreview;
}

interface TreeEntry {
  data: Buffer;
  mode: string;
}

interface PreviewCacheEntry {
  fingerprint: string;
  preview: TaskSyncPreview;
  hasDiff: boolean;
}

const MAX_PREVIEW_CACHE = 64;

async function treeModesAsync(repo: Repo, rev: string, paths: string[]): Promise<Record<string, string | null>> {
  const unique = [...new Set(paths)];
  const result: Record<string, string | null> = Object.fromEntries(unique.map((p) => [p, null]));
  if (!unique.length) return result;
  const out = (await repo.runAsync(["ls-tree", "-r", "-z", rev, "--", ...unique])).toString();
  for (const entry of out.split("\0")) {
    if (!entry) continue;
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const mode = entry.slice(0, tab).split(" ")[0];
    const file = entry.slice(tab + 1);
    if (Object.hasOwn(result, file)) result[file] = mode;
  }
  return result;
}

async function treeWithEntriesAsync(
  repo: Repo,
  parent: string,
  entries: Record<string, TreeEntry | null>,
): Promise<string> {
  const files = Object.keys(entries).sort();
  const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), "papilot-sync-index-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: path.join(folder, "index") };
    await repo.runAsync(["read-tree", parent], { env });
    if (!files.length) return await repo.textAsync(["write-tree"], { env });
    const treeHash = await repo.textAsync(["rev-parse", `${parent}^{tree}`]);
    const absent = "0".repeat(treeHash.length);
    const lines = await Promise.all(
      files.map(async (file) => {
        const entry = entries[file];
        if (!entry) return `0 ${absent}\t${file}`;
        const oid = await repo.textAsync(["hash-object", "-w", "--stdin"], { input: entry.data });
        return `${entry.mode || "100644"} ${oid}\t${file}`;
      }),
    );
    await repo.runAsync(["update-index", "-z", "--index-info"], { env, input: lines.join("\0") + "\0" });
    return await repo.textAsync(["write-tree"], { env });
  } finally {
    await fs.promises.rm(folder, { recursive: true, force: true });
  }
}

async function mergeEntryAsync(
  oursData: Buffer | null,
  oursMode: string | null,
  baseData: Buffer | null,
  baseMode: string | null,
  theirsData: Buffer | null,
  theirsMode: string | null,
): Promise<[TreeEntry | null, boolean]> {
  const sameOursBase = oursMode === baseMode && same(oursData, baseData);
  const sameTheirsBase = theirsMode === baseMode && same(theirsData, baseData);
  const sameOursTheirs = oursMode === theirsMode && same(oursData, theirsData);
  if (sameOursBase || sameOursTheirs) {
    return theirsData === null ? [null, false] : [{ data: theirsData, mode: theirsMode || "100644" }, false];
  }
  if (sameTheirsBase) {
    return oursData === null ? [null, false] : [{ data: oursData, mode: oursMode || "100644" }, false];
  }
  // Any concurrent modification involving a symlink (120000) is a conflict.
  if (oursMode === "120000" || baseMode === "120000" || theirsMode === "120000") {
    return [null, true];
  }
  // Modify/delete conflict includes mode-only changes (e.g. staged chmod +x vs incoming deletion).
  if (theirsData === null || oursData === null) {
    return [null, true];
  }
  const [merged, dataConflict] = await merge3Async(oursData, baseData, theirsData);
  if (dataConflict) return [null, true];
  if (merged === null) return [null, false];
  let mode: string;
  if (oursMode === baseMode || oursMode === theirsMode) mode = theirsMode || oursMode || "100644";
  else if (theirsMode === baseMode) mode = oursMode || "100644";
  else return [null, true];
  return [{ data: merged, mode }, false];
}

// Safely merges manuscript changes since a task's effective sync baseline into
// the task's isolated worktree and advances base, accepted, HEAD, index, and
// SQLite atomically without touching the main manuscript checkout or polluting
// the task's own review diff.
export class TaskSync {
  private previewCache = new Map<string, PreviewCacheEntry>();

  constructor(public app: App) {}

  private syncBaseOf(name: string) {
    const task = this.app.tasks.get(name);
    const lastDelivery = this.app.delivery.get(name);
    // Once a task's accepted changes are delivered to the manuscript, that
    // delivered revision (or a later synced baseline) becomes the baseline for
    // detecting *other* updates without altering delivery attribution.
    const base = lastDelivery && lastDelivery.done && lastDelivery.mode !== "branch"
      ? (lastDelivery.syncedBase ?? lastDelivery.accepted)
      : task.base;
    return { task, lastDelivery, base };
  }

  /** Computes the exact manuscript tree hash using the same scope and exclusion
   *  rules as `syncNow`, without modifying the checkout's index or creating a
   *  commit object. */
  static async manuscriptTreeAsync(repo: Repo, include: string[]): Promise<string> {
    const head = await repo.textAsync(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    const staged = (await repo.runAsync(["diff", "--cached", "--name-only", "--diff-filter=A", "-z"]))
      .toString().split("\0").filter(Boolean);
    const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), "papilot-preview-index-"));
    try {
      const index = path.join(folder, "index");
      const env = { ...process.env, GIT_INDEX_FILE: index };
      await repo.runAsync(["read-tree", head], { env });
      await repo.runAsync(["add", "-u"], { env });
      const untracked = (await repo.runAsync(["ls-files", "--others", "--exclude-standard", "-z"], { env }))
        .toString()
        .split("\0")
        .filter((p) => p && within(p, include) && !GENERATED.some((suffix) => p.endsWith(suffix)));
      const chosen = [...new Set([
        ...untracked,
        ...staged.filter((p) => {
          try { fs.lstatSync(path.join(repo.root, p)); return true; } catch { return false; }
        }),
      ])].sort();
      if (chosen.length) {
        await repo.runAsync(["add", "--pathspec-from-file=-", "--pathspec-file-nul"], {
          env,
          input: chosen.join("\0") + "\0",
        });
      }
      return await repo.textAsync(["write-tree"], { env });
    } finally {
      await fs.promises.rm(folder, { recursive: true, force: true });
    }
  }

  static async previewFingerprint(repo: Repo, base: string, include: string[]): Promise<string> {
    const [head, statusBuf] = await Promise.all([
      repo.textAsync(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).catch(() => ""),
      repo.runAsync(["--no-optional-locks", "status", "--porcelain=v1", "--no-renames", "-uall", "-z"]).catch(() => Buffer.alloc(0)),
    ]);
    const status = statusBuf.toString("utf8");
    const parts: string[] = [];
    for (const entry of status.split("\0")) {
      if (!entry || entry.length < 4) continue;
      const xy = entry.slice(0, 2);
      const file = entry.slice(3);
      if (!file || (xy === "??" && (!within(file, include) || GENERATED.some(s => file.endsWith(s))))) continue;
      try {
        const st = fs.lstatSync(path.join(repo.root, file));
        const link = st.isSymbolicLink() ? fs.readlinkSync(path.join(repo.root, file)) : "";
        parts.push(`${xy}:${file}:${st.mode}:${st.size}:${st.mtimeMs}:${link}`);
      } catch {
        parts.push(`${xy}:${file}:missing`);
      }
    }
    return `${base}\n${head}\n${include.join(",")}\n${parts.join("|")}`;
  }

  async preview(name: string, includeDiff = false): Promise<TaskSyncPreview> {
    const app = this.app;
    const { task, base } = this.syncBaseOf(name);
    const project = app.projectOf(task);
    const include = [project.source_dir, ...task.scope.paths];
    const fp = await TaskSync.previewFingerprint(app.repo, base, include);
    const cached = this.previewCache.get(name);
    if (cached && cached.fingerprint === fp && (!includeDiff || cached.hasDiff)) {
      return includeDiff ? cached.preview : { ...cached.preview, diffs: undefined };
    }

    const tree = await TaskSync.manuscriptTreeAsync(app.repo, include);
    const result = await syncPreview(app.repo, base, tree, includeDiff);
    this.storePreviewCache(name, { fingerprint: fp, preview: result, hasDiff: includeDiff });
    return result;
  }

  private storePreviewCache(name: string, entry: PreviewCacheEntry) {
    this.previewCache.delete(name);
    this.previewCache.set(name, entry);
    while (this.previewCache.size > MAX_PREVIEW_CACHE) {
      const oldest = this.previewCache.keys().next().value;
      if (oldest !== undefined) this.previewCache.delete(oldest);
      else break;
    }
  }

  sync(name: string): Promise<TaskSyncResult> {
    return this.app.exclusive(() => this.syncNow(name));
  }

  private async syncNow(name: string): Promise<TaskSyncResult> {
    const app = this.app;
    app.delivery.assertReady(name);
    const { task, lastDelivery, base } = this.syncBaseOf(name);
    if (app.reconciliation.get(name)) {
      throw new Error("Finish the active merge review before syncing manuscript updates.");
    }
    if (app.publisher.busy(name)) {
      throw new Error("Wait for the current review build to finish before syncing.");
    }
    if (app.review.counts(name).pending > 0) {
      throw new Error("Finish reviewing pending changes before syncing manuscript updates.");
    }

    const project = app.projectOf(task);
    const include = [project.source_dir, ...task.scope.paths];
    const target = await app.repo.snapshotAsync(include, GENERATED);
    const changed = await app.repo.changedFilesAsync(base, target);
    if (!changed.length) {
      this.previewCache.delete(name);
      return { status: "up_to_date", base, target, files: [] };
    }

    const worktree = new Repo(task.worktree);
    // Pre-flight check: fail fast before any worktree or ref mutation if the
    // worktree's Git index is currently locked by another process.
    const indexPath = path.resolve(task.worktree, await worktree.textAsync(["rev-parse", "--git-path", "index"]));
    if (fs.existsSync(indexPath + ".lock")) {
      throw new Error("The task worktree index is locked. Wait for the other Git operation to finish and retry.");
    }

    const headBefore = await worktree.revAsync("HEAD");
    if (headBefore !== task.base) {
      throw new Error("The task worktree HEAD has moved from its base. Preserve local commits before syncing.");
    }
    const index = new SyncIndex(worktree, indexPath);
    const { tree: indexBefore, paths: indexPaths } = await index.snapshot();
    const config = (key: string) => worktree.textAsync(["config", "--bool", key], { check: false });
    const symlinks = await config("core.symlinks");
    const fileMode = await config("core.filemode") !== "false";
    const stagedChanged = indexBefore === headBefore
      ? []
      : await worktree.changedFilesAsync(headBefore, indexBefore);
    const stagedChangedSet = new Set(stagedChanged);
    const stagedOverlap = changed.filter((file) => stagedChangedSet.has(file));

    // Capture the actual entries before snapshotting. Even an edit with the
    // same Git-normalized bytes must be rechecked immediately before replacement.
    const writes = changed.map(file => ({
      file, path: path.join(task.worktree, file),
      before: inspectPath(task.worktree, file).before,
      normalized: false,
    }));
    const worktreeBefore = await app.tasks.snapshotAsync(task);

    const [
      baseBlobs, targetBlobs, acceptedBlobs, wtBlobs, stagedBlobs,
      baseModes, targetModes, acceptedModes, wtModes, stagedModes,
    ] = await Promise.all([
      app.repo.blobsAsync(base, changed),
      app.repo.blobsAsync(target, changed),
      app.repo.blobsAsync(task.accepted, changed),
      app.repo.blobsAsync(worktreeBefore, changed),
      stagedOverlap.length ? worktree.blobsAsync(indexBefore, stagedOverlap) : Promise.resolve({} as Record<string, Buffer | null>),
      treeModesAsync(app.repo, base, changed),
      treeModesAsync(app.repo, target, changed),
      treeModesAsync(app.repo, task.accepted, changed),
      treeModesAsync(app.repo, worktreeBefore, changed),
      stagedOverlap.length ? treeModesAsync(worktree, indexBefore, stagedOverlap) : Promise.resolve({} as Record<string, string | null>),
    ]);

    const conflicts: string[] = [];
    const wtMerged: Record<string, TreeEntry | null> = {};
    const accMerged: Record<string, TreeEntry | null> = {};
    const stagedMerged: Record<string, TreeEntry | null> = {};

    for (const file of changed) {
      const [mergedWt, wtConflict] = await mergeEntryAsync(
        wtBlobs[file], wtModes[file],
        baseBlobs[file], baseModes[file],
        targetBlobs[file], targetModes[file],
      );
      const [mergedAcc, accConflict] = await mergeEntryAsync(
        acceptedBlobs[file], acceptedModes[file],
        baseBlobs[file], baseModes[file],
        targetBlobs[file], targetModes[file],
      );
      let stagedConflict = false;
      if (stagedChangedSet.has(file)) {
        const [mergedStaged, conflict] = await mergeEntryAsync(
          stagedBlobs[file], stagedModes[file],
          baseBlobs[file], baseModes[file],
          targetBlobs[file], targetModes[file],
        );
        stagedConflict = conflict;
        stagedMerged[file] = mergedStaged;
      }

      if (wtConflict || accConflict || stagedConflict) {
        conflicts.push(file);
      } else {
        wtMerged[file] = mergedWt;
        accMerged[file] = mergedAcc;
      }
    }

    if (conflicts.length) {
      return { status: "conflict", base, target, files: changed, conflicts };
    }

    // Rebase task.accepted onto target using `base` (which already accounts for
    // the task's own last delivery) so diff(newBase, newAccepted) contains ONLY
    // this task's own undelivered accepted edits, preserving exact file modes.
    const changedSet = new Set(changed);
    const buildRebasedCommit = async (
      oldRev: string,
      mergedOverrides: Record<string, TreeEntry | null>,
    ): Promise<string> => {
      if (oldRev === base) return target;
      const ownFiles = await app.repo.changedFilesAsync(base, oldRev);
      if (!ownFiles.length) return target;
      const untouched = ownFiles.filter((file) => !changedSet.has(file));
      const [untouchedBlobs, untouchedModes] = untouched.length
        ? await Promise.all([app.repo.blobsAsync(oldRev, untouched), treeModesAsync(app.repo, oldRev, untouched)])
        : [{} as Record<string, Buffer | null>, {} as Record<string, string | null>];
      const overlay: Record<string, TreeEntry | null> = {};
      for (const file of ownFiles) {
        if (changedSet.has(file)) {
          overlay[file] = mergedOverrides[file];
        } else {
          const data = untouchedBlobs[file];
          overlay[file] = data === null ? null : { data, mode: untouchedModes[file] || "100644" };
        }
      }
      const tree = await treeWithEntriesAsync(app.repo, target, overlay);
      return app.repo.commitTreeAsync(tree, target, "Papilot: sync manuscript");
    };

    const newAccepted = await buildRebasedCommit(task.accepted, accMerged);

    // Build the worktree's next index tree on top of `target`, preserving all
    // non-conflicting staged-only edits in the task worktree.
    let newIndexTree = target;
    if (stagedChanged.length) {
      const untouchedStaged = stagedChanged.filter((file) => !changedSet.has(file));
      const [untouchedBlobs, untouchedModes] = untouchedStaged.length
        ? await Promise.all([worktree.blobsAsync(indexBefore, untouchedStaged), treeModesAsync(worktree, indexBefore, untouchedStaged)])
        : [{} as Record<string, Buffer | null>, {} as Record<string, string | null>];
      const indexOverlay: Record<string, TreeEntry | null> = {};
      for (const file of stagedChanged) {
        if (changedSet.has(file)) {
          indexOverlay[file] = stagedMerged[file];
        } else {
          const data = untouchedBlobs[file];
          indexOverlay[file] = data === null ? null : { data, mode: untouchedModes[file] || "100644" };
        }
      }
      newIndexTree = await treeWithEntriesAsync(worktree, target, indexOverlay);
    }

    for (const write of writes) {
      const was = wtBlobs[write.file];
      const wasMode = wtModes[write.file];
      const next = wtMerged[write.file];
      if (write.before.kind === "missing" || write.before.kind === "directory") {
        if (was === null || next === null) continue;
        throw new Error("The task changed while syncing manuscript updates. Retry once edits pause.");
      }
      if (write.before.kind === "symlink") {
        const expectedLink = wasMode === "120000" && was ? was.toString("utf8") : null;
        const nextLink = next?.mode === "120000" ? next.data.toString("utf8") : null;
        if (write.before.target === expectedLink || write.before.target === nextLink) continue;
        throw new Error("The task changed while syncing manuscript updates. Retry once edits pause.");
      }
      // Regular file
      if (fileMode && wasMode && wasMode !== "120000" && Boolean(write.before.mode & 0o100) !== (wasMode === "100755")) taskChanged();
      const current = write.before.data;
      if (same(current, was) || (next && next.mode !== "120000" && same(current, next.data))) continue;
      const blob = (sameText(current, was) || (next && next.mode !== "120000" && sameText(current, next.data)))
        ? await worktree.textAsync(["hash-object", "--path", write.file, "--", write.path])
        : null;
      const expected = blob
        ? await app.repo.textAsync(["rev-parse", "--verify", "--quiet", `${worktreeBefore}:${write.file}`], { check: false })
        : "";
      if (!blob || blob !== expected) {
        throw new Error("The task changed while syncing manuscript updates. Retry once edits pause.");
      }
      write.normalized = true;
    }

    let scope = task.scope;
    if (scope.sections.length) {
      try {
        const folder = project.format === "typst" ? project.source_dir : project.doc_dir;
        const outline = buildOutline(await revisionReaderAsync(app.repo, target, folder), project.main, project.source_dir);
        const [ranges, sections] = selectedRanges(
          outline.nodes,
          resolveSections(outline.nodes, scope.sections.map((section) => section.id.replace(/^label:/, ""))),
        );
        scope = { ranges, sections, paths: Object.keys(ranges).sort() };
      } catch {
        // Keep the existing scope if a section title shifted in the manuscript.
      }
    }

    // Prepare desired final DiskEntry for every changed path.
    const planned = writes.map((write) => {
      const next = wtMerged[write.file];
      let desired: DiskEntry;
      if (!next) {
        desired = { kind: "missing" };
      } else if (next.mode === "120000") {
        desired = { kind: "symlink", target: next.data.toString("utf8") };
      } else {
        const finalBytes = write.normalized && write.before.kind === "file"
          ? withEolOf(next.data, write.before.data)
          : next.data;
        const posixMode = !fileMode && write.before.kind === "file" ? write.before.mode
          : process.platform === "win32" ? 0o666 : fileMode && next.mode === "100755" ? 0o755 : 0o644;
        desired = { kind: "file", data: finalBytes, mode: posixMode };
      }
      return { ...write, desired };
    });

    const linkPolicy = symlinks === "false" ? "text" : process.platform === "win32" && !symlinks ? "auto" : "native";
    const files = new SyncFiles(task.worktree, planned, linkPolicy);
    const preview = await syncPreview(app.repo, base, target, true);
    await index.prepare(indexBefore, newIndexTree);
    const linkPaths = (await worktree.entriesAsync(newIndexTree)).filter(entry => entry.mode === "120000").map(entry => entry.file);
    const links = await worktree.blobsAsync(newIndexTree, linkPaths);
    const unsafe = files.conflicts(indexPaths, links);
    if (unsafe.length) return { status: "conflict", base, target, files: changed, conflicts: unsafe };
    index.check();

    let headUpdated = false;
    let baseRefUpdated = false;
    let acceptedRefUpdated = false;
    try {
      const worktreeUpdated = files.apply();
      await worktree.runAsync(["update-ref", "--no-deref", "HEAD", target, headBefore]);
      headUpdated = true;

      await app.repo.updateRefAsync(`${REFS}${name}/base`, target);
      baseRefUpdated = true;
      await app.repo.updateRefAsync(`${REFS}${name}/accepted`, newAccepted);
      acceptedRefUpdated = true;

      // Publish only after ref updates, comparing under Git's lock. No await
      // separates this swap from committing the database transaction.
      index.install();
      app.store.transaction(() => {
        app.store.execute(
          "UPDATE tasks SET base=?,accepted=?,scope=? WHERE name=?",
          target,
          newAccepted,
          JSON.stringify(scope),
          name,
        );
        if (lastDelivery && lastDelivery.mode !== "branch") {
          const updatedDelivery = {
            ...lastDelivery,
            syncedBase: target,
          };
          app.store.execute(
            "INSERT OR REPLACE INTO deliveries(task,data) VALUES(?,?)",
            name,
            JSON.stringify(updatedDelivery),
          );
        }
      });

      this.previewCache.delete(name);
      return { status: "synced", base, target, files: changed, worktreeUpdated, preview };
    } catch (error) {
      const failures: string[] = [];
      const restore = async (repo: Repo, ref: string, old: string, written: string) => {
        try { await repo.runAsync(["update-ref", "--no-deref", ref, old, written]); }
        catch (failure) { failures.push(`${ref} (${failure})`); }
      };
      try { index.rollback(); } catch (failure) { failures.push(`index (${failure})`); }
      if (acceptedRefUpdated) await restore(app.repo, `${REFS}${name}/accepted`, task.accepted, newAccepted);
      if (baseRefUpdated) await restore(app.repo, `${REFS}${name}/base`, task.base, target);
      if (headUpdated) await restore(worktree, "HEAD", headBefore, target);
      files.rollback(failures);
      if (failures.length) throw new Error(`${error}. Manual recovery needed for ${failures.join(", ")}`, { cause: error });
      throw error;
    }
  }
}
