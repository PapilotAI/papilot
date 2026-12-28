import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { App } from "../server.ts";
import { REFS, Repo, cleanPath, merge3Async, within } from "./git.ts";
import { atomicWrite, same } from "./files.ts";
import { sameText, withEolOf } from "./eol.ts";
import { safePath } from "./review.ts";
import { GENERATED, revisionReaderAsync } from "./tasks.ts";
import { buildOutline, resolveSections, selectedRanges } from "./outline.ts";

export interface TaskSyncResult {
  status: "synced" | "up_to_date" | "conflict";
  base: string;
  target: string;
  files: string[];
  conflicts?: string[];
  worktreeUpdated?: boolean;
}

export interface TaskSyncPreview {
  ahead: boolean;
  base: string;
  files: string[];
  added: number;
  removed: number;
  diffs?: Record<string, { added: number; removed: number; diff?: string }>;
}

type DiskEntry =
  | { kind: "missing" }
  | { kind: "symlink"; target: string }
  | { kind: "file"; data: Buffer; mode: number };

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
const MAX_FILE_DIFF_CHARS = 12_000;
const MAX_TOTAL_DIFF_CHARS = 36_000;

function hasExactCaseOnDisk(root: string, relPath: string): boolean {
  const parts = relPath.split("/").filter(Boolean);
  let cur = root;
  for (const part of parts) {
    let entries: string[];
    try {
      entries = fs.readdirSync(cur);
    } catch {
      return false;
    }
    if (!entries.includes(part)) return false;
    cur = path.join(cur, part);
  }
  return true;
}

function readDiskEntry(root: string, relPath: string, fullPath: string): DiskEntry {
  if (!hasExactCaseOnDisk(root, relPath)) return { kind: "missing" };
  let st: fs.Stats;
  try {
    st = fs.lstatSync(fullPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    throw error;
  }
  if (st.isSymbolicLink()) {
    return { kind: "symlink", target: fs.readlinkSync(fullPath) };
  }
  if (!st.isFile()) return { kind: "missing" };
  return { kind: "file", data: fs.readFileSync(fullPath), mode: st.mode & 0o777 };
}

function sameDiskEntry(a: DiskEntry, b: DiskEntry): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "missing") return true;
  if (a.kind === "symlink" && b.kind === "symlink") return a.target === b.target;
  if (a.kind === "file" && b.kind === "file") return a.mode === b.mode && same(a.data, b.data);
  return false;
}

function hasCaseInsensitiveConflictOnDisk(
  root: string,
  relPath: string,
  plannedDeletes: ReadonlySet<string>,
): boolean {
  const parts = relPath.split("/").filter(Boolean);
  let cur = root;
  let relCur = "";
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const partLower = part.toLowerCase();
    let entries: string[];
    try {
      entries = fs.readdirSync(cur);
    } catch {
      return false;
    }
    if (entries.includes(part)) {
      cur = path.join(cur, part);
      relCur = relCur ? `${relCur}/${part}` : part;
      continue;
    }
    const variant = entries.find((entry) => entry.toLowerCase() === partLower);
    if (!variant) return false;
    const variantRel = relCur ? `${relCur}/${variant}` : variant;
    const isLeaf = i === parts.length - 1;
    if (isLeaf) {
      // Safe only when the case-variant file is explicitly scheduled for deletion in this sync.
      return !plannedDeletes.has(variantRel);
    }
    // Intermediate directory differs only by case: check whether a leaf underneath it exists and is not being deleted.
    cur = path.join(cur, variant);
    relCur = variantRel;
  }
  return false;
}

function realpathWithinRoot(realRoot: string, candidate: string): boolean {
  if (candidate !== realRoot && !candidate.startsWith(realRoot + path.sep)) return false;
  // Walk up to the deepest existing path so any existing symlink along the
  // target or its ancestors is resolved with realpathSync (preventing relative
  // escapes through an existing external symlink inside the repo).
  let probe = candidate;
  const tail: string[] = [];
  while (true) {
    try {
      const real = fs.realpathSync(probe);
      const finalPath = tail.length ? path.resolve(real, ...tail.reverse()) : real;
      return finalPath === realRoot || finalPath.startsWith(realRoot + path.sep);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return false;
      const parent = path.dirname(probe);
      if (parent === probe) return false;
      tail.push(path.basename(probe));
      probe = parent;
    }
  }
}

