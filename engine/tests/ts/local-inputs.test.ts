import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { Builder, BuildError, type PassPreview } from "../../src/core/build.ts";
import { loadProject } from "../../src/core/config.ts";
import { realPath } from "../../src/core/files.ts";
import { buildWithLocalInputs, comparisonBuilds, manuscriptLocalInputs } from "../../src/core/local-build.ts";
import * as localFiles from "../../src/core/local-inputs.ts";
import { LocalInputUnreadable, LocalInputsChanged, SearchTrace, eligible, localInputs, parseOpened, parseRules, readLookedFor, resolveLocalInputs, searchTraced, stageLocalInputs, writeLookedFor } from "../../src/core/local-inputs.ts";
import { previewMixedBlock } from "../../src/core/mixed-preview.ts";
import { previewNoteOption } from "../../src/core/option-preview.ts";
import { view } from "../../src/core/view.ts";
import * as processTools from "../../src/core/process.ts";
import { PdfDocument } from "../../src/render/pdf.ts";
import type { BuildInfo } from "../../src/types.ts";
import { Fixture, METHOD } from "./helpers.ts";

// Builds find local inputs only where TeX reports its file searches (TeX Live).
const tex = Boolean(processTools.which("latexmk") && processTools.which("pdflatex")) && await searchTraced();
const bibtex = tex && Boolean(processTools.which("bibtex"));
// latexmk runs a hook after each TeX pass from version 4.84: passes are shown from then.
const version = tex ? /Version (\d+)\.(\d+)/.exec(processTools.run("latexmk", ["-version"]).stdout.toString()) : null;
const hooks = Boolean(version && (Number(version[1]) > 4 || (Number(version[1]) === 4 && Number(version[2]) >= 84)));
// Whether the disk the fixtures are on takes `State.tex` and `state.tex` for one file.
const insensitive = fs.existsSync(os.tmpdir().toUpperCase()) && fs.existsSync(os.tmpdir().toLowerCase());
afterEach(() => {
  vi.restoreAllMocks();
});

const paper = (body: string, preamble = "") => `\\documentclass{article}\n${preamble}\n\\begin{document}\n${body}\n\\end{document}\n`;
function text(build: BuildInfo | null) {
  const pdf = new PdfDocument(build!.pdf);
  try { return Array.from({ length: pdf.length }, (_, page) => pdf.page(page).text()).join("\n").replace(/\s+/g, " "); }
  finally { pdf.close(); }
}
// A fixture whose paper is `main`, with `ignore` added to what Git ignores.
function fixture(main: string, ignore: string[], tracked: Record<string, string | Buffer> = {}) {
  const f = new Fixture();
  f.write("paper/main.tex", main);
  f.write(".gitignore", ["*.aux", ...ignore].join("\n") + "\n");
  for (const [file, content] of Object.entries(tracked)) f.write("paper/" + file, content);
  f.repo.run(["add", "."]);
  f.repo.run(["commit", "-qm", "paper"]);
  return f;
}
const live = (f: Fixture, names: readonly string[] = []) => buildWithLocalInputs(loadProject(f.root), f.repo, "HEAD", names);
const paths = (result: { locals: { files: { path: string }[] } }) => result.locals.files.map((file) => file.path);
// A one-page PDF showing `word`, to include as a figure.
function figure(f: Fixture, word: string) {
  const folder = fs.mkdtempSync(path.join(f.base, "figure-"));
  fs.writeFileSync(path.join(folder, "figure.tex"), `\\documentclass{article}\\pagestyle{empty}\\begin{document}${word}\\end{document}`);
  processTools.run("pdflatex", ["-interaction=batchmode", "figure.tex"], { cwd: folder });
  return fs.readFileSync(path.join(folder, "figure.pdf"));
}
const lines = (trace: SearchTrace, ...list: string[]) => list.map((line) => trace.take(Buffer.from(line + "\n")));

it("keeps newly ignored contents out of task snapshots before the index deletion is committed", async () => {
  const f = new Fixture();
  try {
    const file = "paper/local.tex";
    f.write(file, "Original");
    f.repo.run(["add", file]);
    f.repo.run(["commit", "-qm", "Track local file"]);
    f.repo.run(["rm", "--cached", file]);
    f.write(".gitignore", "local.tex\nforced.tex\n");
    f.write("paper/forced.tex", "Included");
    f.repo.run(["add", "-f", "paper/forced.tex"]);
    const index = f.repo.text(["write-tree"]);
    for (const async of [false, true]) {
      f.write(file, async ? "New private version" : "Private version");
      const id = f.repo.text(["hash-object", file]);
      const snapshot = async ? await f.repo.snapshotAsync(["paper"]) : f.repo.snapshot(["paper"]);
      expect(f.repo.blob(snapshot, file)).toBeNull();
      expect(f.repo.blob(snapshot, "paper/forced.tex")?.toString()).toBe("Included");
      expect(f.repo.run(["cat-file", "--batch-check"], { input: id + "\n" }).toString().trim()).toBe(id + " missing");
      expect(f.repo.text(["write-tree"])).toBe(index);
    }
  } finally { await f.close(); }
});

it("reads the files a search could reach from TeX's search trace", () => {
  const root = path.resolve("/work/src"), cwd = path.join(root, "paper"), separator = process.platform === "win32" ? ";" : ":",
    system = process.platform === "win32" ? "C:/texmf/tex//" : "/texmf/tex//", searched = ["build", ".", "./styles//", "!!" + system].join(separator),
    trace = new SearchTrace(root, cwd, path.join(cwd, "build"));
  expect(lines(trace,
    "This is pdfTeX",
    `kdebug:kpse_find_file: searching for gen/my numbers of type tex of type tex (from TEXINPUTS environment variable)`,
    `kdebug:start generic search(files=[gen/my numbers of type tex.tex gen/my numbers of type tex], must_exist=0, find_all=0, path=${searched})`,
    `kdebug:  dir_list_search_list(files=[gen/my numbers of type tex.tex gen/my numbers of type tex], find_all=0, casefold=No)`,
    `kdebug:returning from generic search([gen/my numbers of type tex.tex gen/my numbers of type tex]) =>`,
    `kdebug:kpse_find_file: searching for ./数据/表 of type tex (from TEXINPUTS environment variable)`,
    `kdebug:start generic search(files=[./数据/表.tex ./数据/表], must_exist=0, find_all=0, path=${searched})`,
    `kdebug:kpse_find_file: searching for ../shared/macros.tex of type tex (from TEXINPUTS environment variable)`,
    `kdebug:start generic search(files=[../shared/macros.tex], must_exist=0, find_all=0, path=${searched})`,
    `kdebug:kpse_find_file: searching for ../../outside.tex of type tex (from TEXINPUTS environment variable)`,
    `kdebug:start generic search(files=[../../outside.tex], must_exist=0, find_all=0, path=${searched})`,
    `kdebug:kpse_find_file: searching for cmr10 of type tfm (from texmf.cnf)`,
    `kdebug:start search(xname=texfonts.map, must_exist=1, find_all=1, path=.${separator}${system}).`,
    `kdebug:start generic search(files=[cmr10.tfm], must_exist=1, find_all=0, path=${system})`,
  )).toEqual([false, ...Array.from({ length: 13 }, () => true)]);
  expect(trace.broken).toBe(false);
  // Names keep their spaces, and each is in every relative folder of the
  // path except the build's own output; cmr10.tfm is not sought in the paper.
  expect([...trace.names].sort()).toEqual([
    "paper/gen/my numbers of type tex", "paper/gen/my numbers of type tex.tex",
    "paper/styles//gen/my numbers of type tex", "paper/styles//gen/my numbers of type tex.tex",
    "paper/texfonts.map", "paper/数据/表", "paper/数据/表.tex", "shared/macros.tex",
  ].sort());
});

it("stops at a hit outside the project while keeping earlier local misses", () => {
  const root = path.resolve("/work/paper"), trace = new SearchTrace(root, root);
  const system = path.resolve("/texmf").split(path.sep).join("/");
  const search = ["./first", system + "//", "./last"].join(path.delimiter);
  lines(trace,
    "kdebug:start generic search(files=[plot.pdf], must_exist=1, find_all=0, path=" + search + ")",
    "kdebug:returning from generic search([plot.pdf]) => " + system + "/nested/plot.pdf");
  expect([...trace.names]).toEqual(["first/plot.pdf"]);
  lines(trace,
    "kdebug:start generic search(files=[./chapter.tex ./chapter], must_exist=0, find_all=0, path=.)",
    "kdebug:returning from generic search([./chapter.tex ./chapter]) => ./chapter.tex");
  expect([...trace.names]).toEqual(["first/plot.pdf", "chapter.tex"]);
});

it.skipIf(process.platform !== "win32")("recognizes a recursive search root with a differently cased drive", () => {
  const root = "C:/work/Paper", trace = new SearchTrace(root, root);
  lines(trace, "kdebug:start generic search(files=[missing.tex], must_exist=1, find_all=0, path=c:/work/Paper//)");
  expect([...trace.names]).toEqual([".//missing.tex"]);
});

