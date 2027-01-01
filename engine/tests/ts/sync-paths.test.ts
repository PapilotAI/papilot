import fs from "node:fs";
import path from "node:path";
import { beforeEach, expect, test, vi } from "vitest";
import { writeSettings } from "../../src/core/config.ts";
import { Repo } from "../../src/core/git.ts";
import { BODY, Fixture, MAIN, METHOD } from "./helpers.ts";
import { acceptChanges, syncFixture } from "./sync-fixture.ts";

let disk: Fixture;
beforeEach(() => { disk = new Fixture(); });
const { setup } = syncFixture(() => disk);

for (const intent of [false, true]) {
  for (const [local, incoming] of [["paper/p", "paper/p/sub"], ["paper/p/sub", "paper/p"]]) {
    test(`index-only ${intent ? "intent" : "staging"} at ${local} blocks ${incoming}`, async () => {
      const { repo, root, sync } = setup();
      disk.write(local, "local", root);
      repo.run(["add", ...(intent ? ["-N"] : []), local]);
      fs.rmSync(path.join(root, "paper/p"), { recursive: true });
      const indexPath = path.resolve(root, repo.text(["rev-parse", "--git-path", "index"]));
      const before = fs.readFileSync(indexPath);
      disk.write(incoming, "incoming");
      expect((await sync()).conflicts).toContain(incoming);
      expect(fs.readFileSync(indexPath).equals(before)).toBe(true);
      expect(fs.existsSync(path.join(root, "paper/p"))).toBe(false);
    });
  }
}

test.skipIf(process.platform === "win32")("an incoming alias cannot redirect an existing local link outside the task", async () => {
  const alias = path.join(disk.root, "paper/alias");
  fs.symlinkSync("sections", alias);
  disk.repo.run(["add", "paper/alias"]);
  disk.repo.run(["commit", "-qm", "alias"]);
  const { root, sync } = setup();
  fs.symlinkSync("alias/../sibling", path.join(root, "paper/reference"));
  fs.unlinkSync(alias);
  fs.symlinkSync("..", alias);
  expect((await sync()).conflicts).toContain("paper/reference");
  expect(fs.readlinkSync(path.join(root, "paper/alias"))).toBe("sections");
});

test("text checkouts resolve links from earlier syncs before parent traversals", async () => {
  writeSettings(disk.root, { source_dir: "" });
  disk.repo.run(["config", "core.symlinks", "false"]);
  const { root, sync } = setup();
  const link = (file: string, target: string) => {
    disk.write(file, target);
    disk.repo.run(["update-index", "--add", "--cacheinfo", "120000", disk.repo.hashObject(Buffer.from(target)), file]);
    disk.repo.run(["commit", "-qm", "link"]);
  };
  link("paper/alias", "..");
  expect((await sync()).status).toBe("synced");
  expect(disk.read("paper/alias", root)).toBe("..");
  link("paper/reference", "alias/../sibling");
  expect((await sync()).conflicts).toContain("paper/reference");
  expect(fs.existsSync(path.join(root, "paper/reference"))).toBe(false);
});

test("batch reads reject malformed headers, missing terminators and extra records", () => {
  const run = vi.spyOn(disk.repo, "run");
  const header = "a".repeat(40) + " blob 3\n";
  for (const response of ["invalid blob 3\nabc\n", "unexpected missing\n", header + "ab\n", header + "abc!", header + "abc\nextra"]) {
    run.mockReturnValueOnce(Buffer.from(response));
    expect(() => disk.repo.blob("HEAD", METHOD)).toThrow(/Malformed git cat-file/);
  }
});

test.skipIf(process.platform === "win32")("a cycle through an ignored task link blocks the entire sync", async () => {
  const { root, sync } = setup();
  fs.symlinkSync("incoming", path.join(root, "paper/local.aux"));
  fs.symlinkSync("local.aux", path.join(disk.root, "paper/incoming"));
  disk.write(METHOD, "unrelated");
  expect((await sync()).conflicts).toEqual(["paper/incoming", "paper/local.aux"]);
  expect(disk.read(METHOD, root)).toContain("Method sentence");
});

