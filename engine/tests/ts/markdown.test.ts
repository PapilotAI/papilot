import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { Builder } from "../../src/core/build.ts";
import { loadProject, writeSettings } from "../../src/core/config.ts";
import { App } from "../../src/server.ts";
import type { Unit } from "../../src/types.ts";
import { Repo } from "../../src/core/git.ts";

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) await fs.promises.rm(folder, { recursive: true, force: true });
});
function repository(files: Record<string, string>) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "papilot-markdown-")), root = path.join(base, "repo");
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
const NOTES = `---
title: Notes
---
# Reading speed

Typesetting changed reading speed
by up to twelve percent.

- first
- second
`;

it("builds a Markdown document by keeping its source, reusing an unchanged tree", async () => {
  const { root, repo } = repository({ "notes.md": NOTES, "other.txt": "not part of the document\n" });
  const project = loadProject(root, undefined, "notes.md");
  expect(project.format).toBe("markdown");
  const builder = new Builder(project, repo), built = await builder.build("HEAD");
  expect(path.relative(built.root, built.pdf)).toBe("notes.md");
  expect(fs.readFileSync(built.pdf, "utf8")).toBe(NOTES);
  expect(fs.realpathSync(built.pdf)).not.toBe(fs.realpathSync(path.join(root, "notes.md")));
  expect((await builder.build("HEAD")).key).toBe(built.key);
});

it("reviews a Markdown edit from its source, without a PDF, and accepts it", async () => {
  const { root } = repository({ "notes.md": NOTES });
  writeSettings(root, { main: "notes.md", source_dir: "" });
  const app = new App(root);
  app.url = "http://127.0.0.1:9";
  try {
    const task = app.tasks.create("markdown-edit"), file = path.join(task.worktree, "notes.md");
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("by up to twelve percent", "by as much as twelve percent"));
    const job = app.publisher.submit(task.name);
    await app.publisher.join();
    expect(app.publisher.job(job.id).result).toMatchObject({ outcome: "published" });
    const review = app.review.roundDetail(task.name, 1);
    expect(review.markdown).toEqual({ file: "notes.md", before: NOTES, after: NOTES.replace("by up to twelve percent", "by as much as twelve percent") });
    expect(review.sourceOnly).toBeUndefined();
    expect(review.rendering).toBeUndefined();
    expect(review.units.map((unit) => [unit.file, unit.old_start, unit.new_start])).toEqual([["notes.md", 7, 7]]);
    expect(review.loose).toEqual([{ kind: "change", units: [review.units[0].id], identical: false, before: [], after: [] }]);
    await app.review.decide(task.name, { action: "accept", round: 1, changes: review.units.map((unit) => unit.id) });
    expect(app.review.pageState(task.name).decisions).toEqual({ [review.units[0].id]: "accepted" });
  } finally {
    await app.close();
  }
}, 120000);

it("shows a Markdown change as its rendered blocks, with the edited words marked", async () => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { MarkdownChange } = await import("../../src/web/MarkdownChange.tsx");
  const after = NOTES.replace("by up to twelve percent", "by as much as **twelve** percent");
  const unit = { id: "c001", file: "notes.md", status: "modified", kind: "text", whole_file: false, ops: [], old_start: 7, old_end: 7, new_start: 7, new_end: 7, old_text: "", new_text: "", truncated: false } satisfies Unit;
  // An edit to another file in the same round is not looked up in the document.
  const other = { ...unit, id: "c002", file: "refs.bib", old_start: 3, old_end: 3, new_start: 3, new_end: 3 } satisfies Unit;
  const html = renderToStaticMarkup(createElement(MarkdownChange, { sides: { file: "notes.md", before: NOTES, after }, units: [unit, other] }));
  // The whole paragraph, on both sides, starting at its first line.
  expect(html).toContain('<p data-line="6-7">Typesetting changed reading speed\nby <del>up to</del> twelve percent.</p>');
  // Emphasis added around a word marks the formatting element without treating the word itself as new text.
  expect(html).toContain('<p data-line="6-7">Typesetting changed reading speed\nby <ins>as much as</ins> <strong data-changed="ins">twelve</strong> percent.</p>');
  expect(html).not.toContain("first");
  expect(renderToStaticMarkup(createElement(MarkdownChange, { sides: { file: "notes.md", before: NOTES, after }, units: [other] }))).toBe("");
});