it("does not trust a search trace with a line it cannot read", () => {
  const root = path.resolve("/work/src"), make = () => new SearchTrace(root, root);
  const cut = make();
  expect(cut.take(Buffer.from("kdebug:start generic search(files=[plot.pdf.tex plo"))).toBe(true);
  expect(cut.broken).toBe(true);
  const mixed = make();
  expect(lines(mixed, "Latexmk: applying rule kdebug:start search(xname=a, must_exist=1, find_all=1, path=.).")).toEqual([false]);
  expect(mixed.broken).toBe(true);
  const unknown = make();
  lines(unknown, "kdebug:start generic search(files=plot.pdf)");
  expect(unknown.broken).toBe(true);
  expect(unknown.names.size).toBe(0);
});

it("knows a file by either name of the build's folder, where the build reached it through a link", async () => {
  const slashes = (file: string) => file.split(path.sep).join("/");
  const alias = path.resolve("/alias/src"), disk = path.resolve("/disk/cache/src"), trace = new SearchTrace(alias, path.join(alias, "paper"), path.join(alias, "paper/build"), disk);
  lines(trace,
    `kdebug:start search(xname=${slashes(disk)}/paper/gen/table.tex, must_exist=0, find_all=0, path=.).`,
    `kdebug:start search(xname=${slashes(alias)}/paper/gen/rules.tex, must_exist=0, find_all=0, path=.).`,
    `kdebug:start search(xname=${slashes(disk)}/paper/build/main.aux, must_exist=0, find_all=0, path=.).`,
    `kdebug:start search(xname=${slashes(path.resolve("/disk/cache/other.tex"))}, must_exist=0, find_all=0, path=.).`,
    // A bare name, in folders a settings file put on the path by their names
    // from the disk's root: the document's own count, by either name.
    `kdebug:start generic search(files=[bare.tex], must_exist=0, find_all=0, path=${[
      slashes(disk) + "/paper/styles//", "!!" + slashes(alias) + "/shared", slashes(disk), slashes(disk) + "/paper/build", slashes(path.resolve("/disk/cache/texmf")) + "//",
    ].join(process.platform === "win32" ? ";" : ":")})`,
  );
  expect(trace.broken).toBe(false);
  expect([...trace.names].sort()).toEqual(["bare.tex", "paper/gen/rules.tex", "paper/gen/table.tex", "paper/styles//bare.tex", "shared/bare.tex"]);

  // The same of latexmk's record of its steps and TeX's of the files it
  // opened, which name files by the folder's name on disk.
  const f = new Fixture();
  try {
    fs.mkdirSync(path.join(f.base, "disk/src/build"), { recursive: true });
    fs.symlinkSync(path.join(f.base, "disk"), path.join(f.base, "alias"), "junction");
    const source = path.join(f.base, "alias/src"), out = path.join(source, "build");
    // Match the builder's on-disk paths even when Windows gives TEMP an 8.3 name.
    const diskSource = realPath(path.join(f.base, "disk/src")), real = (file: string) => slashes(path.join(diskSource, file));
    fs.writeFileSync(path.join(out, "main.fdb_latexmk"), [
      "# Fdb version 4",
      `["bibtex build/main"] 1798514049.9 "${real("build/main.aux")}" "${real("build/main.bbl")}" "build/main" 1798514051.1 0`,
      `  "${real("refs.bib")}" 1798514022 62 88560bc661271461c5fbeac35e0f3944 ""`,
      "  (generated)",
      "",
    ].join("\n"));
    fs.writeFileSync(path.join(out, "main.fls"), [`PWD ${real(".")}`, `INPUT ${real("numbers.tex")}`, `INPUT ${real("state.tex")}`, `OUTPUT ${real("state.tex")}`, `OUTPUT ${real("written.tex")}`, ""].join("\n"));
    fs.writeFileSync(path.join(out, "main.log"), "This is pdfTeX.\n");
    const searches = new SearchTrace(source, source, out, realPath(source));
    lines(searches, ...["state.tex", "written.tex"].map((name) => `kdebug:start search(xname=./${name}, must_exist=0, find_all=0, path=.).`));
    const found = await (new Builder(loadProject(f.root), f.repo, localInputs([])) as any).found(searches, [], source, source, out, "main", new Set(), null, "clean");
    // TeX read numbers.tex and BibTeX refs.bib; state.tex was there and is
    // replaced, so it is the build's own; of written.tex the run does not tell.
    expect(found).toEqual({ names: ["numbers.tex", "refs.bib", "written.tex"], undecided: ["written.tex"], inherited: [] });
  } finally { await f.close(); }
});

it("reads a search folder named from a network share", () => {
  const share = "//server/share/cache/src", root = path.resolve(share), trace = new SearchTrace(root, path.join(root, "paper"), path.join(root, "paper/build"));
  lines(trace, `kdebug:start generic search(files=[custom.sty], must_exist=0, find_all=0, path=${
    [share + "/styles//", share + "/paper/build", "//server/other/styles", "!!" + share + "/paper", "//"].join(process.platform === "win32" ? ";" : ":")})`);
  expect(trace.broken).toBe(false);
  // The share's own folders count, not the build's output or another share.
  expect([...trace.names].sort()).toEqual(["paper/custom.sty", "styles//custom.sty"]);
});

it("takes a file only latexmk's record names for read by a TeX run, unless the record may be of the run before", async () => {
  const f = new Fixture();
  try {
    const source = path.join(f.base, "src"), out = path.join(source, "build");
    fs.mkdirSync(out, { recursive: true });
    // TeX's messages told latexmk of rules.lua and tables.lua: TeX itself
    // opened neither, and searched for neither.
    fs.writeFileSync(path.join(out, "main.fdb_latexmk"), [
      "# Fdb version 4",
      '["pdflatex"] 1798514050.1 "main.tex" "build/main.pdf" "main" 1798514051.1 0',
      '  "main.tex" 1798514047 9 f54d3cdce95a556eb317091911845868 ""',
      '  "rules.lua" 0 -1 0 ""',
      '  "tables.lua" 0 -1 0 ""',
      "  (generated)",
      '  "build/main.aux"',
      "",
    ].join("\n"));
    fs.writeFileSync(path.join(out, "main.fls"), ["PWD " + source.split(path.sep).join("/"), "OUTPUT build/main.log", ""].join("\n"));
    fs.writeFileSync(path.join(out, "main.log"), "This is pdfTeX.\n");
    const builder = new Builder(loadProject(f.root), f.repo, localInputs([])) as any,
      found = (run: string, earlier: object[] = []) => builder.found(new SearchTrace(source, source, out), earlier, source, source, out, "main", new Set(), null, run),
      base = [{ names: ["old.tex", "rules.lua"], undecided: [], inherited: [] }], all = ["main.tex", "old.tex", "rules.lua", "tables.lua"];
    // A build from nothing: every name is of its own run, with errors or without.
    for (const run of ["clean", "past", "stopped"]) expect(await found(run)).toEqual({ names: ["main.tex", "rules.lua", "tables.lua"], undecided: [], inherited: [] });
    // One that continues a build that read rules.lua and old.tex. After a
    // run without errors latexmk names what that run read.
    expect(await found("clean", base)).toEqual({ names: all, undecided: [], inherited: ["old.tex"] });
    // After a run with errors it keeps the files of the run before too:
    // rules.lua may be one of those, tables.lua is new.
    expect(await found("past", base)).toEqual({ names: all, undecided: [], inherited: ["old.tex", "rules.lua"] });
    expect(await found("stopped", base)).toEqual({ names: all, undecided: [], inherited: [] });
  } finally { await f.close(); }
});

it("reads which files a build's steps made and which ones TeX replaced", () => {
  const rules = parseRules([
    "# Fdb version 4",
    '["bibtex build/main"] 1798514049.9 "build/main.aux" "build/main.bbl" "build/main" 1798514051.1 0',
    '  "./refs.bib" 1798514022 62 88560bc661271461c5fbeac35e0f3944 ""',
    '  "build/main.aux" 1798514050 181 e14f99ecb616f87ec1d0044835c99eb6 "pdflatex"',
    "  (generated)",
    '  "build/main.bbl"',
    '  "build/main.blg"',
    "  (rewritten before read)",
    '["pdflatex"] 1798514050.1 "main.tex" "build/main.pdf" "main" 1798514051.1 0',
    '  "my table.tex" 1798514047 9 f54d3cdce95a556eb317091911845868 ""',
    "  (generated)",
    '  "build/main.aux"',
    "  (rewritten before read)",
    "",
  ].join("\n"));
  expect(rules).toEqual([
    { source: "build/main.aux", destination: "build/main.bbl", sources: ["./refs.bib", "build/main.aux"] },
    { source: "main.tex", destination: "build/main.pdf", sources: ["my table.tex"] },
  ]);
  expect(parseRules("# Fdb version 3\n")).toBeNull();
  expect(parseRules('# Fdb version 4\n["pdflatex"] broken\n')).toBeNull();
  const opened = parseOpened([
    "PWD /work", "INPUT main.tex", "OUTPUT build/main.log", "OUTPUT build/settings.tex", "INPUT build/settings.tex",
    "INPUT build/main.aux", "OUTPUT build/main.aux", "INPUT build/main.aux", "INPUT /texmf/article.cls",
  ].join("\n"), (file) => (file.startsWith("/") ? null : file));
  expect([...opened.read]).toEqual(["main.tex", "build/settings.tex", "build/main.aux"]);
  expect([...opened.written]).toEqual(["build/main.log", "build/settings.tex", "build/main.aux"]);
  expect([...opened.readFirst]).toEqual(["build/main.aux"]);
});

