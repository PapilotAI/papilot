import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PdfDocument } from '../../engine/src/render/pdf.ts';
import { passageRects } from './annotation-placement.ts';
import { countProblems, type BuildProblem, type SourcePlace } from '../shared.ts';
import { parseLatexLog } from '../latex-log.ts';
import { SynctexIndex, windowsEncoding, type BaselineBox, type SynctexOptions, type ViewResult } from '../../engine/src/render/synctex.ts';

export { parseLatexLog, sortProblems, unwrapLog, OVERFULL_MIN_PT, type LogProblem } from '../latex-log.ts';
export { countProblems };
export interface StoredProblem extends BuildProblem { source?: string; occurrence?: number }

// Locating runs SyncTeX once or twice per problem; a paper with more problems
// lists the rest without a page, starting with the least important.
export const LOCATE_LIMIT = 300;

// The log without the build folder's path or the home directory.
export function scrubLog(text: string, folder?: string, home = os.homedir()) {
  if (folder && folder.length > 1) text = text.split(folder).join('…');
  if (home && home.length > 1) text = text.split(home + path.sep).join('~' + path.sep);
  return text;
}

const stripComments = (line: string) => line.replace(/(^|[^\\])%.*$/, '$1');
// Files TeX writes for itself: the build folder and auxiliary files. A problem
// reported in one has no place in the manuscript to show.
const GENERATED = new Set(['.aux', '.bbl', '.toc', '.lof', '.lot', '.loa', '.out', '.ind', '.idx', '.gls', '.glo', '.nls', '.brf', '.nav', '.snm', '.vrb', '.bcf']);

// Where every problem is in the manuscript. TeX names files relative to the
// directory it ran in; the paper shows them relative to its repository, like
// note sources. A label defined twice is listed at each definition among the
// files TeX read.
export function collectProblems(log: string | Buffer, { cwd, root, sourceDir, outDir = path.join(cwd, 'build'), encoding }: { cwd: string; root: string; sourceDir: string; outDir?: string; encoding?: () => string }): StoredProblem[] {
  const resolve = (name: string) => path.resolve(cwd, name), known = new Map<string, boolean>(), opened = new Set<string>();
  const isFile = (name: string) => {
    let result = known.get(name);
    if (result === undefined) { try { result = fs.statSync(resolve(name)).isFile(); } catch { result = false; } known.set(name, result); }
    return result;
  };
  const parsed = parseLatexLog(log, isFile, opened, encoding ?? (process.platform === 'win32' ? windowsEncoding : undefined));
  const display = (absolute: string) => {
    const relative = path.relative(root, absolute);
    return !relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) ? undefined : path.posix.join(sourceDir || '', relative.split(path.sep).join('/'));
  };
  const generated = (absolute: string) => {
    const inside = path.relative(outDir, absolute);
    return (inside !== '..' && !inside.startsWith('..' + path.sep) && !path.isAbsolute(inside)) || GENERATED.has(path.extname(absolute)) || absolute.endsWith('.run.xml');
  };
  let sources: { file: string; lines: string[] }[] | null = null;
  const output: StoredProblem[] = [];
  for (const { input, ...problem } of parsed) {
    if (problem.kind === 'label' && problem.key) {
      sources ??= [...opened].map(resolve).filter(file => file.endsWith('.tex') && display(file) !== undefined && !generated(file)).flatMap(file => {
        try { return [{ file, lines: fs.readFileSync(file, 'utf8').split('\n') }]; } catch { return []; }
      });
      const needle = `\\label{${problem.key}}`, places: StoredProblem[] = [];
      for (const { file, lines } of sources) lines.forEach((text, index) => {
        if (stripComments(text).includes(needle)) places.push({ ...problem, file: display(file), line: index + 1, source: file });
      });
      output.push(...(places.length ? places : [problem]));
      continue;
    }
    const absolute = input ? resolve(input) : undefined;
    if (absolute && generated(absolute)) {
      // An error in, say, the .bbl names that file so its cause can be traced.
      const named = problem.severity === 'error' ? { message: `${path.basename(absolute)}${problem.line ? ':' + problem.line : ''}: ${problem.message}` } : {};
      output.push({ ...problem, ...named, line: undefined, end: undefined });
      continue;
    }
    const file = absolute ? display(absolute) : undefined;
    output.push(file ? { ...problem, file, source: absolute } : { ...problem, line: undefined, end: undefined });
  }
  return output;
}

