import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { draftSources, placeCompiledSource, revision } from '../src/server/manuscript-source.ts';
import { editGraphic, figureProperties, resizeBox, resizeTable } from '../src/web/visual-objects.ts';
import { printedImage, placeLines } from '../src/server/build-problems.ts';
import { pdfWords } from '../src/server/manuscript.ts';
import { adjustableTable, cellInputHtml, cellInputValue, inlineToHtml, mergeTableCells, mergedTableCells, parseVisualDocument, renderVisualDocument, serializeTableLatex, visualDraft, withColumnWidths, withRowHeights, withTableAlignment, fillTableLine, pagedTable, shortTable } from '../src/web/visual-latex.ts';
import { editedRuns, missingPrintedTail, printedPassage, printedStatement, printedPrefix, runAt, uniquePrintedLine, wordRuns, type PrintedWord } from '../src/web/visual-geometry.ts';
import { additiveRowHeights, averageRowStruts, equalRowHeights } from '../src/web/row-heights.ts';
import { averageColumnWidths, columnDrag, selectedColumns, shiftColumnWidths } from '../src/web/column-widths.ts';
import { LineIndex } from '../src/web/lasuit/position.ts';
import { pdfPoint, pdfSpan, samePrintedText, type WordPage } from '../src/web/visual-pdf-selection.ts';

test('manual table pagination round-trips captions, labels, alignment and local column settings', () => {
  const original = String.raw`\begin{table}[ht]
\raggedleft
\caption[Short]{A \textbf{formatted} title}%
\label{tab:sample}
{\setlength{\tabcolsep}{5pt}\begin{tabular}{lc}
A & B \\ \hline
C & D \\
\end{tabular}}
\end{table}`;
  for (const dual of [false, true]) {
    const env = dual ? 'supertabular' : 'longtable';
    const long = pagedTable(original, dual)!;
    assert.ok(long.includes('\\begin{' + env + '}'));
    assert.equal(shortTable(long), original);
    const text = '\\begin{document}\n' + long + 'After\\end{document}';
    const parsed = parseVisualDocument('main.tex', { 'main.tex': { text, revision: '1' } });
    assert.equal(parsed.blocks[0].table?.paged, env);
    assert.equal(parsed.blocks[0].table?.rows.length, 2);
    assert.equal(parsed.blocks[1].latex, 'After');
  }
  assert.equal(pagedTable(original.replaceAll('{table}', '{table*}'), true), undefined);
  assert.equal(shortTable(String.raw`\begin{longtable}{cc}A&B\\\endhead C&D\\\end{longtable}`), undefined);
});

test('container sizing follows the local line and leaves long tables breakable', () => {
  const image = String.raw`\includegraphics[width=2cm,height=1cm,clip]{plot}`;
  const filled = editGraphic(image, { fill: true, aspect: 0.5 })!;
  assert.ok(filled.includes('width=\\linewidth') && filled.includes('height=0.5\\linewidth') && filled.includes('clip'), filled);
  const table = String.raw`\begin{longtable}{@{}lr@{}}Left & Right \\ \end{longtable}`;
  const result = fillTableLine(table, [0.4, 0.6]);
  assert.ok(result.includes('0.4\\linewidth-1\\tabcolsep') && result.includes('0.6\\linewidth-1\\tabcolsep'));
  assert.ok(result.startsWith('\\begin{longtable}') && result.endsWith('Left & Right \\\\ \\end{longtable}'));
  const native = String.raw`\begin{tabularx}{8cm}{lX}Left & Right \\ \end{tabularx}`;
  assert.equal(fillTableLine(native, [0.4, 0.6]), native.replace('8cm', '\\linewidth'));
});

test('whole-table alignment is independent of caption commands and centered paragraph columns', () => {
  const source = String.raw`\begin{table}[t]
\raggedright % \centering
\caption[\centering Short]{\textbf{Title}}\label{sample}
{\setlength{\tabcolsep}{6pt}\begin{tabular}{l>{\centering\arraybackslash}p{2cm}}
A & B \\
\end{tabular}}
\end{table}`;
  for (const [align, command] of [['left', '\\raggedright'], ['center', '\\centering'], ['right', '\\raggedleft']] as const) {
    const aligned = withTableAlignment(source, align);
    assert.equal(aligned, source.replace('\\raggedright', () => command));
    const text = '\\begin{document}\n' + aligned + '\n\\end{document}';
    const parsed = parseVisualDocument('main.tex', { 'main.tex': { text, revision: '1' } });
    assert.equal(parsed.blocks.find(b => b.table)?.table?.alignment, align);
    assert.equal(withTableAlignment(aligned, align), aligned);
  }
  const implicit = source.replace('\\raggedright', '');
  assert.ok(withTableAlignment(implicit, 'right').startsWith('\\begin{table}[t]\n\\raggedleft'));
});

test('a selection edge gives its logical columns equal absolute deltas while internal dividers move only their pair', () => {
  const widths = [50, 30, 60, 40], minimum = [15, 15, 15, 15];
  const selected = selectedColumns([{ col: 2, colSpan: 1 }, { col: 1, colSpan: 2 }, { col: 1, colSpan: 1 }], 4);
  assert.deepEqual(selected, [1, 2]);
  const right = columnDrag(widths, 2, minimum, selected);
  assert.deepEqual(right.move(12), [50, 36, 66, 28]);
  assert.deepEqual(right.move(-12), [50, 24, 54, 52]);
  assert.deepEqual(right.move(0), widths);
  assert.deepEqual(columnDrag(widths, 0, minimum, selected).move(-12), [38, 36, 66, 40]);
  assert.deepEqual(columnDrag(widths, 1, minimum, selected).move(12), [50, 42, 48, 40]);
  assert.deepEqual(columnDrag(widths, 2, minimum, [0, 1, 2, 3]).move(12), [50, 30, 72, 28]);
  assert.deepEqual(widths, [50, 30, 60, 40]);
});

test('column drags stop at either minimum without expanding the table or narrowing a pre-existing small column', () => {
  const widths = [30, 20, 40, 30], minimum = [16, 16, 16, 16];
  assert.deepEqual(columnDrag(widths, 2, minimum, [1, 2]).move(-1000), [30, 16, 36, 38]);
  assert.deepEqual(columnDrag(widths, 1, minimum).move(1000), [30, 44, 16, 30]);
  assert.deepEqual(columnDrag([40, 10], 0, minimum).move(1000), [40, 10]);
  for (const index of [0, 1, 2]) {
    const drag = columnDrag(widths, index, minimum, [1, 2]);
    for (const delta of [-1000, -5.1, 0, 2.3, 1000]) {
      const result = drag.move(delta);
      assert.ok(result.every((w, i) => w >= minimum[i] - 1e-9));
      assert.ok(Math.abs(result.reduce((sum, w) => sum + w, 0) - 120) < 1e-9);
    }
  }
  assert.deepEqual(shiftColumnWidths([30, 40, 50], [0, 1, 2], [16, 16, 16], 30).widths, [40, 50, 60]);
  assert.deepEqual(shiftColumnWidths([30, 18, 50], [0, 1], [16, 16, 16], -30).widths, [28, 16, 50]);
});

test('average selected columns only, including disjoint selections, with whole-table fallback for one column', () => {
  const widths = [40, 20, 60, 80], minimum = [16, 16, 16, 16];
  assert.deepEqual(averageColumnWidths(widths, minimum, [1, 2]), [40, 40, 40, 80]);
  assert.deepEqual(averageColumnWidths(widths, minimum, [0, 2]), [50, 20, 50, 80]);
  assert.deepEqual(averageColumnWidths(widths, minimum, [2]), [50, 50, 50, 50]);
  assert.deepEqual(averageColumnWidths(widths, minimum, []), [50, 50, 50, 50]);
  assert.equal(averageColumnWidths([10, 18, 60], minimum, [0, 1]), null);
});