it("counts only ignored regular files inside the document as local inputs", async () => {
  const f = fixture(paper("Text."), ["generated/", "*.env", "linked", "outside.tex", "shown-copy.tex"], { "Shown.tex": "Tracked.", "plain.tex": "Untracked later." });
  try {
    f.write("paper/generated/rules.tex", "Rules.");
    f.write("paper/secret.env", "TOKEN=1");
    f.write("outside.tex", "Outside the document.");
    f.write("elsewhere/data.tex", "Reached through a link.", f.base);
    fs.symlinkSync(path.join(f.base, "elsewhere"), path.join(f.root, "paper/linked"), "junction");
    f.write("paper/untracked.tex", "Not ignored.");
    const project = loadProject(f.root), names = ["generated/rules.tex", "generated", "missing.tex", "plain.tex", "untracked.tex", "linked/data.tex", "../outside.tex", "main.tex"];
    expect(await eligible(f.repo, project, names)).toEqual(["generated/rules.tex"]);
    // A file nothing looked for is not an input, whatever Git says of it.
    expect(await eligible(f.repo, project, ["secret.env"])).toEqual(["secret.env"]);
    const resolved = await resolveLocalInputs(f.repo, project, names);
    expect(resolved.files.map((file) => file.path)).toEqual(["generated/rules.tex"]);
    expect(resolved.id).toBe(localInputs(resolved.files).id);
    // Another spelling of a tracked file is that file, where the disk says so.
    const insensitive = fs.existsSync(path.join(f.root, "paper/shown.tex"));
    expect(await eligible(f.repo, project, ["shown.tex", "Shown.tex", "GENERATED/Rules.tex"])).toEqual(insensitive ? ["generated/rules.tex"] : []);
  } finally { await f.close(); }
});

it("reads and copies the file that was judged, not what a link puts in its place", async () => {
  const f = fixture(paper("Text."), ["generated/"]);
  try {
    f.write("paper/generated/rules.tex", "Rules.");
    f.write("elsewhere/rules.tex", "Outside the document.", f.base);
    const project = loadProject(f.root), folder = path.join(f.root, "paper/generated"), names = ["generated/rules.tex"], open = fs.promises.open;
    const link = () => { fs.renameSync(folder, folder + "-own"); fs.symlinkSync(path.join(f.base, "elsewhere"), folder, "junction"); },
      back = () => { fs.unlinkSync(folder); fs.renameSync(folder + "-own", folder); },
      once = (before: () => void) => vi.spyOn(fs.promises, "open").mockImplementationOnce(((...args: Parameters<typeof open>) => { before(); return open(...args); }) as typeof open);
    // Its folder becomes a link between judging the file and reading it.
    once(link);
    expect((await resolveLocalInputs(f.repo, project, names)).files).toEqual([]);
    back();
    // A file that went away meanwhile is not there; one that cannot be read is an error.
    once(() => fs.renameSync(folder, folder + "-own"));
    expect((await resolveLocalInputs(f.repo, project, names)).files).toEqual([]);
    fs.renameSync(folder + "-own", folder);
    vi.spyOn(fs.promises, "open").mockImplementationOnce(() => Promise.reject(Object.assign(new Error("too many open files"), { code: "EMFILE" })));
    await expect(resolveLocalInputs(f.repo, project, names)).rejects.toThrow("“generated/rules.tex”, which the paper is compiled with, could not be read (EMFILE).");
    const inputs = await resolveLocalInputs(f.repo, project, names), staged = path.join(f.base, "staged"), copy = path.join(staged, "generated/rules.tex");
    expect(inputs.files.map((file) => file.path)).toEqual(names);
    // The same between reading the file and compiling with it, also when the
    // link leads to the very same content.
    link();
    await expect(stageLocalInputs(project, inputs.files, staged)).rejects.toBeInstanceOf(LocalInputsChanged);
    f.write("elsewhere/rules.tex", "Rules.", f.base);
    await expect(stageLocalInputs(project, inputs.files, staged)).rejects.toBeInstanceOf(LocalInputsChanged);
    expect(fs.existsSync(copy)).toBe(false);
    back();
    await stageLocalInputs(project, inputs.files, staged);
    expect(fs.readFileSync(copy, "utf8")).toBe("Rules.");

    // The document's own folder becomes a link to one with a file of that
    // name, once Git has judged the file: the file there is not read.
    const source = path.join(f.root, "paper"), capture = processTools.capture;
    f.write("decoy/generated/rules.tex", "Outside the document.", f.base);
    const away = () => { fs.renameSync(source, source + "-own"); fs.symlinkSync(path.join(f.base, "decoy"), source, "junction"); },
      home = () => { fs.unlinkSync(source); fs.renameSync(source + "-own", source); };
    vi.spyOn(processTools, "capture").mockImplementationOnce(async (...args) => {
      const result = await capture(...args);
      away();
      return result;
    });
    expect((await resolveLocalInputs(f.repo, project, names)).files).toEqual([]);
    // Nor is it compiled with, also when it has the very same content.
    f.write("decoy/generated/rules.tex", "Rules.", f.base);
    expect(await eligible(f.repo, project, names)).toEqual([]);
    await expect(stageLocalInputs(project, inputs.files, path.join(f.base, "staged-through-a-link"))).rejects.toBeInstanceOf(LocalInputsChanged);
    home();
    expect((await resolveLocalInputs(f.repo, project, names)).files).toEqual(inputs.files);
  } finally { await f.close(); }
});

it("takes a file it cannot look at or read for an error, not for a missing file", async () => {
  const f = fixture(paper("Text."), ["generated/"]);
  try {
    f.write("paper/generated/rules.tex", "Rules.");
    const project = loadProject(f.root), names = ["generated/rules.tex", "generated/missing.tex"], lstat = fs.promises.lstat, open = fs.promises.open,
      failure = (code: string) => Object.assign(new Error("failed"), { code }), message = (code: string) => `“generated/rules.tex”, which the paper is compiled with, could not be read (${code}).`;
    const looking = vi.spyOn(fs.promises, "lstat").mockImplementation(((file: fs.PathLike, ...rest: []) => (String(file).endsWith("rules.tex") ? Promise.reject(failure("EACCES")) : lstat(file, ...rest))) as typeof lstat);
    await expect(eligible(f.repo, project, names)).rejects.toThrow(message("EACCES"));
    await expect(resolveLocalInputs(f.repo, project, names)).rejects.toThrow(message("EACCES"));
    looking.mockRestore();
    // The same of the file once it is open, and of its content.
    const opened = (change: (handle: fs.promises.FileHandle) => void) => vi.spyOn(fs.promises, "open").mockImplementationOnce((async (...args: Parameters<typeof open>) => {
      const handle = await open(...args);
      change(handle);
      return handle;
    }) as typeof open);
    opened((handle) => { handle.stat = (() => Promise.reject(failure("EIO"))) as typeof handle.stat; });
    await expect(resolveLocalInputs(f.repo, project, names)).rejects.toThrow(message("EIO"));
    opened((handle) => { handle.createReadStream = (() => new Readable({ read() { this.destroy(failure("EIO")); } })) as unknown as typeof handle.createReadStream; });
    await expect(resolveLocalInputs(f.repo, project, names)).rejects.toThrow(message("EIO"));
    expect((await resolveLocalInputs(f.repo, project, names)).files.map((file) => file.path)).toEqual(["generated/rules.tex"]);
  } finally { await f.close(); }
});

