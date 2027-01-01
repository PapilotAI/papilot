import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { previewTree } from "../../src/core/checkout.ts";
import { inspectPath, SyncFiles } from "../../src/core/sync-files.ts";
import { writeSettings } from "../../src/core/config.ts";
import { REFS, Repo, TRACKED_FLAGS } from "../../src/core/git.ts";
import { BODY, Fixture, MAIN, METHOD, fakeRound } from "./helpers.ts";

let disk: Fixture;
beforeEach(() => { disk = new Fixture(); });
afterEach(async () => { vi.restoreAllMocks(); await disk.close(); });

function setup() {
  const app = disk.app();
  const task = app.tasks.create("target", "Target", [], ["paper"], true);
  const repo = new Repo(task.worktree);
  const refs = () => repo.text(["for-each-ref", REFS + "target/"]);
  return { app, repo, refs, root: task.worktree, sync: () => app.sync.sync(task.name) };
}

function receiverState(app: ReturnType<Fixture["app"]>, repo: Repo, file = METHOD) {
  return {
    bytes: disk.read(file, repo.root),
    index: fs.readFileSync(path.resolve(repo.root, repo.text(["rev-parse", "--git-path", "index"]))),
    head: repo.rev("HEAD"),
    refs: repo.text(["for-each-ref", REFS]),
    task: app.tasks.get("target"),
  };
}

test("minimal stat checks cannot hide a fixed-mtime CRLF revert from cached snapshots", async () => {
  const write = (text: string) => {
    disk.write(METHOD, text);
    fs.utimesSync(path.join(disk.root, METHOD), 1, 1);
  };
  disk.repo.run(["config", "core.checkStat", "minimal"]);
  disk.repo.run(["config", "core.trustctime", "true"]);
  disk.repo.run(["config", "core.autocrlf", "false"]);
  write("first\r\n");
  disk.repo.run(["commit", "-qam", "Store CRLF"]);
  disk.repo.run(["config", "core.autocrlf", "true"]);
  write("other!\n");
  const changed = await disk.repo.snapshotAsync(["paper"]);
  expect(disk.repo.blob(changed, METHOD)?.toString()).toBe("other!\n");
  write("first\r\n");
  expect(disk.repo.treeId(await disk.repo.snapshotAsync(["paper"]))).toBe(disk.repo.treeId("HEAD"));
});

test.each(["async", "sync"])("cached %s snapshots follow effective attributes and filter configuration", async mode => {
  const text = "Résumé.\n", bytes = Buffer.from(text, "latin1");
  disk.write(METHOD, bytes);
  fs.utimesSync(path.join(disk.root, METHOD), 1, 1);
  disk.repo.run(["commit", "-qam", "Store Latin-1"]);
  const check = async (expected: Buffer) => {
    const rev = mode === "async" ? await disk.repo.snapshotAsync(["paper"]) : disk.repo.snapshot(["paper"]);
    expect(disk.repo.blob(rev, METHOD)).toEqual(expected);
    expect(disk.repo.treeId(rev)).toBe((await disk.repo.snapshotTreeAsync(["paper"], [], "preview")).tree);
  };
  await check(bytes);
  const rules = "sections/method.tex working-tree-encoding=ISO-8859-1\n";
  disk.write("paper/.gitattributes", rules);
  await check(Buffer.from(text));
  const { app } = setup();
  expect((await app.sync.preview("target", true)).files).toEqual([]);
  fs.unlinkSync(path.join(disk.root, "paper/.gitattributes"));
  await check(bytes);
  disk.repo.run(["config", "core.attributesFile", path.join(disk.base, "attributes")]);
  disk.write("attributes", "*.tex working-tree-encoding=ISO-8859-1\n", disk.base);
  await check(Buffer.from(text));
  disk.write("attributes", "*.tex filter=case\n", disk.base);
  disk.repo.run(["config", "filter.case.clean", "cat"]);
  await check(bytes);
  disk.repo.run(["config", "filter.case.clean", "LC_ALL=C tr a-z A-Z"]);
  await check(Buffer.from("RéSUMé.\n", "latin1"));
  disk.repo.run(["config", "filter.case.clean", "cat"]);
  await check(bytes);
});

test.each([false, true])("core.ignoreStat snapshots and sync use the last disk edit (staged %s)", async staged => {
  const { app, repo, root, sync } = setup();
  const source = disk.repo;
  source.run(["config", "core.ignoreStat", "true"]);
  if (staged) {
    disk.write(METHOD, "intermediate\n");
    source.run(["add", METHOD]);
  }
  const original = source.run(TRACKED_FLAGS);
  disk.write(METHOD, "final edit\n");
  const preview = await app.sync.preview("target", true);
  const result = await sync();
  expect({ files: preview.files, status: result.status, content: disk.read(METHOD, root) })
    .toEqual({ files: [METHOD], status: "synced", content: "final edit\n" });
  expect(preview.diffs?.[METHOD].diff).toContain("+final edit");
  expect(source.treeId(source.snapshot(["paper"]))).toBe(preview.tree);
  expect(source.treeId(await source.snapshotAsync(["paper"]))).toBe(preview.tree);
  expect(source.run(TRACKED_FLAGS)).toEqual(original);
  expect(repo.text(["ls-files", "-v", "--", METHOD])).toBe("H " + METHOD);
});