/** The problems in Typst's short diagnostics (`file:line:column: error:
 *  message`), with files named like collectProblems names them. */
export function typstProblems(lines: string[], { cwd, root, sourceDir }: { cwd: string; root: string; sourceDir: string }): StoredProblem[] {
  return lines.flatMap((line): StoredProblem[] => {
    const match = /^(.+?):(\d+):\d+: (error|warning): (.*)$/.exec(line.trim());
    if (!match) return [];
    const absolute = path.resolve(cwd, match[1]), relative = path.relative(root, absolute);
    const inside = relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
    const problem: StoredProblem = { kind: match[3] === 'error' ? 'error' : 'other', severity: match[3] === 'error' ? 'error' : 'warning', message: match[4] };
    return [inside ? { ...problem, file: path.posix.join(sourceDir || '', relative.split(path.sep).join('/')), line: Number(match[2]), source: absolute } : problem];
  });
}

interface SyncBox { page: number; x: number; y: number; h: number; v: number; W: number; H: number }
// `synctex view` lists one record per box: the point it names (x, y) and the
// box itself, h from the left and v at its baseline, W wide and H tall.
export function parseSynctexView(output: string): SyncBox[] {
  const boxes: Partial<SyncBox>[] = [];
  for (const line of output.split('\n')) {
    const match = /^(Page|x|y|h|v|W|H):(-?[\d.]+)\s*$/.exec(line);
    if (!match) continue;
    if (match[1] === 'Page') boxes.push({ page: Number(match[2]) - 1 });
    else if (boxes.length) (boxes[boxes.length - 1] as Record<string, number>)[match[1]] = Number(match[2]);
  }
  return boxes.filter((box): box is SyncBox => ['page', 'x', 'y', 'h', 'v', 'W', 'H'].every(key => Number.isFinite((box as Record<string, number>)[key])));
}

interface PageText { width: number; height: number; bounds: number[]; search(needle: string): number[][] }
// Put each problem on the page SyncTeX names. A missing reference or citation
// is narrowed to its "??" or "?" in that line; everything else marks its lines.
// Which problems get a place when there are more than `limit`: errors, then
// warnings, then typesetting, each in the order TeX reported them.
export function placementOrder(problems: Pick<BuildProblem, 'severity'>[], limit = LOCATE_LIMIT) {
  const rank = { error: 0, warning: 1, minor: 2 };
  return new Set(problems.map((problem, index) => index).sort((a, b) => rank[problems[a].severity] - rank[problems[b].severity] || a - b).slice(0, limit));
}

const toSyncBox = ([page, x, y, h, v, W, H]: ViewResult): SyncBox => ({ page: page - 1, x, y, h, v, W, H });

export function syncViewFrom(index: Pick<SynctexIndex, 'view'>, file: string, line: number): SyncBox[] {
  return index.view(file, line)
    .map(toSyncBox)
    .filter(box => [box.page, box.x, box.y, box.h, box.v, box.W, box.H].every(Number.isFinite) && box.page >= 0);
}

// The boxes one source line printed, as `synctex view` lists them.
export const syncView = async (pdf: string, file: string, line: number, options?: SynctexOptions): Promise<SyncBox[]> => {
  const index = new SynctexIndex(pdf, options);
  try { return syncViewFrom(index, file, line); }
  catch { return []; }
  finally { index.close(); }
};

// The box around what source lines printed on one page, in page points.
// Boxes taller than a good part of the page are whole floats or pages, so
// they count only when nothing else was printed there.
function boxRect(boxes: SyncBox[], page: number, text: Pick<PageText, 'bounds' | 'height'>) {
  const [x0, y0] = text.bounds;
  const onPage = boxes.filter(box => box.page === page), tidy = onPage.filter(box => box.H > 0 && box.H < text.height * 0.4);
  const rect = tidy.length
    ? [Math.min(...tidy.map(b => b.h)), Math.min(...tidy.map(b => b.v - b.H)), Math.max(...tidy.map(b => b.h + b.W)), Math.max(...tidy.map(b => b.v))]
    : [onPage[0].x - 6, onPage[0].y - 10, onPage[0].x + 6, onPage[0].y + 2];
  return { onPage, rect: [rect[0] + x0, rect[1] + y0, rect[2] + x0, rect[3] + y0] };
}