it("copies the very file that was judged, and tells a file that cannot be copied from one that changed", async () => {
  const f = fixture(paper("Text."), ["generated/"]);
  try {
    f.write("paper/generated/rules.tex", "Rules.");
    const project = loadProject(f.root), file = path.join(f.root, "paper/generated/rules.tex"), inputs = await resolveLocalInputs(f.repo, project, ["generated/rules.tex"]),
      mkdir = fs.promises.mkdir, open = fs.promises.open, lstat = fs.promises.lstat, failure = (code: string) => Object.assign(new Error("failed"), { code }),
      copy = (folder: string) => path.join(f.base, folder, "generated/rules.tex"), stage = (folder: string) => stageLocalInputs(project, inputs.files, path.join(f.base, folder)),
      // What happens once the file is open, before it is copied.
      meanwhile = (action: () => void) => vi.spyOn(fs.promises, "mkdir").mockImplementationOnce(((...args: Parameters<typeof mkdir>) => { action(); return mkdir(...args); }) as typeof mkdir);
    // Its name is given to another file: the file that was judged is copied,
    // and the other one is never read.
    meanwhile(() => { fs.renameSync(file, file + "-judged"); fs.writeFileSync(file, "Another file."); });
    await stage("renamed");
    expect(fs.readFileSync(copy("renamed"), "utf8")).toBe("Rules.");
    fs.renameSync(file + "-judged", file);
    // Written again in place, it is not what the build was asked for.
    meanwhile(() => fs.writeFileSync(file, "Changed."));
    await expect(stage("rewritten")).rejects.toBeInstanceOf(LocalInputsChanged);
    fs.writeFileSync(file, "Rules.");
    // A file that cannot be read has not changed: the build fails with what the file failed with.
    vi.spyOn(fs.promises, "open").mockImplementationOnce((async (...args: Parameters<typeof open>) => {
      const handle = await open(...args);
      handle.read = (() => Promise.reject(failure("EIO"))) as typeof handle.read;
      return handle;
    }) as typeof open);
    const unread = await stage("unread").catch((error: unknown) => error);
    expect(unread).toBeInstanceOf(LocalInputUnreadable);
    expect(unread).toMatchObject({ file: "generated/rules.tex", code: "EIO", message: "“generated/rules.tex”, which the paper is compiled with, could not be read (EIO)." });
    // Neither has one whose copy cannot be written, as on a full disk.
    vi.spyOn(fs.promises, "mkdir").mockImplementationOnce(() => Promise.reject(failure("ENOSPC")));
    const unwritten = await stage("unwritten").catch((error: unknown) => error);
    expect(unwritten).toMatchObject({ code: "ENOSPC" });
    expect(unwritten).not.toBeInstanceOf(LocalInputsChanged);
    expect(unwritten).not.toBeInstanceOf(LocalInputUnreadable);
    // Nor one in a folder that cannot be looked at.
    vi.spyOn(fs.promises, "lstat").mockImplementation(((target: fs.PathLike, ...rest: []) => (String(target).endsWith(path.sep + "paper") ? Promise.reject(failure("EACCES")) : lstat(target, ...rest))) as typeof lstat);
    const unseen = await stage("unseen").catch((error: unknown) => error);
    expect(unseen).toBeInstanceOf(LocalInputUnreadable);
    expect(unseen).toMatchObject({ file: "paper", code: "EACCES" });
    vi.restoreAllMocks();
    await stage("staged");
    expect(fs.readFileSync(copy("staged"), "utf8")).toBe("Rules.");
  } finally { await f.close(); }
});

it("keeps the names a document looked for only for the folder they are below", () => {
  const f = new Fixture();
  try {
    const project = loadProject(f.root);
    writeLookedFor(project, ["figures/plot.pdf"]);
    expect(readLookedFor(project)).toEqual(["figures/plot.pdf"]);
    // Below another source folder the same names are other files.
    expect(readLookedFor({ ...project, source_dir: project.source_dir + "/sections" })).toEqual([]);
    expect(readLookedFor({ ...project, main: "other.tex" })).toEqual([]);
  } finally { void f.close(); }
});

it.skipIf(!tex)("compiles with the ignored figure the author's folder has, also after it is made again", async () => {
  const f = fixture(paper("\\includegraphics{plot} and \\includegraphics{figures/chart}", "\\usepackage{graphicx}\n\\graphicspath{{local/}{standard/}}"), ["local/", "paper/figures/*.pdf", "data/"]);
  try {
    f.write("paper/standard/plot.pdf", figure(f, "STANDARD"));
    f.repo.run(["add", "."]);
    f.repo.run(["commit", "-qm", "the tracked figure"]);
    f.write("paper/local/plot.pdf", figure(f, "LOCAL"));
    f.write("paper/figures/chart.pdf", figure(f, "CHART"));
    f.write("paper/local/unused.pdf", "Not a figure of the paper.");
    f.write("paper/data/raw.csv", "1,2,3\n");
    // Without local inputs the paper compiles, with the wrong figure.
    const plain = await new Builder(loadProject(f.root), f.repo).build("HEAD");
    expect(text(plain)).toContain("STANDARD");
    expect(plain.locals).toBeUndefined();
    const first = await live(f);
    expect(first.settled).toBe(true);
    expect(paths(first)).toEqual(["figures/chart.pdf", "local/plot.pdf"]);
    expect(first.build!.locals).toEqual(first.locals.files);
    expect(text(first.build)).toMatch(/LOCAL.*CHART/);
    expect(text(first.build)).not.toContain("STANDARD");
    expect(fs.existsSync(path.join(first.build!.root, "local/unused.pdf"))).toBe(false);
    expect(fs.existsSync(path.join(first.build!.root, "data"))).toBe(false);
    // Starting over finds the same build, and so does starting from its names.
    expect((await live(f)).build!.key).toBe(first.build!.key);
    expect((await live(f, first.lookups!.names)).build!.key).toBe(first.build!.key);
    f.write("paper/local/plot.pdf", figure(f, "REGENERATED"));
    const second = await live(f, first.lookups!.names);
    expect(second.settled).toBe(true);
    expect(second.build!.key).not.toBe(first.build!.key);
    expect(text(second.build)).toMatch(/REGENERATED.*CHART/);
    // The earlier build still shows what it was made with.
    expect(text(first.build)).toContain("LOCAL");
  } finally { await f.close(); }
});

it.skipIf(!tex)("follows TeX's native directory order and case rules for recursive searches", async () => {
  const f = fixture(paper("Text"), ["figures/"]);
  try {
    for (const folder of ["a/first", "b"]) f.write("paper/figures/" + folder + "/Plot.pdf", folder);
    const name = insensitive ? "plot.pdf" : "Plot.pdf", cwd = path.join(f.root, "paper");
    // On Linux kpsewhich strips trailing slashes from --path. Use the
    // document's TEXINPUTS search so the recursive // reaches kpathsea.
    const hit = processTools.run("kpsewhich", ["--format=tex", name], {
      cwd, env: { ...process.env, TEXINPUTS: "./figures//" },
    }).stdout.toString().trim();
    expect(hit).toBeTruthy();
    const actual = fs.realpathSync.native(path.resolve(cwd, hit));
    expect(await eligible(f.repo, loadProject(f.root), ["figures//" + name])).toEqual([path.relative(cwd, actual).split(path.sep).join("/")]);
  } finally { await f.close(); }
});

it.skipIf(!tex)("resolves recursive and explicit figure paths without copying a shadowed figure", async () => {
  const f = fixture(paper("\\includegraphics{nested.pdf} \\includegraphics{build/plots/direct.pdf} \\includegraphics{chosen.pdf}", "\\usepackage{graphicx}"),
    ["figures/", "build/", "extra/"], { ".latexmkrc": "ensure_path('TEXINPUTS', './figures//');\n" });
  try {
    f.write("paper/chosen.pdf", figure(f, "CHOSEN"));
    f.write("paper/.latexmkrc", "$ENV{'TEXINPUTS'} = '" + [".", "./figures//", "./extra", ""].join(path.delimiter) + "';\n");
    f.repo.run(["add", "."]);
    f.repo.run(["commit", "-qm", "Tracked figure"]);
    f.write("paper/figures/sub/nested.pdf", figure(f, "NESTED"));
    f.write("paper/build/plots/direct.pdf", figure(f, "DIRECT"));
    f.write("paper/extra/chosen.pdf", "Not read");
    const result = await live(f);
    expect(result.settled).toBe(true);
    expect(paths(result)).toEqual(["build/plots/direct.pdf", "figures/sub/nested.pdf"]);
    expect(text(result.build)).toMatch(/NESTED.*DIRECT.*CHOSEN/);
    expect(fs.existsSync(path.join(result.build!.root, "extra/chosen.pdf"))).toBe(false);
  } finally { await f.close(); }
});

it.skipIf(!tex)("finds generated sources through the files that name them", async () => {
  const f = fixture(paper("\\input{gen/rules}\n\\input gen/more \n\\InputIfFileExists{gen/later.tex}{}{}\nEnd.", "\\input{gen/preamble}"), ["gen/"]);
  try {
    f.write("paper/gen/preamble.tex", "\\usepackage{gen/ottstyle}\n");
    f.write("paper/gen/ottstyle.sty", "\\ProvidesPackage{gen/ottstyle}\n\\newcommand\\ottword{STYLED}\n");
    f.write("paper/gen/rules.tex", "Rules \\ottword. \\input{gen/my numbers of type tex}\n");
    f.write("paper/gen/my numbers of type tex.tex", "Numbers 42. \\input{gen/数据}\n");
    f.write("paper/gen/数据.tex", "Nested.\n");
    f.write("paper/gen/more.tex", "More.\n");
    f.write("paper/gen/unused.tex", "Unused.\n");
    const first = await live(f);
    expect(first.settled).toBe(true);
    expect(first.error).toBeNull();
    expect(first.build!.errors).toBeUndefined();
    expect(paths(first)).toEqual(["gen/more.tex", "gen/my numbers of type tex.tex", "gen/ottstyle.sty", "gen/preamble.tex", "gen/rules.tex", "gen/数据.tex"]);
    expect(text(first.build)).toMatch(/Rules STYLED\. Numbers 42\. Nested\. More\. End\./);
    // A file the paper only reads if it is there was looked for all the same.
    expect(first.lookups!.names).toContain("gen/later.tex");
    f.write("paper/gen/later.tex", "Later.\n");
    const second = await live(f, first.lookups!.names);
    expect(second.settled).toBe(true);
    expect(text(second.build)).toMatch(/More\. Later\. End\./);
  } finally { await f.close(); }
});

