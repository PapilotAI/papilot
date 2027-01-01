import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { cleanPath, type Repo } from "./git.ts";
import { containedLink, pathKeyFor, type LinkGraph } from "./symlinks.ts";
import { same } from "./files.ts";

export type DiskEntry =
  | { kind: "missing" }
  | { kind: "directory"; mode: number }
  | { kind: "symlink"; target: string }
  | { kind: "file"; data: Buffer; mode: number };

type Entry = DiskEntry & { stamp?: string };
export interface FileChange {
  file: string;
  before: Entry;
  desired: DiskEntry;
}

export function taskChanged(): never {
  throw new Error("The task changed while syncing manuscript updates. Retry once edits pause.");
}

// Never traverse an old leaf (especially a symlink) when planning its replacement
// with a directory. lstat on the requested spelling distinguishes a real alias
// from two independent names on a case-sensitive volume.
export function inspectPath(root: string, file: string): { before: Entry; alias?: string; blocked?: string } {
  if (!file || cleanPath(file) !== file) throw new Error("Invalid path: " + file);
  const parts = file.split("/");
  let dir = root;
  for (const [i, name] of parts.entries()) {
    const full = path.join(dir, name);
    const st = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!st) return { before: { kind: "missing" } };
    const names = fs.readdirSync(dir);
    if (!names.includes(name)) {
      const actual = names.find(n => n.normalize().toLowerCase() === name.normalize().toLowerCase());
      if (!actual) taskChanged();
      return { before: { kind: "missing" }, alias: [...parts.slice(0, i), actual].join("/") };
    }
    if (i < parts.length - 1) {
      if (!st.isDirectory()) return { before: { kind: "missing" }, blocked: parts.slice(0, i + 1).join("/") };
      dir = full;
      continue;
    }
    const identity = `${st.dev}:${st.ino}`;
    if (st.isDirectory()) return { before: { kind: "directory", mode: st.mode & 0o7777, stamp: identity } };
    const stamp = `${identity}:${st.ctimeMs}:${st.mtimeMs}`;
    if (st.isSymbolicLink()) return { before: { kind: "symlink", target: fs.readlinkSync(full), stamp } };
    if (st.isFile()) return { before: { kind: "file", data: fs.readFileSync(full), mode: st.mode & 0o7777, stamp } };
    taskChanged();
  }
  return taskChanged();
}

// A scoped snapshot omits untracked and ignored attribute files. Recreate
// Git's lookup for every affected directory, falling back to the destination
// index for absent files. Git still reads info/attributes and global rules
// itself, at their normal precedence, when using GIT_ATTR_SOURCE.
export async function checkoutAttributeTree(repo: Repo, index: string, paths: Iterable<string>, changes: Map<string, Buffer | null>, removeFromIndex = false) {
  const attributes = new Set<string>([".gitattributes"]);
  for (const file of paths) {
    for (const dir of parents(file)) attributes.add(dir + "/.gitattributes");
  }
  // A removed worktree file still supplies rules from the index. Only
  // suppress those rules when planning a matching index deletion too.
  const overlay = Object.fromEntries([...changes].filter(([, data]) => data !== null || removeFromIndex));
  for (const file of attributes) {
    if (changes.has(file)) continue;
    const { before } = inspectPath(repo.root, file);
    if (before.kind === "file") overlay[file] = before.data;
  }
  const source = Object.keys(overlay).length ? await repo.treeWithAsync(index, overlay) : index;
  return { source, index };
}

function equal(a: Entry, b: Entry) {
  if (a.kind !== b.kind || (b.stamp && a.stamp !== b.stamp)) return false;
  if (a.kind === "directory" && b.kind === "directory") return a.mode === b.mode;
  if (a.kind === "symlink" && b.kind === "symlink") return a.target === b.target;
  if (a.kind === "file" && b.kind === "file") return a.mode === b.mode && same(a.data, b.data);
  return true;
}

function linkText(target: string, before: Entry): DiskEntry {
  const mode = before.kind === "file" ? before.mode & ~0o111 : 0o666;
  return { kind: "file", data: Buffer.from(target), mode };
}

function parents(file: string) {
  const parts = file.split("/");
  return parts.slice(1).map((_, i) => parts.slice(0, i + 1).join("/"));
}

export class SyncFiles {
  private undo: Array<{ file: string; restore: () => void }> = [];
  private removeDirs = new Map<string, Entry>();
  constructor(private root: string, private changes: FileChange[], private links: "native" | "text" | "auto" = "native") {}