test('paired PDF hit testing respects both page columns and unequal page heights', () => {
  const host = { style: { width: '800px' }, getBoundingClientRect: () => ({ left: 20, top: 10, width: 400 }) } as unknown as HTMLElement;
  const sheets = [
    { left: 0, top: 0, width: 400, height: 600 },
    { left: 400, top: 0, width: 400, height: 480 },
    { left: 200, top: 620, width: 400, height: 600 },
  ];
  assert.deepEqual(pdfPoint(host, sheets, 240, 30), { page: 1, x: 30, y: 30 });
  assert.equal(pdfPoint(host, sheets, 50, 280)?.page, 0);
  assert.equal(pdfPoint(host, sheets, 240, 280), undefined);
  assert.equal(pdfPoint(host, sheets, 180, 350)?.page, 2);
});
import { sourceWordOffset } from '../src/web/visual-latex.ts';

test('source word offsets distinguish repeated words from substrings, commands and comments', () => {
  const latex = 'rather than \\thepage % the\navoid the issue\nin the \\texttt{microtype} package. Check the output.';
  assert.equal(sourceWordOffset(latex, 'the', 'rather than avoid the issue in '), latex.indexOf('the \\texttt'));
  assert.equal(sourceWordOffset(latex, 'the', 'avoid the issue in the microtype package. Check '), latex.lastIndexOf('the'));
  assert.equal(sourceWordOffset(latex, 'microtype', ''), latex.indexOf('microtype'));
});

test('a page frame on one source line does not swallow previous items or bridge two columns', async () => {
  for (const height of [200, 800]) {
    const index: Parameters<typeof placeLines>[0] = { view: (_, line) => line === 1 ? [
      [1, 5, 60, 5, 60, 40, 10], [1, 55, height, 55, height, 40, 10],
    ] : [
      [1, 5, height, 5, height, 90, height - 30],
      [1, 5, 10, 5, 10, 90, 0], [1, 5, height + 30, 5, height + 30, 90, 8],
      [2, 5, 40, 5, 40, 40, 10],
    ] };
    const open = () => ({ width: 100, height: 1000, bounds: [0, 0, 100, 1000] });
    const place = await placeLines(index, 'chapter.tex', [1, 2], 0, open, undefined, true);
    assert.deepEqual(place?.fragments, [
      { page: 0, rect: [0.05, 0.05, 0.45, 0.06] },
      { page: 0, rect: [0.55, (height - 10) / 1000, 0.95, height / 1000] },
      { page: 1, rect: [0.05, 0.03, 0.45, 0.04] },
    ]);
  }
});

test('SyncTeX line indexes match the number of preceding newlines at visual block boundaries', () => {
  for (const text of ['', 'Title\n\nNext', '中文\r\n\r\n😀\tend\r\n', 'a\rb\n% note\n']) {
    const index = new LineIndex(text);
    for (let offset = -1; offset <= text.length + 1; offset++) {
      const previous = text.slice(0, Math.max(0, offset)).split('\n').length - 1;
      assert.equal(index.positionAt(offset).line, previous);
    }
  }
});

test('the image hit area uses the drawn parent instead of a natural size or makebox', () => {
  const hit = printedImage([
    [25, 100, 425, 160, 160, 160, 4], [60, 100, 120, 160, 160, 160, 8],
    [60, -140, 360, 160, 160, 160, 11], [200, 145, 290, 160, 160, 160, 13],
  ], [{ x: 25, y: 160 }, { x: 60, y: 160 }]);
  assert.deepEqual(hit?.slice(0, 4), [60, 100, 120, 160]);
});

test('image gestures preserve comments, placement, short captions and unknown options', () => {
  const source = String.raw`\begin{figure}[htbp]
\centering
% keep this
\includegraphics[width=.5\linewidth,trim={0 1 2 3},clip]{plot}
\caption[Short]{Long}
\label{fig:a}
\end{figure}`;
  const moved = editGraphic(source, { move: { dx: 18, dy: 36 } })!;
  assert.ok(moved.includes('\\hspace*{1.27cm}'));
  assert.ok(moved.includes('\\vspace*{1.27cm}'));
  const aligned = editGraphic(editGraphic(moved, { align: 'right' })!, { align: 'left' })!;
  assert.equal(aligned.match(/\\makebox/g)?.length, 1);
  assert.ok(aligned.includes('\\makebox[\\linewidth][l]'));
  const resized = editGraphic(aligned, { size: { width: 180, height: 90 }, next: { width: 90, height: 45 }, free: false })!;
  assert.match(resized, /width=0?\.25\\linewidth/);
  assert.ok(resized.includes('trim={0 1 2 3}'));
  const base = { env: 'figure' as const, path: 'plot', caption: 'Long' };
  const updated = figureProperties(resized, base, { ...base, path: 'next', caption: 'New', span: true });
  for (const item of ['\\begin{figure*}[htbp]', '% keep this', '{next}', '\\caption[Short]{New}', '\\label{fig:a}']) {
    assert.ok(updated.includes(item), updated);
  }
  const free = editGraphic(String.raw`\includegraphics[height=1cm,keepaspectratio]{p}`,
    { size: { width: 36, height: 70 }, next: { width: 72, height: 70 }, free: true })!;
  assert.ok(free.includes('width=2.54cm') && free.includes('height=') && !free.includes('keepaspectratio'));
});

test('a right-aligned float retains its height across repeated moves and releases it on a margin edit', () => {
  const source = String.raw`\begin{figure*}
\makebox[\linewidth][r]{\includegraphics[width=.5\linewidth]{plot}}
\caption{Caption}
\end{figure*}`;
  const left = editGraphic(source, { move: { dx: -18, dy: 0 } }, 0, true)!;
  const down = editGraphic(left, { move: { dx: 0, dy: 36 } }, 0, true)!;
  assert.ok(down.includes('\\vspace*{1.27cm}'));
  assert.ok(down.endsWith('\\par\\kern-1.27cm\\relax\\end{figure*}'));
  assert.equal(editGraphic(down, { move: { dx: 0, dy: -36 } }, 0, true), left);
  const base = { env: 'figure' as const, path: 'plot', caption: 'Caption', marginTop: '1.27cm' };
  const bottom = figureProperties(down, base, { ...base, marginBottom: '2cm' });
  assert.ok(bottom.endsWith('\\vspace{2cm}\n\\par\\kern-1.27cm\\relax\\end{figure*}'));
  const cleared = figureProperties(bottom, base, { ...base, marginTop: undefined });
  assert.ok(!cleared.includes('1.27cm') && cleared.includes('\\vspace{2cm}'));
  assert.ok(!editGraphic(source, { move: { dx: 0, dy: 36 } })!.includes('\\par\\kern'));
});

test('edges, proportional corners and free corners use the original size at every move', () => {
  const size = { width: 100, height: 50 };
  assert.deepEqual(resizeBox(size, 'w', 20, 30, false, 2), { width: 80, height: 50, x: 20, y: 0, free: true });
  assert.deepEqual(resizeBox(size, 'nw', 20, 3, false, 2), { width: 80, height: 40, x: 20, y: 10, free: false });
  assert.deepEqual(resizeBox(size, 'se', 20, 3, true, 2), { width: 120, height: 53, x: 0, y: 0, free: true });
});

