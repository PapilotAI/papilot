import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { App } from "../../src/server.ts";
import { Builder, BuildError } from "../../src/core/build.ts";
import { detectMain, formatOf, loadProject } from "../../src/core/config.ts";
import { Repo } from "../../src/core/git.ts";
import { which } from "../../src/core/process.ts";
import { SynctexIndex } from "../../src/render/synctex.ts";
import { alignWords, textMapFile, tokens } from "../../src/render/text-map.ts";

const typst = Boolean(which("typst"));
const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) await fs.promises.rm(folder, { recursive: true, force: true });
});
function repository(files: Record<string, string>) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "papilot-typst-")), root = path.join(base, "repo");
  folders.push(base);
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  const repo = new Repo(root);
  repo.run(["init", "-q"]);
  repo.run(["-c", "user.name=Test", "-c", "user.email=test@localhost", "add", "."]);
  repo.run(["-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-qm", "initial"]);
  return { root, repo };
}
const MAIN = `#import "template.typ": paper
#show: paper
= Introduction
Typst papers compile in Papilot. This sentence continues on
the next source line and still reads as one paragraph.

#include "chapters/method.typ"
`;
const METHOD = `= Method
We measure every quantity twice and report the mean.
`;

it("tokenizes words, splitting Han and kana into characters", () => {
  expect(tokens("Typst’s ﬁrst-class 中文支持 works").map((t) => t.text)).toEqual(["typst", "s", "ﬁrst", "class", "中", "文", "支", "持", "works"]);
});

it("aligns words in order and skips words only one side has", () => {
  const printed = "1 introduction typst papers compile in papilot".split(" ");
  const source = "set heading numbering introduction typst papers compile in papilot".split(" ");
  expect(alignWords(printed, source)).toEqual([[1, 3], [2, 4], [3, 5], [4, 6], [5, 7], [6, 8]]);
  // Long inputs go through the unique-word anchors rather than the exact LCS.
  const long = Array.from({ length: 2000 }, (_, i) => `w${i}`);
  expect(alignWords(long, ["noise", ...long]).length).toBe(2000);
});

it("finds the Typst root document and keeps TeX papers first", () => {
  const { root } = repository({ "main.typ": MAIN, "template.typ": "#let paper(body) = body\n", "chapters/method.typ": METHOD });
  expect(detectMain(root)).toBe("main.typ");
  expect(formatOf("main.typ")).toBe("typst");
  expect(formatOf("notes/draft.md")).toBe("markdown");
  expect(formatOf("paper/main.tex")).toBe("latex");
  fs.writeFileSync(path.join(root, "paper.tex"), "\\documentclass{article}\n\\begin{document}\nTeX\n\\end{document}\n");
  expect(detectMain(root)).toBe("paper.tex");
});

it.skipIf(!typst)("compiles a Typst paper and maps its PDF to source lines", async () => {
  const { root, repo } = repository({ "main.typ": MAIN, "template.typ": "#let paper(body) = { set heading(numbering: \"1.\"); body }\n", "chapters/method.typ": METHOD });
  const project = loadProject(root);
  expect(project.format).toBe("typst");
  const builder = new Builder(project, repo), built = await builder.build("HEAD");
  expect(fs.existsSync(built.pdf)).toBe(true);
  expect(path.basename(built.pdf)).toBe("main.pdf");
  expect(fs.existsSync(textMapFile(built.pdf))).toBe(true);
  const index = new SynctexIndex(built.pdf, { root: built.root, cwd: built.cwd });
  try {
    // Both source lines of the paragraph, and the included chapter.
    const first = index.view("main.typ", 4), second = index.view("main.typ", 5), method = index.view("chapters/method.typ", 2);
    expect(first.length).toBeGreaterThan(0);
    expect(second.length).toBeGreaterThan(0);
    expect(method.length).toBeGreaterThan(0);
    // Code lines print nothing.
    expect(index.view("main.typ", 1)).toEqual([]);
    const [page, , , h, v, W, H] = method[0];
    const hits = index.edit(page, h + W / 2, v - H / 2);
    expect(hits.map((hit) => [path.relative(built.cwd, hit.input), hit.line])).toEqual([["chapters/method.typ", 2]]);
  } finally {
    index.close();
  }
  // An unchanged tree reuses the build.
  expect((await builder.build("HEAD")).key).toBe(built.key);
});

it.skipIf(!typst)("reports Typst errors with their source location", async () => {
  const { root, repo } = repository({ "main.typ": "= Title\n#undefined-function()\n" });
  const builder = new Builder(loadProject(root), repo);
  const error = await builder.build("HEAD").then(() => null, (failure: unknown) => failure);
  expect(error).toBeInstanceOf(BuildError);
  expect((error as BuildError).message).toBe("Typst failed to compile.");
  expect((error as BuildError).details.join("\n")).toMatch(/^main\.typ:2:\d+: error: unknown variable/m);
});

it.skipIf(!typst)("reviews an edit to an included Typst file as a text change", async () => {
  const { root } = repository({ "main.typ": MAIN, "template.typ": "#let paper(body) = body\n", "chapters/method.typ": METHOD });
  const app = new App(root);
  app.url = "http://127.0.0.1:9";
  try {
    const task = app.tasks.create("typst-edit"), file = path.join(task.worktree, "chapters/method.typ");
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("twice and report the mean", "three times and report the median"));
    const job = app.publisher.submit(task.name);
    await app.publisher.join();
    // Two word-level edits, each typeset where its source line is.
    expect(app.publisher.job(job.id).result).toMatchObject({ outcome: "published", kinds: { text: 2 } });
    const review = app.review.roundDetail(task.name, 1);
    expect(review.units.map((unit) => [unit.file, unit.visual, unit.old_text.trim(), unit.new_text.trim()])).toEqual([
      ["chapters/method.typ", "text", "twice", "three times"],
      ["chapters/method.typ", "text", "mean", "median"],
    ]);
    // Typst papers have no TeX outline, so their changes are not grouped by section.
    const change = [...review.sections.flatMap((section) => section.blocks), ...review.loose].find((block) => block.kind === "change");
    expect(change && change.kind === "change" && change.before.length && change.after.length).toBeTruthy();
  } finally {
    await app.close();
  }
}, 120000);
