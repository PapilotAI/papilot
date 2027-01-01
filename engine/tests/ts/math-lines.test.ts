import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { which } from "../../src/core/process.ts";
import { intersects, PdfDocument, union, type Line } from "../../src/render/pdf.ts";
import { mergeMarks, normalize, textChanges, wordMarks } from "../../src/render/pdfdiff.ts";
import type { Mark, Rect } from "../../src/types.ts";
import { pdfBytes } from "../pdf.ts";

// TeX's extension fonts hang these glyphs below an origin that is raised
// towards the line above. `glyphs` counts those in each formula.
const formulas: { name: string; math: string; glyphs: number; landscape?: boolean }[] = [
  { name: "sum", math: String.raw`\sigma_{9}^2 = \frac{1}{N}\sum_{i=1}^{N} (x_i - \bar{x})^2`, glyphs: 1 },
  { name: "product", math: String.raw`p = \prod_{i=1}^{N} x_i`, glyphs: 1 },
  { name: "integral", math: String.raw`v = \int_0^1 f(x)\,dx`, glyphs: 1 },
  { name: "union and intersection", math: String.raw`A = \bigcup_i B_i \bigcap_j C_j`, glyphs: 2 },
  { name: "big parentheses", math: String.raw`y = \bigl( x+1 \bigr)`, glyphs: 2 },
  { name: "bigger brackets", math: String.raw`y = \Bigl[ x+1 \Bigr]`, glyphs: 2 },
  { name: "stretched parentheses", math: String.raw`y = \left(\frac{a}{b}\right)`, glyphs: 2 },
  { name: "radical", math: String.raw`y = \sqrt{\frac{a}{b}}`, glyphs: 1 },
  { name: "big slash", math: String.raw`y = a \big/ b`, glyphs: 1 },
  { name: "landscape sum", math: String.raw`\sum_{i=1}^{N} x_i`, glyphs: 1, landscape: true },
];
const operators = ["\\sum", "\\prod"]
  .flatMap((op) => [" x_i", "(x_i)"].map((operand) => ({ op, operand })))
  .map((example, index) => ({ ...example, index }));
const limits = (upper: string) => operators
  .map(({ op, operand }) => String.raw`\noindent $${op}_{i=1}^{${upper}}${operand}$\clearpage`)
  .join("\n");
const OLD = "Observation 9: the measured latency stays flat as the document grows, and";
const NEW = "Observation 10: latency is flat while the document grows, and";
const page = (first: string, math: string) => String.raw`\noindent ${first}\\
the variance $${math}$ remains bounded\\
for every workload we tried.\clearpage
`;
const source = (first: string, upper: string, subscript: string) => String.raw`\documentclass{article}
\usepackage{graphicx,pdflscape}
\pagestyle{empty}
\begin{document}
${formulas.map((f) => f.landscape
  ? String.raw`\begin{landscape}${page(first, f.math)}\end{landscape}`
  : page(first, f.math)).join("\n")}
\noindent\rotatebox{90}{\begin{minipage}{360pt}
${page(first, formulas[0].math).replace(String.raw`\clearpage`, "")}\end{minipage}}
\clearpage
\noindent Water H$_${subscript}$O and carbon CO$_2$ here.\\
\raisebox{-4pt}{\Huge F}irst 1\textsuperscript{st} $x_i$
\clearpage
${limits(upper)}
\end{document}
`;
const newtxSource = (upper: string) => String.raw`\documentclass{article}
\usepackage{newtxmath}
\pagestyle{empty}
\begin{document}
${limits(upper)}
\end{document}
`;
const compact = (line: Line) => line.text.replace(/\s/g, "");
const tex = Boolean(which("pdflatex"));
const newtx = tex && spawnSync("kpsewhich", ["newtxmath.sty"]).status === 0;

// Every glyph of TeX's math extension font: centred on the math axis, as TeX
// centres operators and delimiters, or standing on the baseline, as it sets
// any other character.
const SLOTS = 128;
const slots = (first: string, centred = true) => String.raw`\documentclass{article}
\pagestyle{empty}
\font\extension=cmex10
\begin{document}
${Array.from({ length: SLOTS }, (_, n) => page(first, String.raw`x ${centred ? String.raw`\vcenter` : ""}{\hbox{\extension\char${n}}} y`)).join("")}
\end{document}
`;