test('outer table resize updates one local layout group without scaling glyphs', () => {
  const source = String.raw`\begin{table}[h]
\begin{tabular}{lc}
A & B \\
\end{tabular}
\end{table}`;
  const size = { width: 120, height: 30 };
  const changed = resizeTable(source, 2, size, { width: 144, height: 45 })!;
  assert.equal(changed.layout?.arraystretch, 1.5);
  assert.ok(changed.layout!.tabcolsepPt > 12);
  const shrunk = resizeTable(changed.latex, 2, { width: 144, height: 45 }, { width: 1, height: 5 })!;
  assert.ok(shrunk.limited);
  assert.equal(shrunk.layout?.tabcolsepPt, 0);
  assert.equal(shrunk.layout?.arraystretch, .5);
  assert.equal(shrunk.latex.match(/\\arraystretch/g)?.length, 1);
  const parsed = parseVisualDocument('paper.tex', { 'paper.tex': { text: changed.latex, revision: 'a' } });
  const table = parsed.blocks[0].table!;
  table.rows[0].height = '0.8cm';
  const latex = serializeTableLatex(table);
  assert.ok(latex.includes(changed.layout!.raw) && latex.includes('\\rule{0pt}{0.8cm}'));
  assert.ok(!latex.includes('\\resizebox'));
});

test('a draft uses the bytes Save would write and refuses stale or non-source edits', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'visual-draft-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = 'main.tex', original = Buffer.from('\ufefffirst\r\nsecond\r\n');
  fs.writeFileSync(path.join(root, file), original);
  const item = { file, text: 'first\nnew\n', revision: revision(original) };
  const signal = new AbortController().signal;
  const draft = await draftSources(root, [item], signal);
  assert.deepEqual(draft[file], Buffer.from('\ufefffirst\r\nnew\r\n'));
  assert.deepEqual(fs.readFileSync(path.join(root, file)), original);
  await assert.rejects(draftSources(root, [{ ...item, revision: 'old' }], signal), /source changed/);
  await assert.rejects(draftSources(root, [{ ...item, file: '../main.tex' }], signal));
  await assert.rejects(draftSources(root, [{ ...item, file: '.latexmkrc' }], signal));
  await assert.rejects(draftSources(root, [item, item], signal));
});

test('adding paragraphs and packages retains included chapters and maps shifted source offsets', () => {
  const main = 'main.tex';
  const parsed = parseVisualDocument(main, {
    [main]: { text: '\\documentclass[11pt]{article}\n\\begin{document}\nFirst\n\n\\input{chapter}\n\nEnd.\n\\end{document}', revision: 'a' },
    'chapter.tex': { text: 'Chapter text.', revision: 'b' },
  });
  const blocks = parsed.blocks.slice();
  blocks.splice(1, 0, { ...blocks[0], id: 'added', latex: '\\textcolor{red}{Added}' });
  const draft = visualDraft(parsed, blocks, true);
  const text = draft.files[main].text;
  assert.ok(text.includes('\\documentclass[11pt,twocolumn]{article}'));
  assert.ok(text.includes('\\usepackage{xcolor}'));
  assert.ok(text.includes('First\n\n\\textcolor{red}{Added}\n\n\\input{chapter}\n\nEnd.'));
  assert.equal(draft.files['chapter.tex'].text, 'Chapter text.');
  for (const block of draft.blocks) assert.equal(draft.files[block.file].text.slice(block.start, block.end), block.latex);
  assert.ok(!parsed.files[main].text.includes('Added'));
});

test('PDF selection uses glyph stops, not source text, even in reverse across pages', () => {
  const pages: WordPage[] = [
    { words: [['Wide', 5, 12, 10, 20, 1]], stops: [[0, 10, 12, 16, 20]] },
    { words: [['第二页', 6, 14, 10, 30, 1]] },
  ];
  const a = { page: 3, x: 12, y: 9 }, b = { page: 4, x: 26, y: 11 };
  const span = pdfSpan(pages, a, b)!;
  assert.equal(span.text, 'ide\n第二');
  assert.deepEqual(span.marks.map(m => [m.page, m.left, m.width]), [[3, 15, 10], [4, 6, 20]]);
  assert.deepEqual(pdfSpan(pages, b, a), { ...span, backward: true });
  assert.equal(pdfSpan(pages, a, { ...b, y: 60 }), undefined);
  assert.equal(pdfSpan(pages, a, a), undefined);
});

test('PDF selection preserves an editable compound and expands a split word from either line', () => {
  const pages: WordPage[] = [{ words: [['well-', 2, 20, 10, 25, 1], ['known', 2, 32, 10, 30, 1]] }];
  for (const y of [17, 29]) {
    const point = { page: 0, x: 10, y };
    const span = pdfSpan(pages, point, point, true)!;
    assert.equal(span.marks.length, 2);
    assert.ok(samePrintedText('well-known', span));
    assert.ok(samePrintedText('wellknown', span));
    assert.ok(!samePrintedText('unrelated', span));
  }
});

test('printed words map to editable UTF-16 offsets past numbering, ligatures and hyphenation', () => {
  const runs = wordRuns('Office 编辑器 typesetting', [
    ['1', 2, 15, 12, 8, 0], ['Oﬃce', 20, 15, 12, 30, 0], ['编辑器', 56, 15, 12, 36, 0],
    ['type-', 96, 15, 12, 28, 1], ['setting', 2, 29, 12, 38, 1],
  ]);
  assert.deepEqual(runs.map(word => [word.start, word.end]), [[0, 6], [7, 10], [11, 15], [15, 22]]);
});

test('only an adjacent complete line matching the missing paragraph tail is recovered', () => {
  const words: PrintedWord[] = [['the', 80, 10, 10, 14, 1]];
  const tail: PrintedWord = ['margins.', 10, 22, 10, 32, 1];
  const missingLastWord = (text: string, printed: PrintedWord[], next: PrintedWord) =>
    missingPrintedTail(text, printed, [...printed, next], printed.length);
  assert.ok(missingLastWord('the margins.', words, tail));
  const continuation: PrintedWord[] = [...words, ['test', 120, 5, 10, 20, 0], ['pack-', 145, 5, 10, 22, 1], ['age.', 120, 17, 10, 15, 1]];
  assert.equal(missingPrintedTail('the test package.', words, continuation, 1), 3);
  assert.equal(missingPrintedTail('the test packages.', words, continuation, 1), 0);
  assert.ok(!missingLastWord('the wide margins.', words, tail));
  assert.ok(!missingLastWord('unrelated text the margins.', words, tail));
  assert.ok(!missingLastWord('the margins.', [...words, tail], ['margins.', 10, 34, 10, 32, 1]));
  assert.ok(!missingLastWord('the margins.', words, ['margins.', 10, 22, 10, 32, 0]));
  assert.ok(!missingLastWord('the margins.', words, ['margins.', 10, 99, 10, 32, 1]));
  assert.ok(!wordRuns('well-known', [['well-', 10, 10, 10, 20, 1]])[0].hyphenated);
});

test('match complete printed passages without stealing an identical caption of another type', () => {
  const words: PrintedWord[] = [
    ['Figure', 0, 12, 10, 24, 0], ['1.', 28, 12, 10, 6, 0], ['Results', 36, 12, 10, 30, 1],
    ['Table', 0, 26, 10, 20, 0], ['1:', 22, 26, 10, 6, 0], ['Results', 30, 26, 10, 30, 1],
    ['A', 0, 40, 10, 6, 0], ['pack-', 8, 40, 10, 22, 1], ['age.', 0, 52, 10, 14, 1],
  ];
  assert.deepEqual(printedPassage('Results', words, 'figure'), { first: 0, start: 2, end: 3 });
  assert.deepEqual(printedPassage('Results', words, 'table'), { first: 3, start: 5, end: 6 });
  assert.deepEqual(printedPassage('A package.', words), { first: 6, start: 6, end: 9 });
  assert.equal(printedPassage('A package.', [...words, ...words]), undefined);
  assert.equal(printedPassage('Results', words.slice(2, 3), 'figure'), undefined);
});

