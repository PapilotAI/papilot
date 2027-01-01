import fs from "node:fs";
import path from "node:path";
import { beforeEach, expect, test, vi } from "vitest";
import { inspectPath, SyncFiles } from "../../src/core/sync-files.ts";
import { writeSettings } from "../../src/core/config.ts";
import { REFS } from "../../src/core/git.ts";
import { BODY, Fixture, MAIN, METHOD } from "./helpers.ts";
import { syncFixture } from "./sync-fixture.ts";

let disk: Fixture;
beforeEach(() => { disk = new Fixture(); });
const { setup, receiverState } = syncFixture(() => disk);

test("staging while preparing the new index aborts without replacing it", async () => {
  const { app, repo, root, sync } = setup();
  disk.write("paper/main.tex", MAIN + "incoming");
  const snapshot = app.tasks.snapshotAsync.bind(app.tasks);
  vi.spyOn(app.tasks, "snapshotAsync").mockImplementationOnce(async task => {
    const rev = await snapshot(task);
    disk.write(METHOD, "staged later", root);
    repo.run(["add", METHOD]);
    return rev;
  });
  await expect(sync()).rejects.toThrow(/changed while syncing/);
  expect(repo.text(["show", ":" + METHOD])).toBe("staged later");
  expect(disk.read("paper/main.tex", root)).toBe(MAIN);
});

test("revalidates the next file after each replacement", async () => {
  const { root, sync } = setup();
  disk.write("paper/main.tex", MAIN + "incoming");
  disk.write(METHOD, "incoming");
  const rename = fs.renameSync;
  vi.spyOn(fs, "renameSync").mockImplementation((src, dest) => {
    rename(src, dest);
    if (dest === path.join(root, "paper/main.tex")) disk.write(METHOD, "saved later", root);
  });
  await expect(sync()).rejects.toThrow(/changed while syncing/);
  expect(disk.read(METHOD, root)).toBe("saved later");
  expect(disk.read("paper/main.tex", root)).toBe(MAIN);
});

test("a failed ref update preserves concurrent staged and unstaged versions", async () => {
  const { app, repo, root, sync } = setup();
  disk.write(METHOD, "incoming");
  vi.spyOn(app.repo, "updateDirectRefsAsync").mockImplementationOnce(async () => {
    disk.write(METHOD, "newer staged", root);
    repo.run(["add", METHOD]);
    disk.write(METHOD, "newer unstaged", root);
    throw new Error("ref failed");
  });
  await expect(sync()).rejects.toThrow(/recovery.*method.tex/i);
  expect(repo.text(["show", ":" + METHOD])).toBe("newer staged");
  expect(disk.read(METHOD, root)).toBe("newer unstaged");
});

for (const link of [false, true]) {
  test.skipIf(link && process.platform === "win32")("directory transitions roll back and retry with " + (link ? "links" : "files"), async () => {
    const leaf = (file: string) => link ? fs.symlinkSync("main.tex", path.join(disk.root, file)) : disk.write(file, "leaf");
    leaf("paper/old");
    disk.write("paper/new/deep/child", "child");
    disk.repo.run(["add", "-A"]);
    disk.repo.run(["commit", "-qm", "shape"]);
    const { app, root, sync } = setup();
    fs.unlinkSync(path.join(disk.root, "paper/old"));
    disk.write("paper/old/deep/child", "nested");
    fs.rmSync(path.join(disk.root, "paper/new"), { recursive: true });
    leaf("paper/new");
    vi.spyOn(app.repo, "updateDirectRefsAsync").mockRejectedValueOnce(new Error("ref failed"));
    await expect(sync()).rejects.toThrow(/ref failed/);
    expect(disk.read("paper/old", root)).toBe(link ? MAIN : "leaf");
    expect(disk.read("paper/new/deep/child", root)).toBe("child");
    expect((await sync()).status).toBe("synced");
    expect(disk.read("paper/old/deep/child", root)).toBe("nested");
    expect(disk.read("paper/new", root)).toBe(link ? MAIN : "leaf");
  });
}

