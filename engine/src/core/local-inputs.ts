// Files a paper is compiled from that Git ignores: generated figures, the
// output of a tool such as Ott, a private bibliography. They are not part of
// any revision, so a build takes them from the author's folder, as a checkout
// of the revision there would find them. Which ignored files belong to the
// paper is not guessed from names or folders: a build reports every file it
// looked for, and the ignored files among those are its local inputs.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { gitBinary, type Repo } from "./git.ts";
import type { Project } from "./config.ts";
import { readJson, writeJson } from "./files.ts";
import { capture, commandVersion } from "./process.ts";
import type { LocalInput } from "../types.ts";

export type { LocalInput };
/** The local inputs of a build. Builds compare only when their ids are equal. */
export interface LocalInputs { id: string; files: LocalInput[] }
/** What a build looked for, as paths below the document's source folder,
 *  without the files it writes itself. `undecided` names those of them the
 *  build wrote without showing whether it would also replace an existing
 *  copy. `inherited` names those it has from the build it continued and did
 *  not look for when TeX ran through the paper again: a build from nothing
 *  may not look for them either. */
export interface Lookups { names: string[]; undecided: string[]; inherited: string[] }
/** A local input changed between reading it and compiling with it: the
 *  build would not be the one its key describes. Not a compilation error. */
export class LocalInputsChanged extends Error {
  constructor(public file: string) {
    super(`A local file changed during the build: ${file}`);
  }
}
/** A file the paper may be compiled with is there and could not be looked at
 *  or read: what the folder compiles to is unknown until it can be. Neither a
 *  compilation error nor a paper without the file. */
export class LocalInputUnreadable extends Error {
  constructor(public file: string, public code: string) {
    super(`“${file}”, which the paper is compiled with, could not be read (${code}).`);
  }
}

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
export function localInputs(files: LocalInput[]): LocalInputs {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { id: sha(JSON.stringify(sorted.map((file) => [file.path, file.hash]))), files: sorted };
}
/** The id of the local inputs a build or a review round was made with. One
 *  made before local inputs existed had none. */
export const localInputsId = (files: readonly LocalInput[] | undefined) => localInputs([...(files ?? [])]).id;

/** A file's path below `root`, with forward slashes; null when it is not below it. */
export const inside = (root: string, file: string) => {
  const relative = path.relative(root, file);
  return !relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative) ? null : relative.split(path.sep).join("/");
};
const absolute = (name: string) => /^[\\/]/.test(name) || (process.platform === "win32" && /^[A-Za-z]:/.test(name));
// kpathsea looks a name up as it is, not along its search path, when the name
// is absolute or says where it starts.
const explicit = (name: string) => absolute(name) || /^\.\.?(?:[\\/]|$)/.test(name);