// Lines set with nothing between their boxes. The first has no descender, so
// its baseline is level with the origin of the integral that hangs from the
// top of the second.
const FLAT = "Observation: the measured result remains flat";
const layoutSource = String.raw`\documentclass{article}
\usepackage{graphicx}
\font\extension=cmex10
\pagestyle{empty}
\begin{document}
\lineskip=0pt
\noindent ${FLAT}\\
the variance $a \displaystyle\int b$ remains bounded\\
for every workload we tried.
\clearpage
\noindent Theorem I\\
\hspace*{40pt}$\displaystyle\int b$ remains bounded
\clearpage
\noindent{\extension\char42}x\quad$\Bigg\langle x\Bigg\rangle$\quad{\extension\char42}
\clearpage
\noindent{\extension\char98}\quad\rotatebox{0.01}{{\extension\char98}}
\clearpage
\noindent An \AA ngstr\"om and a caf\'e.
\clearpage
\noindent $A\Bigg\rangle{\scriptscriptstyle i}$\\
$\Bigg\langle A\Bigg\rangle{\scriptscriptstyle i}$
\end{document}
`;

// Text in a font whose line height covers its tallest delimiter, slanted by the
// text matrix as XeTeX's FakeSlant and Word's synthetic italics do, and turned.
// Wide spaces keep the leaning ink of capitals from closing the gap between words.
const turned = [0, 0.2, -0.2].flatMap((slant) => [0, 90, 180, 270, 30].map((angle) => ({ slant, angle })))
  .map((example, number) => ({ ...example, number }));
const turnedSource = (word: string) => String.raw`\documentclass{article}
\usepackage{graphicx}
\pagestyle{empty}
\parindent=0pt
\font\script=cmsy10
\def\slanted#1#2{\pdfsave\pdfsetmatrix{1 0 #1 1}\rlap{\script #2}\pdfrestore\phantom{\script #2}}
\begin{document}
${turned.map(({ slant, angle }) => String.raw`\rotatebox{${angle}}{\begin{minipage}{250pt}plain line above\\
\slanted{${slant}}{SLANTED}\quad\slanted{${slant}}{${word}}\quad\slanted{${slant}}{HERE}\\
plain line below\end{minipage}}\clearpage`).join("\n")}
\pdfsave\pdfsetmatrix{1 0.01 0 1}\rlap{\begin{minipage}{250pt}
Observation 9: the ${word} latency stays flat\\
the variance $\bigl(x+1\bigr)$ remains bounded
\end{minipage}}\pdfrestore
\end{document}
`;