test.skipIf(process.platform === "win32")("follows existing and incoming links before evaluating parent traversals", async () => {
  writeSettings(disk.root, { source_dir: "" });
  const { root, sync } = setup();
  fs.symlinkSync("..", path.join(root, "paper/alias"));
  for (const [file, target] of Object.entries({ bad: "alias/../sibling", a: "b", b: "..", worse: "a/../sibling" }))
    fs.symlinkSync(target, path.join(disk.root, "paper", file));
  expect((await sync()).conflicts).toEqual(["paper/bad", "paper/worse"]);
});

test.skipIf(process.platform === "win32")("a symlink rename EPERM preserves the original link", async () => {
  fs.symlinkSync("main.tex", path.join(disk.root, "paper/link"));
  const { root } = setup();
  fs.unlinkSync(path.join(disk.root, "paper/link"));
  fs.symlinkSync("sections/method.tex", path.join(disk.root, "paper/link"));
  const rename = fs.renameSync;
  vi.spyOn(fs, "renameSync").mockImplementation((src, dest) => {
    if (dest === path.join(root, "paper/link")) throw Object.assign(new Error("rename denied"), { code: "EPERM" });
    rename(src, dest);
  });
  const plan = new SyncFiles(root, [{
    file: "paper/link", before: inspectPath(root, "paper/link").before,
    desired: { kind: "symlink", target: "sections/method.tex" },
  }], "auto");
  expect(() => plan.apply()).toThrow(/rename denied/);
  expect(fs.readlinkSync(path.join(root, "paper/link"))).toBe("main.tex");
});

test("preview includes tracked generated files and exact paths with whitespace", async () => {
  disk.write("paper/refs.bbl", "before\n");
  disk.repo.run(["add", "-f", "paper/refs.bbl"]);
  disk.repo.run(["commit", "-qm", "bibliography"]);
  const { app, sync } = setup();
  expect((await app.sync.preview("target")).files).toEqual([]);
  disk.write("paper/refs.bbl", "updated\n");
  expect((await app.sync.preview("target")).files).toEqual(["paper/refs.bbl"]);
  const names = ["paper/with space.tex", ...(process.platform === "win32" ? [] : ["paper/with\ttab.tex"])];
  for (const file of names) disk.write(file, file + "\n");
  const preview = await app.sync.preview("target", true);
  for (const file of names) expect(preview.diffs?.[file]?.diff).toContain("+" + file);
  expect((await sync()).files.sort()).toEqual(preview.files);
});

test("case-only parent renames restore exact spelling on failure and succeed on retry", async () => {
  const { app, root, sync } = setup();
  disk.repo.run(["mv", "paper/sections", "paper/tmp"]);
  disk.repo.run(["mv", "paper/tmp", "paper/Sections"]);
  disk.repo.run(["commit", "-qm", "case"]);
  vi.spyOn(app.repo, "updateDirectRefsAsync").mockRejectedValueOnce(new Error("ref failed"));
  await expect(sync()).rejects.toThrow(/ref failed/);
  expect(fs.readdirSync(path.join(root, "paper"))).toContain("sections");
  expect(disk.read(METHOD, root)).toContain("Method sentence");
  expect((await sync()).status).toBe("synced");
  expect(fs.readdirSync(path.join(root, "paper"))).toContain("Sections");
  expect(disk.read("paper/Sections/method.tex", root)).toContain("Method sentence");
});

test.skipIf(process.platform !== "linux").each([0o750, 0o2750, 0o1777, 0o3770])("rollback restores directory mode %i despite a restrictive umask", async mode => {
  const { app, root, sync } = setup();
  const dir = path.join(root, "paper/sections");
  fs.chmodSync(dir, mode);
  fs.rmSync(path.join(disk.root, "paper/sections"), { recursive: true });
  disk.write("paper/sections", "replacement");
  fs.writeFileSync(path.join(app.repo.gitDir(), REFS, "target/accepted.lock"), "");
  const previous = process.umask(0o077);
  try {
    await expect(sync()).rejects.toThrow(/accepted/);
    expect(disk.read(METHOD, root)).toBe(BODY);
    expect(fs.statSync(dir).mode & 0o7777).toBe(mode);
  } finally {
    process.umask(previous);
  }
});