// TeX's file search library (kpathsea) reports every search on the error
// stream when KPATHSEA_DEBUG includes 32, whether or not it finds the file:
//   kdebug:kpse_find_file: searching for plot.pdf of type tex (from TEXINPUTS environment variable)
//   kdebug:start generic search(files=[plot.pdf.tex plot.pdf], must_exist=0, find_all=0, path=build;.;C:/texmf//)
//   kdebug:start search(xname=texfonts.map, must_exist=1, find_all=1, path=.;C:/texmf/fonts/map//).
// A search tells which files below the document it could have read: the
// names as they are when they say where they start, otherwise each name in
// every folder of the search path that is relative to the working folder.
export const SEARCH_TRACE = { KPATHSEA_DEBUG: "32" };
const MARK = Buffer.from("kdebug:");
// A leading double slash can be a network share.
const recursiveAt = (folder: string) => folder.indexOf("//", /^[\\/]*/.exec(folder)![0].length);
export class SearchTrace {
  /** Paths below `root` that the searches could have read. */
  private looked = new Set<string>();
  private pending?: { names: string[]; folders: string[] };
  get names() { this.finish(); return this.looked; }
  /** A line could not be read: the names are not all of them. */
  broken = false;
  private request: string | null = null;
  private folders = new Map<string, string[]>();
  private roots: string[];
  private outputs: string[];
  /** `cwd` is the folder the commands run in; names outside `root` or
   *  inside `out`, where the commands write, are not inputs. `real` is the
   *  name of `root` on disk, when the commands reach it through a link: a
   *  search can name a file by either. */
  constructor(root: string, private cwd: string, out?: string, real = root) {
    this.roots = [...new Set([root, real])];
    this.outputs = out === undefined ? [] : this.roots.map((folder) => path.resolve(folder, path.relative(root, out)));
  }
  /** Reads one line of the error stream; true for a line of the trace. */
  take = (line: Buffer): boolean => {
    if (!line.subarray(0, MARK.length).equals(MARK)) {
      // Another message ran into a trace line.
      if (line.includes(MARK)) this.broken = true;
      return false;
    }
    if (line[line.length - 1] !== 10) {
      this.broken = true;
      return true;
    }
    const text = line.toString("utf8", MARK.length).replace(/\r?\n$/, "");
    if (text.startsWith("kpse_find_file: searching for ")) {
      // The name may itself contain " of type ": the line's end is fixed.
      const found = /^kpse_find_file: searching for (.*) of type [^()]+ \(from [^()]+\)$/s.exec(text);
      if (found) this.request = found[1];
      else this.broken = true;
    } else if (text.startsWith("start generic search(")) {
      const found = /^start generic search\(files=\[(.*?)\], must_exist=\d+, find_all=\d+, path=(.*)\)\.?$/s.exec(text);
      if (found) this.add(this.split(found[1]), found[2], text.includes(", find_all=1, path="));
      else this.broken = true;
    } else if (text.startsWith("start search(")) {
      const found = /^start search\(\w+=(.*?), must_exist=\d+, find_all=\d+, path=(.*)\)\.?$/s.exec(text);
      if (found) this.add([found[1]], found[2], text.includes(", find_all=1, path="));
      else this.broken = true;
    } else if (text.startsWith("returning from ")) {
      const result = /^returning from (?:generic )?search\(.*\) => (.+)$/.exec(text);
      this.finish(result?.[1]);
    }
    return true;
  };
  // The candidates of a search are separated by spaces, and so may be the
  // words of one name. The search follows the request it serves, whose
  // candidates are the requested name with or without an added extension.
  private split(list: string) {
    const request = this.request?.includes(" ") ? this.request : null, names: string[] = [];
    for (let at = 0; at < list.length; ) {
      let end = list.indexOf(" ", request && list.startsWith(request, at) ? at + request.length : at);
      if (end < 0) end = list.length;
      if (end > at) names.push(list.slice(at, end));
      at = end + 1;
    }
    return names;
  }
  // A first-match search stops at the file kpathsea returned. Earlier
  // misses still matter: a local file there would take precedence.
  private finish(found?: string) {
    if (!this.pending) return;
    const { names, folders } = this.pending;
    this.pending = undefined;
    const hit = found && path.resolve(this.cwd, found);
    for (const name of names) if (explicit(name)) {
      this.record(".", name);
      if (hit && path.relative(path.resolve(this.cwd, name), hit) === "") return;
    }
    for (const folder of folders) {
      for (const name of names) {
        if (explicit(name)) continue;
        const file = path.resolve(this.cwd, folder, name);
        this.record(folder, name);
        // A hit in a system folder also stops the search, even though it
        // cannot be a local input.
        if (!hit) continue;
        if (path.relative(file, hit) === "") return;
        const split = recursiveAt(folder);
        if (split < 0) continue;
        const base = path.resolve(this.cwd, folder.slice(0, split));
        const child = inside(base, hit), suffix = inside(base, file);
        if (child && suffix && (child === suffix || child.endsWith("/" + suffix))) return;
      }
    }
  }
  private add(names: string[], searched: string, all: boolean) {
    this.finish();
    let folders = this.folders.get(searched);
    if (!folders) {
      folders = searched.split(path.delimiter).map(element => element.replace(/^!!/, "")).filter(Boolean);
      // Keep external entries only up to the last potential local folder.
      // Most searches have a long TeX installation path after the project.
      const last = folders.findLastIndex(folder => {
        if (!absolute(folder)) return true;
        const split = recursiveAt(folder);
        return this.below(path.resolve(split < 0 ? folder : folder.slice(0, split))) !== undefined;
      });
      folders.length = last + 1;
      this.folders.set(searched, folders);
    }
    this.pending = { names, folders };
    if (all) this.finish();
  }
  // A file's path below the document, or its folder's ("" for the folder
  // itself); undefined outside it.
  private below(file: string) {
    for (const root of this.roots) {
      if (path.relative(root, file) === "") return "";
      const relative = inside(root, file);
      if (relative !== null) return relative;
    }
    return undefined;
  }
  private record(folder: string, name: string) {
    const split = recursiveAt(folder);
    const file = path.resolve(this.cwd, folder, name);
    // TeX prepends its output directory to the search path. An explicit
    // input like build/plots/chart.pdf is different from that fallback.
    if (this.outputs.some((out) => file === out || inside(out, file) !== null)
      && (absolute(name) || path.resolve(this.cwd, name) !== file)) return;
    const relative = this.below(file);
    if (!relative) return;
    if (split >= 0) {
      const base = path.resolve(this.cwd, folder.slice(0, split)), root = this.below(base), child = inside(base, file);
      if (root !== undefined && child) {
        this.looked.add((root || ".") + "//" + child);
        return;
      }
    }
    this.looked.add(relative);
  }
}

