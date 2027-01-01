import fs from "node:fs";
import path from "node:path";
import { beforeEach, expect, test, vi } from "vitest";
import { Repo, TRACKED_FLAGS } from "../../src/core/git.ts";
import { BODY, Fixture, MAIN, METHOD } from "./helpers.ts";
import { skipMethod, syncFixture } from "./sync-fixture.ts";

let disk: Fixture;
beforeEach(() => { disk = new Fixture(); });
const { setup, receiverState } = syncFixture(() => disk);

test.each(["manuscript", "receiver"])("preview and sync reject an unmerged %s index", async side => {
  if (side === "receiver") disk.divergeMethod();
  const { app, repo, sync } = setup();
  await app.sync.preview("target");
  if (side === "manuscript") disk.divergeMethod();
  const merging = side === "manuscript" ? disk.repo : repo;
  merging.run(["merge", "other"], { check: false });
  const stages = () => merging.text(["ls-files", "-u", "--", METHOD]);
  const unresolved = stages();
  expect(unresolved.split("\n")).toHaveLength(3);
  expect(disk.read(METHOD, merging.root)).toContain("<<<<<<< HEAD");
  const before = receiverState(app, repo);
  await expect(app.sync.preview("target")).rejects.toThrow(/Finish or abort the merge/);
  await expect(sync()).rejects.toThrow(/Finish or abort the merge/);
  if (side === "receiver") {
    disk.write("paper/main.tex", MAIN + "incoming");
    await expect(sync()).rejects.toThrow(/Finish or abort the merge/);
  }
  expect(receiverState(app, repo)).toEqual(before);
  expect(stages()).toBe(unresolved);
});

test.each(["snapshot", "snapshotAsync", "preview", "sync"])("%s rejects staging during capture", async operation => {
  disk.repo.run(["config", "core.filemode", "false"]);
  const { app, repo, sync } = setup();
  const before = receiverState(app, repo);
  let staged = false;
  const interleave = <T extends Buffer>(args: string[], result: T) => {
    if (!staged && args === TRACKED_FLAGS) {
      staged = true;
      disk.repo.run(["add", "--chmod=+x", METHOD]);
      disk.write(METHOD, "rewritten after staging\n");
    }
    return result;
  };
  const run = app.repo.run.bind(app.repo), runAsync = app.repo.runAsync.bind(app.repo);
  vi.spyOn(app.repo, "run").mockImplementation((args, options) => interleave(args, run(args, options)));
  vi.spyOn(app.repo, "runAsync").mockImplementation(async (args, options) => interleave(args, await runAsync(args, options)));
  const capture = async () => {
    if (operation === "sync") return sync();
    if (operation === "preview") return app.sync.preview("target");
    return operation === "snapshot" ? app.repo.snapshot(["paper"]) : app.repo.snapshotAsync(["paper"]);
  };
  await expect(capture()).rejects.toThrow(/Files changed while the snapshot was taken/);
  expect(staged).toBe(true);
  expect(receiverState(app, repo)).toEqual(before);
  expect((await sync()).status).toBe("synced");
  expect(repo.mode("HEAD", METHOD)).toBe("100755");
  expect(disk.read(METHOD, repo.root)).toBe("rewritten after staging\n");
});

test.each(["addition", "modification", "deletion", "typechange"])("an ignored receiver file conflicts on %s", async change => {
  const file = "paper/private.tex";
  disk.write(".gitignore", "private.tex\n");
  if (change !== "addition") {
    disk.write(file, "original");
    disk.repo.run(["add", "-f", file]);
    disk.repo.run(["commit", "-qm", "Track private file"]);
  }
  const { app, repo, root, sync } = setup();
  if (change === "deletion") {
    disk.repo.run(["rm", file]);
  } else if (change === "typechange") {
    disk.repo.run(["config", "core.symlinks", "false"]);
    disk.write(file, "main.tex");
    disk.repo.run(["update-index", "--cacheinfo", "120000", disk.repo.hashObject(Buffer.from("main.tex")), file]);
  } else {
    disk.write(file, "incoming");
    disk.repo.run(["add", "-f", file]);
  }
  if (change !== "addition") repo.run(["rm", "--cached", file]);
  disk.write(file, "local", root);
  const before = receiverState(app, repo, file);
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await sync()).toMatchObject({ status: "conflict", conflicts: [file] });
    expect(receiverState(app, repo, file)).toEqual(before);
  }
});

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