test('printed statements include formulas but stop before the next paragraph', () => {
  const words: PrintedWord[] = [
    ['Lemma', 10, 20, 10, 25, 0], ['1.', 36, 20, 10, 6, 0], ['For', 45, 20, 10, 15, 1],
    ['X', 10, 32, 10, 7, 0], ['→', 19, 32, 10, 10, 0], ['Y', 30, 32, 10, 7, 1],
    ['Next', 10, 55, 10, 20, 1],
  ];
  assert.deepEqual(printedStatement('\\begin{lemma}', words, [10, 10, 90, 60]), { first: 0, start: 0, end: 6 });
  assert.equal(printedStatement('\\begin{example}', words, [10, 10, 90, 60]), undefined);
  assert.equal(printedStatement('\\begin{lemma}', words, [110, 10, 190, 60]), undefined);
});

test('point-only first pages require a unique prefix and an exact continuation', () => {
  const page: PrintedWord[] = [['首行', 2, 10, 10, 20, 1], ['次行', 2, 22, 10, 20, 1]];
  const rest: PrintedWord[] = [['末行', 2, 10, 10, 20, 1]];
  assert.deepEqual(printedPrefix('首行次行末行', page, rest), [0, 1]);
  assert.equal(printedPrefix('首行次行末行', [...page, ...page], rest), undefined);
  assert.equal(printedPrefix('首行次行其他', page, rest), undefined);
  assert.equal(printedPrefix('行次行末行', page, rest), undefined);
});

test('a paragraph continuing in another column or page only covers its own printed regions', async () => {
  const index: Parameters<typeof placeLines>[0] = { view: () => [
    [2, 5, 15, 5, 15, 40, 10],
    [1, 55, 15, 55, 15, 40, 10],
    [1, 5, 95, 5, 95, 40, 10],
    [1, 5, 85, 5, 85, 40, 10],
  ] };
  const open = () => ({ width: 100, height: 100, bounds: [0, 0, 100, 100] });
  const place = await placeLines(index, 'chapter.tex', [1], 1, open, undefined, true);
  assert.equal(place?.page, 1);
  assert.deepEqual(place?.fragments, [
    { page: 0, rect: [0.05, 0.75, 0.45, 0.95] },
    { page: 0, rect: [0.55, 0.05, 0.95, 0.15] },
    { page: 1, rect: [0.05, 0.05, 0.45, 0.15] },
  ]);
  assert.deepEqual(await placeLines(index, 'chapter.tex', [1], 1, open), {
    page: 1, rect: [0.05, 0.05, 0.45, 0.15],
  });
});

test('a page container recorded at a page break does not cover that page', async () => {
  const index: Parameters<typeof placeLines>[0] = { view: () => [
    [1, 5, 5, 5, 95, 90, 90],
    [1, 5, 15, 5, 15, 90, 10],
    [1, 5, 95, 5, 95, 90, 10],
    [2, 5, 15, 5, 15, 40, 10],
  ] };
  const open = () => ({ width: 100, height: 100, bounds: [0, 0, 100, 100] });
  const place = await placeLines(index, 'chapter.tex', [1], 0, open, undefined, true);
  assert.equal(place?.page, 1);
  assert.equal(place?.fragments, undefined);
  assert.deepEqual(place?.rect, [0.05, 0.05, 0.45, 0.15]);
});

test('editable ranges include every physical source line, bounded by the compiled chapter', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'visual-lines-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'chapter.tex'), Array.from({ length: 17 }, (_, i) => String(i + 1)).join('\n'));
  const build = { pdf: path.join(root, 'paper.pdf'), root, sourceDir: '' };
  let queried: number[] = [];
  const reader = { placePassage: async ({ lines }: { lines: number[] }) => { queried = lines; return null; } };
  await placeCompiledSource(reader, build, 'chapter.tex', 2, 1000000000, 0, undefined, undefined, undefined, true);
  assert.deepEqual(queried, Array.from({ length: 15 }, (_, i) => i + 3));
});

test('editable glyph stops respect proportional fonts without changing the viewer word data', async () => {
  const fixture = path.join(import.meta.dirname, 'fixtures/outline.pdf');
  const { stops, ...page } = await pdfWords(fixture, 0, true);
  assert.deepEqual(page, await pdfWords(fixture, 0));
  const i = page.words.findIndex(w => w[0] === 'Fixture');
  assert.ok(stops && i >= 0);
  assert.equal(stops[i].length, 8);
  assert.equal(stops[i].at(-1), page.words[i][4]);
  assert.ok(stops[i][1] > stops[i][2] - stops[i][1], 'F is wider than i');
});

test('a line boundary and pending insertions keep the following Chinese text at its printed location', () => {
  const words = wordRuns('跨页编辑', [
    ['跨页', 80, 700, 12, 24, 1, [0, 12, 24]],
    ['编辑', 20, 900, 12, 24, 1, [0, 12, 24]],
  ]);
  assert.equal(runAt(words, 2)?.y, 900);
  const updated = editedRuns(words, 2, 2, { start: 2, end: 3, x: 20, y: 900, size: 12, width: 12 });
  assert.equal(runAt(updated, 4)?.start, 3);
  assert.equal(runAt(updated, 4)?.y, 900);
  assert.deepEqual(updated[2].stops, [0, 12, 24]);
});

test('correct a misplaced paragraph only if its entire printed line is unique', () => {
  const words: PrintedWord[] = [['other', 10, 20, 10, 20, 1], ['last', 10, 42, 10, 20, 0], ['line', 35, 42, 10, 20, 1]];
  assert.deepEqual(uniquePrintedLine('last line', words), [1, 2]);
  assert.equal(uniquePrintedLine('last', words), undefined);
  assert.equal(uniquePrintedLine('last line', [...words, ...words]), undefined);
});

test('a pending insertion leaves the neighbouring printed word in place and inside its own bounds', () => {
  const words = wordRuns('ABC next', [['ABC', 10, 20, 10, 30, 0, [0, 10, 20, 30]], ['next', 45, 20, 10, 20, 1]]);
  const [prefix, typed, rest, next] = editedRuns(words, 1, 1, { start: 1, end: 3, x: 20, y: 20, size: 10, width: 20 });
  assert.equal(prefix.x + prefix.width, typed.x);
  assert.equal(typed.x + typed.width, rest.x);
  assert.equal(rest.x + rest.width, next.x);
  assert.equal(rest.stops?.at(-1), rest.width);
  assert.equal(next.x, 45);
  assert.equal(next.start, 6);
});

test('a column layout requires an unambiguous complete row of siblings on the printed page', async () => {
  const row = (y: number, xs: number[]): [number, number, number, number, number, number, number][] => [
    [10, y - 8, 90, y + 2, y, y, 4],
    ...xs.slice(1).map((right, i) => [xs[i], y - 8, right, y + 2, y, y, 5] as [number, number, number, number, number, number, number]),
  ];
  const boxes = row(10, [10, 60, 90]); // merged heading
  const locate = () => placeLines({
    view: () => [[1, 10, 35, 10, 35, 80, 30]],
    horizontalBoxes(page) { assert.equal(page, 1); return boxes; },
  }, 'main.tex', [1, 2], 0, () => ({ width: 100, height: 100, bounds: [0, 0, 100, 100] }), undefined, false, 3);
  assert.equal((await locate())?.columnEdges, undefined);
  boxes.push(...row(20, [10, 40, 60, 90]));
  assert.deepEqual((await locate())?.columnEdges, [10, 40, 60, 90]);
  assert.deepEqual((await locate())?.rowEdges, [2, 12, 22]);
  boxes.push(...row(30, [10, 30, 60, 90]));
  assert.equal((await locate())?.columnEdges, undefined);
});