test("a link leaving the document conflicts even when the index and both published revisions agree", async () => {
  disk.repo.run(["config", "core.symlinks", "false"]);
  const { repo, root, sync } = setup();
  const file = "paper/reference", target = "../sibling";
  disk.write(file, target);
  disk.repo.run(["update-index", "--add", "--cacheinfo", "120000", disk.repo.hashObject(Buffer.from(target)), file]);
  disk.repo.run(["commit", "-qm", "reference"]);
  const head = repo.rev("HEAD");
  expect((await sync()).conflicts).toEqual([file]);
  expect(repo.rev("HEAD")).toBe(head);
  expect(fs.existsSync(path.join(root, file))).toBe(false);
});

test.skipIf(process.platform === "win32")("export checks link chains against the exported folder before creating links", async () => {
  const destination = path.join(disk.base, "export");
  disk.write("sibling", "outside", disk.base);
  fs.mkdirSync(path.join(disk.root, "paper/x/y"), { recursive: true });
  fs.symlinkSync("..", path.join(disk.root, "paper/x/y/link"));
  fs.symlinkSync("x/y/link/../../sibling", path.join(disk.root, "paper/reference"));
  disk.write("sibling", "inside");
  disk.repo.run(["add", "paper", "sibling"]);
  const tree = disk.repo.text(["write-tree"]);
  await expect(disk.repo.export(tree, "paper", destination)).rejects.toThrow("outside");
  expect(fs.lstatSync(path.join(destination, "reference"), { throwIfNoEntry: false })).toBeUndefined();
  await disk.repo.export(tree, "", destination);
  expect(disk.read("paper/reference", destination)).toBe("inside");
});

test.skipIf(process.platform === "win32").each([
  { accepted: false, folder: "" }, { accepted: true, folder: "" },
  { accepted: false, folder: "paper" }, { accepted: true, folder: "paper" },
])("a staged link cannot mask an escape in the published base ($folder, accepted edit $accepted)", async ({ accepted, folder }) => {
  writeSettings(disk.root, { source_dir: folder });
  const link = "paper/x/y/link";
  fs.mkdirSync(path.join(disk.root, "paper/x/y"), { recursive: true });
  fs.symlinkSync("..", path.join(disk.root, link));
  disk.repo.run(["add", link]);
  disk.repo.run(["commit", "-qm", "link"]);
  const { app, repo, root, sync } = setup();
  fs.unlinkSync(path.join(root, link));
  fs.symlinkSync(".", path.join(root, link));
  repo.run(["add", link]);
  if (accepted) await acceptChanges(app);
  const before = app.tasks.get("target");
  fs.symlinkSync(folder ? "x/y/link/../../sibling" : "x/y/link/../../../sibling", path.join(disk.root, "paper/reference"));
  const result = await sync();
  const after = app.tasks.get("target");
  const destination = path.join(disk.base, "export");
  disk.write("sibling", "outside", disk.base);
  await disk.repo.export(after.accepted, folder, destination);
  expect(fs.existsSync(path.join(destination, folder ? "reference" : "paper/reference"))).toBe(false);
  expect(result.conflicts).toContain("paper/reference");
  expect(after).toMatchObject({ base: before.base, accepted: before.accepted });
  expect(repo.rev("HEAD")).toBe(before.base);
  expect(repo.text(["show", ":" + link])).toBe(".");
  expect(fs.lstatSync(path.join(root, "paper/reference"), { throwIfNoEntry: false })).toBeUndefined();
});