  conflicts(indexPaths: string[], indexLinks: Map<string, string>, publishedLinks: Map<string, string>[], sourceDir: string) {
    const deletes = new Set(this.changes.filter(c => c.desired.kind === "missing").map(c => c.file));
    const oldDirs = new Set([...deletes].flatMap(parents));
    const keyOf = pathKeyFor(this.root, ".git");
    const indexed = new Set(indexPaths.filter(file => !deletes.has(file)).map(keyOf));
    const indexedDirs = new Set<string>();
    for (const file of indexed) for (const parent of parents(file)) indexedDirs.add(parent);
    // A directory may disappear only when every child is part of this change.
    const removable = (file: string): boolean => {
      if (deletes.has(file)) return true;
      if (!oldDirs.has(file)) return false;
      const { before } = inspectPath(this.root, file);
      if (before.kind !== "directory") return false;
      if (!fs.readdirSync(path.join(this.root, file)).every(name => removable(file + "/" + name))) return false;
      this.removeDirs.set(file, before);
      return true;
    };
    const conflicts: string[] = [];
    for (const { file, desired, before } of this.changes) {
      if (desired.kind === "missing") continue;
      const { alias, blocked } = inspectPath(this.root, file);
      if ((alias && !removable(alias)) || (blocked && !deletes.has(blocked))
        || (before.kind === "directory" && !removable(file))
        || indexedDirs.has(keyOf(file)) || parents(keyOf(file)).some(parent => indexed.has(parent)))
        conflicts.push(file);
    }
    if (conflicts.length) return conflicts;

    // A staged edit can hide a dangerous link in either published revision.
    // Resolve each complete graph independently, including untouched links.
    const graphOf = (links: Map<string, string>): LinkGraph =>
      new Map([...links].map(([file, target]) => [keyOf(file), { file, target }]));
    const staged = graphOf(indexLinks), working: LinkGraph = new Map();
    const scan = (dir: string) => {
      for (const entry of fs.readdirSync(path.join(this.root, dir), { withFileTypes: true })) {
        if (!dir && entry.name === ".git") continue;
        const file = dir ? dir + "/" + entry.name : entry.name;
        const key = keyOf(file);
        if (entry.isDirectory()) scan(file);
        else if (entry.isSymbolicLink()) working.set(key, { file, target: fs.readlinkSync(path.join(this.root, file)) });
        else if (entry.isFile() && this.links !== "native" && staged.has(key))
          working.set(key, { file, target: fs.readFileSync(path.join(this.root, file), "utf8") });
      }
    };
    scan("");
    for (const file of deletes) working.delete(keyOf(file));
    for (const { file, desired } of this.changes) {
      if (desired.kind === "symlink") working.set(keyOf(file), { file, target: desired.target });
      else if (desired.kind !== "missing") working.delete(keyOf(file));
    }
    const published = publishedLinks.map(links => links === indexLinks ? staged : graphOf(links));
    for (const graph of new Set([staged, working, ...published])) {
      const boundary = published.includes(graph) ? sourceDir : "";
      for (const { file, target } of graph.values()) {
        if (!containedLink(file, target, graph, keyOf, boundary)) conflicts.push(file);
      }
    }
    return [...new Set(conflicts)].sort();
  }

  private check(file: string, expected: Entry) {
    const { before, alias, blocked } = inspectPath(this.root, file);
    if (alias || blocked || !equal(before, expected)) taskChanged();
  }

  private replace(file: string, before: Entry, desired: DiskEntry, restoring = false): DiskEntry {
    const full = path.join(this.root, file);
    if (desired.kind === "missing") {
      this.check(file, before);
      if (before.kind === "directory") fs.rmdirSync(full);
      else fs.unlinkSync(full);
    } else if (desired.kind === "directory") {
      this.check(file, before);
      fs.mkdirSync(full, { mode: desired.mode });
      // The umask applies to new directories, but rollback must restore
      // the exact access bits captured in the journal before removal.
      if (restoring) fs.chmodSync(full, desired.mode);
      else desired = { ...desired, mode: fs.lstatSync(full).mode & 0o7777 };
    } else {
      this.check(file, before);
      const temp = path.join(path.dirname(full), ".papilot-sync-" + randomUUID());
      try {
        if (desired.kind === "symlink") {
          try { fs.symlinkSync(desired.target, temp); }
          catch (error) {
            // A denied rename must never enter the unprivileged creation path.
            if (restoring || this.links !== "auto" || before.kind === "symlink" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
            desired = linkText(desired.target, before);
          }
        }
        if (desired.kind === "file") {
          fs.writeFileSync(temp, desired.data, { flag: "wx", flush: true, mode: desired.mode });
          // Replacements and rollback need the exact previous access bits.
          // For new paths verify against the mode actually granted by the OS.
          if (restoring || before.kind === "file") fs.chmodSync(temp, desired.mode);
          else desired = { ...desired, mode: fs.statSync(temp).mode & 0o7777 };
        }
        this.check(file, before);
        fs.renameSync(temp, full);
      } finally {
        fs.rmSync(temp, { force: true });
      }
    }
    return desired;
  }

  private mutate(file: string, before: Entry, desired: DiskEntry) {
    desired = this.replace(file, before, desired);
    const written = inspectPath(this.root, file).before;
    if (!equal(written, desired)) throw new Error(`Manual recovery needed for ${file}. It changed immediately after sync wrote it.`);
    this.undo.push({ file, restore: () => this.replace(file, written, before, true) });
  }

  apply() {
    for (const { file, before, desired } of this.changes) {
      if (desired.kind === "missing" && before.kind !== "missing" && before.kind !== "directory")
        this.mutate(file, before, desired);
    }
    // Children were inserted before parents. Reverse replay restores all
    // removed directories and prunes only directories we created ourselves.
    for (const [file, before] of this.removeDirs) this.mutate(file, before, { kind: "missing" });
    for (const { file, before, desired: entry } of this.changes) {
      // Validate the Git link graph even when this checkout stores link text.
      const desired = entry.kind === "symlink" && this.links === "text" ? linkText(entry.target, before) : entry;
      if (desired.kind === "missing" || equal(before, desired)) continue;
      for (const parent of parents(file)) {
        const { before: dir, alias, blocked } = inspectPath(this.root, parent);
        if (alias || blocked) taskChanged();
        if (dir.kind === "missing") this.mutate(parent, dir, { kind: "directory", mode: 0o755 });
        else if (dir.kind !== "directory") taskChanged();
      }
      this.mutate(file, before.kind === "directory" ? { kind: "missing" } : before, desired);
    }
    return this.undo.length > 0;
  }

  rollback(errors: string[]) {
    for (const { file, restore } of this.undo.reverse()) {
      try { restore(); } catch (error) { errors.push(`${file} (${error})`); }
    }
  }
}