test.skipIf(process.platform !== "linux").each([0o1640, 0o2750])("regular file mode %i survives rollback and content-only sync", async mode => {
  disk.repo.run(["config", "core.filemode", "true"]);
  fs.chmodSync(path.join(disk.root, METHOD), mode & 0o777);
  const { app, root, sync } = setup();
  const file = path.join(root, METHOD);
  fs.chmodSync(file, mode);
  disk.write(METHOD, "updated");
  vi.spyOn(app.repo, "updateDirectRefsAsync").mockRejectedValueOnce(new Error("ref failed"));
  await expect(sync()).rejects.toThrow(/ref failed/);
  expect(disk.read(METHOD, root)).toBe(BODY);
  expect(fs.statSync(file).mode & 0o7777).toBe(mode);
  expect((await sync()).status).toBe("synced");
  expect(disk.read(METHOD, root)).toBe("updated");
  expect(fs.statSync(file).mode & 0o7777).toBe(mode);
});

test.skipIf(process.platform !== "linux")("content-only sync preserves exact permissions under a restrictive umask", async () => {
  disk.repo.run(["config", "core.filemode", "true"]);
  fs.chmodSync(path.join(disk.root, METHOD), 0o755);
  const { root, repo, sync } = setup();
  const file = path.join(root, METHOD);
  const main = path.join(root, "paper/main.tex");
  fs.chmodSync(file, 0o744);
  // Git only looks at the owner execute bit, so this still maps to 100644.
  fs.chmodSync(main, 0o650);
  expect(repo.mode("HEAD", METHOD)).toBe("100755");
  disk.write(METHOD, "updated\n");
  disk.write("paper/main.tex", MAIN + "updated\n");
  const previous = process.umask(0o077);
  try {
    expect((await sync()).status).toBe("synced");
    expect(repo.mode("HEAD", METHOD)).toBe("100755");
    expect(disk.read(METHOD, root)).toBe("updated\n");
    expect(fs.statSync(file).mode & 0o777).toBe(0o744);
    expect(disk.read("paper/main.tex", root)).toBe(MAIN + "updated\n");
    expect(fs.statSync(main).mode & 0o777).toBe(0o650);
  } finally {
    process.umask(previous);
  }
});

test.skipIf(process.platform !== "linux")("sync preserves private files and respects umask for new files", async () => {
  disk.repo.run(["config", "core.filemode", "true"]);
  const { root, sync } = setup();
  const mode = (file: string) => fs.statSync(path.join(root, file)).mode & 0o777;
  fs.chmodSync(path.join(root, METHOD), 0o600);
  fs.chmodSync(path.join(root, "paper/main.tex"), 0o640);
  fs.chmodSync(path.join(disk.root, "paper/main.tex"), 0o755);
  disk.write(METHOD, "updated\n");
  disk.write("paper/new.tex", "new\n");
  disk.write("paper/script", "script\n");
  fs.chmodSync(path.join(disk.root, "paper/script"), 0o755);
  const previous = process.umask(0o077);
  try {
    expect((await sync()).status).toBe("synced");
    expect(mode(METHOD)).toBe(0o600);
    expect(mode("paper/main.tex")).toBe(0o750);
    expect(mode("paper/new.tex")).toBe(0o600);
    expect(mode("paper/script")).toBe(0o700);
    fs.chmodSync(path.join(disk.root, METHOD), 0o755);
    expect((await sync()).status).toBe("synced");
    expect(mode(METHOD)).toBe(0o700);
    fs.chmodSync(path.join(disk.root, METHOD), 0o644);
    expect((await sync()).status).toBe("synced");
    expect(mode(METHOD)).toBe(0o600);
  } finally {
    process.umask(previous);
  }
});