test.each([false, true].flatMap(local => [
  { legacy: false, second: false, local },
  { legacy: true, second: false, local },
  { legacy: true, second: true, local },
]))("sync after keeping the manuscript in merge review (legacy: $legacy, second review: $second, local commit: $local)", async ({ legacy, second, local }) => {
  const { app, repo, root } = setup();
  const checkout = repo.rev("HEAD");
  disk.write(METHOD, BODY.replace("Method sentence 2.", "Task wording."), root);
  if (local) repo.run(["commit", "-qam", "local wording"]);
  const head = repo.rev("HEAD");
  await acceptChanges(app);
  disk.write(METHOD, BODY.replace("Method sentence 2.", "Manuscript wording."));
  expect((await app.delivery.apply("target")).reconciliation?.ready).toBe(true);
  await app.delivery.apply("target", true);
  expect(app.reconciliation.get("target")).toBeUndefined();
  // Reopen the pre-sync schema after the merge record has been cleared.
  if (legacy) app.store.execute("ALTER TABLE tasks DROP COLUMN worktreeBase");
  const current = legacy ? disk.app() : app;
  await current.ready;
  const sync = () => current.sync.sync("target");
  if (legacy) {
    expect(current.tasks.get("target").worktreeBase).toBeNull();
    expect(current.tasks.get("target").base).not.toBe(head);
  }
  if (second) {
    // Another reconciliation after the upgrade, before the first sync.
    disk.write(METHOD, BODY.replace("Method sentence 2.", "Another proposal."), root);
    await acceptChanges(current);
    disk.write(METHOD, BODY.replace("Method sentence 2.", "Revised manuscript wording."));
    expect((await current.delivery.apply("target")).reconciliation?.ready).toBe(true);
    await current.delivery.apply("target", true);
    expect(current.reconciliation.get("target")).toBeUndefined();
    expect(current.tasks.get("target").worktreeBase).toBe(checkout);
    expect(repo.rev("HEAD")).toBe(head);
  }
  disk.write("paper/main.tex", MAIN.replace("Intro sentence 1.", "Incoming wording."));
  expect((await current.sync.preview("target")).files).toEqual(["paper/main.tex"]);
  if (local) {
    await expect(sync()).rejects.toThrow(/HEAD/);
    expect(repo.rev("HEAD")).toBe(head);
    expect(disk.read("paper/main.tex", root)).toBe(MAIN);
    return;
  }
  expect((await sync()).status).toBe("synced");
  expect(repo.rev("HEAD")).toBe(current.tasks.get("target").base);
  expect(repo.text(["status", "--porcelain"])).toBe("");
  expect(disk.read("paper/main.tex", root)).toContain("Incoming wording.");
  expect(disk.read(METHOD, root)).toBe(disk.read(METHOD));
});

for (const incoming of [METHOD, "paper/main.tex"]) {
  test(`sync from ${incoming} keeps only the staged hunk after delivery`, async () => {
    const { app, repo, root, sync } = setup();
    const delivered = BODY.replace("Method sentence 2.", "Delivered wording.");
    disk.write(METHOD, delivered, root);
    await acceptChanges(app);
    await app.delivery.apply("target");

    // Stage just sentence 15 against HEAD, leaving the delivery unstaged.
    const stage = (text: string) => text.replace("Method sentence 15.", "Staged wording.");
    disk.write(METHOD, stage(BODY), root);
    repo.run(["add", METHOD]);
    disk.write(METHOD, stage(delivered), root);
    const cachedLines = () => repo.text(["diff", "--cached", "--unified=0"]).split("\n")
      .filter(line => /^[+-](?![+-])/.test(line));
    const expected = ["-Method sentence 15.", "+Staged wording."];
    expect(cachedLines()).toEqual(expected);

    disk.write(incoming, disk.read(incoming).replace("sentence 8.", "incoming wording."));
    expect((await sync()).status).toBe("synced");
    expect(cachedLines()).toEqual(expected);
    expect(repo.text(["diff", "--name-only"])).toBe("");
    expect(disk.read(METHOD, root)).toBe(stage(disk.read(METHOD)));
    expect(disk.read(incoming, root)).toContain("incoming wording.");
  });
}

