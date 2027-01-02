import type { SourcePlace } from '../shared.ts';
import { findIncludegraphics, findIncludegraphicsAt } from './lasuit/includegraphics.ts';

type Api = <T>(route: string, body?: unknown, signal?: AbortSignal, wait?: number) => Promise<T>;

export interface SourceLocateContext {
  file: string;
  /** 0-based line of the cursor in the source editor. */
  line: number;
  /** 0-based character offset within the line. */
  column: number;
  kind: 'word' | 'image' | 'table';
  word?: string;
}

export interface SourceLocateResult {
  place: SourcePlace | null;
  context: SourceLocateContext;
}

interface SourceFrame {
  env: string;
  start: number;
  end: number;
}

const countLines = (text: string, offset: number) =>
  (text.slice(0, Math.max(0, Math.min(text.length, offset))).match(/\n/g) || []).length;

function lineStartAt(text: string, line: number) {
  if (line <= 0) return 0;
  let at = 0;
  for (let current = 0; current < line; current++) {
    const next = text.indexOf('\n', at);
    if (next < 0) return text.length;
    at = next + 1;
  }
  return at;
}

// Environments enclosing a source offset, innermost first.
function enclosingFrames(text: string, at: number) {
  const open: { env: string; start: number }[] = [];
  const frames: SourceFrame[] = [];
  const re = /\\(begin|end)\s*\{([^}]+)\}/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) {
    const env = match[2].trim();
    if (match[1] === 'begin') {
      open.push({ env, start: match.index });
      continue;
    }
    let index = open.length - 1;
    while (index >= 0 && open[index].env !== env) index--;
    if (index < 0) continue;
    const [opened] = open.splice(index, 1);
    frames.push({ env: opened.env, start: opened.start, end: match.index + match[0].length });
  }
  return frames.filter(frame => frame.start <= at && at < frame.end).sort((a, b) => b.start - a.start);
}

function columnCount(spec: string) {
  let value = spec;
  for (let pass = 0; pass < 4; pass++) {
    value = value.replace(/\*\{(\d+)\}\{([^{}]*)\}/g, (_, count: string, body: string) => body.repeat(Number(count)));
  }
  while (/\{[^{}]*\}/.test(value)) value = value.replace(/\{[^{}]*\}/g, '');
  return (value.match(/[lcrpmbX]/g) || []).length;
}

function tableShape(text: string, frame: SourceFrame) {
  const head = /^\\begin\{(tabular\*?|tabularx|longtable)\}\s*\{/.exec(text.slice(frame.start, frame.end));
  if (!head) return { columns: 0, rows: 0 };
  const open = frame.start + head[0].length - 1;
  let depth = 0, close = -1;
  for (let index = open; index < frame.end; index++) {
    const char = text[index];
    if (char === '\\') { index++; continue; }
    if (char === '{') depth++;
    else if (char === '}') {
      depth--;
      if (depth === 0) { close = index; break; }
    }
  }
  if (close < 0) return { columns: 0, rows: 0 };
  const columns = columnCount(text.slice(open + 1, close));
  const body = text.slice(close + 1, frame.end - 1);
  const rows = body.split(/\\\\/).map(row => row.replace(/%[^\n]*/g, '').trim()).filter(Boolean).length;
  return { columns, rows: Math.max(1, rows) };
}

function wordAt(text: string, line: number, column: number) {
  const start = lineStartAt(text, line);
  const end = text.indexOf('\n', start);
  const lineText = text.slice(start, end < 0 ? text.length : end);
  let from = Math.min(Math.max(0, column), lineText.length);
  const isWord = (char: string) => /[\p{L}\p{N}]/u.test(char);
  if (from < lineText.length && !isWord(lineText[from]) && from > 0 && isWord(lineText[from - 1])) from--;
  let left = from, right = from;
  while (left > 0 && isWord(lineText[left - 1])) left--;
  while (right < lineText.length && isWord(lineText[right])) right++;
  const word = lineText.slice(left, right);
  if (word.length < 2 || lineText[left - 1] === '\\') return null;
  let occurrence = 0;
  for (let at = lineText.indexOf(word); at >= 0 && at < left; at = lineText.indexOf(word, at + 1)) occurrence++;
  return { word, occurrence };
}

function placeQuery(api: Api, projectId: string, params: Record<string, string | number | undefined>) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') query.set(key, String(value));
  }
  return api<{ place: SourcePlace | null }>(`/projects/${encodeURIComponent(projectId)}/manuscript/source/place?${query}`)
    .then(result => result.place ?? null, () => null);
}

