import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { beforeEach, expect, test, vi } from "vitest";
import { previewTree } from "../../src/core/checkout.ts";
import { writeSettings } from "../../src/core/config.ts";
import { TRACKED_FLAGS } from "../../src/core/git.ts";
import { BODY, Fixture, METHOD, fakeRound } from "./helpers.ts";
import { acceptChanges, skipMethod, syncFixture } from "./sync-fixture.ts";

let disk: Fixture;
beforeEach(() => { disk = new Fixture(); });
const { setup, receiverState } = syncFixture(() => disk);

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

// Keep Git's CRLF bytes intact through Git for Windows' text-mode sed.
const sed = process.platform === "win32" ? "sed -b" : "sed";

test("checkout conversions use incoming attributes and the receiver's Git filters", async () => {
  const { app, repo, root, sync } = setup();
  const file = "paper/notes.tex";
  disk.write(".gitattributes", file + " ident text eol=crlf filter=notes\n");
  disk.repo.run(["config", "filter.notes.clean", `${sed} 's/^Note: //'`]);
  disk.repo.run(["config", "filter.notes.smudge", `${sed} 's/^/Note: /'`]);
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
  repo.run(["config", "filter.lossy.smudge", `${sed} s/incoming/lost/`]);
  const before = receiverState(app, repo);
  disk.write(METHOD, "incoming" + eol);
  await expect(sync()).rejects.toThrow(/checkout conversion/);
  expect(receiverState(app, repo)).toEqual(before);
});