test.skipIf(process.platform === "win32")("an accepted-only link cannot form a cycle with an incoming link", async () => {
  const link = "paper/link";
  fs.symlinkSync("main.tex", path.join(disk.root, link));
  disk.repo.run(["add", link]);
  disk.repo.run(["commit", "-qm", "link"]);
  const { app, root, sync } = setup();
  fs.unlinkSync(path.join(root, link));
  fs.symlinkSync("other", path.join(root, link));
  await acceptChanges(app);
  const before = app.tasks.get("target");
  fs.unlinkSync(path.join(root, link));
  fs.symlinkSync("main.tex", path.join(root, link));
  fs.symlinkSync("link", path.join(disk.root, "paper/other"));
  expect((await sync()).conflicts).toEqual(["paper/link", "paper/other"]);
  expect(app.tasks.get("target").accepted).toBe(before.accepted);
});

for (const [local, incoming] of [["paper/p", "paper/p/sub"], ["paper/p/sub", "paper/p"]]) {
  test(`accepted-only ${local} blocks ${incoming}`, async () => {
    const { app, repo, root, sync } = setup();
    disk.write(local, "accepted", root);
    await acceptChanges(app);
    const before = app.tasks.get("target");
    fs.rmSync(path.join(root, "paper/p"), { recursive: true });
    disk.write(incoming, "incoming");
    expect((await sync()).conflicts).toContain(incoming);
    expect(app.tasks.get("target")).toMatchObject({ base: before.base, accepted: before.accepted });
    expect(repo.rev("HEAD")).toBe(before.base);
    expect(fs.existsSync(path.join(root, "paper/p"))).toBe(false);
  });
}

test("a staged __proto__ survives sync without a working copy", async () => {
  const { repo, root, sync } = setup();
  disk.write("__proto__", "keep staged", root);
  repo.run(["add", "__proto__"]);
  const staged = repo.text(["ls-files", "-s", "__proto__"]);
  fs.unlinkSync(path.join(root, "__proto__"));
  disk.write(METHOD, "incoming");
  expect((await sync()).status).toBe("synced");
  expect(repo.text(["ls-files", "-s", "__proto__"])).toBe(staged);
  expect(repo.text(["show", ":__proto__"])).toBe("keep staged");
  expect(fs.existsSync(path.join(root, "__proto__"))).toBe(false);
});

for (const embedded of [true, false]) {
  test(`preserves a staged gitlink to ${embedded ? "an embedded repository" : "an available commit"}`, async () => {
    const { repo, root, sync } = setup();
    const file = "paper/vendor";
    if (embedded) {
      disk.write(file + "/readme", "embedded", root);
      const nested = new Repo(path.join(root, file));
      nested.run(["init", "-q"]);
      nested.run(["add", "."]);
      nested.run(["-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-qm", "embedded"]);
      repo.run(["add", file]);
    } else {
      repo.run(["update-index", "--add", "--cacheinfo", "160000", repo.rev("HEAD"), file]);
    }
    const staged = repo.text(["ls-files", "-s", file]);
    expect(staged).toMatch(/^160000 /);
    const blobs = await repo.blobsAsync(repo.text(["write-tree"]), [file, "paper/main.tex"]);
    expect(blobs[file]).toBeNull();
    expect(blobs["paper/main.tex"]?.toString()).toBe(MAIN);
    disk.write(METHOD, "incoming");
    expect((await sync()).status).toBe("synced");
    expect(repo.text(["ls-files", "-s", file])).toBe(staged);
  });
}

test.each(["none", "all"])("incoming files conflict with staged gitlinks with diff.ignoreSubmodules=%s", async ignore => {
  const { repo, root, sync } = setup();
  repo.run(["config", "diff.ignoreSubmodules", ignore]);
  const head = repo.rev("HEAD");
  const file = "paper/vendor";
  repo.run(["update-index", "--add", "--cacheinfo", "160000", repo.rev("HEAD"), file]);
  const staged = repo.text(["ls-files", "-s", file]);
  disk.write(file, "incoming");
  expect((await sync()).conflicts).toContain(file);
  expect(repo.text(["ls-files", "-s", file])).toBe(staged);
  expect(repo.rev("HEAD")).toBe(head);
  expect(fs.existsSync(path.join(root, file))).toBe(false);
});