test.each([
  ["h", "--assume-unchanged"],
  ["S", "--skip-worktree"],
  ["s", "--assume-unchanged", "--skip-worktree"],
])("sync preserves index flags (%s) on merged paths and drops deleted paths", async (tag, ...flags) => {
  const removed = "paper/old note.tex";
  disk.write(removed, "obsolete");
  const { repo, root, sync } = setup();
  for (const flag of flags) repo.run(["update-index", flag, "--", METHOD, removed]);
  const marked = () => repo.text(["ls-files", "-v", "--", METHOD]);
  expect(marked()).toBe(tag + " " + METHOD);
  disk.write(METHOD, BODY.replace("sentence 1.", "local."), root);
  disk.write(METHOD, BODY.replace("sentence 15.", "incoming."));
  fs.unlinkSync(path.join(disk.root, removed));
  expect((await sync()).status).toBe("synced");
  expect(marked()).toBe(tag + " " + METHOD);
  expect(repo.text(["ls-files", "--", removed])).toBe("");
  expect(disk.read(METHOD, root)).toBe(BODY.replace("sentence 1.", "local.").replace("sentence 15.", "incoming."));
});

function compressIndex(repo: Repo) {
  repo.run(["sparse-checkout", "set", "--cone", "--sparse-index", "paper/other"]);
  expect(repo.text(["ls-files", "--sparse", "-s"])).toMatch(/^040000 .*\tpaper\/sections\/$/m);
}

function excludeSections(repo: Repo, kind: string) {
  if (kind === "cone") compressIndex(repo);
  else repo.run(["sparse-checkout", "set", "--no-cone", "/*", "!/paper/sections/"]);
}

const sparseCases = ["cone", "non-cone"].flatMap(kind =>
  ["delete", "rename", "restore", "untracked"].map(edit => ({ kind, edit })),
);
test.each(sparseCases)("sparse manuscript $edit reaches the task ($kind)", async ({ kind, edit }) => {
  const { app, repo, root, sync } = setup();
  const source = disk.repo;
  excludeSections(source, kind);
  const removed = edit === "delete" || edit === "rename";
  const added = edit === "rename" ? "paper/other/new.tex" : "paper/sections/new.tex";
  if (removed) source.run(["rm", "--sparse", METHOD]);
  if (edit === "rename") {
    disk.write(added, BODY);
    source.run(["add", added]);
  }
  if (edit === "restore") disk.write(METHOD, "restored");
  if (edit === "untracked") {
    disk.write(added, "new");
    disk.write("paper/sections/output.aux", "ignored");
  }
  const expected = edit === "rename" ? [added, METHOD] : [edit === "untracked" ? added : METHOD];
  const staged = source.text(["ls-files", "-sv"]);
  const preview = await app.sync.preview("target");
  const trees = [source.treeId(source.snapshot(["paper"])), source.treeId(await source.snapshotAsync(["paper"]))];
  const result = await sync();
  expect(preview.files).toEqual(expected);
  expect(trees).toEqual([preview.tree, preview.tree]);
  expect(result).toMatchObject({ status: "synced", files: expected });
  expect(repo.treeId("HEAD")).toBe(preview.tree);
  expect(repo.text(["write-tree"])).toBe(preview.tree);
  if (removed) expect(fs.existsSync(path.join(root, METHOD))).toBe(false);
  else expect(disk.read(METHOD, root)).toBe(edit === "restore" ? "restored" : BODY);
  if (edit === "rename" || edit === "untracked") expect(disk.read(added, root)).toBe(edit === "rename" ? BODY : "new");
  expect(source.text(["ls-files", "-sv"])).toBe(staged);
  source.run(["fsck"]);
});

test.each(["cone", "non-cone"])("sync merges edits in a restored excluded task file (%s)", async kind => {
  const { repo, root, sync } = setup();
  excludeSections(repo, kind);
  const local = BODY.replace("sentence 1.", "local.");
  disk.write(METHOD, local, root);
  const incoming = BODY.replace("sentence 15.", "incoming.");
  disk.write(METHOD, incoming);
  expect((await sync()).status).toBe("synced");
  expect(disk.read(METHOD, root)).toBe(local.replace("sentence 15.", "incoming."));
  expect(repo.run(["show", ":" + METHOD]).toString()).toBe(incoming);
  expect(repo.text(["diff", "--name-only"])).toBe(METHOD);
  repo.run(["fsck"]);
});