const traced = new Map<string, Promise<boolean>>();
/** Whether this TeX installation reports its file searches in the form
 *  SearchTrace reads. Asked once for each version of it: TeX Live does,
 *  MiKTeX does not, and builds there find no local inputs. */
export async function searchTraced(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  let version: string;
  try { version = await commandVersion("kpsewhich", env); }
  catch { return false; }
  let known = traced.get(version);
  if (!known) {
    known = (async () => {
      const cwd = process.cwd(), trace = new SearchTrace(cwd, cwd), name = "papilot-search-probe.tex";
      const result = await capture("kpsewhich", [name], { cwd, env: { ...env, ...SEARCH_TRACE }, check: false, timeout: 60000 });
      for (let from = 0, end = 0; from < result.stderr.length; from = end) {
        end = result.stderr.indexOf(10, from) + 1 || result.stderr.length;
        trace.take(result.stderr.subarray(from, end));
      }
      return !trace.broken && trace.names.has(name);
    })().catch(() => false);
    traced.set(version, known);
  }
  return known;
}

/** One of the steps latexmk ran, from its record of the build
 *  (<job>.fdb_latexmk): the file the step is run on, the file it exists to
 *  make, and the files it read, relative to the folder latexmk ran in. After
 *  a run of TeX with errors latexmk keeps the files of the run before. */
export interface Rule { source: string; destination: string; sources: string[] }
/** latexmk's record of a build, or null when it is not one this reads. */
export function parseRules(text: string): Rule[] | null {
  const lines = text.split(/\r?\n/);
  if (lines[0] !== "# Fdb version 4") return null;
  const rules: Rule[] = [];
  let listed = false;
  for (const line of lines.slice(1)) {
    if (!line.trim()) continue;
    const header = /^\["(.*)"\] \S+ "(.*)" "(.*)" "(.*)" \S+ \S+$/.exec(line), rule = rules.at(-1);
    if (header) {
      rules.push({ source: header[2], destination: header[3], sources: [] });
      listed = false;
    } else if (!rule) return null;
    // Then the files the step wrote, which TeX's own record tells better.
    else if (line === "  (generated)" || line === "  (rewritten before read)") listed = true;
    else {
      const file = listed ? /^  "(.*)"$/.exec(line) : /^  "(.*)" \S+ \S+ \S+ "(.*)"$/.exec(line);
      if (!file) return null;
      if (!listed) rule.sources.push(file[1]);
    }
  }
  return rules;
}
/** The files TeX read and wrote in a run, from its record of the files it
 *  opened (<job>.fls, in the order it opened them), and those it read
 *  before it first wrote them: such a file was already there. `name` gives
 *  each file the name to know it by, or null to leave it out. */
export function parseOpened(text: string, name: (file: string) => string | null) {
  const read = new Set<string>(), written = new Set<string>(), readFirst = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const output = line.startsWith("OUTPUT "), file = output || line.startsWith("INPUT ") ? name(line.slice(output ? 7 : 6)) : null;
    if (file === null) continue;
    if (!output) read.add(file);
    else {
      if (!written.has(file) && read.has(file)) readFirst.add(file);
      written.add(file);
    }
  }
  return { read, written, readFirst };
}
const contentHash = (handle: fs.promises.FileHandle) => new Promise<string>((resolve, reject) => {
  const hash = createHash("sha256");
  handle.createReadStream({ autoClose: false, start: 0 }).on("error", reject).on("data", (data) => hash.update(data)).on("end", () => resolve(hash.digest("hex")));
});
// A failure that tells that no file has the name. Any other one leaves
// unknown what the paper is compiled with: it is an error, not a paper
// without the file.
const ABSENT = new Set(["ENOENT", "ENOTDIR", "ELOOP", "ENAMETOOLONG", "ERR_INVALID_ARG_VALUE"]);
const absent = (error: unknown) => ABSENT.has((error as NodeJS.ErrnoException | null)?.code ?? "");
const unreadable = (file: string, error: unknown) =>
  error instanceof LocalInputUnreadable ? error : new LocalInputUnreadable(file, (error as NodeJS.ErrnoException | null)?.code ?? "unknown error");