test("core.symlinks=false checks out target text and core.fileMode=false preserves local permissions", async () => {
  disk.repo.run(["config", "core.symlinks", "false"]);
  disk.repo.run(["config", "core.filemode", "false"]);
  const { root, repo, sync } = setup();
  const file = path.join(root, METHOD);
  if (process.platform !== "win32") fs.chmodSync(file, 0o750);
  const mode = fs.statSync(file).mode;
  disk.write(METHOD, "updated\n");
  disk.write("paper/link", "main.tex");
  const oid = disk.repo.hashObject(Buffer.from("main.tex"));
  disk.repo.run(["update-index", "--add", "--cacheinfo", "120000", oid, "paper/link"]);
  disk.repo.run(["commit", "-qm", "link"]);
  expect((await sync()).status).toBe("synced");
  expect(fs.statSync(file).mode).toBe(mode);
  expect(fs.lstatSync(path.join(root, "paper/link")).isFile()).toBe(true);
  expect(disk.read("paper/link", root)).toBe("main.tex");
  expect(repo.text(["ls-files", "-s", "paper/link"])).toMatch(/^120000 /);
  disk.write("paper/link", "../../outside");
  expect((await sync()).conflicts).toContain("paper/link");
  expect(disk.read("paper/link", root)).toBe("main.tex");
});

test("late staging at ref publication is protected by the locked index comparison", async () => {
  const { app, repo, root, refs, sync } = setup();
  const originalRefs = refs();
  const head = repo.rev("HEAD");
  disk.write(METHOD, "incoming");
  const update = app.repo.updateDirectRefsAsync.bind(app.repo);
  vi.spyOn(app.repo, "updateDirectRefsAsync").mockImplementationOnce(async changes => {
    await update(changes);
    disk.write("paper/draft.tex", "staged before swap", root);
    repo.run(["add", "paper/draft.tex"]);
  });
  await expect(sync()).rejects.toThrow(/changed while syncing/);
  expect(refs()).toBe(originalRefs);
  expect(repo.text(["show", ":paper/draft.tex"])).toBe("staged before swap");
  expect(repo.rev("HEAD")).toBe(head);
  expect(disk.read(METHOD, root)).toContain("Method sentence");
});

test("only a denied link creation uses the unprivileged Windows fallback", () => {
  const plan = new SyncFiles(disk.root, [{
    file: "paper/link", before: { kind: "missing" },
    desired: { kind: "symlink", target: "main.tex" },
  }], "auto");
  vi.spyOn(fs, "symlinkSync").mockImplementationOnce(() => {
    throw Object.assign(new Error("creation denied"), { code: "EPERM" });
  });
  expect(plan.apply()).toBe(true);
  expect(disk.read("paper/link")).toBe("main.tex");
  const failures: string[] = [];
  plan.rollback(failures);
  expect(failures).toEqual([]);
  expect(fs.existsSync(path.join(disk.root, "paper/link"))).toBe(false);
});

test.skipIf(process.platform !== "linux")("HEAD and index permissions survive rollback and retry under a restrictive umask", async () => {
  const { app, repo, root, refs, sync } = setup();
  const originalRefs = refs();
  const index = path.resolve(root, repo.text(["rev-parse", "--git-path", "index"]));
  const original = fs.readFileSync(index);
  const head = path.join(repo.gitDir(), "HEAD");
  fs.chmodSync(head, 0o640);
  fs.chmodSync(index, 0o640);
  disk.write(METHOD, "incoming");
  vi.spyOn(app.store, "transaction").mockImplementationOnce(() => {
    expect(repo.text(["show", ":" + METHOD])).toBe("incoming");
    throw new Error("database failed");
  });
  const previous = process.umask(0o077);
  try {
    await expect(sync()).rejects.toThrow(/database failed/);
    expect(refs()).toBe(originalRefs);
    expect(fs.readFileSync(index)).toEqual(original);
    expect(fs.statSync(index).mode & 0o7777).toBe(0o640);
    expect(fs.statSync(head).mode & 0o7777).toBe(0o640);
    expect((await sync()).status).toBe("synced");
    expect(fs.statSync(index).mode & 0o7777).toBe(0o640);
    expect(fs.statSync(head).mode & 0o7777).toBe(0o640);
    expect(repo.text(["show", ":" + METHOD])).toBe("incoming");
  } finally {
    process.umask(previous);
  }
});

