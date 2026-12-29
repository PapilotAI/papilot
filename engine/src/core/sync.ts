import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { App } from "../server.ts";
import { HEAD_MOVED, REFS, Repo, merge3Async } from "./git.ts";
import { same } from "./files.ts";
import { SyncFiles, checkoutAttributeTree, inspectPath, taskChanged, type DiskEntry, type FileChange } from "./sync-files.ts";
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

const MAX_PREVIEW_CACHE = 64;

// The same Git error (e.g. an unmerged index) can originate in either
// checkout. Only a failure reading the receiver is local to one recipient.
export class ReceiverPreviewError extends Error {}

type StoredEntry = { mode: string; oid: string };
type Overlay = Map<string, StoredEntry | TreeEntry | null>;

async function treeEntriesAsync(repo: Repo, rev: string, paths?: string[]) {
  const entries = new Map<string, StoredEntry>();
  if (paths && !paths.length) return entries;
  const out = await repo.runAsync(["ls-tree", "-r", "-z", rev, "--", ...(paths ?? [])]);
  for (const entry of out.toString().split("\0")) {
    if (!entry) continue;
    const tab = entry.indexOf("\t");
    const [mode, , oid] = entry.slice(0, tab).split(" ");
    entries.set(entry.slice(tab + 1), { mode, oid });
  }
  return entries;
}

// Git silently removes a parent or its children when updating the index.
// Inspect the intended tree before asking Git to apply the overlay.
function pathConflicts(target: Map<string, StoredEntry>, overlay: Overlay, changed: Set<string>) {
  const paths = new Set(target.keys());
  for (const [file, entry] of overlay) {
    if (entry) paths.add(file);
    else paths.delete(file);
  }
  const conflicts = new Set<string>();
  for (const file of paths) {
    for (let slash = file.indexOf("/"); slash >= 0; slash = file.indexOf("/", slash + 1)) {
      const parent = file.slice(0, slash);
      if (paths.has(parent)) conflicts.add(changed.has(parent) ? parent : file);
    }
  }
  return [...conflicts].sort();
}

async function revisionLinks(repo: Repo, rev: string) {
  const paths = (await repo.entriesAsync(rev)).filter(entry => entry.mode === "120000").map(entry => entry.file);
  const blobs = await repo.blobsAsync(rev, paths);
  return new Map(paths.map(file => [file, blobs[file]?.toString("utf8") ?? ""]));
}

