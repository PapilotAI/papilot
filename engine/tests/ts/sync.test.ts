import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { inspectPath, SyncFiles } from "../../src/core/sync-files.ts";
import { Repo } from "../../src/core/git.ts";
import { Fixture, MAIN, METHOD } from "./helpers.ts";

let disk: Fixture;
beforeEach(() => { disk = new Fixture(); });
afterEach(async () => { vi.restoreAllMocks(); await disk.close(); });

function setup() {
  const app = disk.app();
  const task = app.tasks.create("target", "Target", [], ["paper"], true);
  const repo = new Repo(task.worktree);
  return { app, repo, root: task.worktree, sync: () => app.sync.sync(task.name) };
}

test("a parent case alias cannot replace independent work on a folding filesystem", async () => {
  const { root, sync } = setup();
  disk.write("paper/data/x.tex", "mine", root);
  disk.write("paper/Data/x.tex", "theirs");
  const folds = fs.existsSync(path.join(root, "paper/Data/x.tex"));
  expect((await sync()).status).toBe(folds ? "conflict" : "synced");
  expect(disk.read("paper/data/x.tex", root)).toBe("mine");
});

test("intent-to-add survives a sync", async () => {
  const { repo, root, sync } = setup();
  disk.write("paper/draft.tex", "draft", root);
  repo.run(["add", "-N", "paper/draft.tex"]);
  disk.write("paper/main.tex", MAIN + "incoming");
  expect((await sync()).status).toBe("synced");
  expect(repo.text(["diff", "--name-only"])).toBe("paper/draft.tex");
  expect(repo.text(["diff", "--cached", "--name-only"])).toBe("");
});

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
  vi.spyOn(app.repo, "updateRefAsync").mockImplementationOnce(async () => {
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
    vi.spyOn(app.repo, "updateRefAsync").mockRejectedValueOnce(new Error("ref failed"));
    await expect(sync()).rejects.toThrow(/ref failed/);
    expect(disk.read("paper/old", root)).toBe(link ? MAIN : "leaf");
    expect(disk.read("paper/new/deep/child", root)).toBe("child");
    expect((await sync()).status).toBe("synced");
    expect(disk.read("paper/old/deep/child", root)).toBe("nested");
    expect(disk.read("paper/new", root)).toBe(link ? MAIN : "leaf");
  });
}

test.skipIf(process.platform === "win32")("follows existing and incoming links before evaluating parent traversals", async () => {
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
  vi.spyOn(app.repo, "updateRefAsync").mockRejectedValueOnce(new Error("ref failed"));
  await expect(sync()).rejects.toThrow(/ref failed/);
  expect(fs.readdirSync(path.join(root, "paper"))).toContain("sections");
  expect(disk.read(METHOD, root)).toContain("Method sentence");
  expect((await sync()).status).toBe("synced");
  expect(fs.readdirSync(path.join(root, "paper"))).toContain("Sections");
  expect(disk.read("paper/Sections/method.tex", root)).toContain("Method sentence");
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
  const { app, repo, root, sync } = setup();
  const head = repo.rev("HEAD");
  disk.write(METHOD, "incoming");
  const update = app.repo.updateRefAsync.bind(app.repo);
  vi.spyOn(app.repo, "updateRefAsync").mockImplementationOnce(async (ref, value) => {
    await update(ref, value);
    disk.write("paper/draft.tex", "staged before swap", root);
    repo.run(["add", "paper/draft.tex"]);
  });
  await expect(sync()).rejects.toThrow(/changed while syncing/);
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

test("rollback never replaces a newly staged index after publication", async () => {
  const { app, repo, root, sync } = setup();
  disk.write(METHOD, "incoming");
  vi.spyOn(app.store, "transaction").mockImplementationOnce(() => {
    expect(repo.text(["show", ":" + METHOD])).toBe("incoming");
    disk.write("paper/concurrent.tex", "keep staged", root);
    repo.run(["add", "paper/concurrent.tex"]);
    throw new Error("database failed");
  });
  await expect(sync()).rejects.toThrow(/database failed.*recovery.*index/i);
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