// The document's source folder by its name on disk, or null when the
// repository does not reach it as a folder of its own, without a link or a
// junction: nothing is read through one. Every local input is then read by
// its name below this folder, which stays what it is whatever the folder's
// own name is given to later.
async function sourceFolder(project: Pick<Project, "root" | "source_dir">): Promise<string | null> {
  try {
    const root = await fs.promises.realpath(project.root), base = await fs.promises.realpath(path.join(root, project.source_dir));
    let at = root;
    for (const part of project.source_dir.split("/")) {
      if (!part || part === ".") continue;
      at = path.join(at, part);
      if (!(await fs.promises.lstat(at)).isDirectory()) return null;
    }
    const [named, real] = await Promise.all([fs.promises.lstat(at, { bigint: true }), fs.promises.lstat(base, { bigint: true })]);
    return named.isDirectory() && named.dev === real.dev && named.ino === real.ino ? base : null;
  } catch (error) {
    if (absent(error)) return null;
    throw unreadable(project.source_dir || ".", error);
  }
}
// Opens the local input `file` below `base`, or tells that there is none
// (null). Its name can be given to a link, a junction or another file at any
// moment, the open file cannot: what is read is a regular file that had this
// very name below `base` when the name was looked at after opening it.
// That keeps a link the folder has from being followed. It does not stop
// someone who gives a folder on the way to a link and back while this runs:
// Node opens no file relative to an open folder, so each look at a name can
// meet another folder. Whoever can write to the author's folder needs no
// such race: the paper there reads any file the author can, by its full name.
async function openLocal(base: string, file: string): Promise<fs.promises.FileHandle | null> {
  const full = path.join(base, ...file.split("/"));
  let handle: fs.promises.FileHandle;
  try {
    // Without waiting, should the name be a pipe by now.
    handle = await fs.promises.open(full, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  } catch (error) {
    if (absent(error)) return null;
    // A name that is a folder by now cannot be opened either.
    let named: fs.Stats;
    try { named = await fs.promises.lstat(full); }
    catch (failure) { if (absent(failure)) return null; throw unreadable(file, failure); }
    if (!named.isFile()) return null;
    throw unreadable(file, error);
  }
  try {
    const real = await fs.promises.realpath(full),
      [opened, named] = await Promise.all([handle.stat({ bigint: true }), fs.promises.lstat(real, { bigint: true })]);
    if (inside(base, real) === file && opened.isFile() && named.isFile() && opened.dev === named.dev && opened.ino === named.ino) return handle;
  } catch (error) {
    await handle.close();
    // It went away meanwhile.
    if (absent(error)) return null;
    throw unreadable(file, error);
  }
  await handle.close();
  return null;
}
// The paths of `files` that Git ignores. A tracked file is never ignored. A
// path Git refuses to judge, such as one inside a submodule, fails the whole
// command: halving the list leaves out only that path.
async function ignored(root: string, files: string[]): Promise<string[]> {
  if (!files.length) return [];
  const result = await capture(gitBinary(), ["-c", "core.quotepath=off", "check-ignore", "-z", "--stdin"], { cwd: root, input: files.join("\0") + "\0", check: false });
  if (result.status === 0 || result.status === 1) return result.stdout.toString().split("\0").filter(Boolean);
  if (files.length === 1) return [];
  const half = files.length >> 1;
  return [...(await ignored(root, files.slice(0, half))), ...(await ignored(root, files.slice(half)))];
}
// The files among `names` that can be local inputs (see eligible), and the
// source folder they were judged below: they are read below that one.
async function judge(repo: Repo, project: Pick<Project, "root" | "source_dir">, names: Iterable<string>): Promise<{ base: string; files: string[] } | null> {
  const wanted = [...new Set(names)], base = wanted.length ? await sourceFolder(project) : null;
  if (base === null) return null;
  const root = await fs.promises.realpath(repo.root);
  const folders = new Map<string, Promise<boolean>>([[base, Promise.resolve(true)]]);
  const folder = (directory: string): Promise<boolean> => {
    let known = folders.get(directory);
    if (!known) {
      known = fs.promises.lstat(directory).then((stat) => stat.isDirectory() && folder(path.dirname(directory)));
      folders.set(directory, known);
    }
    return known;
  };
  // Two spellings of one file on a case-insensitive disk are one file, and
  // Git is asked about the spelling on disk: by another it would not know
  // that the file is tracked.
  const found = new Map<string, string>();
  // Resolve recursive TEXINPUTS against the author's directory, including
  // folders entirely absent from Git. Walk each search root once and never
  // descend through a link. Keep the search in lookups for later additions.
  const searches = new Map<string, Set<string>>(), candidates = new Set<string>();
  for (const name of wanted) {
    const split = name.indexOf("//");
    if (split < 0) { candidates.add(name); continue; }
    const root = path.resolve(base, name.slice(0, split));
    if ((root !== base && !inside(base, root)) || name.toLowerCase().split("/").includes(".git")) continue;
    let suffixes = searches.get(root);
    if (!suffixes) searches.set(root, suffixes = new Set());
    suffixes.add(name.slice(split + 2));
  }
  for (const [root, suffixes] of searches) {
    try {
      if (!(await folder(root))) continue;
      // kpathsea visits a directory before its children, then descends
      // depth first in filesystem order. readdir would sort the entries.
      const pending = [root];
      while (pending.length && suffixes.size) {
        const directory = pending.pop()!, children: string[] = [];
        for await (const entry of await fs.promises.opendir(directory)) {
          if (entry.isDirectory() && entry.name.toLowerCase() !== ".git") children.push(path.join(directory, entry.name));
          if (!entry.isFile()) continue;
          const full = path.join(directory, entry.name), relative = inside(root, full)!;
          for (const suffix of suffixes) {
            if (relative !== suffix && !relative.endsWith("/" + suffix)) {
              if (!("/" + relative).toLowerCase().endsWith("/" + suffix.toLowerCase())) continue;
              // Use the volume's case rules, including case-sensitive
              // directories on otherwise case-insensitive systems.
              const requested = path.join(root, relative.slice(0, -suffix.length), suffix);
              const real = await fs.promises.realpath(requested).catch(error => { if (!absent(error)) throw error; });
              if (real !== await fs.promises.realpath(full)) continue;
            }
            candidates.add(inside(base, full)!);
            suffixes.delete(suffix);
          }
        }
        pending.push(...children.reverse());
      }
    } catch (error) { if (!absent(error)) throw unreadable(inside(base, root) ?? ".", error); }
  }
  await Promise.all([...candidates].map(async (name) => {
    const file = path.resolve(base, name);
    if (inside(base, file) === null) return;
    try {
      if (!(await fs.promises.lstat(file)).isFile() || !(await folder(path.dirname(file)))) return;
      const real = await fs.promises.realpath(file), spelled = inside(base, real), tracked = inside(root, real);
      if (spelled !== null && tracked !== null) found.set(tracked, spelled);
    } catch (error) {
      if (!absent(error)) throw unreadable(name, error);
    }
  }));
  return { base, files: (await ignored(root, [...found.keys()].sort())).flatMap((file) => found.get(file) ?? []).sort() };
}
/** The files among `names` (paths below the document's source folder) that
 *  are in the author's folder now and that Git ignores, in their spelling on
 *  disk. Only regular files reached without a link or a junction count: a
 *  build must not read outside the document through one. A name that cannot
 *  be looked at is an error: the paper may be compiled with that file. */
export async function eligible(repo: Repo, project: Pick<Project, "root" | "source_dir">, names: Iterable<string>): Promise<string[]> {
  return (await judge(repo, project, names))?.files ?? [];
}
/** The local inputs among `names`, with their contents as they are now.
 *  Contents are read anew for every operation: a file can be rewritten in
 *  place with its size and times unchanged. Within one operation each file
 *  is read once, into `read`: a file that changes meanwhile is found when
 *  it is put beside the revision. */
export async function resolveLocalInputs(repo: Repo, project: Pick<Project, "root" | "source_dir">, names: Iterable<string>, read = new Map<string, string>()): Promise<LocalInputs> {
  const judged = await judge(repo, project, names), found: LocalInput[] = [];
  // One at a time: a paper can have more figures than files may be open at once.
  for (const file of judged?.files ?? []) {
    let hash = read.get(file);
    if (hash === undefined) {
      const handle = await openLocal(judged!.base, file);
      if (!handle) continue;
      try { hash = await contentHash(handle); }
      catch (error) { throw unreadable(file, error); }
      finally { await handle.close(); }
      // Historical and current builds can discover the same file concurrently.
      if (read.has(file) && read.get(file) !== hash) throw new LocalInputsChanged(file);
      read.set(file, hash);
    }
    found.push({ path: file, hash });
  }
  return localInputs(found);
}
/** Puts the local inputs beside a revision exported to `destination`. The
 *  revision's own files win, at every level of a path: an input is left out
 *  where the revision has a file or a folder of that name, or a file or a
 *  link in place of one of its folders. Each file is judged again, as when
 *  it was read, and copied from the file that was judged, whatever its name
 *  is given to meanwhile. A file that is gone or has other content than the
 *  build was asked for stops the build (LocalInputsChanged); one that cannot
 *  be read, or a copy that cannot be written, fails as what it is. */
export async function stageLocalInputs(project: Pick<Project, "root" | "source_dir">, inputs: readonly LocalInput[], destination: string) {
  if (!inputs.length) return;
  // Without its source folder the document has none of them any more.
  const base = await sourceFolder(project);
  for (const input of inputs) {
    const parts = input.path.split("/");
    let at = destination, free = true;
    for (let index = 0; index < parts.length && free; index++) {
      at = path.join(at, parts[index]);
      const stat = await fs.promises.lstat(at).catch(() => null);
      if (stat === null) break;
      free = index < parts.length - 1 && stat.isDirectory();
    }
    if (!free) continue;
    const handle = base === null ? null : await openLocal(base, input.path);
    if (!handle) throw new LocalInputsChanged(input.path);
    try {
      const target = path.join(destination, ...parts);
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      if ((await copyOpen(handle, input.path, target)) !== input.hash) throw new LocalInputsChanged(input.path);
    } finally { await handle.close(); }
  }
}
// Writes the open file `file` to the new file `target` and tells the hash of
// what was written.
async function copyOpen(handle: fs.promises.FileHandle, file: string, target: string): Promise<string> {
  const from = async <T>(read: Promise<T>) => { try { return await read; } catch (error) { throw unreadable(file, error); } };
  const copy = await fs.promises.open(target, "wx", (await from(handle.stat())).mode & 0o777);
  try {
    const hash = createHash("sha256"), buffer = Buffer.allocUnsafe(1 << 16);
    for (let position = 0; ;) {
      const { bytesRead } = await from(handle.read(buffer, 0, buffer.length, position));
      if (!bytesRead) return hash.digest("hex");
      const data = buffer.subarray(0, bytesRead);
      hash.update(data);
      await copy.appendFile(data);
      position += bytesRead;
    }
  } finally { await copy.close(); }
}

// Per document, the names the author's manuscript looked for in its last
// build that agreed with its local inputs (see local-build.ts) and that the
// manuscript took as its current PDF. Later builds can start from those
// names, then discover files specific to the revision they compile. The
// names belong to the document's own source folder.
type Looked = Pick<Project, "state" | "main" | "source_dir">;
const lookedFile = (project: Looked) => path.join(project.state, "local-inputs", sha(project.main).slice(0, 16) + ".json");
export function readLookedFor(project: Looked): string[] {
  const kept = readJson<{ source?: unknown; names?: unknown } | null>(lookedFile(project), null);
  return kept?.source === project.source_dir && Array.isArray(kept.names) ? kept.names.filter((name): name is string => typeof name === "string") : [];
}
/** Written by the manuscript in the moment it takes a build as its current
 *  one, so that an older build ending later does not put its names back. */
export function writeLookedFor(project: Looked, names: readonly string[]) {
  if (JSON.stringify(readLookedFor(project)) !== JSON.stringify(names)) writeJson(lookedFile(project), { source: project.source_dir, names });
}