async function treeWithEntriesAsync(
  repo: Repo,
  parent: string,
  entries: Overlay,
): Promise<string> {
  const files = [...entries.keys()].sort();
  const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), "papilot-sync-index-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: path.join(folder, "index") };
    await repo.runAsync(["read-tree", parent], { env });
    if (!files.length) return await repo.textAsync(["write-tree"], { env });
    const treeHash = await repo.textAsync(["rev-parse", `${parent}^{tree}`]);
    const absent = "0".repeat(treeHash.length);
    const lines = await Promise.all(
      files.map(async (file) => {
        const entry = entries.get(file);
        if (!entry) return `0 ${absent}\t${file}`;
        const oid = "oid" in entry ? entry.oid : await repo.textAsync(["hash-object", "-w", "--stdin"], { input: entry.data });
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
  private previewCache = new Map<string, TaskSyncPreview>();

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
  static async manuscriptTreeAsync(repo: Repo, include: string[], worktree?: string): Promise<string> {
    const { tree } = await repo.snapshotTreeAsync(include, GENERATED, "preview");
    if (worktree) {
      try { await new Repo(worktree).snapshotEntriesAsync(); }
      catch (cause) { throw new ReceiverPreviewError(cause instanceof Error ? cause.message : String(cause), { cause }); }
    }
    return tree;
  }

  async preview(name: string, includeDiff = false): Promise<TaskSyncPreview> {
    const app = this.app;
    const { task, base } = this.syncBaseOf(name);
    const project = app.projectOf(task);
    const include = [project.source_dir, ...task.scope.paths];
    // A save and revert can straddle capture. Only reuse a diff for the
    // exact tree read on this request, even when Git status looks unchanged.
    const tree = await TaskSync.manuscriptTreeAsync(app.repo, include, task.worktree);
    const cached = this.previewCache.get(name);
    if (cached && cached.base === base && cached.tree === tree && (!includeDiff || cached.diffs || !cached.ahead)) {
      return includeDiff ? cached : { ...cached, diffs: undefined };
    }

    const result = await syncPreview(app.repo, base, tree, includeDiff);
    this.storePreviewCache(name, result);
    return result;
  }

  private storePreviewCache(name: string, entry: TaskSyncPreview) {
    this.previewCache.delete(name);
    this.previewCache.set(name, entry);
    while (this.previewCache.size > MAX_PREVIEW_CACHE) {
      const oldest = this.previewCache.keys().next().value;
      if (oldest !== undefined) this.previewCache.delete(oldest);
      else break;
    }
  }

  // Queue behind any sync still finishing after a dropped HTTP connection.
  // Recovery must not depend on reading the live manuscript again.
  baseline(name: string) {
    return this.app.exclusive(() => ({ base: this.syncBaseOf(name).base }));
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

    // A branch at the base has the same commit as a detached checkout.
    // update-ref --no-deref would silently detach it even with an old OID.
    const worktree = new Repo(task.worktree);
    const baseRef = `${REFS}${name}/base`, acceptedRef = `${REFS}${name}/accepted`;
    const checkRefs = () => Promise.all([
      worktree.assertDirectRefAsync("HEAD"),
      app.repo.assertDirectRefAsync(baseRef),
      app.repo.assertDirectRefAsync(acceptedRef),
    ]);
    await checkRefs();
    // A fresh task has a database accepted revision but no accepted ref.
    // Compare against the actual refs on both publication and rollback.
    const refs = await app.repo.textAsync(["for-each-ref", "--format=%(refname) %(objectname)", baseRef, acceptedRef]);
    const original = new Map(refs.split("\n").filter(Boolean).map(line => line.split(" ") as [string, string]));

    const project = app.projectOf(task);
    const include = [project.source_dir, ...task.scope.paths];
    const target = await app.repo.snapshotAsync(include, GENERATED, "fresh");
    const changed = await app.repo.changedFilesAsync(base, target);
    if (!changed.length) {
      await worktree.snapshotEntriesAsync();
      this.previewCache.delete(name);
      return { status: "up_to_date", base, target, files: [] };
    }

    // Pre-flight check: fail fast before any worktree or ref mutation if the
    // worktree's Git index is currently locked by another process.
    const looseHead = process.platform !== "win32" &&
      await worktree.textAsync(["config", "--default", "files", "--get", "extensions.refStorage"]) === "files"
      ? path.resolve(task.worktree, await worktree.textAsync(["rev-parse", "--git-path", "HEAD"])) : null;
    const indexPath = path.resolve(task.worktree, await worktree.textAsync(["rev-parse", "--git-path", "index"]));
    if (fs.existsSync(indexPath + ".lock")) {
      throw new Error("The task worktree index is locked. Wait for the other Git operation to finish and retry.");
    }

    const headBefore = await worktree.revAsync("HEAD");
    if (headBefore !== app.tasks.checkoutBase(task)) throw new Error(HEAD_MOVED);
    const index = new SyncIndex(worktree, indexPath);
    const { tree: indexBefore, paths: indexPaths, skipped } = await index.snapshot();
    const config = (key: string) => worktree.textAsync(["config", "--bool", key], { check: false });
    const symlinks = await config("core.symlinks");
    const fileMode = await config("core.filemode") !== "false";
    // Delivery advances the manuscript baseline without moving task HEAD.
    // Replay the index delta against HEAD, including paths changed only by
    // that delivery, so unstaged delivered hunks don't become staged reverts.
    const stagedChanged = await worktree.changedFilesAsync(headBefore, indexBefore);
    const changedSet = new Set(changed);
    const indexChanges = headBefore === base
      ? changedSet : new Set(await worktree.changedFilesAsync(headBefore, target));
    // A delivered deletion may already be in base while HEAD and the index
    // still supply the missing file's checkout rules.
    const isAttribute = (file: string) => path.posix.basename(file) === ".gitattributes";
    const attributesMayChange = changed.some(isAttribute) || [...indexChanges].some(isAttribute);
    const stagedOverlap = stagedChanged.filter(file => indexChanges.has(file));

    // Capture the actual entries before snapshotting. Even an edit with the
    // same Git-normalized bytes must be rechecked immediately before replacement.
    const writes = changed.map(file => ({
      file, before: inspectPath(task.worktree, file).before,
    }));
    const worktreeBefore = await app.tasks.snapshotAsync(task);

    const [
      baseBlobs, targetBlobs, acceptedBlobs, wtBlobs, stagedBlobs,
      baseEntries, targetEntries, acceptedEntries, wtEntries, stagedEntries,
    ] = await Promise.all([
      app.repo.blobsAsync(base, changed),
      app.repo.blobsAsync(target, [...changed, ...stagedOverlap]),
      app.repo.blobsAsync(task.accepted, changed),
      app.repo.blobsAsync(worktreeBefore, changed),
      worktree.blobsAsync(indexBefore, stagedOverlap),
      treeEntriesAsync(app.repo, base, changed),
      treeEntriesAsync(app.repo, target),
      treeEntriesAsync(app.repo, task.accepted),
      treeEntriesAsync(app.repo, worktreeBefore, attributesMayChange ? undefined : changed),
      treeEntriesAsync(worktree, indexBefore, stagedChanged),
    ]);

    const conflicts = new Set<string>();
    const wtMerged = new Map<string, TreeEntry | null>();
    const accMerged: Overlay = new Map();
    const stagedMerged: Overlay = new Map();

    for (const { file, before } of writes) {
      // Ignored and out-of-scope files can exist on disk without appearing
      // in the task snapshot. Never overwrite or delete those local copies.
      if ((before.kind === "file" || before.kind === "symlink") && !wtEntries.has(file)) {
        conflicts.add(file);
        continue;
      }
      // Gitlinks refer to commits, not file bytes. Never merge or check
      // them out as regular files when a manuscript change overlaps one.
      if ([baseEntries, targetEntries, acceptedEntries, wtEntries, stagedEntries].some(tree => tree.get(file)?.mode === "160000")) {
        conflicts.add(file);
        continue;
      }
      const [mergedWt, wtConflict] = await mergeEntryAsync(
        wtBlobs[file], wtEntries.get(file)?.mode ?? null,
        baseBlobs[file], baseEntries.get(file)?.mode ?? null,
        targetBlobs[file], targetEntries.get(file)?.mode ?? null,
      );
      const [mergedAcc, accConflict] = await mergeEntryAsync(
        acceptedBlobs[file], acceptedEntries.get(file)?.mode ?? null,
        baseBlobs[file], baseEntries.get(file)?.mode ?? null,
        targetBlobs[file], targetEntries.get(file)?.mode ?? null,
      );
      if (wtConflict || accConflict) {
        conflicts.add(file);
      } else {
        wtMerged.set(file, mergedWt);
        accMerged.set(file, mergedAcc);
      }
    }

    const [headBlobs, headEntries] = headBefore === base ? [baseBlobs, baseEntries] : await Promise.all([
      worktree.blobsAsync(headBefore, stagedOverlap),
      treeEntriesAsync(worktree, headBefore, stagedOverlap),
    ]);
    for (const file of stagedOverlap) {
      if ([headEntries, stagedEntries, targetEntries].some(tree => tree.get(file)?.mode === "160000")) {
        conflicts.add(file);
        continue;
      }
      const [merged, conflict] = await mergeEntryAsync(
        stagedBlobs[file], stagedEntries.get(file)?.mode ?? null,
        headBlobs[file], headEntries.get(file)?.mode ?? null,
        targetBlobs[file], targetEntries.get(file)?.mode ?? null,
      );
      if (conflict) conflicts.add(file);
      else stagedMerged.set(file, merged);
    }

    if (conflicts.size) {
      return { status: "conflict", base, target, files: changed, conflicts: [...conflicts] };
    }

    // Rebase task.accepted onto target using `base` (which already accounts for
    // the task's own last delivery) so diff(newBase, newAccepted) contains ONLY
    // this task's own undelivered accepted edits, preserving exact file modes.
    const rebase = (ownFiles: string[], previous: Map<string, StoredEntry>, merged: Overlay) => {
      const overlay: Overlay = new Map();
      for (const file of ownFiles) {
        // Reuse the exact object for unchanged paths, including gitlinks
        // whose commits need not exist in the superproject.
        overlay.set(file, merged.has(file) ? merged.get(file)! : previous.get(file) ?? null);
      }
      return overlay;
    };
    const ownFiles = await app.repo.changedFilesAsync(base, task.accepted);
    const acceptedOverlay = rebase(ownFiles, acceptedEntries, accMerged);
    const indexOverlay = rebase(stagedChanged, stagedEntries, stagedMerged);
    for (const [overlay, incoming] of [[acceptedOverlay, changedSet], [indexOverlay, indexChanges]] as const) {
      if (!overlay.size) continue;
      const collisions = pathConflicts(targetEntries, overlay, incoming);
      if (collisions.length) return { status: "conflict", base, target, files: changed, conflicts: collisions };
    }
    const newAccepted = acceptedOverlay.size
      ? await app.repo.commitTreeAsync(await treeWithEntriesAsync(app.repo, target, acceptedOverlay), target, "Papilot: sync manuscript")
      : target;
    const newIndexTree = indexOverlay.size ? await treeWithEntriesAsync(worktree, target, indexOverlay) : target;

    // An intentionally absent path lives only in the index. Keep deletions
    // in the plan so a replacement directory can use the old path.
    const keepAbsent = new Set<string>();
    const additions = writes.filter(({ file, before }) =>
      before.kind === "missing" && !baseEntries.has(file) && !skipped.has(file) && wtMerged.get(file),
    ).map(({ file }) => file);
    if (additions.length && await config("core.sparseCheckout") === "true") {
      // check-rules reads stdin by default and prints only included paths.
      const matches = await worktree.runAsync(["sparse-checkout", "check-rules", "-z"], { input: additions.join("\0") + "\0" });
      const included = new Set(matches.toString().split("\0"));
      for (const file of additions) if (!included.has(file)) keepAbsent.add(file);
    }
    const diskWrites = writes.filter(({ file, before }) => {
      if (keepAbsent.has(file)) return false;
      const indexed = skipped.get(file);
      if (before.kind !== "missing" || !indexed) return true;
      const captured = wtEntries.get(file);
      if (captured?.mode !== indexed.mode || captured.oid !== indexed.oid) taskChanged();
      if (!wtMerged.get(file)) return true;
      keepAbsent.add(file);
      return false;
    });
    // The task snapshot scopes untracked files to the source folder, but
    // inherited attributes can also affect working copies elsewhere. Include
    // staged deletions explicitly, even when ignore rules hide them from Git.
    const paths = new Set([...wtEntries.keys(), ...changed]);
    if (attributesMayChange) {
      for (const file of await worktree.untrackedFilesAsync()) paths.add(file);
      for (const file of stagedChanged) if (!stagedEntries.has(file)) paths.add(file);
    }
    // hash-object and cat-file do not reliably consult the real index for
    // missing attributes. Resolve the original rules even for text-only edits.
    const current = await checkoutAttributeTree(worktree, indexBefore, paths, new Map());
    for (const write of diskWrites) {
      const was = wtBlobs[write.file];
      const wasMode = wtEntries.get(write.file)?.mode ?? null;
      const next = wtMerged.get(write.file)!;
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
      // When the blob doesn't contain the literal disk bytes, cleaning
      // proves snapshot consistency but not that Git captured every edit.
      // Check the reverse conversion under the original rules, even for
      // mode changes and deletions that have no new content to check out.
      if (!same(write.before.data, was)) {
        const oid = await worktree.cleanOidAsync(write.file, write.before.data, current);
        if (oid !== wtEntries.get(write.file)?.oid) taskChanged();
        const original = await worktree.checkoutBlobAsync(write.file, oid, current);
        if (!original.equals(write.before.data)) conflicts.add(write.file);
      }
    }
    if (conflicts.size) return { status: "conflict", base, target, files: changed, conflicts: [...conflicts] };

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

    // Overlay only actual disk writes. Missing files fall back to the
    // final index, including when delivery advanced the baseline alone.
    const attributes = new Map(diskWrites.filter(({ file }) => isAttribute(file))
      .map(({ file }) => [file, wtMerged.get(file)?.data ?? null]));
    const attributeTree = await checkoutAttributeTree(worktree, newIndexTree, paths, attributes);
    const planned: FileChange[] = [];
    for (const write of diskWrites) {
      const next = wtMerged.get(write.file)!;
      let desired: DiskEntry;
      if (!next) {
        desired = { kind: "missing" };
      } else if (next.mode === "120000") {
        desired = { kind: "symlink", target: next.data.toString("utf8") };
      } else {
        // Git owns checkout conversions. Keep its output in memory so
        // SyncFiles still controls path checks, permissions and rollback.
        const oid = same(next.data, targetBlobs[write.file])
          ? targetEntries.get(write.file)!.oid : await worktree.hashObjectAsync(next.data);
        const finalBytes = await worktree.checkoutBlobAsync(write.file, oid, attributeTree);
        // Git tracks only executability. Preserve local access bits on replacement
        // and let the OS apply the process umask when creating a file.
        let mode = write.before.kind === "file" ? write.before.mode : 0o666;
        if (fileMode && process.platform !== "win32" && wtEntries.get(write.file)?.mode !== next.mode) {
          mode = next.mode === "100755" ? mode | ((mode & 0o444) >> 2) : mode & ~0o111;
        }
        desired = { kind: "file", data: finalBytes, mode };
      }
      planned.push({ ...write, desired });
    }

    const refresh = new Map<string, StoredEntry>();
    if (attributesMayChange) {
      // The Git delta omits unchanged blobs. Convert the receiver's own
      // snapshot (including staged and unstaged edits) without changing the
      // accepted or indexed contents, or materializing sparse paths.
      const indexedEntries = newIndexTree === target ? targetEntries : await treeEntriesAsync(worktree, newIndexTree);
      const candidates = [...paths].filter(file => !changedSet.has(file) && (wtEntries.get(file)?.mode.startsWith("100") ?? true));
      for (const file of await worktree.changedCheckoutPathsAsync(candidates, attributeTree, current)) {
        const captured = wtEntries.get(file);
        const { before } = inspectPath(task.worktree, file);
        if (!captured && before.kind !== "file") continue;
        if (before.kind === "missing" && skipped.has(file)) continue;
        if (before.kind !== "file") taskChanged();
        // Store the canonical blob for out-of-scope files without adding
        // them to either the task snapshot or the real index.
        const oid = await worktree.cleanOidAsync(file, before.data, current);
        if (captured && captured.oid !== oid) taskChanged();
        const data = await worktree.checkoutBlobAsync(file, oid, attributeTree);
        if (data.equals(before.data)) continue;
        // A clean filter may discard a local edit even though the new
        // checkout round-trips. Refuse to overwrite such a working copy.
        const original = await worktree.checkoutBlobAsync(file, oid, current);
        if (!original.equals(before.data)) return { status: "conflict", base, target, files: changed, conflicts: [file] };
        const indexed = indexedEntries.get(file);
        if (indexed) refresh.set(file, indexed);
        planned.push({ file, before, desired: { kind: "file", data, mode: before.mode } });
      }
    }

    const linkPolicy = symlinks === "false" ? "text" : process.platform === "win32" && !symlinks ? "auto" : "native";
    const files = new SyncFiles(task.worktree, planned, linkPolicy);
    const preview = await syncPreview(app.repo, base, target, true);
    await index.prepare(indexBefore, newIndexTree, keepAbsent, refresh);
    const revisions = [...new Set([newIndexTree, target, newAccepted])];
    const links = new Map(await Promise.all(revisions.map(async rev => [rev, await revisionLinks(app.repo, rev)] as const)));
    const published = [...new Set([target, newAccepted])].map(rev => links.get(rev)!);
    const unsafe = files.conflicts(indexPaths, links.get(newIndexTree)!, published, project.source_dir);
    if (unsafe.length) return { status: "conflict", base, target, files: changed, conflicts: unsafe };
    const changes = [
      { ref: baseRef, expected: original.get(baseRef), value: target },
      { ref: acceptedRef, expected: original.get(acceptedRef), value: newAccepted },
    ];
    await checkRefs();
    index.check();

    let headUpdated = false, refsUpdated = false;
    try {
      const worktreeUpdated = files.apply();
      await worktree.updateDirectRefsAsync([{ ref: "HEAD", expected: headBefore, value: target }], looseHead);
      headUpdated = true;

      await app.repo.updateDirectRefsAsync(changes);
      refsUpdated = true;

      // Publish only after ref updates, comparing under Git's lock. No await
      // separates this swap from committing the database transaction.
      for (const file of keepAbsent) {
        const { before, alias, blocked } = inspectPath(task.worktree, file);
        if (before.kind !== "missing" || alias || blocked) taskChanged();
      }
      index.install();
      app.store.transaction(() => {
        app.store.execute(
          "UPDATE tasks SET worktreeBase=?,base=?,accepted=?,scope=? WHERE name=?",
          target,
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
      try { index.rollback(); } catch (failure) { failures.push(`index (${failure})`); }
      if (refsUpdated) {
        try {
          await app.repo.updateDirectRefsAsync(changes.map(({ ref, expected, value }) => ({ ref, expected: value, value: expected })));
        } catch (failure) { failures.push(`task refs (${failure})`); }
      }
      if (headUpdated) {
        try { await worktree.updateDirectRefsAsync([{ ref: "HEAD", expected: target, value: headBefore }], looseHead); }
        catch (failure) { failures.push(`HEAD (${failure})`); }
      }
      files.rollback(failures);
      if (failures.length) throw new Error(`${error}. Manual recovery needed for ${failures.join(", ")}`, { cause: error });
      throw error;
    }
  }
}