// A rectangle in page points as fractions of the page, as the PDF view places marks.
function pageFraction(rect: number[], text: Pick<PageText, 'bounds' | 'width' | 'height'>): [number, number, number, number] {
  const [x0, y0] = text.bounds, unit = (value: number) => Math.min(1, Math.max(0, Math.round(value * 10000) / 10000));
  return [unit((rect[0] - x0) / text.width), unit((rect[1] - y0) / text.height), unit((rect[2] - x0) / text.width), unit((rect[3] - y0) / text.height)];
}

// A tabular row is an hbox tiled by one child hbox per column. Skip rows
// containing spans and reject competing grids rather than guessing from text.
function tableGrid(boxes: BaselineBox[], count: number, left: number, right: number, inset = false) {
  const groups = new Map<string, BaselineBox[]>();
  for (const box of boxes) {
    const key = box[5] + '/' + box[6];
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(box);
  }
  const close = (a: number, b: number) => Math.abs(a - b) < 0.02;
  // Rows may have fewer cells than declared (a trailing empty column) or a
  // spanning heading may cover fewer cells in one row. Group complete rows by
  // their cell count and use the most detailed consistent layout.
  const grids = new Map<number, { edges: number[]; depth: number }>();
  for (const row of boxes) {
    if (row[2] < left || row[0] > right) continue;
    const cells = groups.get(row[5] + '/' + (row[6] + 1));
    if (!cells || cells.length === 0 || cells.length > count) continue;
    const inside = cells.filter(c => c[0] >= row[0] - 0.02 && c[2] <= row[2] + 0.02);
    if (inside.length !== cells.length) continue;
    inside.sort((a, b) => a[0] - b[0]);
    // A centered longtable pads every row to the full line with glue.
    // Its adjacent cell boxes, not the outer row, give the printed edges.
    if (inset && (inside.length !== count || row[3] - row[1] <= 1)) continue;
    const edges = [inset ? inside[0][0] : row[0], ...inside.map(cell => cell[2])];
    if ((!inset && !close(edges[inside.length], row[2])) || inside.some((cell, i) => !close(cell[0], edges[i]))) continue;
    const known = grids.get(inside.length);
    if (known) {
      if (edges.some((x, i) => !close(x, known.edges[i]))) return;
    } else {
      grids.set(inside.length, { edges, depth: row[6] });
    }
  }
  if (!grids.size) return;
  const [cellCount, grid] = [...grids.entries()].sort((a, b) => b[0] - a[0])[0];
  const columns = grid.edges, depth = grid.depth;
  // A spanning title still has the same outside edges as a complete row.
  // Split space occupied by rules and row gaps evenly across the two cells.
  const [start, end] = [columns[0], columns[cellCount]];
  const rows = boxes.filter(b => b[6] === depth && (inset
    ? b[3] - b[1] > 1 && b[0] <= start && b[2] >= end && groups.get(b[5] + '/' + (depth + 1))?.length === count
    : close(b[0], start) && close(b[2], end) && b[3] - b[1] > 1));
  if (inset && rows.length < 2) return;
  if (!rows.length) return;
  // One sparse row is more likely a merged heading than a stable layout with
  // unused declared columns; require repeated rows before relaxing the count.
  if (cellCount < count && rows.length < 2) return;
  const rowEdges = rows.map((row, i) => i ? (rows[i - 1][3] + row[1]) / 2 : row[1]);
  rowEdges.push(rows.at(-1)![3]);
  return { columnEdges: columns, rowEdges, rows, depth, cellCount };
}