test.each(["tracked", "untracked", "info"])("scoped attribute sync respects %s inherited rules", async source => {
  const file = "paper/ref.tex", text = "Résumé.\n", rule = "*.tex working-tree-encoding=ISO-8859-1\n";
  if (source === "tracked") {
    disk.write(".gitattributes", rule);
    disk.repo.run(["add", ".gitattributes"]);
    disk.repo.run(["commit", "-qm", "Set inherited encoding"]);
  }
  const { app, root, sync } = setup();
  if (source === "untracked") disk.write(".gitattributes", rule, root);
  if (source === "info") disk.write(".git/info/attributes", rule);
  disk.write(file, Buffer.from(text, "latin1"), root);
  disk.write("paper/.gitattributes", "*.png binary\n");
  expect((await sync()).status).toBe("synced");
  expect(fs.readFileSync(path.join(root, file))).toEqual(Buffer.from(text, "latin1"));
  expect(fakeRound(app, "target").units.map(unit => [unit.file, unit.new_text])).toEqual([[file, text]]);
});

test("an untracked ancestor above the source folder governs incoming additions", async () => {
  disk.repo.run(["mv", "paper", "book"]);
  disk.repo.run(["mv", "book/sections", "book/paper"]);
  disk.repo.run(["mv", "book/main.tex", "book/paper/main.tex"]);
  disk.repo.run(["commit", "-qm", "Nest paper"]);
  writeSettings(disk.root, { main: "book/paper/main.tex", source_dir: "book/paper" });
  const app = disk.app(), task = app.tasks.create("target", "Target", [], ["book/paper"], true);
  disk.write("book/.gitattributes", "*.tex working-tree-encoding=ISO-8859-1\n", task.worktree);
  disk.write("book/paper/.gitattributes", "*.png binary\n");
  disk.write("book/paper/ref.tex", "Résumé.\n");
  expect((await app.sync.sync(task.name)).status).toBe("synced");
  expect(fs.readFileSync(path.join(task.worktree, "book/paper/ref.tex"))).toEqual(Buffer.from("Résumé.\n", "latin1"));
  expect(fakeRound(app, task.name).units).toEqual([]);
});

test.each([true, false])("Apply checks out a receiver addition (accepted before sync %s)", async early => {
  const file = "paper/ref.tex", text = "Résumé.\n", bytes = Buffer.from(text, "latin1");
  const { app, root, sync } = setup();
  disk.write(file, text, root);
  if (early) await acceptChanges(app);
  disk.write("paper/.gitattributes", "*.tex working-tree-encoding=ISO-8859-1\n");
  disk.repo.run(["add", "paper/.gitattributes"]);
  disk.repo.run(["commit", "-qm", "Set scoped encoding"]);
  expect((await sync()).status).toBe("synced");
  expect(fs.readFileSync(path.join(root, file))).toEqual(bytes);
  if (!early) await acceptChanges(app);
  const preview = await app.delivery.preview("target");
  const predicted = await previewTree(disk.repo, "HEAD", preview!);
  expect(disk.repo.blob(predicted, file)?.toString()).toBe(text);
  await app.delivery.apply("target", false, "commit", "Add reference");
  expect(fs.readFileSync(path.join(disk.root, file))).toEqual(bytes);
  expect(preview?.[file]).toEqual(bytes);
  expect(disk.repo.text(["status", "--porcelain"])).toBe("");
  expect((await app.sync.preview("target", true)).ahead).toBe(false);
});

test("Apply merges canonical text, rolls back exact manuscript bytes and retries the converted journal", async () => {
  const file = "paper/a.tex", second = "paper/z.tex", text = "Résumé.\nTwo.\nThree.\nFour.\n";
  const encode = (value: string) => Buffer.from(value.replaceAll("\n", "\r\n"), "latin1");
  disk.write(".gitattributes", "*.tex working-tree-encoding=ISO-8859-1\n");
  disk.write("paper/.gitattributes", "a.tex text eol=lf\n");
  disk.write(".git/info/attributes", "a.tex eol=crlf\n");
  disk.write(file, encode(text));
  disk.repo.run(["add", "."]);
  disk.repo.run(["commit", "-qm", "Add encoded text"]);
  const { app, root } = setup();
  disk.write(file, encode(text.replace("Résumé", "Début")), root);
  disk.write(second, "New.\n", root);
  await acceptChanges(app);
  const local = text.replace("Four", "Fin");
  disk.write(file, encode(local));
  const rename = fs.renameSync;
  const fail = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (to === path.join(disk.root, second)) throw new Error("rename denied");
    rename(from, to);
  });
  await expect(app.delivery.apply("target")).rejects.toThrow(/rename denied/);
  fail.mockRestore();
  expect(fs.readFileSync(path.join(disk.root, file))).toEqual(encode(local));
  expect(fs.existsSync(path.join(disk.root, second))).toBe(false);
  expect(app.delivery.get("target")?.done).toBe(false);
  await app.delivery.apply("target");
  expect(fs.readFileSync(path.join(disk.root, file))).toEqual(encode(local.replace("Résumé", "Début")));
  expect(disk.read(second)).toBe("New.\n");
});