describe.skipIf(!tex)("math glyphs that hang below their origin", () => {
  let folder: string;
  let before: PdfDocument, after: PdfDocument, newtxBefore: PdfDocument, newtxAfter: PdfDocument;
  let slotsBefore: PdfDocument, slotsAfter: PdfDocument, standing: PdfDocument, layout: PdfDocument;
  let turnedBefore: PdfDocument, turnedAfter: PdfDocument;
  function compile(name: string, text: string, engine = "pdflatex") {
    fs.writeFileSync(path.join(folder, name + ".tex"), text);
    execFileSync(engine, ["-interaction=nonstopmode", "-halt-on-error", name + ".tex"], { cwd: folder, stdio: "ignore" });
    return new PdfDocument(path.join(folder, name + ".pdf"));
  }
  beforeAll(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), "papilot-math-"));
    before = compile("before", source(OLD, "N", "2"));
    after = compile("after", source(NEW, "M", "3"));
    slotsBefore = compile("slots-before", slots(OLD));
    slotsAfter = compile("slots-after", slots(NEW));
    standing = compile("standing", slots(OLD, false));
    layout = compile("layout", layoutSource);
    turnedBefore = compile("turned-before", turnedSource("WORDS"));
    turnedAfter = compile("turned-after", turnedSource("TERMS"));
    if (newtx) {
      newtxBefore = compile("newtx-before", newtxSource("N"));
      newtxAfter = compile("newtx-after", newtxSource("M"));
    }
  });
  afterAll(() => {
    before?.close();
    after?.close();
    slotsBefore?.close();
    slotsAfter?.close();
    standing?.close();
    layout?.close();
    turnedBefore?.close();
    turnedAfter?.close();
    newtxBefore?.close();
    newtxAfter?.close();
    fs.rmSync(folder, { recursive: true, force: true });
  });

  it.each(formulas.map((f, number) => ({ ...f, number })))(
    "$name stays on its own line and out of the edit above",
    ({ number, glyphs, landscape }) => {
      const all: Rect = [0, 0, 1000, 1000],
        positions = [{ page: number, clip: all }] as Parameters<typeof textChanges>[2],
        changes = textChanges(before, after, positions, positions);
      for (const [document, first, marks] of [
        [before, OLD, changes.old_marks],
        [after, NEW, changes.new_marks],
      ] as const) {
        const { lines, width, height } = document.page(number),
          text = lines.find((l) => l.text.startsWith("the variance"))!,
          baseline = text.chars[0].origin![1],
          size = text.chars[0].size!;
        if (landscape) expect(width).toBeGreaterThan(height);
        // The edited line reads exactly as written: no glyph from below.
        expect(lines[0].text).toBe(first);
        // The hanging glyphs are among the equation's own lines, with boxes
        // that do not reach into the edited one.
        const hanging = lines
          .slice(1, lines.findIndex((l) => l.text.startsWith("for every")))
          .flatMap((l) => l.chars)
          .filter((c) => c.origin && c.rect[3] - c.origin[1] > size * 0.5);
        expect(hanging).toHaveLength(glyphs);
        for (const glyph of hanging) expect(glyph.rect[1]).toBeGreaterThan(lines[0].chars[0].origin![1]);
        const equation: Rect = [0, baseline - size * 0.5, 1000, baseline];
        const rects = Object.values(marks).flat().map((m) => m.rect);
        expect(rects.length).toBeGreaterThan(0);
        expect(rects.filter((r) => intersects(r, equation))).toEqual([]);
      }
    },
  );

  function checkLimit(left: PdfDocument, right: PdfDocument, index: number) {
    const number = left.length - operators.length + index,
      positions = [{ page: number, clip: left.page(number).bounds, label: "" }],
      changes = textChanges(left, right, positions, positions);
    for (const [document, limit, marks, kind] of [
      [left, "N", changes.old_marks, "removed"],
      [right, "M", changes.new_marks, "added"],
    ] as const) {
      const sheet = document.page(number),
        chars = sheet.lines.flatMap((l) => l.chars),
        upper = chars
          .filter((c) => normalize(c.text) === limit).map((c) => c.rect);
      expect(upper).toHaveLength(1);
      expect(sheet.words.map((w) => w.text)).toEqual(
        sheet.lines.flatMap((line) => line.text.trim().split(/\s+/u)),
      );
      expect(sheet.words.map((w) => normalize(w.text)).join("")).toContain("i=1");
      // The loose boxes of the two limits can overlap in newtxmath. Both
      // comparison paths must keep the mark off the lower limit and operand.
      expect(wordMarks(sheet.words, sheet.bounds, upper, kind)).toEqual([{ kind, rect: upper[0] }]);
      // Older newtxmath lacks a ToUnicode map for \sum/\prod (extracting ASCII P/Q),
      // so token-level textChanges diffs the operator together with the upper limit.
      const limitWord = sheet.words.find((w) => normalize(w.text).includes(limit)),
        asciiOperator = Boolean(limitWord && /^[\p{L}\p{N}_]+$/u.test(normalize(limitWord.text)) && normalize(limitWord.text) !== limit);
      if (asciiOperator) {
        const expected = [upper[0], sheet.lines[0].chars[0].rect]
          .sort((a, b) => Math.round((a[1] + a[3]) / 4) - Math.round((b[1] + b[3]) / 4) || a[0] - b[0])
          .map((rect) => ({ kind, rect }));
        expect(marks[0]).toEqual(expected);
      } else {
        expect(marks[0]).toEqual([{ kind, rect: upper[0] }]);
      }
    }
  }

  it.each(operators)("marks only the changed upper limit of $op before $operand", ({ index }) => {
    checkLimit(before, after, index);
  });

  it.skipIf(!newtx).each(operators)("marks only the changed upper limit of newtxmath $op before $operand", ({ index }) => {
    checkLimit(newtxBefore, newtxAfter, index);
  });

  it("keeps scripts and drop caps in whole words and edit summaries", () => {
    const number = formulas.length + 1,
      sheet = before.page(number),
      positions = [{ page: number, clip: sheet.bounds, label: "" }],
      subscript = sheet.lines[0].chars.find((c) => c.text === "2")!.rect;
    expect(sheet.words.map((w) => normalize(w.text))).toEqual([
      "Water", "H2O", "and", "carbon", "CO2", "here.", "First", "1st", "xi",
    ]);
    expect(sheet.words.map((w) => w.boxes?.length ?? 1)).toEqual([1, 3, 1, 1, 2, 1, 2, 2, 2]);
    expect(wordMarks(sheet.words, sheet.bounds, [subscript], "removed")).toEqual([
      { kind: "removed", rect: subscript },
    ]);
    expect(textChanges(before, after, positions, positions).edits).toEqual([
      { old: "H2O", new: "H3O", truncated: false },
    ]);
  });

  it("places standing and centred delimiters on the enclosed letter's baseline", () => {
    const { lines, words } = layout.page(2),
      letters = lines.flatMap((l) => l.chars).filter((c) => c.text === "x");
    expect(letters).toHaveLength(2);
    expect(words).toHaveLength(3);
    for (const [i, letter] of letters.entries()) {
      expect(words[i].text).toContain("x");
      expect(words[i].baseline).toBeCloseTo(letter.origin![1], 1);
      expect(words[i].size).toBe(letter.size);
    }
    // Without an ordinary letter the inferred baseline is still needed.
    expect(words[2].baseline).toBeGreaterThan(letters[0].origin![1] + letters[0].size!);
  });

  it("clips a small symbol's loose box even with a tiny rotation", () => {
    const heights = layout.page(3).words.map(({ rect }) => rect[3] - rect[1]);
    expect(heights).toHaveLength(2);
    expect(heights[1]).toBeCloseTo(heights[0], 1);
  });

  it("keeps words with raised and overprinted accents whole", () => {
    expect(layout.page(4).words.map((w) => w.text)).toEqual([
      "An", expect.stringContaining("ngstr"), "and", "a", expect.stringMatching(/^caf.*\.$/),
    ]);
  });

  it("keeps the first letter's size when a smaller letter follows a hanging delimiter", () => {
    const { lines, words } = layout.page(5);
    expect(words).toHaveLength(2);
    for (const [i, word] of words.entries()) {
      const [letter, , small] = lines[i].chars.slice(-3);
      expect(normalize(letter.text)).toBe("A");
      expect(small.size).toBeLessThan(letter.size!);
      expect(word.size).toBe(letter.size);
      expect(word.baseline).toBe(letter.origin![1]);
    }
  });

  it("keeps every extension glyph out of the edit above", () => {
    const wrong: string[] = [];
    let drawn = 0;
    for (let number = 0; number < SLOTS; number++) {
      const positions = [{ page: number, clip: [0, 0, 1000, 1000] }] as Parameters<typeof textChanges>[2],
        changes = textChanges(slotsBefore, slotsAfter, positions, positions);
      for (const [document, first, marks] of [
        [slotsBefore, OLD, changes.old_marks],
        [slotsAfter, NEW, changes.new_marks],
      ] as const) {
        const lines = document.page(number).lines,
          text = lines.find((l) => l.text.startsWith("the variance"))!,
          baseline = text.chars[0].origin![1],
          size = text.chars[0].size!,
          equation: Rect = [0, baseline - size * 0.5, 1000, baseline];
        // The formula holds x, the glyph and y.
        const between = lines.slice(1, lines.findIndex((l) => l.text.startsWith("for every"))).flatMap((l) => l.chars);
        if (between.filter((c) => c.origin && c.text.trim()).length > "thevariancexyremainsbounded".length) drawn++;
        if (lines[0].text !== first) wrong.push(`${number}: ${lines[0].text}`);
        const rects = Object.values(marks).flat().map((m) => m.rect);
        if (!rects.length || rects.some((r) => intersects(r, equation))) wrong.push(`${number}: marks`);
      }
    }
    expect(wrong).toEqual([]);
    expect(drawn).toBe(SLOTS * 2);
  });

  it("keeps every extension glyph that stands on the baseline on its line", () => {
    const split: string[] = [];
    for (let number = 0; number < SLOTS; number++) {
      const lines = standing.page(number).lines;
      // Synthetic spaces alone between x and y cannot stand in for the glyph.
      if (lines.length !== 3 || !/^the variance x.*\S.*y remains bounded$/su.test(lines[1].text))
        split.push(`${number}: ${lines.map((l) => l.text).join(" | ")}`);
    }
    expect(split).toEqual([]);
  });

  it.each(turned)("marks only the changed word of tall-font text slanted $slant and turned $angle degrees", ({ angle, number }) => {
    const positions = [{ page: number, clip: turnedBefore.page(number).bounds, label: "" }],
      changes = textChanges(turnedBefore, turnedAfter, positions, positions);
    expect(changes.edits).toEqual([{ old: "WORDS", new: "TERMS", truncated: false }]);
    for (const [document, marks] of [
      [turnedBefore, changes.old_marks],
      [turnedAfter, changes.new_marks],
    ] as const) {
      const { lines, words } = document.page(number);
      expect(lines).toHaveLength(3);
      expect(words).toHaveLength(9);
      const { rect } = words[4],
        size = lines[1].chars[0].size!;
      if (angle % 90) {
        // Bounds of a turned line-high box; its neighbours' can overlap it.
        expect(lines[1].chars[0].rect[3] - lines[1].chars[0].rect[1]).toBeLessThan(size * 1.6);
        continue;
      }
      expect(Object.values(marks).flat().map((m) => m.rect)).toEqual([rect]);
      const across = angle % 180 ? 0 : 1;
      expect(rect[across + 2] - rect[across]).toBeLessThan(size * 1.15);
      // The boxes follow the letters' advances, without the slant's lean.
      for (const other of [words[3], words[5]]) expect(intersects(rect, other.rect)).toBe(false);
    }
  });

  it("keeps hanging parentheses out of the edit above a sloping baseline", () => {
    const page = turned.length,
      positions = [{ page, clip: turnedBefore.page(page).bounds, label: "" }],
      changes = textChanges(turnedBefore, turnedAfter, positions, positions);
    expect(changes.edits).toEqual([{ old: "WORDS", new: "TERMS", truncated: false }]);
    for (const [document, word, marks] of [
      [turnedBefore, "WORDS", changes.old_marks],
      [turnedAfter, "TERMS", changes.new_marks],
    ] as const) {
      const { lines, words } = document.page(page);
      expect(lines[0].text).toBe(`Observation 9: the ${word} latency stays flat`);
      expect(marks[0].map((m) => m.rect)).toEqual([words.find((w) => w.text === word)!.rect]);
    }
  });

  it("distinguishes slanted scripts and math font changes from word spaces", () => {
    const scripts = [[180, 0], [180, 0.2], [270, 0.3], [90, -0.5], [0, 0.5], [180, -0.5], [0, -0.5]];
    const document = compile("scripts", String.raw`\documentclass{article}
\usepackage{graphicx}
\pagestyle{empty}
\def\sample{Water H$_2$O and carbon CO$_2$ here. H$^2$O and CO$^2$ here.}
\def\slanted#1#2{\pdfsave\pdfsetmatrix{1 0 #1 1}\rlap{#2}\pdfrestore\phantom{#2}}
\begin{document}
${scripts.map(([angle, slant]) => String.raw`\rotatebox{${angle}}{\begin{minipage}{300pt}
\slanted{${slant}}{\sample}\\
\slanted{${slant}}{\tiny\sample}\\
\slanted{${slant}}{Compute $f(x)$ and $g(x)$ here.}\\
\slanted{${slant}}{$V(x)$ and $P(Y)$ and $V$-test.}
\end{minipage}}\clearpage`).join("\n")}
\end{document}
`);
    try {
      for (const [i, matrix] of scripts.entries()) {
        const page = document.page(i),
          sample = "Water H2O and carbon CO2 here. H2O and CO2 here.";
        expect(page.lines.map((line) => line.text), matrix.join(", ")).toEqual([
          sample, sample, "Compute f(x) and g(x) here.", "V(x) and P(Y) and V-test.",
        ]);
        expect(page.search("H2O")).toHaveLength(4);
        expect(page.search("f(x)")).toHaveLength(1);
        expect(page.search("V(x)")).toHaveLength(1);
      }
    } finally {
      document.close();
    }
  });

  it.skipIf(!which("xelatex"))("keeps tall narrow bars searchable in rotated text", () => {
    const document = compile("bars", String.raw`\documentclass{article}
\usepackage{graphicx,fontspec}
\pagestyle{empty}
\begin{document}
\rotatebox{90}{a||b}
\end{document}
`, "xelatex");
    try {
      const page = document.page(0);
      expect(page.lines.map((line) => line.text)).toEqual(["a||b"]);
      expect(page.search("a||b")).toHaveLength(1);
    } finally {
      document.close();
    }
  });

  it("handles text that runs up the page", () => {
    // The rotated minipage turns the first page's text a quarter. Its first line is
    // whole, and the rest reads as it does upright, whichever character
    // pdflatex names the sum by.
    for (const [document, first] of [[before, OLD], [after, NEW]] as const) {
      const lines = document.page(formulas.length).lines.map(compact);
      expect(lines).toContain(first.replace(/\s/g, ""));
      expect(lines).toEqual(document.page(0).lines.map(compact));
    }
  });

  it("keeps a line whole when its box touches a hanging glyph below", () => {
    const lines = layout.page(0).lines.map((l) => l.text);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe(FLAT);
    expect(lines[1]).toMatch(/^the variance a.+b remains bounded$/s);
  });

  it("separates a hanging glyph that starts the next line at the same origin height", () => {
    const lines = layout.page(1).lines.map((l) => l.text);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe("Theorem I");
    expect(lines[1]).toMatch(/^.+b remains bounded$/s);
  });
});