function isSymlinkInsideRoot(root: string, relPath: string, linkTarget: string): boolean {
  if (!linkTarget || path.isAbsolute(linkTarget)) return false;
  const realRoot = fs.realpathSync(root);
  const linkDir = path.resolve(realRoot, path.dirname(relPath));
  if (!realpathWithinRoot(realRoot, linkDir)) return false;
  const resolved = path.resolve(linkDir, linkTarget);
  if (resolved !== realRoot && !resolved.startsWith(realRoot + path.sep)) return false;
  // Also walk every prefix of linkTarget starting from linkDir so an
  // intermediate symlink (e.g. `ext-link/../back`) cannot traverse outside root.
  let cur = linkDir;
  for (const segment of linkTarget.split(/[\\/]+/).filter(Boolean)) {
    cur = path.resolve(cur, segment);
    if (!realpathWithinRoot(realRoot, cur)) return false;
  }
  return realpathWithinRoot(realRoot, resolved);
}

function writeDiskEntry(fullPath: string, entry: DiskEntry) {
  if (entry.kind === "missing") {
    fs.rmSync(fullPath, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  if (entry.kind === "symlink") {
    // Replace existing entries atomically via a sibling temp symlink so a
    // failed symlink creation never deletes the original link on disk.
    const tmp = `${fullPath}.papilot-link-${process.pid}-${Math.random().toString(16).slice(2)}`;
    try {
      fs.symlinkSync(entry.target, tmp);
      fs.renameSync(tmp, fullPath);
    } catch (error) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
        fs.rmSync(fullPath, { force: true });
        atomicWrite(fullPath, entry.target, 0o644);
      } else {
        throw error;
      }
    }
    return;
  }
  // Remove an existing symlink before replacing with a regular file so atomicWrite
  // never touches an unexpected link target.
  try {
    if (fs.lstatSync(fullPath).isSymbolicLink()) fs.rmSync(fullPath, { force: true });
  } catch { /* absent */ }
  atomicWrite(fullPath, entry.data, entry.mode);
}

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