for (const refName of ["base", "accepted"]) {
  for (const dangling of [false, true]) test.each([false, true])(
    `sync rejects symbolic ${refName} before mutation (dangling: ${dangling}, database failure: %s)`, async fail => {
      const { app, repo, sync } = setup();
      const ref = REFS + "target/" + refName, branch = "refs/heads/local-work";
      if (!dangling) repo.updateRef(branch, repo.commitTree(repo.treeId("HEAD"), repo.rev("HEAD"), "independent"));
      repo.run(["symbolic-ref", ref, branch]);
      const before = receiverState(app, repo);
      const branchBefore = repo.text(["rev-parse", "--verify", "-q", branch], { check: false });
      const apply = vi.spyOn(SyncFiles.prototype, "apply");
      if (fail) vi.spyOn(app.store, "transaction").mockImplementationOnce(() => { throw new Error("database failed"); });
      disk.write(METHOD, "incoming");
      await expect(sync()).rejects.toThrow(/symbolic/i);
      expect(repo.text(["rev-parse", "--verify", "-q", branch], { check: false })).toBe(branchBefore);
      expect(repo.text(["symbolic-ref", "-q", ref], { check: false })).toBe(branch);
      expect(receiverState(app, repo)).toEqual(before);
      expect(apply).not.toHaveBeenCalled();
    },
  );
}

for (const phase of ["publication", "rollback"]) {
  for (const refName of ["base", "accepted"]) test.each([false, true])(
    `symbolic ${refName} attached immediately before ${phase} is preserved (dangling: %s)`, async dangling => {
      const { app, repo, sync } = setup();
      const ref = REFS + "target/" + refName, branch = "refs/heads/local-work";
      const head = repo.rev("HEAD");
      disk.write(METHOD, "incoming");
      let branchBefore = "", otherBefore = "";
      const other = REFS + "target/" + (refName === "base" ? "accepted" : "base");
      const read = (name: string) => repo.text(["rev-parse", "--verify", "-q", name], { check: false });
      const attach = () => {
        otherBefore = read(other);
        // Use the exact expected OID to defeat a compare-and-swap alone.
        if (!dangling) repo.updateRef(branch, read(ref) || head);
        branchBefore = read(branch);
        repo.run(["symbolic-ref", ref, branch]);
      };
      if (phase === "publication") {
        const update = app.repo.updateDirectRefsAsync.bind(app.repo);
        vi.spyOn(app.repo, "updateDirectRefsAsync").mockImplementationOnce(async changes => {
          attach();
          await update(changes);
        });
      } else {
        vi.spyOn(app.store, "transaction").mockImplementationOnce(() => {
          attach();
          throw new Error("database failed");
        });
      }
      await expect(sync()).rejects.toThrow(phase === "publication" ? /symbolic|cannot lock ref|exists/i : /recovery.*task refs/i);
      expect(repo.text(["symbolic-ref", "--no-recurse", ref])).toBe(branch);
      expect(read(branch)).toBe(branchBefore);
      expect(read(other)).toBe(otherBefore);
      expect(repo.rev("HEAD")).toBe(head);
      expect(disk.read(METHOD, repo.root)).toBe(BODY);
      expect(app.tasks.get("target").base).toBe(head);
    },
  );
}