it("marks only the raised limit of a standing integral on a sloping baseline", () => {
  const integral = (limit: number) => new PdfDocument(pdfBytes([
    `BT /F 10 Tf 1 0.01 0 1 100 150 Tm <F2> Tj 4 Ts (${limit}) Tj ET`,
  ], [600, 600], "Symbol"));
  const before = integral(2), after = integral(3);
  try {
    const positions = [{ page: 0, clip: before.page(0).bounds, label: "" }],
      changes = textChanges(before, after, positions, positions);
    for (const [sheet, marks] of [[before.page(0), changes.old_marks], [after.page(0), changes.new_marks]] as const) {
      expect(marks[0].map((m) => m.rect)).toEqual([sheet.lines[0].chars[1].rect]);
    }
  } finally {
    before.close();
    after.close();
  }
});

it.each(["1 0 0.5 1", "1 0 -0.5 1", "-1 0 -0.5 -1", "0 1 -1 0.5"])(
  "keeps word spaces when slanted ink crosses the gap (%s)",
  (matrix) => {
    // Quarter-em word spaces and a small gap inside the edited word.
    const document = (word: string) => new PdfDocument(pdfBytes([
      `BT /F 10 Tf ${matrix} 300 300 Tm [(BIG) -250 (${word.slice(0, 2)}) -40 (${word.slice(2)}) -250 (HERE)] TJ ET`,
    ]));
    const before = document("WORDS"), after = document("TERMS");
    try {
      const positions = [{ page: 0, clip: before.page(0).bounds, label: "" }],
        changes = textChanges(before, after, positions, positions);
      expect(changes.edits).toEqual([{ old: "WORDS", new: "TERMS", truncated: false }]);
      expect(before.page(0).lines[0].text).toBe("BIG WORDS HERE");
      expect(after.page(0).lines[0].text).toBe("BIG TERMS HERE");
      expect(changes.old_marks[0].map((m) => m.rect)).toEqual([before.page(0).words[1].rect]);
      expect(changes.new_marks[0].map((m) => m.rect)).toEqual([after.page(0).words[1].rect]);
    } finally {
      before.close();
      after.close();
    }
  },
);