it.skipIf(!bibtex)("drops the bibliography with its ignored database and leaves the author's own output alone", async () => {
  const f = fixture(paper("Cited \\cite{knuth}.\n\\bibliographystyle{plain}\n\\bibliography{refs}"), ["refs.bib", "*.bbl", "build/"]);
  try {
    f.write("paper/refs.bib", "@book{knuth, author = {Donald Knuth}, title = {The TeXbook}, publisher = {Addison}, year = 1984}\n");
    // What the author's own compilation left: an old bibliography beside the
    // paper, and a whole output folder with latexmk's state.
    f.write("paper/main.bbl", "\\begin{thebibliography}{1}\\bibitem{knuth} STALEENTRY.\\end{thebibliography}\n");
    const own = await new Builder(loadProject(f.root), f.repo).build("HEAD");
    fs.cpSync(path.dirname(own.pdf), path.join(f.root, "paper/build"), { recursive: true });
    f.write("paper/build/main.bbl", "\\begin{thebibliography}{1}\\bibitem{knuth} STALEENTRY.\\end{thebibliography}\n");
    const compile = vi.spyOn(Builder.prototype as any, "compile");
    const first = await live(f);
    expect(first.settled).toBe(true);
    expect(paths(first)).toEqual(["refs.bib"]);
    expect(text(first.build)).toContain("Donald");
    expect(text(first.build)).not.toContain("STALEENTRY");
    // No build started from the author's output folder.
    expect(compile.mock.calls.map((call) => call[7])).not.toContain("author");
    // An edit that leaves the citations alone runs TeX, not BibTeX: latexmk
    // still names the database BibTeX read, and the build is continued.
    compile.mockClear();
    f.write("paper/main.tex", paper("Still cited \\cite{knuth}.\n\\bibliographystyle{plain}\n\\bibliography{refs}"));
    f.repo.run(["commit", "-qam", "an edit"]);
    const edited = await live(f, first.lookups!.names);
    expect(edited.settled).toBe(true);
    expect(paths(edited)).toEqual(["refs.bib"]);
    expect(edited.lookups!.inherited).not.toContain("refs.bib");
    expect(compile.mock.calls.map((call) => call[7] === null)).toEqual([false]);
    expect(text(edited.build)).toContain("Still cited");
    fs.rmSync(path.join(f.root, "paper/refs.bib"));
    const second = await live(f, edited.lookups!.names);
    expect(second.settled).toBe(true);
    expect(paths(second)).toEqual([]);
    expect(text(second.build)).not.toMatch(/Donald|STALEENTRY/);
    expect(text(second.build)).toContain("[?]");
  } finally { await f.close(); }
});

it.skipIf(!tex)("leaves stale output out even when TeX searches the entire document tree", async () => {
  const f = fixture(paper("\\tableofcontents\n\\section{Current}\n\\input{numbers}"), ["*.toc", "build/", "figures/"],
    { ".latexmkrc": "$ENV{'TEXINPUTS'} = './/" + path.delimiter + "';\n" });
  try {
    f.write("paper/figures/inner/numbers.tex", "CURRENT");
    f.write("paper/build/main.toc", "STALE\n");
    f.write("paper/main.aux", "STALE\n");
    const result = await live(f);
    expect(result.settled).toBe(true);
    expect(paths(result)).toEqual(["figures/inner/numbers.tex"]);
    expect(text(result.build)).toContain("CURRENT");
    expect(text(result.build)).not.toContain("STALE");
  } finally { await f.close(); }
});

it.skipIf(!tex)("follows a file rewritten in place and leaves the author's stale output out", async () => {
  const f = fixture(paper("\\tableofcontents\n\\section{Current}\nValue \\input{numbers}.", "\\usepackage{hyperref}"), ["numbers.tex", "*.toc", "*.out", "*.log", "main.pdf", "build/"]);
  try {
    const file = path.join(f.root, "paper/numbers.tex");
    f.write("paper/numbers.tex", "ALPHA");
    f.write("paper/main.aux", "\\relax\n\\newlabel{stale}{{9}{9}}\n");
    f.write("paper/main.toc", "\\contentsline {section}{\\numberline {9}STALESECTION}{9}{}%\n");
    f.write("paper/main.out", "\\BOOKMARK [1][-]{section.9}{STALESECTION}{}% 1\n");
    f.write("paper/main.log", "Stale log.");
    f.write("paper/main.pdf", "Stale PDF.");
    f.write("paper/build/main.toc", "\\contentsline {section}{\\numberline {9}STALESECTION}{9}{}%\n");
    const first = await live(f);
    expect(first.settled).toBe(true);
    expect(paths(first)).toEqual(["numbers.tex"]);
    expect(first.lookups!.undecided).toEqual([]);
    expect(text(first.build)).toContain("Value ALPHA");
    expect(text(first.build)).not.toContain("STALESECTION");
    // The same size and times: only the content tells.
    const stat = fs.statSync(file);
    fs.writeFileSync(file, "OMEGA");
    fs.utimesSync(file, stat.atime, stat.mtime);
    const second = await live(f, first.lookups!.names);
    expect(second.settled).toBe(true);
    expect(text(second.build)).toContain("Value OMEGA");
  } finally { await f.close(); }
});

it.skipIf(!tex)("prefers the author's file to fallback contents the paper writes when there is none", async () => {
  // The paper writes the fallback and then reads it: latexmk runs TeX again.
  const written = fixture(paper("Table \\input{table}.", "\\begin{filecontents*}{table.tex}\nFALLBACK\n\\end{filecontents*}"), ["table.tex"]);
  // The paper reads its settings and then writes defaults: latexmk runs TeX
  // once, which does not show what the paper does to a file already there.
  const settings = paper("Mode \\mode.", "\\IfFileExists{settings.tex}{\\input{settings.tex}}{\\def\\mode{NONE}}\n\\begin{filecontents*}{settings.tex}\n\\def\\mode{DEFAULT}\n\\end{filecontents*}"),
    read = fixture(settings, ["settings.tex"]), kept = fixture(settings, ["settings.tex"]);
  try {
    const none = await live(written);
    expect(text(none.build)).toContain("Table FALLBACK");
    expect(paths(none)).toEqual([]);
    written.write("paper/table.tex", "REAL");
    for (const names of [[], none.lookups!.names, ["table.tex"]]) {
      const result = await live(written, names);
      expect(result.settled).toBe(true);
      expect(paths(result)).toEqual(["table.tex"]);
      expect(text(result.build)).toContain("Table REAL");
    }

    // A build without the author's file is the same one whatever the folder
    // had when it was made. Here the file is there from the start and gone
    // before the paper is compiled again: the build kept from the start shows
    // what one from nothing does.
    kept.write("paper/settings.tex", "\\def\\mode{REAL}");
    const real = await live(kept);
    expect(paths(real)).toEqual(["settings.tex"]);
    expect(text(real.build)).toContain("Mode REAL.");
    fs.rmSync(path.join(kept.root, "paper/settings.tex"));
    const without = await live(kept, real.lookups!.names);
    expect(without.settled).toBe(true);
    expect(paths(without)).toEqual([]);
    expect(text(await new Builder(loadProject(kept.root), kept.repo, localInputs([])).build("HEAD", ["full"], null, { force: true }))).toBe(text(without.build));
    // The build runs once more, with the defaults in place: TeX reads them
    // and leaves them as they are.
    const before = await live(read);
    expect(before.settled).toBe(true);
    expect(paths(before)).toEqual([]);
    expect(before.lookups).toMatchObject({ names: expect.arrayContaining(["settings.tex"]), undecided: [] });
    expect(text(before.build)).toContain("Mode DEFAULT.");
    expect(text(without.build)).toBe(text(before.build));
    read.write("paper/settings.tex", "\\def\\mode{REAL}");
    for (const names of [[], before.lookups!.names, ["settings.tex"]]) {
      const result = await live(read, names);
      expect(result.settled).toBe(true);
      expect(paths(result)).toEqual(["settings.tex"]);
      expect(result.lookups!.undecided).toEqual([]);
      expect(text(result.build)).toContain("Mode REAL.");
    }
    // The author's file cannot be looked at: the build still tells what it
    // looked for.
    const lstat = fs.promises.lstat, file = path.join(realPath(read.root), "paper/settings.tex");
    vi.spyOn(fs.promises, "lstat").mockImplementation(((target: fs.PathLike, ...rest: []) =>
      (String(target) === file ? Promise.reject(Object.assign(new Error("failed"), { code: "EACCES" })) : lstat(target, ...rest))) as typeof lstat);
    let known: readonly string[] = [];
    const failed = await buildWithLocalInputs(loadProject(read.root), read.repo, "HEAD", [], { force: true }, (found) => { known = found; }).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(LocalInputUnreadable);
    expect(failed).toMatchObject({ file: "settings.tex", code: "EACCES" });
    expect(known).toContain("settings.tex");
  } finally { await written.close(); await read.close(); await kept.close(); }
});