test("database rollback restores the actual task refs even when they differ from the stored revisions", async () => {
  const { app, repo, refs, sync } = setup();
  const other = repo.commitWith("HEAD", { [METHOD]: Buffer.from("other") }, "Other revision");
  repo.updateRef(REFS + "target/accepted", other);
  repo.run(["update-ref", "-d", REFS + "target/base"]);
  const originalRefs = refs();
  disk.write(METHOD, "incoming");
  vi.spyOn(app.store, "transaction").mockImplementationOnce(() => { throw new Error("database failed"); });
  await expect(sync()).rejects.toThrow(/^database failed$/);
  expect(refs()).toBe(originalRefs);
});

test("rollback never replaces a newly staged index after publication", async () => {
  const { app, repo, root, refs, sync } = setup();
  const originalRefs = refs();
  disk.write(METHOD, "incoming");
  vi.spyOn(app.store, "transaction").mockImplementationOnce(() => {
    expect(repo.text(["show", ":" + METHOD])).toBe("incoming");
    disk.write("paper/concurrent.tex", "keep staged", root);
    repo.run(["add", "paper/concurrent.tex"]);
    throw new Error("database failed");
  });
  await expect(sync()).rejects.toThrow(/database failed.*recovery.*index/i);
  expect(refs()).toBe(originalRefs);
  expect(repo.text(["show", ":paper/concurrent.tex"])).toBe("keep staged");
  expect(disk.read(METHOD, root)).toContain("Method sentence");
});

test("a directory replacement conflicts when an independent child remains", async () => {
  const { root, sync } = setup();
  disk.write("paper/sections/notes.tex", "private", root);
  fs.rmSync(path.join(disk.root, "paper/sections"), { recursive: true });
  disk.write("paper/sections", "replacement");
  expect((await sync()).conflicts).toContain("paper/sections");
  expect(disk.read("paper/sections/notes.tex", root)).toBe("private");
  expect(disk.read(METHOD, root)).toContain("Method sentence");
});

test("a missing numeric filename cannot consume the next batch blob", async () => {
  const file = "paper/a fig 2026 data.tex";
  disk.write(file, "old figure");
  disk.repo.run(["add", file]);
  disk.repo.run(["commit", "-qm", "figure"]);
  const { repo, root, sync } = setup();
  fs.unlinkSync(path.join(disk.root, file));
  disk.write(METHOD, "updated method\n");
  expect((await sync()).status).toBe("synced");
  expect(fs.existsSync(path.join(root, file))).toBe(false);
  expect(disk.read(METHOD, root)).toBe("updated method\n");
  expect(repo.text(["status", "--porcelain"])).toBe("");
});

test.each([false, true])("sync refuses an attached HEAD at the task base (accepted locked: %s)", async locked => {
  const { app, repo, root, sync } = setup();
  const { base } = app.tasks.get("target");
  repo.run(["checkout", "-b", "mybranch", base]);
  const taskRefs = () => app.repo.text(["for-each-ref", REFS + "target/"]);
  const refs = taskRefs();
  if (locked) fs.writeFileSync(path.join(app.repo.gitDir(), REFS, "target/accepted.lock"), "");
  disk.write(METHOD, "incoming");
  const index = path.resolve(root, repo.text(["rev-parse", "--git-path", "index"]));
  const original = fs.readFileSync(index);
  const apply = vi.spyOn(SyncFiles.prototype, "apply");
  await expect(sync()).rejects.toThrow(/HEAD/);
  expect(apply).not.toHaveBeenCalled();
  expect(repo.text(["symbolic-ref", "HEAD"])).toBe("refs/heads/mybranch");
  expect(repo.rev("HEAD")).toBe(base);
  expect(taskRefs()).toBe(refs);
  expect(fs.readFileSync(index)).toEqual(original);
  expect(disk.read(METHOD, root)).toBe(BODY);
});

