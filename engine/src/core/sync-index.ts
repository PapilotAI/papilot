import fs from "node:fs";
import path from "node:path";
import { PATH_DIFF_OPTIONS, type Repo } from "./git.ts";
import { taskChanged } from "./sync-files.ts";

// Work on a byte copy: write-tree can refresh the index itself, and a tree
// alone cannot represent intent-to-add and other per-entry flags.
export class SyncIndex {
  private original: Buffer;
  private flags = new Map<string, string>();
  private next?: Buffer;
  private installed = false;

  constructor(private repo: Repo, private file: string) {
    this.original = fs.readFileSync(file);
  }

  private async withCopy<T>(work: (index: string, env: NodeJS.ProcessEnv) => Promise<T>) {
    const folder = fs.mkdtempSync(path.join(path.dirname(this.file), "papilot-index-"));
    try {
      const index = path.join(folder, "index");
      fs.writeFileSync(index, this.original);
      return await work(index, { ...process.env, GIT_INDEX_FILE: index });
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  }

  snapshot() {
    return this.withCopy(async (_, env) => {
      // write-tree omits intent-to-add entries. Retain every index path for
      // file/directory collision checks before rebuilding the staged tree.
      const skipped = new Map<string, { mode: string; oid: string }>();
      const tracked = await this.repo.snapshotEntriesAsync(env);
      const paths = tracked.split("\0").filter(Boolean).map(entry => {
        const tab = entry.indexOf("\t");
        const file = entry.slice(tab + 1);
        if (entry[0] !== "H") this.flags.set(file, entry[0]);
        if (entry[0] === "S" || entry[0] === "s" || entry[0] === "h") {
          const [mode, oid] = entry.slice(2, tab).split(" ");
          skipped.set(file, { mode, oid });
        }
        return file;
      });
      return { paths, skipped, tree: await this.repo.textAsync(["write-tree"], { env }) };
    });
  }

  async prepare(before: string, after: string, keepAbsent: ReadonlySet<string>, refresh: Map<string, { mode: string; oid: string }>) {
    const raw = await this.repo.runAsync(["diff", "--raw", "-z", "--no-abbrev", ...PATH_DIFF_OPTIONS, before, after, "--"]);
    const fields = raw.toString().split("\0");
    const deletes: string[] = [], writes: string[] = [];
    const assume: string[] = [], skip: string[] = [];
    const write = (file: string, mode: string, oid: string) => {
      writes.push(`${mode} ${oid}\t${file}\0`);
      // Only rewritten entries lose flags. A lowercase s carries both.
      const tag = this.flags.get(file);
      if (tag === "h" || tag === "s") assume.push(file);
      // Keep an existing assume-unchanged path absent without adding a
      // skip-worktree flag. Only new excluded paths need a new flag.
      if (tag === "S" || tag === "s" || (!tag && keepAbsent.has(file))) skip.push(file);
    };
    for (let i = 0; i < fields.length - 1; i += 2) {
      const [, mode, , oid, status] = fields[i].split(" ");
      const file = fields[i + 1];
      if (status === "D") deletes.push(`${mode} ${oid}\t${file}\0`);
      else write(file, mode, oid);
    }
    // A different encoded size invalidates Git's cached stat data even if
    // the staged blob stayed identical. Reinsert the exact staged entry.
    for (const [file, { mode, oid }] of refresh) write(file, mode, oid);
    this.next = await this.withCopy(async (index, env) => {
      await this.repo.runAsync(["update-index", "-z", "--index-info"], { env, input: deletes.concat(writes).join("") });
      for (const [flag, paths] of [["--assume-unchanged", assume], ["--skip-worktree", skip]] as const) {
        if (paths.length) await this.repo.runAsync(["update-index", flag, "-z", "--stdin"], { env, input: paths.join("\0") + "\0" });
      }
      const tree = await this.repo.textAsync(["write-tree"], { env });
      if (tree !== await this.repo.treeIdAsync(after)) throw new Error("The prepared task index does not match the merged tree.");
      return fs.readFileSync(index);
    });
    return this.next;
  }

  check(expected = this.original) {
    if (!fs.readFileSync(this.file).equals(expected)) taskChanged();
  }

  private swap(expected: Buffer, data: Buffer) {
    const lock = this.file + ".lock";
    const mode = fs.statSync(this.file).mode & 0o7777;
    const fd = fs.openSync(lock, "wx", mode);
    let renamed = false;
    try {
      try {
        fs.writeFileSync(fd, data);
        // open applies the umask, including when swapping the original back.
        fs.chmodSync(lock, mode);
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      this.check(expected);
      fs.renameSync(lock, this.file);
      renamed = true;
    } finally {
      if (!renamed) fs.unlinkSync(lock);
    }
  }

  install() {
    this.swap(this.original, this.next!);
    this.installed = true;
  }

  rollback() {
    if (this.installed) this.swap(this.next!, this.original);
  }
}