/** Resolve a cursor click in a LaTeX source editor to the printed word, image
 *  or table on the compiled PDF. The caller supplies the source text actually
 *  shown by that editor. */
export async function locateSourceTarget(api: Api, input: {
  projectId: string; key: string; file: string; text: string;
  /** 0-based cursor line and column. */
  line: number; column: number; near?: number;
}): Promise<SourceLocateResult> {
  const { projectId, key, file, text, near = 0 } = input;
  const line = Math.max(0, Math.min(input.line, text.split('\n').length - 1));
  const lineStart = lineStartAt(text, line);
  const lineEnd = text.indexOf('\n', lineStart);
  const lineText = text.slice(lineStart, lineEnd < 0 ? text.length : lineEnd).trim();
  const at = Math.min(text.length, lineStart + Math.max(0, input.column));
  const frames = enclosingFrames(text, at);
  const base = { file, line, column: Math.max(0, input.column) };
  const word = wordAt(text, line, input.column);
  const query = (start: number, end: number, extra: Record<string, string | number | undefined> = {}) =>
    placeQuery(api, projectId, { key, file, start, end, near, ...extra });
  const queryWord = () => word
    ? query(line, line + 1, { word: word.word, wordIndex: word.occurrence })
    : Promise.resolve(null);

  const figure = frames.find(frame => /^figure\*?$/.test(frame.env));
  if (figure) {
    const inside = findIncludegraphics(text).filter(graphic => graphic.start >= figure.start && graphic.end <= figure.end);
    const containing = findIncludegraphicsAt(text, at);
    const graphic = (containing && containing.start >= figure.start && containing.end <= figure.end ? containing : null)
      ?? inside.find(item => at >= item.start && at <= item.end) ?? inside[0];
    const inGraphic = Boolean(graphic && at >= graphic.start && at <= graphic.end);
    const structural = /^\\(?:begin|end)\{figure\*?\}/.test(lineText) || /\\includegraphics\b/.test(lineText);
    if (graphic && (inGraphic || structural || !word)) {
      const startLine = countLines(text, graphic.start);
      const endLine = countLines(text, graphic.end);
      const occurrence = inside.filter(item => countLines(text, item.start) === startLine && item.start <= graphic.start).length;
      let place = await query(startLine, Math.max(startLine + 1, endLine + 1), { image: occurrence });
      if (!place) place = await query(countLines(text, figure.start), countLines(text, figure.end - 1) + 1);
      return { place, context: { ...base, kind: 'image' } };
    }
    // Caption and other prose inside a figure locate their word; structural
    // lines and graphics locate the image itself.
    if (word) {
      const place = await queryWord();
      if (place) return { place, context: { ...base, kind: 'word', word: word.word } };
    }
    const place = await query(countLines(text, figure.start), countLines(text, figure.end - 1) + 1);
    return { place, context: { ...base, kind: 'image' } };
  }

  const tabular = frames.find(frame => /^(tabular\*?|tabularx|longtable)$/.test(frame.env));
  const table = frames.find(frame => /^table\*?$/.test(frame.env));
  if (tabular || table) {
    const frame = tabular ?? table!;
    const startLine = countLines(text, frame.start);
    const endLine = countLines(text, frame.end - 1) + 1;
    const structural = /^\\(?:begin|end)\{(?:table\*?|tabular\*?|tabularx|longtable)\}/.test(lineText)
      || /^\\(?:toprule|midrule|bottomrule|hline|cmidrule|cline)\b/.test(lineText);
    if (structural || !word) {
      const shape = tableShape(text, frame);
      let place = await query(startLine, Math.max(startLine + 1, endLine), {
        ...(shape.columns > 0 ? { columns: shape.columns, rows: shape.rows } : {}),
      });
      if (!place && table && !tabular) place = await query(countLines(text, table.start), countLines(text, table.end - 1) + 1);
      return { place, context: { ...base, kind: 'table' } };
    }
    // A word inside a cell or caption locates that word; fall back to the
    // whole table when the text has no searchable spelling on the page.
    const place = await queryWord();
    if (place) return { place, context: { ...base, kind: 'word', word: word.word } };
    const shape = tableShape(text, frame);
    const fallback = await query(startLine, Math.max(startLine + 1, endLine), {
      ...(shape.columns > 0 ? { columns: shape.columns, rows: shape.rows } : {}),
    });
    return { place: fallback, context: { ...base, kind: 'table' } };
  }

  let place = await queryWord();
  if (!place) place = await query(line, line + 1);
  return { place, context: { ...base, kind: 'word', word: word?.word } };
}