test('a table with fewer printed cells than declared columns keeps the printed grid', async () => {
  const boxes: [number, number, number, number, number, number, number][] = [
    [50, 10, 130, 35, 20, 20, 5],
    [60, 10, 120, 35, 20, 20, 6],
    [60, 10, 120, 22.5, 15, 15, 8], [60, 10, 75, 22.5, 15, 15, 9], [75, 10, 90, 22.5, 15, 15, 9], [90, 10, 105, 22.5, 15, 15, 9], [105, 10, 120, 22.5, 15, 15, 9],
    [60, 22.5, 120, 35, 27.5, 27.5, 8], [60, 22.5, 75, 35, 27.5, 27.5, 9], [75, 22.5, 90, 35, 27.5, 27.5, 9], [90, 22.5, 105, 35, 27.5, 27.5, 9], [105, 22.5, 120, 35, 27.5, 27.5, 9],
  ];
  const place = await placeLines({
    view: () => [[1, 60, 35, 60, 35, 60, 25]],
    horizontalBoxes: (page, top, bottom) => { assert.equal(page, 1); return boxes.filter(box => box[5] >= top && box[5] <= bottom); },
  }, 'main.tex', [1, 2], 0, () => ({ width: 200, height: 200, bounds: [0, 0, 200, 200] }), undefined, false, 5, 0, 2);
  // The fifth declared column is never printed: four real widths plus a
  // zero-width last column keep source cell indices and the PDF aligned.
  assert.deepEqual(place?.columnEdges, [60, 75, 90, 105, 120, 120]);
  assert.deepEqual(place?.rowEdges, [10, 22.5, 35]);
});

test('a partial horizontal rule between rows does not replace the printed column grid', async () => {
  const row = (top: number, bottom: number, y: number): [number, number, number, number, number, number, number][] => [
    [60, top, 120, bottom, y, y, 8],
    [60, top, 70, bottom, y, y, 9], [70, top, 85, bottom, y, y, 9],
    [85, top, 105, bottom, y, y, 9], [105, top, 120, bottom, y, y, 9],
  ];
  const boxes: [number, number, number, number, number, number, number][] = [
    [50, 10, 130, 35, 20, 20, 5],
    [60, 10, 120, 35, 20, 20, 6],
    ...row(10, 22.5, 15),
    [60, 22.5, 120, 22.9, 22.7, 22.7, 8], // \cline partial horizontal rule
    ...row(22.9, 35, 30),
  ];
  const place = await placeLines({
    view: () => [[1, 60, 35, 60, 35, 60, 25]],
    horizontalBoxes: (page, top, bottom) => { assert.equal(page, 1); return boxes.filter(box => box[5] >= top && box[5] <= bottom); },
  }, 'main.tex', [1, 2], 0, () => ({ width: 200, height: 200, bounds: [0, 0, 200, 200] }), undefined, false, 4, 0, 2);
  assert.deepEqual(place?.columnEdges, [60, 70, 85, 105, 120]);
});

test('a combined row and column span occupies the same columns in the PDF and the editable grid', () => {
  const text = String.raw`\begin{tabular}{|c|c|c|}
\multicolumn{2}{|c|}{\multirow{2}{*}{A}} & B \\
\cline{3-3}
\multicolumn{2}{|c|}{} & C \\
\multirow{2}{*}{D} & E & \multirow{2}{*}{F} \\
 & G &  \\
\end{tabular}`;
  const parsed = parseVisualDocument('main.tex', { 'main.tex': { text, revision: '1' } });
  const html = renderVisualDocument(parsed, parsed.blocks, 'test');
  const rows = html.match(/<tr\b.*?<\/tr>/g)!;
  assert.deepEqual(rows.map(row => row.match(/<td\b/g)?.length), [2, 1, 3, 1]);
  assert.equal(serializeTableLatex(parsed.blocks[0].table!), text);
});

test('a saved Papilot merge retains sparse slots, cell styles and nested line breaks without a copy of the text', () => {
  const plain = (latex: string) => ({ latex, colspan: 1, rowspan: 1 });
  const old = String.raw`\shortstack{left\\ right}`;
  const cells = [
    plain('A'), plain(''), plain(old),
    { ...plain('22'), bold: true, italic: true, underline: true, color: '#0070C0', bg: '#ED7D31',
      align: 'right' as const, valign: 'middle' as const, borders: { left: true, bottom: false } },
  ];
  const latex = mergeTableCells(cells, 2, 2);
  const merged = { latex, colspan: 2, rowspan: 2 };
  const table = serializeTableLatex({
    env: 'tabular', outer: 'bare', colSpec: 'ccc', columns: [{ align: 'c' }, { align: 'c' }, { align: 'c' }],
    booktabs: true, rows: [{ cells: [merged, plain('C')] }, { cells: [{ ...plain(''), colspan: 2 }, plain('D')] }],
  });
  assert.ok(table.includes('\\cline{3-3}') && !table.includes('\\midrule'));
  const doc = parseVisualDocument('main.tex', { 'main.tex': { text: table, revision: '1' } });
  const saved = doc.blocks[0].table!.rows[0].cells[0];
  const split = mergedTableCells(saved.latex, saved.rowspan, saved.colspan)!;
  assert.deepEqual(split.map(c => c.latex), ['A', '', old, '22']);
  assert.deepEqual({ ...split[3], sourceColor: undefined }, { ...cells[3], sourceColor: undefined });
  assert.equal(mergedTableCells(latex.replace('{22}', '{changed}'), 2, 2)?.[3].latex, 'changed');
  assert.equal(mergedTableCells(latex.replace('ED7D31', 'ABBCCD'), 2, 2)?.[3].bg, '#ABBCCD');
  const braces = mergeTableCells([plain('\\{'), plain('right')], 1, 2);
  assert.deepEqual(mergedTableCells(braces, 1, 2)?.map(c => c.latex), ['\\{', 'right']);
  const broken = table.replace('papilot-merge 2x2', 'papilot-merge 3x2');
  const edited = parseVisualDocument('main.tex', { 'main.tex': { text: broken, revision: '2' } });
  assert.doesNotMatch(renderVisualDocument(edited, edited.blocks, 'test'), /papilot-merge|ve-comment-inline/);
  assert.equal(mergedTableCells(old, 2, 1), null);
  assert.equal(mergedTableCells(latex, 1, 4), null);
  assert.equal(mergedTableCells(latex.replace('1:::', '0:::'), 2, 2), null);
});

test('column changes preserve surrounding TeX and deduct only the actual gutters', () => {
  const source = String.raw`\begin{table}[htbp]
\caption{Test}\label{t:test}
\begin{tabular}{@{}l>{\centering\arraybackslash}m{.4\linewidth}r@{}}
A & B & C \\[3pt] % saved spacing
\multicolumn{2}{c}{A and B} & C \\
\end{tabular}
\end{table}`;
  const next = withColumnWidths(source, [50, 70, undefined]);
  const spec = String.raw`@{}p{\dimexpr 50bp-1\tabcolsep\relax}>{\centering\arraybackslash}m{\dimexpr 70bp-2\tabcolsep\relax}r@{}`;
  assert.equal(next, source.replace(String.raw`@{}l>{\centering\arraybackslash}m{.4\linewidth}r@{}`, spec));
  assert.equal(withColumnWidths(next, [40, 80, undefined]), next.replace('50bp', '40bp').replace('70bp', '80bp'));
  const spanned = withColumnWidths(source, [50, 70, undefined], false, [50, 70, 20]);
  assert.ok(spanned.includes(String.raw`\multicolumn{2}{>{\centering\arraybackslash}p{\dimexpr 120bp-2\tabcolsep\relax}}{A and B}`), spanned);
  const borderedSpan = withColumnWidths(String.raw`\begin{tabular}{|l|c|}a & b \\ \multicolumn{2}{|c|}{x} \\ \end{tabular}`, [50, 40], false, [50, 40]);
  assert.match(borderedSpan, /90bp-2\\tabcolsep-3\\arrayrulewidth/);
  const ruled = withColumnWidths(String.raw`\begin{tabular}{|l|c|r|}a & b & c \\\end{tabular}`, [50, 40, 30]);
  assert.match(ruled, /50bp-2\\tabcolsep-2\\arrayrulewidth/);
  assert.match(ruled, /\\raggedleft\\arraybackslash\}p\{\\dimexpr 30bp-2\\tabcolsep-1\\arrayrulewidth/);
  const model = { env: 'tabular' as const, colSpec: 'lcr', columns: Array.from({ length: 3 }, () => ({ align: 'c' as const })), rows: [] };
  assert.ok(adjustableTable(model));
  assert.ok(!adjustableTable({ ...model, colSpec: 'l@{custom}cr' }));
  assert.ok(!adjustableTable({ ...model, colSpec: '*{3}{c}' }));
  assert.ok(!adjustableTable({ ...model, scale: '\\linewidth' }));
});