// LaSuit locates a tabular by the alignment box TeX records on its end line,
// then keeps a uniform row/column grid over that rendered box when the cell
// records cannot describe it exactly (merged cells, wrapped rows, \resizebox).
// The same geometry keeps PDF hit areas aligned with the visible table.
function tableGeometry(band: BaselineBox[], grid: ReturnType<typeof tableGrid>, columns: number, rows: number, hintWidth: number, scaled: boolean) {
  if (!grid) return;
  const tol = 2.5;
  const gridBox = [
    grid.columnEdges[0],
    Math.min(...grid.rows.map(row => row[1])),
    grid.columnEdges.at(-1)!,
    Math.max(...grid.rows.map(row => row[3])),
  ];
  const contains = (box: BaselineBox) =>
    box[0] <= gridBox[0] + tol && box[2] >= gridBox[2] - tol &&
    box[1] <= gridBox[1] + tol && box[3] >= gridBox[3] - tol;
  const ancestors = band.filter(box => box[2] > box[0] && box[3] > box[1] && box[6] < grid.depth && contains(box));
  const actualColumns = grid.cellCount;
  const span = grid.columnEdges[actualColumns] - grid.columnEdges[0];
  const spanTol = Math.max(1.5, span * 0.02);
  // The box matching the cell grid's width is the rendered tabular, except
  // for a legacy \resizebox where it is the natural box inside the scaled one.
  const matched = ancestors
    .filter(box => Math.abs(box[2] - box[0] - span) <= spanTol && box[3] - box[1] >= gridBox[3] - gridBox[1] - tol)
    .sort((a, b) => Math.abs((a[2] - a[0]) - span) - Math.abs((b[2] - b[0]) - span) || a[6] - b[6])[0];
  let outer: BaselineBox | undefined = matched;
  let inner: BaselineBox | undefined;
  if (matched && scaled) {
    const matchedHeight = matched[3] - matched[1];
    const parent = ancestors
      .filter(box => box[6] < matched[6] && box[0] <= matched[0] + tol && box[2] >= matched[2] - tol &&
        box[1] <= matched[1] + tol && box[3] >= matched[3] - tol &&
        // A scaled wrapper changes the height too; a centered line box keeps
        // the natural height and only spans the column.
        Math.abs((box[3] - box[1]) - matchedHeight) > matchedHeight * 0.02)
      .sort((a, b) => b[6] - a[6])[0];
    if (parent) { outer = parent; inner = matched; }
  }
  if (!outer) {
    // A centered table's parent line box spans the whole column. Prefer a
    // tighter box around the table; when the passage already is the table,
    // ignore parent boxes wider than it.
    const nonWider = ancestors.filter(box => box[2] - box[0] <= hintWidth + 1);
    const pool = nonWider.length ? nonWider : ancestors;
    outer = [...pool].sort((a, b) => a[6] - b[6] || (a[2] - a[0]) * (a[3] - a[1]) - (b[2] - b[0]) * (b[3] - b[1]))[0];
  }
  if (!outer) return;
  const outerWidth = outer[2] - outer[0], outerHeight = outer[3] - outer[1];
  if (!inner) {
    // A legacy resizebox can also be detected from the scaled box's inner one.
    // Only a box actually inside the rendered table can be that inner box.
    inner = band
      .filter(box => box[6] > outer[6] && box[2] > box[0] && box[3] > box[1] && contains(box) &&
        box[0] >= outer[0] - tol && box[2] <= outer[2] + tol && box[1] >= outer[1] - tol && box[3] <= outer[3] + tol)
      .filter(box => {
        const width = box[2] - box[0], height = box[3] - box[1];
        return width >= outerWidth * 0.35 && height >= outerHeight * 0.35 &&
          (Math.abs(width - outerWidth) / outerWidth > 0.02 || Math.abs(height - outerHeight) / outerHeight > 0.02);
      })
      .sort((a, b) => a[6] - b[6])[0];
  }
  const columnsTol = Math.max(1.5, outerWidth * 0.02);
  const exact = !scaled && !inner &&
    Math.abs(grid.columnEdges[0] - outer[0]) <= columnsTol &&
    Math.abs(grid.columnEdges[actualColumns] - outer[2]) <= columnsTol &&
    (!rows || grid.rowEdges.length === rows + 1);
  // Some source ranges cover only the tabular, not its enclosing line.
  // Use the nearest wider line with the same vertical extent, including
  // for a table whose multicolumn cells require the fallback grid.
  const line = ancestors.filter(box => box[6] < outer[6] &&
    box[2] - box[0] > outerWidth + 0.02 && Math.abs(box[1] - outer[1]) < tol && Math.abs(box[3] - outer[3]) < tol)
    .sort((a, b) => b[6] - a[6])[0];
  const lineBounds = line ? { tableLine: [line[0], line[2]] as [number, number] } : {};
  if (exact) {
    const rowEdges = grid.rowEdges.slice();
    if (rowEdges.length > 1) {
      rowEdges[0] = outer[1];
      rowEdges[rowEdges.length - 1] = outer[3];
    }
    // A column declared in the colspec but unused by every row has no cell
    // box. Keep the rendered column widths and append zero-width columns so
    // the source model and the printed grid still address the same cells.
    const columnEdges = grid.columnEdges.slice();
    while (columnEdges.length < columns + 1) columnEdges.push(columnEdges[columnEdges.length - 1]!);
    return { columnEdges, rowEdges, ...lineBounds };
  }
  // Fallback grid over the rendered box, as LaSuit does for simple tabular.
  const rowCount = rows || Math.max(1, grid.rowEdges.length - 1);
  return {
    ...lineBounds,
    columnEdges: Array.from({ length: columns + 1 }, (_, i) => outer[0] + (outerWidth * i) / columns),
    rowEdges: Array.from({ length: rowCount + 1 }, (_, i) => outer[1] + (outerHeight * i) / rowCount),
    ...(inner ? { tableBaseWidth: inner[2] - inner[0], tableBaseHeight: inner[3] - inner[1] } : {}),
  };
}