it("keeps an italic word searchable and highlights just its edit across overhanging letters", () => {
  const document = (word: string) => new PdfDocument(pdfBytes([
    `BT /F 10 Tf 150 150 Td [(of) -330 (${word})] TJ ET`,
    `BT /F 10 Tf 150 150 Td (of) Tj ET BT /F 10 Tf 160.28 150 Td (${word}) Tj ET`,
    `BT /F 10 Tf 150 150 Td (of) Tj /F1 10 Tf [-240 (${word})] TJ ET`,
  ], [600, 600], "Times-Italic", (ctx) => {
    const font = (BaseFont: string) => ctx.register(ctx.obj({ Type: "Font", Subtype: "Type1", BaseFont }));
    return { Font: { F: font("Times-Italic"), F1: font("Times-Roman") } };
  }));
  const before = document("failure"), after = document("future");
  try {
    for (let page = 0; page < before.length; page++) {
      const positions = [{ page, clip: before.page(page).bounds, label: "" }],
        changes = textChanges(before, after, positions, positions);
      expect(before.page(page).text()).toBe("of failure");
      expect(before.page(page).search("of failure")).toHaveLength(1);
      expect(after.page(page).text()).toBe("of future");
      expect(changes.edits).toEqual([{ old: "failure", new: "future", truncated: false }]);
      expect(changes.old_marks[0].map((m) => m.rect)).toEqual([before.page(page).words[1].rect]);
      expect(changes.new_marks[0].map((m) => m.rect)).toEqual([after.page(page).words[1].rect]);
    }
  } finally {
    before.close();
    after.close();
  }
});