function splitUnifiedDiffByFile(rawDiff: string): Map<string, string> {
  const byFile = new Map<string, string>();
  for (const chunk of rawDiff.split(/^diff --git /m)) {
    if (!chunk.trim()) continue;
    const nl = chunk.indexOf("\n");
    if (nl < 0) continue;
    const body = chunk.slice(nl + 1);
    let filePath = "";
    for (const line of body.split("\n")) {
      if (line.startsWith("+++ b/")) { filePath = line.slice(6); break; }
      if (line.startsWith("--- a/") && !filePath) filePath = line.slice(6);
    }
    if (!filePath) {
      const m = /^a\/(.+) b\/(.+)$/.exec(chunk.slice(0, nl));
      if (m) filePath = m[2];
    }
    if (!filePath) continue;
    const hunkStart = body.indexOf("@@ ");
    byFile.set(filePath, hunkStart >= 0 ? body.slice(hunkStart) : body);
  }
  return byFile;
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
  private async manuscriptTreeAsync(include: string[]): Promise<string> {
    const repo = this.app.repo;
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

  private async previewFingerprint(base: string, include: string[]): Promise<string> {
    const repo = this.app.repo;
    const [head, statusBuf] = await Promise.all([
      repo.textAsync(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).catch(() => ""),
      repo.runAsync(["status", "--porcelain=v1", "-uall", "-z"]).catch(() => Buffer.alloc(0)),
    ]);
    const status = statusBuf.toString("utf8");
    const parts: string[] = [];
    for (const entry of status.split("\0")) {
      if (!entry || entry.length < 4) continue;
      const xy = entry.slice(0, 2);
      const file = entry.slice(3);
      if (!file || GENERATED.some((s) => file.endsWith(s))) continue;
      if (xy === "??" && !within(file, include)) continue;
      try {
        const st = fs.lstatSync(path.join(repo.root, file));
        const link = st.isSymbolicLink() ? fs.readlinkSync(path.join(repo.root, file)) : "";
        parts.push(`${xy}:${file}:${st.mode}:${st.size}:${Math.trunc(st.mtimeMs)}:${link}`);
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
    const fp = await this.previewFingerprint(base, include);
    const cached = this.previewCache.get(name);
    if (cached && cached.fingerprint === fp && (!includeDiff || cached.hasDiff)) {
      return includeDiff ? cached.preview : { ...cached.preview, diffs: undefined };
    }

    const tree = await this.manuscriptTreeAsync(include);
    const numstatRaw = await app.repo.textAsync([
      "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--numstat", base, tree, "--",
    ]).catch(() => "");

    const stats: { path: string; added: number; removed: number }[] = [];
    for (const line of numstatRaw.split("\n")) {
      if (!line) continue;
      const cols = line.split("\t");
      if (cols.length < 3) continue;
      const file = cols.slice(2).join("\t");
      const added = cols[0] === "-" ? 0 : Number(cols[0]) || 0;
      const removed = cols[1] === "-" ? 0 : Number(cols[1]) || 0;
      stats.push({ path: file, added, removed });
    }

    const files = stats.map((s) => s.path).sort();
    if (!files.length) {
      const empty: TaskSyncPreview = { ahead: false, base, files: [], added: 0, removed: 0 };
      this.storePreviewCache(name, { fingerprint: fp, preview: empty, hasDiff: true });
      return empty;
    }

    let added = 0;
    let removed = 0;
    for (const s of stats) {
      added += s.added;
      removed += s.removed;
    }

    let diffs: Record<string, { added: number; removed: number; diff?: string }> | undefined;
    if (includeDiff) {
      // Never include out-of-repo symlink details in previews.
      const targetModes = await treeModesAsync(app.repo, tree, files);
      const safeFiles = files.filter((file) => {
        if (targetModes[file] !== "120000") return true;
        try {
          const link = fs.readlinkSync(path.join(app.root, file));
          return isSymlinkInsideRoot(app.root, file, link);
        } catch {
          return false;
        }
      });
      const rawDiff = safeFiles.length
        ? await app.repo.textAsync([
            "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "-U2", base, tree, "--", ...safeFiles,
          ]).catch(() => "")
        : "";
      const byFile = splitUnifiedDiffByFile(rawDiff);
      diffs = {};
      let total = 0;
      for (const s of stats) {
        let patch = byFile.get(s.path);
        if (patch) {
          const cap = Math.min(MAX_FILE_DIFF_CHARS, Math.max(0, MAX_TOTAL_DIFF_CHARS - total));
          if (patch.length > cap) patch = cap > 0 ? patch.slice(0, cap) + "\n…" : "…";
          total += patch.length;
        }
        diffs[s.path] = { added: s.added, removed: s.removed, ...(patch ? { diff: patch } : {}) };
      }
    }

    const result: TaskSyncPreview = {
      ahead: true,
      base,
      files,
      added,
      removed,
      ...(diffs ? { diffs } : {}),
    };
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
    const indexBefore = await worktree.textAsync(["write-tree"]);
    const stagedChanged = indexBefore === headBefore
      ? []
      : await worktree.changedFilesAsync(headBefore, indexBefore);
    const stagedChangedSet = new Set(stagedChanged);
    const stagedOverlap = changed.filter((file) => stagedChangedSet.has(file));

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
      // Refuse incoming symlinks that point outside the worktree.
      if (targetModes[file] === "120000" && targetBlobs[file]) {
        const linkTarget = targetBlobs[file]!.toString("utf8");
        if (!isSymlinkInsideRoot(task.worktree, file, linkTarget)) {
          conflicts.push(file);
          continue;
        }
      }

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

    // Validate safe paths, inspect exact on-disk entries (case-aware and
    // symlink-safe), and detect any concurrent worktree edits before mutating.
    const writes = changed.map((file) => {
      // Allow safePath check even when the target is an existing symlink inside worktree.
      const resolved = safePathAllowSymlink(task.worktree, file);
      return {
        file,
        path: resolved,
        before: readDiskEntry(task.worktree, file, resolved),
        normalized: false,
      };
    });

    for (const write of writes) {
      const was = wtBlobs[write.file];
      const wasMode = wtModes[write.file];
      const next = wtMerged[write.file];
      if (write.before.kind === "missing") {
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

    if (writes.some((write) => !sameDiskEntry(readDiskEntry(task.worktree, write.file, write.path), write.before))) {
      throw new Error("The task changed while syncing manuscript updates. Retry once edits pause.");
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
        const posixMode = next.mode === "100755" ? 0o755 : 0o644;
        desired = { kind: "file", data: finalBytes, mode: posixMode };
      }
      return { ...write, desired };
    });

    // Guard against silently overwriting an independently created worktree file
    // that differs only by case on case-insensitive filesystems (e.g. macOS APFS).
    const plannedDeletes = new Set(
      planned.filter((item) => item.desired.kind === "missing" && item.before.kind !== "missing").map((item) => item.file),
    );
    const caseConflicts = planned
      .filter((item) => item.before.kind === "missing" && item.desired.kind !== "missing" && hasCaseInsensitiveConflictOnDisk(task.worktree, item.file, plannedDeletes))
      .map((item) => item.file);
    if (caseConflicts.length) {
      return { status: "conflict", base, target, files: changed, conflicts: caseConflicts };
    }

    // Re-check that nothing was staged into the worktree index while sync was computing.
    if ((await worktree.textAsync(["write-tree"])) !== indexBefore) {
      throw new Error("The task changed while syncing manuscript updates. Retry once edits pause.");
    }

    const baseRefBefore = task.base;
    const acceptedRefBefore = task.accepted;
    let indexUpdated = false;
    let headUpdated = false;
    let baseRefUpdated = false;
    let acceptedRefUpdated = false;
    let filesMutated = false;

    try {
      // 1. Update worktree index FIRST (fails cleanly before any file/HEAD/ref
      //    mutation if an index.lock races in).
      await worktree.runAsync(["read-tree", newIndexTree]);
      indexUpdated = true;

      // 2. Apply worktree filesystem changes in two phases: deletions FIRST,
      //    then writes/creates/modes. This preserves case-only renames on
      //    case-insensitive filesystems (e.g. macOS APFS `method.tex -> Method.tex`).
      let worktreeUpdated = false;
      for (const item of planned) {
        if (item.desired.kind === "missing" && item.before.kind !== "missing") {
          filesMutated = true;
          writeDiskEntry(item.path, { kind: "missing" });
          worktreeUpdated = true;
        }
      }
      for (const item of planned) {
        if (item.desired.kind !== "missing" && !sameDiskEntry(item.before, item.desired)) {
          filesMutated = true;
          writeDiskEntry(item.path, item.desired);
          worktreeUpdated = true;
        }
      }

      // 3. Advance worktree detached HEAD, task refs, and SQLite atomically.
      await worktree.runAsync(["update-ref", "--no-deref", "HEAD", target]);
      headUpdated = true;

      await app.repo.updateRefAsync(`${REFS}${name}/base`, target);
      baseRefUpdated = true;
      await app.repo.updateRefAsync(`${REFS}${name}/accepted`, newAccepted);
      acceptedRefUpdated = true;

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
      return { status: "synced", base, target, files: changed, worktreeUpdated };
    } catch (error) {
      // Roll back every mutated layer so a failed sync never leaves partial state.
      if (acceptedRefUpdated) {
        await app.repo.updateRefAsync(`${REFS}${name}/accepted`, acceptedRefBefore).catch(() => {});
      }
      if (baseRefUpdated) {
        await app.repo.updateRefAsync(`${REFS}${name}/base`, baseRefBefore).catch(() => {});
      }
      if (headUpdated) {
        await worktree.runAsync(["update-ref", "--no-deref", "HEAD", headBefore]).catch(() => {});
      }
      if (filesMutated) {
        // Delete newly created paths first (respecting case-only renames), then restore originals.
        for (const item of planned) {
          if (item.before.kind === "missing" && item.desired.kind !== "missing") {
            try { writeDiskEntry(item.path, { kind: "missing" }); } catch { /* best-effort rollback */ }
          }
        }
        for (const item of planned) {
          if (item.before.kind !== "missing") {
            try { writeDiskEntry(item.path, item.before); } catch { /* best-effort rollback */ }
          }
        }
      }
      if (indexUpdated) {
        await worktree.runAsync(["read-tree", indexBefore]).catch(() => {});
      }
      throw error;
    }
  }
}

function safePathAllowSymlink(root: string, file: string): string {
  cleanPath(file);
  // Check repository-relative path containment via parent directory realpath,
  // allowing the leaf itself to be a symlink (since Git tracks 120000 symlinks).
  const target = path.resolve(root, file);
  const realRoot = fs.realpathSync(root);
  let parent = path.dirname(target);
  while (!fs.existsSync(parent)) {
    const up = path.dirname(parent);
    if (up === parent) throw new Error("Invalid path: " + file);
    parent = up;
  }
  const resolvedParent = fs.realpathSync(parent);
  if (resolvedParent !== realRoot && !resolvedParent.startsWith(realRoot + path.sep)) {
    throw new Error("Refusing to write outside the working tree: " + file);
  }
  // Also run safePath's path cleanliness check for non-symlink paths.
  if (!fs.existsSync(target) || !fs.lstatSync(target).isSymbolicLink()) {
    return safePath(root, file);
  }
  return target;
}