test("Apply rejects an unrepresentable addition before journaling or writing other files", async () => {
  const { app, root } = setup();
  disk.write("paper/a.tex", "New.\n", root);
  disk.write("paper/z.tex", "本稿\n", root);
  await acceptChanges(app);
  disk.write(".gitattributes", "*.tex working-tree-encoding=ISO-8859-1\n");
  await expect(app.delivery.apply("target")).rejects.toThrow(/checkout conversion/);
  expect(app.delivery.get("target")).toBeUndefined();
  for (const file of ["paper/a.tex", "paper/z.tex"]) expect(fs.existsSync(path.join(disk.root, file))).toBe(false);
});

test("Apply uses newly accepted attributes for both new and unchanged manuscript blobs", async () => {
  const file = "paper/ref.tex", text = "Résumé.\n", bytes = Buffer.from(text, "latin1");
  disk.write(file, text);
  disk.repo.run(["add", file]);
  disk.repo.run(["commit", "-qm", "Add reference"]);
  const { app, root } = setup();
  disk.write("paper/.gitattributes", "*.tex working-tree-encoding=ISO-8859-1\n", root);
  disk.write(file, bytes, root);
  disk.write("paper/new.tex", bytes, root);
  await acceptChanges(app);
  await app.delivery.apply("target", false, "commit", "Update encoding");
  for (const name of [file, "paper/new.tex"]) expect(fs.readFileSync(path.join(disk.root, name))).toEqual(bytes);
  expect(disk.repo.text(["status", "--porcelain"])).toBe("");
  expect((await app.sync.preview("target")).ahead).toBe(false);
});

const reference = "paper/ref.tex", encoding = "paper/.gitattributes";
const latinRule = "*.tex working-tree-encoding=ISO-8859-1\n";
const latin = (text: string) => Buffer.from(text, "latin1");

function setupReference(encoded = false) {
  if (encoded) disk.write(encoding, latinRule);
  disk.write(reference, encoded ? latin("Résumé.\n") : "Résumé.\n");
  disk.repo.run(["add", "paper"]);
  disk.repo.run(["commit", "-qm", "Add reference"]);
  return setup();
}

test.each(["workspace", "commit"] as const)("Apply (%s) converts ignored copies of staged deletions outside source_dir", async mode => {
  const file = "notes.tex", text = "Résumé.\n";
  writeSettings(disk.root, { main: "paper/main.tex", source_dir: "paper" });
  disk.write(file, text);
  disk.repo.run(["add", file]);
  disk.repo.run(["commit", "-qm", "Add root reference"]);
  const { app, root, repo } = setup();
  disk.write(".gitattributes", latinRule, root);
  repo.run(["add", ".gitattributes"]);
  disk.write(file, latin(text), root);
  await acceptChanges(app);
  disk.write(".git/info/exclude", "/notes.tex\n");
  disk.repo.run(["rm", "--cached", file]);
  const preview = await app.delivery.preview("target");
  expect(preview?.[file]).toEqual(latin(text));
  const parent = await disk.repo.snapshotAsync([""]);
  const predicted = await previewTree(disk.repo, parent, preview!);
  expect(disk.repo.blob(predicted, file)).toBeNull();
  expect(disk.repo.blob(predicted, ".gitattributes")?.toString()).toBe(latinRule);
  const fail = denyRename(path.join(disk.root, file));
  await expect(app.delivery.apply("target", false, mode, "Update encoding")).rejects.toThrow(/rename denied/);
  fail.mockRestore();
  expect(disk.read(file)).toBe(text);
  expect(fs.existsSync(path.join(disk.root, ".gitattributes"))).toBe(false);
  await app.delivery.apply("target", false, mode, "Update encoding");
  expect(disk.repo.text(["ls-files", file])).toBe("");
  disk.repo.run(["add", "-f", file]);
  expect(disk.repo.run(["show", ":" + file]).toString()).toBe(text);
});

test.each(["added", "modified"])("sync uses missing indexed receiver attributes for %s files", async change => {
  const { root, repo, sync } = setupReference(true);
  const file = change === "added" ? "paper/new.tex" : reference;
  fs.unlinkSync(path.join(root, encoding));
  const bytes = latin("Thèse.\n");
  disk.write(file, bytes);
  expect((await sync()).status).toBe("synced");
  expect(fs.readFileSync(path.join(root, file))).toEqual(bytes);
  expect(fs.existsSync(path.join(root, encoding))).toBe(false);
  expect(repo.text(["show", ":" + encoding])).toBe(latinRule.trim());
  expect(repo.text(["diff", "--", file])).toBe("");
  expect(repo.text(["status", "--porcelain"])).toBe("D " + encoding);
});