test("sync publishes a detached HEAD with reftable storage", async context => {
  await disk.close();
  vi.stubEnv("GIT_DEFAULT_REF_FORMAT", "reftable");
  try { disk = new Fixture(); } finally { vi.unstubAllEnvs(); }
  if (disk.repo.text(["config", "--get", "extensions.refStorage"], { check: false }) !== "reftable")
    return context.skip("Git lacks reftable support");
  const { app, repo, sync } = setup();
  const base = repo.rev("HEAD");
  disk.write(METHOD, "incoming");
  vi.spyOn(app.repo, "updateDirectRefsAsync").mockRejectedValueOnce(new Error("ref failed"));
  await expect(sync()).rejects.toThrow(/^ref failed$/);
  expect(repo.rev("HEAD")).toBe(base);
  const result = await sync();
  expect(result.status).toBe("synced");
  expect(repo.rev("HEAD")).toBe(result.target);
  expect(app.tasks.get("target").base).toBe(result.target);
  expect(repo.text(["symbolic-ref", "-q", "HEAD"], { check: false })).toBe("");
  expect(repo.text(["status", "--porcelain"])).toBe("");
});

test.each(["publication", "rollback"])("a branch attached immediately before HEAD %s stays attached", async phase => {
  const { app, repo, root, sync } = setup();
  const base = repo.rev("HEAD");
  const attach = () => repo.run(["switch", "-c", "mybranch"]);
  disk.write(METHOD, "incoming");
  if (phase === "publication") {
    const apply = SyncFiles.prototype.apply;
    vi.spyOn(SyncFiles.prototype, "apply").mockImplementationOnce(function (this: SyncFiles) {
      const changed = apply.call(this);
      attach();
      return changed;
    });
  } else {
    vi.spyOn(app.repo, "updateDirectRefsAsync").mockImplementationOnce(async () => {
      attach();
      throw new Error("ref failed");
    });
  }
  await expect(sync()).rejects.toThrow(phase === "publication" ? /HEAD has moved/ : /recovery.*HEAD/i);
  expect(repo.text(["symbolic-ref", "HEAD"])).toBe("refs/heads/mybranch");
  expect(repo.text(["show", "HEAD:" + METHOD])).toBe(phase === "publication" ? BODY.trim() : "incoming");
  expect(repo.rev("refs/heads/mybranch")).toBe(repo.rev("HEAD"));
  expect(fs.existsSync(path.join(repo.gitDir(), "HEAD.lock"))).toBe(false);
  expect(app.tasks.get("target").base).toBe(base);
  expect(app.repo.rev(REFS + "target/base")).toBe(base);
  expect(disk.read(METHOD, root)).toBe(BODY);
});

test("rollback leaves a branch attached during ref publication alone", async () => {
  const { app, repo, sync } = setup();
  disk.write(METHOD, "incoming");
  vi.spyOn(app.repo, "updateDirectRefsAsync").mockImplementationOnce(async () => {
    repo.run(["branch", "mybranch", "HEAD"]);
    repo.run(["symbolic-ref", "HEAD", "refs/heads/mybranch"]);
    throw new Error("ref failed");
  });
  await expect(sync()).rejects.toThrow(/ref failed.*recovery.*HEAD/i);
  expect(repo.text(["symbolic-ref", "HEAD"])).toBe("refs/heads/mybranch");
});

test("sync refuses to move HEAD off a task-local commit", async () => {
  const { app, repo, root, sync } = setup();
  const base = app.tasks.get("target").base;
  disk.write(METHOD, "committed", root);
  repo.run(["commit", "-qam", "local edit"]);
  const head = repo.rev("HEAD");
  disk.write(METHOD, "unstaged", root);
  disk.write("paper/incoming", "new");
  await expect(sync()).rejects.toThrow(/HEAD/);
  expect(repo.rev("HEAD")).toBe(head);
  expect(app.tasks.get("target").base).toBe(base);
  expect(repo.text(["show", ":" + METHOD])).toBe("committed");
  expect(disk.read(METHOD, root)).toBe("unstaged");
  expect(fs.existsSync(path.join(root, "paper/incoming"))).toBe(false);
});