it.skipIf(!hooks)("keeps the pages of a pass that was shown when the build runs latexmk once more", async () => {
  // One run of latexmk leaves open what the paper does to its defaults, so the build runs it again.
  const f = fixture(paper("Mode \\mode.", "\\IfFileExists{settings.tex}{\\input{settings.tex}}{\\def\\mode{NONE}}\n\\begin{filecontents*}{settings.tex}\n\\def\\mode{DEFAULT}\n\\end{filecontents*}"), ["settings.tex"]);
  try {
    const previews: PassPreview[] = [], passes: number[] = [];
    const build = await new Builder(loadProject(f.root), f.repo, localInputs([])).build("HEAD", ["full"], null, {
      pass: (preview) => previews.push(preview),
      progress: (progress) => { if (progress.step === "tex" && progress.pass !== passes.at(-1)) passes.push(progress.pass); },
    });
    expect(text(build)).toContain("Mode DEFAULT.");
    // The first run's pass is shown once the second run begins. The second
    // run's pass is the next one: it neither takes the first one's number
    // nor its pages.
    expect(previews.map((preview) => preview.pass)).toEqual([1]);
    expect(text({ ...build, pdf: previews[0].pdf })).toContain("Mode NONE.");
    expect(passes).toEqual([0, 1, 2]);
  } finally { await f.close(); }
});

it.skipIf(!tex)("applies an ignored latexmkrc and searches the folders it adds", async () => {
  const f = fixture(paper("Note \\input{note}."), [".latexmkrc", "styles/"]);
  try {
    f.write("paper/.latexmkrc", "ensure_path('TEXINPUTS', './styles//');\n");
    f.write("paper/styles/note.tex", "FROMSTYLES");
    const result = await live(f);
    expect(result.settled).toBe(true);
    expect(result.error).toBeNull();
    expect(paths(result)).toEqual([".latexmkrc", "styles/note.tex"]);
    expect(text(result.build)).toContain("Note FROMSTYLES");
  } finally { await f.close(); }
});

it.skipIf(!tex)("stops at a paper whose lookups never agree with its local inputs", async () => {
  // With the file in place the paper rewrites it on every run, so it is the
  // paper's own product; without it the paper looks for the author's.
  const f = fixture(paper("Text.", "\\IfFileExists{state.tex}{\\begin{filecontents*}[overwrite]{state.tex}\nWRITTEN\n\\end{filecontents*}}{}"), ["state.tex"]);
  try {
    f.write("paper/state.tex", "AUTHOR");
    const compile = vi.spyOn(Builder.prototype as any, "compile");
    const result = await live(f);
    expect(result.settled).toBe(false);
    expect(result.build).not.toBeNull();
    expect(compile.mock.calls.length).toBeLessThanOrEqual(3);
  } finally { await f.close(); }
});

it.skipIf(!tex)("builds a paper without ignored inputs once, and keeps to builds that recorded their lookups", async () => {
  const f = new Fixture();
  try {
    const project = loadProject(f.root);
    // A build from before local inputs, and the author's own output folder.
    const old = await new Builder(project, f.repo).build("HEAD");
    expect(await new Builder(project, f.repo).lookups(old)).toBeNull();
    const compile = vi.spyOn(Builder.prototype as any, "compile");
    const first = await live(f);
    expect(first.settled).toBe(true);
    expect(paths(first)).toEqual([]);
    expect(first.build!.key).not.toBe(old.key);
    expect(first.lookups!.names).toContain("sections/method.tex");
    expect(first.lookups!.names).not.toContain("main.aux");
    expect(compile.mock.calls.map((call) => call[7])).toEqual([null]);
    // The next version continues from that build, and adds to its lookups.
    f.write("paper/sections/method.tex", f.read("paper/sections/method.tex") + "\\InputIfFileExists{extra.tex}{}{}\n");
    f.repo.run(["commit", "-qam", "an optional file"]);
    const second = await live(f, first.lookups!.names);
    expect((compile.mock.calls.at(-1)![7] as { info: BuildInfo }).info.key).toBe(first.build!.key);
    expect(second.lookups!.names).toEqual(expect.arrayContaining(["extra.tex", "sections/method.tex"]));
    // A chapter build does not start from a full build with other local inputs.
    const other = new Builder(project, f.repo, localInputs([{ path: "extra.tex", hash: "0" }]));
    await expect(other.cached("HEAD", ["sections/method"], second.build)).rejects.toBeInstanceOf(BuildError);
  } finally { await f.close(); }
});

const key = async (builder: Builder) => (await builder.resolve("HEAD", ["full"], null)).cacheKey;
it.skipIf(!tex)("keeps a build that records what it looks for apart from one started from the author's own output", async () => {
  const f = fixture(paper("\\IfFileExists{main.flag}{STALEFLAG}{FRESH}."), ["build/"]);
  try {
    // What the author's own compilation left in its output folder.
    f.write("paper/build/main.fdb_latexmk", "# Fdb version 4\n");
    f.write("paper/build/main.flag", "");
    const project = loadProject(f.root), plain = await new Builder(project, f.repo).build("HEAD");
    expect(text(plain)).toContain("STALEFLAG");
    // A review or a comparison compiles the revision with no local inputs:
    // that is not the build above, whatever is cached or under way.
    const recorded = await new Builder(project, f.repo, localInputs([])).build("HEAD");
    expect(recorded.key).not.toBe(plain.key);
    expect(text(recorded)).toContain("FRESH");
    expect((await live(f)).build!.key).toBe(recorded.key);
    expect(await key(new Builder(project, f.repo, localInputs([{ path: "extra.tex", hash: "0" }])))).not.toBe(recorded.key);
  } finally { await f.close(); }
});

it.skipIf(!tex)("stops compiling with an ignored file once nothing reads it, as a build from nothing does", async () => {
  const f = fixture(paper("Value \\input{numbers}.\nMore \\input{extra}."), ["numbers.tex", "extra.tex"]);
  try {
    f.write("paper/numbers.tex", "ALPHA");
    f.write("paper/extra.tex", "EXTRA");
    const first = await live(f);
    expect(paths(first)).toEqual(["extra.tex", "numbers.tex"]);
    expect(first.lookups!.inherited).toEqual([]);
    // An edit elsewhere continues that build, which looks for both again.
    const compile = vi.spyOn(Builder.prototype as any, "compile"), starts = () => compile.mock.calls.map((call) => (call[7] === null ? "new" : "continued"));
    f.write("paper/main.tex", paper("Value \\input{numbers}.\nMore \\input{extra}. Edited."));
    f.repo.run(["commit", "-qam", "an edit"]);
    const edited = await live(f, first.lookups!.names);
    expect(edited.settled).toBe(true);
    expect(paths(edited)).toEqual(["extra.tex", "numbers.tex"]);
    expect(starts()).toEqual(["continued"]);
    // The last \input of one of them goes; the file stays in the folder.
    compile.mockClear();
    f.write("paper/main.tex", paper("Value \\input{numbers}. Edited."));
    f.repo.run(["commit", "-qam", "without the extra file"]);
    const second = await live(f, edited.lookups!.names);
    expect(second.settled).toBe(true);
    expect(paths(second)).toEqual(["numbers.tex"]);
    expect(second.lookups!.names).not.toContain("extra.tex");
    expect(fs.existsSync(path.join(second.build!.root, "extra.tex"))).toBe(false);
    expect(text(second.build)).toMatch(/Value ALPHA ?\. Edited\./);
    // The build that continued the earlier one had the name from it without
    // looking for the file; a build from nothing told that nothing reads it.
    expect(starts()).toEqual(["continued", "new", "new"]);
    // What a build from nothing looks for, and compiles with.
    const clean = await buildWithLocalInputs(loadProject(f.root), f.repo, "HEAD", [], { force: true });
    expect(paths(clean)).toEqual(paths(second));
    expect(clean.lookups).toEqual(second.lookups);
  } finally { await f.close(); }
});