test.each(["log", "diff"])("detailed gitlink previews use short patches with diff.submodule=%s", async format => {
  const { app, sync } = setup();
  const file = "notes/vendor";
  const commit = disk.repo.rev("HEAD");
  disk.repo.run(["config", "diff.submodule", format]);
  disk.repo.run(["clone", "-q", "--no-hardlinks", ".", file]);
  disk.repo.run(["add", file]);
  const preview = await app.sync.preview("target", true);
  expect(preview.diffs?.[file].diff).toContain("+Subproject commit " + commit);
  expect((await sync()).conflicts).toEqual([file]);
});

test("a directory replacing a staged rename outside the document cannot import its contents", async () => {
  writeSettings(disk.root, { main: "paper/main.tex" });
  const from = "paper/original.tex", to = "notes/new.tex";
  disk.write(from, "moved");
  disk.repo.run(["add", from]);
  disk.repo.run(["commit", "-qm", "original"]);
  const { app, root, sync } = setup();
  fs.mkdirSync(path.join(disk.root, "notes"));
  disk.repo.run(["mv", from, to]);
  fs.unlinkSync(path.join(disk.root, to));
  disk.write(to + "/draft.tex", "private");
  expect((await app.sync.preview("target")).files).toEqual([from]);
  expect(disk.repo.mode(disk.repo.snapshot(["paper"]), to)).toBeNull();
  expect(await sync()).toMatchObject({ status: "synced", files: [from] });
  expect(fs.existsSync(path.join(root, to))).toBe(false);
});

for (const link of [false, true]) {
  test.skipIf(link && process.platform === "win32")(`staged rename of a ${link ? "dangling link" : "file"} outside the document retains both paths`, async () => {
    writeSettings(disk.root, { main: "paper/main.tex" });
    const from = "paper/original.tex", to = "notes/new.tex";
    if (link) fs.symlinkSync("missing", path.join(disk.root, from));
    else disk.write(from, "moved");
    disk.repo.run(["add", from]);
    disk.repo.run(["commit", "-qm", "original"]);
    const { app, root, sync } = setup();
    fs.mkdirSync(path.join(disk.root, "notes"));
    disk.repo.run(["mv", from, to]);
    expect((await app.sync.preview("target")).files).toEqual([to, from]);
    expect(disk.repo.mode(disk.repo.snapshot(["paper"]), to)).toBe(link ? "120000" : "100644");
    expect(await sync()).toMatchObject({ status: "synced", files: [to, from] });
    expect(fs.lstatSync(path.join(root, from), { throwIfNoEntry: false })).toBeUndefined();
    expect(link ? fs.readlinkSync(path.join(root, to)) : disk.read(to, root)).toBe(link ? "missing" : "moved");
  });
}

test("preview and snapshot skip a staged child under a replacement file", async () => {
  const { app, root, sync } = setup();
  disk.write("paper/p/sub", "staged");
  disk.repo.run(["add", "paper/p/sub"]);
  fs.rmSync(path.join(disk.root, "paper/p"), { recursive: true });
  disk.write("paper/p", "replacement");
  expect((await app.sync.preview("target")).files).toEqual(["paper/p"]);
  expect((await sync()).status).toBe("synced");
  expect(disk.read("paper/p", root)).toBe("replacement");
});

test("batch reads skip size-less object records without consuming the following blob", () => {
  const oid = "a".repeat(40);
  for (const record of [oid + " submodule", oid + " missing", oid + " ambiguous", "HEAD:a\nb ambiguous"]) {
    vi.spyOn(disk.repo, "run").mockReturnValueOnce(Buffer.from(record + "\n" + oid + " blob 2\nok\n"));
    const blobs = disk.repo.blobs("HEAD", ["a\nb", METHOD]);
    expect(blobs["a\nb"]).toBeNull();
    expect(blobs[METHOD]?.toString()).toBe("ok");
  }
});