test.each(["+x", "-x"].flatMap(change => [false, true].map(edit => ({ change, edit }))))(
  "staged $change reaches a full checkout with core.filemode=false (content edit $edit)", async ({ change, edit }) => {
    const source = disk.repo;
    source.run(["config", "core.filemode", "false"]);
    if (change === "-x") {
      source.run(["add", "--chmod=+x", METHOD]);
      source.run(["commit", "-qm", "Make method executable"]);
    }
    const { app, repo, root, sync } = setup();
    source.run(["add", "--chmod=" + change, METHOD]);
    const bytes = edit ? BODY + "unstaged edit\n" : BODY;
    if (edit) disk.write(METHOD, bytes);
    const preview = await app.sync.preview("target");
    const trees = [source.treeId(source.snapshot(["paper"])), source.treeId(await source.snapshotAsync(["paper"]))];
    const result = await sync();
    expect(preview.files).toEqual([METHOD]);
    expect(trees).toEqual([preview.tree, preview.tree]);
    expect(result.status).toBe("synced");
    expect(repo.treeId("HEAD")).toBe(preview.tree);
    expect(repo.text(["write-tree"])).toBe(preview.tree);
    expect(repo.mode("HEAD", METHOD)).toBe(change === "+x" ? "100755" : "100644");
    expect(disk.read(METHOD, root)).toBe(bytes);
    source.run(["fsck"]);
  },
);

test.each([false, true])("compressed sparse manuscript snapshots preserve exact entries (staged executable %s)", async staged => {
  const { app } = setup();
  const repo = disk.repo;
  const expected = staged ? BODY + "staged edit\n" : BODY;
  if (staged) {
    repo.run(["config", "core.filemode", "false"]);
    disk.write(METHOD, expected);
    repo.run(["add", "--chmod=+x", METHOD]);
  }
  const tree = repo.text(["write-tree"]);
  compressIndex(repo);
  const preview = await app.sync.preview("target");
  const trees = [preview.tree, repo.treeId(repo.snapshot(["paper"])), repo.treeId(await repo.snapshotAsync(["paper"]))];
  repo.run(["fsck"]);
  for (const actual of trees) {
    expect(actual).toBe(tree);
    expect(repo.mode(actual, METHOD)).toBe(staged ? "100755" : "100644");
    expect(repo.run(["show", actual + ":" + METHOD]).toString()).toBe(expected);
  }
  expect(preview.files).toEqual(staged ? [METHOD] : []);
  expect(fs.existsSync(path.join(repo.root, METHOD))).toBe(false);
});

test("sync replaces a compressed sparse task entry exactly once", async () => {
  const { repo, root, sync } = setup();
  compressIndex(repo);
  disk.write(METHOD, "incoming");
  expect(await sync()).toMatchObject({ status: "synced", worktreeUpdated: false });
  repo.run(["fsck"]);
  const oid = repo.text(["rev-parse", "HEAD:" + METHOD]);
  expect(repo.text(["ls-files", "-sv", METHOD])).toBe(`S 100644 ${oid} 0\t${METHOD}`);
  expect(repo.text(["show", ":" + METHOD])).toBe("incoming");
  expect(fs.existsSync(path.join(root, METHOD))).toBe(false);
});

test.each(["cone", "non-cone"])("sync respects sparse rules for new task files (%s)", async kind => {
  const { repo, root, sync } = setup();
  excludeSections(repo, kind);
  const excluded = "paper/sections/new.tex", included = "paper/other/new.tex";
  disk.write(excluded, "excluded");
  disk.write(included, "included");
  expect((await sync()).status).toBe("synced");
  repo.run(["fsck"]);
  expect(repo.text(["ls-files", "-v", excluded])).toBe("S " + excluded);
  expect(repo.text(["show", ":" + excluded])).toBe("excluded");
  expect(fs.existsSync(path.join(root, excluded))).toBe(false);
  expect(repo.text(["ls-files", "-v", included])).toBe("H " + included);
  expect(disk.read(included, root)).toBe("included");
  expect(repo.text(["status", "--porcelain"])).toBe("");
});

const skipTags = { manual: "S", assume: "h", combined: "s", sparse: "S" };
const skipKinds = Object.keys(skipTags) as (keyof typeof skipTags)[];
const manuscriptCases = skipKinds.flatMap(kind => [false, true].map(staged => ({ kind, staged })));
test.each(manuscriptCases)("absent skipped manuscript files survive preview and sync ($kind, staged $staged)", async ({ kind, staged }) => {
  const expected = staged ? BODY + "staged edit\n" : BODY;
  if (staged) {
    disk.write(METHOD, expected);
    disk.repo.run(["add", METHOD]);
  }
  const { app, repo, root, sync } = setup();
  skipMethod(disk.repo, kind);
  const flags = disk.repo.text(["ls-files", "-v", METHOD]);
  expect(flags).toBe(skipTags[kind] + " " + METHOD);
  expect(disk.repo.text(["status", "--porcelain"])).toBe(staged ? "M  " + METHOD : "");
  expect((await app.sync.preview("target")).files).toEqual([]);
  disk.write("paper/main.tex", MAIN + "incoming");
  const preview = await app.sync.preview("target");
  expect(preview.files).toEqual(["paper/main.tex"]);
  expect(disk.repo.treeId(disk.repo.snapshot(["paper"]))).toBe(preview.tree);
  expect(disk.repo.treeId(await disk.repo.snapshotAsync(["paper"]))).toBe(preview.tree);
  expect((await sync()).status).toBe("synced");
  expect(disk.read(METHOD, root)).toBe(expected);
  for (const rev of ["HEAD", ""]) expect(repo.run(["show", rev + ":" + METHOD]).toString()).toBe(expected);
  expect(fs.existsSync(path.join(disk.root, METHOD))).toBe(false);
  expect(disk.repo.text(["ls-files", "-v", METHOD])).toBe(flags);
});