it.skipIf(!tex)("tells what nothing reads any more from a build that went past its errors, not from one that stopped", async () => {
  const f = fixture(paper("Value \\input{numbers}.\nMore \\input{extra}."), ["numbers.tex", "extra.tex"]);
  try {
    f.write("paper/numbers.tex", "ALPHA");
    f.write("paper/extra.tex", "EXTRA");
    const first = await live(f);
    expect(paths(first)).toEqual(["extra.tex", "numbers.tex"]);
    const compile = vi.spyOn(Builder.prototype as any, "compile"), starts = () => compile.mock.calls.map((call) => (call[7] === null ? "new" : "continued"));
    // The paper stops before its end: nothing tells whether it still reads
    // the file, and the names it was compiled from stay.
    f.write("paper/main.tex", paper("Value \\input{numbers}. \\input{missing}"));
    f.repo.run(["commit", "-qam", "a missing file"]);
    const stopped = await live(f, first.lookups!.names);
    expect(stopped.error).not.toBeNull();
    expect(stopped.settled).toBe(true);
    expect(stopped.names).toEqual(expect.arrayContaining(["extra.tex", "missing.tex", "numbers.tex"]));
    expect(paths(stopped)).toEqual(["extra.tex", "numbers.tex"]);
    expect(starts()).toEqual(["continued"]);
    // The paper goes past an error to its end without looking for the file:
    // a build from nothing tells that nothing reads it.
    compile.mockClear();
    f.write("paper/main.tex", paper("Value \\input{numbers}. \\undefinedcommand Edited."));
    f.repo.run(["commit", "-qam", "an undefined command"]);
    const past = await live(f, stopped.names);
    expect(past.error).toBeNull();
    expect(past.settled).toBe(true);
    expect(past.build!.errors?.join("\n")).toContain("Undefined control sequence");
    expect(paths(past)).toEqual(["numbers.tex"]);
    expect(past.names).not.toContain("extra.tex");
    expect(fs.existsSync(path.join(past.build!.root, "extra.tex"))).toBe(false);
    expect(starts()).toEqual(["continued", "new", "new"]);
  } finally { await f.close(); }
});

it.skipIf(!tex || !insensitive)("knows a file the paper writes by another spelling of its name, where the disk takes both for one", async () => {
  // The paper writes state.tex and reads it back as STATE.tex. The author's
  // own compilation left a copy beside the paper, which is not an input.
  const f = fixture(paper("Value \\input{STATE}.", "\\newwrite\\state\\immediate\\openout\\state=state.tex \\immediate\\write\\state{WRITTEN}\\immediate\\closeout\\state"), ["state.tex"]);
  try {
    f.write("paper/state.tex", "AUTHOR");
    const result = await live(f);
    expect(result.settled).toBe(true);
    expect(result.error).toBeNull();
    expect(paths(result)).toEqual([]);
    expect(result.lookups!.names.filter((name) => /state\.tex$/i.test(name))).toEqual([]);
    expect(text(result.build)).toContain("Value WRITTEN");
  } finally { await f.close(); }
});

it.skipIf(!tex)("gives up on a search trace that stays cut off, after compiling once more", async () => {
  const f = new Fixture();
  try {
    const run = processTools.runAsync, compile = vi.spyOn(Builder.prototype as any, "compile");
    vi.spyOn(processTools, "runAsync").mockImplementation((command, args, options) => {
      options?.take?.(Buffer.from("kdebug:start generic search(files=[plot.pdf.tex plo"));
      return run(command, args, options);
    });
    const result = await live(f);
    expect(result.settled).toBe(false);
    expect(result.lookups).toBeNull();
    expect(text(result.build)).toContain("We conclude.");
    expect(compile.mock.calls.length).toBe(2);
    // The trace never reaches the build's transcript.
    expect(fs.readFileSync(path.join(path.dirname(result.build!.root), "latexmk.log"), "utf8")).not.toContain("kdebug:");
  } finally { await f.close(); }
});

it.skipIf(!tex)("stops a build whose local input changed, starts over once, and reports one that keeps changing", async () => {
  const f = fixture(paper("Value \\input{numbers}."), ["numbers.tex"]);
  try {
    f.write("paper/numbers.tex", "ALPHA");
    const first = await live(f);
    expect(text(first.build)).toContain("Value ALPHA");
    const project = loadProject(f.root), builds = () => fs.readdirSync(path.join(project.state, "cache/builds")).filter((name) => /^[0-9a-f]{32}$/.test(name)).length,
      kept = builds(), stale = localInputs([{ path: "numbers.tex", hash: "0".repeat(64) }]);
    // Nothing is kept under a key that does not describe what was compiled.
    await expect(new Builder(project, f.repo, stale).build("HEAD")).rejects.toBeInstanceOf(LocalInputsChanged);
    expect(builds()).toBe(kept);
    // The file is written again between reading it and compiling with it.
    const stage = localFiles.stageLocalInputs;
    let changes = 0;
    const changing = vi.spyOn(localFiles, "stageLocalInputs").mockImplementation(async (...args) => {
      f.write("paper/numbers.tex", "CHANGE" + ++changes);
      return stage(...args);
    });
    f.write("paper/numbers.tex", "BETA");
    await expect(live(f, first.lookups!.names)).rejects.toBeInstanceOf(LocalInputsChanged);
    expect(changes).toBe(2);
    expect(builds()).toBe(kept);
    // Once: the operation starts over with the file as it is by then.
    changing.mockImplementationOnce(async (...args) => {
      f.write("paper/numbers.tex", "SETTLED");
      return stage(...args);
    }).mockImplementation(stage);
    const second = await live(f, first.lookups!.names);
    expect(second.settled).toBe(true);
    expect(text(second.build)).toContain("Value SETTLED");
  } finally { await f.close(); }
});

it.skipIf(!tex)("tells the names it found so far, also when a file among them cannot be read", async () => {
  const f = fixture(paper("Value \\input{numbers}."), ["numbers.tex", "other.tex"]);
  try {
    f.write("paper/numbers.tex", "ALPHA");
    const lstat = fs.promises.lstat, numbers = path.join(realPath(f.root), "paper/numbers.tex");
    vi.spyOn(fs.promises, "lstat").mockImplementation(((target: fs.PathLike, ...rest: []) =>
      (String(target) === numbers ? Promise.reject(Object.assign(new Error("failed"), { code: "EACCES" })) : lstat(target, ...rest))) as typeof lstat);
    let known: readonly string[] = [];
    const started = (names: readonly string[]) => buildWithLocalInputs(loadProject(f.root), f.repo, "HEAD", names, {}, (found) => { known = found; }).catch((error: unknown) => error);
    // Before anything is compiled: the names the operation was started from.
    const early = await started(["other.tex", "numbers.tex"]);
    expect(early).toBeInstanceOf(LocalInputUnreadable);
    expect(early).toMatchObject({ file: "numbers.tex", code: "EACCES" });
    expect(known).toEqual(["other.tex", "numbers.tex"]);
    // Started from none: those the paper's first build looked for.
    expect(await started([])).toBeInstanceOf(LocalInputUnreadable);
    expect(known).toContain("numbers.tex");
    expect(known).not.toContain("other.tex");
    vi.restoreAllMocks();
    const result = await live(f, known);
    expect(paths(result)).toEqual(["numbers.tex"]);
    expect(text(result.build)).toContain("Value ALPHA");
  } finally { await f.close(); }
});

it.skipIf(!tex)("leaves builds as they were where TeX does not report its searches", async () => {
  const f = fixture(paper("Value \\InputIfFileExists{numbers.tex}{}{none}."), ["numbers.tex"]);
  try {
    f.write("paper/numbers.tex", "ALPHA");
    const version = processTools.commandVersion, capture = processTools.capture;
    vi.spyOn(processTools, "commandVersion").mockImplementation((command, env) => (command === "kpsewhich" ? Promise.resolve("kpsewhich without a search trace") : version(command, env)));
    vi.spyOn(processTools, "capture").mockImplementation((command, args, options) =>
      command === "kpsewhich" ? Promise.resolve({ stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), status: 1 }) : capture(command, args, options));
    const compile = vi.spyOn(Builder.prototype as any, "compile");
    const result = await live(f);
    expect(result.settled).toBe(true);
    expect(result.lookups).toBeNull();
    expect(paths(result)).toEqual([]);
    expect(text(result.build)).toContain("Value none.");
    expect(compile.mock.calls.map((call) => call[7])).toEqual(["author"]);
    // There a build with no local inputs is the build there was before them.
    const project = loadProject(f.root);
    expect(await key(new Builder(project, f.repo, localInputs([])))).toBe(await key(new Builder(project, f.repo)));
    expect(await key(new Builder(project, f.repo, localInputs([{ path: "numbers.tex", hash: "0" }])))).not.toBe(await key(new Builder(project, f.repo)));
  } finally { await f.close(); }
});

