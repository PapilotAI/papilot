import fs from "node:fs";
import path from "node:path";
import type { Repo } from "./git.ts";
import { taskChanged } from "./sync-files.ts";

// Work on a byte copy: write-tree can refresh the index itself, and a tree
// alone cannot represent intent-to-add and other per-entry flags.
export class SyncIndex {
  private original: Buffer;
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
      const paths = (await this.repo.runAsync(["ls-files", "--cached", "-z"], { env })).toString().split("\0").filter(Boolean);
      return { paths, tree: await this.repo.textAsync(["write-tree"], { env }) };
    });
  }

  async prepare(before: string, after: string) {
    const raw = await this.repo.runAsync(["diff", "--raw", "-z", "--no-abbrev", "--no-renames", before, after, "--"]);
    const fields = raw.toString().split("\0");
    const deletes: string[] = [], writes: string[] = [];
    for (let i = 0; i < fields.length - 1; i += 2) {
      const [, mode, , oid, status] = fields[i].split(" ");
      (status === "D" ? deletes : writes).push(`${mode} ${oid}\t${fields[i + 1]}\0`);
    }
    this.next = await this.withCopy(async (index, env) => {
      await this.repo.runAsync(["update-index", "-z", "--index-info"], { env, input: deletes.concat(writes).join("") });
      return fs.readFileSync(index);
    });
  }

  check(expected = this.original) {
    if (!fs.readFileSync(this.file).equals(expected)) taskChanged();
  }

  private swap(expected: Buffer, data: Buffer) {
    const lock = this.file + ".lock";
    const fd = fs.openSync(lock, "wx", fs.statSync(this.file).mode);
    let renamed = false;
    try {
      try {
        fs.writeFileSync(fd, data);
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