test("preview forgets an edit reverted inside snapshot capture", async () => {
  const { app, sync } = setup();
  const capture = app.repo.snapshotTreeAsync.bind(app.repo);
  vi.spyOn(app.repo, "snapshotTreeAsync").mockImplementationOnce(async (...args) => {
    disk.write(METHOD, "Temporary edit.\n");
    const snapshot = await capture(...args);
    disk.write(METHOD, BODY);
    return snapshot;
  });
  expect((await app.sync.preview("target")).files).toEqual([METHOD]);
  expect(disk.repo.text(["status", "--porcelain", "--", METHOD])).toBe("");
  expect((await app.sync.preview("target")).files).toEqual([]);
  expect((await sync()).status).toBe("up_to_date");
});

test.each(["", "--assume-unchanged", "--skip-worktree"])("preview notices a same-size replacement with the same mtime (%s)", async flag => {
  const { app, root, sync } = setup();
  if (flag) disk.repo.run(["update-index", flag, METHOD]);
  const stamp = new Date("2020-01-01");
  const preview = async (text: string) => {
    disk.write(METHOD, text);
    fs.utimesSync(path.join(disk.root, METHOD), stamp, stamp);
    return (await app.sync.preview("target", true)).diffs?.[METHOD].diff;
  };
  expect(await preview("first\n")).toContain("+first");
  expect(await preview("other\n")).toContain("+other");
  expect((await sync()).status).toBe("synced");
  expect(disk.read(METHOD, root)).toBe("other\n");
});

test.each([
  { flag: "", clear: false, minimal: true },
  { flag: "", clear: false, minimal: false },
  { flag: "--assume-unchanged", clear: true, minimal: false },
  { flag: "--skip-worktree", clear: true, minimal: false },
  { flag: "--assume-unchanged", clear: false, minimal: false },
  { flag: "--skip-worktree", clear: false, minimal: false },
])("snapshots match preview with identical stats ($flag, clear=$clear, minimal=$minimal)", async ({ flag, clear, minimal }) => {
  const stamp = new Date("2020-01-01");
  const write = (text: string) => {
    disk.write(METHOD, text);
    fs.utimesSync(path.join(disk.root, METHOD), stamp, stamp);
  };
  disk.repo.run(minimal ? ["config", "core.checkStat", "minimal"] : ["config", "core.trustctime", "false"]);
  write("first\n");
  disk.repo.run(["add", METHOD]);
  disk.repo.run(["commit", "-qm", "first"]);
  if (flag) disk.repo.run(["update-index", flag, METHOD]);
  const { app, root, sync } = setup();
  expect((await app.sync.preview("target", true)).files).toEqual([]);
  write("other\n");
  if (clear) disk.repo.run(["update-index", flag.replace("--", "--no-"), METHOD]);
  const flags = disk.repo.text(["ls-files", "-v", METHOD]);
  const preview = await app.sync.preview("target", true);
  expect(preview.diffs?.[METHOD].diff).toContain("+other");
  expect(disk.repo.treeId(disk.repo.snapshot(["paper"]))).toBe(preview.tree);
  // Give each path the original cached stats, so the synchronous snapshot
  // cannot accidentally prime the asynchronous snapshot or sync.
  const saved = path.join(disk.repo.gitDir(), "papilot", "snapshot-index");
  const restoreIndex = () => fs.copyFileSync(path.join(disk.repo.gitDir(), "index"), saved);
  restoreIndex();
  expect(disk.repo.treeId(await disk.repo.snapshotAsync(["paper"]))).toBe(preview.tree);
  restoreIndex();
  const result = await sync();
  expect(result.status).toBe("synced");
  expect(disk.repo.treeId(result.target)).toBe(preview.tree);
  expect(disk.read(METHOD, root)).toBe("other\n");
  expect(disk.repo.text(["ls-files", "-v", METHOD])).toBe(flags);

  if (!flag || clear) return;
  // A legacy cache can still have the flag after the author clears it.
  disk.repo.run(["config", "core.trustctime", "true"]);
  restoreIndex();
  disk.repo.run(["update-index", flag.replace("--", "--no-"), METHOD]);
  expect(disk.repo.treeId(await disk.repo.snapshotAsync(["paper"]))).toBe(preview.tree);
});