it.skipIf(!tex)("compiles without the files it once found when the compiler no longer records what it looks for", async () => {
  const f = fixture(paper("Value \\InputIfFileExists{numbers.tex}{}{none}."), ["numbers.tex"]);
  try {
    f.write("paper/numbers.tex", "ALPHA");
    const project = loadProject(f.root), first = await live(f);
    expect(paths(first)).toEqual(["numbers.tex"]);
    expect(text(first.build)).toMatch(/Value ALPHA\b/);
    writeLookedFor(project, first.names);
    expect((await manuscriptLocalInputs(f.repo, project)).files.map((file) => file.path)).toEqual(["numbers.tex"]);
    // Papilot's own compiler does not record its searches.
    expect((await manuscriptLocalInputs(f.repo, { ...project, compiler: "phitex" })).files).toEqual([]);
    // A review made before the switch to it keeps its files: what is compiled
    // with them is compiled by latexmk, as its pages were.
    const kept = await new Builder({ ...project, compiler: "phitex" }, f.repo, first.locals).build("HEAD");
    expect(kept.key).toBe(first.build!.key);
    expect(kept.locals).toEqual(first.locals.files);
    expect(text(kept)).toMatch(/Value ALPHA\b/);
    // Compiled anew it is compiled by latexmk too.
    const anew = await new Builder({ ...project, compiler: "phitex" }, f.repo, first.locals).build("HEAD", ["full"], null, { force: true });
    expect(anew.key).not.toBe(kept.key);
    expect(anew.locals).toEqual(first.locals.files);
    expect(text(anew)).toMatch(/Value ALPHA\b/);
    // Neither does another TeX installation: the names kept from the one
    // that did would never be corrected there.
    const version = processTools.commandVersion, capture = processTools.capture;
    vi.spyOn(processTools, "commandVersion").mockImplementation((command, env) => (command === "kpsewhich" ? Promise.resolve("another kpsewhich without a search trace") : version(command, env)));
    vi.spyOn(processTools, "capture").mockImplementation((command, args, options) =>
      command === "kpsewhich" ? Promise.resolve({ stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), status: 1 }) : capture(command, args, options));
    expect((await manuscriptLocalInputs(f.repo, project)).files).toEqual([]);
    const second = await live(f, first.names);
    expect(second.settled).toBe(true);
    expect(paths(second)).toEqual([]);
    expect(second.names).toEqual([]);
    expect(text(second.build)).toContain("Value none.");
    expect(fs.existsSync(path.join(second.build!.root, "numbers.tex"))).toBe(false);
  } finally { await f.close(); }
});

it.skipIf(!tex)("verifies an inherited lookup before adding a newly present file to a comparison", async () => {
  const f = fixture(paper("Text."), ["removed.tex"]);
  try {
    const builder = new Builder(loadProject(f.root), f.repo, localInputs([]));
    const build = await builder.build("HEAD", ["full"]);
    f.write("paper/removed.tex", "Not used.");
    vi.spyOn(builder, "lookups").mockResolvedValueOnce({ names: ["removed.tex"], inherited: ["removed.tex"], undecided: [] });
    const runs: boolean[] = [];
    const result = await comparisonBuilds(builder, async (current, force) => {
      runs.push(force);
      return Promise.allSettled([force ? current.build("HEAD", ["full"], null, { force }) : build]);
    });
    expect(runs).toEqual([false, true]);
    expect(result.builder.locals?.files).toEqual([]);
  } finally { await f.close(); }
});

it.skipIf(!tex)("discovers a baseline-only input first reached during error recovery", async () => {
  const broken = "Before \\undefinedcommand{} \\InputIfFileExists{old.tex}{}{MISSING}.";
  const f = fixture(paper(broken), ["old.tex"]);
  try {
    f.write(".git/papilot/settings.json", JSON.stringify({ halt_on_error: true }));
    f.write("paper/old.tex", "RECOVERED");
    const app = f.app();
    await app.ready;
    const task = app.tasks.create("repair", "Repair", [], ["paper"], true);
    f.edit(task, "paper/main.tex", broken, "After.");
    const job = app.publisher.submit(task.name);
    await app.publisher.join();
    expect(app.publisher.job(job.id).result).toMatchObject({ outcome: "published" });
    const { summary } = app.review.latestRound(task.name)!;
    expect(summary.locals?.map(file => file.path)).toEqual(["old.tex"]);
    expect(text(await new Builder(loadProject(f.root), f.repo).completed(summary.builds[0]))).toContain("RECOVERED");
  } finally { await f.close(); }
}, 300000);

it.skipIf(!tex)("discovers an ignored figure first referenced by a task and refreshes it on republish", async () => {
  const f = fixture(paper("Original.", "\\usepackage{graphicx}"), ["*.pdf"]);
  try {
    const project = loadProject(f.root);
    f.write("paper/figures/plot.pdf", figure(f, "ALPHA"));
    writeLookedFor(project, (await live(f)).names);
    const app = f.app();
    await app.ready;
    const task = app.tasks.create("figure", "Add a figure", [], ["paper"], true);
    f.edit(task, "paper/main.tex", "Original.", "Revised \\includegraphics[width=3cm]{figures/plot.pdf}.");
    expect(await view(app, task.name, { check: true })).toMatchObject({ errors: [], pageCount: 1 });
    const publish = async () => {
      const job = app.publisher.submit(task.name);
      await app.publisher.join();
      return app.publisher.job(job.id).result;
    };
    const check = async (marker: string) => {
      expect(await publish()).toMatchObject({ outcome: "published", round: 1 });
      const { summary } = app.review.latestRound(task.name)!;
      expect(summary.revisedErrors).toBeUndefined();
      expect(summary.locals?.map(file => file.path)).toEqual(["figures/plot.pdf"]);
      const builder = new Builder(project, f.repo);
      const [old, revised] = await Promise.all(summary.builds.map(key => builder.completed(key)));
      expect(old?.locals).toEqual(revised?.locals);
      expect(text(revised)).toContain(marker);
      expect(await publish()).toMatchObject({ outcome: "unchanged", round: 1 });
    };
    await check("ALPHA");
    f.write("paper/figures/plot.pdf", figure(f, "OMEGA"));
    await check("OMEGA");
  } finally { await f.close(); }
}, 300000);

it.skipIf(!tex)("compares a round's versions with the ignored files the manuscript has, and its previews with the round's", async () => {
  const f = fixture(paper("Value \\input{numbers}.\n\\input{sections/method}"), ["numbers.tex"]);
  try {
    f.write("paper/numbers.tex", "ALPHA");
    const app = f.app();
    await app.ready;
    const project = loadProject(f.root);
    // The author's manuscript has compiled: the names it looked for are the document's.
    writeLookedFor(project, (await live(f)).names);
    const task = app.tasks.create("wording", "Wording", [], ["paper"], true);
    f.edit(task, METHOD, "Method sentence 2.", "Approach sentence 2.");
    f.edit(task, METHOD, "Method sentence 4.", "Procedure sentence 4.");
    const publish = async () => {
      const job = app.publisher.submit(task.name);
      await app.publisher.join();
      return app.publisher.job(job.id).result;
    };
    const round = () => app.review.latestRound(task.name)!;
    const built = async (key: string) => text(await new Builder(project, f.repo, localInputs(round().summary.locals!)).completed(key));
    expect(await publish()).toMatchObject({ outcome: "published", round: 1 });
    const first = round();
    expect(first.summary.locals).toEqual((await resolveLocalInputs(f.repo, project, ["numbers.tex"])).files);
    expect(first.summary.locals).toHaveLength(1);
    expect(app.review.roundDetail(task.name, 1).locals).toEqual(first.summary.locals);
    expect(first.summary.builds).toHaveLength(2);
    for (const key of first.summary.builds) expect(await built(key)).toContain("Value ALPHA");
    expect(await publish()).toMatchObject({ outcome: "unchanged", round: 1 });

    // The file is made again: the same round renders again, with it.
    f.write("paper/numbers.tex", "OMEGA");
    expect(await publish()).toMatchObject({ outcome: "published", round: 1 });
    const second = round();
    expect(second.number).toBe(1);
    expect(second.summary.locals).not.toEqual(first.summary.locals);
    for (const key of second.summary.builds) expect(await built(key)).toContain("Value OMEGA");
    expect(await publish()).toMatchObject({ outcome: "unchanged", round: 1 });

    // Previews are compared with the round's pages: they compile with its files.
    const word = second.units.find((unit) => unit.new_text === "Approach")!, other = second.units.find((unit) => unit.new_text === "Procedure")!;
    const option = await previewNoteOption(app, task.name, { id: "technique", round: 1, edits: [{ unit: word.id, text: "Technique" }] });
    expect(await built(option.build!.key)).toMatch(/Value OMEGA .*Technique sentence 2\./);
    const mixed = await previewMixedBlock(app, task.name, 1, { units: [word.id, other.id], accepted: [word.id] });
    expect(mixed.unavailable).toBeUndefined();
    expect(mixed.strips.flatMap((strip) => strip.text ?? []).map((line) => line.text).join(" ")).toContain("Approach sentence 2.");

    // Once the folder has another file, a new preview would not match those pages.
    f.write("paper/numbers.tex", "DELTA");
    await expect(previewNoteOption(app, task.name, { id: "scheme", round: 1, edits: [{ unit: word.id, text: "Scheme" }] }))
      .rejects.toThrow("“numbers.tex”, which the paper is compiled with, changed after this round was built. Publish again to preview options with it.");
    expect(await previewMixedBlock(app, task.name, 1, { units: [word.id, other.id], accepted: [other.id] })).toMatchObject({ unavailable: true });
    // Those already made stay as they were.
    expect(await previewNoteOption(app, task.name, { id: "technique", round: 1, edits: [{ unit: word.id, text: "Technique" }] })).toEqual(option);
  } finally { await f.close(); }
}, 300000);