it("preserves tight word spaces in horizontally compressed text", () => {
  const document = new PdfDocument(pdfBytes([
    "BT /F 10 Tf 50 Tz 100 150 Td [(BIG) -150 (WORD)] TJ ET",
    "BT /F 10 Tf 60 Tz 100 150 Td (CO) Tj /F 7 Tf -3.5 Ts (2) Tj /F 10 Tf 0 Ts [-180 (here)] TJ ET",
  ]));
  try {
    expect(document.page(0).text()).toBe("BIG WORD");
    expect(document.page(1).text()).toBe("CO2 here");
    expect(document.page(1).search("CO2 here")).toHaveLength(1);
  } finally {
    document.close();
  }
});

it.each([["x", 5], ["f", 3.33]] as const)("keeps an independently slanted superscript attached after %s", (base, advance) => {
  // The superscript starts at the end of the advance, as with XeTeX
  // FakeSlant. The ink of f extends beyond this point.
  const document = (end: string) => new PdfDocument(pdfBytes([
    `BT /F 10 Tf 1 0 0.2 1 100 150 Tm (${base}) Tj ET
     BT /F 7 Tf 1 0 0.2 1 ${100 + advance} 153.6 Tm (2) Tj ET
     BT /F 10 Tf 1 0 0.2 1 ${104 + advance} 150 Tm (${end}) Tj ET`,
    `BT /F 10 Tf 0 1 -1 0.2 100 150 Tm (${base}) Tj ET
     BT /F 7 Tf 0 1 -1 0.2 96.4 ${150 + advance} Tm (12) Tj ET
     BT /F 10 Tf 0 1 -1 0.2 100 ${160 + advance} Tm (${end}) Tj ET`,
  ], [600, 600], "Times-Roman"));
  const before = document("y"), after = document("z");
  try {
    const positions = [{ page: 0, clip: before.page(0).bounds, label: "" }];
    expect(before.page(0).text()).toBe(`${base}2y`);
    expect(before.page(0).search(`${base}2y`)).toHaveLength(1);
    expect(textChanges(before, after, positions, positions).edits).toEqual([
      { old: `${base}2y`, new: `${base}2z`, truncated: false },
    ]);
    expect(before.page(1).text()).toBe(`${base}12 y`);
  } finally {
    before.close();
    after.close();
  }
});