test.each([reference, METHOD])("sync after Apply of unstaged attribute deletion converts the origin when %s changes", async file => {
  const { app, root, repo, sync } = setupReference(true);
  fs.unlinkSync(path.join(root, encoding));
  await acceptChanges(app);
  await app.delivery.apply("target");
  expect((await app.sync.preview("target")).ahead).toBe(false);
  expect(repo.text(["show", ":" + encoding])).toBe(latinRule.trim());
  disk.write(file, latin("Thèse.\n"));
  const before = receiverState(app, repo, file);
  vi.spyOn(app.repo, "updateDirectRefsAsync").mockRejectedValueOnce(new Error("ref failed"));
  await expect(sync()).rejects.toThrow(/ref failed/);
  expect(receiverState(app, repo, file)).toEqual(before);
  expect(fs.readFileSync(path.join(root, reference))).toEqual(latin("Résumé.\n"));
  expect((await sync()).files).toEqual([file]);
  expect(repo.text(["ls-files", "--", encoding])).toBe("");
  expect(fs.readFileSync(path.join(root, reference))).toEqual(Buffer.from(file === reference ? "Thèse.\n" : "Résumé.\n"));
  expect(repo.text(["status", "--porcelain"])).toBe("");
  expect(fakeRound(app, "target").units).toEqual([]);
});

function denyRename(target: string) {
  const rename = fs.renameSync;
  return vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (to === target) throw new Error("rename denied");
    rename(from, to);
  });
}

test("Apply and commit protects concurrent edits to an attribute-only checkout during ref publication", async () => {
  const { app, root } = setupReference();
  disk.write(encoding, latinRule, root);
  disk.write(reference, latin("Résumé.\n"), root);
  await acceptChanges(app);
  const hook = path.join(disk.root, ".git/hooks/reference-transaction");
  fs.writeFileSync(hook, '#!/bin/sh\nif test "$1" = prepared; then echo "Author edit." > paper/ref.tex; fi\n', { mode: 0o755 });
  await expect(app.delivery.apply("target", false, "commit", "Change encoding")).rejects.toThrow(/ref\.tex changed/);
  expect(disk.read(reference)).toBe("Author edit.\n");
  expect(fs.existsSync(path.join(disk.root, encoding))).toBe(false);
  expect(app.delivery.get("target")?.done).toBe(false);
  const commit = disk.repo.rev("HEAD");
  fs.unlinkSync(hook);
  disk.write(reference, "Résumé.\n");
  await app.delivery.apply("target", false, "commit", undefined, undefined, true);
  expect(disk.repo.rev("HEAD")).toBe(commit);
  expect(fs.readFileSync(path.join(disk.root, reference))).toEqual(latin("Résumé.\n"));
  expect(disk.repo.text(["status", "--porcelain"])).toBe("");
});

test.each([
  { mode: "workspace", missing: false },
  { mode: "commit", missing: false },
  { mode: "commit", missing: true },
] as const)("Apply uses the destination index for deleted attributes ($mode, already absent: $missing)", async ({ mode, missing }) => {
  const { app, root, repo } = setupReference(true);
  repo.run(["rm", encoding]);
  disk.write(reference, "Résumé.\n", root);
  await acceptChanges(app);
  if (missing) fs.unlinkSync(path.join(disk.root, encoding));
  await app.delivery.apply("target", false, mode, "Remove encoding");
  expect(fs.existsSync(path.join(disk.root, encoding))).toBe(false);
  expect(fs.readFileSync(path.join(disk.root, reference))).toEqual(Buffer.from("Résumé.\n", mode === "commit" ? "utf8" : "latin1"));
  expect(disk.repo.text(["diff", "--", reference])).toBe("");
  expect(disk.repo.text(["status", "--porcelain"])).toBe(mode === "commit" ? "" : "D " + encoding);
});

test.each([".gitattributes", ".git/info/attributes"])("Apply retry refuses stale checkout rules from %s", async attribute => {
  const { app, root } = setup();
  disk.write(reference, "Résumé.\n", root);
  await acceptChanges(app);
  disk.write(attribute, latinRule);
  const fail = denyRename(path.join(disk.root, reference));
  await expect(app.delivery.apply("target")).rejects.toThrow(/rename denied/);
  fail.mockRestore();
  fs.unlinkSync(path.join(disk.root, attribute));
  await expect(app.delivery.apply("target")).rejects.toThrow(/checkout rules changed/);
  expect(fs.existsSync(path.join(disk.root, reference))).toBe(false);
  expect(app.delivery.get("target")?.done).toBe(false);
  disk.write(attribute, latinRule);
  await app.delivery.apply("target");
  expect(fs.readFileSync(path.join(disk.root, reference))).toEqual(latin("Résumé.\n"));
  expect((await app.sync.preview("target", true)).ahead).toBe(false);
});

test("Apply retry refuses newly affected files after an attribute override disappears", async () => {
  const { app, root } = setupReference();
  disk.write(".git/info/attributes", "*.tex !working-tree-encoding\n");
  disk.write(encoding, latinRule, root);
  await acceptChanges(app);
  const fail = denyRename(path.join(disk.root, encoding));
  await expect(app.delivery.apply("target")).rejects.toThrow(/rename denied/);
  fail.mockRestore();
  fs.unlinkSync(path.join(disk.root, ".git/info/attributes"));
  await expect(app.delivery.apply("target")).rejects.toThrow(/checkout rules changed/);
  expect(fs.existsSync(path.join(disk.root, encoding))).toBe(false);
  expect(disk.read(reference)).toBe("Résumé.\n");
});

