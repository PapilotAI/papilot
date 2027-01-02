// PDF reading order and glyph advances are independent of the source tree.
// Store positions in PDF points so scrolling between press and release does
// not change the anchor. No DOM nodes are created for unselected words.
import type { PrintedWord } from './visual-geometry.ts';

export type WordPage = { words: PrintedWord[]; stops?: number[][] };
export type PdfPoint = { page: number; x: number; y: number };
export type PdfSheet = { left: number; top: number; width: number; height: number };
type Hit = { page: number; index: number; offset: number };
type Mark = { page: number; left: number; top: number; width: number; height: number };
export type PdfSpan = { text: string; literal: string; marks: Mark[]; backward: boolean };
const scale = 96 / 72;

export function pdfPoint(host: HTMLElement, pages: PdfSheet[], clientX: number, clientY: number) {
  if (!pages.length) return;
  const rect = host.getBoundingClientRect(), ratio = parseFloat(host.style.width) / rect.width;
  const x = (clientX - rect.left) * ratio, y = (clientY - rect.top) * ratio;
  let lo = 0, hi = pages.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (pages[mid].top <= y) lo = mid + 1;
    else hi = mid;
  }
  // Sheets in a spread share a top, but can have different heights.
  for (let i = lo - 1; i >= 0 && pages[i].top === pages[lo - 1].top; i--) {
    const sheet = pages[i];
    if (y <= sheet.top + sheet.height && x >= sheet.left && x <= sheet.left + sheet.width)
      return { page: i, x: (x - sheet.left) / scale, y: (y - sheet.top) / scale };
  }
}

function edge(page: WordPage, index: number, offset: number) {
  const word = page.words[index];
  const stops = page.stops?.[index];
  const length = word[0].normalize('NFKC').length;
  return stops?.length === length + 1 ? stops[offset] : word[4] * offset / length;
}

function hit(page: WordPage, point: PdfPoint, whole: boolean, end: boolean): Hit | undefined {
  let index = -1, best = Infinity;
  for (let i = 0; i < page.words.length; i++) {
    const [value, x, y, size, width] = page.words[i];
    if (!value || width <= 0 || size <= 0) continue;
    const dy = Math.abs(point.y - y + size / 3);
    if (dy > size * .8) continue;
    const dx = Math.max(0, x - point.x, point.x - x - width);
    if (dx > size * .6 || dx + dy >= best) continue;
    index = i;
    best = dx + dy;
  }
  if (index < 0) return;
  const word = page.words[index], text = word[0].normalize('NFKC');
  let offset = 0;
  for (const char of text) {
    const next = offset + char.length;
    const right = edge(page, index, next);
    if (point.x - word[1] < (whole ? right : (edge(page, index, offset) + right) / 2)) break;
    offset = next;
  }
  if (whole) {
    const segment = /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}/u.test(text) && typeof Intl.Segmenter === 'function'
      ? new Intl.Segmenter(undefined, { granularity: 'word' }).segment(text).containing(Math.min(offset, text.length - 1)) : undefined;
    offset = segment ? segment.index + (end ? segment.segment.length : 0) : end ? text.length : 0;
    const joins = (i: number) => page.words[i]?.[5] && /\p{L}-$/u.test(page.words[i][0]) && /^\p{Ll}/u.test(page.words[i + 1]?.[0] || '');
    if (end) while (joins(index)) offset = page.words[++index][0].normalize('NFKC').length;
    else while (joins(index - 1)) { index--; offset = 0; }
  }
  return { page: point.page, index, offset };
}

// Pages are supplied in PDF order starting at the earlier endpoint.
export function pdfSpan(pages: WordPage[], anchor: PdfPoint, focus: PdfPoint, whole = false): PdfSpan | undefined {
  const first = Math.min(anchor.page, focus.page);
  const a = hit(pages[anchor.page - first], anchor, whole, false);
  const b = hit(pages[focus.page - first], focus, whole, true);
  if (!a || !b) return;
  const backward = (a.page - b.page || a.index - b.index || a.offset - b.offset) > 0;
  const [start, end] = backward ? [b, a] : [a, b];
  const marks: Mark[] = [];
  let text = '', literal = '', previous: PrintedWord | undefined;
  for (let p = first; p <= end.page; p++) {
    const data = pages[p - first];
    const last = p === end.page ? end.index : data.words.length - 1;
    for (let i = p === first ? start.index : 0; i <= last; i++) {
      const word = data.words[i], value = word[0].normalize('NFKC');
      const from = p === first && i === start.index ? start.offset : 0;
      const to = p === end.page && i === last ? end.offset : value.length;
      if (to <= from) continue;
      const fragment = value.slice(from, to);
      literal += fragment;
      if (previous) {
        if (previous[5] && /\p{L}-$/u.test(text) && /^\p{Ll}/u.test(fragment)) text = text.slice(0, -1);
        else if (!/[\p{Script=Han}。！？，、]$/u.test(text) || !/^\p{Script=Han}/u.test(fragment)) text += previous[5] ? '\n' : ' ';
      }
      text += fragment;
      const left = edge(data, i, from);
      marks.push({ page: p, left: word[1] + left, top: word[2] - word[3] * .85,
        width: edge(data, i, to) - left, height: word[3] * 1.08 });
      previous = word;
    }
  }
  if (text) return { text, literal, marks, backward };
}

export function samePrintedText(source: string, span: PdfSpan) {
  const normalize = (value: string) => value.normalize('NFKC').replace(/\bLaTeX\b/gi, 'LATEX').replace(/\bTeX\b/gi, 'TEX').replace(/\s/g, '').replace(/’/g, "'");
  const a = normalize(source), b = normalize(span.text);
  return a === b || a + '-' === b || a === normalize(span.literal);
}

export function paintPdfSpan(host: HTMLElement, sheets: PdfSheet[], span: PdfSpan) {
  const layer = document.createElement('div');
  layer.className = 've-selection';
  layer.setAttribute('aria-hidden', 'true');
  layer.contentEditable = 'false';
  for (const { page, left, top, width, height } of span.marks) {
    const sheet = sheets[page];
    if (!sheet) return;
    const mark = document.createElement('span');
    mark.className = 've-highlight';
    mark.style.left = sheet.left + left * scale + 'px';
    mark.style.top = sheet.top + top * scale + 'px';
    mark.style.width = width * scale + 'px';
    mark.style.height = height * scale + 'px';
    layer.append(mark);
  }
  host.querySelector('.ve-selection')?.remove();
  host.append(layer);
  return layer;
}