it("preserves a word space after a subscript when only the next font leans", () => {
  const document = new PdfDocument(pdfBytes([
    "BT /F 10 Tf 100 150 Td (H) Tj /F 7 Tf 7.22 -3.5 Td (2) Tj ET " +
    "BT /F 10 Tf 1 0 0.2 1 113.612 150 Tm (O) Tj ET",
  ]));
  try {
    expect(document.page(0).text()).toBe("H2 O");
  } finally {
    document.close();
  }
});

it("keeps a strongly slanted word's highlight off the line above", () => {
  const document = (word: string) => new PdfDocument(pdfBytes([
    `BT /F 10 Tf 150 162 Td (top line here) Tj ET BT /F 10 Tf 1 0 1.2 1 150 150 Tm (${word}) Tj ET`,
  ]));
  const before = document("WORD"), after = document("TERM");
  try {
    const positions = [{ page: 0, clip: before.page(0).bounds, label: "" }],
      changes = textChanges(before, after, positions, positions);
    for (const [sheet, marks] of [[before.page(0), changes.old_marks], [after.page(0), changes.new_marks]] as const) {
      expect(marks[0]).toHaveLength(1);
      const { rect } = marks[0][0], above = sheet.lines[0].rect;
      expect(intersects(rect, above)).toBe(false);
      expect(rect[3] - rect[1]).toBeCloseTo(above[3] - above[1], 2);
    }
  } finally {
    before.close();
    after.close();
  }
});