test("merge review converts unchanged blobs affected by incoming attributes", async () => {
  const { app, root } = setupReference();
  disk.write(METHOD, BODY.replace("Method sentence 2.", "Task wording."), root);
  await acceptChanges(app);
  disk.write(METHOD, BODY.replace("Method sentence 2.", "Manuscript wording."));
  disk.write(encoding, latinRule);
  disk.write(reference, latin("Résumé.\n"));
  const fail = denyRename(path.join(root, reference));
  await expect(app.delivery.apply("target")).rejects.toThrow(/rename denied/);
  fail.mockRestore();
  expect(fs.existsSync(path.join(root, encoding))).toBe(false);
  expect(disk.read(reference, root)).toBe("Résumé.\n");
  expect((await app.delivery.apply("target")).reconciliation?.ready).toBe(true);
  expect(fs.readFileSync(path.join(root, reference))).toEqual(latin("Résumé.\n"));
  await app.delivery.apply("target", true);
  expect(app.reconciliation.get("target")).toBeUndefined();
});

test("Latin-1 conflicts reach merge review and allow subsequent sync", async () => {
  const { app, root, repo, sync } = setupReference(true);
  disk.write("paper/other.tex", "Unrelated.\n");
  expect((await sync()).status).toBe("synced");
  disk.write(reference, latin("Début.\n"), root);
  await acceptChanges(app);
  disk.write(reference, latin("Thèse.\n"));
  expect((await app.delivery.apply("target")).reconciliation?.ready).toBe(true);
  expect(fs.readFileSync(path.join(root, reference))).toEqual(latin("Thèse.\n"));
  expect((await app.delivery.apply("target")).reconciliation?.ready).toBe(true);
  await app.delivery.apply("target", true);
  expect(app.reconciliation.get("target")).toBeUndefined();
  disk.write("paper/other.tex", "Another edit.\n");
  expect((await sync()).status).toBe("synced");
  expect(fs.readFileSync(path.join(root, reference))).toEqual(latin("Thèse.\n"));
  expect(repo.text(["status", "--porcelain"])).toBe("");
  expect((await app.sync.preview("target", true)).ahead).toBe(false);
});

test.skipIf(process.platform === "win32")("Apply rollback restores deleted Latin-1 bytes and permissions under umask 0077", async () => {
  const { app, root } = setupReference(true);
  const target = path.join(disk.root, reference);
  fs.chmodSync(target, 0o755);
  fs.unlinkSync(path.join(root, reference));
  disk.write("paper/z/new.tex", "New.\n", root);
  await acceptChanges(app);
  const rename = fs.renameSync;
  vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (to === path.join(disk.root, "paper/z/new.tex")) {
      expect(fs.existsSync(target)).toBe(false);
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    }
    rename(from, to);
  });
  const mask = process.umask(0o077);
  try { await expect(app.delivery.apply("target")).rejects.toThrow(/EACCES/); }
  finally { process.umask(mask); }
  expect(fs.readFileSync(target)).toEqual(latin("Résumé.\n"));
  expect(fs.statSync(target).mode & 0o7777).toBe(0o755);
});

test.each([true, false])("attribute-only encoding change (Latin-1 %s) converts clean and edited files atomically", async latin => {
  const file = "paper/ref.tex", edited = "paper/local.tex", attributes = "paper/.gitattributes";
  const rule = "*.tex working-tree-encoding=ISO-8859-1\n";
  const encode = (text: string, latin: boolean) => Buffer.from(text, latin ? "latin1" : "utf8");
  const original = "Résumé.\n", local = "Révision.\n";
  if (!latin) disk.write(attributes, rule);
  for (const name of [file, edited]) disk.write(name, encode(original, !latin));
  disk.repo.run(["add", "."]);
  disk.repo.run(["commit", "-qm", "Add references"]);
  const { app, repo, root, sync } = setup();
  const bytes = (name: string) => fs.readFileSync(path.join(root, name));
  if (latin) disk.write(attributes, rule);
  else fs.unlinkSync(path.join(disk.root, attributes));
  for (const name of [file, edited]) disk.write(name, encode(original, latin));
  disk.repo.run(["add", "."]);
  expect((await app.sync.preview("target")).files).toEqual([attributes]);
  const before = receiverState(app, repo, file);
  vi.spyOn(app.repo, "updateDirectRefsAsync").mockRejectedValueOnce(new Error("ref failed"));
  await expect(sync()).rejects.toThrow(/ref failed/);
  expect(receiverState(app, repo, file)).toEqual(before);
  expect(bytes(file)).toEqual(encode(original, !latin));
  expect(fs.existsSync(path.join(root, attributes))).toBe(!latin);
  expect((await sync()).status).toBe("synced");
  expect(bytes(file).toString("hex")).toBe(latin ? "52e973756de92e0a" : "52c3a973756dc3a92e0a");
  expect(repo.text(["status", "--porcelain"])).toBe("");
  expect(fakeRound(app, "target").units).toEqual([]);

  // Reverse the rule with separate staged and unstaged edits.
  disk.write(edited, encode("Début.\n", latin), root);
  repo.run(["add", edited]);
  disk.write(edited, encode(local, latin), root);
  if (latin) fs.unlinkSync(path.join(disk.root, attributes));
  else disk.write(attributes, rule);
  for (const name of [file, edited]) disk.write(name, encode(original, !latin));
  disk.repo.run(["add", "."]);
  expect((await sync()).status).toBe("synced");
  expect(bytes(edited)).toEqual(encode(local, !latin));
  expect(repo.text(["status", "--porcelain"])).toBe("MM " + edited);
  expect(repo.text(["show", ":" + edited])).toBe("Début.");
  expect(repo.text(["diff", "--", edited])).toContain("+Révision.");
});