test('a composite figure cannot be replaced by a single-image editor', () => {
  const latex = String.raw`\begin{figure}[htbp]
\includegraphics[width=0.4\linewidth]{left}
\includegraphics[width=0.4\linewidth]{right}
\end{figure}`;
  const source = String.raw`\documentclass{article}
\usepackage{graphicx}
\begin{document}
${latex}
\end{document}`;
  const parsed = parseVisualDocument('main.tex', { 'main.tex': { text: source, revision: 'a' } });
  assert.equal(parsed.blocks[0].kind, 'raw');
  assert.equal(visualDraft(parsed, parsed.blocks, false).files['main.tex'].text, source);
  const clipped = source.replace('\\includegraphics', '\\includegraphics*');
  assert.equal(parseVisualDocument('main.tex', { 'main.tex': { text: clipped, revision: 'b' } }).blocks[0].kind, 'raw');
});

test('breakable underlines in included prose install support once and preserve source offsets', () => {
  const main = 'main.tex', chapter = 'chapter.tex';
  const root = '\\documentclass{article}\n\\usepackage{hyperref}\n\\begin{document}\n\\input{chapter}\n\\end{document}';
  const initial = parseVisualDocument(main, {
    [main]: { text: root, revision: '1' },
    [chapter]: { text: 'Before $\\underline{a+b}$.', revision: '2' },
  });
  assert.equal(visualDraft(initial, initial.blocks, false).files[main].text, root);
  const latex = String.raw`\textit{\uline{需要换行的中文句子}} and \uline{a long phrase}.`;
  const changed = initial.blocks.map(block => block.file === chapter ? { ...block, latex } : block);
  const next = visualDraft(initial, changed, false);
  const preamble = next.files[main].text;
  assert.match(preamble, /\\usepackage\{xeCJKfntef\}/);
  assert.match(preamble, /\\usepackage\[normalem\]\{ulem\}/);
  assert.ok(preamble.indexOf('xeCJKfntef') < preamble.indexOf('\\begin{document}'));
  for (const block of next.blocks) assert.equal(next.files[block.file].text.slice(block.start, block.end), block.latex);
  const reopened = parseVisualDocument(main, next.files);
  assert.equal(visualDraft(reopened, reopened.blocks, false).files[main].text, preamble);
});

test('table cells preserve wrapping underlines inside other formatting on re-open', () => {
  const text = String.raw`\documentclass{article}
\begin{document}
\begin{table}
\begin{tabular}{p{3cm}l}
\textbf{\uline{a sentence with multiple words}} & \underline{word} \\
\end{tabular}
\end{table}
\end{document}`;
  const paper = parseVisualDocument('main.tex', { 'main.tex': { text, revision: '1' } });
  const table = paper.blocks[0].table!;
  assert.equal(table.rows[0].cells[0].underline, true);
  assert.equal(table.rows[0].cells[1].underline, true);
  assert.match(serializeTableLatex(table), /\\textbf\{\\uline\{a sentence with multiple words\}\}/);
});

test('CJK italics are local to edited text, including bold underlined cells, and preserve the table float', () => {
  const main = 'main.tex', chapter = 'chapter.tex';
  const root = String.raw`\documentclass{ctexart}
\usepackage{hyperref}
\begin{document}
\input{chapter}
\end{document}`;
  const text = String.raw`\textit{原文}

\begin{table}[!htbp]
\centering
\begin{tabular}{ll}
\textbf{\uline{清单}} & report \\
\end{tabular}
\end{table}`;
  const paper = parseVisualDocument(main, {
    [main]: { text: root, revision: '1' }, [chapter]: { text, revision: '2' },
  });
  assert.equal(visualDraft(paper, paper.blocks, false).files[main].text, root);
  const table = paper.blocks.find(block => block.kind === 'table')!.table!;
  table.rows[0].cells.forEach(cell => { cell.italic = true; });
  const latex = serializeTableLatex(table);
  assert.ok(latex.includes('\\begin{table}[!htbp]'));
  assert.ok(latex.includes('\\papilotit{\\textbf{\\uline{清单}}}'));
  assert.ok(latex.includes('\\textit{report}'));
  const draft = visualDraft(paper, paper.blocks.map(block => block.table ? { ...block, latex } : block), false);
  assert.ok(draft.files[chapter].text.startsWith('\\textit{原文}'));
  const preamble = draft.files[main].text;
  assert.equal(preamble.match(/\\DeclareRobustCommand\{\\papilotit\}/g)?.length, 1);
  assert.ok(preamble.includes('BoldItalicFeatures={FakeSlant='));
  assert.ok(preamble.includes('\\pdfstringdefDisableCommands{\\def\\papilotit'));
  assert.match(inlineToHtml('\\papilotit{斜体}'), /<em[^>]*>斜体<\/em>/);
  const reopened = parseVisualDocument(main, draft.files);
  const reopenedTable = reopened.blocks.find(block => block.kind === 'table')!.table!;
  const [a, b] = reopenedTable.rows[0].cells;
  assert.ok(a.italic && a.bold && a.underline && b.italic);
  assert.equal(serializeTableLatex(reopenedTable), latex);
  assert.equal(visualDraft(reopened, reopened.blocks, false).files[main].text, preamble);
});

test('the color picker distinguishes RGB bytes from rgb values and retains TeX color definitions', () => {
  const html = inlineToHtml(String.raw`\textcolor[RGB]{128,64,1}{One} \textcolor[rgb]{1,0.5,0}{Two}`);
  assert.ok(html.includes('data-color="rgb(128,64,1)"'));
  assert.ok(html.includes('data-color="rgb(255,128,0)"'));
  const text = String.raw`\documentclass{article}
\usepackage{xcolor}
\begin{document}
\begin{table}
\begin{tabular}{ll}
\textcolor{blue!50}{One} & \textcolor[RGB]{0,1,128}{Two} \\
\end{tabular}
\end{table}
\end{document}`;
  const table = parseVisualDocument('main.tex', { 'main.tex': { text, revision: '1' } }).blocks[0].table!;
  assert.ok(serializeTableLatex(table).includes('\\textcolor{blue!50}{One} & \\textcolor[RGB]{0,1,128}{Two}'));
});

