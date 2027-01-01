import fs from "node:fs";
import { createHash } from "node:crypto";
import { containedLink, pathKeyFor, type LinkGraph } from "./symlinks.ts";
import { mergeText } from "./text-edits.ts";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { capture, run, startTracked, which } from "./process.ts";
import { realPath, same } from "./files.ts";
import { moveLegacyState } from "./legacy-state.ts";
import { eolInfo, sameWithoutCrlf, stripCrlf, toCrlf } from "./eol.ts";
const IDENTITY = {
  GIT_AUTHOR_NAME: "Papilot",
  GIT_AUTHOR_EMAIL: "papilot@localhost",
  GIT_COMMITTER_NAME: "Papilot",
  GIT_COMMITTER_EMAIL: "papilot@localhost",
};
// Snapshot paths must not depend on rename detection or on a user's
// preference to hide submodules in human-readable diffs.
export const PATH_DIFF_OPTIONS = ["--no-renames", "--ignore-submodules=none"];
export const SEED_ENTRIES = ["update-index", "--add", "--replace", "-z", "--index-info"];
// Disabling ctime or using minimal stat checks lets a same-size, same-mtime
// rewrite appear clean in both the cached index and Git status.
const TRUST_CTIME = ["config", "--type=bool", "--default=true", "--get", "core.trustctime"];
const CHECK_STAT = ["config", "--default=default", "--get", "core.checkstat"];
const canReuseStats = (ctime: string, checkStat: string) => ctime === "true" && checkStat.toLowerCase() !== "minimal";
// Ask Git to resolve macros, nested and indexed .gitattributes, info/attributes
// and global attributes. Only tracked paths can inherit stat data from a seed.
// Include the conversion settings themselves, since a filter can change while
// its attribute name stays the same.
const SNAPSHOT_ATTRIBUTES = ["check-attr", "-z", "--stdin", "--all"];
const SNAPSHOT_CONFIG = ["config", "-z", "--get-regexp", "^(core\\.|filter\\.)"];
function trackedPaths(entries: string) {
  return entries.split("\0").map(entry => entry.slice(entry.indexOf("\t") + 1)).join("\0");
}
function snapshotKey(tracked: string, attributes: Buffer, config: Buffer) {
  return createHash("sha256").update(tracked).update("\0").update(attributes).update("\0").update(config).digest("hex");
}
// Another process can replace a saved index without updating our key.
export function savedIndexKey(file: string, source?: string) {
  if (!source) return;
  const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  if (stat) return `${source}:${stat.ino}:${stat.ctimeNs}:${stat.size}`;
}
export const TRACKED_FLAGS = ["ls-files", "-v", "-s", "-z"];
const STAGED_DELETIONS = ["diff", "--cached", "--name-only", ...PATH_DIFF_OPTIONS, "--diff-filter=D", "-z"];
// An unresolved path has stages 1–3. Adding its working copy to a private
// index would silently resolve it with the conflict markers still present.
function snapshotEntries(output: Buffer) {
  const entries = output.toString();
  if (/(?:^|\0)\S \d+ [0-9a-f]+ [1-3]\t/.test(entries))
    throw new GitError("Finish or abort the merge first.");
  return entries;
}
// Lowercase tags indicate assume-unchanged, S indicates skip-worktree.
export const hidesWorktreeEdits = (tracked: Buffer | string) => /(?:^|\0)[a-zS] /.test(tracked.toString());
// Reconstruct the checkout's index, retaining cached stat data only for
// matching entries. Starting from HEAD would resurrect staged deletions and
// lose staged mode changes when Git ignores filesystem executable bits.
export function snapshotSeed(root: string, tracked: string, cached = "", modified?: ReadonlySet<string>) {
  const deletedAttributes: string[] = [];
  if (tracked === cached && !hidesWorktreeEdits(tracked) && !tracked.includes(".gitattributes"))
    return { input: "", absent: [], deletedAttributes };
  const previous = new Map<string, string>();
  for (const entry of cached.split("\0")) {
    if (entry) previous.set(entry.slice(entry.indexOf("\t") + 1), entry);
  }
  const writes: string[] = [], absent: string[] = [];
  for (const entry of tracked.split("\0")) {
    if (!entry) continue;
    const file = entry.slice(entry.indexOf("\t") + 1);
    // The ls-files stage record without its flag is already index-info.
    const old = previous.get(file);
    // Keep a cached working blob only while the file is unchanged. When
    // rehashing, Git consults the staged blob for automatic CRLF conversion.
    const attribute = path.posix.basename(file) === ".gitattributes";
    const reusable = modified && !modified.has(file) && !attribute && old?.slice(0, 8) === entry.slice(0, 8);
    if (old !== entry && !reusable)
      writes.push(entry.slice(2) + "\0");
    previous.delete(file);
    const flagged = /^[Ssh] /.test(entry);
    if (!flagged && !attribute) continue;
    // Inspect even a dangling symlink. Only an absent flagged path should
    // keep the indexed object instead of being refreshed from disk.
    try {
      if (fs.lstatSync(path.join(root, file), { throwIfNoEntry: false })) continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
    }
    // Git falls back to the index for missing attributes. Keep those
    // entries through every add, then record ordinary unstaged deletions.
    absent.push(file);
    if (!flagged) deletedAttributes.push(file);
  }
  // Remove obsolete paths before adding their file/directory replacements.
  const deletes = Array.from(previous, ([file, entry]) => `0 ${"0".repeat(entry.split(" ", 3)[2].length)}\t${file}\0`);
  return { input: deletes.concat(writes).join(""), absent, deletedAttributes };
}
export const REMOVE_ATTRIBUTES = ["update-index", "--force-remove", "-z", "--stdin"];
export const SKIP_ABSENT = ["update-index", "--skip-worktree", "-z", "--stdin"];
// Private indexes receive individual leaves through --index-info. Expand
// sparse directories before those updates so Git cannot retain both forms.
// core.ignoreStat would mark seeded entries assume-unchanged before add
// ever sees the working files. Keep flags from the real index explicit.
export function indexArgs(args: string[], env?: NodeJS.ProcessEnv) {
  return env?.GIT_INDEX_FILE ? ["-c", "index.sparse=false", "-c", "core.ignoreStat=false", ...args] : args;
}
export class GitError extends Error {}
export const HEAD_MOVED = "The task worktree HEAD has moved from its base. Preserve local commits before syncing.";
let cachedBinary: { pathEnv: string; execPath: string; value: string } | undefined;
export function gitBinary() {
  const pathEnv = process.env.PATH ?? process.env.Path ?? "";
  const execPath = process.env.GIT_EXEC_PATH ?? "";
  if (cachedBinary && cachedBinary.pathEnv === pathEnv && cachedBinary.execPath === execPath) return cachedBinary.value;
  let resolved = which("git") ?? "git";
  try {
    const candidate = path.join(
      run(resolved, ["--exec-path"]).stdout.toString().trim(),
      process.platform === "win32" ? "git.exe" : "git",
    );
    fs.accessSync(candidate, fs.constants.X_OK);
    resolved = candidate;
  } catch {
    /* The PATH executable remains usable. */
  }
  cachedBinary = { pathEnv, execPath, value: resolved };
  return resolved;
}
// A repository's Git directory, looked up once: every build and connection
// asks for it, and each lookup would run Git. It is looked up again if the
// directory disappears, as when a repository is moved.
const gitDirs = new Map<string, string>();
export function gitDirOf(root: string) {
  root = realPath(root);
  let dir = gitDirs.get(root);
  if (!dir || !fs.existsSync(dir)) {
    dir = new Repo(root).gitDir();
    gitDirs.set(root, dir);
  }
  return dir;
}
/** Papilot keeps a paper's review state in this folder of its Git directory,
 *  and the commits of its tasks in refs below REFS. */