test.each([true, false])("root encoding change converts staged deletions outside source_dir (adding %s)", async adding => {
  const file = "notes.tex", attributes = ".gitattributes", text = "Résumé.\n";
  const bytes = (encoded: boolean) => Buffer.from(text, encoded ? "latin1" : "utf8");
  writeSettings(disk.root, { main: "paper/main.tex", source_dir: "paper" });
  if (!adding) disk.write(attributes, latinRule);
  disk.write(file, bytes(!adding));
  disk.repo.run(["add", "."]);
  disk.repo.run(["commit", "-qm", "Add root reference"]);
  const { app, root, repo, sync } = setup();
  if (adding) {
    disk.write(attributes, latinRule);
    disk.write(file, bytes(true));
    disk.repo.run(["add", attributes]);
  } else {
    fs.unlinkSync(path.join(root, attributes));
    await acceptChanges(app);
    await app.delivery.apply("target");
    expect(repo.text(["show", ":" + attributes])).toBe(latinRule.trim());
  }
  repo.run(["rm", "--cached", file]);
  disk.write("drafts/local.tex", bytes(!adding), root);
  disk.write("drafts/keep/.gitattributes", "*.tex !working-tree-encoding\n", root);
  disk.write("drafts/keep/utf8.tex", bytes(false), root);
  disk.write(METHOD, "Unrelated edit.\n");
  const read = () => fs.readFileSync(path.join(root, file));
  const before = receiverState(app, repo, file);
  vi.spyOn(app.repo, "updateDirectRefsAsync").mockRejectedValueOnce(new Error("ref failed"));
  await expect(sync()).rejects.toThrow(/ref failed/);
  expect(receiverState(app, repo, file)).toEqual(before);
  expect(read()).toEqual(bytes(!adding));
  expect(fs.readFileSync(path.join(root, "drafts/local.tex"))).toEqual(bytes(!adding));
  expect((await sync()).status).toBe("synced");
  expect(read()).toEqual(bytes(adding));
  expect(fs.readFileSync(path.join(root, "drafts/local.tex"))).toEqual(bytes(adding));
  expect(fs.readFileSync(path.join(root, "drafts/keep/utf8.tex"))).toEqual(bytes(false));
  expect(repo.text(["ls-files", "drafts"])).toBe("");
  expect(repo.text(["ls-files", attributes])).toBe(adding ? attributes : "");
  expect(repo.text(["status", "--porcelain", "--", file])).toBe(`D  ${file}\n?? ${file}`);
});

test.each(["accepted", "untracked", "staged deletion"])("attribute changes convert a receiver file outside the index (%s)", async state => {
  const file = "paper/ref.tex", attributes = "paper/.gitattributes", text = "Résumé.\n";
  if (state === "staged deletion") {
    disk.write(file, text);
    disk.repo.run(["add", file]);
    disk.repo.run(["commit", "-qm", "Add reference"]);
  }
  const { app, repo, root, sync } = setup();
  if (state === "staged deletion") repo.run(["rm", "--cached", file]);
  else disk.write(file, text, root);
  if (state === "accepted") await acceptChanges(app);
  skipMethod(repo, "manual");
  const bytes = () => fs.readFileSync(path.join(root, file));
  const status = () => repo.text(["status", "--porcelain", "--", file]);
  const staging = status();
  expect(staging).toBe(state === "staged deletion" ? `D  ${file}\n?? ${file}` : "?? " + file);
  const before = receiverState(app, repo, file);
  disk.write(attributes, "*.tex working-tree-encoding=ISO-8859-1\n");
  if (state === "staged deletion") disk.write(file, Buffer.from(text, "latin1"));
  expect((await app.sync.preview("target")).files).toEqual([attributes]);
  vi.spyOn(app.repo, "updateDirectRefsAsync").mockRejectedValueOnce(new Error("ref failed"));
  await expect(sync()).rejects.toThrow(/ref failed/);
  expect(bytes()).toEqual(Buffer.from(text));
  expect(receiverState(app, repo, file)).toEqual(before);
  expect(fs.existsSync(path.join(root, attributes))).toBe(false);
  expect((await sync()).status).toBe("synced");
  expect(bytes().toString("hex")).toBe("52e973756de92e0a");
  expect(status()).toBe(staging);
  expect(repo.text(["ls-files", file])).toBe("");
  expect(fs.existsSync(path.join(root, METHOD))).toBe(false);
  expect(repo.text(["ls-files", "-v", METHOD])).toBe("S " + METHOD);
  const round = fakeRound(app, "target");
  expect(repo.blob(round.after, file)).toEqual(Buffer.from(text));
  // Only the unreviewed addition should appear in a subsequent round.
  expect(round.units.map(unit => [unit.file, unit.status, unit.new_text]))
    .toEqual(state === "untracked" ? [[file, "added", text]] : []);
});