// LaSuit anchors graphics to the positive-size parent of the innermost
// (natural-size) image. The native index gives us depth and baseline, so
// we can walk that chain without reparsing SyncTeX for every gesture.
export function printedImage(boxes: BaselineBox[], hits: { x: number; y: number }[], occurrence = 1) {
  const near = (a: number, b: number) => Math.abs(a - b) < 0.1;
  const chain = boxes.filter(([l, t, r, b, , y]) => r > l && b > t &&
    hits.some(hit => near(l, hit.x) && near(y, hit.y))).sort((a, b) => b[6] - a[6]);
  if (!chain.length) return;
  // A single line may contain several graphics or a linewidth-sized wrapper.
  // Keep only innermost origins, in reading order. XeTeX emits the drawn
  // rectangle directly. pdfTeX nests the natural box below zero-width boxes.
  const leaves = chain.filter((box, i) => !chain.slice(0, i).some(inner =>
    near(box[5], inner[5]) && (near(box[0], inner[0]) ||
      (box[6] < inner[6] && box[0] < inner[0] && box[2] > inner[0]))));
  const leaf = leaves.sort((a, b) => a[5] - b[5] || a[0] - b[0])[occurrence - 1];
  if (!leaf) return;
  const parent = chain.find(b => b[6] < leaf[6] && near(b[0], leaf[0]) && near(b[5], leaf[5]));
  return parent && leaf[6] - parent[6] > 1 ? parent : leaf;
}

// A line read during a page break can own the preceding page's frame,
// including a full-width header above it and a footer below it. Remove the
// frame from that line alone before combining it with earlier list items.
// Otherwise a short page covers both columns and a tall page is discarded.
function splitLineBoxes(boxes: SyncBox[]) {
  if (!boxes.some(box => box.page !== boxes[0].page)) return boxes;
  const pages = new Map<number, SyncBox[]>();
  for (const box of boxes) {
    if (!pages.has(box.page)) pages.set(box.page, []);
    pages.get(box.page)!.push(box);
  }
  return [...pages.values()].flatMap(group => {
    const body = group.reduce((a, b) => b.H > a.H || b.H === a.H && b.W > a.W ? b : a);
    const top = body.v - body.H;
    const fullWidth = group.filter(b => b.h === body.h && b.W === body.W);
    if (!fullWidth.some(b => b.v < top) || !fullWidth.some(b => b.v - b.H > body.v)) return group;
    return group.filter(b => b.H < body.H && b.v > top && b.v <= body.v);
  });
}