test('centered longtable rows use adjacent cell edges inside the full-width line', async () => {
  type Box = [number, number, number, number, number, number, number];
  const index = {
    view: () => [[1, 10, 35, 10, 35, 180, 25] as Box],
    horizontalBoxes: (): Box[] => [
      [10, 10, 190, 22, 15, 15, 3], [60, 10, 95, 22, 15, 15, 4], [95, 10, 140, 22, 15, 15, 4],
      [10, 22, 190, 34, 27, 27, 3], [60, 22, 95, 34, 27, 27, 4], [95, 22, 140, 34, 27, 27, 4],
    ],
  };
  const open = () => ({ width: 200, height: 200, bounds: [0, 0, 200, 200] });
  const place = await placeLines(index, 'main.tex', [1, 2], 0, open, undefined, false, 2);
  assert.deepEqual(place?.columnEdges, [60, 95, 140]);
  assert.deepEqual(place?.rowEdges, [10, 22, 34]);
});

test('table hit areas use the rendered SyncTeX box and keep natural size for legacy resizebox', async () => {
  const open = () => ({ width: 200, height: 200, bounds: [0, 0, 200, 200] });
  const boxes: [number, number, number, number, number, number, number][] = [
    [10, 10, 190, 35, 20, 20, 5], // full-width centered line parent
    [60, 10, 140, 35, 20, 20, 6], // tight rendered table
    [60, 10, 140, 22.5, 15, 15, 8], [60, 10, 100, 22.5, 15, 15, 9], [100, 10, 140, 22.5, 15, 15, 9],
    [60, 22.5, 140, 35, 27.5, 27.5, 8], [60, 22.5, 100, 35, 27.5, 27.5, 9], [100, 22.5, 140, 35, 27.5, 27.5, 9],
  ];
  const index = {
    view: () => [[1, 10, 35, 10, 35, 180, 25] as [number, number, number, number, number, number, number]],
    horizontalBoxes: (page: number, top: number, bottom: number) => {
      assert.equal(page, 1);
      return boxes.filter(box => box[5] >= top && box[5] <= bottom);
    },
  };
  const place = await placeLines(index, 'main.tex', [1, 2], 0, open, undefined, false, 2, 0, 2);
  // The full-width parent limits whole-table resizing, while column
  // dividers and row bounds remain on the printed table.
  assert.deepEqual(place?.tableLine, [10, 190]);
  assert.deepEqual(place?.columnEdges, [60, 100, 140]);
  assert.deepEqual(place?.rowEdges, [10, 22.5, 35]);
  assert.equal(place?.tableBaseWidth, undefined);

  // A \resizebox table records the scaled outer box and the natural table
  // inside; hit areas cover the rendered box while resize starts from natural.
  boxes.splice(0, boxes.length,
    [10, 10, 190, 45, 20, 20, 5],
    [60, 10, 140, 45, 20, 20, 6],
    [75, 17.5, 115, 37.5, 25, 25, 9],
    [75, 17.5, 115, 27.5, 22.5, 22.5, 13], [75, 17.5, 95, 27.5, 22.5, 22.5, 14], [95, 17.5, 115, 27.5, 22.5, 22.5, 14],
    [75, 27.5, 115, 37.5, 32.5, 32.5, 13], [75, 27.5, 95, 37.5, 32.5, 32.5, 14], [95, 27.5, 115, 37.5, 32.5, 32.5, 14],
  );
  const scaled = await placeLines(index, 'main.tex', [1, 2], 0, open, undefined, false, 2, 0, 2, true);
  assert.deepEqual(scaled?.columnEdges, [60, 100, 140]);
  assert.deepEqual(scaled?.rowEdges, [10, 27.5, 45]);
  assert.equal(scaled?.tableBaseWidth, 40);
  assert.equal(scaled?.tableBaseHeight, 20);
});

test('resizing a legacy resizebox table starts from its natural box', () => {
  const source = String.raw`\begin{table}
\resizebox{0.5\linewidth}{!}{%
\begin{tabular}{lc}
A & B \\
C & D \\
\end{tabular}%
}
\end{table}`;
  const resized = resizeTable(source, 2, { width: 140, height: 45 }, { width: 140, height: 45 }, { width: 40, height: 20 })!;
  assert.ok(!resized.latex.includes('\\resizebox'));
  assert.ok(resized.layout);
  assert.ok(resized.layout!.tabcolsepPt > 6);
  assert.ok(resized.layout!.arraystretch > 1);
});

test('cell line breaks round-trip between Shift+Enter input and shortstack', () => {
  assert.equal(cellInputHtml('Top\nBottom'), 'Top<br>Bottom');
  assert.equal(cellInputValue('\\shortstack{Top \\\\ Bottom}'), 'Top\nBottom');
  const source = String.raw`\begin{table}
\begin{tabular}{cc}
\shortstack{Top \\ Bottom} & B \\
\end{tabular}
\end{table}`;
  const parsed = parseVisualDocument('main.tex', { 'main.tex': { text: source, revision: '1' } });
  const table = parsed.blocks.find(block => block.kind === 'table')?.table;
  assert.ok(table);
  assert.equal(table.rows[0].cells[0].latex, '\\shortstack{Top \\\\ Bottom}');
  assert.match(inlineToHtml(table.rows[0].cells[0].latex), /Top<br>Bottom/);
  assert.match(serializeTableLatex(table), /\\shortstack\{Top \\\\ Bottom\}/);
});

test('a narrow fixed-width column lets a plain word break inside itself', () => {
  const source = String.raw`\documentclass{article}
\begin{document}
\begin{table}
\begin{tabular}{p{20bp}}
Better?
\end{tabular}
\end{table}
\end{document}`;
  const parsed = parseVisualDocument('main.tex', { 'main.tex': { text: source, revision: '1' } });
  const table = parsed.blocks.find(block => block.kind === 'table')?.table;
  assert.ok(table);
  const latex = serializeTableLatex(table);
  assert.match(latex, /\\papilotbreak\{Better\?\}/);
  const draft = visualDraft(parsed, parsed.blocks.map(block => block.kind === 'table' ? { ...block, latex } : block), false);
  assert.match(draft.files['main.tex'].text, /\\DeclareRobustCommand\{\\papilotbreak\}/);
});

test('averaging heights changes just the selected struts, retaining spacing, column specs and merged headings', () => {
  const source = [
    '\\begin{tabular}{|l|r|}',
    '\\hline \\multicolumn{2}{|c|}{\\rule{0pt}{10mm} Name} \\\\[2pt]',
    '\\cline{1-2} \\rule{0pt}{2cm} Test & \\textbf{B} \\\\',
    '\\hline \\rule{0pt}{0.9cm} Tail & C \\\\',
    '\\hline\\end{tabular}',
  ].join('\n');
  const before = ['10mm', '2cm', '0.9cm'].map(height => ({ cells: [], height }));
  const after = before.map((row, i) => i === 2 ? row : { ...row, height: '1.500cm' });
  assert.equal(withRowHeights(source, before, after), source.replace('10mm', '1.500cm').replace('2cm', '1.500cm'));
  assert.equal(withRowHeights(source, before, after.slice(1)), undefined);
  assert.equal(withRowHeights(source.replace('10mm', '4cm'), before, after), undefined);
  assert.equal(withRowHeights(source.replace(' Name', '\\rule{0pt}{10mm} Name'), before, after), undefined);
});

test('a one-letter cell matching part of a horizontal rule is patched inside the cell', () => {
  const source = '\\begin{tabular}{l}\\hline e \\\\ \\hline\\end{tabular}';
  const before = [{ cells: [] }], after = [{ cells: [], height: '1cm' }];
  const result = withRowHeights(source, before, after);
  assert.equal(result, source.replace(' e ', ' \\rule{0pt}{1cm}e '));
  assert.equal(withRowHeights(result!, after, before), source);
  assert.equal(withRowHeights(source.replace(' e ', ' e % e\n'), before, after), undefined);
  const labelled = source.replace(' e ', ' \\multicolumn{1}{c}{A}\\label{A} ');
  assert.equal(withRowHeights(labelled, before, after), labelled.replace('{A}', '{\\rule{0pt}{1cm}A}'));
});