test.each([METHOD, "paper/untracked.tex", "outside/untracked.tex"])("attribute-only encoding change rejects unrepresentable receiver edits to %s before publication", async file => {
  const { app, repo, root, sync } = setup();
  disk.write(file, "本稿\n", root);
  const before = receiverState(app, repo, file);
  disk.write(".gitattributes", file + " working-tree-encoding=ISO-8859-1\n");
  disk.repo.run(["add", ".gitattributes"]);
  await expect(sync()).rejects.toThrow(/checkout conversion/);
  expect(receiverState(app, repo, file)).toEqual(before);
  expect(fs.existsSync(path.join(root, ".gitattributes"))).toBe(false);
});

test.each(["filter removal", "edit", "executable", "filter removal and edit", "deletion"])("a lossy clean filter cannot hide a draft during %s", async change => {
  disk.repo.run(["config", "filter.notes.clean", "sed '/^Private/d'"]);
  disk.write(".gitattributes", "*.tex filter=notes\n");
  disk.repo.run(["add", ".gitattributes"]);
  disk.repo.run(["commit", "-qm", "Set notes filter"]);
  const { app, repo, root, sync } = setup();
  disk.write(METHOD, BODY + "Private draft.\n", root);
  const before = receiverState(app, repo);
  if (change.includes("filter removal")) disk.repo.run(["rm", "-q", ".gitattributes"]);
  if (change.includes("edit")) disk.write(METHOD, BODY.replace("Method sentence 1.", "Incoming."));
  if (change === "executable") {
    disk.repo.run(["config", "core.fileMode", "false"]);
    disk.repo.run(["update-index", "--chmod=+x", METHOD]);
  }
  if (change === "deletion") disk.repo.run(["rm", "-q", METHOD]);
  expect(await sync()).toMatchObject({ status: "conflict", conflicts: [METHOD] });
  expect(fs.readFileSync(path.join(root, METHOD))).toEqual(Buffer.from(BODY + "Private draft.\n"));
  expect(disk.read(".gitattributes", root)).toBe("*.tex filter=notes\n");
  expect(receiverState(app, repo)).toEqual(before);
});

test("clean CRLF manuscript stays up to date with core.autocrlf", async () => {
  const git = (...args: string[]) => execFileSync("git", ["-C", disk.root, ...args]);
  git("config", "core.autocrlf", "true");
  disk.write(METHOD, BODY.replaceAll("\n", "\r\n"));
  const past = new Date(Date.now() - 5000);
  fs.utimesSync(path.join(disk.root, METHOD), past, past);
  git("add", "--all");
  git("update-index", "--refresh");
  expect(git("status", "--porcelain").toString()).toBe("");
  const { app, repo, sync } = setup();
  const head = repo.rev("HEAD");
  expect(repo.blob(head, METHOD)?.toString()).toBe(BODY);
  expect((await app.sync.preview("target", true)).ahead).toBe(false);
  expect((await sync()).status).toBe("up_to_date");
  expect(repo.rev("HEAD")).toBe(head);
});

test("sync removes a CRLF checkout of .gitattributes whose staged blob uses LF", async () => {
  disk.repo.run(["config", "core.autocrlf", "true"]);
  disk.write(encoding, "*.tex text\n");
  disk.repo.run(["add", encoding]);
  disk.repo.run(["commit", "-qm", "Add text rule"]);
  const { repo, root, sync } = setup();
  expect(disk.read(encoding, root)).toBe("*.tex text\r\n");
  expect(repo.run(["show", ":" + encoding]).toString()).toBe("*.tex text\n");
  disk.repo.run(["rm", encoding]);
  expect((await sync()).status).toBe("synced");
  expect(fs.existsSync(path.join(root, encoding))).toBe(false);
  expect(repo.text(["status", "--porcelain"])).toBe("");
});

test("sync preserves CRLF stored in the index before enabling core.autocrlf", async () => {
  const original = BODY.replaceAll("\n", "\r\n");
  disk.repo.run(["config", "core.autocrlf", "false"]);
  disk.write(METHOD, original);
  disk.repo.run(["commit", "-qam", "Store CRLF"]);
  disk.repo.run(["config", "core.autocrlf", "true"]);
  const { app, repo, root, sync } = setup();
  const edited = original.replace("Method sentence 2.", "Revised.");
  disk.write(METHOD, edited);
  expect(await app.sync.preview("target", true)).toMatchObject({ files: [METHOD], added: 1, removed: 1 });
  expect((await sync()).status).toBe("synced");
  expect(disk.read(METHOD, root)).toBe(edited);
  expect(repo.run(["show", ":" + METHOD]).toString()).toBe(edited);
  expect(repo.text(["status", "--porcelain"])).toBe("");
});