/** Where source lines were printed: of the pages that show them, the one
 *  nearest `near` (a section title also prints in the contents), and the box
 *  around them there, as fractions of the page. */
export async function placeLines(index: Pick<SynctexIndex, 'view'> & Partial<Pick<SynctexIndex, 'horizontalBoxes'>>, source: string, lines: number[], near: number, openPage: (page: number) => (Pick<PageText, 'bounds' | 'width' | 'height'> & Partial<Pick<PageText, 'search'>>) | null, quote?: string, split = false, tableColumns = 0, image = 0, tableRows = 0, tableScaled = false, word?: string, wordIndex = 0): Promise<SourcePlace | null> {
  const boxes = lines.flatMap(line => {
    const hits = syncViewFrom(index, source, line);
    return split && lines.length > 1 ? splitLineBoxes(hits) : hits;
  });
  if (!boxes.length) return null;
  // At a page break TeX records the page/column container itself on the line
  // being read, and SyncTeX lists its descendants too: header, footer, floats
  // and body boxes all appear for that line. Ignore such a page when another
  // page holds the line's own small printing boxes.
  const printed = new Map<number, { text: NonNullable<ReturnType<typeof openPage>>; boxes: SyncBox[] }>();
  for (const number of new Set(boxes.map(box => box.page))) {
    const text = openPage(number);
    if (!text) continue;
    const onPage = boxes.filter(box => box.page === number);
    const container = onPage.some(box => box.H >= text.height * 0.6);
    const tidy = onPage.filter(box => box.H > 0 && box.H < text.height * 0.4);
    const span = tidy.length ? Math.max(...tidy.map(box => box.v)) - Math.min(...tidy.map(box => box.v - box.H)) : 0;
    if (container && span > text.height * 0.6) continue;
    printed.set(number, { text, boxes: onPage });
  }
  if (!printed.size) {
    for (const number of new Set(boxes.map(box => box.page))) {
      const text = openPage(number);
      if (text) printed.set(number, { text, boxes: boxes.filter(box => box.page === number) });
    }
  }
  if (!printed.size) return null;
  const pages = [...printed.keys()].sort((a, b) => Math.abs(a - near) - Math.abs(b - near) || a - b);
  if (quote !== undefined && pages.length > 1) {
    // One TeX line can span several pages (or print in both a heading and
    // the contents). An anchor must identify its passage, not pick the old page.
    if (!quote) return null;
    const matches = pages.flatMap(page => {
      const text = printed.get(page)!.text;
      return (text.search?.(quote) || []).map(rect => ({ page, rect: pageFraction(rect, text) }));
    });
    return matches.length === 1 ? matches[0] : null;
  }
  const hasTidyBoxes = (entry: { text: { height: number }; boxes: SyncBox[] }) =>
    entry.boxes.some(box => box.H > 0 && box.H < entry.text.height * 0.4);
  let page = pages[0];
  if (split) {
    // A line that crosses a page or column break can leave its earlier page
    // with only the column container. Prefer that page as the anchor so the
    // editor can recover the printed prefix on it.
    const earlierContainer = pages.filter(number => {
      const entry = printed.get(number)!;
      return number < page && !hasTidyBoxes(entry) && entry.boxes.some(box => box.H >= entry.text.height * 0.4);
    }).sort((a, b) => a - b)[0];
    if (earlierContainer !== undefined) page = earlierContainer;
  }
  const { text, boxes: pageBoxes } = printed.get(page)!;
  if (image && index.horizontalBoxes) {
    const band = index.horizontalBoxes(page + 1, 0, text.height);
    const drawn = printedImage(band, boxes.filter(b => b.page === page), image);
    if (!drawn) return null;
    const [left, top, right, bottom] = drawn;
    const above = band.filter(([l, t, r, b]) => r > left && l < right && b > t && b <= top + 0.01);
    const obstacle = above.reduce((edge, box) => Math.max(edge, box[3]), 0);
    return { page, rect: [left / text.width, top / text.height, right / text.width, bottom / text.height],
      imageClearance: Math.max(0, top - obstacle - 1) };
  }
  const printedRect = boxRect(pageBoxes, page, text).rect;
  const place: SourcePlace = { page, rect: pageFraction(printedRect, text) };
  if (word && text.search) {
    const matches = text.search(word).filter(rect => rect.length === 4);
    if (matches.length) {
      const inside = matches.filter(rect =>
        rect[2] >= printedRect[0] - 4 && rect[0] <= printedRect[2] + 4 &&
        rect[3] >= printedRect[1] - 6 && rect[1] <= printedRect[3] + 6);
      let chosen: number[] | undefined;
      if (inside.length) chosen = inside[Math.min(Math.max(0, Math.trunc(wordIndex)), inside.length - 1)];
      else {
        const cx = (printedRect[0] + printedRect[2]) / 2, cy = (printedRect[1] + printedRect[3]) / 2;
        chosen = matches.map(rect => ({ rect, distance: Math.hypot((rect[0] + rect[2]) / 2 - cx, (rect[1] + rect[3]) / 2 - cy) }))
          .sort((a, b) => a.distance - b.distance)[0]?.rect;
      }
      if (chosen) return { page, rect: pageFraction([chosen[0] - 0.5, chosen[1] - 0.5, chosen[2] + 0.5, chosen[3] + 0.5], text) };
    }
  }
  if (Number.isSafeInteger(tableColumns) && tableColumns > 0 && index.horizontalBoxes) {
    const [x0, y0, x1, y1] = place.rect;
    // Read only the band around this passage, so another table on the page
    // cannot decide which grid belongs here.
    const band = index.horizontalBoxes(page + 1, Math.max(0, y0 * text.height - 1), Math.min(text.height, y1 * text.height + 1));
    const grid = tableGrid(band, tableColumns, x0 * text.width, x1 * text.width);
    const geometry = tableGeometry(band, grid, tableColumns, tableRows, (x1 - x0) * text.width, tableScaled);
    if (geometry) Object.assign(place, geometry);
    else if (grid) Object.assign(place, { columnEdges: grid.columnEdges, rowEdges: grid.rowEdges });
    else if (!tableRows) {
      const inset = tableGrid(band, tableColumns, x0 * text.width, x1 * text.width, true);
      if (inset) Object.assign(place, { columnEdges: inset.columnEdges, rowEdges: inset.rowEdges });
    }
  }
  if (split) {
    // A paragraph can run from the bottom of one column into the top of
    // the next. Its bounding box alone would intercept the entire page.
    const fragments: NonNullable<SourcePlace['fragments']> = [];
    for (const number of [...printed.keys()].sort((a, b) => a - b)) {
      const { text: size, boxes: pageBoxes } = printed.get(number)!;
      const lines = pageBoxes.filter(b => b.W > 0 && b.H > 0 && b.H < size.height * 0.4).sort((a, b) => a.h - b.h);
      const columns: SyncBox[][] = [];
      let right = -Infinity;
      for (const box of lines) {
        if (box.h >= right) columns.push([]);
        columns.at(-1)!.push(box);
        right = Math.max(right, box.h + box.W);
      }
      for (const column of columns) fragments.push({ page: number, rect: pageFraction(boxRect(column, number, size).rect, size) });
    }
    // Keep a single continuation fragment when the anchor page only had a
    // page/column container. The editor uses it with the PDF line boxes to
    // recover the prefix on the anchor page as well.
    if (fragments.length > 1 ||
        (fragments.length === 1 && !hasTidyBoxes({ text, boxes: pageBoxes }) && fragments[0].page !== page))
      place.fragments = fragments;
  }
  return place;
}