export const STATE = "papilot";
export const REFS = "refs/papilot/";
const moved = new Set<string>();
/** The state folder of a Git directory. Every path into it comes from here,
 *  so a paper's earlier state has moved before anything in it is read or
 *  created. */
export function stateDir(gitDir: string) {
  if (!moved.has(gitDir)) {
    moveLegacyState(gitDir, (args, input) => run(gitBinary(), ["--git-dir", gitDir, ...args], { input }).stdout.toString(), STATE, REFS);
    moved.add(gitDir);
  }
  return path.join(gitDir, STATE);
}
export const stateOf = (root: string) => stateDir(gitDirOf(root));
export const within = (file: string, scopes: readonly string[]) =>
  scopes.some(
    (scope) =>
      !scope ||
      scope === "." ||
      file === scope ||
      file.startsWith(scope.replace(/\/+$/, "") + "/"),
  );
export function cleanPath(value: string) {
  const normalized = value.replaceAll("\\", "/");
  const parts = normalized.split("/").filter((p) => p && p !== ".");
  if (normalized.startsWith("/") || /^[a-z]:/i.test(normalized) || parts.includes("..") || parts[0]?.toLowerCase() === ".git")
    throw new Error(`Use a repository-relative path: ${value}`);
  return parts.join("/");
}
function temporary<T>(prefix: string, work: (folder: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return work(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
// `ls-tree -r -l -z` output as blob entries.
function parseEntries(output: Buffer) {
  return output.toString().split("\0").filter(Boolean).flatMap(entry => {
    const tab = entry.indexOf("\t"), [mode, type, oid, size] = entry.slice(0, tab).split(/ +/);
    return type === "blob" ? [{ mode, oid, size: Number(size), file: entry.slice(tab + 1) }] : [];
  });
}
// `cat-file --batch` output for these names, in order.
function parseBlobs(rev: string, names: string[], output: Buffer) {
  const result: Record<string, Buffer | null> = Object.create(null);
  let offset = 0;
  const invalid = () => new GitError("Malformed git cat-file batch response.");
  for (const name of names) {
    // With -z, missing records echo the entire input, including any embedded
    // spaces or newlines. Only a successful object header has a byte count.
    const echoed = Buffer.from(`${rev}:${name} `);
    const status = offset + echoed.length;
    if (output.subarray(offset, status).equals(echoed)) {
      const end = output.indexOf(10, status);
      if (end < 0 || !/^(missing|ambiguous)$/.test(output.toString("utf8", status, end))) throw invalid();
      result[name] = null;
      offset = end + 1;
      continue;
    }
    const end = output.indexOf(10, offset);
    if (end < 0) throw invalid();
    const line = output.toString("utf8", offset, end);
    // A gitlink may name a commit that is absent from the superproject.
    if (/^(?:[0-9a-f]{40}|[0-9a-f]{64}) (submodule|missing|ambiguous)$/.test(line)) {
      result[name] = null;
      offset = end + 1;
      continue;
    }
    const header = /^(?:[0-9a-f]{40}|[0-9a-f]{64}) (blob|tree|commit|tag) (\d+)$/.exec(line);
    if (!header) throw invalid();
    const size = Number(header[2]);
    offset = end + 1;
    if (!Number.isSafeInteger(size) || output[offset + size] !== 10) throw invalid();
    result[name] = header[1] === "blob" ? output.subarray(offset, offset + size) : null;
    offset += size + 1;
  }
  if (offset !== output.length) throw invalid();
  return result;
}
// Copies an index file and keeps its modification time: Git compares a file's
// modification time with the index's own to catch edits made in the same
// instant the index was written, so a copy must not look newer than it is.
function copyIndex(from: string, to: string) {
  try {
    const stat = fs.statSync(from);
    fs.copyFileSync(from, to);
    fs.utimesSync(to, stat.atime, stat.mtime);
    return true;
  } catch {
    return false;
  }
}
// The attribute source can contain working copies of .gitattributes. Only
// the index tells Git which files already have CRLF stored in their blobs.
type CheckoutAttributes = { source: string; index: string };

// Each linked worktree has its own Git directory and snapshot index.
const indexes = new Map<string, { saved: string; key?: string }>();
export class Repo {
  constructor(public root: string) {
    this.root = path.resolve(root);
  }
  run(
    args: string[],
    options: {
      input?: string | Buffer;
      env?: NodeJS.ProcessEnv;
      check?: boolean;
      timeout?: number;
    } = {},
  ) {
    try {
      return run(
        gitBinary(),
        ["-c", "core.quotepath=off", "--literal-pathspecs", ...indexArgs(args, options.env)],
        { cwd: this.root, ...options },
      ).stdout;
    } catch (error) {
      throw new GitError((error as Error).message);
    }
  }
  text(args: string[], options: Parameters<Repo["run"]>[1] = {}) {
    return this.run(args, options).toString().trim();
  }
  /** `run` for servers: Git runs while the event loop answers other requests. */
  async runAsync(args: string[], options: Parameters<Repo["run"]>[1] = {}) {
    try {
      return (await capture(
        gitBinary(),
        ["-c", "core.quotepath=off", "--literal-pathspecs", ...indexArgs(args, options.env)],
        { cwd: this.root, ...options },
      )).stdout;
    } catch (error) {
      throw new GitError((error as Error).message);
    }
  }
  async textAsync(args: string[], options: Parameters<Repo["run"]>[1] = {}) {
    return (await this.runAsync(args, options)).toString().trim();
  }
  toplevel() {
    return realPath(this.text(["rev-parse", "--show-toplevel"]));
  }
  gitDir() {
    return realPath(this.text(["rev-parse", "--absolute-git-dir"]));
  }
  rev(name: string) {
    return this.text(["rev-parse", "--verify", "--quiet", name + "^{commit}"]);
  }
  hasHead() {
    return (
      this.run(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], {
        check: false,
      }).length > 0
    );
  }
  blobs(rev: string, paths: string[]) {
    const names = [...new Set(paths)];
    if (!names.length) return Object.create(null) as Record<string, Buffer | null>;
    return parseBlobs(rev, names, this.run(["cat-file", "--batch", "-z"], {
      input: names.map((p) => `${rev}:${p}\0`).join(""),
    }));
  }
  async blobsAsync(rev: string, paths: string[]) {
    const names = [...new Set(paths)];
    if (!names.length) return Object.create(null) as Record<string, Buffer | null>;
    return parseBlobs(rev, names, await this.runAsync(["cat-file", "--batch", "-z"], {
      input: names.map((p) => `${rev}:${p}\0`).join(""),
    }));
  }
  blob(rev: string, file: string) {
    return this.blobs(rev, [file])[file];
  }
  files(rev: string, folder = "") {
    return this.run([
      "ls-tree",
      "-r",
      "-z",
      "--name-only",
      rev,
      ...(folder ? ["--", folder] : []),
    ])
      .toString()
      .split("\0")
      .filter(Boolean);
  }
  entries(rev: string, folder = "") {
    return parseEntries(this.run(["ls-tree", "-r", "-l", "-z", rev, ...(folder ? ["--", folder] : [])]));
  }
  async entriesAsync(rev: string, folder = "") {
    return parseEntries(await this.runAsync(["ls-tree", "-r", "-l", "-z", rev, ...(folder ? ["--", folder] : [])]));
  }
  changedFiles(before: string, after: string) {
    return this.run([
      "diff",
      "--name-only",
      ...PATH_DIFF_OPTIONS,
      "-z",
      before,
      after,
    ])
      .toString()
      .split("\0")
      .filter(Boolean);
  }
  async changedFilesAsync(before: string, after: string) {
    return (await this.runAsync(["diff", "--name-only", ...PATH_DIFF_OPTIONS, "-z", before, after, "--"]))
      .toString().split("\0").filter(Boolean);
  }
  mode(rev: string, file: string) {
    return this.text(["ls-tree", rev, "--", file]).split(/\s+/)[0] || null;
  }
  treeId(rev: string, folder = "") {
    return this.text([
      "rev-parse",
      folder ? `${rev}:${folder}` : `${rev}^{tree}`,
    ]);
  }
  treeIdAsync(rev: string, folder = "") {
    return this.textAsync(["rev-parse", folder ? `${rev}:${folder}` : `${rev}^{tree}`]);
  }
  hashObject(data: Buffer) {
    return this.text(["hash-object", "-w", "--stdin"], { input: data });
  }
  commitTree(tree: string, parent: string | null, message: string) {
    return this.text(
      [
        "commit-tree",
        "--no-gpg-sign",
        tree,
        ...(parent ? ["-p", parent] : []),
        "-m",
        message,
      ],
      { env: { ...process.env, ...IDENTITY } },
    );
  }
  updateRef(ref: string, value: string) {
    this.run(["update-ref", ref, value]);
  }
  revAsync(name: string) {
    return this.textAsync(["rev-parse", "--verify", "--quiet", name + "^{commit}"]);
  }
  async blobAsync(rev: string, file: string) {
    return (await this.blobsAsync(rev, [file]))[file];
  }
  async modeAsync(rev: string, file: string) {
    return (await this.textAsync(["ls-tree", rev, "--", file])).split(/\s+/)[0] || null;
  }
  hashObjectAsync(data: Buffer) {
    return this.textAsync(["hash-object", "-w", "--stdin"], { input: data });
  }
  // hash-object does not load the index. For automatic text conversion Git
  // preserves CRLF already stored in the staged blob. Let add decide under
  // the exact index and attribute rules of this side of the checkout.
  async cleanOidAsync(file: string, data: Buffer, attributes: CheckoutAttributes) {
    const env = { ...process.env, GIT_ATTR_SOURCE: attributes.source };
    // Check the canonical bytes, since an encoding or filter may hide the
    // line endings on disk. Binary index entries don't affect auto text.
    const staged = await this.blobAsync(attributes.index, file);
    if (!staged?.includes("\r\n") || staged.includes(0))
      return this.textAsync(["hash-object", "-w", "--path", file, "--stdin"], { env, input: data });
    if (!file || cleanPath(file) !== file) throw new GitError("Invalid path: " + file);
    const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), "papilot-clean-"));
    try {
      const worktree = path.join(folder, "worktree");
      const temporary = { ...env, GIT_WORK_TREE: worktree, GIT_INDEX_FILE: path.join(folder, "index") };
      const target = path.join(worktree, file);
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      await fs.promises.writeFile(target, data);
      await this.runAsync(["read-tree", attributes.index], { env: temporary });
      await this.runAsync(["add", "--sparse", "-f", "--", file], { env: temporary });
      return await this.textAsync(["rev-parse", "--verify", ":" + file], { env: temporary });
    } finally {
      await fs.promises.rm(folder, { recursive: true, force: true });
    }
  }
  // Merge Git blobs, not bytes in the checkout's encoding. Refuse to lose
  // working edits (for example, lines discarded by a clean filter).
  async cleanFileAsync(file: string, data: Buffer, attributes: CheckoutAttributes) {
    const oid = await this.cleanOidAsync(file, data, attributes);
    const blob = await this.runAsync(["cat-file", "blob", oid]);
    if (!blob.equals(data) && !(await this.checkoutBlobAsync(file, oid, attributes)).equals(data))
      throw new GitError(`Git clean conversion would change the contents of ${file}.`);
    return blob;
  }
  async untrackedFilesAsync() {
    const others = await this.runAsync(["ls-files", "--others", "--exclude-standard", "-z"]);
    return others.toString().split("\0").filter(file => file && !file.endsWith("/"));
  }
  // Compare Git's effective conversion rules, including inherited rules and
  // macros. NUL-delimited triples keep paths and attribute values unambiguous.
  async changedCheckoutPathsAsync(paths: string[], attributes: CheckoutAttributes, current?: CheckoutAttributes) {
    if (!paths.length) return [];
    const input = paths.join("\0") + "\0";
    const read = async (source?: string) => {
      const out = await this.runAsync([
        "check-attr", ...(source ? ["--source=" + source] : []), "-z", "--stdin",
        "text", "crlf", "eol", "ident", "filter", "working-tree-encoding",
      ], { input });
      return out.toString().split("\0");
    };
    const [before, after] = await Promise.all([read(current?.source), read(attributes.source)]);
    const changed = new Set<string>();
    for (let i = 0; i < before.length - 1; i += 3) {
      if (before[i + 2] !== after[i + 2]) changed.add(before[i]);
    }
    return [...changed];
  }
  // Recreate the canonical blob from the journal before checking it out.
  // A merged manuscript blob can be unreachable after Git garbage collection.
  async matchesCheckoutAsync(file: string, oid: string, data: Buffer, attributes: CheckoutAttributes) {
    const env = { ...process.env, GIT_ATTR_SOURCE: attributes.source };
    const clean = await this.cleanOidAsync(file, data, attributes);
    return clean === oid && (await this.filteredBlobAsync(file, oid, env)).equals(data);
  }
  private filteredBlobAsync(file: string, oid: string, env?: NodeJS.ProcessEnv) {
    return this.runAsync(["cat-file", "--filters", "--path=" + file, oid], { env });
  }
  async checkoutBlobAsync(file: string, oid: string, attributes: CheckoutAttributes) {
    const env = { ...process.env, GIT_ATTR_SOURCE: attributes.source };
    const data = await this.filteredBlobAsync(file, oid, env);
    // Git can report a conversion failure on stderr but still exit zero
    // and emit the original bytes. Reject a lossy checkout before writing.
    const clean = await this.cleanOidAsync(file, data, attributes);
    if (clean !== oid) throw new GitError(`Git checkout conversion would change the contents of ${file}.`);
    return data;
  }
  async commitSignArgsAsync() {
    const env = { ...process.env };
    delete env.GIT_CONFIG;
    return (await this.textAsync(["config", "--type=bool", "--default=false", "--get", "commit.gpgsign"], { env })) === "true" ? ["--gpg-sign"] : [];
  }
  commitTreeAsync(tree: string, parent: string | null, message: string) {
    return this.textAsync(
      ["commit-tree", "--no-gpg-sign", tree, ...(parent ? ["-p", parent] : []), "-m", message],
      { env: { ...process.env, ...IDENTITY } },
    );
  }
  async commitWithAsync(parent: string, contents: Record<string, Buffer | null>, message: string) {
    return this.commitTreeAsync(await this.treeWithAsync(parent, contents), parent, message);
  }
  async updateRefAsync(ref: string, value: string, expected?: string) {
    await this.runAsync(["update-ref", ref, value, ...(expected === undefined ? [] : [expected])]);
  }
  async assertDirectRefAsync(ref: string) {
    // for-each-ref omits dangling symbolic refs. Only exit 1 means non-symbolic.
    const result = await capture(gitBinary(), ["symbolic-ref", "--no-recurse", "-q", ref], { cwd: this.root, check: false });
    if (result.status === 0) throw new GitError(ref === "HEAD" ? HEAD_MOVED : `Cannot sync symbolic task ref ${ref}.`);
    if (result.status !== 1) throw new GitError(result.stderr.toString().trim() || `Cannot verify ${ref}.`);
  }
  // The expected OID alone also matches a branch pointing to that commit.
  // Check for symbolic refs while Git holds its own backend's ref lock.
  async updateDirectRefsAsync(changes: { ref: string; expected?: string; value?: string }[], looseHead?: string | null) {
    const commands = changes.map(({ ref, expected, value }) => {
      if (expected === value) return `verify ${ref} ${expected ?? '""'}`;
      return value ? `update ${ref} ${value} ${expected ?? '""'}` : `delete ${ref} ${expected}`;
    });
    const git = gitBinary();
    const child = startTracked(() => spawn(git, ["update-ref", "--stdin", "--no-deref"], {
      cwd: this.root, detached: process.platform !== "win32", windowsHide: true, timeout: 300_000,
    }));
    let stderr = "";
    child.stderr.on("data", data => { stderr = (stderr + data).slice(-65536); });
    child.stdin.on("error", () => { /* The exit status reports the failure. */ });
    const finished = new Promise<Error | null>(resolve => {
      child.once("error", resolve);
      child.once("close", code => resolve(code === 0 ? null : new Error(stderr.trim() || "Git ref transaction failed.")));
    });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const confirm = async (command: string) => {
      const line = await lines.next();
      if (line.done) throw await finished || new Error(`Git did not confirm ${command}.`);
      if (line.value !== command + ": ok") throw new Error(`Unexpected Git response: ${line.value}`);
    };
    try {
      child.stdin.write(`start\n${commands.join("\n")}\nprepare\n`);
      await confirm("start");
      await confirm("prepare");
      await Promise.all(changes.map(({ ref }) => this.assertDirectRefAsync(ref)));
      // Git creates loose ref locks under the current umask. Preserve the
      // checkout's access mode on the prepared file before Git renames it.
      if (looseHead && changes.some(change => change.ref === "HEAD" && change.expected !== change.value)) {
        fs.chmodSync(looseHead + ".lock", fs.statSync(looseHead).mode & 0o7777);
      }
      child.stdin.end("commit\n");
      await confirm("commit");
    } finally {
      if (!child.stdin.writableEnded) child.stdin.end("abort\n");
      await finished;
    }
  }

  async deleteRefsAsync(prefix: string) {
    const refs = (await this.textAsync(["for-each-ref", "--format=%(refname)", prefix])).split("\n").filter(Boolean);
    if (refs.length) await this.runAsync(["update-ref", "--stdin"], { input: refs.map((r) => `delete ${r}\n`).join("") });
  }
  deleteRefs(prefix: string) {
    const refs = this.text(["for-each-ref", "--format=%(refname)", prefix])
      .split("\n")
      .filter(Boolean);
    if (refs.length)
      this.run(["update-ref", "--stdin"], {
        input: refs.map((r) => `delete ${r}\n`).join(""),
      });
  }
  async snapshotKeyAsync(tracked: string) {
    if (hidesWorktreeEdits(tracked)) return;
    const [ctime, checkStat, attributes, config] = await Promise.all([
      this.textAsync(TRUST_CTIME), this.textAsync(CHECK_STAT),
      this.runAsync(SNAPSHOT_ATTRIBUTES, { input: trackedPaths(tracked) }), this.runAsync(SNAPSHOT_CONFIG),
    ]);
    if (canReuseStats(ctime, checkStat)) return snapshotKey(tracked, attributes, config);
  }
  async snapshotEntriesAsync(env?: NodeJS.ProcessEnv) {
    return snapshotEntries(await this.runAsync(TRACKED_FLAGS, { env }));
  }
  // A checkout index can predate the current conversion rules. Only reuse
  // a private index captured with a known matching key.
  private snapshotIndex() {
    let found = indexes.get(this.root);
    if (!found) {
      indexes.set(this.root, found = { saved: path.join(stateDir(this.gitDir()), "snapshot-index") });
    }
    return found;
  }
  private cachedIndex(key: string | undefined) {
    if (!key) return;
    const { saved, key: previous } = this.snapshotIndex();
    if (previous && previous === savedIndexKey(saved, key)) return saved;
  }
  private keepIndex(index: string, key: string | undefined) {
    const cache = this.snapshotIndex(), temporary = `${cache.saved}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(cache.saved), { recursive: true });
      if (copyIndex(index, temporary)) {
        fs.renameSync(temporary, cache.saved);
        cache.key = savedIndexKey(cache.saved, key);
      }
    } catch { /* The next snapshot rehashes more files. */ }
    finally { fs.rmSync(temporary, { force: true }); }
  }
  // The working tree as a commit on HEAD: tracked files as they are on disk,
  // untracked files within `include` and newly staged files, without
  // touching the checkout's index.
  snapshot(include: string[] = [], exclude: readonly string[] = []) {
    const head = this.rev("HEAD");
    const tracked = snapshotEntries(this.run(TRACKED_FLAGS));
    const removed = new Set(this.run(STAGED_DELETIONS).toString().split("\0"));
    const key = !hidesWorktreeEdits(tracked) && canReuseStats(this.text(TRUST_CTIME), this.text(CHECK_STAT))
      ? snapshotKey(tracked, this.run(SNAPSHOT_ATTRIBUTES, { input: trackedPaths(tracked) }), this.run(SNAPSHOT_CONFIG))
      : undefined;
    const tree = temporary("papilot-index-", (folder) => {
      const index = path.join(folder, "index"), env = { ...process.env, GIT_INDEX_FILE: index };
      const capture = () => {
        const cached = fs.existsSync(index) ? this.run(TRACKED_FLAGS, { env }).toString() : "";
        const { input, absent, deletedAttributes } = snapshotSeed(this.root, tracked, cached);
        if (input) this.run(SEED_ENTRIES, { env, input });
        if (absent.length) this.run(SKIP_ABSENT, { env, input: absent.join("\0") + "\0" });
        this.run(["add", "--sparse", "-u"], { env });
        const chosen = this.snapshotPaths(this.run(["ls-files", "--others", "--exclude-standard", "-z"], { env }), removed, include, exclude);
        if (chosen.length)
          this.run(["add", "--sparse", "--pathspec-from-file=-", "--pathspec-file-nul"], { env, input: chosen.join("\0") + "\0" });
        if (deletedAttributes.length) this.run(REMOVE_ATTRIBUTES, { env, input: deletedAttributes.join("\0") + "\0" });
        return this.text(["write-tree"], { env });
      };
      let first: string;
      const saved = this.cachedIndex(key);
      if (!saved) {
        first = capture();
        fs.rmSync(index, { force: true });
      } else {
        try {
          copyIndex(saved, index);
          first = capture();
        } catch {
          // Discard a corrupt or unreadable cache.
          fs.rmSync(index, { force: true });
          first = capture();
        }
      }
      if (first !== capture() || head !== this.rev("HEAD") || tracked !== snapshotEntries(this.run(TRACKED_FLAGS)))
        throw new GitError("Files changed while the snapshot was taken. Wait for saves to finish and retry.");
      this.keepIndex(index, key);
      return first;
    });
    return this.commitTree(tree, head, "Papilot snapshot");
  }
  /** `snapshot` for servers, which keep answering requests meanwhile. */
  async snapshotAsync(include: string[] = [], exclude: readonly string[] = [], mode: "cached" | "fresh" = "cached") {
    const { tree, head } = await this.snapshotTreeAsync(include, exclude, mode);
    return this.commitTreeAsync(tree, head, "Papilot snapshot");
  }
  // Preview and sync both start from the checkout's entries without cached stat data.
  // Committed snapshots verify the result with a second capture.
  async snapshotTreeAsync(include: string[], exclude: readonly string[], mode: "cached" | "fresh" | "preview") {
    const head = await this.revAsync("HEAD");
    const tracked = await this.snapshotEntriesAsync();
    const removed = new Set((await this.runAsync(STAGED_DELETIONS)).toString().split("\0"));
    const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), "papilot-index-"));
    try {
      const index = path.join(folder, "index"), env = { ...process.env, GIT_INDEX_FILE: index };
      const capture = async () => {
        const cached = fs.existsSync(index) ? (await this.runAsync(TRACKED_FLAGS, { env })).toString() : "";
        const { input, absent, deletedAttributes } = snapshotSeed(this.root, tracked, cached);
        if (input) await this.runAsync(SEED_ENTRIES, { env, input });
        if (absent.length) await this.runAsync(SKIP_ABSENT, { env, input: absent.join("\0") + "\0" });
        await this.runAsync(["add", "--sparse", "-u"], { env });
        const chosen = this.snapshotPaths(await this.runAsync(["ls-files", "--others", "--exclude-standard", "-z"], { env }), removed, include, exclude);
        if (chosen.length)
          await this.runAsync(["add", "--sparse", "--pathspec-from-file=-", "--pathspec-file-nul"], { env, input: chosen.join("\0") + "\0" });
        if (deletedAttributes.length) await this.runAsync(REMOVE_ATTRIBUTES, { env, input: deletedAttributes.join("\0") + "\0" });
        return this.textAsync(["write-tree"], { env });
      };
      const key = mode === "cached" ? await this.snapshotKeyAsync(tracked) : undefined;
      let first: string;
      const saved = this.cachedIndex(key);
      if (!saved) {
        first = await capture();
        if (mode !== "preview") await fs.promises.rm(index, { force: true });
      } else {
        try {
          copyIndex(saved, index);
          first = await capture();
        } catch {
          await fs.promises.rm(index, { force: true });
          first = await capture();
        }
      }
      if ((mode !== "preview" && first !== await capture()) ||
          head !== await this.revAsync("HEAD") || tracked !== await this.snapshotEntriesAsync())
        throw new GitError("Files changed while the snapshot was taken. Wait for saves to finish and retry.");
      if (mode !== "preview") this.keepIndex(index, key);
      return { tree: first, head };
    } finally {
      await fs.promises.rm(folder, { recursive: true, force: true });
    }
  }
  // Files still on disk after a staged deletion keep their working-tree
  // contents unless Git now ignores them. Other new files follow include.
  private snapshotPaths(untracked: Buffer, removed: ReadonlySet<string>, include: string[], exclude: readonly string[]) {
    return untracked.toString().split("\0").filter((p) => p &&
      (removed.has(p) || (within(p, include) && !exclude.some((suffix) => p.endsWith(suffix)))));
  }
  commitWith(
    parent: string,
    contents: Record<string, Buffer | null>,
    message: string,
  ) {
    return this.commitTree(this.treeWith(parent, contents), parent, message);
  }
  // The tree of `base`, a commit or a tree, with these files replaced.
  treeWith(parent: string, contents: Record<string, Buffer | null>) {
    return temporary("papilot-index-", (folder) => {
      const env = {
        ...process.env,
        GIT_INDEX_FILE: path.join(folder, "index"),
      };
      this.run(["read-tree", parent], { env });
      for (const [file, data] of Object.entries(contents).sort()) {
        if (data === null)
          this.run(["update-index", "--force-remove", "--", file], { env });
        else
          this.run(
            [
              "update-index",
              "--add",
              "--cacheinfo",
              `${this.mode(parent, file) || "100644"},${this.hashObject(data)},${file}`,
            ],
            { env },
          );
      }
      return this.text(["write-tree"], { env });
    });
  }
  /** `treeWith` for servers: one index update for every file. */
  async treeWithAsync(parent: string, contents: Record<string, Buffer | null>, checkoutAttributes?: CheckoutAttributes) {
    const files = Object.keys(contents).sort();
    const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), "papilot-index-"));
    try {
      const env = { ...process.env, GIT_INDEX_FILE: path.join(folder, "index") };
      await this.runAsync(["read-tree", parent], { env });
      if (!files.length) return await this.textAsync(["write-tree"], { env });
      const modes = new Map<string, string>(), absent = "0".repeat((await this.textAsync(["rev-parse", `${parent}^{tree}`])).length);
      for (const entry of (await this.runAsync(["ls-tree", "-z", parent, "--", ...files])).toString().split("\0").filter(Boolean))
        modes.set(entry.slice(entry.indexOf("\t") + 1), entry.split(" ")[0]);
      // A checkout preview includes conversions of files left on disk even
      // when the manuscript snapshot excludes them. Only a new file can
      // extend that snapshot. Ordinary tree edits have no checkout rules.
      const included = checkoutAttributes
        ? files.filter(file => modes.has(file) || !fs.existsSync(path.join(this.root, file)))
        : files;
      if (!included.length) return await this.textAsync(["write-tree"], { env });
      const lines = await Promise.all(included.map(async (file) => {
        const data = contents[file];
        if (data === null) return `0 ${absent}\t${file}`;
        const oid = checkoutAttributes ? await this.cleanOidAsync(file, data, checkoutAttributes) : await this.hashObjectAsync(data);
        return `${modes.get(file) || "100644"} ${oid}\t${file}`;
      }));
      await this.runAsync(["update-index", "-z", "--index-info"], { env, input: lines.join("\0") + "\0" });
      return await this.textAsync(["write-tree"], { env });
    } finally {
      await fs.promises.rm(folder, { recursive: true, force: true });
    }
  }
  // Write a revision's files under destination. Given an earlier export of
  // another tree, files with the same Git object are cloned from it
  // (copy-on-write where the file system supports it), so only changed files
  // are read from Git.
  async export(rev: string, folder: string, destination: string, base?: { root: string; tree: string }) {
    const previous = new Map<string, string>();
    const [before, after] = await Promise.all([base ? this.entriesAsync(base.tree) : [], this.entriesAsync(rev, folder)]);
    for (const entry of before) previous.set(entry.file, entry.mode + " " + entry.oid);
    const wanted = after.map(entry => {
      const relative = path.posix.relative(folder || ".", entry.file);
      cleanPath(relative);
      return { ...entry, relative, target: path.join(destination, relative) };
    });
    // On APFS, cp clones a whole folder far faster than creating each file
    // separately; files that are not in this tree are then removed again.
    let cloned = false;
    if (base && process.platform === "darwin" && !fs.existsSync(destination))
      try {
        await fs.promises.mkdir(path.dirname(destination), { recursive: true });
        cloned = (await capture("/bin/cp", ["-c", "-R", base.root, destination], { check: false })).status === 0;
      }
      catch { /* Copy file by file below. */ }
    if (cloned) {
      const keep = new Set(wanted.map(entry => entry.relative));
      const prune = async (directory: string, prefix: string): Promise<void> => {
        await Promise.all((await fs.promises.readdir(directory, { withFileTypes: true })).map(item => {
          const relative = prefix + item.name, file = path.join(directory, item.name);
          if (item.isDirectory()) return prune(file, relative + "/");
          return keep.has(relative) ? undefined : fs.promises.rm(file, { force: true });
        }));
      };
      await prune(destination, "");
    } else {
      await fs.promises.rm(destination, { recursive: true, force: true });
      await fs.promises.mkdir(destination, { recursive: true });
    }
    const folders = new Set<string>(), stale = new Set<(typeof wanted)[number]>();
    for (const entry of wanted) {
      const directory = path.dirname(entry.target);
      if (!folders.has(directory)) { folders.add(directory); await fs.promises.mkdir(directory, { recursive: true }); }
    }
    // Unchanged files come from the earlier export, a batch at a time.
    const reuse = async (entry: (typeof wanted)[number]) => {
      const { relative, target } = entry;
      if (entry.mode !== "120000" && previous.get(relative) === entry.mode + " " + entry.oid) {
        const source = cloned ? target : path.join(base!.root, relative);
        try {
          // A compiler may have rewritten a file in the earlier export.
          const stat = await fs.promises.lstat(source);
          if (stat.isFile() && stat.size === entry.size) {
            if (!cloned) await fs.promises.copyFile(source, target, fs.constants.COPYFILE_FICLONE);
            if ((stat.mode & 0o777) !== (entry.mode === "100755" ? 0o755 : 0o644)) await fs.promises.chmod(target, entry.mode === "100755" ? 0o755 : 0o644);
            return;
          }
        } catch { /* Read this file from Git. */ }
      }
      // A cloned link or rewritten file is replaced, never written through.
      if (cloned) await fs.promises.rm(target, { force: true });
      stale.add(entry);
    };
    for (let at = 0; at < wanted.length; at += 64) await Promise.all(wanted.slice(at, at + 64).map(reuse));
    const entries = wanted.filter(entry => stale.has(entry));
    if (!entries.length) return;
    // Keep one Git process and stream each blob to disk. Collecting the entire
    // snapshot with blobs() both duplicates memory and hits spawnSync's buffer
    // limit for ordinary repositories containing PDFs and figures.
    const child = startTracked(() => spawn(gitBinary(), ["cat-file", "--batch"], {
      cwd: this.root, detached: process.platform !== "win32", windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    }));
    let stderr = "", timedOut = false;
    child.stderr.on("data", (data: Buffer) => { stderr = (stderr + data.toString()).slice(-65536); });
    child.stdin.on("error", () => { /* Report process failures through finished. */ });
    const finished = new Promise<Error | null>(resolve => {
      child.once("error", resolve);
      child.once("close", code => resolve(code === 0 && !timedOut ? null : new GitError(
        timedOut ? "Git snapshot export timed out." : stderr.trim() || `Git snapshot export failed (${code}).`,
      )));
    });
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, 300000);
    const output = child.stdout[Symbol.asyncIterator]();
    let chunk: Buffer = Buffer.alloc(0), offset = 0;
    const available = async () => {
      if (offset < chunk.length) return;
      const next = await output.next();
      if (next.done) throw await finished || new GitError("Git snapshot export ended before a file was complete.");
      chunk = next.value; offset = 0;
    };
    const header = async () => {
      const parts: Buffer[] = [];
      while (true) {
        await available();
        const end = chunk.indexOf(10, offset);
        parts.push(chunk.subarray(offset, end < 0 ? chunk.length : end));
        offset = end < 0 ? chunk.length : end + 1;
        if (end >= 0) return Buffer.concat(parts).toString();
      }
    };
    const links = new Map<string, string>();
    try {
      for (const { file, mode, oid, target, relative } of entries) {
        child.stdin.write(oid + "\n");
        const [object, type, size] = (await header()).split(" ");
        let remaining = Number(size);
        if (object !== oid || type !== "blob" || !Number.isSafeInteger(remaining) || remaining < 0)
          throw new GitError(`Git snapshot export could not read: ${file}`);
        const linkParts: Buffer[] = [], handle = mode === "120000" ? null : await fs.promises.open(target, "w", mode === "100755" ? 0o755 : 0o644);
        try {
          while (remaining) {
            await available();
            const length = Math.min(remaining, chunk.length - offset), data = chunk.subarray(offset, offset + length);
            if (handle === null) linkParts.push(Buffer.from(data));
            else await handle.write(data);
            remaining -= length; offset += length;
          }
        } finally { await handle?.close(); }
        await available();
        if (chunk[offset++] !== 10) throw new GitError(`Git snapshot export returned an invalid file boundary: ${file}`);
        if (mode === "120000") links.set(relative, Buffer.concat(linkParts).toString());
      }
      child.stdin.end();
      if (!(await output.next()).done) throw new GitError("Git snapshot export returned unexpected output.");
      const failure = await finished;
      if (failure) throw failure;
      if (!links.size) return;
      const probe = await fs.promises.mkdtemp(path.join(destination, ".papilot-case-"));
      let keyOf;
      try { keyOf = pathKeyFor(destination, path.basename(probe)); }
      finally { await fs.promises.rmdir(probe); }
      // Check the complete graph before creating even the first link.
      const graph: LinkGraph = new Map();
      for (const [file, target] of links) {
        const key = keyOf(file);
        if (graph.has(key)) throw new GitError(`Duplicate link in the snapshot: ${file}`);
        graph.set(key, { file, target });
      }
      for (const [file, link] of links) {
        if (!containedLink(file, link, graph, keyOf))
          throw new GitError(`A link in the snapshot points outside the document: ${file}`);
      }
      for (const [file, link] of links) {
        const target = path.join(destination, file);
        try { await fs.promises.symlink(link, target); }
        catch (error) {
          // Windows needs Developer Mode or elevation for file links. Git
          // checks such links out as plain files holding the target, so a
          // snapshot stays complete without them.
          if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM")
            await fs.promises.writeFile(target, link, "utf8");
          else throw error;
        }
      }
    } finally {
      clearTimeout(timer);
      if (child.exitCode === null) child.kill("SIGKILL");
      await finished;
    }
  }
}
async function runMergeFile(
  ours: Buffer,
  base: Buffer,
  theirs: Buffer,
  favor: boolean | "ours" | "theirs",
): Promise<[Buffer, boolean]> {
  const favorFlag = favor === "theirs" ? ["--theirs"] : favor ? ["--ours"] : [];
  const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), "papilot-merge-"));
  try {
    const files = ["ours", "base", "theirs"].map((name) => path.join(folder, name));
    await Promise.all([ours, base, theirs].map((data, i) => fs.promises.writeFile(files[i], data)));
    const result = await capture(gitBinary(), ["merge-file", "-p", ...favorFlag, ...files], { check: false });
    if (result.status > 0 && !favor) {
      const merged = mergeText(ours, base, theirs);
      if (merged !== null) return [merged, false];
    }
    return [result.stdout, result.status !== 0];
  } finally {
    await fs.promises.rm(folder, { recursive: true, force: true });
  }
}
/** A three-way merge of file contents; [merged, conflicted]. */
export async function merge3Async(
  ours: Buffer | null,
  base: Buffer | null,
  theirs: Buffer | null,
  favor: boolean | "ours" | "theirs" = false,
): Promise<[Buffer | null, boolean]> {
  if (same(ours, base) || same(ours, theirs)) return [theirs, false];
  if (same(theirs, base)) return [ours, false];
  if (ours === null || base === null || theirs === null) {
    // Reconcile one-sided deletions and identical-content additions across CRLF/LF.
    if (theirs === null && ours !== null && base !== null && sameWithoutCrlf(ours, base)) return [null, false];
    if (ours === null && base !== null && theirs !== null && sameWithoutCrlf(theirs, base)) return [null, false];
    if (base === null && ours !== null && theirs !== null && sameWithoutCrlf(ours, theirs)) return [ours, false];
    return [null, true];
  }
  if ([ours, base, theirs].some((b) => b.includes(0))) return [null, true];
  const [oursEol, baseEol, theirsEol] = [ours, base, theirs].map(eolInfo);
  const anyCrlf = oursEol.crlf > 0 || baseEol.crlf > 0 || theirsEol.crlf > 0;
  const anyPureLf = (oursEol.lf > 0 && oursEol.crlf === 0)
    || (baseEol.lf > 0 && baseEol.crlf === 0)
    || (theirsEol.lf > 0 && theirsEol.crlf === 0);
  const anyDominantCrlf = oursEol.style === "\r\n" || baseEol.style === "\r\n" || theirsEol.style === "\r\n";
  const restore = (data: Buffer) => {
    const target = oursEol.style ?? baseEol.style ?? theirsEol.style;
    return target === "\r\n" ? toCrlf(data) : data;
  };
  if (anyCrlf) {
    const mergeOurs = stripCrlf(ours), mergeBase = stripCrlf(base), mergeTheirs = stripCrlf(theirs);
    if (same(mergeOurs, mergeTheirs) || same(mergeTheirs, mergeBase)) return [ours, false];
    if (same(mergeOurs, mergeBase)) return [restore(mergeTheirs), false];
    if (anyPureLf && anyDominantCrlf) {
      const [merged, conflict] = await runMergeFile(mergeOurs, mergeBase, mergeTheirs, favor);
      return [restore(merged), conflict];
    }
  }
  const [merged, conflict] = await runMergeFile(ours, base, theirs, favor);
  if (conflict && anyCrlf && !favor) {
    const [normalized, normalizedConflict] = await runMergeFile(stripCrlf(ours), stripCrlf(base), stripCrlf(theirs), favor);
    if (!normalizedConflict) return [restore(normalized), false];
  }
  return [merged, conflict];
}