test("receiver worktree core.autocrlf matches native checkout", async () => {
  const { app, repo, root, sync } = setup();
  repo.run(["config", "extensions.worktreeConfig", "true"]);
  repo.run(["config", "--worktree", "core.autocrlf", "true"]);
  disk.write(METHOD, "Updated.\n");
  expect((await sync()).status).toBe("synced");
  const expected = execFileSync("git", ["-C", root, "cat-file", "--filters", "HEAD:" + METHOD]);
  expect(expected.toString()).toBe("Updated.\r\n");
  expect(fs.readFileSync(path.join(root, METHOD))).toEqual(expected);
  expect(repo.text(["status", "--porcelain"])).toBe("");
  expect(fakeRound(app, "target").units).toEqual([]);
});

test.each(["added", "modified", "merged"])("checkout conversions for %s Latin-1 files", async change => {
  const file = "paper/references.tex";
  const eol = change === "merged" ? " text eol=crlf" : "";
  const encode = (text: string) => Buffer.from(eol ? text.replaceAll("\n", "\r\n") : text, "latin1");
  const original = "Café.\nOne.\nTwo.\nThree.\nFin.\n";
  disk.write(".gitattributes", file + " working-tree-encoding=ISO-8859-1" + eol + "\n");
  if (change !== "added") disk.write(file, encode(original));
  disk.repo.run(["add", "."]);
  disk.repo.run(["commit", "-qm", "Set checkout encoding"]);
  const { app, repo, root, sync } = setup();
  const destination = path.join(root, file);
  const incoming = change === "added" ? "Résumé.\n" : original.replace("Café.", "Résumé.");
  disk.write(file, encode(incoming));
  disk.repo.run(["add", file]);
  if (change === "merged") {
    disk.write(file, encode(original.replace("Fin.", "Terminé.")), root);
    await acceptChanges(app);
  }
  if (change !== "added") {
    const before = fs.readFileSync(destination);
    vi.spyOn(app.repo, "updateDirectRefsAsync").mockRejectedValueOnce(new Error("ref failed"));
    await expect(sync()).rejects.toThrow(/ref failed/);
    expect(fs.readFileSync(destination)).toEqual(before);
  }
  expect((await sync()).status).toBe("synced");
  const expected = change === "merged" ? incoming.replace("Fin.", "Terminé.") : incoming;
  expect(fs.readFileSync(destination)).toEqual(encode(expected));
  expect(repo.text(["status", "--porcelain"])).toBe(change === "merged" ? "M " + file : "");
  // The only possible local diff is the receiver's already accepted edit.
  expect(repo.run(["show", "HEAD:" + file]).toString()).toBe(incoming);
  expect(repo.text(["diff", "--name-only", app.tasks.get("target").accepted])).toBe("");
  expect(fakeRound(app, "target").units).toEqual([]);
  repo.run(["fsck"]);
});

test("checkout conversions use incoming attributes and the receiver's Git filters", async () => {
  const { app, repo, root, sync } = setup();
  const file = "paper/notes.tex";
  disk.write(".gitattributes", file + " ident text eol=crlf filter=notes\n");
  disk.repo.run(["config", "filter.notes.clean", "sed 's/^Note: //'"]);
  disk.repo.run(["config", "filter.notes.smudge", "sed 's/^/Note: /'"]);
  disk.write(file, "Note: $Id$\n");
  disk.repo.run(["add", ".gitattributes", file]);
  expect((await sync()).status).toBe("synced");
  const oid = repo.text(["rev-parse", "HEAD:" + file]);
  expect(disk.read(file, root)).toBe(`Note: $Id: ${oid} $\r\n`);
  expect(repo.text(["status", "--porcelain"])).toBe("");
  expect(fakeRound(app, "target").units).toEqual([]);
});

test.each(["\n", "\r\n"])("checkout conversions reject lossy filters before changing the receiver (%j)", async eol => {
  disk.repo.run(["config", "core.autocrlf", "false"]);
  disk.write(METHOD, BODY.replaceAll("\n", eol));
  disk.write(".gitattributes", METHOD + " filter=lossy\n");
  disk.repo.run(["add", ".gitattributes"]);
  disk.repo.run(["commit", "-qam", "Assign filter"]);
  disk.repo.run(["config", "core.autocrlf", "true"]);
  const { app, repo, sync } = setup();
  repo.run(["config", "filter.lossy.smudge", "sed s/incoming/lost/"]);
  const before = receiverState(app, repo);
  disk.write(METHOD, "incoming" + eol);
  await expect(sync()).rejects.toThrow(/checkout conversion/);
  expect(receiverState(app, repo)).toEqual(before);
});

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
function skipMethod(repo: Repo, kind: string) {
  if (kind === "sparse") {
    repo.run(["sparse-checkout", "set", "--no-cone", "/paper/main.tex", "/.gitignore"]);
  } else {
    if (kind === "combined" || kind === "assume") repo.run(["update-index", "--assume-unchanged", METHOD]);
    if (kind !== "assume") repo.run(["update-index", "--skip-worktree", METHOD]);
    fs.unlinkSync(path.join(repo.root, METHOD));
  }
}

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

async function acceptChanges(app: ReturnType<Fixture["app"]>) {
  const round = fakeRound(app, "target");
  await app.review.decide("target", {
    id: crypto.randomUUID(), action: "accept", round: round.number, changes: round.units.map(unit => unit.id),
  });
}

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