/** Source lines of a compiled file, `input`, to place on its PDF. */
export interface PassageRequest { pdf: string; input: string; lines: number[]; near: number; quote?: string; root?: string; cwd?: string; split?: boolean; tableColumns?: number; tableRows?: number; tableScaled?: boolean; image?: number; word?: string; wordIndex?: number }
/** Where a passage of `request.input` printed on an open PDF. */
export function placePassage(document: PdfDocument, index: SynctexIndex, { input, lines, near, quote, split, tableColumns, tableRows, tableScaled, image, word, wordIndex }: PassageRequest) {
  return placeLines(index, input, lines, near, page => {
    if (!Number.isInteger(page) || page < 0 || page >= document.length) return null;
    const loaded = document.page(page);
    return { bounds: loaded.bounds, width: loaded.width, height: loaded.height, search: needle => passageRects(loaded, needle) };
  }, quote, split, tableColumns, image, tableRows, tableScaled, word, wordIndex);
}

export async function locateProblems(problems: StoredProblem[], pdf: string, openPage: (page: number) => PageText | null, limit = LOCATE_LIMIT, synctexOptions?: SynctexOptions): Promise<BuildProblem[]> {
  const index = new SynctexIndex(pdf, synctexOptions);
  const views = new Map<string, SyncBox[]>();
  const view = (file: string, line: number) => {
    const id = `${line}:${file}`;
    if (!views.has(id)) views.set(id, syncViewFrom(index, file, line));
    return views.get(id)!;
  };
  // TeX warns about the missing references of one source line in reading
  // order, so the second warning for a line belongs to its second "??".
  const ordinal = new Map<StoredProblem, number>(), counted = new Map<string, number>();
  for (const problem of problems) {
    const id = JSON.stringify([problem.source, problem.line, problem.kind]), seen = counted.get(id) || 0;
    ordinal.set(problem, problem.occurrence ?? seen); counted.set(id, (problem.occurrence ?? seen) + 1);
  }
  const place = (problem: StoredProblem): BuildProblem => {
    const { source, occurrence: _occurrence, ...shown } = problem;
    if (!source || !problem.line) return shown;
    const lines = problem.end && problem.end !== problem.line ? [problem.line, problem.end] : [problem.line];
    const boxes = lines.flatMap(line => view(source, line));
    if (!boxes.length) return shown;
    const page = boxes[0].page, text = openPage(page);
    if (!text) return shown;
    const [x0, y0] = text.bounds, placed = boxRect(boxes, page, text), onPage = placed.onPage;
    let rect = placed.rect;
    if (problem.kind === 'reference' || problem.kind === 'citation') {
      // A citation prints "?" or its key; the "?" of a missing reference's "??" is not one.
      const pairs = text.search('??'), inside = (mark: number[], outer: number[]) => mark[0] >= outer[0] - 0.5 && mark[2] <= outer[2] + 0.5 && mark[1] >= outer[1] - 0.5 && mark[3] <= outer[3] + 0.5;
      const marks = (problem.kind === 'reference' ? pairs : [...text.search('?').filter(mark => !pairs.some(pair => inside(mark, pair))), ...(problem.key ? text.search(problem.key) : [])])
        .filter(mark => { const middle = (mark[1] + mark[3]) / 2; return onPage.some(box => middle >= box.v - box.H + y0 - 3 && middle <= box.v + y0 + 3); })
        .sort((a, b) => Math.abs(a[1] - b[1]) > 2 ? a[1] - b[1] : a[0] - b[0]);
      // SyncTeX's points sit on the nodes this source line printed, so a mark
      // that starts beside one came from this line, not from its neighbours.
      const gap = (mark: number[]) => Math.min(...onPage.map(box => Math.abs(mark[0] - (box.x + x0))));
      const own = marks.filter(mark => gap(mark) <= 6);
      let best: number[] | undefined = own[ordinal.get(problem) || 0];
      if (!best && marks.length) best = marks.reduce((a, b) => gap(b) < gap(a) ? b : a);
      if (best) rect = [best[0] - 2, best[1] - 1, best[2] + 2, best[3] + 1];
    }
    return { ...shown, page, rect: pageFraction(rect, text) };
  };
  try {
    const output: BuildProblem[] = new Array(problems.length), chosen = placementOrder(problems, limit);
    for (let index = 0; index < problems.length; index++) {
      if (!chosen.has(index)) { const { source: _source, occurrence: _occurrence, ...shown } = problems[index]; output[index] = shown; continue; }
      output[index] = place(problems[index]);
    }
    return output;
  } finally {
    index.close();
  }
}
