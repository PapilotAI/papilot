import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { cleanPath } from "./git.ts";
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
    const mode = st.mode & 0o777;
    const identity = `${st.dev}:${st.ino}`;
    if (st.isDirectory()) return { before: { kind: "directory", mode, stamp: identity } };
    const stamp = `${identity}:${st.ctimeMs}:${st.mtimeMs}`;
    if (st.isSymbolicLink()) return { before: { kind: "symlink", target: fs.readlinkSync(full), stamp } };
    if (st.isFile()) return { before: { kind: "file", data: fs.readFileSync(full), mode, stamp } };
    taskChanged();
  }
  return taskChanged();
}

function equal(a: Entry, b: Entry) {
  if (a.kind !== b.kind || (b.stamp && a.stamp !== b.stamp)) return false;
  if (a.kind === "symlink" && b.kind === "symlink") return a.target === b.target;
  if (a.kind === "file" && b.kind === "file") return a.mode === b.mode && same(a.data, b.data);
  return true;
}

type LinkGraph = Map<string, { file: string; target: string }>;

// Resolve components in kernel traversal order. A link substitutes its target
// at the current physical parent *before* any remaining ".." components.
function containedLink(file: string, target: string, graph: LinkGraph, keyOf: (file: string) => string): boolean {
  const parts = file.split("/").slice(0, -1);
  const split = (s: string) => s.split(process.platform === "win32" ? /[\\/]/ : "/");
  const relative = (s: string) => s && !s.includes("\0") && !path.isAbsolute(s) && !/^[a-z]:/i.test(s);
  if (!relative(target)) return false;
  const remaining = split(target).reverse();
  let links = 0;
  while (remaining.length) {
    const part = remaining.pop()!;
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.length) return false;
      parts.pop();
      continue;
    }
    const link = graph.get(keyOf([...parts, part].join("/")));
    if (!link) parts.push(part);
    else {
      if (++links > 40 || !relative(link.target)) return false;
      remaining.push(...split(link.target).reverse());
    }
  }
  return true;
}

function linkText(target: string): DiskEntry {
  return { kind: "file", data: Buffer.from(target), mode: process.platform === "win32" ? 0o666 : 0o644 };
}

function parents(file: string) {
  const parts = file.split("/");
  return parts.slice(1).map((_, i) => parts.slice(0, i + 1).join("/"));
}

export class SyncFiles {
  private undo: Array<{ file: string; restore: () => void }> = [];
  private removeDirs = new Map<string, Entry>();
  constructor(private root: string, private changes: FileChange[], private links: "native" | "text" | "auto" = "native") {}

  conflicts(indexPaths: string[] = [], indexLinks: Record<string, Buffer | null> = {}) {
    const deletes = new Set(this.changes.filter(c => c.desired.kind === "missing").map(c => c.file));
    const oldDirs = new Set([...deletes].flatMap(parents));
    const git = fs.lstatSync(path.join(this.root, ".git"));
    const variant = fs.lstatSync(path.join(this.root, ".GIT"), { throwIfNoEntry: false });
    const folds = variant?.ino === git.ino && variant.dev === git.dev;
    const keyOf = (file: string) => folds ? file.normalize().toLowerCase() : file;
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

    // The index and working copy can have different targets. Validate both
    // final graphs, including untouched links whose resolution may change.
    const staged: LinkGraph = new Map(), working: LinkGraph = new Map();
    for (const [file, data] of Object.entries(indexLinks)) {
      staged.set(keyOf(file), { file, target: data?.toString("utf8") ?? "" });
    }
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
    for (const graph of [staged, working]) {
      for (const { file, target } of graph.values()) {
        if (!containedLink(file, target, graph, keyOf)) conflicts.push(file);
      }
    }
    return [...new Set(conflicts)].sort();
  }

  private check(file: string, expected: Entry) {
    const { before, alias, blocked } = inspectPath(this.root, file);
    if (alias || blocked || !equal(before, expected)) taskChanged();
  }

  private replace(file: string, before: Entry, desired: DiskEntry, fallback = false): DiskEntry {
    const full = path.join(this.root, file);
    if (desired.kind === "missing") {
      this.check(file, before);
      if (before.kind === "directory") fs.rmdirSync(full);
      else fs.unlinkSync(full);
    } else if (desired.kind === "directory") {
      this.check(file, before);
      fs.mkdirSync(full, { mode: desired.mode });
    } else {
      this.check(file, before);
      const temp = path.join(path.dirname(full), ".papilot-sync-" + randomUUID());
      try {
        if (desired.kind === "symlink") {
          try { fs.symlinkSync(desired.target, temp); }
          catch (error) {
            // A denied rename must never enter the unprivileged creation path.
            if (!fallback || before.kind === "symlink" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
            desired = linkText(desired.target);
          }
        }
        if (desired.kind === "file") {
          fs.writeFileSync(temp, desired.data, { flag: "wx", flush: true });
          fs.chmodSync(temp, desired.mode);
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
    desired = this.replace(file, before, desired, this.links === "auto");
    const written = inspectPath(this.root, file).before;
    if (!equal(written, desired)) throw new Error(`Manual recovery needed for ${file}. It changed immediately after sync wrote it.`);
    this.undo.push({ file, restore: () => this.replace(file, written, before) });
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
      const desired = entry.kind === "symlink" && this.links === "text" ? linkText(entry.target) : entry;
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