test('row averaging excludes baseline depth, compensates wrapped cells and is stable after recompilation', () => {
  assert.deepEqual(averageRowStruts([34, 62.2], [28, 56], [17, 17]), [42, 42]);
  assert.deepEqual(averageRowStruts([18, 62], [null, 56], [17, 17]), [34, 34]);
  assert.deepEqual(averageRowStruts([56, 40], [34, 34], [32, 17]), [26, 42]);
  assert.deepEqual(averageRowStruts([48, 48], [26, 42], [32, 17]), [undefined, undefined]);
  assert.deepEqual(averageRowStruts([48, 48.2], [42, 42], [17, 17]), [undefined, undefined]);
  assert.deepEqual(averageRowStruts([20, 60], [null, null], [10, 45]), [35, null]);
});

test('multi-row height drag adds equal absolute deltas and stops rows at their minimum', () => {
  // Each selected row gets the same pixel delta; a row at its minimum stops
  // while the remaining rows share the rest of the drag.
  assert.deepEqual(additiveRowHeights([30, 60], [10, 20], -30), [15, 45]);
  assert.deepEqual(additiveRowHeights([10, 60], [10, 20], -30), [10, 30]);
  assert.deepEqual(additiveRowHeights([20, 40], [10, 10], 60), [50, 70]);
  assert.deepEqual(additiveRowHeights([20, 60], [10, 30], -30), [10, 40]);
  assert.deepEqual(equalRowHeights([20, 40], [10, 10]), [30, 30]);
  assert.deepEqual(equalRowHeights([20, 60], [10, 45]), [35, 45]);
});

test('a figure property edit can turn a two-column figure back into a single-column one', () => {
  const source = String.raw`\begin{figure*}
\centering
\includegraphics[width=0.5\linewidth]{plot}
\caption{Caption}
\end{figure*}`;
  const before = { env: 'figure*' as const, path: 'plot', width: '0.5\\linewidth', caption: 'Caption', span: true };
  const after = figureProperties(source, before, { ...before, env: 'figure', span: false });
  assert.ok(after.includes('\\begin{figure}\n'));
  assert.ok(after.includes('\\end{figure}'));
  assert.ok(!after.includes('figure*'));
});

test('placing a clicked source word narrows the line box to that word', async () => {
  const index = { view: () => [[1, 50, 40, 50, 40, 80, 12] as [number, number, number, number, number, number, number]] };
  const open = () => ({
    width: 100, height: 100, bounds: [0, 0, 100, 100],
    search: (needle: string) => needle === 'quick' ? [[55, 30, 70, 38], [10, 80, 18, 88], [80, 30, 95, 38]] : [],
  });
  assert.deepEqual(await placeLines(index, 'chapter.tex', [1], 0, open, undefined, false, 0, 0, 0, false, 'quick', 0), {
    page: 0, rect: [0.545, 0.295, 0.705, 0.385],
  });
  assert.deepEqual(await placeLines(index, 'chapter.tex', [1], 0, open, undefined, false, 0, 0, 0, false, 'quick', 1), {
    page: 0, rect: [0.795, 0.295, 0.955, 0.385],
  });
});

test('comment-only source lines are hidden blocks, not full-page paragraphs', () => {
  const text = String.raw`\begin{document}
% a standalone comment
% another line

\begin{table}
\centering
\begin{tabular}{cc}
A & B \
\end{tabular}
\end{table}
\end{document}`;
  const parsed = parseVisualDocument('main.tex', { 'main.tex': { text, revision: '1' } });
  assert.equal(parsed.blocks[0].kind, 'comment');
  assert.equal(parsed.blocks[0].latex, '% a standalone comment\n% another line');
  assert.equal(parsed.blocks[1].kind, 'table');
});


test('a single-line paragraph anchored on a container-only page keeps its continuation fragment', async () => {
  const index: Parameters<typeof placeLines>[0] = { view: () => [
    [1, 5, 5, 5, 95, 90, 90],
    [2, 5, 15, 5, 15, 40, 10],
    [2, 5, 25, 5, 25, 40, 10],
  ] };
  const open = () => ({ width: 100, height: 100, bounds: [0, 0, 100, 100] });
  for (const near of [0, 1]) {
    const place = await placeLines(index, 'chapter.tex', [1], near, open, undefined, true);
    assert.equal(place?.page, 0);
    assert.deepEqual(place?.fragments, [{ page: 1, rect: [0.05, 0.05, 0.45, 0.25] }]);
  }
});

test('printed words map TeX logos case-insensitively and expose footnote markers after their note', () => {
  const logo = wordRuns('See LaTeX).', [['LATEX).', 10, 20, 10, 30, 1]]);
  assert.equal(logo.length, 1);
  assert.deepEqual([logo[0].start, logo[0].end], [4, 11]);
  const text = 'a footnoteNote body here. end.';
  const gapStart = text.indexOf('Note'), gapEnd = gapStart + 'Note body here.'.length;
  const runs = wordRuns(text, [
    ['a', 0, 20, 10, 5, 0],
    ['footnote1', 6, 20, 10, 50, 0],
    ['end.', 60, 20, 10, 20, 1],
  ], [{ start: gapStart, end: gapEnd }]);
  assert.equal(runs.length, 3);
  assert.equal(runs[1].start, text.indexOf('footnote'));
  assert.equal(runs[1].end, gapStart);
  assert.equal(runs[1].marker?.offset, gapEnd);
  assert.equal(runs[2].start, text.indexOf('end.'));
});

test('a split paragraph prefix matches around generated reference labels', () => {
  const page: PrintedWord[] = [
    ['See', 0, 10, 10, 14, 0], ['Figure', 15, 10, 10, 30, 0], ['1', 46, 10, 10, 5, 0],
    ['and', 52, 10, 10, 14, 0], ['more', 67, 10, 10, 20, 1],
  ];
  const continuation: PrintedWord[] = [['tail', 0, 22, 10, 20, 1]];
  const text = 'See icml-label and more tail';
  assert.deepEqual(printedPrefix(text, page, continuation, [{ start: 4, end: 14 }]), [0, 1, 2, 3, 4]);
  assert.equal(printedPrefix(text, page, continuation), undefined);
});

test('theorem environments parse into editable statement blocks', () => {
  const source = String.raw`\documentclass{article}
\begin{document}
\begin{definition}\label{d}
A function $f$ is injective.
\end{definition}
\begin{lemma}[Named]
Named.
\end{lemma}
\end{document}`;
  const parsed = parseVisualDocument('main.tex', { 'main.tex': { text: source, revision: 'a' } });
  const blocks = parsed.blocks.filter(block => block.kind !== 'comment' && block.kind !== 'raw');
  assert.equal(blocks[0].kind, 'statement');
  assert.equal(blocks[0].statement?.env, 'definition');
  assert.equal(blocks[0].statement?.body, '\\label{d}\nA function $f$ is injective.');
  assert.equal(parsed.blocks.find(block => block.latex.includes('\\begin{lemma}'))?.kind, 'raw');
  const html = renderVisualDocument(parsed, parsed.blocks, 'paper');
  assert.match(html, /class="ve-block ve-statement"/);
  assert.match(html, /contenteditable="true"/);
  assert.match(html, /data-statement-latex=/);
});

test('PDF selection comparison treats TeX logos case-insensitively without crossing word boundaries', () => {
  const span = { text: 'in LATEX). more', literal: 'in LATEX). more', marks: [], backward: false };
  assert.equal(samePrintedText('in LaTeX). more', span), true);
  assert.equal(samePrintedText('different experiments', { ...span, text: 'differenTEXperiments' }), false);
});