test.skipIf(process.platform === "win32")("an absent skipped staged type change uses the indexed mode and blob", async () => {
  const { app, repo, root, sync } = setup();
  const oid = disk.repo.hashObject(Buffer.from("../main.tex"));
  disk.repo.run(["update-index", "--cacheinfo", "120000", oid, METHOD]);
  disk.repo.run(["update-index", "--skip-worktree", METHOD]);
  fs.unlinkSync(path.join(disk.root, METHOD));
  const preview = await app.sync.preview("target");
  expect(preview.files).toEqual([METHOD]);
  expect(disk.repo.treeId(disk.repo.snapshot(["paper"]))).toBe(preview.tree);
  expect((await sync()).status).toBe("synced");
  expect(repo.mode("HEAD", METHOD)).toBe("120000");
  expect(fs.readlinkSync(path.join(root, METHOD))).toBe("../main.tex");
});

test.each(skipKinds)("sync advances an absent skipped task entry without checking it out (%s)", async kind => {
  const { app, repo, root, sync } = setup();
  const file = path.join(root, METHOD);
  skipMethod(repo, kind);
  expect(repo.text(["status", "--porcelain"])).toBe("");
  disk.write(METHOD, "incoming");
  const result = await sync();
  expect(result).toMatchObject({ status: "synced", worktreeUpdated: false });
  expect(app.tasks.get("target").base).toBe(result.target);
  expect(repo.rev("HEAD")).toBe(result.target);
  expect(repo.text(["show", ":" + METHOD])).toBe("incoming");
  expect(repo.text(["ls-files", "-v", METHOD])).toBe(skipTags[kind] + " " + METHOD);
  expect(fs.existsSync(file)).toBe(false);
  expect(repo.text(["status", "--porcelain"])).toBe("");
  expect((await sync()).status).toBe("up_to_date");
  fs.unlinkSync(path.join(disk.root, METHOD));
  expect((await sync()).status).toBe("synced");
  expect(repo.text(["ls-files", METHOD])).toBe("");
  expect(fs.existsSync(file)).toBe(false);
});

test("an incoming directory can replace an absent skipped task entry", async () => {
  const { repo, root, sync } = setup();
  skipMethod(repo, "manual");
  fs.unlinkSync(path.join(disk.root, METHOD));
  disk.write(METHOD + "/child", "incoming");
  expect((await sync()).status).toBe("synced");
  expect(repo.text(["ls-files", METHOD])).toBe(METHOD + "/child");
  expect(disk.read(METHOD + "/child", root)).toBe("incoming");
});

test("sync merges staged changes in an absent skipped task entry", async () => {
  const { repo, root, sync } = setup();
  const local = BODY.replace("sentence 1.", "local.");
  disk.write(METHOD, local, root);
  repo.run(["add", METHOD]);
  skipMethod(repo, "manual");
  disk.write(METHOD, BODY.replace("sentence 15.", "incoming."));
  expect((await sync()).status).toBe("synced");
  expect(repo.run(["show", ":" + METHOD]).toString()).toBe(local.replace("sentence 15.", "incoming."));
  expect(repo.text(["ls-files", "-v", METHOD])).toBe("S " + METHOD);
  expect(fs.existsSync(path.join(root, METHOD))).toBe(false);
});

test("a skipped task file restored during publication keeps its local bytes and original index", async () => {
  const { app, repo, root, sync } = setup();
  const base = repo.rev("HEAD");
  skipMethod(repo, "manual");
  disk.write(METHOD, "incoming");
  const update = app.repo.updateDirectRefsAsync.bind(app.repo);
  vi.spyOn(app.repo, "updateDirectRefsAsync").mockImplementationOnce(async changes => {
    disk.write(METHOD, "restored", root);
    await update(changes);
  });
  await expect(sync()).rejects.toThrow(/task changed/);
  expect(disk.read(METHOD, root)).toBe("restored");
  expect(repo.rev("HEAD")).toBe(base);
  expect(repo.run(["show", ":" + METHOD]).toString()).toBe(BODY);
  expect(repo.text(["ls-files", "-v", METHOD])).toBe("S " + METHOD);
});