it("hides front matter, normalizes math, renders local images and marks formatting-only edits in MarkdownChange", async () => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { MarkdownChange } = await import("../../src/web/MarkdownChange.tsx");
  const before = "---\ntitle: Draft\n---\nPrice is $5 and \\(x^2\\) for plain text.\n\n![Fig](figs/a.png)\n";
  const after = "---\ntitle: Draft\n---\nPrice is $5 and \\(x^3\\) for **plain** text.\n\n![Fig](figs/a.png)\n";
  const unit = { id: "c001", file: "notes.md", status: "modified", kind: "text", whole_file: false, ops: [], old_start: 4, old_end: 4, new_start: 4, new_end: 4, old_text: "", new_text: "", truncated: false } satisfies Unit;
  const html = renderToStaticMarkup(createElement(MarkdownChange, { sides: { file: "notes.md", before, after }, units: [unit] }));
  expect(html).not.toContain("title: Draft");
  expect(html).toContain("$5");
  expect(html).toContain("katex");
  expect(html).toContain('<span data-changed="del"><span class="katex">');
  expect(html).toContain('<span data-changed="ins"><span class="katex">');
  expect(html).toContain('<strong data-changed="ins">plain</strong>');

  const imgUnit = { ...unit, id: "c002", file: "docs/notes.md", old_start: 6, old_end: 6, new_start: 6, new_end: 6 };
  const imgAfter = after.replace("figs/a.png", "figs/b.png");
  const imgHtml = renderToStaticMarkup(createElement(MarkdownChange, { sides: { file: "docs/notes.md", before: after, after: imgAfter }, units: [imgUnit] }));
  expect(imgHtml).toContain('src="manuscript/asset?path=figs%2Fa.png&amp;doc=docs%2Fnotes.md"');
  expect(imgHtml).toContain('src="manuscript/asset?path=figs%2Fb.png&amp;doc=docs%2Fnotes.md"');
});

it("keeps fenced code blocks intact across blank lines and renders pure insertions/deletions cleanly", async () => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { MarkdownChange } = await import("../../src/web/MarkdownChange.tsx");
  const { blockSpan } = await import("../../src/web/markdown-source.ts");

  const doc = "Intro.\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\nOutro.\n";
  const fence = blockSpan(doc, 4, 4);
  expect(fence.text).toBe("```ts\nconst a = 1;\n\nconst b = 2;\n```");
  expect(fence.line).toBe(3);

  // Pure block insertion at EOF should show empty Before, not diff the untouched paragraph.
  const beforeIns = "First paragraph.\n";
  const afterIns = "First paragraph.\n\nSecond paragraph.\n";
  const insUnit = { id: "c001", file: "notes.md", status: "modified", kind: "text", whole_file: false, ops: [["insert", 1, 1, 1, 3]], old_start: 1, old_end: 1, new_start: 2, new_end: 3, old_text: "", new_text: "\nSecond paragraph.\n", truncated: false } satisfies Unit;
  const insHtml = renderToStaticMarkup(createElement(MarkdownChange, { sides: { file: "notes.md", before: beforeIns, after: afterIns }, units: [insUnit] }));
  expect(insHtml).toContain("Not in the earlier version.");
  expect(insHtml).toContain("<ins>Second paragraph.</ins>");
  expect(insHtml).not.toContain("First paragraph.");

  // Pure block deletion at EOF should show empty After, not diff the untouched paragraph.
  const delUnit = { id: "c002", file: "notes.md", status: "modified", kind: "text", whole_file: false, ops: [["delete", 1, 3, 1, 1]], old_start: 2, old_end: 3, new_start: 1, new_end: 1, old_text: "\nSecond paragraph.\n", new_text: "", truncated: false } satisfies Unit;
  const delHtml = renderToStaticMarkup(createElement(MarkdownChange, { sides: { file: "notes.md", before: afterIns, after: beforeIns }, units: [delUnit] }));
  expect(delHtml).toContain("<del>Second paragraph.</del>");
  expect(delHtml).toContain("Removed.");
  expect(delHtml).not.toContain("First paragraph.");
});