// A = ascender, B = tall standing glyph, x = x-height, S = hanging operator, in a
// Type 3 font whose text matrix is flipped. The first line starts at x-height,
// where an operator taken to stand on its origin would join it.
function type3(
  scale: number,
  up: number,
  name = "",
  rows: [number, number, string][] = [[30, 700, "xAxxAxAAx"], [42, 696, "S"], [30, 688, "xA"]],
) {
  const box = (y0: number, y1: number) => {
    const body = `6 0 d0 0 ${y0 * up} 5 ${(y1 - y0) * up} re f`;
    return `<</Length ${body.length}>>stream\n${body}\nendstream`;
  };
  const content = rows.map(([x, y, text]) => `BT /F 10 Tf 1 0 0 -1 ${x} ${y} Tm (${text}) Tj ET`).join(" ");
  const objects = [
    "<</Type/Catalog/Pages 2 0 R>>",
    "<</Type/Pages/Kids[3 0 R]/Count 1>>",
    "<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</Font<</F 5 0 R>>>>/Contents 4 0 R>>",
    `<</Length ${content.length}>>stream\n${content}\nendstream`,
    `<</Type/Font/Subtype/Type3${name}/FontBBox[0 -10 6 10]/FontMatrix[.1 0 0 ${scale} 0 0]/FirstChar 65/LastChar 120/Widths[${Array(56).fill(6).join(" ")}]/Resources<<>>/Encoding<</Type/Encoding/Differences[65/A/B 83/S 120/x]>>/CharProcs<</A 6 0 R/x 7 0 R/S 8 0 R/B 9 0 R>>>>`,
    box(0, 7),
    box(0, 4),
    box(-10, 0),
    box(-3, 8),
  ];
  let data = "%PDF-1.4\n";
  const offsets = objects.map((o, i) => {
    const at = data.length;
    data += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return at;
  });
  const xref = data.length;
  data += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => String(o).padStart(10, "0") + " 00000 n \n").join("")}trailer<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`;
  return new PdfDocument(Buffer.from(data, "latin1"));
}

// dvips writes its bitmap fonts as Type 3 with a matrix that flips the glyphs
// back upright, so the text matrix alone says that they hang.
it.each([
  ["glyphs drawn upside down", 0.1, -1, ""],
  ["a flipped font matrix", -0.1, 1, ""],
  ["a named font", -0.1, 1, "/BaseFont/Bitmap"],
])("reads Type 3 text whose flipped text matrix is undone by %s", (_name, scale, up, name) => {
  const document = type3(scale, up, name);
  try {
    expect(document.page(0).lines[0].text).toBe("xAxxAxAAx");
    expect(document.page(0).lines.slice(1).map((l) => l.text).join("")).toContain("S");
  } finally {
    document.close();
  }
});

it("only blocks a horizontal merge when the intervening script is at the same height", () => {
  const upper: Rect = [10, 10, 15, 17],
    lower: Rect = [10, 19, 22, 26],
    words = [{ rect: union(upper, lower), boxes: [upper, lower] }];
  expect(mergeMarks([
    { kind: "added", rect: upper },
    { kind: "added", rect: [23, 10, 28, 17] },
  ], words)).toEqual([{ kind: "added", rect: [10, 10, 28, 17] }]);
  const around: Mark[] = [
    { kind: "removed", rect: [4, 19, 9, 26] },
    { kind: "removed", rect: [23, 19, 28, 26] },
  ];
  expect(mergeMarks(around, words)).toEqual(around);
});

it("gives a script beside a tall standing glyph its own box within the word", () => {
  const document = type3(-0.1, 1, "", [[30, 700, "B"], [36, 704, "x"], [30, 680, "A"], [36, 684, "x"]]);
  try {
    const { lines, words } = document.page(0);
    expect(words.map((w) => w.text)).toEqual(["Bx", "Ax"]);
    expect(words[0].boxes).toEqual(lines[0].chars.map((c) => c.rect));
    expect(words[1].boxes).toBeUndefined();
  } finally {
    document.close();
  }
});

it("keeps a raised marker after a deep glyph on the run's baseline", () => {
  const document = type3(-0.1, 1, "", [[30, 700, "xS"], [42, 704, "x"]]);
  try {
    expect(document.page(0).lines.map((l) => l.text)).toEqual(["xSx"]);
  } finally {
    document.close();
  }
});

it("keeps adjacent hanging operators on their common math baseline", () => {
  const document = type3(-0.1, 1, "", [[30, 700, "x"], [36, 707.5, "SS"], [48, 700, "x"]]);
  try {
    expect(document.page(0).lines.map((l) => l.text)).toEqual(["xSSx"]);
  } finally {
    document.close();
  }
});

// Nothing undoes the flip here: the text is mirrored and its ascenders point
// down the page, where hanging glyphs have their ink.
it("anchors a mirrored run on its ordinary glyphs even when a capital comes first", () => {
  const document = type3(0.1, 1, "", [[30, 700, "AxxAxAAx"], [33, 689, "xxA"]]);
  try {
    expect(document.page(0).lines.map((l) => l.text)).toEqual(["AxxAxAAx", "xxA"]);
  } finally {
    document.close();
  }
});

it("keeps an all-capital mirrored line separate from a mixed-case one", () => {
  const document = type3(0.1, 1, "", [[30, 689, "AxxAxAAx"], [33, 700, "AAAA"]]);
  try {
    const sheet = document.page(0);
    expect(sheet.lines.map((l) => l.text)).toEqual(["AxxAxAAx", "AAAA"]);
    expect(sheet.words.map((w) => w.text)).toEqual(["AxxAxAAx", "AAAA"]);
  } finally {
    document.close();
  }
});

it.each([
  ["glyphs drawn upright", 0.1, 1],
  ["glyphs flipped twice", -0.1, -1],
])("keeps the lines of mirrored Type 3 text whole, with %s", (_name, scale, up) => {
  const document = type3(scale, up);
  try {
    expect(document.page(0).lines.map((l) => l.text)).toEqual(expect.arrayContaining(["xAxxAxAAx", "xA"]));
  } finally {
    document.close();
  }
});
