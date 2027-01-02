import type { PageLayout } from './mode-switch.tsx';
import type { PaperViewport } from './pdf-view.tsx';
import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { SourceFile, SourcePlace } from '../shared.ts';
import { editGraphic, resizeBox, resizeTable, type Handle, type ImageAction } from './visual-objects.ts';
import { findIncludegraphics } from './lasuit/includegraphics.ts';
import { LineIndex } from './lasuit/position.ts';
import { ObjectTools } from './visual-object-tools.tsx';
type BlockPlace = SourcePlace & { captionRect?: SourcePlace['rect']; nativeGrid?: boolean };
import { Icon } from './icons.tsx';
import { t } from './i18n.ts';
import { ColorMenu, WordColorPalette } from './color-picker.tsx';
import {
  embeddedGraphics, cellText, cellInputHtml, cellInputValue, parseFigureEnv, domToLatex, withColumnWidths, withRowHeights, escapeHtml, mathHtmlFor, mathLatexBody, migrateMovingHighlights, parseVisualDocument, visualDraft,
  mergeGridCells, splitGridCell, renderVisualDocument, serializeBlockElement, sourceWordOffset, type ParsedVisualDocument, type SourceText, type VisualBlock,
  type VisualFigure, type VisualTable, type TableAlignment, withTableAlignment, fillTableLine, pagedTable, shortTable,
} from './visual-latex.ts';
import { VisualHistory } from './visual-history.ts';
import { averageColumnWidths, columnDrag, selectedColumns, shiftColumnWidths } from './column-widths.ts';
import { additiveRowHeights, averageRowStruts } from './row-heights.ts';
import type { SourceLocateContext } from './source-locate.ts';
import { paintPdfSpan, pdfPoint, pdfSpan, samePrintedText, type PdfPoint, type PdfSheet, type PdfSpan, type WordPage } from './visual-pdf-selection.ts';
import { clearPrintedExtras, fontFamily, mapText, missingPrintedTail, paintPrintedSelection, printedBounds, printedFocusWasVisible, printedPoint, printedPassage, printedStatement, printedPrefix, removePreview, showTyping, uniquePrintedLine, type FormatState, type PrintedWord } from './visual-geometry.ts';
import 'katex/dist/katex.min.css';
import './visual-editor.css';

// A visual, page-like editor for a LaTeX manuscript. Text is edited directly
// in the rendered page, formatting is applied from the toolbar, and tables and
// figures can be changed without writing markup. On save the edited DOM is
// serialized to LaTeX and only the changed source files are written.

type Api = <T>(route: string, body?: unknown, signal?: AbortSignal) => Promise<T>;
const EMPTY_FORMAT: FormatState = { bold: false, italic: false, underline: false, font: '', size: '', color: '#000000', bg: '#ffffff' };
interface BorderState { top: boolean; bottom: boolean; left: boolean; right: boolean; innerH: boolean; innerV: boolean; style: string; width: string; color: string; booktabs: boolean }
const DEFAULT_BORDERS: BorderState = { top: true, bottom: true, left: false, right: false, innerH: true, innerV: false, style: 'solid', width: '1px', color: '#444444', booktabs: false };
interface TableUi {
  width: string; unit: 'cm' | 'mm' | 'pt' | '%'; adjustable: boolean; canAverage: boolean; total: string;
  partialText: boolean;
  align: '' | 'left' | 'center' | 'right'; valign: '' | 'top' | 'middle' | 'bottom';
}
const EMPTY_TABLE_UI: TableUi = { width: '', unit: 'cm', adjustable: false, canAverage: false, total: '', partialText: false, align: '', valign: '' };
interface PaintedText { bold: boolean; italic: boolean; underline: boolean; font: string; size: string; color?: string; bg?: string }
interface PaintedCell { bg?: string; color?: string; font?: string; size?: string; bold?: boolean; italic?: boolean; underline?: boolean; align?: TableUi['align']; valign?: TableUi['valign'] }
interface FigureUi { align: 'left' | 'center' | 'right'; marginTop: string; marginBottom: string; span: boolean; path: string }
const EMPTY_FIGURE_UI: FigureUi = { align: 'center', marginTop: '', marginBottom: '', span: false, path: '' };
interface PromptState { title: string; value: string; hint?: string; apply: (value: string) => void }

const uuid = () => crypto.randomUUID?.() || Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
const EDITABLE_SELECTOR = 'p.ve-paragraph, .ve-heading, .ve-list > li, .ve-statement, .ve-figure-caption, .ve-table-caption, .ve-table td';
const PRINTED_TEXT_SELECTOR = '.ve-paragraph, .ve-heading, .ve-list, .ve-statement, [data-printed-statement], [data-printed-caption]';
const PAGE_GAP = 18;
const POINT_TO_PX = 96 / 72;
// The visual page is CSS-scaled to fit the canvas; drag and measurement code
// converts screen pixels back to the unscaled page CSS pixels.
function elementScale(element: Element) {
  const page = element.closest<HTMLElement>('.ve-page');
  if (!page || page.dataset.layout !== 'pdf' || !page.offsetWidth) return 1;
  return page.getBoundingClientRect().width / page.offsetWidth || 1;
}
// Width expressions of the minipage/subfigure containers wrapping a graphic
// at offset `at`, outermost first.
function enclosingMinipageWidths(text: string, at: number) {
  const re = /\\(begin|end)\s*\{(minipage|subfigure|subtable)\}/g;
  const stack: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) {
    if (match.index >= at) break;
    if (match[1] === 'end') { stack.pop(); continue; }
    let i = re.lastIndex;
    const skip = () => { while (i < text.length && /\s/.test(text[i])) i++; };
    const group = (open: string, close: string) => {
      skip();
      if (text[i] !== open) return null;
      let depth = 1;
      const start = ++i;
      while (i < text.length && depth) {
        if (text[i] === open) depth++;
        else if (text[i] === close) depth--;
        i++;
      }
      return depth ? null : text.slice(start, i - 1);
    };
    if (match[2] === 'minipage') {
      for (let k = 0; k < 3; k++) { skip(); if (text[i] === '[') group('[', ']'); else break; }
    } else {
      skip(); if (text[i] === '[') group('[', ']');
    }
    stack.push(group('{', '}') || '');
  }
  return stack.filter(Boolean);
}
function widthSpecPoints(spec: string, parent: { line: number; column: number; text: number }) {
  const s = spec.trim();
  const relative = /^([\d.]+)?\s*\\(linewidth|columnwidth|textwidth|hsize)$/.exec(s);
  if (relative) {
    const factor = relative[1] ? parseFloat(relative[1]) : 1;
    const base = relative[2] === 'linewidth' || relative[2] === 'hsize' ? parent.line
      : relative[2] === 'columnwidth' ? parent.column : parent.text;
    return factor * base;
  }
  return absoluteLengthPoints(s);
}
function absoluteLengthPoints(s: string) {
  const absolute = /^([\d.]+)\s*(cm|mm|in|pt|bp)$/.exec(s);
  if (!absolute) return null;
  const value = parseFloat(absolute[1]);
  const unit = absolute[2];
  return unit === 'cm' ? value * 72 / 2.54 : unit === 'mm' ? value * 72 / 25.4 : unit === 'in' ? value * 72 : unit === 'pt' ? value * 72 / 72.27 : value;
}
const sizeOptions = ['8pt', '9pt', '10pt', '11pt', '12pt', '14pt', '16pt', '18pt', '20pt', '24pt'];

function closestEditable(node: Node | null): HTMLElement | null {
  const el = node instanceof Element ? node : node?.parentElement;
  return el?.closest<HTMLElement>(EDITABLE_SELECTOR) ?? null;
}
function blockOf(node: Node | null): HTMLElement | null {
  const el = node instanceof Element ? node : node?.parentElement;
  return el?.closest<HTMLElement>('.ve-block') ?? null;
}
function intersectRange(range: Range, container: HTMLElement): Range | null {
  if (!range.intersectsNode(container)) return null;
  const next = document.createRange();
  next.selectNodeContents(container);
  if (container.contains(range.startContainer) && next.compareBoundaryPoints(Range.START_TO_START, range) < 0)
    next.setStart(range.startContainer, range.startOffset);
  if (container.contains(range.endContainer) && next.compareBoundaryPoints(Range.END_TO_END, range) > 0)
    next.setEnd(range.endContainer, range.endOffset);
  return next.collapsed ? null : next;
}
function selectedEditableElements(host: HTMLElement, range: Range): { el: HTMLElement; range: Range }[] {
  const found: { el: HTMLElement; range: Range }[] = [];
  for (const el of Array.from(host.querySelectorAll<HTMLElement>(EDITABLE_SELECTOR))) {
    if (!host.contains(el)) continue;
    const inter = intersectRange(range, el);
    if (inter) found.push({ el, range: inter });
  }
  return found;
}
function wrapRange(range: Range, wrapper: HTMLElement) {
  const fragment = range.extractContents();
  wrapper.appendChild(fragment);
  range.insertNode(wrapper);
  return wrapper;
}
// An outer colour cannot override colours already inside a selection. Split
// only the boundary text and redistribute the old colour to the unselected
// portions. Keep the original formatting elements and opaque TeX objects.
function recolorText(root: HTMLElement, range: Range, color: string | null) {
  const layers = new Set(Array.from(root.querySelectorAll<HTMLElement>('span[data-color]'))
    .filter(span => range.intersectsNode(span) && !span.closest('[data-latex]')));
  if (root.dataset.color) layers.add(root);
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, node => {
    if (node.parentElement?.closest('[data-latex]')) return NodeFilter.FILTER_REJECT;
    return node instanceof Text || node instanceof HTMLElement && node.hasAttribute('data-latex')
      ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
  });
  const pieces: { node: Text | HTMLElement; color?: string; sourceColor?: string; selected: boolean }[] = [];
  // Snapshot the live range before moving nodes, including the remaining
  // parts of a coloured cell when only some characters return to Automatic.
  const nodes: (Text | HTMLElement)[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node instanceof Text || node instanceof HTMLElement) nodes.push(node);
  }
  for (const node of nodes) {
    const layer = node.parentElement?.closest<HTMLElement>('[data-color]');
    const old = layer && layers.has(layer) ? { color: layer.dataset.color, sourceColor: layer.dataset.sourceColor } : undefined;
    const start = node === range.startContainer ? range.startOffset : 0;
    const end = node === range.endContainer ? range.endOffset : node instanceof Text ? node.length : 1;
    if (end <= start || !range.intersectsNode(node)) {
      if (old && (!(node instanceof Text) || node.length)) pieces.push({ node, ...old, selected: false });
      continue;
    }
    const suffix = node instanceof Text && end < node.length ? node.splitText(end) : null;
    const middle = node instanceof Text && start ? node.splitText(start) : node;
    if (middle !== node && old) pieces.push({ node, ...old, selected: false });
    pieces.push({ node: middle, color: color || undefined, selected: true });
    if (suffix && old) pieces.push({ node: suffix, ...old, selected: false });
  }
  const selection = pieces.filter(piece => piece.selected);
  if (!selection.length) return;
  for (const layer of layers) {
    if (layer === root) { delete root.dataset.color; delete root.dataset.sourceColor; root.style.color = ''; }
    else layer.replaceWith(...layer.childNodes);
  }
  for (const { node, color, sourceColor } of pieces) {
    if (!color) continue;
    const previous = node.previousSibling;
    if (previous instanceof HTMLSpanElement && previous.dataset.color === color && previous.dataset.sourceColor === sourceColor) previous.append(node);
    else {
      const span = document.createElement('span');
      span.dataset.color = color;
      if (sourceColor) span.dataset.sourceColor = sourceColor;
      span.style.color = color;
      node.replaceWith(span);
      span.append(node);
    }
  }
  const first = selection[0].node, last = selection.at(-1)!.node;
  if (first instanceof Text) range.setStart(first, 0); else range.setStartBefore(first);
  if (last instanceof Text) range.setEnd(last, last.length); else range.setEndAfter(last);
  return range;
}
function selectNodeContents(node: Node) {
  const selection = window.getSelection();
  if (!selection) return null;
  const range = document.createRange();
  range.selectNodeContents(node);
  selection.removeAllRanges();
  selection.addRange(range);
  return range;
}
interface TableGridCell { cell: HTMLTableCellElement; row: number; col: number; rowSpan: number; colSpan: number }
function tableCellGrid(table: HTMLTableElement): TableGridCell[] {
  const result: TableGridCell[] = [];
  const occupied: boolean[][] = [];
  for (let r = 0; r < table.rows.length; r++) {
    let col = 0;
    for (const cell of Array.from(table.rows[r].cells)) {
      while (occupied[r]?.[col]) col++;
      const rowSpan = Math.max(1, cell.rowSpan || 1), colSpan = Math.max(1, cell.colSpan || 1);
      for (let rr = 0; rr < rowSpan; rr++) for (let cc = 0; cc < colSpan; cc++) {
        if (!occupied[r + rr]) occupied[r + rr] = [];
        occupied[r + rr][col + cc] = true;
      }
      result.push({ cell, row: r, col, rowSpan, colSpan });
      col += colSpan;
    }
  }
  return result;
}
function emptyTableCell() {
  const td = document.createElement('td');
  td.contentEditable = 'true';
  td.innerHTML = '<br>';
  return td;
}
function emptyTableRow(columns: number) {
  const row = document.createElement('tr');
  for (let i = 0; i < Math.max(1, columns); i++) row.appendChild(emptyTableCell());
  return row;
}
function tableColumnCount(table: HTMLTableElement) {
  return Math.max(1, ...tableCellGrid(table).map(entry => entry.col + entry.colSpan));
}
function cellsInTableRange(table: HTMLTableElement, anchor: HTMLTableCellElement, target: HTMLTableCellElement) {
  const grid = tableCellGrid(table);
  const a = grid.find(item => item.cell === anchor), b = grid.find(item => item.cell === target);
  if (!a || !b) return new Set<HTMLTableCellElement>([target]);
  const row0 = Math.min(a.row, b.row), row1 = Math.max(a.row + a.rowSpan - 1, b.row + b.rowSpan - 1);
  const col0 = Math.min(a.col, b.col), col1 = Math.max(a.col + a.colSpan - 1, b.col + b.colSpan - 1);
  return new Set(grid.filter(item => item.row <= row1 && item.row + item.rowSpan - 1 >= row0 && item.col <= col1 && item.col + item.colSpan - 1 >= col0).map(item => item.cell));
}
function gridColumns(table: HTMLTableElement) {
  return Array.from(table.querySelectorAll<HTMLTableColElement>('colgroup col'));
}
function tableOffset(block: HTMLElement, space: number) {
  return block.dataset.tableAlign === 'right' ? space : block.dataset.tableAlign === 'center' ? space / 2 : 0;
}
function tableLine(block: HTMLElement) {
  return {
    left: parseFloat(block.style.getPropertyValue('--ve-line-left')) || 0,
    width: parseFloat(block.style.getPropertyValue('--ve-line-width')) || parseFloat(block.style.width),
  };
}
function layoutTable(block: HTMLElement, { columnEdges: edges, nativeGrid }: BlockPlace, left: number) {
  const table = block.querySelector<HTMLTableElement>('table');
  if (!table) return;
  const cols = gridColumns(table);
  if (!edges || edges.length !== cols.length + 1) {
    delete table.dataset.measured;
    return;
  }
  table.dataset.measured = nativeGrid ? 'native' : 'true';
  block.style.setProperty('--ve-grid-left', `${edges[0] * POINT_TO_PX - left}px`);
  block.style.setProperty('--ve-grid-width', `${(edges.at(-1)! - edges[0]) * POINT_TO_PX}px`);
  cols.forEach((col, i) => {
    // Zoom and pane resizes may still be laying out the previous PDF.
    const width = Number(col.dataset.adjustedWidth) || edges[i + 1] - edges[i];
    col.style.width = `${width * POINT_TO_PX}px`;
  });
}
function columnWidths(table: HTMLTableElement) {
  if (table.dataset.measured !== 'true') return [];
  const widths = gridColumns(table).map(col => Number(col.dataset.adjustedWidth) || parseFloat(col.style.width) / POINT_TO_PX);
  // A column declared in the colspec but omitted by every row has no printed
  // cell and gets a zero width; keep the visible columns addressable.
  while (widths.length > 1 && !(widths[widths.length - 1]! > 0)) widths.pop();
  return widths.length > 1 && widths.every(width => width > 0) ? widths : [];
}
function widthInPoints(unit: TableUi['unit'], widths: number[]) {
  if (unit === '%') return widths.reduce((a, b) => a + b, 0) / 100;
  return unit === 'cm' ? 72 / 2.54 : unit === 'mm' ? 72 / 25.4 : 72 / 72.27;
}
function columnField(table: HTMLTableElement, cell: HTMLTableCellElement, unit: TableUi['unit']) {
  const widths = columnWidths(table);
  const entry = tableCellGrid(table).find(item => item.cell === cell);
  const total = widths.length ? (widths.reduce((a, b) => a + b, 0) * 2.54 / 72).toFixed(2) : '';
  const canAverage = !!entry && !!widths[entry.col] && !legacyResizebox(table);
  if (!canAverage || entry.colSpan !== 1) return { adjustable: false, canAverage, width: '', unit, total };
  const width = Number((widths[entry.col] / widthInPoints(unit, widths)).toFixed(3));
  return { adjustable: true, canAverage, width: String(width), unit, total };
}
function columnDivider(cell: HTMLTableCellElement, x: number): { table: HTMLTableElement; index: number; widths: number[]; edge?: 'left' | 'right' } | undefined {
  const table = cell.closest<HTMLTableElement>('table[data-measured="true"]');
  if (!table || legacyResizebox(table)) return;
  const rect = cell.getBoundingClientRect();
  const tolerance = Math.min(5, rect.width / 4);
  const right = Math.abs(rect.right - x) <= tolerance;
  if (!right && Math.abs(rect.left - x) > tolerance) return;
  const entry = tableCellGrid(table).find(item => item.cell === cell);
  if (!entry) return;
  const index = entry.col + (right ? entry.colSpan : 0) - 1;
  const widths = columnWidths(table);
  if (!widths.length) return;
  if (index < 0) {
    if (!right && entry.col === 0) return { table, index, widths, edge: 'left' as const };
    return;
  }
  if (index >= widths.length - 1) {
    if (right && index === widths.length - 1) return { table, index, widths, edge: 'right' as const };
    return;
  }
  return { table, index, widths };
}
function showDivider(table: HTMLTableElement, index: number, widths: number[]) {
  const before = widths.slice(0, index + 1).reduce((a, b) => a + b, 0);
  table.parentElement?.style.setProperty('--ve-divider-x', `${before * POINT_TO_PX}px`);
}
function showEdgeDivider(table: HTMLTableElement, edge: 'left' | 'right', widths: number[]) {
  const total = widths.reduce((a, b) => a + b, 0);
  table.parentElement?.style.setProperty('--ve-divider-x', `${(edge === 'left' ? 0 : total) * POINT_TO_PX}px`);
}
function rowDivider(cell: HTMLTableCellElement, y: number) {
  const table = cell.closest<HTMLTableElement>('table');
  if (!table || legacyResizebox(table)) return;
  const rect = cell.getBoundingClientRect();
  const tolerance = Math.min(5, rect.height / 4);
  if (Math.abs(rect.bottom - y) > tolerance) return;
  const entry = tableCellGrid(table).find(item => item.cell === cell);
  if (!entry) return;
  const boundary = Math.min(table.rows.length - 1, entry.row + entry.rowSpan - 1);
  if (boundary < 0) return;
  return { table, boundary };
}
function showRowDivider(table: HTMLTableElement, boundary: number) {
  const row = table.rows[boundary], frame = table.parentElement;
  if (!row || !frame) return;
  const r = row.getBoundingClientRect(), f = frame.getBoundingClientRect();
  frame.style.setProperty('--ve-row-divider-y', `${r.bottom - f.top}px`);
}
// Column widths are natural sizes; a legacy \resizebox scales them again.
// Outer handles remove that wrapper first, after which column resizing works.
function legacyResizebox(table: HTMLTableElement) {
  const block = table.closest<HTMLElement>('.ve-table-block');
  return !!(block && (block.dataset.fit || block.dataset.scale || block.dataset.tableHeight));
}
function ensureTableColGroup(table: HTMLTableElement, count: number) {
  let colgroup = table.querySelector('colgroup');
  if (!colgroup) { colgroup = document.createElement('colgroup'); table.prepend(colgroup); }
  while (colgroup.children.length < count) colgroup.append(document.createElement('col'));
  return colgroup;
}
const gapOr = (value: number, fallback: number) => value > 0 ? value : fallback;
function placeCaret(el: HTMLElement, atStart = true) {
  el.focus();
  const range = document.createRange();
  range.selectNodeContents(el);
  range.collapse(atStart);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}
function restoreSelection(saved: Range | null) {
  if (!saved) return;
  const selection = window.getSelection();
  if (!selection) return;
  selection.removeAllRanges();
  selection.addRange(saved.cloneRange());
}
function stripInlineFormatting(node: Node): DocumentFragment {
  const fragment = document.createDocumentFragment();
  const append = (source: Node) => {
    if (source.nodeType === Node.TEXT_NODE) { fragment.appendChild(document.createTextNode(source.textContent || '')); return; }
    if (source.nodeType !== Node.ELEMENT_NODE) return;
    const el = source as HTMLElement;
    if (el.dataset.latex !== undefined || el.classList.contains('ve-math-inline')) { fragment.appendChild(el.cloneNode(true)); return; }
    const tag = el.tagName.toLowerCase();
    if (['strong', 'b', 'em', 'i', 'u', 'span', 'font'].includes(tag)) {
      for (const child of Array.from(el.childNodes)) append(child);
      return;
    }
    fragment.appendChild(el.cloneNode(true));
  };
  for (const child of Array.from(node.childNodes)) append(child);
  return fragment;
}
function colorHex(value: string) {
  if (/^#[0-9a-f]{6}$/i.test(value)) return value.toUpperCase();
  if (/^#[0-9a-f]{3}$/i.test(value)) return ('#' + value.slice(1).split('').map(ch => ch + ch).join('')).toUpperCase();
  const rgb = /^rgba?\(([^)]+)\)$/i.exec(value);
  if (rgb) {
    const parts = rgb[1].split(',').slice(0, 3).map(part => Math.max(0, Math.min(255, Math.round(Number(part)))));
    if (parts.every(Number.isFinite)) return '#' + parts.map(part => part.toString(16).padStart(2, '0')).join('').toUpperCase();
  }
  return '#000000';
}
const attr = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function assetUrl(projectId: string, document: string, path: string) {
  return `/api/projects/${encodeURIComponent(projectId)}/manuscript/figure?path=${encodeURIComponent(path)}&doc=${encodeURIComponent(document)}`;
}
function figureMediaHtml(projectId: string, document: string, path: string) {
  const src = assetUrl(projectId, document, path);
  return /\.pdf$/i.test(path)
    ? `<object class="ve-figure-pdf-object" data="${attr(src)}" type="application/pdf" aria-label="${attr(path)}"><span class="ve-figure-missing">${escapeHtml(path)}</span></object>`
    : `<img class="ve-figure-img" src="${attr(src)}" alt="${attr(path)}" draggable="false"/>`;
}
function setupFigureMedia(root: HTMLElement) {
  for (const img of Array.from(root.querySelectorAll<HTMLImageElement>('.ve-figure-img'))) {
    if (img.dataset.mediaFallback) continue;
    img.dataset.mediaFallback = '1';
    img.addEventListener('error', () => {
      if (!img.isConnected) return;
      const object = document.createElement('object');
      object.className = 've-figure-pdf-object';
      object.type = 'application/pdf';
      object.data = img.currentSrc || img.src;
      object.setAttribute('aria-label', img.alt || '');
      object.innerHTML = `<span class="ve-figure-missing">${img.alt}</span>`;
      img.replaceWith(object);
    }, { once: true });
  }
}
// Crop a compiled page SVG to a normalized PDF rect, keeping the vector
// contents so LaTeX-drawn figures stay sharp at any width.
function cropPageSvg(svgText: string, rect: [number, number, number, number]) {
  const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
  const svg = doc.documentElement;
  if (!svg || svg.localName !== 'svg' || doc.querySelector('parsererror')) return null;
  let x = 0, y = 0, width = 0, height = 0;
  const viewBox = (svg.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
  if (viewBox.length === 4 && viewBox.every(Number.isFinite)) [x, y, width, height] = viewBox;
  else { width = parseFloat(svg.getAttribute('width') || ''); height = parseFloat(svg.getAttribute('height') || ''); }
  if (!(width > 0 && height > 0)) return null;
  const pad = 0.008;
  const left = x + Math.max(0, rect[0] - pad) * width;
  const top = y + Math.max(0, rect[1] - pad) * height;
  const right = x + Math.min(1, rect[2] + pad) * width;
  const bottom = y + Math.min(1, rect[3] + pad) * height;
  if (!(right > left && bottom > top)) return null;
  svg.setAttribute('viewBox', `${left} ${top} ${right - left} ${bottom - top}`);
  svg.setAttribute('width', `${right - left}`);
  svg.setAttribute('height', `${bottom - top}`);
  return new XMLSerializer().serializeToString(svg);
}
function figureAlignMargins(align: FigureUi['align']) {
  return align === 'left' ? { marginLeft: '0', marginRight: 'auto' } : align === 'right' ? { marginLeft: 'auto', marginRight: '0' } : { marginLeft: 'auto', marginRight: 'auto' };
}
function borderCssWidth(px: string) { return px; }
function readFormat(node: Node | null): FormatState {
  const el = node instanceof Element ? node : node?.parentElement;
  if (!el || !el.closest('.ve-block')) return EMPTY_FORMAT;
  const bold = Boolean(el.closest('strong,b,[data-bold=true]'));
  const italic = Boolean(el.closest('em,i,[data-italic=true]'));
  const underline = Boolean(el.closest('u,[data-underline=true]'));
  const fontEl = el.closest<HTMLElement>('[data-font]');
  const sizeEl = el.closest<HTMLElement>('[data-size]');
  const colorEl = el.closest<HTMLElement>('[data-color]');
  const bgEl = el.closest<HTMLElement>('[data-bg]');
  return {
    bold, italic, underline,
    font: fontEl?.dataset.font || '',
    size: sizeEl?.dataset.size || '',
    color: colorEl?.dataset.color ? colorHex(colorEl.dataset.color) : '#000000',
    bg: bgEl?.dataset.bg ? colorHex(bgEl.dataset.bg) : '#ffffff',
  };
}



// A row may contain two sheets of different heights. Search row bottoms,
// which stay ordered even when the right side is shorter than the left.
function firstVisibleSheet(sheets: NodeListOf<HTMLElement>, top: number, paired: boolean) {
  const step = paired ? 2 : 1;
  let lo = 0, hi = Math.ceil(sheets.length / step);
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const left = sheets[mid * step].getBoundingClientRect().bottom;
    const right = paired ? sheets[mid * step + 1]?.getBoundingClientRect().bottom : undefined;
    if (Math.max(left, right ?? left) <= top) lo = mid + 1;
    else hi = mid;
  }
  const index = lo * step;
  return paired && sheets[index + 1] && sheets[index].getBoundingClientRect().bottom <= top ? index + 1 : index;
}

export interface VisualEditorHandle {
  viewport(): PaperViewport | undefined;
  /** Reveal and select the block/word for a click in the docked TeX source. */
  revealSource(context: SourceLocateContext, place?: SourcePlace | null): void;
}

export function VisualEditor({ api, projectId, document: mainDocument, version, buildKey, building, pages, initialPage = 1, initialViewport, pageLayout, leaveGuard, controller, lead, tools, onSaved, onLocate, onSourcePreview, onReadingSource }: {
  api: Api; projectId: string; document: string; version?: string; buildKey?: string; building?: boolean;
  /** Page sizes (in PDF points) of the compiled build. */
  pages?: [number, number][] | null;
  initialPage?: number;
  initialViewport?: PaperViewport;
  pageLayout?: PageLayout;
  leaveGuard?: React.Ref<() => boolean>;
  controller?: React.Ref<VisualEditorHandle>;
  lead?: ReactNode; tools?: ReactNode;
  onSaved?: () => void;
  /** Shows the source file and lines for a page position without taking focus. */
  onLocate?: () => void;
  /** Shows the current source (including unsaved edits) in the docked source pane. */
  onSourcePreview?: (peek: { file: string; text: string; lines: [number, number]; word?: [number, number] }) => void;
  /** Reports the source passage at the top of the visible page while scrolling. */
  onReadingSource?: (source: { file: string; lines: [number, number] } | null) => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const arrowFrame = useRef<number | null>(null);
  const parsedRef = useRef<ParsedVisualDocument | null>(null);
  const blocksRef = useRef<VisualBlock[]>([]);
  const placementsRef = useRef<Map<string, BlockPlace>>(new Map());
  const textBoundsRef = useRef({ column: 0, full: 0 });
  const pageTextHeightRef = useRef(new Map<number, number>());
  const pagesRef = useRef<[number, number][]>(pages || []);
  const publishedRef = useRef({ key: buildKey, pages });
  publishedRef.current = { key: buildKey, pages };
  const savedTextRef = useRef(new Map<string, string>());
  const baselineRef = useRef(new Map<string, string>());
  const savedDraftRef = useRef<ParsedVisualDocument | null>(null);
  const [recoveryPrefs, setRecoveryPrefs] = useState({ enabled: true, intervalMinutes: 10, keepOnClose: true });
  const recoveryPrefsRef = useRef(recoveryPrefs); recoveryPrefsRef.current = recoveryPrefs;
  const recoveryBusyRef = useRef(false);
  const recoveryApiRef = useRef(api); recoveryApiRef.current = api;
  const recoveryProjectRef = useRef(projectId); recoveryProjectRef.current = projectId;
  const loadingRef = useRef(true);
  const savingRef = useRef(false);
  const historyRef = useRef<VisualHistory | null>(null);
  const historyEdit = useRef(0);
  const editRef = useRef(0);
  const [edit, setEdit] = useState(0);
  const composingRef = useRef(false);
  const [draftState, setDraftState] = useState<'idle' | 'pending' | 'ready' | 'failed'>('idle');
  const placementGenerationRef = useRef(0);
  const [layoutVersion, setLayoutVersion] = useState(0);
  const paired = Boolean(pageLayout?.paired);
  const paged = pageLayout?.continuous === false;
  const entryZoom = initialViewport && initialViewport.scale !== 'page-width'
    ? Math.round(100 * initialViewport.width * (initialViewport.paired ? 2 : 1) / initialViewport.available) : 100;
  const [zoom, setZoom] = useState(entryZoom);
  const entered = useRef(false);
  const previousZoom = useRef(entryZoom);
  const previousLayout = useRef({ paired, paged });
  const savedRangeRef = useRef<Range | null>(null);
  const buildKeyRef = useRef(buildKey);
  const lastBuildKeyRef = useRef(buildKey);
  const previewGenerationRef = useRef(0);
  const previewUrlsRef = useRef<string[]>([]);
  const sourcePreviewFrameRef = useRef<number | undefined>(undefined);
  const displayedSourceRef = useRef<ParsedVisualDocument | null>(null);
  const onSourcePreviewRef = useRef(onSourcePreview); onSourcePreviewRef.current = onSourcePreview;
  const onSavedRef = useRef(onSaved); onSavedRef.current = onSaved;
  const onReadingSourceRef = useRef(onReadingSource); onReadingSourceRef.current = onReadingSource;
  const onLocateRef = useRef(onLocate); onLocateRef.current = onLocate;
  const lastLocateRef = useRef<{ key: string; text: string } | null>(null);
  const locateTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const activeTableRef = useRef<HTMLTableElement | null>(null);
  const activeFigureRef = useRef<HTMLElement | null>(null);
  const activeCellRef = useRef<HTMLTableCellElement | null>(null);
  const selectedCellsRef = useRef<Set<HTMLTableCellElement>>(new Set());
  const cellAnchorRef = useRef<HTMLTableCellElement | null>(null);
  const rangeDragRef = useRef<{ table: HTMLTableElement; anchor: HTMLTableCellElement; started: boolean } | null>(null);
  const suppressClickRef = useRef(false);
  const dividerHover = useRef<HTMLTableCellElement | null>(null);
  const cancelColumnDrag = useRef<(() => void) | null>(null);
  const cancelRowDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => { cancelColumnDrag.current?.(); cancelRowDrag.current?.(); }, []);
  const replaceInputRef = useRef<HTMLInputElement>(null);
  const [loading, setLoading] = useState(true);
  loadingRef.current = loading;
  const [loadError, setLoadError] = useState('');
  const [dirty, setDirty] = useState(false);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  const [saving, setSaving] = useState(false);
  savingRef.current = saving;
  const [message, setMessage] = useState('');
  const [docVersion, setDocVersion] = useState(0);
  const [twoColumn, setTwoColumn] = useState(false);
  const [format, setFormat] = useState<FormatState>(EMPTY_FORMAT);
  const [tableActive, setTableActive] = useState(false);
  const [tablePanel, setTablePanel] = useState<'columns' | 'shading' | 'borders' | null>(null);
  const [editingCell, setEditingCell] = useState<{ cell: HTMLTableCellElement; value: string; original: string } | null>(null);
  const [rowHeight, setRowHeight] = useState('');
  const cancelObjectDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => cancelObjectDrag.current?.(), []);
  const [tableSpan, setTableSpan] = useState(false);
  const [tableUi, setTableUi] = useState<TableUi>(EMPTY_TABLE_UI);
  const formatCells = tableActive && !tableUi.partialText;
  const [borders, setBorders] = useState<BorderState>(DEFAULT_BORDERS);
  const [figureActive, setFigureActive] = useState(false);
  const [figurePreviewMode, setFigurePreviewMode] = useState(false);
  const [figureUi, setFigureUi] = useState<FigureUi>(EMPTY_FIGURE_UI);
  const [widthRatio, setWidthRatio] = useState('');
  const [prompt, setPrompt] = useState<PromptState | null>(null);
  const [headingLevel, setHeadingLevel] = useState('section');
  const [painter, setPainter] = useState<{ mode: 'text' | 'cell'; text?: PaintedText; cell?: PaintedCell } | null>(null);
  const painterRef = useRef(painter); painterRef.current = painter;

  const canLeave = () => !saving && (!dirty || window.confirm(t('Discard changes in {name}?', { name: mainDocument })));
  useImperativeHandle(leaveGuard, () => canLeave);
  function clearSourceWordMarks() {
    hostRef.current?.querySelectorAll('.ve-locate-word').forEach(mark => mark.remove());
  }
  function markSourceWord(range: Range, block: HTMLElement) {
    const host = hostRef.current;
    if (!host) return;
    clearSourceWordMarks();
    const hostRect = host.getBoundingClientRect();
    const scale = elementScale(block) || 1;
    for (const rect of Array.from(range.getClientRects())) {
      if (rect.width < 1 || rect.height < 1) continue;
      const mark = document.createElement('span');
      mark.className = 've-locate-word';
      mark.contentEditable = 'false';
      mark.style.cssText = `left:${(rect.left - hostRect.left) / scale}px;top:${(rect.top - hostRect.top) / scale}px;width:${rect.width / scale}px;height:${rect.height / scale}px`;
      host.appendChild(mark);
    }
    window.setTimeout(() => {
      if (host.isConnected) clearSourceWordMarks();
    }, 2200);
  }
  function selectSourceWord(block: HTMLElement, word: string) {
    const root = block.matches(EDITABLE_SELECTOR) ? block : block.querySelector<HTMLElement>(EDITABLE_SELECTOR) ?? block;
    if (root.isContentEditable) root.focus({ preventScroll: true });
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const needle = word.toLocaleLowerCase();
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const text = node.textContent || '';
      const index = text.toLocaleLowerCase().indexOf(needle);
      if (index < 0) continue;
      const range = document.createRange();
      range.setStart(node, index);
      range.setEnd(node, index + word.length);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      savedRangeRef.current = range.cloneRange();
      markSourceWord(range, block);
      return true;
    }
    return false;
  }
  function revealSource(context: SourceLocateContext) {
    const host = hostRef.current, parsed = parsedRef.current;
    if (!host || !parsed) return;
    clearSourceWordMarks();
    const state = parsed.files[context.file];
    let blockEl: HTMLElement | null = null;
    if (state) {
      const lineAt = (offset: number) => (state.text.slice(0, offset).match(/\n/g) || []).length;
      const hit = blocksRef.current
        .filter(block => block.file === context.file && block.start >= 0)
        .map(block => ({
          block,
          start: lineAt(block.start),
          end: Math.max(lineAt(block.start), lineAt(Math.max(block.start, block.end - 1))),
        }))
        .filter(item => context.line >= item.start && context.line <= item.end)
        .sort((a, b) => (a.end - a.start) - (b.end - b.start))[0]?.block;
      if (hit) blockEl = Array.from(host.querySelectorAll<HTMLElement>(':scope > .ve-block')).find(el => el.dataset.blockId === hit.id) ?? null;
    }
    if (!blockEl) return;
    for (const previous of Array.from(host.querySelectorAll<HTMLElement>('.ve-locate'))) previous.classList.remove('ve-locate');
    blockEl.classList.add('ve-locate');
    window.setTimeout(() => blockEl?.classList.remove('ve-locate'), 2200);
    blockEl.scrollIntoView({ block: 'center', inline: 'nearest' });
    const kind = blockEl.dataset.kind;
    if (kind === 'figure' || kind === 'figure-preview') {
      const caption = blockEl.querySelector<HTMLElement>('.ve-figure-caption');
      if (kind === 'figure' && context.kind === 'word' && context.word && caption && selectSourceWord(caption, context.word)) {
        activateBlock(blockEl);
        return;
      }
      selectFigure(blockEl);
      return;
    }
    if (kind === 'table') {
      const table = blockEl.querySelector<HTMLTableElement>('table');
      if (context.kind === 'word' && context.word) {
        const caption = blockEl.querySelector<HTMLElement>('.ve-table-caption');
        if (caption && selectSourceWord(caption, context.word)) {
          activateBlock(blockEl);
          return;
        }
        const cell = Array.from(table?.querySelectorAll<HTMLTableCellElement>('td') ?? [])
          .find(item => (item.textContent || '').toLocaleLowerCase().includes(context.word!.toLocaleLowerCase()));
        if (cell) {
          focusCell(cell);
          selectSourceWord(cell, context.word);
          blockEl.scrollIntoView({ block: 'center', inline: 'nearest' });
          return;
        }
      }
      const cell = table?.querySelector<HTMLTableCellElement>('td');
      if (table && cell) {
        focusCell(cell);
        selectCells('table');
        blockEl.scrollIntoView({ block: 'center', inline: 'nearest' });
      } else activateBlock(blockEl);
      return;
    }
    activateBlock(blockEl);
    if (context.kind === 'word' && context.word) selectSourceWord(blockEl, context.word);
  }
  useImperativeHandle(controller, () => ({ revealSource, viewport() {
    const canvas = canvasRef.current, host = hostRef.current;
    if (!canvas || !host || !entered.current || !initialViewport || buildKeyRef.current !== buildKey) return;
    const frame = canvas.getBoundingClientRect();
    const sheets = host.querySelectorAll<HTMLElement>(':scope > .ve-pdf-page');
    const lo = firstVisibleSheet(sheets, frame.top, paired);
    const rect = sheets[lo]?.getBoundingClientRect(), size = pagesRef.current[lo];
    if (!rect || !size) return;
    return { ...initialViewport, paired, page: lo + 1, width: rect.width, height: rect.height, available: canvas.clientWidth,
      left: rect.left - frame.left, top: rect.top - frame.top,
      scale: zoom === entryZoom && paired === initialViewport.paired ? initialViewport.scale : zoom === 100 ? 'page-width' : String(rect.width / (size[0] * POINT_TO_PX)) };
  } }));
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  function markDirty() {
    placementGenerationRef.current++;
    setEdit(++editRef.current);
    setDirty(true);
    setMessage('');
    setDraftState('pending');
  }
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host || !dirty || !edit || edit === historyEdit.current || composingRef.current) return;
    historyRef.current?.record(host);
  }, [edit, dirty]);

  function stepHistory(forward: boolean) {
    const host = hostRef.current;
    if (!host || composingRef.current || !historyRef.current?.step(host, forward)) return;
    const target = host.querySelector<HTMLElement>('.ve-active');
    clearCellSelection();
    clearFigureSelection();
    for (const el of host.querySelectorAll('.ve-selected')) el.classList.remove('ve-selected');
    setTwoColumn(host.dataset.twoColumn === 'true');
    savedRangeRef.current = null;
    window.getSelection()?.removeAllRanges();
    host.focus({ preventScroll: true });
    if (target?.matches('.ve-figure')) selectFigure(target);
    else if (target?.matches(EDITABLE_SELECTOR)) placeCaret(target, false);
    else if (target?.matches('.ve-table-block')) {
      const cell = target.querySelector<HTMLTableCellElement>('td');
      if (cell) focusCell(cell);
    }
    void hydrateFigurePreviews(host);
    applyPdfLayout();
    historyEdit.current = editRef.current + 1;
    markDirty();
  }

  const refreshFormat = () => {
    const selection = window.getSelection();
    if (!selection?.rangeCount) { setFormat(EMPTY_FORMAT); return; }
    setFormat(readFormat(selection.anchorNode));
  };
  function activateBlock(target: Element | null) {
    const host = hostRef.current;
    const block = target?.closest<HTMLElement>('.ve-block');
    if (!host || !block || block.parentElement !== host) return;
    for (const child of host.querySelectorAll(':scope > .ve-block.ve-active')) {
      if (child !== block) child.classList.remove('ve-active');
    }
    if (!block.classList.contains('ve-active')) block.classList.add('ve-active');
  }
  function clearActiveBlocks() {
    const host = hostRef.current;
    if (!host) return;
    for (const child of host.querySelectorAll(':scope > .ve-block.ve-active')) child.classList.remove('ve-active');
  }
  function countSourceLines(text: string, offset: number) {
    return (text.slice(0, Math.max(0, offset)).match(/\n/g) || []).length;
  }
  const imageDimsRef = useRef(new Map<string, { w: number; h: number } | null>());
  const copyRef = useRef<HTMLDivElement>(null);
  const pdfSheets = useRef<PdfSheet[]>([]);
  const selectionVersion = useRef(0);
  const pageObserver = useRef<IntersectionObserver | null>(null);
  useEffect(() => () => pageObserver.current?.disconnect(), []);
  const pdfWordsCacheRef = useRef(new Map<string, Promise<WordPage | null>>());
  function pageWords(key: string, page: number) {
    const cacheKey = `${key}:${page}`;
    let pending = pdfWordsCacheRef.current.get(cacheKey);
    if (!pending) {
      pending = api<WordPage>(`/projects/${encodeURIComponent(projectId)}/manuscript/words?key=${encodeURIComponent(key)}&page=${page}&stops=1`).catch(() => null);
      pdfWordsCacheRef.current.set(cacheKey, pending);
      if (pdfWordsCacheRef.current.size > 24) pdfWordsCacheRef.current.delete(pdfWordsCacheRef.current.keys().next().value!);
    }
    return pending;
  }
  function positionFragments(block: HTMLElement, boxes: number[][]) {
    const x = Math.min(...boxes.map(b => b[0])), y = Math.min(...boxes.map(b => b[1]));
    block.style.left = x + 'px';
    block.style.top = y + 'px';
    block.style.width = (Math.max(...boxes.map(b => b[2])) - x) + 'px';
    block.style.height = (Math.max(...boxes.map(b => b[3])) - y) + 'px';
    // A single editable node retains its selection across columns.
    // Separate closed subpaths keep the gap between columns/pages from
    // receiving clicks, unlike one self-intersecting polygon.
    const paths = boxes.map(([l, t, r, b]) => `M ${l - x} ${t - y} H ${r - x} V ${b - y} H ${l - x} Z`).join(' ');
    block.style.clipPath = `path('${paths}')`;
  }
  // Match the editable overlay's text metrics to the words printed on the
  // compiled page, so editing in place matches the final PDF's size and leading.
  async function applyPdfTypography(host: HTMLElement) {
    const key = buildKeyRef.current, pageSizes = pagesRef.current;
    if (!key || !pageSizes.length) return;
    const sheets = host.querySelectorAll<HTMLElement>(':scope > .ve-pdf-page');
    const fragmentBoxes = (parts: NonNullable<SourcePlace['fragments']>) =>
      parts.map(({ page, rect: [l, t, r, b] }) => {
        const style = sheets[page].style, x = parseFloat(style.left), y = parseFloat(style.top);
        const width = parseFloat(style.width), height = parseFloat(style.height);
        return [x + l * width, y + t * height, x + r * width, y + b * height];
      });
    const blocks = Array.from(host.children).filter((child): child is HTMLElement => child instanceof HTMLElement && child.classList.contains('ve-block') && child.dataset.placed === 'true' && child.matches('.ve-paragraph, .ve-heading, .ve-list, .ve-statement, .ve-table-block, .ve-figure, .ve-raw'));
    const median = (values: number[]) => {
      if (!values.length) return 0;
      const sorted = [...values].sort((a, b) => a - b), mid = Math.floor(sorted.length / 2);
      return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    };
    for (const block of blocks) {
      const place = placementsRef.current.get(block.dataset.blockId || '');
      if (!place) continue;
      const pageSize = pageSizes[place.page];
      if (!pageSize) continue;
      const words: PrintedWord[] = [];
      const caption = block.querySelector<HTMLElement>('.ve-table-caption, .ve-figure-caption');
      const raw = block.matches('.ve-raw');
      const statement = block.matches('.ve-statement');
      const split = place.fragments && block.matches('.ve-paragraph');
      if (raw || caption || split || statement) {
        const node = caption ?? block;
        let matched = false;
        const candidates = split && place.fragments ? new Set(place.fragments.map(f => f.page)) : [place.page];
        for (const page of candidates) {
          const data = await pageWords(key, page);
          if (key !== buildKeyRef.current) return;
          if (!data || !sheets[page] || !block.isConnected || block.classList.contains('ve-modified')) continue;
          const [w, h] = pageSizes[page];
          const captionKind = block.matches('.ve-figure') ? 'figure' : 'table';
          const match = statement
            ? printedStatement(block.dataset.statementLatex || '', data.words, place.rect.map((v, i) => v * (i % 2 ? h : w)))
            : raw
              ? printedStatement(block.dataset.latex || '', data.words, place.rect.map((v, i) => v * (i % 2 ? h : w)))
              : printedPassage(node.textContent || '', data.words, caption ? captionKind : undefined);
          if (!match) continue;
          const all = data.words.slice(match.first, match.end);
          const left = Math.min(...all.map(w => w[1])), right = Math.max(...all.map(w => w[1] + w[4]));
          const top = Math.min(...all.map(w => w[2] - w[3])), bottom = Math.max(...all.map(w => w[2] + w[3] * .25));
          // Keep genuine column breaks clipped to their individual fragments.
          if (split && all.some((w, i) => i && all[i - 1][5] && w[2] < all[i - 1][2])) continue;
          if (statement) {
            const labelWord = data.words[match.start]?.[0] || '';
            const nextWord = data.words[match.start + 1]?.[0] || '';
            const prefixCount = /[.:]$/.test(labelWord) ? 1
              : /^\d+(?:\.\d+)*[.:]?$/.test(nextWord) ? 2 : 1;
            const bodyStart = Math.min(match.end, match.start + prefixCount);
            if (bodyStart >= match.end) continue;
            const bodyWords = data.words.slice(bodyStart, match.end);
            const bodyLeft = Math.min(...bodyWords.map(w => w[1]));
            const x = parseFloat(sheets[page].style.left) + left * POINT_TO_PX;
            const y = parseFloat(sheets[page].style.top) + top * POINT_TO_PX;
            block.style.left = x + 'px';
            block.style.top = y + 'px';
            block.style.width = ((right - left) * POINT_TO_PX + 1) + 'px';
            block.style.height = ((bottom - top) * POINT_TO_PX) + 'px';
            block.dataset.printedPrefix = data.words.slice(match.start, bodyStart).map(w => w[0]).join(' ') + ' ';
            block.dataset.page = String(page);
            const bodyRuns = bodyWords.map(([v, bx, by, size, width, eol], i): PrintedWord =>
              [v, bx, by, size, width, eol, data.stops?.[bodyStart + i]]);
            mapText(block, bodyRuns, readFormat);
            words.push(...bodyRuns);
            matched = true;
            break;
          }
          const runs = data.words.slice(match.start, match.end).map(([v, x, y, size, width, eol], i): PrintedWord =>
            [v, x, y, size, width, eol, data.stops?.[match.start + i]]);
          if (raw) {
            const printed = runs.map(([word, , , , , eol], i) => {
              if (!eol || !word.endsWith('-') || i + 1 === runs.length) return word + ' ';
              return node.dataset.latex?.includes(word) ? word : word.slice(0, -1);
            }).join('').trim();
            if (!node.hasAttribute('data-printed-statement') || node.textContent !== printed) {
              // A locked child preserves the original LaTeX. Its outer edges
              // belong to the same selection context as adjacent paragraphs.
              const body = document.createElement('span');
              body.contentEditable = 'false';
              body.textContent = printed;
              node.replaceChildren(body);
              node.removeAttribute('contenteditable');
            }
            node.dataset.printedStatement = 'true';
          }
          node.dataset.page = String(page);
          const x = parseFloat(sheets[page].style.left) + left * POINT_TO_PX;
          const y = parseFloat(sheets[page].style.top) + top * POINT_TO_PX;
          if (caption) {
            caption.dataset.printedCaption = 'true';
            caption.style.setProperty('--ve-print-left', (x - parseFloat(block.style.left)) + 'px');
            caption.style.setProperty('--ve-print-top', (y - parseFloat(block.style.top)) + 'px');
            caption.style.setProperty('--ve-print-width', (right - left) * POINT_TO_PX + 'px');
            caption.style.setProperty('--ve-print-height', (bottom - top) * POINT_TO_PX + 'px');
          } else {
            block.style.clipPath = '';
            block.style.left = x + 'px';
            block.style.top = y + 'px';
            block.style.width = ((right - left) * POINT_TO_PX + 1) + 'px';
            block.style.height = (bottom - top) * POINT_TO_PX + 'px';
          }
          mapText(node, runs, readFormat);
          matched = true;
          if (!caption) words.push(...runs);
          break;
        }
        if (!matched && !block.classList.contains('ve-modified')) clearPrintedExtras(block);
      }
      if (raw || block.matches('.ve-figure')) continue;
      const recovered = words.length > 0;
      const fragments = place.fragments ?? [place];
      for (const fragment of recovered ? [] : fragments) {
        const { page, rect: [x0, y0, x1, y1] } = fragment;
        const data = await pageWords(key, page);
        if (key !== buildKeyRef.current) return;
        if (!data || !pageSizes[page] || !sheets[page] || !sheets[place.page]) continue;
        const [w, h] = pageSizes[page];
        // Preserve column order. Positions across a page break are relative
        // to the same origin as the caret and the pointer coordinates.
        const dx = (sheets[page].offsetLeft - sheets[place.page].offsetLeft) / POINT_TO_PX;
        const dy = (sheets[page].offsetTop - sheets[place.page].offsetTop) / POINT_TO_PX;
        let after = 0;
        for (const [index, [value, x, y, size, width, eol]] of data.words.entries()) {
          if (width > 0 && x + width >= x0 * w - 2 && x <= x1 * w + 2 && y >= y0 * h - 2 && y <= y1 * h + 2) {
            words.push([value, x + dx, y + dy, size, width, eol, data.stops?.[index]]);
            after = index + 1;
          }
        }
        const next = data.words[after], last = data.words[after - 1];
        if (fragment !== fragments.at(-1) || !next || !last || !block.isConnected ||
            block.dataset.page !== String(place.page) || !block.matches('.ve-paragraph:not(.ve-modified)')) continue;
        const across = next[1] >= x1 * w && next[2] <= last[2];
        if (!across && (next[1] < x0 * w - 2 || next[2] <= y1 * h + 2)) continue;
        const count = missingPrintedTail(block.textContent || '', words, data.words, after);
        if (!count) continue;
        const tail = data.words.slice(after, after + count);
        const left = across ? next[1] : x0 * w, right = across ? left + (x1 - x0) * w : x1 * w;
        if (tail.some(([, x, y, , width], i) => x < left - 2 || x + width > right + 2 ||
            (i && tail[i - 1][5] && (y <= tail[i - 1][2] || y - tail[i - 1][2] > tail[i - 1][3] * 2)))) continue;
        for (const [i, [value, x, y, size, width, eol]] of tail.entries())
          words.push([value, x + dx, y + dy, size, width, eol, data.stops?.[after + i]]);
        const bottom = tail.at(-1)!;
        const end = (bottom[2] + bottom[3] * .25) / h;
        // Extend only the affected column. Keep the original source placement
        // intact for positioning other objects and subsequent layout passes.
        const parts = fragments.slice();
        if (across) parts.push({ page, rect: [left / w, (next[2] - next[3]) / h, Math.min(1, right / w), end] });
        else parts[parts.length - 1] = { page, rect: [x0, y0, x1, end] };
        if (parts.length === 1) block.style.height = (end - y0) * h * POINT_TO_PX + 'px';
        else positionFragments(block, fragmentBoxes(parts));
      }
      if (!recovered && place.page < fragments[0].page && block.matches('.ve-paragraph:not(.ve-modified)')) {
        const data = await pageWords(key, place.page);
        if (key !== buildKeyRef.current) return;
        if (!data || !block.isConnected || block.classList.contains('ve-modified')) continue;
        const gaps: { start: number; end: number }[] = [];
        for (const inline of block.querySelectorAll<HTMLElement>('[contenteditable=false]')) {
          if (inline.closest('.ve-raw') || !inline.textContent) continue;
          const before = document.createRange(), after = document.createRange();
          before.selectNodeContents(block); before.setEndBefore(inline);
          after.selectNodeContents(block); after.setEndAfter(inline);
          const start = before.toString().length, end = after.toString().length;
          if (end > start) gaps.push({ start, end });
        }
        const indices = printedPrefix(block.textContent || '', data.words, words, gaps);
        if (indices) {
          const prefix = indices.map((i): PrintedWord => {
            const [value, x, y, size, width, eol] = data.words[i];
            return [value, x, y, size, width, eol, data.stops?.[i]];
          });
          words.unshift(...prefix);
          const boxes = fragmentBoxes(fragments);
          const origin = sheets[place.page].style;
          let left = Infinity, right = -Infinity;
          for (const [, x, y, size, width, eol] of prefix) {
            left = Math.min(left, x);
            right = Math.max(right, x + width);
            if (!eol) continue;
            const l = parseFloat(origin.left), t = parseFloat(origin.top);
            boxes.push([l + left * POINT_TO_PX, t + (y - size) * POINT_TO_PX,
              l + right * POINT_TO_PX, t + (y + size * .25) * POINT_TO_PX]);
            left = Infinity;
            right = -Infinity;
          }
          positionFragments(block, boxes);
        }
      }
      if (!recovered && block.dataset.page !== String(place.page)) continue;
      if (!block.isConnected || block.classList.contains('ve-modified')) continue;
      if (!recovered && block.matches(PRINTED_TEXT_SELECTOR) && !mapText(block, words, readFormat) && !place.fragments && !block.matches('.ve-list')) {
        const data = await pageWords(key, place.page);
        if (key !== buildKeyRef.current) return;
        if (!data || !block.isConnected || block.classList.contains('ve-modified')) continue;
        const line = uniquePrintedLine(block.textContent || '', data.words);
        if (!line) continue;
        words.length = 0;
        for (const i of line) {
          const [value, x, y, size, width, eol] = data.words[i];
          words.push([value, x, y, size, width, eol, data.stops?.[i]]);
        }
        const top = Math.min(...words.map(w => w[2] - w[3]));
        const bottom = Math.max(...words.map(w => w[2] + w[3] * .25));
        block.style.top = sheets[place.page].offsetTop + top * POINT_TO_PX + 'px';
        block.style.height = (bottom - top) * POINT_TO_PX + 'px';
        mapText(block, words, readFormat);
      }
      if (!words.length) continue;
      // A point-sized SyncTeX box can intersect a single wide CJK run
      // while leaving most of its characters outside the clickable area.
      if (!place.fragments && block.matches('.ve-paragraph') && words.length === 1 &&
          words[0][4] * POINT_TO_PX > parseFloat(block.style.width) &&
          words[0][0].normalize('NFKC') === block.textContent?.trim().normalize('NFKC')) {
        block.style.left = parseFloat(sheets[place.page].style.left) + words[0][1] * POINT_TO_PX + 'px';
        block.style.width = words[0][4] * POINT_TO_PX + 'px';
      }
      const size = median(words.map(word => word[3]));
      if (!(size > 0)) continue;
      const baselines = Array.from(new Set(words.map(word => Math.round(word[2] * 2) / 2))).sort((a, b) => a - b);
      const gaps = baselines.slice(1).map((value, index) => value - baselines[index]).filter(gap => gap >= size * 0.6 && gap <= size * 3);
      const leading = gapOr(median(gaps), size * 1.2);
      block.style.setProperty('--ve-pdf-size', `${Math.round(size * POINT_TO_PX * 100) / 100}px`);
      block.style.setProperty('--ve-pdf-line', `${Math.round(leading * POINT_TO_PX * 100) / 100}px`);
      if (!place.fragments && block.matches('.ve-paragraph')) {
        const bounds = printedBounds(block);
        const sheet = sheets[place.page];
        if (bounds && sheet && !block.classList.contains('ve-modified')) {
          const left = parseFloat(sheet.style.left) + bounds[0] * POINT_TO_PX;
          const top = parseFloat(sheet.style.top) + bounds[1] * POINT_TO_PX;
          block.style.left = left + 'px';
          block.style.top = top + 'px';
          block.style.width = Math.max(24, (bounds[2] - bounds[0]) * POINT_TO_PX + 1) + 'px';
          block.style.height = Math.max(12, (bounds[3] - bounds[1]) * POINT_TO_PX) + 'px';
        }
      }
      if (block.matches('.ve-table-block')) {
        alignTableRows(block, words, place.rect[1] * pageSize[1], place.rowEdges);
      }
    }
    paintSelection(host);
  }
  function tableColumnPadding() {
    // Account for papers overriding the default 6pt padding. Use the larger
    // setting while switching between groups in the manuscript.
    let padding = 6;
    for (const file of Object.values(parsedRef.current?.files || {})) {
      for (const match of file.text.matchAll(/\\tabcolsep\s*\}?\s*=?\s*\{?\s*([\d.]+)\s*(pt|bp|in|cm|mm)\b/g)) {
        const unit = match[2];
        const size = Number(match[1]) * (unit === 'in' ? 72 : unit === 'bp' ? 1 : unit === 'cm' ? 72 / 2.54 : unit === 'mm' ? 72 / 25.4 : 72 / 72.27);
        if (Number.isFinite(size)) padding = Math.max(padding, size);
      }
    }
    return padding;
  }
  // Columns may be narrower than their text; cell content wraps via p{}
  // columns and overflow-wrap. Only keep enough room for padding and a glyph.
  function minimumColumnWidths(table: HTMLTableElement) {
    const count = gridColumns(table).length;
    const base = Math.max(8, 2 * tableColumnPadding() + 4);
    return Array.from({ length: count }, () => base);
  }
  // Largest width and height the block's LaTeX container allows: a minipage,
  // subfigure or two-column cell limits it to that column, while a starred
  // float or a block without columns may use the full page text width.
  function containerLimits(block: HTMLElement) {
    const id = block.dataset.blockId || '';
    const place = placementsRef.current.get(id);
    const page = place?.page ?? 0;
    const pageSize = pagesRef.current[page] ?? pagesRef.current[0];
    const bounds = textBoundsRef.current;
    const column = bounds.column > 0 ? bounds.column : pageSize ? pageSize[0] * 0.76 : Infinity;
    const full = bounds.full > 0 ? bounds.full : column;
    const base = blocksRef.current.find(item => item.id === id);
    const span = block.dataset.span !== undefined
      ? block.dataset.span === 'true'
      : block.dataset.outer === 'table*' || Boolean(base?.figure?.span) || Boolean(base?.table?.span);
    let width = span ? full : column;
    // The tabular's SyncTeX line is the actual local column. A paragraph
    // estimate can be a single word, a spanning abstract or a different column.
    if (place?.tableLine && span === Boolean(base?.table?.span)) {
      width = place.tableLine[1] - place.tableLine[0];
    } else if (place?.columnEdges && pageSize && span === Boolean(base?.table?.span)) {
      const line = (place.rect[2] - place.rect[0]) * pageSize[0];
      const grid = place.columnEdges.at(-1)! - place.columnEdges[0];
      if (line >= grid - 0.02 && line > 0 && (line > grid + 0.02 || line >= width - 1)) width = line;
    }
    if (base) {
      // Prefer the enclosing file text so a minipage/subfigure around the
      // whole figure or table block still limits its width.
      const source = parsedRef.current?.files[base.file]?.text;
      const graphic = base.kind === 'figure' ? findIncludegraphics(base.latex)[0] : null;
      const text = source ?? base.latex, at = source ? base.start : graphic?.start ?? 0;
      let parent = { line: width, column, text: full };
      for (const spec of place?.tableLine ? [] : enclosingMinipageWidths(text, at)) {
        const next = widthSpecPoints(spec, parent);
        if (next && next > 0) {
          parent = { ...parent, line: Math.min(parent.line, next) };
          width = parent.line;
        }
      }
    }
    const pageHeight = pageTextHeightRef.current.get(page) ?? (pageSize ? pageSize[1] * 0.85 : Infinity);
    return {
      width: pageSize ? Math.min(width, pageSize[0]) : width,
      height: pageSize ? Math.min(pageHeight, pageSize[1]) : pageHeight,
    };
  }
  function fitResize(next: ReturnType<typeof resizeBox>, size: { width: number; height: number }, handle: Handle | undefined, limits: { width: number; height: number }) {
    if (!(limits.width > 0) || !(limits.height > 0)) return next;
    let width = Math.min(next.width, limits.width);
    let height = Math.min(next.height, limits.height);
    if (!next.free) {
      const ratio = Math.min(1, limits.width / next.width, limits.height / next.height);
      width = next.width * ratio;
      height = next.height * ratio;
    }
    return {
      ...next, width, height,
      x: handle?.includes('w') ? size.width - width : next.x,
      y: handle?.includes('n') ? size.height - height : next.y,
    };
  }
  function alignTableRows(block: HTMLElement, words: PrintedWord[], top: number, edges?: number[]) {
    // TeX row struts extend above the baseline. Use printed baselines to
    // position the actual cell hit areas, independently of HTML padding.
    const rows = Array.from(block.querySelectorAll('tr'));
    const caption = block.querySelector<HTMLElement>('.ve-table-caption');
    // Longtable records horizontal rules as tiny rows. Use the visible
    // cell boxes without spreading the full document over its first page.
    if (edges && block.querySelector('table[data-measured="native"]') && edges.length !== rows.length + 1) {
      const visible = edges.slice(1).flatMap((end, i) => end - edges[i] > 1 ? [[edges[i], end]] : []);
      if (visible.length && visible.length <= rows.length) {
        block.style.setProperty('--ve-row-start', (visible[0][0] - top) * POINT_TO_PX + 'px');
        rows.forEach((row, i) => {
          const box = visible[i];
          if (box) row.style.setProperty('--ve-row-height', (box[1] - box[0]) * POINT_TO_PX + 'px');
          else row.style.removeProperty('--ve-row-height');
        });
        return;
      }
    }
    const bounds = edges?.length === rows.length + 1 ? edges : [];
    if (!bounds.length) {
      const sorted = [...words].sort((a, b) => a[2] - b[2] || a[1] - b[1]);
      let previous = top - 1;
      let lineHeight = 0;
      for (const row of rows) {
        // A row fully covered by rowspans has no independent word to
        // match. Keep its share of the hit area without consuming the
        // following row's baseline when SyncTeX supplies no row edges.
        if (!row.cells.length && lineHeight) {
          bounds.push(bounds[bounds.length - 1] + lineHeight);
          continue;
        }
        const values = Array.from(row.cells, cell => cell.textContent?.trim().normalize('NFKC') || '');
        const word = sorted.find(([text, , y]) => y > previous && values.some(value => value.startsWith(text.normalize('NFKC'))));
        if (!word) return;
        const [, , y, size] = word;
        if (!bounds.length) bounds.push(Math.max(top, y - size * 0.95));
        bounds.push(y + size * 0.4);
        lineHeight = size * 1.2;
        previous = y + size * 0.5;
      }
    }
    if (!bounds.length) return;
    block.style.setProperty('--ve-row-start', `${(bounds[0] - top) * POINT_TO_PX}px`);
    if (caption) caption.style.setProperty('--ve-caption-height', `${(bounds[0] - top) * POINT_TO_PX}px`);
    rows.forEach((row, i) => row.style.setProperty('--ve-row-height', `${(bounds[i + 1] - bounds[i]) * POINT_TO_PX}px`));
  }
  async function imageDimensions(path: string) {
    if (imageDimsRef.current.has(path)) return imageDimsRef.current.get(path) ?? null;
    const dims = await new Promise<{ w: number; h: number } | null>(resolve => {
      if (/\.pdf$/i.test(path)) { resolve(null); return; }
      const img = new Image();
      img.onload = () => resolve({ w: img.naturalWidth, h: img.naturalHeight });
      img.onerror = () => resolve(null);
      img.src = assetUrl(projectId, mainDocument, path);
    });
    imageDimsRef.current.set(path, dims);
    return dims;
  }
  function figureLengthPt(raw: string | undefined, columnWidth: number) {
    if (!raw) return null;
    const value = raw.trim();
    const line = /^(-?[\d.]+)?\s*\\(?:linewidth|textwidth|columnwidth)$/.exec(value);
    if (line) return (line[1] === undefined ? 1 : Number(line[1])) * columnWidth;
    const match = /^(-?[\d.]+)\s*(cm|mm|in|pt|bp)$/.exec(value);
    if (!match) return null;
    const number = Number(match[1]);
    const unit = match[2];
    if (unit === 'cm') return number * 72 / 2.54;
    if (unit === 'mm') return number * 72 / 25.4;
    if (unit === 'in') return number * 72;
    if (unit === 'pt') return number * 72 / 72.27;
    return number;
  }
  // Match the editable paper to the compiled page size so long lines wrap at
  // roughly the printed measure while content flows as it is edited.
  function applyPageSize() {
    const host = hostRef.current;
    if (!host) return;
    const size = pagesRef.current[0];
    if (size) {
      host.style.setProperty('--ve-page-width', `${Math.round(size[0] * POINT_TO_PX)}px`);
      host.style.setProperty('--ve-page-min-height', `${Math.round(size[1] * POINT_TO_PX)}px`);
    } else {
      host.style.removeProperty('--ve-page-width');
      host.style.removeProperty('--ve-page-min-height');
    }
  }

  // Ask SyncTeX where each source block printed. The resulting page and rect
  // place the editable blocks over the real compiled pages, so the page looks
  // like the final PDF while editing stays local to each block.
  async function placeBlocks(parsed: ParsedVisualDocument, key: string, generation: number, sizes = pagesRef.current, signal?: AbortSignal) {
    const map = new Map<string, BlockPlace>();
    if (!key || !sizes.length) return map;
    // Reuse one index per file during this placement pass.
    const lineIndexes = new Map<string, LineIndex>();
    let near = 0;
    const queryPlace = async (file: string, start: number, end: number, nearPage: number, split = false, columns = 0, image = 0, rows = 0, scaled = false) => {
      try {
        const { place } = await api<{ place: BlockPlace | null }>(`/projects/${encodeURIComponent(projectId)}/manuscript/source/place?key=${encodeURIComponent(key)}&file=${encodeURIComponent(file)}&start=${start}&end=${Math.max(start + 1, end)}&near=${nearPage}${columns > 0 ? `&columns=${columns}${rows > 0 ? `&rows=${rows}` : ''}${scaled ? '&scaled=1' : ''}` : ''}${split ? '&split=1' : ''}${image ? '&image=' + image : ''}`, undefined, signal);
        return place;
      } catch { return null; }
    };
    for (const block of parsed.blocks) {
      if (generation !== placementGenerationRef.current) return map;
      if (block.start < 0) continue;
      const state = parsed.files[block.file];
      if (!state || block.kind === 'comment' || (block.kind === 'raw' && /^\\(?:input|include)\s*\{/.test(block.latex))) continue;
      let index = lineIndexes.get(block.file);
      if (!index) {
        index = new LineIndex(state.text);
        lineIndexes.set(block.file, index);
      }
      const blockStartLine = index.positionAt(block.start).line;
      const startLine = block.kind === 'figure-preview' && block.preview ? block.preview.startLine : blockStartLine;
      const endLine = block.kind === 'figure-preview' && block.preview ? block.preview.endLine : index.positionAt(Math.max(block.start, block.end - 1)).line + 1;
      // A section title also prints in the table of contents; look forward to
      // the body occurrence rather than matching the earlier contents page.
      const nearPage = block.kind === 'heading' ? near + 2 : near;
      let place: BlockPlace | null = null;
      const occurrences = new Map<number, number>();
      for (const { image, id } of embeddedGraphics(block)) {
        const line = blockStartLine + countSourceLines(block.latex, image.start);
        const last = blockStartLine + countSourceLines(block.latex, image.end);
        const occurrence = (occurrences.get(line) || 0) + 1;
        occurrences.set(line, occurrence);
        const hit = await queryPlace(block.file, line, last + 1, nearPage, false, 0, occurrence);
        if (hit?.imageClearance !== undefined) map.set(id, hit);
      }
      if (block.kind === 'figure' && block.figure) {
        const graphic = findIncludegraphics(block.latex)[0];
        if (graphic) {
          const line = blockStartLine + countSourceLines(block.latex, graphic.start);
          const last = blockStartLine + countSourceLines(block.latex, graphic.end);
          place = await queryPlace(block.file, line, last + 1, nearPage, false, 0, 1);
        }
        const caption = /\\caption\s*(?:\[[^\]]*\])?\s*\{/.exec(block.latex);
        if (caption) {
          const captionStart = blockStartLine + countSourceLines(block.latex, caption.index);
          const captionPlace = await queryPlace(block.file, captionStart, captionStart + 1, nearPage);
          if (generation !== placementGenerationRef.current) return map;
          if (place && captionPlace?.page === place.page) {
            const rect = captionPlace.rect;
            const captionHeight = (rect[3] - rect[1]) * sizes[place.page][1];
            if (captionHeight < 60) place.captionRect = rect;
          }
          // Older builds without usable image boxes still have caption anchors.
          if (!place && captionPlace) {
            const pageSize = sizes[captionPlace.page];
            if (pageSize) {
              const [pageWidth, pageHeight] = pageSize;
              const columnLeft = captionPlace.rect[0] * pageWidth;
              const columnRight = captionPlace.rect[2] * pageWidth;
              const columnWidth = Math.max(1, columnRight - columnLeft);
              const dims = await imageDimensions(block.figure.path);
              const aspect = dims && dims.w > 0 ? dims.h / dims.w : null;
              let widthPt = figureLengthPt(block.figure.width, columnWidth);
              let heightPt = figureLengthPt(block.figure.height, columnWidth);
              if (widthPt && !heightPt) heightPt = aspect ? widthPt * aspect : null;
              else if (!widthPt && heightPt) widthPt = aspect ? heightPt / aspect : null;
              else if (!widthPt && !heightPt && dims) { widthPt = dims.w * 0.75; heightPt = dims.h * 0.75; }
              if (widthPt && heightPt) {
                const captionTop = captionPlace.rect[1] * pageHeight;
                // Some engines map the caption line to the entire float.
                // Subtracting the image twice would cover earlier cells.
                const captionHeight = (captionPlace.rect[3] - captionPlace.rect[1]) * pageHeight;
                const imageTop = captionHeight >= heightPt + 8 ? captionTop : captionTop - 10 - heightPt;
                place = {
                  page: captionPlace.page,
                  rect: [
                    captionPlace.rect[0],
                    Math.max(0, Math.min(1, imageTop / pageHeight)),
                    captionPlace.rect[2],
                    captionPlace.rect[3],
                  ],
                };
              }
            }
          }
        }
        if (!place) place = await queryPlace(block.file, startLine, endLine, nearPage);
      } else if (block.kind === 'table') {
        // \begin{table} can point at the float insertion line at the page
        // bottom; the caption and rows give the table's printed rectangle.
        let tableStart = block.table?.outer === 'bare' ? startLine : Math.min(endLine - 1, startLine + 1);
        let tableEnd = endLine;
        const table = block.table;
        // LaSuit maps every simple tabular from its SyncTeX alignment box,
        // including one still wrapped in a legacy \resizebox.
        const simple = table?.env === 'tabular' && !table.paged ? table : null;
        // Sample only the tabular itself; wrapper lines such as \end{center}
        // or a following float can map to unrelated boxes on the same page.
        if (simple) {
          const open = block.latex.indexOf('\\begin{tabular}');
          const close = block.latex.lastIndexOf('\\end{tabular}');
          if (open >= 0 && close > open) {
            tableStart = blockStartLine + countSourceLines(block.latex, open);
            tableEnd = blockStartLine + countSourceLines(block.latex, close) + 1;
          }
        }
        // Use native table widths for hit testing too. Only a simple tabular
        // supports dragging its interior dividers. A longtable's visible
        // page may contain fewer rows than the complete source.
        const columns = table?.columns.length ?? 0;
        const rows = simple ? simple.rows.length : 0;
        const scaled = !!(simple && (simple.scale || simple.fit || simple.height));
        place = await queryPlace(block.file, tableStart, tableEnd, nearPage, false, columns, 0, rows, scaled);
        if (place?.columnEdges && !simple) place.nativeGrid = true;
      } else if (block.kind === 'figure-preview' && block.preview) {
        place = await queryPlace(block.file, block.preview.startLine, block.preview.endLine, nearPage);
        if (place && block.preview.caption) {
          const caption = /\\caption\s*(?:\[[^\]]*\])?\s*\{/.exec(block.latex);
          if (caption) {
            const captionStart = blockStartLine + countSourceLines(block.latex, caption.index);
            const captionPlace = await queryPlace(block.file, captionStart, captionStart + 1, place.page);
            if (generation !== placementGenerationRef.current) return map;
            if (captionPlace) {
              place = {
                page: place.page,
                rect: [
                  Math.min(place.rect[0], captionPlace.rect[0]),
                  Math.min(place.rect[1], captionPlace.rect[1]),
                  Math.max(place.rect[2], captionPlace.rect[2]),
                  Math.max(place.rect[3], captionPlace.rect[3]),
                ],
              };
            }
          }
        }
      } else if (block.kind === 'list') {
        // Environment boundaries can refer to a column or page container.
        // Keep every item line, including items sharing a line with a delimiter.
        const first = block.latex.search(/\\item\b/);
        const start = first < 0 ? startLine : startLine + countSourceLines(block.latex, first);
        const end = /\n\s*\\end\{(?:itemize|enumerate)\}\s*$/.test(block.latex) ? endLine - 1 : endLine;
        place = await queryPlace(block.file, start, end, nearPage, true);
      } else if (block.kind === 'math') {
        // Labels and environment boundaries can map to unrelated boxes in
        // SyncTeX; place only the printed equation lines.
        const lines = block.latex.split('\n');
        let first = 0, last = lines.length - 1;
        if (/^\s*\\begin\{/.test(lines[first] || '')) first++;
        while (last >= first && (!lines[last].trim() || /^\s*\\(?:label|end)\b/.test(lines[last]))) last--;
        if (last < first) { first = 0; last = lines.length - 1; }
        place = await queryPlace(block.file, blockStartLine + first, blockStartLine + last + 1, nearPage);
      } else {
        place = await queryPlace(block.file, startLine, endLine, nearPage, block.kind === 'paragraph');
      }
      if (generation !== placementGenerationRef.current) return map;
      if (place) { map.set(block.id, place); near = place.page; }
    }
    return map;
  }
  function applyPdfLayout() {
    const host = hostRef.current, stage = stageRef.current, canvas = canvasRef.current;
    if (!host || !stage) return;
    const existing = Array.from(host.querySelectorAll<HTMLElement>(':scope > .ve-pdf-page'));
    const pageSizes = pagesRef.current;
    const key = buildKeyRef.current;
    const places = placementsRef.current;
    const blocks = Array.from(host.children).filter((child): child is HTMLElement => child instanceof HTMLElement && child.classList.contains('ve-block'));
    pageObserver.current?.disconnect();
    pdfSheets.current = [];
    if (!key || !pageSizes.length) {
      for (const page of existing) page.remove();
      delete host.dataset.layout;
      delete host.dataset.build;
      delete host.dataset.textWidth;
      stage.style.width = '';
      stage.style.height = '';
      host.style.width = '';
      host.style.height = '';
      host.style.padding = '';
      host.style.transform = '';
      host.style.transformOrigin = '';
      for (const block of blocks) {
        block.style.clipPath = '';
        block.style.position = '';
        block.style.left = '';
        block.style.top = '';
        block.style.width = '';
        block.style.height = '';
        block.style.maxHeight = '';
        block.style.overflow = '';
        block.style.margin = '';
        block.style.zIndex = '';
        clearPrintedExtras(block);
        delete block.dataset.placed;
        delete block.dataset.page;
      }
      return;
    }
    const widths = pageSizes.map(([w]) => w * POINT_TO_PX);
    const heights = pageSizes.map(([, h]) => h * POINT_TO_PX);
    const maxWidth = Math.max(...widths);
    const style = canvas ? getComputedStyle(canvas) : null;
    const available = canvas ? Math.max(120, canvas.clientWidth - parseFloat(style?.paddingLeft || '0') - parseFloat(style?.paddingRight || '0')) : maxWidth;
    const baseWidth = widths[initialPage - 1] ?? maxWidth;
    const baseHeight = heights[initialPage - 1] ?? heights[0];
    const transferWidth = initialViewport && initialViewport.paired === paired && zoom === entryZoom &&
      (initialViewport.scale !== 'page-width' || canvas?.clientWidth === initialViewport.available);
    const columns = paired ? 2 : 1;
    const spreadWidth = maxWidth * columns;
    const scale = initialViewport
      ? (transferWidth ? initialViewport.width : available * zoom / (100 * columns)) / baseWidth
      : Math.min(1, available / spreadWidth) * zoom / 100;
    // Match PDF.js's measured sheet dimensions and fixed CSS gaps. Its
    // pixel rounding can differ in each direction at fractional zoom.
    const gap = initialViewport ? (window.matchMedia('(max-width:680px)').matches ? 12 : 20) / scale : PAGE_GAP;
    const offsets: number[] = [], lefts: number[] = [];
    const minimum = paged && canvas ? canvas.clientHeight / scale : 0;
    let total = 0;
    for (let i = 0; i < heights.length; i += columns) {
      const end = Math.min(i + columns, heights.length);
      let rowHeight = minimum;
      for (let j = i; j < end; j++) {
        if (initialViewport) {
          const pixels = transferWidth && baseHeight
            ? heights[j] * initialViewport.height / baseHeight : heights[j] * scale;
          heights[j] = Math.floor(pixels + 1e-6) / scale;
        }
        offsets[j] = total;
        lefts[j] = end === i + 1 ? (spreadWidth - widths[j]) / 2 : j === i ? maxWidth - widths[j] : maxWidth;
        rowHeight = Math.max(rowHeight, heights[j]);
      }
      total += rowHeight + gap;
    }
    total = Math.max(0, total - gap);
    host.dataset.layout = 'pdf';
    host.style.padding = '0';
    host.style.width = `${spreadWidth}px`;
    host.style.height = `${total}px`;
    host.style.transform = `scale(${scale})`;
    host.style.transformOrigin = 'top left';
    stage.style.width = `${spreadWidth * scale}px`;
    stage.style.height = `${total * scale}px`;
    // Keep decoded page images across panel resizes.
    for (const page of existing.slice(pageSizes.length)) page.remove();
    host.dataset.build = key;
    // Warm only visible sheets. A page without any source placements must
    // still have a selectable PDF, including when SyncTeX is unavailable.
    pageObserver.current = new IntersectionObserver((entries, observer) => {
      if (observer !== pageObserver.current) return;
      for (const entry of entries) if (entry.isIntersecting) {
        void pageWords(key, Number((entry.target as HTMLElement).dataset.page));
        observer.unobserve(entry.target);
      }
    }, { root: canvas, rootMargin: '300px' });
    pageSizes.forEach((_, index) => {
      const pageEl = existing[index] ?? document.createElement('div');
      pageEl.className = 've-pdf-page';
      pageEl.contentEditable = 'false';
      pageEl.dataset.page = String(index);
      pageEl.style.scrollSnapAlign = paged && index % columns === 0 ? 'start none' : '';
      pageEl.style.left = `${lefts[index]}px`;
      pageEl.style.top = `${offsets[index]}px`;
      pageEl.style.width = `${widths[index]}px`;
      pageEl.style.height = `${heights[index]}px`;
      const img = pageEl.querySelector('img') ?? document.createElement('img');
      img.className = 've-pdf-page-img';
      img.alt = '';
      img.draggable = false;
      img.loading = index < 2 ? 'eager' : 'lazy';
      img.decoding = 'async';
      const src = `/api/projects/${encodeURIComponent(projectId)}/manuscript/page.svg?key=${encodeURIComponent(key)}&page=${index}`;
      if (img.getAttribute('src') !== src) img.src = src;
      if (!img.parentElement) pageEl.appendChild(img);
      if (!existing[index]) host.appendChild(pageEl);
      pdfSheets.current.push({ left: lefts[index], top: offsets[index], width: widths[index], height: heights[index] });
      pageObserver.current?.observe(pageEl);
    });
    let textWidth = 0;
    const paragraphWidths: number[] = [], blockWidths: number[] = [];
    const pageExtents = new Map<number, { top: number; bottom: number }>();
    for (const block of blocks) {
      const place = block.dataset.blockId ? places.get(block.dataset.blockId) : undefined;
      if (!place || place.page < 0 || place.page >= pageSizes.length) continue;
      if (!block.matches('.ve-paragraph, .ve-statement, .ve-list, .ve-heading, .ve-math-block')) continue;
      for (const { page, rect } of place.fragments ?? [place]) {
        if (page < 0 || page >= pageSizes.length) continue;
        const width = (rect[2] - rect[0]) * widths[page];
        blockWidths.push(width);
        if (block.matches('.ve-paragraph, .ve-statement, .ve-list')) paragraphWidths.push(width);
        const top = offsets[page] + rect[1] * heights[page];
        const bottom = offsets[page] + rect[3] * heights[page];
        const extent = pageExtents.get(page);
        if (extent) { extent.top = Math.min(extent.top, top); extent.bottom = Math.max(extent.bottom, bottom); }
        else pageExtents.set(page, { top, bottom });
      }
    }
    // In a two-column paper a title or abstract may span both columns. The
    // column width is the usual paragraph width, not the widest block.
    if (paragraphWidths.length) {
      const sorted = paragraphWidths.slice().sort((a, b) => a - b);
      textWidth = sorted[Math.floor(sorted.length / 2)]!;
    }
    const twoColumns = host.dataset.twoColumn === 'true';
    const columnPx = textWidth || maxWidth * 0.76;
    // Measure the full text width from a spanning title/abstract rather than
    // the outermost SyncTeX box, which can overshoot the margin on one block.
    const spanning = blockWidths.filter(width => width > columnPx * 1.3).sort((a, b) => a - b);
    const spanWidth = spanning.length
      ? (spanning.length % 2 ? spanning[(spanning.length - 1) / 2] : (spanning[spanning.length / 2 - 1] + spanning[spanning.length / 2]) / 2)
      : 0;
    const fullPx = twoColumns
      ? spanWidth > 0 ? Math.max(columnPx, spanWidth) : Math.min(maxWidth, columnPx * 2 + 24)
      : columnPx;
    textBoundsRef.current = { column: columnPx / POINT_TO_PX, full: fullPx / POINT_TO_PX };
    // A page mostly occupied by a figure has fewer paragraph fragments, so its
    // local extent understates the available text height. Use the tallest text
    // extent in the document as the page text height for container limits.
    const textHeight = Math.max(0, ...Array.from(pageExtents.values(), extent => (extent.bottom - extent.top) / POINT_TO_PX));
    pageTextHeightRef.current = new Map(pageSizes.map((_, page) => [page, textHeight]));
    for (const block of blocks) {
      if (block.dataset.kind === 'comment') {
        block.style.position = '';
        block.removeAttribute('data-placed');
        continue;
      }
      const place = block.dataset.blockId ? places.get(block.dataset.blockId) : undefined;
      block.style.clipPath = '';
      if (place && place.page >= 0 && place.page < pageSizes.length) {
        const pageWidth = widths[place.page], pageHeight = heights[place.page];
        const [x0, y0, x1, y1] = place.rect;
        const left = Math.max(0, Math.min(pageWidth, x0 * pageWidth));
        const width = Math.max(24, Math.min(pageWidth - left, (x1 - x0) * pageWidth));
        const height = Math.max(12, (y1 - y0) * pageHeight);
        const top = offsets[place.page] + Math.max(0, Math.min(pageHeight, y0 * pageHeight));
        block.style.position = 'absolute';
        block.style.left = `${lefts[place.page] + left}px`;
        block.style.top = `${top}px`;
        block.style.width = `${width}px`;
        // Keep text/list/math hit boxes within the printed box so their HTML
        // line height cannot cover a neighbouring block; tables and figures
        // keep their natural box for cell and object interactions.
        if (block.matches('.ve-table-block')) {
          block.style.setProperty('--ve-line-left', place.tableLine ? (place.tableLine[0] * POINT_TO_PX - left) + 'px' : '');
          block.style.setProperty('--ve-line-width', place.tableLine ? ((place.tableLine[1] - place.tableLine[0]) * POINT_TO_PX) + 'px' : '');
          layoutTable(block, place, left);
          if (place.rowEdges) alignTableRows(block, [], y0 * pageHeight, place.rowEdges);
        }
        if (block.dataset.kind === 'figure') {
          const measured = place.imageClearance !== undefined;
          block.toggleAttribute('data-graphic-box', measured);
          if (measured) {
            const rect = place.captionRect;
            block.style.width = `${(x1 - x0) * pageWidth}px`;
            block.style.setProperty('--ve-image-height', `${(y1 - y0) * pageHeight}px`);
            block.style.setProperty('--ve-caption-x', `${rect ? rect[0] * pageWidth - left : 0}px`);
            block.style.setProperty('--ve-caption-y', `${rect ? (rect[1] - y0) * pageHeight : height + 10}px`);
            block.style.setProperty('--ve-caption-width', `${rect ? (rect[2] - rect[0]) * pageWidth : width}px`);
            block.style.setProperty('--ve-caption-height', `${rect ? (rect[3] - rect[1]) * pageHeight : 20}px`);
          }
        }
        if (block.matches('.ve-table-block, .ve-figure')) {
          block.style.height = '';
          block.style.maxHeight = '';
          block.style.overflow = '';
        } else {
          block.style.height = `${height}px`;
          block.style.maxHeight = '';
          block.style.overflow = 'hidden';
        }
        block.style.margin = '0';
        if (place.fragments) {
          const boxes = place.fragments.map(({ page, rect: [x0, y0, x1, y1] }) => {
            const x = lefts[page], y = offsets[page];
            return [x + widths[page] * x0, y + heights[page] * y0, x + widths[page] * x1, y + heights[page] * y1];
          });
          positionFragments(block, boxes);
        }
        // A paragraph spanning two columns can enclose floats in its bounding box.
        block.style.zIndex = block.matches('.ve-table-block, .ve-figure') ? '2' : '1';
        block.dataset.placed = 'true';
        block.dataset.page = String(place.page);
      } else {
        // Newly inserted blocks and blocks SyncTeX cannot map stay in a simple
        // stack at the end of the page until the next save recompiles them.
        const previous = block.previousElementSibling;
        const previousTop = previous instanceof HTMLElement && previous.dataset.placed ? parseFloat(previous.style.top || '0') + previous.offsetHeight + 16 : (previous instanceof HTMLElement && previous.style.top ? parseFloat(previous.style.top) + previous.offsetHeight + 16 : offsets[0] + 72);
        const previousLeft = previous instanceof HTMLElement && previous.style.left ? parseFloat(previous.style.left) : Math.max(24, (maxWidth - Math.min(maxWidth - 48, textWidth || maxWidth * 0.76)) / 2);
        const previousWidth = previous instanceof HTMLElement && previous.style.width ? parseFloat(previous.style.width) : Math.min(maxWidth - 48, textWidth || maxWidth * 0.76);
        block.style.position = 'absolute';
        block.style.left = `${previousLeft}px`;
        block.style.top = `${previousTop}px`;
        block.style.width = `${previousWidth}px`;
        block.style.height = '';
        block.style.maxHeight = '';
        block.style.overflow = '';
        block.style.margin = '0';
        block.style.zIndex = '1';
        clearPrintedExtras(block);
        block.dataset.placed = 'false';
      }
    }
    if (textWidth > 0) host.dataset.textWidth = `${textWidth}px`;
    else host.dataset.textWidth = `${maxWidth * 0.76}px`;
    if (projected.current?.layer) {
      projected.current.layer.remove();
      paintSelection(host);
    }
    void applyPdfTypography(host);
  }
  // A long spanning heading can force TeX to widen a column beyond its
  // requested size. Check the compiled grid before displaying or saving it.
  function checkColumnWidths(host: HTMLElement, placements: Map<string, BlockPlace>) {
    for (const table of host.querySelectorAll<HTMLTableElement>('table[data-requested-width]')) {
      const id = tableBlockOf(table)?.dataset.blockId;
      const edges = id && placements.get(id)?.columnEdges;
      const cols = gridColumns(table);
      if (!edges || edges.length !== cols.length + 1 ||
          Math.abs(edges.at(-1)! - edges[0] - Number(table.dataset.requestedWidth)) > 0.02 ||
          cols.some((col, i) => col.dataset.adjustedWidth && Math.abs(edges[i + 1] - edges[i] - Number(col.dataset.adjustedWidth)) > 0.02)) {
        throw new Error(t('Cannot keep the table width. Undo or move the divider closer.'));
      }
    }
  }
  async function displayBuild(source: ParsedVisualDocument, key: string, sizes: [number, number][], signal?: AbortSignal, checkColumns = false) {
    const generation = ++placementGenerationRef.current;
    const map = await placeBlocks(source, key, generation, sizes, signal);
    if (generation !== placementGenerationRef.current || signal?.aborted || !hostRef.current) return false;
    if (checkColumns) checkColumnWidths(hostRef.current, map);
    displayedSourceRef.current = source;
    placementsRef.current = map;
    pagesRef.current = sizes;
    buildKeyRef.current = key;
    for (const table of hostRef.current.querySelectorAll<HTMLTableElement>('table[data-requested-width]')) delete table.dataset.requestedWidth;
    for (const el of hostRef.current.querySelectorAll<HTMLElement>('.ve-modified')) {
      removePreview(el);
      el.classList.remove('ve-modified');
      delete el.dataset.gridPreview;
      delete el.dataset.typing;
    }
    for (const cell of hostRef.current.querySelectorAll('.ve-cell-pending')) cell.classList.remove('ve-cell-pending');
    setLayoutVersion(value => value + 1);
    return true;
  }

  async function previewDraft({ source, files }: ReturnType<typeof snapshotEdits>, edit: number, signal?: AbortSignal) {
    const result = await api<{ key: string; pages: [number, number][] } | { failed: true }>(
      `/projects/${encodeURIComponent(projectId)}/manuscript/source/preview`,
      { document: mainDocument, files }, signal);
    if (signal?.aborted || edit !== editRef.current) return false;
    if ('failed' in result) throw new Error(t('The latest changes did not compile. This is the last PDF that did.'));
    return displayBuild(source, result.key, result.pages, signal, true);
  }

  // Let the input method finish a phrase. Cancel stale requests and keep the
  // last successful pages and the live selection until the new layout is ready.
  useEffect(() => {
    if (!dirty || !edit || composingRef.current || saving || loading || draftState === 'failed') return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        if (await previewDraft(snapshotEdits(), edit, controller.signal)) setDraftState('ready');
      } catch (error) {
        if (controller.signal.aborted || edit !== editRef.current) return;
        setDraftState('failed');
        setMessage(error instanceof Error ? error.message : t('Preview unavailable'));
      }
    }, 260);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [edit, dirty, saving, loading, projectId, mainDocument]);

  const load = useCallback(async (recover = true) => {
    setLoading(true); setLoadError(''); setMessage('');
    setDraftState('idle');
    const loadingEdit = ++editRef.current;
    placementGenerationRef.current++;
    recoveryBusyRef.current = false;
    try {
      const readSource = (file: string) => api<SourceFile>(`/projects/${encodeURIComponent(projectId)}/manuscript/source?file=${encodeURIComponent(file)}`);
      const recoveryRoute = `/projects/${encodeURIComponent(projectId)}/manuscript/recovery`;
      const [root, cacheResult, recoveryResult] = await Promise.all([
        readSource(mainDocument),
        api<{ enabled: boolean; intervalMinutes: number; keepOnClose: boolean }>('/cache-settings').catch(() => null),
        recover ? api<{ draft: { savedAt: number; document: string; files: { file: string; text: string; revision: string }[] } | null }>(recoveryRoute).catch(() => null) : Promise.resolve(null),
      ]);
      if (cacheResult) {
        const prefs = { enabled: cacheResult.enabled !== false, intervalMinutes: Number.isInteger(cacheResult.intervalMinutes) ? cacheResult.intervalMinutes : 10, keepOnClose: cacheResult.keepOnClose !== false };
        recoveryPrefsRef.current = prefs;
        if (loadingEdit === editRef.current) setRecoveryPrefs(prefs);
      }
      const sources: Record<string, SourceText> = { [mainDocument]: { text: root.text.replace(/\r\n/g, '\n'), revision: root.revision } };
      const seen = new Set<string>([mainDocument]);
      const queue = [mainDocument];
      while (queue.length) {
        const current = queue.shift()!;
        const text = sources[current].text;
        const baseDir = current.includes('/') ? current.slice(0, current.lastIndexOf('/') + 1) : '';
        const re = /\\(?:input|include)\s*\{([^}]+)\}/g;
        let match: RegExpExecArray | null;
        while ((match = re.exec(text))) {
          const lineStart = text.lastIndexOf('\n', match.index) + 1;
          if (text.slice(lineStart, match.index).trimStart().startsWith('%')) continue;
          const name = match[1].trim().replace(/\\/g, '/').replace(/^\.\//, '');
          const candidates = [...new Set([baseDir + name, baseDir + name + '.tex', name, name + '.tex'])];
          for (const candidate of candidates) {
            if (seen.has(candidate)) continue;
            try {
              const file = await readSource(candidate);
              seen.add(candidate);
              sources[candidate] = { text: file.text.replace(/\r\n/g, '\n'), revision: file.revision };
              queue.push(candidate);
              break;
            } catch { /* try the next extension or path */ }
          }
        }
      }
      // Opening the editor is read-only. Repair legacy moving arguments in
      // memory and apply the preamble fixes through the ordinary save path.
      const originals = new Map(Object.entries(sources).map(([file, state]) => [file, state.text]));
      let recoveredAt: number | null = null;
      const draft = recoveryResult?.draft;
      if (recover && draft && draft.document === mainDocument && Array.isArray(draft.files)) {
        let recovered = 0;
        for (const item of draft.files) {
          const current = sources[item.file];
          if (current && current.revision === item.revision && typeof item.text === 'string') {
            current.text = item.text;
            recovered++;
          }
        }
        if (recovered) recoveredAt = draft.savedAt;
        else void api(`${recoveryRoute}/clear`, {}).catch(() => undefined);
      }
      for (const source of Object.values(sources)) source.text = migrateMovingHighlights(source.text);
      if (loadingEdit !== editRef.current) return;
      const parsed = parseVisualDocument(mainDocument, sources);
      const { key, pages: sizes } = publishedRef.current;
      const generation = ++placementGenerationRef.current;
      const map = key && sizes?.length ? await placeBlocks(parsed, key, generation, sizes) : new Map<string, BlockPlace>();
      if (loadingEdit !== editRef.current || generation !== placementGenerationRef.current) return;
      savedTextRef.current = originals;
      lastLocateRef.current = null;
      savedDraftRef.current = displayedSourceRef.current = parsed;
      pagesRef.current = sizes || [];
      lastBuildKeyRef.current = buildKeyRef.current = key;
      parsedRef.current = parsed;
      blocksRef.current = parsed.blocks;
      placementsRef.current = map;
      activeTableRef.current = null; activeFigureRef.current = null; activeCellRef.current = null; selectedCellsRef.current.clear(); cellAnchorRef.current = null; rangeDragRef.current = null;
      setTableActive(false); setTablePanel(null); setFigureActive(false); setFigurePreviewMode(false); setTableSpan(false); setTableUi(EMPTY_TABLE_UI); setBorders(DEFAULT_BORDERS); setFigureUi(EMPTY_FIGURE_UI);
      setTwoColumn(parsed.twoColumn); setDirty(recoveredAt !== null);
      if (recoveredAt !== null) setMessage(t('Recovered unsaved changes from {time}', { time: new Date(recoveredAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) }));
      setDocVersion(value => value + 1);
      setLayoutVersion(value => value + 1);
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error));
    } finally { setLoading(false); }
  }, [api, projectId, mainDocument]);

  async function hydrateFigurePreviews(host: HTMLElement) {
    const generation = ++previewGenerationRef.current;
    for (const url of previewUrlsRef.current) URL.revokeObjectURL(url);
    previewUrlsRef.current = [];
    const key = buildKeyRef.current;
    const previews = Array.from(host.querySelectorAll<HTMLElement>('.ve-figure-preview'));
    for (const el of previews) {
      const frame = el.querySelector<HTMLElement>('.ve-figure-preview-frame');
      const media = frame?.querySelector<HTMLElement>('.ve-figure-preview-media') ?? frame;
      if (!frame || !media) continue;
      const status = document.createElement('div');
      status.className = 've-figure-preview-status';
      status.textContent = key ? t('Rendering figure…') : t('Figure preview unavailable');
      media.replaceChildren(status);
      if (!key) continue;
      const block = displayedSourceRef.current?.blocks.find(candidate => candidate.id === el.dataset.blockId);
      const preview = block?.preview;
      if (!block || !preview) continue;
      try {
        const { place } = await api<{ place: { page: number; rect: [number, number, number, number] } | null }>(`/projects/${encodeURIComponent(projectId)}/manuscript/source/place?key=${encodeURIComponent(key)}&file=${encodeURIComponent(block.file)}&start=${preview.startLine}&end=${preview.endLine}`);
        if (generation !== previewGenerationRef.current || !el.isConnected) return;
        if (!place) throw new Error('Figure position not found');
        if (!el.dataset.width) {
          const box = el.querySelector<HTMLElement>('.ve-figure-box');
          const pageSize = pagesRef.current[place.page];
          if (box && pageSize) {
            const naturalWidth = Math.round(Math.max(36, (place.rect[2] - place.rect[0]) * pageSize[0] * POINT_TO_PX));
            el.dataset.baseWidth = `${naturalWidth}px`;
            box.style.width = el.dataset.baseWidth;
          }
        }
        const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/manuscript/page.svg?key=${encodeURIComponent(key)}&page=${place.page}`);
        if (!response.ok) throw new Error(String(response.status));
        const cropped = cropPageSvg(await response.text(), place.rect);
        if (!cropped) throw new Error('Figure preview failed');
        if (generation !== previewGenerationRef.current || !el.isConnected) return;
        const url = URL.createObjectURL(new Blob([cropped], { type: 'image/svg+xml' }));
        previewUrlsRef.current.push(url);
        const img = document.createElement('img');
        img.className = 've-figure-preview-img';
        img.src = url;
        img.alt = preview.caption || '';
        img.draggable = false;
        media.replaceChildren(img);
      } catch {
        if (generation !== previewGenerationRef.current || !el.isConnected) return;
        const fallback = document.createElement('pre');
        fallback.className = 've-raw';
        fallback.textContent = el.dataset.latex || '';
        media.replaceChildren(fallback);
      }
    }
  }

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!dirty || !recoveryPrefs.enabled) return;
    const delay = Math.max(1, recoveryPrefs.intervalMinutes) * 60_000;
    const initial = window.setTimeout(() => { void cacheRecovery(); }, Math.min(3000, delay));
    const timer = window.setInterval(() => { void cacheRecovery(); }, delay);
    return () => { clearTimeout(initial); clearInterval(timer); };
  }, [dirty, recoveryPrefs.enabled, recoveryPrefs.intervalMinutes]);
  useEffect(() => () => {
    if (!recoveryPrefsRef.current.enabled || recoveryPrefsRef.current.keepOnClose || !dirtyRef.current) return;
    const project = recoveryProjectRef.current;
    void recoveryApiRef.current(`/projects/${encodeURIComponent(project)}/manuscript/recovery/clear`, {}).catch(() => undefined);
  }, []);
  useEffect(() => () => {
    clearTimeout(locateTimerRef.current);
    if (sourcePreviewFrameRef.current !== undefined) cancelAnimationFrame(sourcePreviewFrameRef.current);
    previewGenerationRef.current++;
    for (const url of previewUrlsRef.current) URL.revokeObjectURL(url);
    previewUrlsRef.current = [];
  }, []);

  // Report the top visible block so leaving visual mode can reopen the PDF at
  // the corresponding page instead of the page where editing started.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let frame = 0;
    const report = () => {
      frame = 0;
      const host = hostRef.current, parsed = savedDraftRef.current, callback = onReadingSourceRef.current;
      if (!host || !parsed || !callback || !host.isConnected) return;
      const top = canvas.getBoundingClientRect().top;
      const blocks = Array.from(host.children).filter((child): child is HTMLElement => child instanceof HTMLElement && child.classList.contains('ve-block'));
      if (!blocks.length) return;
      let chosen = blocks[blocks.length - 1];
      for (const el of blocks) {
        if (el.getBoundingClientRect().bottom > top + 1) { chosen = el; break; }
      }
      const base = parsed.blocks.find(block => block.id === chosen.dataset.blockId);
      const state = base ? parsed.files[base.file] : undefined;
      if (!base || !state || base.start < 0) return;
      const start = (state.text.slice(0, base.start).match(/\n/g) || []).length;
      const end = Math.max(start + 1, (state.text.slice(0, base.end).match(/\n/g) || []).length);
      callback({ file: base.file, lines: [start, end] });
    };
    const onScroll = () => { if (!frame) frame = requestAnimationFrame(report); };
    canvas.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      canvas.removeEventListener('scroll', onScroll);
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);

  useLayoutEffect(() => {
    const host = hostRef.current, parsed = parsedRef.current;
    if (!host || !parsed || docVersion === 0) return;
    host.innerHTML = renderVisualDocument(parsed, blocksRef.current, projectId);
    host.dataset.twoColumn = twoColumn ? 'true' : 'false';
    applyPageSize();
    setupFigureMedia(host);
    void hydrateFigurePreviews(host);
    for (const block of Array.from(host.querySelectorAll<HTMLElement>('.ve-table-block'))) paintTableBorders(block);
    baselineRef.current.clear();
    for (const block of collectBlocks()) baselineRef.current.set(block.id, block.latex);
    applyPdfLayout();
    savedRangeRef.current = null;
    const history = new VisualHistory(host);
    historyRef.current = history;
    // A native edit can change several runs in one operation.
    const mutations = typeof MutationObserver === 'undefined' ? null : new MutationObserver(records => {
      const changed = new Set<HTMLElement>();
      for (const record of records) {
        const target = record.target instanceof Element ? record.target : record.target.parentElement;
        if (target?.closest('.ve-pdf-page, .ve-figure-frame, .ve-figure-preview-media, .ve-raw, [data-printed-reference]')) continue;
        if (target === host) {
          for (const node of record.removedNodes) if (node instanceof HTMLElement && !host.contains(node)) removePreview(node);
          for (const node of Array.from(record.addedNodes)) {
            if (node instanceof HTMLElement && node.classList.contains('ve-block')) node.classList.add('ve-modified');
          }
          continue;
        }
        const block = target?.closest<HTMLElement>('.ve-block');
        if (!block || !host.contains(block)) continue;
        const cell = target?.closest('td, th');
        if (cell && block.dataset.placed === 'true' && !block.classList.contains('ve-modified')) {
          // A typed value only replaces the ink in its own cell. Keep the
          // printed rows, rules and neighbouring cells in their PDF positions.
          cell.classList.add('ve-cell-pending');
          scheduleBlockSourcePreview(block);
        } else changed.add(block);
      }
      for (const block of changed) {
        block.classList.add('ve-modified');
        showTyping(block);
        scheduleBlockSourcePreview(block);
      }
      if (changed.size) paintSelection(host);
    });
    mutations?.observe(host, { childList: true, subtree: true, characterData: true });
    // Browsers scroll a contenteditable's native caret into view on input.
    // Its invisible line may be on a different page from the printed one.
    // Preserve the visible insertion point for this keystroke only.
    let reveal = 0;
    const beforeInput = () => {
      const canvas = canvasRef.current;
      const mark = host.querySelector<HTMLElement>('.ve-caret, .ve-highlight');
      if (!canvas || !mark || reveal) return;
      const caret = mark.getBoundingClientRect(), viewport = canvas.getBoundingClientRect();
      if (caret.bottom < viewport.top || caret.top > viewport.bottom) return;
      const { scrollTop, scrollLeft } = canvas;
      reveal = requestAnimationFrame(() => {
        reveal = 0;
        canvas.scrollTop = scrollTop;
        canvas.scrollLeft = scrollLeft;
      });
    };
    host.addEventListener('beforeinput', beforeInput);
    return () => {
      cancelAnimationFrame(reveal);
      if (arrowFrame.current !== null) cancelAnimationFrame(arrowFrame.current);
      arrowFrame.current = null;
      host.removeEventListener('beforeinput', beforeInput);
      mutations?.disconnect();
      history.disconnect();
    };
  }, [docVersion, projectId]);

  // Re-apply the compiled-page layout when placements arrive, after a rebuild,
  // or when the middle column narrows and the page scale changes.
  useLayoutEffect(() => {
    if (docVersion === 0) return;
    const canvas = canvasRef.current;
    const changed = paired !== previousLayout.current.paired || paged !== previousLayout.current.paged;
    const sheets = changed ? hostRef.current?.querySelectorAll<HTMLElement>(':scope > .ve-pdf-page') : undefined;
    const top = changed && canvas ? canvas.getBoundingClientRect().top : 0;
    const origin = sheets && sheets[firstVisibleSheet(sheets, top, previousLayout.current.paired)];
    previousLayout.current = { paired, paged };
    const before = origin?.getBoundingClientRect();
    const factor = zoom / previousZoom.current;
    previousZoom.current = zoom;
    applyPdfLayout();
    if (canvas && origin && before?.height) {
      const after = origin.getBoundingClientRect();
      const inset = before.top < top ? (before.top - top) * after.height / before.height : before.top - top;
      canvas.scrollTop += after.top - top - inset;
      canvas.scrollLeft = 0;
    } else if (canvas && factor !== 1) {
      canvas.scrollLeft = (canvas.scrollLeft + canvas.clientWidth / 2) * factor - canvas.clientWidth / 2;
      canvas.scrollTop = (canvas.scrollTop + canvas.clientHeight / 2) * factor - canvas.clientHeight / 2;
    }
    const cell = activeCell(), table = activeTable();
    if (table && cell) setTableUi(current => ({ ...current, ...columnField(table, cell, current.unit) }));
  }, [layoutVersion, zoom, paired, paged]);

  useEffect(() => {
    applyPageSize();
  }, [pages]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof ResizeObserver === 'undefined') return;
    let width = canvas.clientWidth, height = canvas.clientHeight;
    const observer = new ResizeObserver(() => {
      if (canvas.clientWidth === width && (!canvas.hasAttribute('data-paged') || canvas.clientHeight === height)) return;
      width = canvas.clientWidth;
      height = canvas.clientHeight;
      setLayoutVersion(value => value + 1);
    });
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (dirty || loading || !buildKey || !pages?.length || !savedDraftRef.current) return;
    if (buildKey === lastBuildKeyRef.current) return;
    // A complete draft of the saved source already has precise SyncTeX
    // boxes. Intermediate TeX passes may only locate the enclosing line.
    const shown = displayedSourceRef.current;
    const saved = savedDraftRef.current;
    if (building && buildKeyRef.current && buildKeyRef.current !== lastBuildKeyRef.current && shown &&
        Object.keys(shown.files).length === Object.keys(saved.files).length &&
        Object.entries(saved.files).every(([file, state]) => shown.files[file]?.text === state.text)) return;
    const controller = new AbortController();
    void displayBuild(saved, buildKey, pages, controller.signal).then(applied => {
      if (applied && hostRef.current) {
        lastBuildKeyRef.current = buildKey;
        setMessage('');
        void hydrateFigurePreviews(hostRef.current);
      }
    });
    return () => controller.abort();
  }, [buildKey, building, dirty, loading]);

  // Both views share the same page numbers, including pages with no SyncTeX
  // anchor near the top (for example, a continued paragraph or a float).
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!docVersion || !canvas || entered.current || (!initialViewport && initialPage <= 1)) return;
    const target = hostRef.current?.querySelectorAll('.ve-pdf-page')[initialPage - 1];
    if (!target) return;
    entered.current = true;
    const rect = target.getBoundingClientRect(), frame = canvas.getBoundingClientRect();
    canvas.scrollBy(initialViewport ? rect.left - frame.left - initialViewport.left : 0,
      rect.top - frame.top - (initialViewport?.top ?? 16));
  }, [docVersion, initialPage]);

  // Opening a contextual row must not move the target between the two
  // clicks of a double-click, or between pointerdown and a drag.
  const canvasTop = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const top = canvas.getBoundingClientRect().top;
    if (canvasTop.current !== undefined && top !== canvasTop.current) {
      canvas.scrollTop += top - canvasTop.current;
    }
    canvasTop.current = top;
  });

  // Selection updates keep the formatting toolbar and the active table/figure in step.
  useEffect(() => {
    const onSelection = () => {
      const host = hostRef.current;
      if (!host) return;
      paintSelection(host);
      const selection = window.getSelection();
      if (!selection?.rangeCount) return;
      const range = selection.getRangeAt(0);
      if (!host.contains(range.commonAncestorContainer)) return;
      savedRangeRef.current = range.cloneRange();
      queueLocate(range.startContainer);
      const cellEl = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
      const cell = cellEl?.closest<HTMLTableCellElement>('td,th');
      if (cell && host.contains(cell)) {
        if (rangeDragRef.current?.started) return;
        activeCellRef.current = cell;
        activeTableRef.current = cell.closest('table');
        if (!selectedCellsRef.current.size && !rangeDragRef.current) {
          selectedCellsRef.current = new Set([cell]);
          paintCellSelection();
        }
        if (activeTableRef.current) {
          setTableActive(true);
          syncTableState(activeTableRef.current, cell);
        }
      } else if (closestEditable(range.startContainer)) {
        if (activeTableRef.current) clearCellSelection();
        setFormat(readFormat(range.startContainer));
      }
    };
    // A slow word request must never restore selection over a new gesture,
    // source edit or focus change outside this editor.
    const cancelSelection = () => {
      selectionVersion.current++;
      textDrag.current = null;
    };
    const outsideFocus = (event: FocusEvent) => {
      if (!stageRef.current?.contains(event.target as Node)) cancelSelection();
    };
    document.addEventListener('selectionchange', onSelection);
    document.addEventListener('pointerdown', cancelSelection, true);
    document.addEventListener('keydown', cancelSelection, true);
    document.addEventListener('beforeinput', cancelSelection, true);
    document.addEventListener('focusin', outsideFocus, true);
    window.addEventListener('blur', cancelSelection);
    return () => {
      cancelSelection();
      document.removeEventListener('selectionchange', onSelection);
      document.removeEventListener('pointerdown', cancelSelection, true);
      document.removeEventListener('keydown', cancelSelection, true);
      document.removeEventListener('beforeinput', cancelSelection, true);
      document.removeEventListener('focusin', outsideFocus, true);
      window.removeEventListener('blur', cancelSelection);
    };
  }, []);

  function paintCellSelection() {
    const host = hostRef.current;
    if (!host) return;
    const selected = selectedCellsRef.current;
    for (const cell of host.querySelectorAll<HTMLTableCellElement>('td.ve-cell-selected, th.ve-cell-selected')) {
      if (!selected.has(cell) || !cell.isConnected) cell.classList.remove('ve-cell-selected');
    }
    for (const cell of selected) {
      if (cell.isConnected && !cell.classList.contains('ve-cell-selected')) cell.classList.add('ve-cell-selected');
    }
  }
  function clearCellSelection() {
    setEditingCell(null);
    selectedCellsRef.current = new Set();
    activeCellRef.current = null;
    activeTableRef.current = null;
    cellAnchorRef.current = null;
    setTableActive(false);
    setTablePanel(null);
    const host = hostRef.current;
    if (host) for (const cell of Array.from(host.querySelectorAll<HTMLTableCellElement>('.ve-cell-selected'))) cell.classList.remove('ve-cell-selected');
  }
  function clearFigureSelection() {
    if (activeFigureRef.current) activeFigureRef.current.classList.remove('ve-selected');
    activeFigureRef.current = null;
    setFigureActive(false);
    setFigurePreviewMode(false);
  }
  function selectFigure(figure: HTMLElement) {
    if (activeTableRef.current) clearCellSelection();
    if (activeFigureRef.current && activeFigureRef.current !== figure) activeFigureRef.current.classList.remove('ve-selected');
    activeFigureRef.current = figure;
    figure.classList.add('ve-selected');
    activateBlock(figure);
    setFigureActive(true);
    setFigurePreviewMode(figure.dataset.kind === 'figure-preview');
    syncFigureState(figure);
  }
  function syncTableState(table: HTMLTableElement, cell: HTMLTableCellElement) {
    const block = table.closest<HTMLElement>('.ve-table-block');
    if (!block) return;
    if (activeFigureRef.current) clearFigureSelection();
    const cells = targetCells();
    const selection = window.getSelection();
    const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
    // A caret, Tab-selected contents and grid selections address whole cells.
    // An explicit substring in a single cell retains ordinary text commands.
    const partialText = cells.length === 1 && cells[0] === cell && !!range && !range.collapsed &&
      cell.contains(range.commonAncestorContainer) && range.toString() !== cell.textContent;
    if (partialText) setFormat(readFormat(range.startContainer));
    else {
      const common = (key: string) => cells.every(c => c.dataset[key] === cells[0].dataset[key]) ? cells[0]?.dataset[key] : undefined;
      setFormat({
        bold: common('bold') === 'true', italic: common('italic') === 'true', underline: common('underline') === 'true',
        font: common('font') || '', size: common('size') || '',
        color: colorHex(common('color') || '#000000'), bg: colorHex(common('bg') || '#ffffff'),
      });
    }
    setTableSpan(block.dataset.span === 'true');
    setRowHeight((cell.parentElement?.dataset.height || '').replace(/cm$/, ''));
    setTableUi(current => ({
      ...current,
      ...columnField(table, cell, current.unit),
      partialText,
      align: (cell.dataset.align as TableUi['align']) || '', valign: (cell.dataset.valign as TableUi['valign']) || '',
    }));
    setBorders(selectionBorderState(table, block));
  }
  function captionArgument(source: string) {
    const match = /\\(?:caption|topcaption|bottomcaption)\b/.exec(source);
    if (!match) return;
    let at = match.index + match[0].length;
    while (at < source.length && /\s/.test(source[at])) at++;
    if (source[at] === '[') {
      let depth = 0, i = at;
      for (; i < source.length; i++) {
        const c = source[i];
        if (c === '\\') { i++; continue; }
        if (c === '{') depth++;
        else if (c === '}' && depth > 0) depth--;
        else if (c === ']' && depth === 0) break;
      }
      at = i + 1;
      while (at < source.length && /\s/.test(source[at])) at++;
    }
    if (source[at] !== '{') return;
    const contentStart = at + 1;
    let depth = 0;
    for (let i = at; i < source.length; i++) {
      const c = source[i];
      if (c === '\\') { i++; continue; }
      if (c === '{') depth++;
      else if (c === '}' && --depth === 0) return { start: contentStart, content: source.slice(contentStart, i) };
    }
  }
  function sourceAt(parsed: ParsedVisualDocument, node: Node, clientPoint?: { x: number; y: number }) {
    const host = hostRef.current;
    if (!host || !parsed || !node || !host.contains(node)) return null;
    let startElement = node instanceof Element ? node : node.parentElement;
    const blockEl = startElement?.closest<HTMLElement>('.ve-block') ?? null;
    if (!blockEl) return null;
    if (node instanceof Element) {
      const selection = window.getSelection();
      const offset = selection?.anchorNode === node ? selection.anchorOffset : 0;
      const child = node.childNodes[Math.min(offset, Math.max(0, node.childNodes.length - 1))] ?? node.childNodes[offset - 1];
      if (child?.nodeType === Node.TEXT_NODE) {
        node = child;
        startElement = node.parentElement;
      } else if (child instanceof Element) {
        const textNode = document.createTreeWalker(child, NodeFilter.SHOW_TEXT).nextNode();
        if (textNode) {
          node = textNode;
          startElement = child;
        }
      }
    }
    const base = parsed.blocks.find(block => block.id === blockEl.dataset.blockId);
    if (!base || base.start < 0) return null;
    const state = parsed.files[base.file];
    if (!state) return null;
    const countLines = (at: number) => state.text.slice(0, at).split('\n').length - 1;
    const startLine = countLines(base.start);
    const source = state.text.slice(base.start, base.end);
    let targetLine = startLine;
    let picked: [number, number] | undefined;
    // Look for the clicked word in the block's original source to land on its line.
    let word = '';
    let tokenFrom = 0;
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent || '';
      const selection = window.getSelection();
      const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
      const offset = range?.startContainer === node ? range.startOffset : 0;
      let from = Math.min(offset, text.length), to = from;
      while (from > 0 && /[\p{L}\p{N}]/u.test(text[from - 1])) from--;
      while (to < text.length && /[\p{L}\p{N}]/u.test(text[to])) to++;
      word = text.slice(from, to);
      if (!word && clientPoint) {
        const caret = document.caretRangeFromPoint?.(clientPoint.x, clientPoint.y);
        if (caret?.startContainer === node) {
          from = caret.startOffset; to = from;
          while (from > 0 && /[\p{L}\p{N}]/u.test(text[from - 1])) from--;
          while (to < text.length && /[\p{L}\p{N}]/u.test(text[to])) to++;
          word = text.slice(from, to);
        }
      }
      tokenFrom = from;
    }
    const filePosition = (absolute: number): [number, number] => {
      const pos = absolute - (state.text.slice(0, absolute).match(/\r\n/g)?.length ?? 0);
      return [pos, pos + word.length];
    };
    // References, symbols, formulas and footnotes keep their complete source
    // command in data-latex. Match that command in the block source instead of
    // looking for its printed label (which may be generated by TeX).
    const inline = startElement?.closest<HTMLElement>('[data-latex]');
    if (inline && blockEl.contains(inline) && !inline.classList.contains('ve-block') &&
        !inline.closest('.ve-raw, [data-printed-statement]')) {
      const latex = inline.dataset.latex || '';
      const inlineElements = Array.from(blockEl.querySelectorAll<HTMLElement>('[data-latex]'))
        .filter(item => !item.classList.contains('ve-block') && !item.closest('.ve-raw, [data-printed-statement]'));
      const index = inlineElements.indexOf(inline);
      const occurrence = index < 0 ? 0 : inlineElements.slice(0, index + 1).filter(item => item.dataset.latex === latex).length - 1;
      const hits: number[] = [];
      for (let at = source.indexOf(latex); at >= 0 && latex; at = source.indexOf(latex, at + latex.length)) hits.push(at);
      if (hits.length) {
        const at = hits[Math.min(occurrence, hits.length - 1)];
        const inner = word ? latex.indexOf(word) : -1;
        const length = inner >= 0 ? word.length : latex.length;
        const absolute = base.start + at + (inner >= 0 ? inner : 0);
        targetLine = countLines(absolute);
        const selected = filePosition(absolute);
        picked = inner >= 0 ? selected : [selected[0], selected[0] + length];
        return { file: base.file, lines: [targetLine, targetLine + 1] as [number, number], word: picked, key: `${base.file}:${targetLine}:${picked?.[0] ?? ''}` };
      }
    }
    if (word) {
      const item = startElement?.closest('li');
      const printed = startElement?.closest<HTMLElement>(PRINTED_TEXT_SELECTOR);
      // Captions and theorem bodies have generated prefixes/labels outside
      // their editable text. Match words inside the corresponding source
      // argument/body instead of counting similar words in the wrapper.
      let windowStart = 0, windowSource = source, windowLine = startLine;
      const caption = startElement?.closest('.ve-figure-caption, .ve-table-caption');
      if (caption) {
        const argument = captionArgument(source);
        if (argument) {
          windowStart = argument.start;
          windowSource = argument.content;
          windowLine = countLines(base.start + windowStart);
        }
      } else if (base.kind === 'statement' && base.statement) {
        windowStart = base.statement.open.length;
        windowSource = base.statement.body;
        windowLine = countLines(base.start + windowStart);
      }
      if (printed) {
        const prefix = document.createRange();
        prefix.selectNodeContents(item ?? printed);
        prefix.setEnd(node, tokenFrom);
        const items = item ? Array.from(windowSource.matchAll(/\\item\b/g)) : [];
        const i = item ? Array.from(blockEl.children).indexOf(item) : -1;
        const sliceStart = items[i]?.index ?? 0;
        const at = sourceWordOffset(windowSource.slice(sliceStart, items[i + 1]?.index), word, prefix.toString());
        if (at !== undefined) {
          const absolute = base.start + windowStart + sliceStart + at;
          targetLine = countLines(absolute);
          // The docked editor normalizes CRLF to LF.
          const pos = absolute - (state.text.slice(0, absolute).match(/\r\n/g)?.length ?? 0);
          picked = [pos, pos + word.length];
          // Match the full token to disambiguate repeated occurrences, then
          // highlight just the selected segment within unspaced CJK text.
          const selection = window.getSelection();
          const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
          if (range && !range.collapsed && range.startContainer === node && range.endContainer === node &&
              range.startOffset >= tokenFrom && range.endOffset <= tokenFrom + word.length &&
              /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(word))
            picked = [pos + range.startOffset - tokenFrom, pos + range.endOffset - tokenFrom];
        }
      }
      if (!picked && word.length > 1) {
        const index = windowSource.split('\n').findIndex(line => line.includes(word));
        if (index >= 0) targetLine = windowLine + index;
        else if (base.kind === 'table' || base.kind === 'figure' || base.kind === 'statement') targetLine = windowLine;
      }
    }
    return { file: base.file, lines: [targetLine, targetLine + 1] as [number, number], word: picked, key: `${base.file}:${targetLine}:${picked?.[0] ?? ''}` };
  }
  function queueLocate(node: Node | null, clientPoint?: { x: number; y: number }) {
    if (!node || !onSourcePreviewRef.current) return;
    clearTimeout(locateTimerRef.current);
    // Native selection can land in a transparent, unplaced block behind the PDF.
    const owner = node instanceof Element ? node : node.parentElement;
    if (owner?.closest('.ve-page[data-layout=pdf] > .ve-block[data-placed=false]:not(.ve-modified)')) return;
    locateTimerRef.current = setTimeout(() => {
      if (copyRef.current?.contains(window.getSelection()?.anchorNode ?? null)) return;
      if (!node.isConnected || !parsedRef.current) return;
      // Preamble edits and inserted blocks move the line numbers. Resolve the
      // selection and the source pane text from the very same revision.
      const source = dirtyRef.current ? liveSource() : savedDraftRef.current;
      if (!source) return;
      const target = sourceAt(source, node, clientPoint);
      if (!target) return;
      const text = source.files[target.file].text;
      if (target.key === lastLocateRef.current?.key && text === lastLocateRef.current.text) return;
      lastLocateRef.current = { key: target.key, text };
      onLocateRef.current?.();
      onSourcePreviewRef.current?.({ file: target.file, text, lines: target.lines, word: target.word });
    }, 90);
  }
  function syncFigureState(figure: HTMLElement) {
    setFigureUi({
      align: (figure.dataset.align as FigureUi['align']) || 'center',
      marginTop: figure.dataset.marginTop || '', marginBottom: figure.dataset.marginBottom || '',
      span: figure.dataset.span === 'true', path: figure.dataset.path || '',
    });
  }
  // Keep the docked source pane in step with object edits before saving.
  function previewBlockSource(element: HTMLElement) {
    const callback = onSourcePreviewRef.current;
    if (!callback || !parsedRef.current || !element.isConnected) return;
    const source = liveSource();
    const block = source.blocks.find(block => block.id === element.dataset.blockId);
    if (!block || block.start < 0) return;
    const text = source.files[block.file].text;
    const startLine = countSourceLines(text, block.start);
    lastLocateRef.current = null;
    callback({ file: block.file, text, lines: [startLine, Math.max(startLine + 1, countSourceLines(text, block.end))] });
  }
  function scheduleBlockSourcePreview(element: HTMLElement) {
    if (!onSourcePreviewRef.current) return;
    clearTimeout(locateTimerRef.current);
    if (sourcePreviewFrameRef.current !== undefined) cancelAnimationFrame(sourcePreviewFrameRef.current);
    sourcePreviewFrameRef.current = requestAnimationFrame(() => previewBlockSource(element));
  }
  function paintTableBorders(block: HTMLElement) {
    const table = block.querySelector<HTMLTableElement>('table');
    if (!table) return;
    const booktabs = block.dataset.booktabs === 'true';
    const state: BorderState = {
      top: table.dataset.borderTop === '1', bottom: table.dataset.borderBottom === '1', left: table.dataset.borderLeft === '1', right: table.dataset.borderRight === '1',
      innerH: table.dataset.borderInnerH === '1', innerV: table.dataset.borderInnerV === '1',
      style: block.dataset.borderStyle || 'solid', width: block.dataset.borderWidth || '1px', color: block.dataset.borderColor ?? '#444444', booktabs,
    };
    const rows = Array.from(table.rows);
    const sideDatasets = { top: 'borderTop', bottom: 'borderBottom', left: 'borderLeft', right: 'borderRight' } as const;
    rows.forEach((row, r) => {
      Array.from(row.cells).forEach((cell, c) => {
        const first = r === 0, last = r === rows.length - 1, left = c === 0, right = c === row.cells.length - 1;
        let top = first ? state.top : state.innerH;
        let bottom = last ? state.bottom : state.innerH;
        let leftEdge = left ? state.left : state.innerV;
        let rightEdge = right ? state.right : state.innerV;
        let style = state.style, width = state.width, color = state.color || 'currentColor';
        if (booktabs) {
          leftEdge = false; rightEdge = false;
          top = first && state.top !== false; bottom = last && state.bottom !== false;
          style = 'solid'; width = first || last ? '1.5pt' : '1pt'; color = 'currentColor';
        }
        const border = (side: keyof typeof sideDatasets, defaultOn: boolean) => {
          const raw = cell.dataset[sideDatasets[side]];
          if (raw === '0') return 'none';
          if (!(raw === '1' ? true : defaultOn)) return 'none';
          if (raw === '1' && !defaultOn) return `${state.width} ${state.style} ${state.color || 'currentColor'}`;
          return `${width} ${style} ${color}`;
        };
        cell.style.borderTop = border('top', top);
        cell.style.borderBottom = border('bottom', bottom || (booktabs && first && rows.length > 1));
        cell.style.borderLeft = border('left', leftEdge);
        cell.style.borderRight = border('right', rightEdge);
      });
    });
  }

  // ---- Formatting ----
  function opaqueInline(host: HTMLElement, node: Node): HTMLElement | null {
    const el = (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>('[data-latex]');
    if (!el || el === host || !host.contains(el) || el.classList.contains('ve-block') || el.closest('.ve-raw')) return null;
    return el.closest(EDITABLE_SELECTOR) ? el : null;
  }
  function expandLockedRange(host: HTMLElement, range: Range) {
    const startObject = opaqueInline(host, range.startContainer);
    const endObject = opaqueInline(host, range.endContainer);
    if (!startObject && !endObject) return range;
    const next = range.cloneRange();
    // A formatting command wraps a whole citation, reference, formula or
    // footnote. Selecting only part of its rendered text still addresses the
    // complete opaque object instead of wrapping tags inside data-latex.
    if (endObject) next.setEndAfter(endObject);
    if (startObject) next.setStartBefore(startObject);
    return next;
  }
  function getRange(): Range | null {
    const host = hostRef.current;
    if (!host) return null;
    const selection = window.getSelection();
    let range = selection?.rangeCount ? selection.getRangeAt(0) : null;
    if (!range || !host.contains(range.commonAncestorContainer)) {
      range = savedRangeRef.current;
      if (range && host.contains(range.commonAncestorContainer)) restoreSelection(range);
      else return null;
    }
    range = expandLockedRange(host, range);
    return range.collapsed ? null : range;
  }
  function applyInline(make: () => HTMLElement, mark = markDirty) {
    const host = hostRef.current, range = getRange();
    if (!host || !range) return;
    const targets = selectedEditableElements(host, range);
    if (!targets.length) return;
    let last: HTMLElement | null = null;
    for (const target of targets) {
      const wrapper = make();
      last = wrapRange(target.range, wrapper);
    }
    if (last) {
      const next = selectNodeContents(last);
      if (next) savedRangeRef.current = next.cloneRange();
    }
    refreshFormat(); mark();
  }
  function toggleFormat(command: 'bold' | 'italic' | 'underline', tag: string) {
    if (formatCells) {
      const next = !targetCells().every(cell => cell.dataset[command] === 'true');
      const styles = command === 'bold' ? { fontWeight: next ? '700' : '' }
        : command === 'italic' ? { fontStyle: next ? 'italic' : '' } : { textDecoration: next ? 'underline' : '' };
      applyCellStyle(styles, { [command]: next ? 'true' : null });
      return;
    }
    // Native editing toggles a typing style at a collapsed caret and splits
    // an existing formatting run when only its middle is selected.
    const range = getRange();
    const selection = window.getSelection();
    if (!selection?.anchorNode || !hostRef.current?.contains(selection.anchorNode)) return;
    const cell = activeCell();
    if (cell?.dataset[command] && range && cell.contains(range.commonAncestorContainer)) {
      // The native editor can split an inline run, but cannot remove a
      // style inherited from the cell. Move it inside without losing the range.
      const { startContainer, startOffset, endContainer, endOffset } = range;
      const wrapper = document.createElement(tag);
      wrapper.append(...cell.childNodes);
      cell.append(wrapper);
      delete cell.dataset[command];
      if (command === 'underline') delete cell.dataset.sourceUnderline;
      if (command === 'italic') delete cell.dataset.sourceItalic;
      cell.style[command === 'bold' ? 'fontWeight' : command === 'italic' ? 'fontStyle' : 'textDecoration'] = '';
      range.setStart(startContainer === cell ? wrapper : startContainer, startOffset);
      range.setEnd(endContainer === cell ? wrapper : endContainer, endOffset);
      restoreSelection(range);
    }
    if (!range || readFormat(range.startContainer)[command]) {
      const before = editRef.current;
      if (document.execCommand(command) && range && before === editRef.current) markDirty();
      refreshFormat();
      return;
    }
    applyInline(() => document.createElement(tag));
  }
  function formatBold() { toggleFormat('bold', 'strong'); }
  function formatItalic() { toggleFormat('italic', 'em'); }
  function formatUnderline() { toggleFormat('underline', 'u'); }
  function applyFont(font: string) {
    const family = fontFamily(font);
    if (formatCells) return applyCellStyle({ fontFamily: family }, { font: font || null });
    if (!font) return clearInlineType('font');
    applyInline(() => { const span = document.createElement('span'); span.dataset.font = font; span.style.fontFamily = family; return span; });
  }
  function applySize(size: string) {
    if (formatCells) return applyCellStyle({ fontSize: size }, { size: size || null });
    if (!size) return clearInlineType('size');
    applyInline(() => { const span = document.createElement('span'); span.dataset.size = size; span.style.fontSize = size; return span; });
  }
  function applyColor(color: string | null) {
    if (formatCells) return applyCellStyle({ color: color || '' }, { color });
    const host = hostRef.current, range = getRange();
    if (!host || !range) return;
    let next: Range | undefined;
    for (const target of selectedEditableElements(host, range)) {
      const part = recolorText(target.el, target.range, color);
      if (!part) continue;
      if (!next) next = part;
      else next.setEnd(part.endContainer, part.endOffset);
    }
    if (!next) return;
    restoreSelection(next);
    savedRangeRef.current = next.cloneRange();
    refreshFormat();
    markDirty();
  }
  function applyBg(color: string | null) {
    if (!color) { clearInlineType('bg'); return; }
    applyInline(() => { const span = document.createElement('span'); span.dataset.bg = color; span.style.backgroundColor = color; span.style.borderRadius = '2px'; return span; });
  }
  function clearInlineType(kind: 'font' | 'size' | 'bg') {
    const host = hostRef.current, range = getRange();
    if (!host || !range) return;
    for (const target of selectedEditableElements(host, range)) {
      const fragment = target.range.extractContents();
      const clean = (node: Node): Node => {
        const el = node instanceof HTMLElement ? node : null;
        if (el && ['span', 'font'].includes(el.tagName.toLowerCase())) {
          const attr = kind;
          if (el.dataset[attr] !== undefined) {
            const wrap = document.createElement('span');
            for (const child of Array.from(el.childNodes)) wrap.appendChild(clean(child));
            return wrap;
          }
        }
        if (el) { const clone = el.cloneNode(false); for (const child of Array.from(el.childNodes)) clone.appendChild(clean(child)); return clone; }
        return node.cloneNode(true);
      };
      const cleaned = document.createDocumentFragment();
      for (const child of Array.from(fragment.childNodes)) cleaned.appendChild(clean(child));
      target.range.insertNode(cleaned);
    }
    markDirty();
  }
  function clearFormatting() {
    const host = hostRef.current, range = getRange();
    if (!host || !range) return;
    for (const { el, range: part } of selectedEditableElements(host, range)) {
      // Splitting at the editable root also removes formatting inherited
      // from an enclosing run. Preserve the original runs on either side.
      const before = part.cloneRange(), after = part.cloneRange();
      before.collapse(true); before.setStart(el, 0);
      after.collapse(false); after.setEnd(el, el.childNodes.length);
      const outside = (piece: Range) => {
        const fragment = piece.cloneContents();
        if (!fragment.textContent && !fragment.querySelector('br, [data-latex]')) return document.createDocumentFragment();
        if (!(el instanceof HTMLTableCellElement)) return fragment;
        const data = el.dataset;
        return wrapFormattedFragment(fragment, {
          bold: data.bold === 'true', italic: data.italic === 'true', underline: data.underline === 'true',
          font: data.font || '', size: data.size || '', color: data.color,
        });
      };
      const left = outside(before), right = outside(after);
      const cleared = stripInlineFormatting(part.cloneContents());
      if (el instanceof HTMLTableCellElement) {
        for (const name of ['font', 'size', 'color', 'sourceColor', 'bold', 'italic', 'sourceItalic', 'underline', 'sourceUnderline']) delete el.dataset[name];
        Object.assign(el.style, { fontFamily: '', fontSize: '', color: '', fontWeight: '', fontStyle: '', textDecoration: '' });
      }
      el.replaceChildren(left);
      const start = el.childNodes.length;
      el.append(cleared);
      const end = el.childNodes.length;
      el.append(right);
      part.setStart(el, start);
      part.setEnd(el, end);
      restoreSelection(part);
      savedRangeRef.current = part.cloneRange();
    }
    setFormat(EMPTY_FORMAT); markDirty();
  }

  // ---- Format painter ----
  function captureTextFormat(node: Node | null): PaintedText | null {
    const el = node instanceof Element ? node : node?.parentElement;
    if (!el?.closest('.ve-block')) return null;
    const colorEl = el.closest<HTMLElement>('[data-color]');
    const bgEl = el.closest<HTMLElement>('[data-bg]');
    return {
      bold: Boolean(el.closest('strong,b')), italic: Boolean(el.closest('em,i')), underline: Boolean(el.closest('u')),
      font: el.closest<HTMLElement>('[data-font]')?.dataset.font || '',
      size: el.closest<HTMLElement>('[data-size]')?.dataset.size || '',
      color: colorEl?.dataset.color ? colorHex(colorEl.dataset.color) : undefined,
      bg: bgEl?.dataset.bg ? colorHex(bgEl.dataset.bg) : undefined,
    };
  }
  function captureCellFormat(cell: HTMLTableCellElement): PaintedCell {
    return {
      bg: cell.dataset.bg || (cell.style.backgroundColor ? colorHex(cell.style.backgroundColor) : undefined),
      color: cell.dataset.color || (cell.style.color ? colorHex(cell.style.color) : undefined),
      font: cell.dataset.font || undefined, size: cell.dataset.size || undefined,
      bold: cell.dataset.bold === 'true' || undefined, italic: cell.dataset.italic === 'true' || undefined,
      underline: cell.dataset.underline === 'true' || undefined,
      align: (cell.dataset.align as TableUi['align']) || undefined,
      valign: (cell.dataset.valign as TableUi['valign']) || undefined,
    };
  }
  function toggleFormatPainter() {
    if (painter) { setPainter(null); setMessage(''); return; }
    const selection = window.getSelection();
    const cell = activeCell();
    if (formatCells && cell) {
      setPainter({ mode: 'cell', cell: captureCellFormat(cell) });
      setMessage(t('Select a cell to apply the formatting'));
      return;
    }
    const range = getRange();
    if (!range) { setMessage(t('Select formatted text or a table cell first')); return; }
    const format = captureTextFormat(selection?.anchorNode || range.startContainer);
    if (!format) { setMessage(t('Select formatted text or a table cell first')); return; }
    setPainter({ mode: 'text', text: format });
    setMessage(t('Select text to apply the formatting'));
  }
  function wrapFormattedFragment(fragment: DocumentFragment, format: PaintedText): Node {
    let node: Node = fragment;
    const wrap = (el: HTMLElement) => { el.appendChild(node); node = el; };
    if (format.bold) wrap(document.createElement('strong'));
    if (format.italic) wrap(document.createElement('em'));
    if (format.underline) wrap(document.createElement('u'));
    if (format.font) { const span = document.createElement('span'); span.dataset.font = format.font; span.style.fontFamily = fontFamily(format.font); wrap(span); }
    if (format.size) { const span = document.createElement('span'); span.dataset.size = format.size; span.style.fontSize = format.size; wrap(span); }
    if (format.color) { const span = document.createElement('span'); span.dataset.color = format.color; span.style.color = format.color; wrap(span); }
    if (format.bg) { const span = document.createElement('span'); span.dataset.bg = format.bg; span.style.backgroundColor = format.bg; span.style.borderRadius = '2px'; wrap(span); }
    return node;
  }
  function applyPaintedText(format: PaintedText) {
    const host = hostRef.current, range = getRange();
    if (!host || !range) return false;
    for (const target of selectedEditableElements(host, range)) {
      const fragment = target.range.extractContents();
      const cleared = stripInlineFormatting(fragment);
      const wrapped = wrapFormattedFragment(cleared, format);
      target.range.insertNode(wrapped);
    }
    setPainter(null); setMessage(''); markDirty(); refreshFormat();
    return true;
  }
  function applyPaintedCell(format: PaintedCell) {
    const table = activeTable(); if (!table) return false;
    const cells = targetCells(); if (!cells.length) return false;
    for (const cell of cells) {
      cell.removeAttribute('style');
      for (const key of ['bg', 'color', 'sourceColor', 'font', 'size', 'bold', 'italic', 'sourceItalic', 'underline', 'sourceUnderline', 'align', 'valign']) delete cell.dataset[key];
      if (format.bg) { cell.dataset.bg = format.bg; cell.style.backgroundColor = format.bg; }
      if (format.color) { cell.dataset.color = format.color; cell.style.color = format.color; }
      if (format.font) { cell.dataset.font = format.font; cell.style.fontFamily = fontFamily(format.font); }
      if (format.size) { cell.dataset.size = format.size; cell.style.fontSize = format.size; }
      if (format.bold) { cell.dataset.bold = 'true'; cell.style.fontWeight = '700'; }
      if (format.italic) { cell.dataset.italic = 'true'; cell.style.fontStyle = 'italic'; }
      if (format.underline) { cell.dataset.underline = 'true'; cell.style.textDecoration = 'underline'; }
      if (format.align) { cell.dataset.align = format.align; cell.style.textAlign = format.align; }
      if (format.valign) { cell.dataset.valign = format.valign; cell.style.verticalAlign = format.valign; }
    }
    afterCellFormat(table, cells);
    setPainter(null); setMessage('');
    return true;
  }

  // ---- Block splitting and paragraph editing ----
  function placementStyle(element: HTMLElement, reference: HTMLElement | null) {
    const host = hostRef.current;
    if (!host) return;
    if (host.dataset.layout !== 'pdf') { element.style.position = ''; element.style.left = ''; element.style.top = ''; element.style.width = ''; return; }
    const fallbackWidth = parseFloat(host.dataset.textWidth || '') || 520;
    let left = Math.max(24, (parseFloat(host.style.width || '') - fallbackWidth) / 2);
    let top = 72;
    let width = fallbackWidth;
    if (reference instanceof HTMLElement && reference.classList.contains('ve-block')) {
      left = parseFloat(reference.style.left) || left;
      width = parseFloat(reference.style.width) || width;
      top = (parseFloat(reference.style.top) || 0) + (reference.offsetHeight || 0) + 16;
    }
    element.style.position = 'absolute';
    element.style.left = `${left}px`;
    element.style.top = `${top}px`;
    element.style.width = `${width}px`;
    element.style.height = '';
    element.style.maxHeight = '';
    element.style.overflow = '';
    element.style.margin = '0';
    element.style.zIndex = '12';
    element.dataset.placed = 'false';
    const needed = top + (element.offsetHeight || 80) + 24;
    const current = parseFloat(host.style.height) || 0;
    if (needed > current) {
      const scale = host.offsetWidth ? host.getBoundingClientRect().width / host.offsetWidth : 1;
      host.style.height = `${needed}px`;
      if (stageRef.current) stageRef.current.style.height = `${needed * scale}px`;
    }
  }
  function placeNewBlock(element: HTMLElement, reference: HTMLElement | null) {
    for (const child of Array.from(hostRef.current?.children || [])) {
      if (child !== element && child.classList.contains('ve-block')) child.classList.remove('ve-active');
    }
    placementStyle(element, reference);
    element.classList.add('ve-active');
  }
  function splitBlock(block: HTMLElement, range: Range) {
    range.deleteContents();
    const after = document.createRange();
    after.selectNodeContents(block);
    after.setStart(range.endContainer, range.endOffset);
    const fragment = after.extractContents();
    const next = document.createElement('p');
    next.className = 've-block ve-paragraph';
    next.dataset.blockId = newId();
    next.dataset.kind = 'paragraph';
    next.appendChild(fragment);
    if (!next.textContent && !next.querySelector('br')) next.appendChild(document.createElement('br'));
    block.after(next);
    placeNewBlock(next, block);
    placeCaret(next, true);
    markDirty();
  }
  function mergeBlocks(target: HTMLElement, source: HTMLElement, atEnd: boolean) {
    const marker = document.createRange();
    marker.selectNodeContents(target);
    marker.collapse(!atEnd);
    if (atEnd) {
      while (source.firstChild) target.appendChild(source.firstChild);
    } else {
      const first = source.firstChild;
      const before = document.createRange();
      before.setStart(target, 0);
      before.collapse(true);
      const inserted: Node[] = [];
      while (source.firstChild) { inserted.push(source.firstChild); target.insertBefore(source.firstChild, target.firstChild); }
      if (first) { before.setStartBefore(inserted[0] ?? target.firstChild ?? target); before.collapse(true); }
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(before);
      source.remove();
      markDirty();
      return;
    }
    const selection = window.getSelection();
    const caret = document.createRange();
    caret.selectNodeContents(target);
    caret.collapse(false);
    if (atEnd && source.previousSibling === target) { /* marker not needed */ }
    selection?.removeAllRanges();
    selection?.addRange(caret);
    source.remove();
    markDirty();
  }
  function caretAtBoundary(block: HTMLElement, range: Range, at: 'start' | 'end') {
    if (!range.collapsed) return false;
    const probe = document.createRange();
    probe.selectNodeContents(block);
    if (at === 'start') probe.setEnd(range.startContainer, range.startOffset);
    else probe.setStart(range.endContainer, range.endOffset);
    return !probe.toString().replace(/​/g, '').trim() && !probe.cloneContents().querySelector('br,img,[contenteditable=false]');
  }
  function onKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    const host = hostRef.current;
    if (!host) return;
    if (event.nativeEvent.isComposing || composingRef.current || (event.key === 'Enter' && event.nativeEvent.keyCode === 229)) return;
    if (event.key === 'Escape' && painterRef.current) { event.preventDefault(); setPainter(null); setMessage(''); return; }
    const mod = event.ctrlKey || event.metaKey;
    if (mod && ['z', 'y'].includes(event.key.toLowerCase())) {
      event.preventDefault();
      stepHistory(event.shiftKey || event.key.toLowerCase() === 'y');
      return;
    }
    if (mod && event.key.toLowerCase() === 's') { event.preventDefault(); void save(); return; }
    if (mod && ['b', 'i', 'u'].includes(event.key.toLowerCase())) {
      event.preventDefault();
      if (event.key.toLowerCase() === 'b') formatBold();
      else if (event.key.toLowerCase() === 'i') formatItalic();
      else formatUnderline();
      return;
    }
    const figure = figureBlock();
    if (figure && !(event.target as Element).closest('.ve-figure-caption')) {
      if (event.key === 'Enter' && !mod && figure.dataset.kind === 'figure') { event.preventDefault(); insertParagraph(); return; }
      if (event.key === 'Backspace' || event.key === 'Delete') { event.preventDefault(); deleteFigure(); return; }
      if (event.key === 'Escape') { event.preventDefault(); clearFigureSelection(); return; }
      if (!mod && figure.dataset.kind === 'figure' && ['ArrowLeft', 'ArrowRight', 'ArrowDown', 'ArrowUp'].includes(event.key)) {
        event.preventDefault();
        const step = event.shiftKey ? 10 : 1;
        const clearance = placementsRef.current.get(figure.dataset.blockId || '')?.imageClearance ?? Infinity;
        changeGraphic(figure, { move: {
          dx: event.key === 'ArrowRight' ? step : event.key === 'ArrowLeft' ? -step : 0,
          dy: event.key === 'ArrowDown' ? step : event.key === 'ArrowUp' ? -Math.min(step, clearance) : 0,
        } });
        return;
      }
    }
    const currentCell = activeCell();
    if (currentCell && !mod && !event.altKey && selectedCellsRef.current.size === 1) {
      if (event.key === 'Escape') { event.preventDefault(); clearCellSelection(); return; }
      const open = event.key === 'F2' || (event.key === 'Enter' && !event.shiftKey);
      if (open || (event.key.length === 1 && window.getSelection()?.isCollapsed && !currentCell.classList.contains('ve-cell-pending'))) {
        event.preventDefault();
        openCellEditor(open ? undefined : event.key);
        return;
      }
    }
    if (event.key === 'Delete' && selectedCellsRef.current.size > 1) {
      event.preventDefault();
      for (const cell of selectedCellsRef.current) cell.replaceChildren(document.createElement('br'));
      const table = activeTable();
      if (table) afterTableChange(table);
      return;
    }
    const selection = window.getSelection();
    if (!selection?.rangeCount) return;
    const range = selection.getRangeAt(0);
    const target = selection.anchorNode instanceof Element ? selection.anchorNode : selection.anchorNode?.parentElement;
    const cell = target?.closest<HTMLTableCellElement>('td,th');
    if (event.key === 'Enter' && cell && host.contains(cell)) {
      event.preventDefault();
      insertLineBreak(range);
      markDirty(); return;
    }
    if (event.key === 'Tab' && cell && host.contains(cell)) {
      event.preventDefault();
      moveTableCell(cell, event.shiftKey);
      return;
    }
    const caption = target?.closest<HTMLElement>('.ve-figure-caption, .ve-table-caption');
    if (event.key === 'Enter' && caption) {
      event.preventDefault();
      const block = caption.closest<HTMLElement>('.ve-block');
      if (!event.shiftKey && range.collapsed && caretAtBoundary(caption, range, 'end') && block) {
        activateBlock(block);
        insertParagraph();
      } else {
        insertLineBreak(range);
        markDirty();
      }
      return;
    }
    const editable = closestEditable(selection.anchorNode);
    if (!editable || !host.contains(editable)) return;
    const printedBlock = editable.matches('li') ? editable.parentElement! : editable;
    if (!mod && !event.altKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight') &&
        printedBlock.style.clipPath && arrowFrame.current === null) {
      const canvas = canvasRef.current;
      if (!canvas || !printedBlock.contains(selection.focusNode)) return;
      // Consecutive arrows in one frame share the original visible area,
      // even when the final selection has returned to its starting point.
      const { scrollTop } = canvas;
      arrowFrame.current = requestAnimationFrame(() => {
        arrowFrame.current = null;
        if (!canvas.isConnected || canvas.scrollTop === scrollTop || !host.contains(document.activeElement)) return;
        if (printedFocusWasVisible(printedBlock, selection, canvas, scrollTop)) canvas.scrollTop = scrollTop;
      });
    }
    if (event.key === 'Enter' && event.shiftKey && editable.matches('p.ve-paragraph, .ve-list > li')) {
      event.preventDefault();
      insertLineBreak(range);
      markDirty();
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey && editable.matches('p.ve-paragraph, .ve-heading')) {
      event.preventDefault();
      splitBlock(editable, range);
      return;
    }
    if (event.key === 'Backspace' && range.collapsed && editable.matches('p.ve-paragraph, .ve-heading') && caretAtBoundary(editable, range, 'start')) {
      const prev = editable.previousElementSibling as HTMLElement | null;
      if (prev && prev.matches('p.ve-paragraph, .ve-heading')) {
        event.preventDefault();
        // Put the caret at the join: end of the previous block after moving nodes.
        const caret = document.createRange();
        caret.selectNodeContents(prev);
        caret.collapse(false);
        joinParagraphs(prev, editable);
        editable.remove();
        selection.removeAllRanges(); selection.addRange(caret);
        markDirty();
      }
      return;
    }
    if (event.key === 'Delete' && range.collapsed && editable.matches('p.ve-paragraph, .ve-heading') && caretAtBoundary(editable, range, 'end')) {
      const next = editable.nextElementSibling as HTMLElement | null;
      if (next && next.matches('p.ve-paragraph, .ve-heading')) {
        event.preventDefault();
        const caret = document.createRange();
        caret.selectNodeContents(editable);
        caret.collapse(false);
        joinParagraphs(editable, next);
        next.remove();
        selection.removeAllRanges(); selection.addRange(caret);
        markDirty();
      }
    }
  }
  function joinParagraphs(target: HTMLElement, source: HTMLElement) {
    // An emptied contenteditable has one placeholder BR. A real trailing
    // Shift+Enter has a text tail (see insertLineBreak), so keep that break.
    const empty = (p: HTMLElement) => p.childNodes.length === 1 && p.firstChild?.nodeName === 'BR';
    if (empty(source)) return;
    if (empty(target)) target.firstChild!.remove();
    while (source.firstChild) target.appendChild(source.firstChild);
  }
  function insertLineBreak(range: Range) {
    const br = document.createElement('br');
    range.deleteContents();
    range.insertNode(br);
    // A trailing <br> in contenteditable is a placeholder that browsers type
    // before; keep a zero-width tail after it so typed text starts on the new
    // line. escapeText removes the marker before saving.
    let tail: Text | null = null;
    const follow = br.nextSibling;
    if (!follow || (follow.nodeType === Node.TEXT_NODE && !follow.textContent)) {
      tail = document.createTextNode('\u200b');
      if (follow) follow.replaceWith(tail); else br.after(tail);
    }
    const next = document.createRange();
    if (tail) next.setStart(tail, tail.length); else next.setStartAfter(br);
    next.collapse(true);
    const selection = window.getSelection();
    selection?.removeAllRanges(); selection?.addRange(next);
    savedRangeRef.current = next.cloneRange();
  }
  function insertPlainText(text: string) {
    const host = hostRef.current;
    const selection = window.getSelection();
    if (!host || !selection?.rangeCount) return;
    const range = selection.getRangeAt(0);
    if (!host.contains(range.commonAncestorContainer) || !closestEditable(range.commonAncestorContainer)) return;
    range.deleteContents();
    const lines = text.split('\n');
    const fragment = document.createDocumentFragment();
    lines.forEach((line, index) => {
      if (index) fragment.appendChild(document.createElement('br'));
      if (line) fragment.appendChild(document.createTextNode(line));
    });
    if (!fragment.childNodes.length) return;
    const last = fragment.lastChild;
    range.insertNode(fragment);
    if (!last) return;
    const next = document.createRange();
    next.setStartAfter(last);
    next.collapse(true);
    selection.removeAllRanges();
    selection.addRange(next);
    savedRangeRef.current = next.cloneRange();
  }
  function onPaste(event: React.ClipboardEvent<HTMLDivElement>) {
    event.preventDefault();
    const host = hostRef.current;
    const selection = window.getSelection();
    const image = Array.from(event.clipboardData.files).find(file => file.type.startsWith('image/'));
    if (image) { void uploadImage(image); return; }
    const anchor = selection?.anchorNode ?? null;
    if (!host || !anchor || !host.contains(anchor) || !closestEditable(anchor)) return;
    const text = event.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n');
    if (!text) return;
    const cell = closestEditable(anchor);
    if (cell?.matches('td') && text.includes('\t')) {
      const table = cell.closest('table')!;
      const grid = tableCellGrid(table);
      const start = grid.find(item => item.cell === cell)!;
      const rows = text.replace(/\n$/, '').split('\n').map(line => line.split('\t'));
      const oldColumns = tableColumnCount(table);
      const columns = rows.reduce((width, values) => Math.max(width, start.col + values.length), oldColumns);
      if (columns > oldColumns) {
        ensureTableColGroup(table, columns);
        for (const row of Array.from(table.rows)) {
          for (let i = oldColumns; i < columns; i++) row.append(emptyTableCell());
        }
      }
      while (table.rows.length < start.row + rows.length) (table.tBodies[0] || table).appendChild(emptyTableRow(columns));
      const selected = new Set<HTMLTableCellElement>();
      for (const item of tableCellGrid(table)) {
        const value = rows[item.row - start.row]?.[item.col - start.col];
        if (value === undefined) continue;
        item.cell.replaceChildren(value || document.createElement('br'));
        selected.add(item.cell);
      }
      selectedCellsRef.current = selected;
      paintCellSelection();
      afterTableChange(table);
      return;
    }
    // Keep pasted line breaks inside the block instead of flattening them.
    insertPlainText(text.replace(/\n+/g, '\n'));
    markDirty();
  }

  // ---- Inserting, selecting and removing blocks ----
  function activeBlock(): HTMLElement | null {
    const selection = window.getSelection();
    let block = figureBlock() || hostRef.current?.querySelector<HTMLElement>('.ve-block.ve-active') || blockOf(selection?.anchorNode || null);
    if (!block && activeCellRef.current) block = blockOf(activeCellRef.current);

    if (block && !block.classList.contains('ve-block')) block = block.closest<HTMLElement>('.ve-block');
    return block && hostRef.current?.contains(block) ? block : null;
  }
  function insertBlockHtml(html: string, focusEditor = false) {
    const host = hostRef.current;
    if (!host) return;
    const current = activeBlock();
    clearFigureSelection();
    clearCellSelection();
    const holder = document.createElement('div');
    holder.innerHTML = html.trim();
    const element = holder.firstElementChild as HTMLElement | null;
    if (!element) return;
    if (current && current.parentElement === host) current.after(element);
    else host.appendChild(element);
    setupFigureMedia(element);
    placeNewBlock(element, current && current.parentElement === host ? current : element.previousElementSibling instanceof HTMLElement ? element.previousElementSibling : null);
    if (focusEditor) {
      const target = element.matches('p.ve-paragraph, .ve-heading') ? element : element.querySelector<HTMLElement>('p.ve-paragraph, .ve-heading, .ve-figure-caption, .ve-table-caption');
      if (target) placeCaret(target, false);
    }
    markDirty();
    return element;
  }
  function newId() { return `n${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`; }
  function insertParagraph() {
    const id = newId();
    const element = insertBlockHtml(`<p class="ve-block ve-paragraph" data-kind="paragraph" data-block-id="${id}"><br></p>`, true);
    if (element) { const range = selectNodeContents(element); if (range) savedRangeRef.current = range.cloneRange(); }
  }
  function insertHeading() {
    const id = newId();
    const command = `\\${headingLevel}`;
    const element = insertBlockHtml(`<h2 class="ve-block ve-heading" data-kind="heading" data-block-id="${id}" data-command="${command}">New section</h2>`, true);
    if (element) { const range = selectNodeContents(element); if (range) savedRangeRef.current = range.cloneRange(); }
  }
  function insertTable() {
    const id = newId();
    const table: VisualTable = {
      env: 'tabular', colSpec: 'ccc', columns: [{ align: 'c' }, { align: 'c' }, { align: 'c' }],
      rows: Array.from({ length: 3 }, () => ({ cells: Array.from({ length: 3 }, () => ({ latex: '', colspan: 1, rowspan: 1 })) })),
      caption: '', centering: true, booktabs: false, borders: { ...DEFAULT_BORDERS },
    };
    const block: VisualBlock = { id, file: mainDocument, start: -1, end: -1, kind: 'table', latex: '', table };
    const parsed = parsedRef.current;
    if (!parsed) return;
    const element = insertBlockHtml(renderVisualDocument(parsed, [block], projectId));
    if (element) {
      paintTableBorders(element);
      const cell = element.querySelector<HTMLTableCellElement>('td');
      if (cell) { activeCellRef.current = cell; activeTableRef.current = cell.closest('table'); selectedCellsRef.current = new Set([cell]); paintCellSelection(); setTableActive(true); syncTableState(activeTableRef.current!, cell); placeCaret(cell, true); }
    }
  }
  // Always-available entry points for table and image editing, so the tools
  // are discoverable without first knowing that a cell or picture can be
  // clicked.
  function openTableTools() {
    const host = hostRef.current;
    if (!host) return;
    let cell = activeCell();
    if (!cell) {
      const first = host.querySelector<HTMLTableCellElement>('.ve-table td');
      if (first) {
        cell = first;
        activeCellRef.current = first;
        activeTableRef.current = first.closest('table');
        selectedCellsRef.current = new Set([first]);
        paintCellSelection();
        setTableActive(true);
        if (activeTableRef.current) syncTableState(activeTableRef.current, first);
        first.scrollIntoView({ block: 'center' });
        first.focus({ preventScroll: true });
      }
    }
    if (cell) setTablePanel(panel => panel ? null : 'columns');
    else { insertTable(); setTablePanel('columns'); }
  }
  function openImageTools() {
    const host = hostRef.current;
    if (!host) return;
    const figure = host.querySelector<HTMLElement>('.ve-figure');
    if (figure) {
      selectFigure(figure);
      figure.scrollIntoView({ block: 'center', behavior: 'smooth' });
      return;
    }
    setPrompt({ title: t('Insert image path'), value: '', hint: t('Path relative to the document folder, e.g. figures/plot.png'), apply: value => { if (value.trim()) insertFigure(value.trim()); } });
  }
  function askImagePath(onApply: (path: string) => void, title = t('Insert image')) {
    setPrompt({ title, value: '', hint: t('Path relative to the document folder, e.g. figures/plot.png'), apply: onApply });
  }
  function insertFigure(path: string) {
    const id = newId();
    const figure: VisualFigure = { env: 'figure', path, lock: true, align: 'center', caption: '', span: false };
    const block: VisualBlock = { id, file: mainDocument, start: -1, end: -1, kind: 'figure', latex: '', figure };
    const parsed = parsedRef.current;
    if (!parsed) return;
    insertBlockHtml(renderVisualDocument(parsed, [block], projectId));
  }
  async function uploadImage(file: File, replaceFigure?: HTMLElement) {
    try {
      setMessage(t('Uploading image…'));
      const form = new FormData();
      form.append('files', file, encodeURIComponent(file.name));
      const result = await api<{ uploaded?: string[] }>(`/projects/${projectId}/files/upload`, form);
      const path = result.uploaded?.[0] || file.name;
      if (replaceFigure) {
        replaceFigure.dataset.path = path;
        const frame = replaceFigure.querySelector<HTMLElement>('.ve-figure-frame');
        const old = frame?.querySelector('.ve-figure-img, .ve-figure-pdf');
        if (frame && old) {
          const holder = document.createElement('div');
          holder.innerHTML = figureMediaHtml(projectId, mainDocument, path);
          old.replaceWith(holder.firstElementChild!);
          setupFigureMedia(frame);
        }
        syncFigureState(replaceFigure); markDirty(); scheduleBlockSourcePreview(replaceFigure);
      } else insertFigure(path);
      setMessage('');
    } catch (error) { setMessage(error instanceof Error ? error.message : String(error)); }
  }

  // ---- Table operations ----
  function activeCell(): HTMLTableCellElement | null {
    const cell = activeCellRef.current;
    return cell && cell.isConnected ? cell : null;
  }
  function targetCells(): HTMLTableCellElement[] {
    const selected = Array.from(selectedCellsRef.current).filter(cell => cell.isConnected);
    if (selected.length) return selected;
    const cell = activeCell();
    return cell ? [cell] : [];
  }
  function activeTable(): HTMLTableElement | null {
    const table = activeTableRef.current;
    if (table?.isConnected) return table;
    const cell = activeCell();
    return cell?.closest('table') ?? null;
  }
  function tableBlockOf(table: HTMLTableElement) { return table.closest<HTMLElement>('.ve-table-block'); }
  function afterTableChange(table: HTMLTableElement) {
    const edges = placementsRef.current.get(tableBlockOf(table)?.dataset.blockId || '')?.columnEdges;
    if (!edges || gridColumns(table).length + 1 !== edges.length) {
      delete table.dataset.measured;
      delete table.dataset.requestedWidth;
    }
    if (table.dataset.fillLine && table.dataset.fillLine.split(',').length !== gridColumns(table).length) delete table.dataset.fillLine;
    const block = tableBlockOf(table); if (block) { block.classList.add('ve-modified'); paintTableBorders(block); scheduleBlockSourcePreview(block); }
    const cell = activeCellRef.current;
    if (cell?.isConnected) syncTableState(table, cell);
    markDirty();
  }
  function openCellEditor(initial?: string) {
    const cell = activeCell();
    if (!cell || targetCells().length !== 1) return;
    const original = cellInputValue(cellText(cell, false));
    window.getSelection()?.removeAllRanges();
    setEditingCell({ cell, original, value: initial ?? original });
  }
  function finishCellEditor(value?: string, tab?: boolean, saveNow?: boolean) {
    const current = editingCell;
    setEditingCell(null);
    if (!current?.cell.isConnected) return;
    const { cell, original } = current;
    if (value !== undefined && value.trim() !== original) {
      cell.innerHTML = cellInputHtml(value.trim()) || '<br>';
      cell.classList.add('ve-cell-pending');
      const block = blockOf(cell);
      if (block) scheduleBlockSourcePreview(block);
      markDirty();
    }
    if (tab !== undefined) moveTableCell(cell, tab);
    else if (document.activeElement?.classList.contains('ve-cell-editor')) focusCell(cell);
    if (saveNow) void save(true);
  }
  function applyRowHeight() {
    const table = activeTable();
    if (!table) return;
    const raw = rowHeight.trim();
    if (raw && !/^(?:\d+(?:\.\d*)?|\.\d+)(?:cm|mm|bp|pt|in)?$/.test(raw)) return;
    const height = !parseFloat(raw) ? '' : /[a-z]$/.test(raw) ? raw : raw + 'cm';
    const selected = tableSelectionInfo(table);
    if (!selected) return;
    for (const entry of selected.selectedEntries) {
      for (let i = entry.row; i < entry.row + entry.rowSpan; i++) {
        const row = table.rows[i];
        if (!row) continue;
        if (height) row.dataset.height = height; else delete row.dataset.height;
        row.style.height = height.replace(/bp$/, 'pt');
      }
    }
    afterTableChange(table);
  }
  const rowHeightCm = (points: number) => `${(points * 2.54 / 72).toFixed(3)}cm`;
  function selectedRowIndices(table: HTMLTableElement) {
    const info = tableSelectionInfo(table);
    if (!info) return [];
    return [...new Set(info.selectedEntries.flatMap(entry =>
      Array.from({ length: entry.rowSpan }, (_, offset) => entry.row + offset)))]
      .filter(row => row >= 0 && row < table.rows.length).sort((a, b) => a - b);
  }
  // Measure each row's natural content height by laying out a hidden clone
  // outside the PDF overlay, with explicit row heights removed.
  function rowMinimums(table: HTMLTableElement, starts: number[], targets: number[]) {
    const page = document.createElement('div');
    page.className = 've-page';
    page.style.cssText = 'position:absolute;left:-100000px;top:0;width:max-content;max-width:none;visibility:hidden;pointer-events:none;padding:0;margin:0;';
    const block = document.createElement('div');
    block.className = 've-block ve-table-block';
    const frame = document.createElement('div');
    frame.className = 've-table-frame';
    const scale = elementScale(table);
    const width = table.getBoundingClientRect().width / (scale || 1);
    frame.style.width = `${width}px`;
    frame.style.setProperty('--ve-grid-width', `${width}px`);
    const clone = table.cloneNode(true) as HTMLTableElement;
    const computed = getComputedStyle(table);
    clone.style.width = '100%';
    clone.style.fontSize = computed.fontSize;
    clone.style.lineHeight = computed.lineHeight;
    for (const row of Array.from(clone.rows)) {
      row.style.removeProperty('height');
      row.style.removeProperty('--ve-row-height');
      delete row.dataset.height;
    }
    frame.appendChild(clone);
    block.appendChild(frame);
    page.appendChild(block);
    document.body.appendChild(page);
    const minimums = targets.map((index, k) => {
      const row = clone.rows[index];
      const start = Math.max(4, starts[k] ?? 4);
      if (!row) return start;
      const measured = row.getBoundingClientRect().height / POINT_TO_PX;
      return Math.max(4, Math.min(Number.isFinite(measured) && measured > 0 ? measured : start, start));
    });
    page.remove();
    return minimums;
  }
  function averageRowHeights() {
    const table = activeTable();
    if (!table || legacyResizebox(table)) return;
    let targets = selectedRowIndices(table);
    if (targets.length < 2) targets = Array.from({ length: table.rows.length }, (_, index) => index);
    if (targets.length < 2) return;
    const scale = elementScale(table) * POINT_TO_PX;
    const measured = targets.map(index => table.rows[index].getBoundingClientRect().height / scale);
    const declared = targets.map(index => absoluteLengthPoints(table.rows[index].dataset.height || ''));
    const minimums = rowMinimums(table, measured, targets);
    // Pending HTML heights don't include the TeX baseline depth yet.
    const sizes = table.closest('.ve-modified') ? measured.map((value, k) => declared[k] ?? value) : measured;
    const next = averageRowStruts(sizes, declared, minimums);
    if (next.every(height => height === undefined)) return;
    const widths = columnWidths(table);
    if (widths.length) table.dataset.requestedWidth = String(widths.reduce((sum, width) => sum + width, 0));
    table.dataset.averagedRows = 'true';
    targets.forEach((index, k) => {
      const row = table.rows[index];
      const height = next[k];
      if (!row || height === undefined) return;
      if (height === null) {
        row.style.removeProperty('height');
        row.style.removeProperty('--ve-row-height');
        delete row.dataset.height;
        return;
      }
      const cm = rowHeightCm(height);
      row.dataset.height = cm;
      row.style.height = cm;
    });
    afterTableChange(table);
  }
  function addRow(where: 'above' | 'below') {
    const cell = activeCell(); if (!cell) return;
    const table = cell.closest('table'); if (!table) return;
    const info = tableSelectionInfo(table);
    if (!info) return;
    const rowIndex = where === 'above' ? info.minRow : info.maxRow + 1;
    const spans = info.entries.filter(item => item.row < rowIndex && item.row + item.rowSpan > rowIndex);
    for (const item of spans) item.cell.rowSpan++;
    const row = emptyTableRow(info.colCount - spans.reduce((n, entry) => n + entry.colSpan, 0));
    const reference = table.rows[rowIndex] || null;
    const parent = table.tBodies[0] || table;
    if (reference) parent.insertBefore(row, reference); else parent.appendChild(row);
    afterTableChange(table);
  }
  function focusCell(cell: HTMLTableCellElement, selectContents = false) {
    const table = cell.closest('table');
    if (!table) return;
    activeTableRef.current = table;
    activeCellRef.current = cell;
    selectedCellsRef.current = new Set([cell]);
    cellAnchorRef.current = cell;
    paintCellSelection();
    setTableActive(true);
    syncTableState(table, cell);
    if (selectContents && cell.textContent) {
      // Word selects a non-empty destination on Tab. Typing replaces its
      // contents, whereas clicking a cell still positions the caret.
      cell.focus({ preventScroll: true });
      const range = document.createRange();
      range.selectNodeContents(cell);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    } else placeCaret(cell, false);
    cell.scrollIntoView({ block: 'nearest' });
  }
  function moveTableCell(cell: HTMLTableCellElement, backwards: boolean) {
    const table = cell.closest('table');
    if (!table) return;
    const cells = Array.from(table.querySelectorAll<HTMLTableCellElement>('td'));
    const index = cells.indexOf(cell);
    if (index < 0) return;
    if (backwards) {
      const previous = cells[index - 1];
      if (previous) focusCell(previous, true);
      return;
    }
    const next = cells[index + 1];
    if (next) { focusCell(next, true); return; }
    // Tabbing out of the last cell adds a row like a word processor.
    const row = emptyTableRow(tableColumnCount(table));
    (table.tBodies[0] || table).appendChild(row);
    afterTableChange(table);
    const first = row.cells[0];
    if (first) focusCell(first);
  }
  function deleteRow() {
    const cell = activeCell(); if (!cell) return;
    const row = cell.parentElement as HTMLTableRowElement; const table = cell.closest('table'); if (!table || table.rows.length <= 1) return;
    const rowIndex = row.rowIndex;
    // Cells above that spanned across the removed row no longer cover it.
    for (let r = 0; r < rowIndex; r++) {
      for (const item of Array.from(table.rows[r].cells)) {
        if (item.rowSpan > 1 && r + item.rowSpan > rowIndex) item.rowSpan -= 1;
      }
    }
    row.remove();
    const nextCell = table.rows[Math.min(rowIndex, table.rows.length - 1)]?.cells[0] || null;
    if (nextCell) { activeCellRef.current = nextCell; selectedCellsRef.current = new Set([nextCell]); paintCellSelection(); }
    afterTableChange(table);
  }
  function addColumn(where: 'left' | 'right') {
    const cell = activeCell(); if (!cell) return;
    const table = cell.closest('table'); if (!table) return;
    const info = tableSelectionInfo(table);
    if (!info) return;
    const entries = info.entries, columns = info.colCount;
    const insertCol = where === 'left' ? info.minCol : info.maxCol + 1;
    for (const row of Array.from(table.rows)) {
      const rowIndex = row.rowIndex;
      const span = entries.find(item => item.row <= rowIndex && item.row + item.rowSpan > rowIndex &&
        item.col < insertCol && item.col + item.colSpan > insertCol);
      if (span) {
        if (span.row === rowIndex) span.cell.colSpan++;
        continue;
      }
      const td = emptyTableCell();
      const following = entries
        .filter(item => item.row === rowIndex && item.cell.parentElement === row && item.col >= insertCol)
        .sort((a, b) => a.col - b.col)[0];
      if (following) row.insertBefore(td, following.cell); else row.appendChild(td);
    }
    let colgroup = table.querySelector('colgroup');
    if (!colgroup) { colgroup = document.createElement('colgroup'); table.prepend(colgroup); }
    while (colgroup.children.length < columns) colgroup.append(document.createElement('col'));
    colgroup.insertBefore(document.createElement('col'), colgroup.children[Math.min(insertCol, colgroup.children.length)] || null);
    afterTableChange(table);
  }
  function deleteColumn() {
    const cell = activeCell(); if (!cell) return;
    const table = cell.closest('table'); if (!table) return;
    const entries = tableCellGrid(table);
    const entry = entries.find(item => item.cell === cell);
    if (!entry) return;
    const columns = Math.max(...entries.map(item => item.col + item.colSpan));
    if (columns <= 1) return;
    const targetCol = entry.col;
    for (const item of entries) {
      if (item.col > targetCol || targetCol >= item.col + item.colSpan) continue;
      if (item.colSpan > 1) item.cell.colSpan = item.colSpan - 1;
      else item.cell.remove();
    }
    const colgroup = table.querySelector('colgroup');
    if (colgroup) (colgroup.children[Math.min(targetCol, colgroup.children.length - 1)] as Element | undefined)?.remove();
    let nextCell: HTMLTableCellElement | null = activeCellRef.current?.isConnected ? activeCellRef.current : null;
    if (!nextCell) {
      const after = tableCellGrid(table);
      nextCell = after.find(item => item.row === entry.row && item.col >= targetCol)?.cell
        || after.find(item => item.row === entry.row)?.cell
        || after[0]?.cell
        || null;
    }
    if (nextCell) { activeCellRef.current = nextCell; selectedCellsRef.current = new Set([nextCell]); paintCellSelection(); }
    afterTableChange(table);
  }
  function mergeCells() {
    const table = activeTable(); if (!table) return;
    let cells = targetCells().filter(cell => cell.closest('table') === table);
    if (!cells.length) return;
    if (cells.length === 1) {
      const grid = tableCellGrid(table);
      const entry = grid.find(item => item.cell === cells[0]);
      if (!entry) return;
      const right = cellAtGrid(grid, entry.row, entry.col + entry.colSpan);
      const below = cellAtGrid(grid, entry.row + entry.rowSpan, entry.col);
      const next = right && right.cell !== entry.cell ? right : below && below.cell !== entry.cell ? below : null;
      if (!next) return;
      cells = [entry.cell, next.cell];
    }
    const grid = tableCellGrid(table);
    const selected = new Set(cells);
    const entries = grid.filter(item => selected.has(item.cell));
    if (!entries.length) return;
    const minRow = Math.min(...entries.map(item => item.row));
    const maxRow = Math.max(...entries.map(item => item.row + item.rowSpan - 1));
    const minCol = Math.min(...entries.map(item => item.col));
    const maxCol = Math.max(...entries.map(item => item.col + item.colSpan - 1));
    const merged = grid.filter(item => item.row <= maxRow && item.row + item.rowSpan - 1 >= minRow && item.col <= maxCol && item.col + item.colSpan - 1 >= minCol);
    const originEntry = merged.find(item => item.row <= minRow && minRow < item.row + item.rowSpan && item.col <= minCol && minCol < item.col + item.colSpan) || merged[0];
    if (!originEntry) return;
    const width = maxCol - minCol + 1, height = maxRow - minRow + 1;
    const slots = Array<HTMLTableCellElement | undefined>(width * height).fill(undefined);
    for (const item of merged) {
      // Do not cut an existing span in half or discard its outside cells.
      if (item.row < minRow || item.col < minCol || item.row + item.rowSpan > maxRow + 1 || item.col + item.colSpan > maxCol + 1) return;
      const index = (item.row - minRow) * width + item.col - minCol;
      const parts = splitGridCell(item.cell);
      if (parts) parts.forEach((part, i) => { slots[index + Math.floor(i / item.colSpan) * width + i % item.colSpan] = part; });
      else slots[index] = item.cell;
    }
    const origin = mergeGridCells(slots, height, width);
    originEntry.cell.replaceWith(origin);
    for (const item of merged) if (item !== originEntry) item.cell.remove();
    activeCellRef.current = origin; selectedCellsRef.current = new Set([origin]); paintCellSelection();
    afterTableChange(table);
  }
  function splitCell() {
    const cell = activeCell(); if (!cell) return;
    const table = cell.closest('table'); if (!table) return;
    const entries = tableCellGrid(table);
    const entry = entries.find(item => item.cell === cell);
    if (!entry) return;
    const { rowSpan: rowspan, colSpan: colspan, row, col } = entry;
    if (colspan === 1 && rowspan === 1) return;
    // A truncated source table may not have every covered row. Never
    // distribute text into a missing row.
    const restored = row + rowspan <= table.rows.length ? splitGridCell(cell) : undefined;
    const first = restored ? restored[0] : cell;
    if (restored) cell.replaceWith(first);
    else {
      delete cell.dataset.merge;
      cell.colSpan = 1; cell.rowSpan = 1;
    }
    // The origin row gets the extra columns after the original cell; rows that
    // were covered by its rowspan get a full row of new cells at the same grid
    // column, before any cells that originally followed the merged region.
    let anchor = first;
    for (let c = 1; c < colspan; c++) { const td = restored?.[c] || emptyTableCell(); anchor.after(td); anchor = td; }
    for (let r = row + 1; r < row + rowspan; r++) {
      const targetRow = table.rows[r]; if (!targetRow) continue;
      const following = entries
        .filter(item => item.row === r && item.col >= col + colspan)
        .sort((a, b) => a.col - b.col)[0];
      const reference = following && following.cell.parentElement === targetRow ? following.cell : null;
      for (let c = 0; c < colspan; c++) {
        const td = restored?.[r * colspan + c] || emptyTableCell();
        if (reference) targetRow.insertBefore(td, reference); else targetRow.appendChild(td);
      }
    }
    if (restored) {
      activeCellRef.current = first;
      selectedCellsRef.current = new Set([first]);
      paintCellSelection();
    }
    afterTableChange(table);
  }
  function selectCells(kind: 'row' | 'column' | 'table') {
    const table = activeTable(), cell = activeCell(); if (!table || !cell) return;
    const grid = tableCellGrid(table);
    const anchor = grid.find(item => item.cell === cell);
    if (!anchor) return;
    const selected = grid.filter(item => {
      if (kind === 'table') return true;
      if (kind === 'row') return item.row < anchor.row + anchor.rowSpan && item.row + item.rowSpan > anchor.row;
      return item.col < anchor.col + anchor.colSpan && item.col + item.colSpan > anchor.col;
    });
    selectedCellsRef.current = new Set(selected.map(item => item.cell));
    cellAnchorRef.current = cell;
    placeCaret(cell);
    paintCellSelection();
    syncTableState(table, cell);
  }
  function afterCellFormat(table: HTMLTableElement, cells: HTMLTableCellElement[]) {
    const block = tableBlockOf(table);
    if (!block || block.dataset.placed !== 'true' || block.classList.contains('ve-modified')) return afterTableChange(table);
    // Only replace the affected ink while TeX runs. Keep the printed grid,
    // caption and neighbouring cells at their measured positions.
    for (const cell of cells) cell.classList.add('ve-cell-pending');
    syncTableState(table, activeCell() || cells[0]);
    scheduleBlockSourcePreview(block);
    markDirty();
  }
  function applyCellStyle(styles: Partial<CSSStyleDeclaration>, data: Record<string, string | null>) {
    const table = activeTable(); if (!table) return;
    const cells = targetCells(); if (!cells.length) return;
    for (const cell of cells) {
      Object.assign(cell.style, styles);
      for (const [key, value] of Object.entries(data)) {
        // Whole-cell commands replace the corresponding inline formatting
        // as well. Nested italics or underlines would survive a second click.
        const selector = key === 'bold' ? 'b,strong' : key === 'italic' ? 'i,em' : key === 'underline' ? 'u'
          : ['font', 'size', 'color'].includes(key) ? `span[data-${key}]` : null;
        if (selector) {
          for (const tag of cell.querySelectorAll(selector)) {
            if (!tag.closest('[data-latex]')) tag.replaceWith(...tag.childNodes);
          }
          // Adjacent text nodes would serialize as separate underlines,
          // losing the whole-cell toggle when the manuscript is reopened.
          cell.normalize();
        }
        if (key === 'color') delete cell.dataset.sourceColor;
        if (key === 'underline') delete cell.dataset.sourceUnderline;
        if (key === 'italic') delete cell.dataset.sourceItalic;
        if (value === null) delete cell.dataset[key]; else cell.dataset[key] = value;
      }
    }
    afterCellFormat(table, cells);
  }
  function applyShading(color: string | null) {
    applyCellStyle({ backgroundColor: color || '' }, { bg: color });
  }
  function clearCellFormatting() {
    const table = activeTable(); if (!table) return;
    const cells = targetCells(); if (!cells.length) return;
    for (const cell of cells) {
      cell.removeAttribute('style');
      for (const key of ['bg', 'color', 'sourceColor', 'font', 'size', 'bold', 'italic', 'sourceItalic', 'underline', 'sourceUnderline', 'align', 'valign']) delete cell.dataset[key];
      cell.replaceChildren(stripInlineFormatting(cell));
    }
    paintTableBorders(tableBlockOf(table)!);
    afterCellFormat(table, cells);
  }
  function applyCellAlignment(align: TableUi['align']) {
    applyCellStyle({ textAlign: align || '' }, { align: align || null });
  }
  function applyCellVAlign(valign: TableUi['valign']) {
    applyCellStyle({ verticalAlign: valign || '' }, { valign: valign || null });
  }
  function positionTableWidth(block: HTMLElement, widthPoints: number) {
    const width = widthPoints * POINT_TO_PX;
    const line = tableLine(block);
    const offset = tableOffset(block, line.width - width);
    if (!Number.isFinite(offset)) return;
    // Keep the containing line and the printed caption anchored. Only the
    // grid moves inside the line, including in the right column of a spread.
    block.style.setProperty('--ve-grid-left', line.left + Math.max(0, offset) + 'px');
    block.style.setProperty('--ve-grid-width', width + 'px');
    block.dataset.gridPreview = 'true';
  }
  function applyTableAlignment(align: TableAlignment) {
    const table = activeTable(), block = table && tableBlockOf(table);
    if (!table || !block || block.dataset.tableAlign === align) return;
    const frame = table.closest<HTMLElement>('.ve-table-frame');
    if (!frame) return;
    const width = frame.getBoundingClientRect().width / (elementScale(block) * POINT_TO_PX);
    block.dataset.tableAlign = align;
    block.dataset.alignEdited = 'true';
    positionTableWidth(block, width);
    afterTableChange(table);
  }
  function selectedColumnIndices(table: HTMLTableElement, count: number) {
    return selectedColumns(tableSelectionInfo(table)?.selectedEntries ?? [], count);
  }
  function edgeColumnIndices(table: HTMLTableElement, edge: 'left' | 'right', count: number) {
    const selected = selectedColumnIndices(table, count);
    if (!selected.length) return [];
    if (edge === 'left') {
      if (selected[0] !== 0) return [];
      let end = 0;
      while (selected.includes(end + 1)) end++;
      return selected.filter(index => index <= end);
    }
    if (selected.at(-1) !== count - 1) return [];
    let start = count - 1;
    while (selected.includes(start - 1)) start--;
    return selected.filter(index => index >= start);
  }
  function commitWidths(table: HTMLTableElement, before: number[], next: number[], preserveTotal = true) {
    const block = tableBlockOf(table), cols = gridColumns(table);
    if (!block || cols.length !== next.length || !next.some((w, i) => Math.abs(w - before[i]) > 0.001)) return;
    const wasFilled = !!table.dataset.fillLine;
    delete table.dataset.fillLine;
    // Check the compiled table against its original width, even on a quick
    // save. The outer frame and its specified position stay untouched.
    table.dataset.requestedWidth = String((preserveTotal ? before : next).reduce((sum, width) => sum + width, 0));
    const preamble = parsedRef.current?.files[mainDocument]?.prefix || '';
    const ruled = block.dataset.colspec?.includes('|') && !/\\usepackage(?:\[[^\]]*\])?\{[^}]*\b(?:array|colortbl|tabularx)\b/.test(preamble);
    cols.forEach((col, i) => {
      if (!wasFilled && !ruled && next[i] === before[i]) return;
      col.dataset.adjustedWidth = String(next[i]);
      col.style.width = `${next[i] * POINT_TO_PX}px`;
    });
    const cell = activeCell();
    if (cell && table.contains(cell)) syncTableState(table, cell);
    block.dataset.gridPreview = 'true';
    block.classList.add('ve-modified');
    markDirty();
    scheduleBlockSourcePreview(block);
  }
  function applyColumnWidth() {
    const table = activeTable(), cell = activeCell();
    if (!table || !cell || legacyResizebox(table) || !(Number(tableUi.width) > 0)) return;
    const widths = columnWidths(table), entry = tableCellGrid(table).find(item => item.cell === cell);
    if (!entry || entry.colSpan !== 1 || !widths[entry.col]) return;
    const delta = Number(tableUi.width) * widthInPoints(tableUi.unit, widths) - widths[entry.col];
    const last = entry.col === widths.length - 1;
    const drag = columnDrag(widths, last ? entry.col - 1 : entry.col, minimumColumnWidths(table));
    commitWidths(table, widths, drag.move(last ? -delta : delta));
  }
  function averageColumns() {
    const table = activeTable();
    if (!table || legacyResizebox(table)) return;
    const widths = columnWidths(table);
    if (widths.length < 2) return;
    const next = averageColumnWidths(widths, minimumColumnWidths(table), selectedColumnIndices(table, widths.length));
    if (!next) {
      setMessage(t('Cannot keep the table width. Undo or move the divider closer.'));
      return;
    }
    commitWidths(table, widths, next);
  }
  function setTableBorders(patch: Partial<BorderState>, clearCellOverrides = false) {
    const table = activeTable(), block = table && tableBlockOf(table); if (!table || !block) return;
    const next: BorderState = {
      top: table.dataset.borderTop === '1', bottom: table.dataset.borderBottom === '1', left: table.dataset.borderLeft === '1', right: table.dataset.borderRight === '1',
      innerH: table.dataset.borderInnerH === '1', innerV: table.dataset.borderInnerV === '1',
      style: block.dataset.borderStyle || 'solid', width: block.dataset.borderWidth || '1px', color: block.dataset.borderColor ?? '#444444', booktabs: block.dataset.booktabs === 'true',
      ...patch,
    };
    if (clearCellOverrides) clearCellBorderOverrides(table);
    table.dataset.borderTop = next.top ? '1' : '0'; table.dataset.borderBottom = next.bottom ? '1' : '0';
    table.dataset.borderLeft = next.left ? '1' : '0'; table.dataset.borderRight = next.right ? '1' : '0';
    table.dataset.borderInnerH = next.innerH ? '1' : '0'; table.dataset.borderInnerV = next.innerV ? '1' : '0';
    block.dataset.borderStyle = next.style; block.dataset.borderWidth = next.width; block.dataset.borderColor = next.color;
    block.dataset.booktabs = next.booktabs ? 'true' : 'false'; table.dataset.booktabs = next.booktabs ? 'true' : 'false';
    paintTableBorders(block); setBorders(selectionBorderState(table, block)); markDirty();
  }
  const CELL_BORDER_ATTR = { top: 'borderTop', bottom: 'borderBottom', left: 'borderLeft', right: 'borderRight' } as const;
  function clearCellBorderOverrides(table: HTMLTableElement) {
    for (const cell of Array.from(table.querySelectorAll<HTMLTableCellElement>('td'))) {
      delete cell.dataset.borderTop; delete cell.dataset.borderBottom; delete cell.dataset.borderLeft; delete cell.dataset.borderRight;
    }
  }
  function cellBorderVisible(cell: HTMLTableCellElement, side: 'top' | 'bottom' | 'left' | 'right') {
    const style = getComputedStyle(cell);
    const cap = side[0].toUpperCase() + side.slice(1);
    const borderStyle = (style as unknown as Record<string, string>)[`border${cap}Style`];
    const width = parseFloat((style as unknown as Record<string, string>)[`border${cap}Width`] || '0');
    return borderStyle !== 'none' && borderStyle !== 'hidden' && width > 0;
  }
  function cellAtGrid(entries: TableGridCell[], row: number, col: number) {
    return entries.find(entry => entry.row <= row && row < entry.row + entry.rowSpan && entry.col <= col && col < entry.col + entry.colSpan) || null;
  }
  function tableSelectionInfo(table: HTMLTableElement) {
    const entries = tableCellGrid(table);
    if (!entries.length) return null;
    const selected = Array.from(selectedCellsRef.current).filter(cell => cell.isConnected && cell.closest('table') === table);
    const active = activeCellRef.current && activeCellRef.current.isConnected && activeCellRef.current.closest('table') === table ? activeCellRef.current : null;
    if (!selected.length && active) selected.push(active);
    const selectedSet = new Set(selected);
    const selectedEntries = entries.filter(entry => selectedSet.has(entry.cell));
    if (!selectedEntries.length) return null;
    const minRow = Math.min(...selectedEntries.map(entry => entry.row));
    const maxRow = Math.max(...selectedEntries.map(entry => entry.row + entry.rowSpan - 1));
    const minCol = Math.min(...selectedEntries.map(entry => entry.col));
    const maxCol = Math.max(...selectedEntries.map(entry => entry.col + entry.colSpan - 1));
    return {
      entries, selectedEntries, selectedSet, whole: selectedEntries.length === entries.length,
      minRow, maxRow, minCol, maxCol, rowCount: table.rows.length,
      colCount: Math.max(...entries.map(entry => entry.col + entry.colSpan)),
    };
  }
  function setSharedBorderSide(info: NonNullable<ReturnType<typeof tableSelectionInfo>>, entry: TableGridCell, side: 'top' | 'bottom' | 'left' | 'right', on: boolean) {
    entry.cell.dataset[CELL_BORDER_ATTR[side]] = on ? '1' : '0';
    const opposite = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' } as const;
    if (side === 'top' || side === 'bottom') {
      const targetRow = side === 'top' ? entry.row - 1 : entry.row + entry.rowSpan;
      if (targetRow < 0 || targetRow >= info.rowCount) return;
      for (let col = entry.col; col < entry.col + entry.colSpan; col++) {
        const neighbor = cellAtGrid(info.entries, targetRow, col);
        if (neighbor && neighbor.cell !== entry.cell) neighbor.cell.dataset[CELL_BORDER_ATTR[opposite[side]]] = on ? '1' : '0';
      }
    } else {
      const targetCol = side === 'left' ? entry.col - 1 : entry.col + entry.colSpan;
      if (targetCol < 0 || targetCol >= info.colCount) return;
      for (let row = entry.row; row < entry.row + entry.rowSpan; row++) {
        const neighbor = cellAtGrid(info.entries, row, targetCol);
        if (neighbor && neighbor.cell !== entry.cell) neighbor.cell.dataset[CELL_BORDER_ATTR[opposite[side]]] = on ? '1' : '0';
      }
    }
  }
  function selectionEdgeEntries(info: NonNullable<ReturnType<typeof tableSelectionInfo>>, side: 'top' | 'bottom' | 'left' | 'right') {
    if (side === 'top') return info.selectedEntries.filter(entry => entry.row === info.minRow);
    if (side === 'bottom') return info.selectedEntries.filter(entry => entry.row + entry.rowSpan - 1 === info.maxRow);
    if (side === 'left') return info.selectedEntries.filter(entry => entry.col === info.minCol);
    return info.selectedEntries.filter(entry => entry.col + entry.colSpan - 1 === info.maxCol);
  }
  function selectedNeighborPairs(info: NonNullable<ReturnType<typeof tableSelectionInfo>>, direction: 'below' | 'right') {
    const pairs: { first: TableGridCell; second: TableGridCell }[] = [];
    const seen = new Set<string>();
    for (const entry of info.selectedEntries) {
      if (direction === 'below') {
        for (let col = entry.col; col < entry.col + entry.colSpan; col++) {
          const below = cellAtGrid(info.entries, entry.row + entry.rowSpan, col);
          if (!below || !info.selectedSet.has(below.cell) || below.cell === entry.cell) continue;
          const key = `${entry.cell.dataset.blockId || ''}:${entry.row}:${col}->${below.row}:${below.col}`;
          if (seen.has(key)) continue;
          seen.add(key);
          pairs.push({ first: entry, second: below });
        }
      } else {
        for (let row = entry.row; row < entry.row + entry.rowSpan; row++) {
          const right = cellAtGrid(info.entries, row, entry.col + entry.colSpan);
          if (!right || !info.selectedSet.has(right.cell) || right.cell === entry.cell) continue;
          const key = `${entry.row}:${entry.col}->${right.row}:${right.col}`;
          if (seen.has(key)) continue;
          seen.add(key);
          pairs.push({ first: entry, second: right });
        }
      }
    }
    return pairs;
  }
  function selectionBorderState(table: HTMLTableElement, block: HTMLElement): BorderState {
    const state: BorderState = {
      top: table.dataset.borderTop === '1', bottom: table.dataset.borderBottom === '1', left: table.dataset.borderLeft === '1', right: table.dataset.borderRight === '1',
      innerH: table.dataset.borderInnerH === '1', innerV: table.dataset.borderInnerV === '1',
      style: block.dataset.borderStyle || 'solid', width: block.dataset.borderWidth || '1px', color: block.dataset.borderColor ?? '#444444',
      booktabs: block.dataset.booktabs === 'true',
    };
    const info = tableSelectionInfo(table);
    if (!info || info.whole) return state;
    const active = activeCellRef.current && activeCellRef.current.isConnected && activeCellRef.current.closest('table') === table ? activeCellRef.current : info.selectedEntries[0]?.cell;
    if (active) {
      state.top = cellBorderVisible(active, 'top');
      state.bottom = cellBorderVisible(active, 'bottom');
      state.left = cellBorderVisible(active, 'left');
      state.right = cellBorderVisible(active, 'right');
    }
    const vertical = selectedNeighborPairs(info, 'below');
    if (vertical.length) state.innerH = vertical.every(pair => cellBorderVisible(pair.first.cell, 'bottom'));
    const horizontal = selectedNeighborPairs(info, 'right');
    if (horizontal.length) state.innerV = horizontal.every(pair => cellBorderVisible(pair.first.cell, 'right'));
    return state;
  }
  function updateBorderPreset(mode: 'all' | 'none' | 'outer' | 'inner') {
    const table = activeTable(), block = table && tableBlockOf(table); if (!table || !block) return;
    const info = tableSelectionInfo(table); if (!info) return;
    if (info.whole) {
      const patches = {
        all: { top: true, bottom: true, left: true, right: true, innerH: true, innerV: true, booktabs: false },
        none: { top: false, bottom: false, left: false, right: false, innerH: false, innerV: false, booktabs: false },
        outer: { top: true, bottom: true, left: true, right: true, innerH: false, innerV: false, booktabs: false },
        inner: { innerH: true, innerV: true, booktabs: false },
      } as const;
      setTableBorders(patches[mode], true);
      return;
    }
    if (mode === 'all' || mode === 'none') {
      for (const entry of info.selectedEntries) {
        for (const side of ['top', 'bottom', 'left', 'right'] as const) setSharedBorderSide(info, entry, side, mode === 'all');
      }
    } else if (mode === 'outer') {
      for (const entry of info.selectedEntries) {
        for (const side of ['top', 'bottom', 'left', 'right'] as const) setSharedBorderSide(info, entry, side, false);
      }
      for (const side of ['top', 'bottom', 'left', 'right'] as const) {
        for (const entry of selectionEdgeEntries(info, side)) setSharedBorderSide(info, entry, side, true);
      }
    } else {
      for (const pair of selectedNeighborPairs(info, 'below')) setSharedBorderSide(info, pair.first, 'bottom', true);
      for (const pair of selectedNeighborPairs(info, 'right')) setSharedBorderSide(info, pair.first, 'right', true);
    }
    afterTableChange(table);
  }
  function toggleThreeLineTable() {
    const table = activeTable(), block = table && tableBlockOf(table); if (!table || !block) return;
    setTableBorders({ booktabs: !borders.booktabs, top: true, bottom: true, innerH: true, left: false, right: false, innerV: false }, true);
  }
  function toggleTableBorderSide(side: 'top' | 'bottom' | 'left' | 'right' | 'innerH' | 'innerV') {
    const table = activeTable(), block = table && tableBlockOf(table); if (!table || !block) return;
    const info = tableSelectionInfo(table); if (!info) return;
    if (info.whole) {
      setTableBorders({ [side]: !borders[side], booktabs: false } as Partial<BorderState>, true);
      return;
    }
    if (side === 'innerH' || side === 'innerV') {
      const pairs = selectedNeighborPairs(info, side === 'innerH' ? 'below' : 'right');
      if (!pairs.length) return;
      const edge = side === 'innerH' ? 'bottom' : 'right';
      const next = !pairs.every(pair => cellBorderVisible(pair.first.cell, edge));
      for (const pair of pairs) setSharedBorderSide(info, pair.first, edge, next);
    } else {
      const edges = selectionEdgeEntries(info, side);
      if (!edges.length) return;
      const next = !edges.every(entry => cellBorderVisible(entry.cell, side));
      for (const entry of edges) setSharedBorderSide(info, entry, side, next);
    }
    afterTableChange(table);
  }
  function insertFormulaInCell() {
    const cell = activeCell(); if (!cell) return;
    const saved = savedRangeRef.current;
    setPrompt({
      title: t('Insert formula'), value: 'x^2',
      apply: value => {
        const body = value.trim(); if (!body) return;
        cell.focus();
        if (saved && cell.contains(saved.commonAncestorContainer)) restoreSelection(saved);
        else placeCaret(cell, false);
        const span = document.createElement('span');
        span.className = 've-math-inline'; span.contentEditable = 'false'; span.dataset.latex = body; span.innerHTML = mathHtmlFor(body);
        const selection = window.getSelection();
        if (selection?.rangeCount) {
          const range = selection.getRangeAt(0);
          range.deleteContents();
          range.insertNode(span);
          range.setStartAfter(span); range.collapse(true);
          selection.removeAllRanges(); selection.addRange(range);
        } else cell.appendChild(span);
        markDirty();
      },
    });
  }
  function deleteTable() {
    const table = activeTable(); const block = table && tableBlockOf(table);
    if (!block) return;
    block.remove(); clearCellSelection(); markDirty();
  }

  // ---- Figure operations ----
  function figureBlock(): HTMLElement | null {
    const fig = activeFigureRef.current;
    return fig && fig.isConnected ? fig : null;
  }
  function updateFigure(update: (figure: HTMLElement, frame: HTMLElement, box: HTMLElement) => void) {
    const figure = figureBlock(); if (!figure) return;
    const frame = figure.querySelector<HTMLElement>('.ve-figure-frame');
    const box = figure.querySelector<HTMLElement>('.ve-figure-box');
    if (!frame || !box) return;
    update(figure, frame, box);
    markDirty();
    syncFigureState(figure);
    scheduleBlockSourcePreview(figure);
  }
  function applyFigureAlign(align: FigureUi['align']) {
    const active = figureBlock();
    if (active?.dataset.kind === 'figure') {
      changeGraphic(active, { align });
      return;
    }
    updateFigure((figure, frame, box) => {
      figure.dataset.align = align;
      Object.assign(box.style, figureAlignMargins(align));
    });
    setFigureUi(current => ({ ...current, align }));
  }
  function moveFigure(direction: -1 | 1) {
    const figure = figureBlock(); if (!figure) return;
    const sibling = direction < 0 ? figure.previousElementSibling : figure.nextElementSibling;
    if (!sibling || !sibling.classList.contains('ve-block')) return;
    if (direction < 0) sibling.before(figure); else sibling.after(figure);
    markDirty();
  }
  function deleteFigure() {
    const figure = figureBlock(); if (!figure) return;
    if (figure.dataset.owner) return;
    figure.remove(); clearFigureSelection(); markDirty();
  }
  function figureMarginCss(text: string) {
    const raw = text.trim();
    if (!raw) return '';
    if (/^-?(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw)) {
      let number = raw;
      if (number.startsWith('.')) number = '0' + number;
      else if (number.startsWith('-.')) number = '-0' + number.slice(1);
      if (number.endsWith('.')) number += '0';
      return `${number}cm`;
    }
    if (/^-?(?:\d+(?:\.\d*)?|\.\d+)\s*(?:cm|mm|pt|in|em|ex|bp|\\baselineskip)$/.test(raw)) {
      return raw.replace(/\s+/g, '');
    }
    return undefined;
  }
  // Apply margins as soon as both fields hold valid lengths. The inputs keep
  // the raw text the user is typing instead of being reformatted mid-edit.
  function writeFigureSpacing(topText: string, bottomText: string) {
    const top = figureMarginCss(topText), bottom = figureMarginCss(bottomText);
    if (top === undefined || bottom === undefined) return false;
    const figure = figureBlock();
    if (!figure) return false;
    if (figure.dataset.marginTop === top && figure.dataset.marginBottom === bottom) return true;
    const box = figure.querySelector<HTMLElement>('.ve-figure-box');
    if (box) { box.style.marginTop = top; box.style.marginBottom = bottom; }
    figure.dataset.marginTop = top; figure.dataset.marginBottom = bottom;
    markDirty();
    scheduleBlockSourcePreview(figure);
    return true;
  }
  function canKeepFloatHeight(figure: HTMLElement, dy: number) {
    // On a page of floats TeX shares spare height between the gaps. Adding
    // height to one float would move every other float on that page.
    const id = figure.dataset.blockId;
    const place = id && placementsRef.current.get(id);
    const source = displayedSourceRef.current;
    if (!source || !place || place.imageClearance === undefined || !dy) return false;
    const height = pagesRef.current[place.page]?.[1];
    if (!height) return false;
    const bottom = Math.max(place.rect[3], place.captionRect?.[3] ?? 0);
    let next = 1;
    for (const block of source.blocks) {
      if (block.id === id) continue;
      const other = placementsRef.current.get(block.id);
      if (!other) continue;
      for (const part of other.fragments ?? [other]) {
        if (part.page !== place.page) continue;
        if (block.kind !== 'figure' && block.kind !== 'figure-preview' && block.kind !== 'table') return false;
        if (part.rect[1] > place.rect[1]) next = Math.min(next, part.rect[1]);
      }
    }
    return dy < 0 || (place.captionRect && (next - bottom) * height > dy + 1);
  }
  function changeGraphic(figure: HTMLElement, action: ImageAction) {
    const base = blocksRef.current.find(b => b.id === figure.dataset.blockId);
    const owner = figure.dataset.owner ? Array.from(hostRef.current!.querySelectorAll<HTMLElement>('.ve-raw'))
      .find(el => el.dataset.blockId === figure.dataset.owner) : null;
    if (figure.dataset.owner && !owner) return;
    const text = owner?.dataset.latex ?? serializeBlockElement(figure, base, mainDocument, mainDocument).latex;
    const balance = !owner && 'move' in action && canKeepFloatHeight(figure, action.move.dy);
    const latex = editGraphic(text, action, Number(figure.dataset.imageIndex) || 0, balance);
    if (latex === undefined) { setMessage(t('Edit this image in the source.')); return; }
    if (latex === text) return;
    if (owner) owner.dataset.latex = latex;
    else figure.dataset.graphic = latex;
    const changed = !owner && parseFigureEnv(latex)?.figure;
    if (changed) {
      figure.dataset.marginTop = changed.marginTop || '';
      figure.dataset.marginBottom = changed.marginBottom || '';
      figure.dataset.width = changed.width || '';
      figure.dataset.height = changed.height || '';
      figure.dataset.lock = String(changed.lock);
    }
    if ('align' in action) {
      figure.dataset.align = action.align;
      const box = figure.querySelector<HTMLElement>('.ve-figure-box');
      if (box) Object.assign(box.style, figureAlignMargins(action.align));
    }
    syncFigureState(figure);
    scheduleBlockSourcePreview(owner || figure);
    markDirty();
  }

  function changeTableSpan(span: boolean) {
    if (!gridBlock || isPaged) return;
    gridBlock.dataset.span = String(span);
    if (floatTable) {
      if (grid) delete grid.dataset.requestedWidth;
      gridBlock.dataset.floatSpan = String(span);
    }
    setTableSpan(span);
    markDirty();
    scheduleBlockSourcePreview(gridBlock);
  }
  function changeFigureSpan(span: boolean) {
    updateFigure(figure => {
      figure.dataset.span = figure.dataset.floatSpan = String(span);
      figure.classList.toggle('ve-figure-span', span);
    });
  }
  function changePagination() {
    if (!gridBlock) return;
    if (!isPaged && tableSpan) { setMessage(t('Switch to a narrow table first.')); return; }
    const current = collectBlocks().find(b => b.id === gridBlock.dataset.blockId);
    if (!current || !(isPaged ? shortTable(current.latex) : pagedTable(current.latex, twoColumn))) {
      setMessage(t('Edit this table in the source.'));
      return;
    }
    if (grid) delete grid.dataset.requestedWidth;
    gridBlock.dataset.paging = isPaged ? 'short' : twoColumn ? 'supertabular' : 'longtable';
    markDirty();
    scheduleBlockSourcePreview(gridBlock);
  }
  function fillContainer() {
    setWidthRatio('1');
    const figure = figureBlock();
    if (!figure) {
      const table = activeTable(), block = table && tableBlockOf(table);
      if (!table || !block || legacyResizebox(table)) return scaleActiveObject(1);
      const cols = gridColumns(table);
      const sizes = columnWidths(table);
      const widths = sizes.length ? sizes : cols.map(col => col.getBoundingClientRect().width);
      const total = widths.reduce((sum, w) => sum + w, 0);
      if (!total || widths.length !== cols.length || widths.some(w => !(w > 0))) return scaleActiveObject(1);
      const fractions = widths.map(w => w / total);
      const source = collectBlocks().find(b => b.id === block.dataset.blockId);
      if (!source) return;
      if (fillTableLine(source.latex, fractions) === source.latex) {
        if (!source.table || !['tabularx', 'tabular*'].includes(source.table.env)) scaleActiveObject(1);
        return;
      }
      table.dataset.fillLine = fractions.join(',');
      const line = placementsRef.current.get(block.dataset.blockId || '')?.tableLine;
      const width = line ? line[1] - line[0] : containerLimits(block).width;
      if (line && sizes.length && source.table?.span === blocksRef.current.find(b => b.id === source.id)?.table?.span) {
        table.dataset.requestedWidth = String(width);
      } else delete table.dataset.requestedWidth;
      cols.forEach((col, i) => {
        delete col.dataset.adjustedWidth;
        if (sizes.length) col.style.width = fractions[i] * width * POINT_TO_PX + 'px';
      });
      if (sizes.length) positionTableWidth(block, width);
      afterTableChange(table);
      return;
    }
    if (figure.dataset.kind === 'figure-preview') {
      figure.dataset.width = '\\linewidth';
      figure.dataset.height = '';
      scheduleBlockSourcePreview(figure);
      markDirty();
      return;
    }
    const rect = figure.querySelector('.ve-figure-frame')?.getBoundingClientRect();
    if (rect?.width) changeGraphic(figure, { fill: true, aspect: rect.height / rect.width });
  }
  function scaleActiveObject(ratio: number) {
    if (!(ratio > 0) || !Number.isFinite(ratio)) return;
    const clamped = Math.min(1, ratio);
    const table = activeTable();
    if (table && !figureBlock()) {
      const block = tableBlockOf(table);
      const frame = table.closest<HTMLElement>('.ve-table-frame');
      if (!block || !frame) return;
      const scale = elementScale(block) * POINT_TO_PX;
      const rect = frame.getBoundingClientRect();
      const size = { width: rect.width / scale, height: rect.height / scale };
      if (!(size.width > 0) || !(size.height > 0)) return;
      const limits = containerLimits(block);
      const width = Math.max(2, Math.min(limits.width, limits.width * clamped));
      if (Math.abs(width - size.width) < 0.05) return;
      resizeObject(frame, size, { ...size, width, height: size.height, x: 0, y: 0, free: false }, undefined);
      return;
    }
    const figure = figureBlock();
    if (!figure || figurePreviewMode || figure.dataset.kind !== 'figure' || figure.dataset.owner) return;
    const frame = figure.querySelector<HTMLElement>('.ve-figure-frame');
    if (!frame) return;
    const scale = elementScale(figure) * POINT_TO_PX;
    const rect = frame.getBoundingClientRect();
    const size = { width: rect.width / scale, height: rect.height / scale };
    if (!(size.width > 0) || !(size.height > 0)) return;
    const limits = containerLimits(figure);
    const width = Math.max(2, Math.min(limits.width, limits.width * clamped));
    if (Math.abs(width - size.width) < 0.05) return;
    const height = size.height * width / size.width;
    resizeObject(frame, size, { width, height, x: 0, y: 0, free: false }, undefined);
  }
  function applyWidthRatio(value = widthRatio) {
    const ratio = Number(value.trim());
    if (!Number.isFinite(ratio) || ratio <= 0) return;
    scaleActiveObject(ratio);
  }
  // Resize the figure locally until the preview PDF catches up, keeping its
  // center (or right edge) fixed as LaTeX alignment would.
  function positionFigureSize(figure: HTMLElement, widthPoints: number, heightPoints: number) {
    const width = widthPoints * POINT_TO_PX, height = heightPoints * POINT_TO_PX;
    const oldWidth = parseFloat(figure.style.width) || 0;
    const oldLeft = parseFloat(figure.style.left) || 0;
    const align = figure.dataset.align || 'center';
    figure.style.width = `${width}px`;
    figure.style.setProperty('--ve-image-height', `${height}px`);
    if (figure.dataset.placed === 'true' && oldWidth > 0) {
      if (align === 'center') figure.style.left = `${oldLeft + (oldWidth - width) / 2}px`;
      else if (align === 'right') figure.style.left = `${oldLeft + oldWidth - width}px`;
    }
  }
  function resizeObject(frame: HTMLElement, size: { width: number; height: number }, raw: ReturnType<typeof resizeBox>, handle?: Handle) {
    const block = blockOf(frame);
    if (!block) return;
    const next = fitResize(raw, size, handle, containerLimits(block));
    if (block.dataset.kind === 'figure') {
      changeGraphic(block, { size, next, free: next.free });
      positionFigureSize(block, next.width, next.height);
      return;
    }
    const table = frame.querySelector('table');
    if (!table) return;
    const source = collectBlocks().find(b => b.id === block.dataset.blockId);
    if (!source) return;
    const place = placementsRef.current.get(block.dataset.blockId || '');
    const base = place?.tableBaseWidth && place?.tableBaseHeight ? { width: place.tableBaseWidth, height: place.tableBaseHeight } : undefined;
    const tableScale = elementScale(table) * POINT_TO_PX;
    const nextSize = { ...next };
    if (Math.abs(next.height - size.height) > 0.02 && table.rows.length) {
      const rows = Array.from(table.rows);
      const starts = rows.map(row => row.getBoundingClientRect().height / tableScale);
      const minimums = rowMinimums(table, starts, rows.map((_, index) => index));
      const chrome = Math.max(0, frame.getBoundingClientRect().height / tableScale - starts.reduce((sum, value) => sum + value, 0));
      const minimumHeight = minimums.reduce((sum, value) => sum + value, 0) + chrome;
      if (minimumHeight > 0) nextSize.height = Math.max(nextSize.height, minimumHeight);
    }
    // Fixed-width p{} columns do not change total width through \tabcolsep:
    // their own widths absorb the change. Every column takes the same pixel
    // delta instead of scaling proportionally.
    const fixedWidths = gridColumns(table).some(col => col.dataset.width);
    const widths = columnWidths(table);
    const widthChanged = Math.abs(nextSize.width - size.width) > 0.02;
    let shiftedWidths: number[] | undefined;
    let effectiveWidth = nextSize.width;
    if (widthChanged && widths.length) {
      const total = widths.reduce((a, b) => a + b, 0);
      const shifted = shiftColumnWidths(widths, widths.map((_, index) => index), widths.map(() => 1), nextSize.width - total);
      shiftedWidths = shifted.widths;
      effectiveWidth = total + shifted.delta;
    }
    const spacing = fixedWidths ? { width: size.width, height: nextSize.height } : { ...nextSize, width: effectiveWidth };
    const narrowest = shiftedWidths && !fixedWidths ? Math.min(...shiftedWidths) : undefined;
    const resized = resizeTable(source.latex, tableColumnCount(table), size, spacing, base, narrowest);
    if (!fixedWidths && !resized?.layout) return;
    if (resized?.layout) {
      block.dataset.layoutPrefix = resized.layout.raw;
      block.dataset.fit = block.dataset.scale = block.dataset.tableHeight = '';
    }
    if (widthChanged) {
      delete table.dataset.fillLine;
      if (shiftedWidths) {
        gridColumns(table).forEach((col, i) => {
          col.dataset.adjustedWidth = String(shiftedWidths![i]);
          col.style.width = `${shiftedWidths![i] * POINT_TO_PX}px`;
        });
        table.dataset.requestedWidth = String(shiftedWidths.reduce((a, b) => a + b, 0));
      } else {
        delete table.dataset.requestedWidth;
        const ratio = nextSize.width / size.width;
        for (const col of gridColumns(table)) {
          if (col.dataset.adjustedWidth) col.dataset.adjustedWidth = String(Number(col.dataset.adjustedWidth) * ratio);
        }
      }
      positionTableWidth(block, effectiveWidth);
    }
    block.classList.add('ve-modified');
    scheduleBlockSourcePreview(block);
    markDirty();
    if (resized?.limited && !widths.length) setMessage(t('Table spacing reached its minimum.'));
  }

  function startObjectDrag(event: React.PointerEvent, frame: HTMLElement, edge?: Handle) {
    if (event.button !== 0 || cancelObjectDrag.current) return;
    const block = blockOf(frame);
    if (!block) return;
    event.preventDefault();
    clearDivider();
    const { clientX, clientY, pointerId } = event;
    const rect = frame.getBoundingClientRect();
    const scale = elementScale(block) * POINT_TO_PX;
    const size = { width: rect.width / scale, height: rect.height / scale };
    if (!size.width || !size.height) return;
    const limit = placementsRef.current.get(block.dataset.blockId || '')?.imageClearance;
    const limits = containerLimits(block);
    const gridLeft = parseFloat(block.style.getPropertyValue('--ve-grid-left')) || 0;
    const line = tableLine(block);
    let gesture: ReturnType<typeof resizeBox> | undefined;
    let ring: HTMLElement | null = null;
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      const dx = (ev.clientX - clientX) / scale;
      const dy = (ev.clientY - clientY) / scale;
      if (!gesture && Math.hypot(dx, dy) * scale < 3) return;
      gesture = edge ? fitResize(resizeBox(size, edge, dx, dy, ev.shiftKey, Math.max(2, 8 / scale)), size, edge, limits)
        : { ...size, x: dx, y: Math.max(dy, -(limit ?? Infinity)), free: false };
      ring = canvasRef.current?.querySelector<HTMLElement>('.ve-object-tools') ?? null;
      ring?.classList.add('ve-gesturing');
      if (edge && block.dataset.kind === 'table' && Number.isFinite(line.width)) {
        gesture.x = (line.left + Math.max(0, tableOffset(block, line.width - gesture.width * POINT_TO_PX)) - gridLeft) / POINT_TO_PX;
      }
      const { x, y, width, height } = gesture;
      if (ring) {
        ring.style.transform = `translate(${x * scale}px, ${y * scale}px)`;
        ring.style.width = width * scale + 'px';
        ring.style.height = height * scale + 'px';
      }
      if (block.dataset.kind === 'figure') {
        block.classList.add('ve-dragging');
        frame.style.transformOrigin = 'top left';
        frame.style.transform = `translate(${x * POINT_TO_PX}px, ${y * POINT_TO_PX}px) scale(${width / size.width}, ${height / size.height})`;
      }
    };
    const finish = (ev?: PointerEvent) => {
      if (ev && ev.pointerId !== pointerId) return;
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', finish);
      document.removeEventListener('pointercancel', finish);
      window.removeEventListener('blur', cancel);
      window.removeEventListener('keydown', escape, true);
      cancelObjectDrag.current = null;
      if (!gesture) return;
      block.classList.remove('ve-dragging');
      frame.style.transform = frame.style.transformOrigin = '';
      if (ring) {
        ring.classList.remove('ve-gesturing');
        ring.style.transform = '';
        ring.style.width = rect.width + 'px';
        ring.style.height = rect.height + 'px';
      }
      if (!frame.isConnected || ev?.type !== 'pointerup') return;
      suppressClickRef.current = true;
      setTimeout(() => { suppressClickRef.current = false; }, 0);
      if (edge) resizeObject(frame, size, gesture, edge);
      else changeGraphic(block, { move: { dx: gesture.x, dy: gesture.y } });
    };
    const cancel = () => finish();
    const escape = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); cancel(); }
    };
    cancelObjectDrag.current = cancel;
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', finish);
    document.addEventListener('pointercancel', finish);
    window.addEventListener('blur', cancel);
    window.addEventListener('keydown', escape, true);
  }
  function clearDivider() {
    const cell = dividerHover.current;
    if (!cell) return;
    cell.style.cursor = '';
    const frame = cell.closest('.ve-table-block')?.querySelector<HTMLElement>('.ve-table-frame');
    frame?.style.removeProperty('--ve-divider-x');
    frame?.style.removeProperty('--ve-row-divider-y');
    dividerHover.current = null;
  }
  function startEdgeColumnDrag(event: React.PointerEvent, table: HTMLTableElement, edge: 'left' | 'right', targets: number[], widths: number[], minimums: number[]) {
    const block = tableBlockOf(table);
    if (!block) return false;
    event.preventDefault();
    clearDivider();
    const frame = table.parentElement;
    const { pointerId, clientX } = event;
    const scale = elementScale(table) * POINT_TO_PX;
    const cols = gridColumns(table);
    const total = widths.reduce((sum, width) => sum + width, 0);
    const limit = containerLimits(block).width;
    const upper = Number.isFinite(limit) && limit > 0 ? Math.max(0, limit - total) : Infinity;
    const room = Math.min(...targets.map(index => Math.max(0, widths[index] - minimums[index])));
    const lower = -room * targets.length;
    const previousGridWidth = block.style.getPropertyValue('--ve-grid-width');
    const previousGridLeft = block.style.getPropertyValue('--ve-grid-left');
    const previousPreview = block.dataset.gridPreview;
    const linked = targets.length > 1;
    let next = widths;
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      const dx = (ev.clientX - clientX) / scale;
      const wanted = edge === 'left' ? -dx : dx;
      const delta = Math.max(lower, Math.min(upper, wanted));
      const shifted = shiftColumnWidths(widths, targets, minimums, delta);
      next = shifted.widths;
      for (const index of targets) cols[index].style.width = `${next[index] * POINT_TO_PX}px`;
      showEdgeDivider(table, edge, next);
      positionTableWidth(block, total + shifted.delta);
    };
    const restore = () => {
      table.classList.remove('ve-column-drag');
      frame?.style.removeProperty('--ve-divider-x');
      for (const index of targets) cols[index].style.width = `${widths[index] * POINT_TO_PX}px`;
      if (previousGridWidth) block.style.setProperty('--ve-grid-width', previousGridWidth);
      else block.style.removeProperty('--ve-grid-width');
      if (previousGridLeft) block.style.setProperty('--ve-grid-left', previousGridLeft);
      else block.style.removeProperty('--ve-grid-left');
      if (previousPreview !== undefined) block.dataset.gridPreview = previousPreview;
      else delete block.dataset.gridPreview;
    };
    const finish = (ev?: PointerEvent) => {
      if (ev && ev.pointerId !== pointerId) return;
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', finish);
      document.removeEventListener('pointercancel', finish);
      window.removeEventListener('blur', cancel);
      window.removeEventListener('keydown', key, linked);
      cancelColumnDrag.current = null;
      restore();
      if (ev?.type === 'pointerup' && table.isConnected) {
        suppressClickRef.current = true;
        setTimeout(() => { suppressClickRef.current = false; }, 0);
        commitWidths(table, widths, next, false);
        if (next.some((width, index) => Math.abs(width - widths[index]) > 0.001)) {
          positionTableWidth(block, next.reduce((sum, width) => sum + width, 0));
        }
      }
    };
    const cancel = () => finish();
    const key = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape') return;
      ev.preventDefault();
      ev.stopPropagation();
      if (!linked) return cancel();
      document.removeEventListener('pointermove', move);
      next = widths;
      restore();
    };
    cancelColumnDrag.current = cancel;
    table.classList.add('ve-column-drag');
    showEdgeDivider(table, edge, widths);
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', finish);
    document.addEventListener('pointercancel', finish);
    window.addEventListener('blur', cancel);
    window.addEventListener('keydown', key, linked);
    return true;
  }
  function startColumnDrag(event: React.PointerEvent, cell: HTMLTableCellElement) {
    if (event.button !== 0 || !event.isPrimary || cancelColumnDrag.current) return false;
    const divider = columnDivider(cell, event.clientX);
    if (!divider) return false;
    const minimums = minimumColumnWidths(divider.table);
    if (divider.edge) {
      const targets = edgeColumnIndices(divider.table, divider.edge, divider.widths.length);
      if (!targets.length) return false;
      return startEdgeColumnDrag(event, divider.table, divider.edge, targets, divider.widths, minimums);
    }
    event.preventDefault();
    clearDivider();
    const { table, index, widths } = divider;
    const { pointerId, clientX } = event;
    const scale = elementScale(table) * POINT_TO_PX;
    const drag = columnDrag(widths, index, minimums, selectedColumnIndices(table, widths.length));
    const cols = gridColumns(table);
    const linked = drag.affected.length > 2;
    let next = widths;
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      next = drag.move((ev.clientX - clientX) / scale);
      showDivider(table, index, next);
      for (const i of drag.affected) cols[i].style.width = `${next[i] * POINT_TO_PX}px`;
    };
    const restore = () => {
      table.classList.remove('ve-column-drag');
      table.parentElement?.style.removeProperty('--ve-divider-x');
      for (const i of drag.affected) cols[i].style.width = `${widths[i] * POINT_TO_PX}px`;
    };
    const finish = (ev?: PointerEvent) => {
      if (ev && ev.pointerId !== pointerId) return;
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', finish);
      document.removeEventListener('pointercancel', finish);
      window.removeEventListener('blur', cancel);
      window.removeEventListener('keydown', key, linked);
      cancelColumnDrag.current = null;
      restore();
      if (ev?.type === 'pointerup' && table.isConnected) {
        suppressClickRef.current = true;
        setTimeout(() => { suppressClickRef.current = false; }, 0);
        commitWidths(table, widths, next);
      }
    };
    const cancel = () => finish();
    const key = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape') return;
      ev.preventDefault();
      ev.stopPropagation();
      if (!linked) return cancel();
      // Keep the pointerup listener to consume the trailing click, or
      // releasing the mouse after Escape collapses the whole selection.
      document.removeEventListener('pointermove', move);
      next = widths;
      restore();
    };
    cancelColumnDrag.current = cancel;
    table.classList.add('ve-column-drag');
    showDivider(table, index, widths);
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', finish);
    document.addEventListener('pointercancel', finish);
    window.addEventListener('blur', cancel);
    window.addEventListener('keydown', key, linked);
    return true;
  }
  function startRowDrag(event: React.PointerEvent, cell: HTMLTableCellElement) {
    if (event.button !== 0 || !event.isPrimary || cancelRowDrag.current) return false;
    const divider = rowDivider(cell, event.clientY);
    if (!divider) return false;
    event.preventDefault();
    clearDivider();
    const { table, boundary } = divider;
    const selectedRows = selectedRowIndices(table);
    const targets = selectedRows.includes(boundary) ? selectedRows : [boundary];
    const rows = Array.from(table.rows);
    const frame = table.parentElement!;
    const { pointerId, clientY } = event;
    const scale = elementScale(table) * POINT_TO_PX;
    const startHeights = targets.map(index => rows[index].getBoundingClientRect().height / scale);
    const minimums = rowMinimums(table, startHeights, targets);
    const heightsFor = (change: number) => additiveRowHeights(startHeights, minimums, change);
    const previous = targets.map(index => ({
      height: rows[index].style.height,
      variable: rows[index].style.getPropertyValue('--ve-row-height'),
      hasVariable: rows[index].style.getPropertyValue('--ve-row-height') !== '',
      heightAttr: rows[index].dataset.height,
    }));
    let delta = 0;
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      delta = (ev.clientY - clientY) / scale;
      const heights = heightsFor(delta);
      targets.forEach((index, k) => {
        const row = rows[index];
        if (!row) return;
        const height = heights[k] * POINT_TO_PX;
        row.style.height = `${height}px`;
        row.style.setProperty('--ve-row-height', `${height}px`);
      });
      showRowDivider(table, boundary);
    };
    const finish = (ev?: PointerEvent) => {
      if (ev && ev.pointerId !== pointerId) return;
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', finish);
      document.removeEventListener('pointercancel', finish);
      window.removeEventListener('blur', cancel);
      window.removeEventListener('keydown', key);
      cancelRowDrag.current = null;
      table.classList.remove('ve-row-drag');
      frame.style.removeProperty('--ve-row-divider-y');
      if (ev?.type === 'pointerup' && table.isConnected && Math.abs(delta) > 0.01) {
        // The pointerup is followed by a click on the dragged cell; keep the
        // selected row range so the next drag still adjusts all selected rows.
        suppressClickRef.current = true;
        setTimeout(() => { suppressClickRef.current = false; }, 0);
        const heights = heightsFor(delta);
        targets.forEach((index, k) => {
          const row = rows[index];
          if (!row) return;
          const atMinimum = heights[k] <= minimums[k] + 0.01;
          if (Math.abs(heights[k] - startHeights[k]) < 0.01 && !atMinimum) {
            row.style.height = previous[k].height;
            if (previous[k].hasVariable) row.style.setProperty('--ve-row-height', previous[k].variable);
            else row.style.removeProperty('--ve-row-height');
            if (previous[k].heightAttr !== undefined) row.dataset.height = previous[k].heightAttr;
            else delete row.dataset.height;
            return;
          }
          if (atMinimum) {
            // A row at its natural minimum must not keep a \rule{0pt}{...}
            // strut: remove the explicit height so LaTeX uses its own row.
            row.style.removeProperty('height');
            row.style.removeProperty('--ve-row-height');
            delete row.dataset.height;
            return;
          }
          const cm = rowHeightCm(heights[k]);
          row.dataset.height = cm;
          row.style.height = cm;
          row.style.removeProperty('--ve-row-height');
        });
        afterTableChange(table);
        const active = activeCell();
        if (active?.isConnected && table.contains(active)) syncTableState(table, active);
        return;
      }
      targets.forEach((index, k) => {
        const row = rows[index];
        if (!row) return;
        row.style.height = previous[k].height;
        if (previous[k].hasVariable) row.style.setProperty('--ve-row-height', previous[k].variable);
        else row.style.removeProperty('--ve-row-height');
        if (previous[k].heightAttr !== undefined) row.dataset.height = previous[k].heightAttr;
        else delete row.dataset.height;
      });
    };
    const cancel = () => finish();
    const key = (ev: KeyboardEvent) => { if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); cancel(); } };
    cancelRowDrag.current = cancel;
    table.classList.add('ve-row-drag');
    showRowDivider(table, boundary);
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', finish);
    document.addEventListener('pointercancel', finish);
    window.addEventListener('blur', cancel);
    window.addEventListener('keydown', key);
    return true;
  }
  function startCellRangeDrag(event: React.PointerEvent, cell: HTMLTableCellElement, table: HTMLTableElement) {
    if (event.button !== 0 || event.shiftKey || event.ctrlKey || event.metaKey) return;
    const host = hostRef.current; if (!host) return;
    const startX = event.clientX, startY = event.clientY;
    rangeDragRef.current = { table, anchor: cell, started: false };
    const move = (ev: PointerEvent) => {
      const drag = rangeDragRef.current; if (!drag) return;
      const element = document.elementFromPoint(ev.clientX, ev.clientY);
      const over = element?.closest<HTMLTableCellElement>('td,th');
      if (!drag.started) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 4) return;
        if (!over || over.closest('table') !== drag.table || over === drag.anchor) return;
        drag.started = true;
        suppressClickRef.current = true;
        host.classList.add('ve-range-selecting');
        window.getSelection()?.removeAllRanges();
      }
      if (!over || over.closest('table') !== drag.table) return;
      ev.preventDefault();
      window.getSelection()?.removeAllRanges();
      activeTableRef.current = drag.table;
      activeCellRef.current = over;
      selectedCellsRef.current = cellsInTableRange(drag.table, drag.anchor, over);
      paintCellSelection();
      setTableActive(true);
      syncTableState(drag.table, over);
    };
    const finish = () => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', finish);
      document.removeEventListener('pointercancel', finish);
      host.classList.remove('ve-range-selecting');
      const drag = rangeDragRef.current;
      rangeDragRef.current = null;
      if (drag?.started) {
        cellAnchorRef.current = drag.anchor;
        setTimeout(() => { suppressClickRef.current = false; }, 0);
      }
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', finish);
    document.addEventListener('pointercancel', finish);
  }
  function onPointerMove(event: React.PointerEvent<HTMLDivElement>) {
    if (rangeDragRef.current?.started || cancelColumnDrag.current || cancelRowDrag.current || cancelObjectDrag.current) return;
    const drag = textDrag.current;
    if (drag && event.buttons === 1) {
      // Native selection follows hidden HTML whose lines can be in
      // another column. Correct both endpoints before the next paint.
      const { clientX, clientY } = event;
      drag.lastX = clientX;
      drag.lastY = clientY;
      if (drag.frame !== undefined) cancelAnimationFrame(drag.frame);
      drag.frame = requestAnimationFrame(() => {
        if (textDrag.current !== drag) return;
        const target = document.elementFromPoint(clientX, clientY);
        if (target) void selectPrintedRange(drag, target, clientX, clientY);
      });
    }
    const cell = (event.target as HTMLElement).closest<HTMLTableCellElement>('td,th');
    let divider = cell && columnDivider(cell, event.clientX);
    if (divider?.edge && !edgeColumnIndices(divider.table, divider.edge, divider.widths.length).length) divider = undefined;
    const rows = cell && !divider ? rowDivider(cell, event.clientY) : undefined;
    if (dividerHover.current !== cell || (!divider && !rows)) clearDivider();
    if (!cell || (!divider && !rows)) return;
    dividerHover.current = cell;
    const frame = cell.closest('.ve-table-block')?.querySelector<HTMLElement>('.ve-table-frame');
    if (divider) {
      cell.style.cursor = 'col-resize';
      frame?.style.removeProperty('--ve-row-divider-y');
      if (divider.edge) showEdgeDivider(divider.table, divider.edge, divider.widths);
      else showDivider(divider.table, divider.index, divider.widths);
    } else if (rows) {
      cell.style.cursor = 'row-resize';
      frame?.style.removeProperty('--ve-divider-x');
      showRowDivider(rows.table, rows.boundary);
    }
  }

  // ---- Editing events ----
  type Endpoint = { node: Node; index: number };
  type TextDrag = {
    origin?: Endpoint; pdf?: PdfPoint; build?: string; x: number; y: number;
    lastX?: number; lastY?: number; frame?: number;
    pages?: Map<number, Promise<WordPage | null>>;
  };
  const textDrag = useRef<TextDrag | null>(null);
  const projected = useRef<{ span: PdfSpan; build: string; anchor: Node; start: number; focus: Node; end: number; layer?: HTMLElement } | null>(null);
  function paintSelection(host: HTMLElement) {
    const current = projected.current, selection = window.getSelection();
    if (current && current.build === host.dataset.build && selection?.anchorNode === current.anchor &&
        selection.anchorOffset === current.start && selection.focusNode === current.focus && selection.focusOffset === current.end) {
      if (!current.layer?.isConnected) current.layer = paintPdfSpan(host, pdfSheets.current, current.span);
      return;
    }
    projected.current = null;
    if (copyRef.current?.firstChild) copyRef.current.replaceChildren();
    paintPrintedSelection(host, textDrag.current?.origin);
  }

  function pdfTarget(target: Element) {
    return !target.closest('.ve-modified, .ve-cell-pending, .ve-math-inline, .ve-math-block') &&
      (!target.closest('.ve-figure, .ve-table-block') || !!target.closest('[data-printed-caption]'));
  }

  // The PDF determines the text and rectangles. The editable range is a
  // bridge for native editing, formatting, source tracking and rich copy.
  // Never send an unmatched selection into the editable document.
  const printedNormalize = (value: string) => value.normalize('NFKC').replace(/\bLaTeX\b/gi, 'LATEX').replace(/\bTeX\b/gi, 'TEX').replace(/\s/g, '').replace(/’/g, "'");
  function printedPieces(range: Range) {
    const pieces: { text?: string; object?: boolean }[] = [];
    const append = (text: string) => {
      if (!text) return;
      const last = pieces.at(-1);
      if (last && last.text !== undefined) last.text += text;
      else pieces.push({ text });
    };
    const walk = (node: Node) => {
      if (node.nodeType === Node.TEXT_NODE) { append(node.textContent || ''); return; }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const el = node as HTMLElement;
      if (el.matches('.ve-label-inline, .ve-comment-inline, .katex-mathml')) return;
      if (el.getAttribute('contenteditable') === 'false') {
        const last = pieces.at(-1);
        if (!last || !last.object) pieces.push({ object: true });
        return;
      }
      for (const child of Array.from(el.childNodes)) walk(child);
    };
    const fragment = range.cloneContents();
    for (const child of Array.from(fragment.childNodes)) walk(child);
    return pieces;
  }
  function rangeMatchesPrinted(range: Range, span: { text: string }) {
    // A cross-block selection containing a read-only raw/float block must keep
    // projecting the printed PDF text instead of copying LaTeX wrappers.
    if (range.cloneContents().querySelector('.ve-raw, .ve-figure, .ve-table-block, .ve-comment')) return false;
    const pieces = printedPieces(range);
    const firstText = pieces.findIndex(piece => piece.text !== undefined && printedNormalize(piece.text).length > 0);
    if (firstText < 0) return pieces.some(piece => piece.object) && printedNormalize(span.text).length > 0;
    const lastText = pieces.findLastIndex(piece => piece.text !== undefined && printedNormalize(piece.text).length > 0);
    const leadingObject = pieces.slice(0, firstText).some(piece => piece.object);
    const trailingObject = pieces.slice(lastText + 1).some(piece => piece.object);
    const segments = pieces.map(piece => piece.text === undefined ? '' : printedNormalize(piece.text)).filter(Boolean);
    const pdf = printedNormalize(span.text);
    let cursor = 0;
    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i];
      const at = pdf.indexOf(segment, cursor);
      if (at < 0) return false;
      if (i === 0 && !leadingObject && at !== 0) return false;
      cursor = at + segment.length;
    }
    if (!trailingObject && cursor !== pdf.length) {
      return /^[\d*†‡§]+$/.test(pdf.slice(cursor));
    }
    return true;
  }
  async function selectPrintedRange(drag: TextDrag, target: Element, x: number, y: number, whole = false) {
    const host = hostRef.current, copy = copyRef.current, key = drag.build;
    if (!host || !copy || !host.contains(target) || (!whole && Math.hypot(x - drag.x, y - drag.y) <= 2)) return;
    const version = ++selectionVersion.current;
    const focus = drag.pdf && pdfTarget(target) && pdfPoint(host, pdfSheets.current, x, y);
    let span: PdfSpan | undefined;
    if (drag.pdf && focus && key && key === host.dataset.build) {
      const first = Math.min(drag.pdf.page, focus.page);
      const count = Math.abs(drag.pdf.page - focus.page) + 1;
      // Pin pages for this gesture even when it spans more than the normal
      // LRU cache. Release them with the drag, not with the document.
      const cache = drag.pages ??= new Map();
      const pages = await Promise.all(Array.from({ length: count }, (_, i) => {
        const page = first + i;
        if (!cache.has(page)) cache.set(page, pageWords(key, page));
        return cache.get(page)!;
      }));
      if (version !== selectionVersion.current || !host.isConnected || host.dataset.build !== key || key !== buildKeyRef.current) return;
      if (pages.every((data): data is WordPage => !!data)) span = pdfSpan(pages, drag.pdf, focus, whole);
    }
    const selection = window.getSelection();
    if (!selection) return;
    const block = target.closest<HTMLElement>(PRINTED_TEXT_SELECTOR);
    const point = block && printedPoint(block, x, y, whole, whole);
    const origin = whole ? point?.a : drag.origin;
    const end = point?.b;
    let mapped = origin && end && host.contains(origin.node) && host.contains(end.node) &&
      origin.index <= (origin.node.textContent?.length ?? 0) && end.index <= (end.node.textContent?.length ?? 0);
    // A mapped double-click has already selected the word in onClick.
    // Keep the native selection, including font boundaries and compounds.
    if (whole && mapped) return;
    if (mapped && span && origin && end) {
      const range = document.createRange();
      range.setStart(origin.node, origin.index);
      if (range.comparePoint(end.node, end.index) < 0) range.setStart(end.node, end.index);
      else range.setEnd(end.node, end.index);
      const value = range.toString();
      if (!samePrintedText(value, span) && !rangeMatchesPrinted(range, span)) {
        // Lists, captions and theorem statements have generated labels
        // outside the editable runs. Preserve their native semantics when
        // the body agrees.
        const list = block?.matches('.ve-list');
        const caption = block?.hasAttribute('data-printed-caption');
        const statement = block?.matches('.ve-statement');
        const stripPrefix = (text: string, prefix: string) => {
          const wanted = prefix.normalize('NFKC').replace(/\s/g, '');
          if (!wanted) return text;
          let matched = 0, i = 0;
          while (i < text.length && matched < wanted.length) {
            const char = String.fromCodePoint(text.codePointAt(i)!);
            if (!/\s/.test(char)) {
              const norm = char.normalize('NFKC');
              if (!wanted.startsWith(norm, matched)) return text;
              matched += norm.length;
            }
            i += char.length;
          }
          return matched === wanted.length ? text.slice(i).replace(/^\s+/, '') : text;
        };
        const body = list ? span.text.replace(/(^|\n)\s*(?:[•◦▪]|\d+\.)\s+/g, '$1')
          : caption ? span.text.replace(/^(?:figure|fig\.|table)\s+[\dIVXLCDM.:]+\s+/i, '')
          : statement ? stripPrefix(span.text, block?.dataset.printedPrefix || '') : span.text;
        const bodySpan = { ...span, text: body };
        if (!((list || caption || statement) && (samePrintedText(value, bodySpan) || rangeMatchesPrinted(range, bodySpan)))) mapped = false;
      }
    }
    // Chromium clips copied text to the editing host at the anchor. Use
    // the outer boundary when a whole read-only statement is selected.
    const boundary = (point: { node: Node; index: number }) => {
      const parent = point.node.parentElement?.closest('[data-printed-statement]');
      if (parent?.parentElement === host &&
          (point.index === 0 || point.index === point.node.textContent?.length)) {
        return { node: parent, index: point.index ? 1 : 0 };
      }
      return point;
    };
    if (mapped && origin && end) {
      if (copy.firstChild) copy.replaceChildren();
      const a = origin.node === end.node ? origin : boundary(origin);
      const b = origin.node === end.node ? end : boundary(end);
      if (!host.contains(document.activeElement)) host.focus({ preventScroll: true });
      selection.setBaseAndExtent(a.node, a.index, b.node, b.index);
    } else if (span) {
      clearTimeout(locateTimerRef.current);
      savedRangeRef.current = null;
      if (copy.textContent !== span.text) copy.textContent = span.text;
      copy.focus({ preventScroll: true });
      const node = copy.firstChild!;
      selection.setBaseAndExtent(node, span.backward ? span.text.length : 0, node, span.backward ? 0 : span.text.length);
    } else return;
    if (span && key && selection.anchorNode && selection.focusNode) {
      projected.current = { span, build: key, anchor: selection.anchorNode, start: selection.anchorOffset,
        focus: selection.focusNode, end: selection.focusOffset };
      for (const el of host.querySelectorAll('.ve-projected')) el.classList.remove('ve-projected');
      if (mapped && selection.rangeCount) {
        const range = selection.getRangeAt(0);
        const common = range.commonAncestorContainer;
        const owner = (common instanceof Element ? common : common.parentElement)?.closest('.ve-block');
        if (owner) owner.classList.add('ve-projected');
        else for (const el of host.querySelectorAll(':scope > .ve-block')) if (range.intersectsNode(el)) el.classList.add('ve-projected');
      }
    }
    paintSelection(host);
  }
  function onPointerDown(event: React.PointerEvent<HTMLDivElement>) {
    const target = event.target as HTMLElement;
    const text = target.closest<HTMLElement>(PRINTED_TEXT_SELECTOR);
    const start = text && event.button === 0 && !event.shiftKey && event.pointerType === 'mouse'
      ? printedPoint(text, event.clientX, event.clientY, false)?.a : null;
    selectionVersion.current++;
    projected.current = null;
    const host = hostRef.current;
    const pdf = host && event.button === 0 && !event.shiftKey && event.pointerType === 'mouse' && pdfTarget(target)
      ? pdfPoint(host, pdfSheets.current, event.clientX, event.clientY) : undefined;
    textDrag.current = start || pdf ? { origin: start ?? undefined, pdf, build: host?.dataset.build, x: event.clientX, y: event.clientY } : null;
    // The hidden HTML selection may cover a completely different printed
    // line. Prevent starting a native text move outside the visible range.
    const selection = window.getSelection();
    if (start && selection?.rangeCount && !selection.isCollapsed) {
      const marks = hostRef.current?.querySelectorAll('.ve-highlight');
      if (marks?.length && !Array.from(marks).some(mark => {
        const r = mark.getBoundingClientRect();
        return event.clientX >= r.left && event.clientX <= r.right && event.clientY >= r.top && event.clientY <= r.bottom;
      })) selection.collapse(start.node, start.index);
    }
    if (target.closest('.ve-block')) activateBlock(target); else clearActiveBlocks();
    const cell = target.closest<HTMLTableCellElement>('td,th');
    if (cell) {
      if (startColumnDrag(event, cell) || startRowDrag(event, cell)) return;
      const table = cell.closest<HTMLTableElement>('table');
      if (event.shiftKey || event.metaKey || event.ctrlKey) event.preventDefault();
      if (table && hostRef.current?.contains(table)) startCellRangeDrag(event, cell, table);
    }
  }
  function onClick(event: React.MouseEvent<HTMLDivElement>) {
    const host = hostRef.current;
    if (!host) return;
    if (suppressClickRef.current) { suppressClickRef.current = false; return; }
    const target = event.target as HTMLElement;
    if (projected.current && copyRef.current?.contains(window.getSelection()?.anchorNode ?? null)) return;
    // A pointerdown on a block activates it; keep it active even if the click
    // event is retargeted to the contenteditable host after a focus change.
    const clickedBlock = target.closest<HTMLElement>('.ve-block') || host.querySelector<HTMLElement>('.ve-block.ve-active');
    if (clickedBlock) activateBlock(clickedBlock);
    const special = target.closest<HTMLElement>('[data-printed-caption], [data-printed-statement]');
    if (special && !event.shiftKey && event.detail > 0 && event.detail <= 2) {
      const point = printedPoint(special, event.clientX, event.clientY, event.detail === 2);
      const selection = window.getSelection();
      if (point && selection && (selection.isCollapsed || event.detail === 2)) {
        if (!host.contains(document.activeElement)) host.focus({ preventScroll: true });
        selection.setBaseAndExtent(point.a.node, point.a.index, point.b.node, point.b.index);
      }
    } else if (clickedBlock?.dataset.kind === 'raw') {
      queueLocate(clickedBlock, { x: event.clientX, y: event.clientY });
    } else if (clickedBlock && !clickedBlock.matches('.ve-table-block, .ve-figure')) {
      const editable = target.closest<HTMLElement>('.ve-list > li') ??
        (clickedBlock.matches(EDITABLE_SELECTOR) ? clickedBlock : clickedBlock.querySelector<HTMLElement>(EDITABLE_SELECTOR));
      const selection = window.getSelection();
      const anchor = selection?.anchorNode;
      const extend = event.shiftKey && clickedBlock.matches('.ve-list') && anchor && host.contains(anchor);
      const point = (!event.shiftKey || extend) && event.detail > 0 && event.detail <= 2 && !target.closest('.ve-math-inline')
        ? printedPoint(clickedBlock, event.clientX, event.clientY, event.detail === 2) : null;
      if (point && extend && selection) {
        if (!host.contains(document.activeElement)) host.focus({ preventScroll: true });
        selection.setBaseAndExtent(anchor, selection.anchorOffset, point.a.node, point.a.index);
      } else if (point && (selection?.isCollapsed || event.detail === 2)) {
        if (!host.contains(document.activeElement)) host.focus({ preventScroll: true });
        selection?.setBaseAndExtent(point.a.node, point.a.index, point.b.node, point.b.index);
      } else if (editable && (!selection || selection.isCollapsed) && (!anchor || !editable.contains(anchor) || anchor === editable)) {
        if (!host.contains(document.activeElement)) host.focus({ preventScroll: true });
        const caret = document.caretRangeFromPoint?.(event.clientX, event.clientY);
        if (caret && editable.contains(caret.startContainer)) {
          selection?.removeAllRanges(); selection?.addRange(caret);
        } else {
          placeCaret(editable, false);
        }
      }
    }
    const figure = clickedBlock?.matches('.ve-figure') ? clickedBlock : null;
    const captionTarget = target.closest('.ve-figure-caption');
    if (figure && host.contains(figure) && !captionTarget) {
      selectFigure(figure);
      host.focus({ preventScroll: true });
      window.getSelection()?.removeAllRanges();
    }
    else clearFigureSelection();
    const cell = target.closest<HTMLTableCellElement>('td,th');
    if (cell && host.contains(cell) && cell.closest('.ve-table-block')) {
      const table = cell.closest<HTMLTableElement>('table');
      const anchor = cellAnchorRef.current;
      activeTableRef.current = table;
      if (event.shiftKey && anchor?.isConnected && table && anchor.closest('table') === table) {
        selectedCellsRef.current = cellsInTableRange(table, anchor, cell);
        activeCellRef.current = cell;
      } else if (event.ctrlKey || event.metaKey) {
        activeCellRef.current = cell;
        if (selectedCellsRef.current.has(cell)) selectedCellsRef.current.delete(cell); else selectedCellsRef.current.add(cell);
        cellAnchorRef.current = cell;
      } else {
        activeCellRef.current = cell;
        selectedCellsRef.current = new Set([cell]);
        cellAnchorRef.current = cell;
      }
      paintCellSelection(); setTableActive(true); syncTableState(table!, cell);
      if (painterRef.current?.mode === 'cell') { applyPaintedCell(painterRef.current.cell || {}); return; }
    } else if (activeTableRef.current) clearCellSelection();
    const selection = window.getSelection();
    if (selection?.anchorNode) queueLocate(selection.anchorNode, { x: event.clientX, y: event.clientY });
  }
  function onHostMouseUp(event: React.MouseEvent<HTMLDivElement>) {
    const drag = textDrag.current;
    textDrag.current = null;
    // Keep the original text offset across native autoscroll. Only the
    // release point is in the new viewport, possibly in another paragraph.
    if (drag) {
      // MouseEvent rounds down the fractional PointerEvent coordinates.
      const x = drag.lastX, y = drag.lastY;
      const same = x !== undefined && y !== undefined && Math.floor(x) === event.clientX && Math.floor(y) === event.clientY;
      selectPrintedRange(drag, event.target as HTMLElement, same ? x : event.clientX, same ? y : event.clientY);
    }
    const current = painterRef.current;
    if (!current || current.mode !== 'text') return;
    setTimeout(() => {
      if (painterRef.current !== current) return;
      const range = getRange();
      if (range) applyPaintedText(current.text || { bold: false, italic: false, underline: false, font: '', size: '' });
    }, 0);
  }
  function onDoubleClick(event: React.MouseEvent<HTMLDivElement>) {
    const target = event.target as HTMLElement;
    if (target.closest('.ve-block')) activateBlock(target);
    const hit = target.closest<HTMLTableCellElement>('.ve-table td');
    if (hit && !target.closest('.ve-math-inline')) {
      event.preventDefault();
      focusCell(hit);
      openCellEditor();
      return;
    }
    const math = target.closest<HTMLElement>('.ve-math-block, .ve-math-inline');
    if (!math) {
      const host = hostRef.current;
      if (host && pdfTarget(target) && !event.shiftKey) {
        const x = event.clientX, y = event.clientY;
        const pdf = pdfPoint(host, pdfSheets.current, x, y);
        if (pdf) void selectPrintedRange({ pdf, x, y, build: host.dataset.build }, target, x, y, true);
      }
      return;
    }
    event.preventDefault();
    const isBlock = math.classList.contains('ve-math-block');
    const current = math.dataset.latex || '';
    setPrompt({
      title: isBlock ? t('Edit formula') : t('Edit inline formula'), value: isBlock ? mathLatexBody(current) : current,
      apply: value => {
        if (isBlock) {
          const body = value.trim();
          const full = `\\[\n${body}\n\\]`;
          math.dataset.latex = full; math.innerHTML = mathHtmlFor(body, true);
        } else {
          const body = value.trim();
          math.dataset.latex = body; math.innerHTML = mathHtmlFor(body);
        }
        markDirty();
      },
    });
  }
  function onPointerDownCapture(event: React.PointerEvent<HTMLDivElement>) {
    const target = event.target as HTMLElement;
    const figure = target.closest<HTMLElement>('.ve-figure');
    const frame = target.closest<HTMLElement>('.ve-figure-frame');
    if (figure?.dataset.kind === 'figure' && frame && event.button === 0) {
      selectFigure(figure);
      hostRef.current?.focus({ preventScroll: true });
      window.getSelection()?.removeAllRanges();
      startObjectDrag(event, frame);
    }
  }

  // ---- Save ----
  function collectBlocks(live = false) {
    const host = hostRef.current;
    if (!host) return [];
    const cache = live ? historyRef.current?.previewSources(host) : undefined;
    const bases = new Map(blocksRef.current.map(block => [block.id, block]));
    const next: VisualBlock[] = [];
    let previousFile = mainDocument;
    const elements = Array.from(host.children).filter((child): child is HTMLElement => child instanceof HTMLElement && child.classList.contains('ve-block'));
    for (const element of elements) {
      if (element.dataset.owner) continue;
      const id = element.dataset.blockId || '';
      const base = id ? bases.get(id) : undefined;
      // Inserted blocks can inherit a different file when their neighbours move.
      const cached = base && cache?.get(element);
      if (cached && cached.base === base) {
        next.push(cached.block);
        previousFile = cached.base.file;
        continue;
      }
      const block = serializeBlockElement(element, base, previousFile, mainDocument);
      // An HTML round trip can normalize untouched macros, float placement
      // and column specifications. Keep the original source in those cases.
      // Reapplying a boxed underline can reproduce the initial DOM. Keep
      // the user's new, breakable formatting when the old group was replaced.
      const reappliedUnderline = base?.latex.includes('\\underline') && /\\(?:uline|papilotulhl)\{/.test(block.latex)
        && element.querySelector(':is(u, [data-underline="true"]):not([data-source-underline])');
      const reappliedItalic = base?.latex.includes('\\textit') && block.latex.includes('\\papilotit{')
        && element.querySelector(':is(em, i, [data-italic="true"]):not([data-source-italic])');
      const widthColumns = block.kind === 'table'
        ? Array.from(element.querySelectorAll<HTMLTableColElement>('colgroup col'))
        : [];
      const widths = widthColumns.map(col => Number(col.dataset.adjustedWidth) || undefined);
      const resolvedWidths = widthColumns.map(col => {
        const adjusted = Number(col.dataset.adjustedWidth);
        if (adjusted > 0) return adjusted;
        const measured = parseFloat(col.style.width) / POINT_TO_PX;
        return measured > 0 ? measured : undefined;
      });
      const widthAdjusted = widths.some(Boolean);
      const baseline = baselineRef.current.get(id);
      const preserveSource = base && !reappliedUnderline && !reappliedItalic && !base.latex.includes('\\colorbox[HTML]');
      if (preserveSource && baseline === block.latex && !widthAdjusted) {
        const original = parsedRef.current?.files[base.file];
        if (original) block.latex = original.text.slice(base.start, base.end);
      } else if (preserveSource && baseline && base.table && block.table && element.querySelector('table[data-averaged-rows]') &&
          withRowHeights(baseline, base.table.rows, block.table.rows) === block.latex) {
        // Only the struts changed. Preserve the author's column specs, cell
        // spacing and rules without discarding any concurrent content edits.
        block.latex = withRowHeights(base.latex, base.table.rows, block.table.rows) ?? block.latex;
      }
      const paging = element.dataset.paging ?? (baseline ? base?.table?.paged : undefined);
      if (block.table && base?.table?.paged && block.latex.startsWith('\\begingroup% Papilot ')) {
        block.latex = shortTable(block.latex) ?? block.latex;
      }
      if (block.table && element.dataset.paging && base?.table?.env === 'longtable') {
        block.latex = shortTable(block.latex) ?? block.latex;
        block.table.env = 'tabular';
        block.table.outer = 'table';
      }
      if (block.table && element.dataset.floatSpan !== undefined) {
        const span = element.dataset.floatSpan === 'true';
        const env = span ? 'table*' : 'table';
        block.latex = block.latex.replace(/^\\begin\{table\*?\}/, '\\begin{' + env + '}')
          .replace(/\\end\{table\*?\}$/, '\\end{' + env + '}');
        block.table.span = span;
        block.table.outer = env;
      }
      if (block.kind === 'table' && widthAdjusted) block.latex = withColumnWidths(block.latex, widths, false, resolvedWidths);
      const fill = block.kind === 'table' && element.querySelector<HTMLTableElement>('table[data-fill-line]')?.dataset.fillLine;
      if (fill) block.latex = fillTableLine(block.latex, fill.split(',').map(Number));
      if (block.kind === 'table' && (element.dataset.alignEdited || (baseline && element.dataset.tableAlign === 'right'))) {
        block.latex = withTableAlignment(block.latex, element.dataset.tableAlign as TableAlignment);
      }
      if (block.table && (paging === 'longtable' || paging === 'supertabular')) {
        const dual = host.dataset.twoColumn === 'true';
        const converted = pagedTable(block.latex, dual);
        if (converted) {
          block.latex = converted;
          block.table.paged = dual ? 'supertabular' : 'longtable';
        }
      }
      next.push(block);
      if (base) {
        cache?.set(element, { base, block });
        previousFile = base.file;
      }
    }
    return next;
  }
  function liveSource() {
    return visualDraft(parsedRef.current!, collectBlocks(true), hostRef.current?.dataset.twoColumn === 'true');
  }
  function snapshotEdits() {
    const source = visualDraft(parsedRef.current!, collectBlocks(), hostRef.current?.dataset.twoColumn === 'true');
    const files = Object.entries(source.files)
      .filter(([file, state]) => state.text !== savedTextRef.current.get(file))
      .map(([file, state]) => ({ file, text: state.text, revision: state.revision }));
    return { source, files };
  }

  async function cacheRecovery() {
    if (recoveryBusyRef.current || !dirtyRef.current || !hostRef.current || !parsedRef.current || loadingRef.current || savingRef.current || composingRef.current) return;
    recoveryBusyRef.current = true;
    try {
      const { files } = snapshotEdits();
      const route = `/projects/${encodeURIComponent(projectId)}/manuscript/recovery`;
      if (!files.length) { await api(`${route}/clear`, {}); return; }
      await api(route, { document: mainDocument, files });
    } catch { /* A cache write must never interrupt editing or saving. */ }
    finally { recoveryBusyRef.current = false; }
  }

  async function save(cellCommit = false) {
    const parsed = parsedRef.current;
    if (!hostRef.current || !parsed || saving || (!dirty && !cellCommit)) return;
    const savingEdit = editRef.current;
    setSaving(true); setMessage(t('Saving…'));
    try {
      const snapshot = snapshotEdits();
      const { source, files } = snapshot;
      // Ctrl+S can arrive before the delayed preview. Never persist a column
      // edit until this exact snapshot has passed the same PDF check.
      if (hostRef.current.querySelector('table[data-requested-width], [data-paging], [data-float-span]') ||
          source.blocks.some(b => b.table?.paged)) {
        if (!await previewDraft(snapshot, savingEdit) || savingEdit !== editRef.current) return;
      }
      // An earlier save can finish while editing or validating the column
      // widths. Clearing dirty must not put its PDF on top of this draft.
      const beforeWrite = publishedRef.current.key;
      for (const file of files) {
        const result = await api<{ source: SourceFile }>(`/projects/${encodeURIComponent(projectId)}/manuscript/source`, { id: uuid(), ...file });
        parsed.files[file.file].revision = result.source.revision;
        savedTextRef.current.set(file.file, file.text);
      }
      savedDraftRef.current = source;
      void api(`/projects/${encodeURIComponent(projectId)}/manuscript/recovery/clear`, {}).catch(() => undefined);
      lastBuildKeyRef.current = files.length ? beforeWrite : undefined;
      if (savingEdit === editRef.current) {
        setDirty(false);
        setDraftState('idle');
        setMessage(files.length ? t('Saved and recompiling…') : t('No changes to save'));
      }
      onSavedRef.current?.();
    } catch (error) {
      if (hostRef.current?.querySelector('table[data-requested-width]')) setDraftState('failed');
      setMessage(error instanceof Error ? error.message : String(error));
    } finally { setSaving(false); }
  }

  const borderLabels = {
    top: t('Top'), bottom: t('Bottom'), left: t('Left'), right: t('Right'), innerH: t('Inner H'), innerV: t('Inner V'),
  };
  const borderIcons = {
    top: 'veBorderTop', bottom: 'veBorderBottom', left: 'veBorderLeft', right: 'veBorderRight', innerH: 'veBorderHorizontal', innerV: 'veBorderVertical',
  };
  const selectedFigure = figureActive;
  const picture = figureActive && !figurePreviewMode ? figureBlock() : null;
  const grid = tableActive ? activeTable() : null;
  const gridBlock = grid && tableBlockOf(grid);
  const gridModel = gridBlock ? blocksRef.current.find(b => b.id === gridBlock.dataset.blockId)?.table : undefined;
  const isPaged = gridBlock?.dataset.paging !== undefined ? gridBlock.dataset.paging !== 'short'
    : !!gridModel?.paged || gridModel?.env === 'longtable';
  const floatTable = gridBlock?.dataset.outer === 'table' || gridBlock?.dataset.outer === 'table*' || gridBlock?.dataset.paging === 'short';
  const conversionButton = (label: string, icon: string, pressed: boolean, run: () => void, disabled = false) =>
    <button type="button" className="ve-tool" aria-label={label} title={label} aria-pressed={pressed}
      disabled={disabled} onClick={run}><Icon name={icon} size={16}/></button>;
  const frame = picture?.querySelector<HTMLElement>('.ve-figure-frame') || grid?.closest<HTMLElement>('.ve-table-frame');
  const cells = grid ? targetCells() : [];
  const actions = picture ? (['left', 'center', 'right'] as const).map((align, index) => ({
    label: [t('Left'), t('Center'), t('Right')][index], icon: ['veAlignLeft', 'veAlignCenter', 'veAlignRight'][index],
    pressed: figureUi.align === align, run: () => applyFigureAlign(align),
  })) : [
    ...(cells.length === 1 ? [{ label: t('Edit cell'), icon: 'penLine', run: () => openCellEditor() }] : []),
    { label: t('Row above'), icon: 'veRowAbove', run: () => addRow('above') },
    { label: t('Row below'), icon: 'veRowBelow', run: () => addRow('below') },
    { label: t('Column left'), icon: 'veColumnLeft', run: () => addColumn('left') },
    { label: t('Column right'), icon: 'veColumnRight', run: () => addColumn('right') },
  ];
  const selectInPanel = tablePanel === 'borders' || (tablePanel === 'shading' && formatCells);
  const selectionTools = <>
    <button type="button" className="ve-tool" title={t('Select row')} aria-label={t('Select row')} onClick={() => selectCells('row')}><Icon name="veSelectRow" size={16}/></button>
    <button type="button" className="ve-tool" title={t('Select column')} aria-label={t('Select column')} onClick={() => selectCells('column')}><Icon name="veSelectColumn" size={16}/></button>
    <button type="button" className="ve-tool" title={t('Select table')} aria-label={t('Select table')} onClick={() => selectCells('table')}><Icon name="veSelectTable" size={16}/></button>
  </>;
  const fillButton = <button type="button" title={t('Fill container width')} aria-label={t('Fill container width')} className="ve-tool" onClick={fillContainer}><Icon name="veWidth" size={16}/></button>;
  const widthScaleControls = <>
    <label className="ve-field ve-ratio-field"><span>{t('Width ratio')}</span><input type="number" min="0" max="1" step="0.05" inputMode="decimal" aria-label={t('Width ratio')} placeholder="0–1" value={widthRatio}
      onChange={event => {
        const value = event.target.value;
        setWidthRatio(value);
        const ratio = Number(value);
        if (value.trim() && Number.isFinite(ratio) && ratio > 0 && ratio <= 1) scaleActiveObject(ratio);
      }}
      onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); applyWidthRatio(); } }}/></label>
    {fillButton}
  </>;
  return <div className="visual-editor" data-preview={draftState} data-shared-view={initialViewport ? '' : undefined}>
    <div className="ve-toolbar" role="toolbar" aria-label={t('Visual editor')}>
      <div className="ve-toolbar-top" style={initialViewport?.toolbarHeight ? { height: initialViewport.toolbarHeight } : undefined}>
        {lead}
        {pagesRef.current.length > 0 && <div className="ve-zoom" role="group" aria-label={t('Zoom')}>
          <button type="button" className="ve-tool" aria-label={t('Zoom out')} title={t('Zoom out')} disabled={zoom <= 50} onClick={() => setZoom(Math.max(50, zoom - 25))}><Icon name="minus" size={14}/></button>
          <button type="button" className="ve-tool text" aria-label={t('Fit width')} title={t('Fit width')} onClick={() => setZoom(100)}>{zoom}%</button>
          <button type="button" className="ve-tool" aria-label={t('Zoom in')} title={t('Zoom in')} disabled={zoom >= 400} onClick={() => setZoom(Math.min(400, zoom + 25))}><Icon name="plus" size={14}/></button>
        </div>}
        <button type="button" className="button primary compact" disabled={(!dirty && !editingCell) || saving} onClick={() => void save()}>{saving ? t('Saving…') : t('Save')}</button>
        <button type="button" className="button ghost compact" disabled={saving || loading} onClick={() => { if (canLeave()) void api(`/projects/${encodeURIComponent(projectId)}/manuscript/recovery/clear`, {}).catch(() => undefined).then(() => load(false)); }}>{t('Reload')}</button>
        <span className="ve-status" role="status" title={message}>{loading ? t('Loading…') : message || (draftState === 'pending' ? t('Compiling the PDF…') : dirty ? t('Unsaved changes') : t('Saved'))}</span>
        <div className="ve-toolbar-end">{tools}</div>
      </div>
      <div className="ve-toolbar-bottom">
      <div className="ve-command-rows" role={tableActive ? 'group' : undefined} aria-label={tableActive ? t('Table tools') : undefined}>
      <div className="ve-toolbar-row">
        <button type="button" className="ve-tool" title={t('Undo')} aria-label={t('Undo')} onMouseDown={event => event.preventDefault()} onClick={() => stepHistory(false)}><Icon name="restore" size={14}/></button>
        <button type="button" className="ve-tool" title={t('Redo')} aria-label={t('Redo')} onMouseDown={event => event.preventDefault()} onClick={() => stepHistory(true)}><Icon name="redo" size={14}/></button>
        <span className="ve-divider"/>
        {tableActive ? <>
          <label className="ve-field"><span>{t('Row height')}</span><input type="text" inputMode="decimal" aria-label={t('Row height')} placeholder="cm" value={rowHeight}
            onChange={e => setRowHeight(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); applyRowHeight(); } }}
            onBlur={e => { if (e.currentTarget.value !== (activeCell()?.parentElement?.dataset.height || '').replace(/cm$/, '')) applyRowHeight(); }}/></label>
          <button type="button" title={t('Average row heights')} aria-label={t('Average row heights')} className="ve-tool" onClick={averageRowHeights}><Icon name="veRows" size={16}/></button>
          {widthScaleControls}
          {floatTable && conversionButton(tableSpan ? t('Switch to narrow table') : t('Switch to wide table'), 'veFloatSpan', tableSpan, () => changeTableSpan(!tableSpan), isPaged)}
          {(floatTable || isPaged) && conversionButton(isPaged ? t('Switch to short table') : t('Switch to long table'), 'vePageBreak', isPaged, changePagination)}
          {gridBlock && gridBlock.dataset.outer !== 'bare' && <span role="group" aria-label={t('Table')} className="ve-table-align">
            {(['left', 'center', 'right'] as const).map((align, index) => {
              const label = t('Table') + ' · ' + [t('Left'), t('Center'), t('Right')][index];
              return <button key={align} type="button" className="ve-tool" title={label} aria-label={label}
                aria-pressed={gridBlock.dataset.tableAlign === align} onClick={() => applyTableAlignment(align)}>
                <Icon name={['veAlignLeft', 'veAlignCenter', 'veAlignRight'][index]} size={16}/>
              </button>;
            })}
          </span>}
          <button type="button" title={t('Column width')} aria-label={t('Column width')} className={'ve-tool' + (tablePanel === 'columns' ? ' active' : '')} aria-expanded={tablePanel === 'columns'} onClick={() => setTablePanel(panel => panel === 'columns' ? null : 'columns')}><Icon name="veColumnWidth" size={16}/></button>
          <button type="button" title={t('Average columns')} aria-label={t('Average columns')} className="ve-tool" disabled={!tableUi.canAverage} onClick={averageColumns}><Icon name="veEqualColumns" size={16}/></button>
          <label className="ve-check"><input type="checkbox" checked={tableSpan} disabled={isPaged} onChange={e => changeTableSpan(e.target.checked)}/><span>{t('Span both columns')}</span></label>
          <span className="ve-divider" role="separator" aria-orientation="vertical"/>
          <button type="button" title={t('Borders')} aria-label={t('Borders')} className={'ve-tool' + (tablePanel === 'borders' ? ' active' : '')} aria-expanded={tablePanel === 'borders'} onClick={() => setTablePanel(panel => panel === 'borders' ? null : 'borders')}><Icon name="veBorders" size={16}/></button>
          <button type="button" title={t('Delete row')} aria-label={t('Delete row')} className="ve-tool" onClick={deleteRow}><Icon name="veDeleteRow" size={16}/></button>
          <button type="button" title={t('Delete column')} aria-label={t('Delete column')} className="ve-tool" onClick={deleteColumn}><Icon name="veDeleteColumn" size={16}/></button>
          <button type="button" title={t('Merge cells')} aria-label={t('Merge cells')} className="ve-tool" onClick={mergeCells}><Icon name="veMerge" size={16}/></button>
          <button type="button" title={t('Split cell')} aria-label={t('Split cell')} className="ve-tool" onClick={splitCell}><Icon name="veSplit" size={16}/></button>
          {!selectInPanel && selectionTools}
          <span className="ve-divider" role="separator" aria-orientation="vertical"/>
          <select className="ve-select" aria-label={t('Horizontal alignment')} value={tableUi.align} onChange={e => { const align = e.target.value as TableUi['align']; applyCellAlignment(align); setTableUi(current => ({ ...current, align })); }}><option value="">{t('Align')}</option><option value="left">{t('Left')}</option><option value="center">{t('Center')}</option><option value="right">{t('Right')}</option></select>
          <select className="ve-select" aria-label={t('Vertical alignment')} value={tableUi.valign} onChange={e => { const valign = e.target.value as TableUi['valign']; applyCellVAlign(valign); setTableUi(current => ({ ...current, valign })); }}><option value="">{t('Vertical')}</option><option value="top">{t('Top')}</option><option value="middle">{t('Middle')}</option><option value="bottom">{t('Bottom')}</option></select>
          <button type="button" title={t('Insert formula')} aria-label={t('Insert formula')} className="ve-tool" onMouseDown={e => e.preventDefault()} onClick={insertFormulaInCell}><Icon name="sigma" size={16}/></button>
          <span className="ve-divider" role="separator" aria-orientation="vertical"/>
          <button type="button" title={t('Delete table')} aria-label={t('Delete table')} className="ve-tool danger" onClick={deleteTable}><Icon name="trash" size={16}/></button>
        </> : <>
        <button type="button" className="ve-tool" title={t('Paragraph')} aria-label={t('Insert paragraph')} onClick={insertParagraph}><Icon name="veParagraph" size={16}/></button>
        <select className="ve-select" aria-label={t('Heading level')} value={headingLevel} onChange={event => setHeadingLevel(event.target.value)}>
          <option value="section">{t('Section')}</option><option value="subsection">{t('Subsection')}</option><option value="subsubsection">{t('Subsubsection')}</option>
        </select>
        <button type="button" className="ve-tool" title={t('Insert heading')} aria-label={t('Heading')} onClick={insertHeading}><Icon name="heading" size={16}/></button>
        <button type="button" aria-label={t('Table')} className="ve-tool" title={t('Insert table')} onClick={insertTable}><Icon name="veInsertTable" size={16}/></button>
        <button type="button" className="ve-tool" title={t('Table tools')} aria-label={t('Table tools')} onClick={openTableTools}><Icon name="table" size={16}/></button>
        <button type="button" aria-label={t('Image tools')} className="ve-tool" title={t('Image tools')} onClick={openImageTools}><Icon name="image" size={16}/></button>
        <button type="button" aria-label={t('Two columns')} className={'ve-tool' + (twoColumn ? ' active' : '')} aria-pressed={twoColumn} title={t('Two columns')} onClick={() => { setTwoColumn(value => !value); markDirty(); }}><Icon name="veColumns" size={16}/></button>
        </>}
      </div>
      {(!figureActive || !!picture?.dataset.owner) && <div className={tableActive ? 've-toolbar-row ve-table-tools' : 've-toolbar-row ve-format-row'}>
        <button type="button" className="ve-tool" aria-label={t('Bold')} title={`${t('Bold')} (Ctrl+B)`} aria-pressed={format.bold} onMouseDown={e => e.preventDefault()} onClick={formatBold}><b>B</b></button>
        <button type="button" className="ve-tool" aria-label={t('Italic')} title={`${t('Italic')} (Ctrl+I)`} aria-pressed={format.italic} onMouseDown={e => e.preventDefault()} onClick={formatItalic}><i>I</i></button>
        <button type="button" className="ve-tool" aria-label={t('Underline')} title={`${t('Underline')} (Ctrl+U)`} aria-pressed={format.underline} onMouseDown={e => e.preventDefault()} onClick={formatUnderline}><u>U</u></button>
        <select className="ve-select" aria-label={formatCells ? t('Cell font') : t('Font')} value={format.font} onChange={event => applyFont(event.target.value)} title={t('Font')}>
          <option value="">{t('Font')}</option><option value="rm">{t('Serif')}</option><option value="sf">{t('Sans serif')}</option><option value="tt">{t('Monospace')}</option>
        </select>
        <select className="ve-select" aria-label={formatCells ? t('Cell font size') : t('Font size')} value={format.size} onChange={event => applySize(event.target.value)} title={t('Font size')}>
          <option value="">{t('Size')}</option>{sizeOptions.map(size => <option key={size} value={size}>{size}</option>)}
        </select>
        <ColorMenu label={t('Text color')} title={formatCells ? t('Cell text color') : t('Text color')} value={format.color} autoLabel={t('Automatic')} onChange={applyColor} className="ve-format-color"/>
        {formatCells ? <button type="button" title={t('Shading')} aria-label={t('Shading')} className={'ve-tool' + (tablePanel === 'shading' ? ' active' : '')} aria-expanded={tablePanel === 'shading'} onClick={() => setTablePanel(panel => panel === 'shading' ? null : 'shading')}><Icon name="highlighter" size={16}/></button>
          : <ColorMenu label={t('Shading')} title={t('Text shading')} value={format.bg} autoLabel={t('No shading')} onChange={applyBg} className="ve-format-color"/>}
        <button type="button" className={'ve-tool' + (painter ? ' active' : '')} title={t('Format painter')} aria-label={t('Format painter')} aria-pressed={Boolean(painter)} onMouseDown={e => e.preventDefault()} onClick={toggleFormatPainter}><Icon name="vePainter" size={16}/></button>
        {painter && <span className="ve-painter-hint" role="status">{painter.mode === 'cell' ? t('Select a cell to apply the formatting') : t('Select text to apply the formatting')}</span>}
        <button type="button" title={formatCells ? t('Clear cell format') : t('Clear formatting')} aria-label={formatCells ? t('Clear cell format') : t('Clear formatting')} className="ve-tool" onMouseDown={e => e.preventDefault()} onClick={formatCells ? clearCellFormatting : clearFormatting}><Icon name="veClear" size={16}/></button>
      </div>}
      </div>
      {tableActive && tablePanel === 'columns' && <div className="ve-table-panel" role="group" aria-label={t('Column width')}>
        <div className="ve-panel-head">
          <strong>{tableUi.total ? t('Fixed table width') : t('Column width')}</strong>
          {tableUi.total && <span className="ve-panel-hint">{tableUi.total} cm</span>}
          <button type="button" className="ve-panel-close" aria-label={t('Close')} onClick={() => setTablePanel(null)}><Icon name="close" size={13}/></button>
        </div>
        <div className="ve-panel-row">
          <label className="ve-field">
            <span>{t('Column width')}</span>
            <input type="number" min="0" step="any" aria-label={t('Column width')} disabled={!tableUi.adjustable} value={tableUi.width}
              onChange={e => { const width = e.target.value; setTableUi(current => ({ ...current, width })); }}
              onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); applyColumnWidth(); } }}/>
          </label>
          <select className="ve-select" aria-label={t('Unit')} value={tableUi.unit} disabled={!tableUi.adjustable} onChange={e => {
            const unit = e.target.value as TableUi['unit'], cell = activeCell(), table = activeTable();
            if (cell && table) setTableUi(current => ({ ...current, ...columnField(table, cell, unit) }));
          }}><option value="cm">cm</option><option value="mm">mm</option><option value="pt">pt</option><option value="%">%</option></select>
          <button type="button" className="ve-tool text" disabled={!tableUi.adjustable || !(Number(tableUi.width) > 0)} onClick={applyColumnWidth}>{t('Apply')}</button>
        </div>
      </div>}
      {formatCells && tablePanel === 'shading' && <div className="ve-table-panel" role="group" aria-label={t('Cell shading')}>
        <div className="ve-panel-head">
          <strong>{t('Cell shading')}</strong>
          <span className="ve-panel-hint">{t('Applies to the selected cells')}</span>
          <button type="button" className="ve-panel-close" aria-label={t('Close')} onClick={() => setTablePanel(null)}><Icon name="close" size={13}/></button>
        </div>
        <div className="ve-panel-row">
          <span className="ve-panel-label">{t('Select')}</span>
          {selectionTools}
        </div>
        <WordColorPalette value={format.bg} autoLabel={t('No shading')} onPick={color => applyShading(color)}/>
      </div>}
      {tableActive && tablePanel === 'borders' && <div className="ve-table-panel" role="group" aria-label={t('Borders')}>
        <div className="ve-panel-head">
          <strong>{t('Borders')}</strong>
          <span className="ve-panel-hint">{t('Applies to the selected cells')}</span>
          <button type="button" className="ve-panel-close" aria-label={t('Close')} onClick={() => setTablePanel(null)}><Icon name="close" size={13}/></button>
        </div>
        <div className="ve-panel-row">
          <span className="ve-panel-label">{t('Select')}</span>
          {selectionTools}
        </div>
        <div className="ve-panel-row">
          <button type="button" className="ve-tool" title={t('All borders')} aria-label={t('All borders')} onClick={() => updateBorderPreset('all')}><Icon name="veBorders" size={16}/></button>
          <button type="button" className="ve-tool" title={t('No borders')} aria-label={t('No borders')} onClick={() => updateBorderPreset('none')}><Icon name="veBorderNone" size={16}/></button>
          <button type="button" className="ve-tool" title={t('Outer borders')} aria-label={t('Outer borders')} onClick={() => updateBorderPreset('outer')}><Icon name="veBorderOuter" size={16}/></button>
          <button type="button" className="ve-tool" title={t('Inner borders')} aria-label={t('Inner borders')} onClick={() => updateBorderPreset('inner')}><Icon name="veBorderInner" size={16}/></button>
          <button type="button" className={'ve-tool text' + (borders.booktabs ? ' active' : '')} onClick={toggleThreeLineTable}>{t('Three-line table')}</button>
        </div>
        <div className="ve-panel-row ve-border-sides">
          {(['top', 'bottom', 'left', 'right', 'innerH', 'innerV'] as const).map(side => <button key={side} type="button"
            className={'ve-tool ve-border-side ve-border-' + side + (borders[side] ? ' active' : '')}
            title={borderLabels[side]} aria-label={borderLabels[side]} aria-pressed={borders[side]} onClick={() => toggleTableBorderSide(side)}>
            <Icon name={borderIcons[side]} size={16}/>
          </button>)}
        </div>
        <div className="ve-panel-row">
          <label className="ve-field"><span>{t('Border style')}</span><select aria-label={t('Border style')} value={borders.style} onChange={e => setTableBorders({ style: e.target.value, booktabs: false })}><option value="solid">{t('Solid')}</option><option value="dashed">{t('Dashed')}</option><option value="dotted">{t('Dotted')}</option><option value="double">{t('Double')}</option></select></label>
          <label className="ve-field"><span>{t('Border width')}</span><select aria-label={t('Border width')} value={borders.width} onChange={e => setTableBorders({ width: e.target.value, booktabs: false })}><option value="0.75px">0.5pt</option><option value="1px">0.75pt</option><option value="1.5px">1pt</option><option value="2px">1.5pt</option><option value="2.67px">2pt</option></select></label>
          <ColorMenu label={t('Border color')} title={t('Border color')} value={borders.color} allowAuto autoLabel={t('No color')} onChange={color => setTableBorders({ color: color ?? '', booktabs: false })}/>
        </div>
      </div>}
      {selectedFigure && picture?.dataset.owner && <div className="ve-toolbar-row ve-figure-tools" role="group" aria-label={t('Image tools')}>{fillButton}</div>}
      {selectedFigure && !picture?.dataset.owner && <div className="ve-toolbar-row ve-figure-tools" role="group" aria-label={t('Image tools')}>
        {figurePreviewMode && fillButton}
        {!figurePreviewMode && <button type="button" className="ve-tool" title={t('Replace image')} aria-label={t('Replace image')} onClick={() => replaceInputRef.current?.click()}><Icon name="image" size={14}/></button>}
        {!figurePreviewMode && <button type="button" className="ve-tool" title={t('Image path')} aria-label={t('Image path')} onClick={() => setPrompt({ title: t('Replace image path'), value: figureUi.path, apply: value => { const path = value.trim(); const figure = figureBlock(); if (!path || !figure) return; figure.dataset.path = path; const frame = figure.querySelector<HTMLElement>('.ve-figure-frame'); const old = frame?.querySelector('.ve-figure-img, .ve-figure-pdf-object, .ve-figure-pdf'); if (frame && old) { const holder = document.createElement('div'); holder.innerHTML = figureMediaHtml(projectId, mainDocument, path); old.replaceWith(holder.firstElementChild!); setupFigureMedia(frame); } syncFigureState(figure); markDirty(); scheduleBlockSourcePreview(figure); } })}><Icon name="link" size={14}/></button>}
        <button type="button" className="ve-tool" title={t('Move up')} aria-label={t('Move up')} onClick={() => moveFigure(-1)}><Icon name="arrowUp" size={14}/></button>
        <button type="button" className="ve-tool" title={t('Move down')} aria-label={t('Move down')} onClick={() => moveFigure(1)}><Icon name="arrowDown" size={14}/></button>
        {figurePreviewMode && <><button type="button" title={t('Left')} aria-label={t('Left')} className={'ve-tool' + (figureUi.align === 'left' ? ' active' : '')} onClick={() => applyFigureAlign('left')}><Icon name="veAlignLeft" size={16}/></button>
        <button type="button" title={t('Center')} aria-label={t('Center')} className={'ve-tool' + (figureUi.align === 'center' ? ' active' : '')} onClick={() => applyFigureAlign('center')}><Icon name="veAlignCenter" size={16}/></button>
        <button type="button" title={t('Right')} aria-label={t('Right')} className={'ve-tool' + (figureUi.align === 'right' ? ' active' : '')} onClick={() => applyFigureAlign('right')}><Icon name="veAlignRight" size={16}/></button></>}
        {!figurePreviewMode && <>{widthScaleControls}
        <label className="ve-field" title={t('Top margin')}><span aria-hidden="true">↑</span><input type="text" aria-label={t('Top margin')} value={figureUi.marginTop} placeholder="0cm" onChange={e => {
          const marginTop = e.target.value;
          setFigureUi(current => ({ ...current, marginTop }));
          writeFigureSpacing(marginTop, figureUi.marginBottom);
        }}/></label>
        <label className="ve-field" title={t('Bottom margin')}><span aria-hidden="true">↓</span><input type="text" aria-label={t('Bottom margin')} value={figureUi.marginBottom} placeholder="0cm" onChange={e => {
          const marginBottom = e.target.value;
          setFigureUi(current => ({ ...current, marginBottom }));
          writeFigureSpacing(figureUi.marginTop, marginBottom);
        }}/></label></>}
        {conversionButton(figureUi.span ? t('Switch to small figure') : t('Switch to large figure'), 'veFloatSpan', figureUi.span, () => changeFigureSpan(!figureUi.span))}
        <label className="ve-check"><input type="checkbox" checked={figureUi.span} onChange={e => changeFigureSpan(e.target.checked)}/><span>{t('Span both columns')}</span></label>
        <button type="button" className="ve-tool danger" title={t('Delete image')} aria-label={t('Delete image')} onClick={deleteFigure}><Icon name="trash" size={14}/></button>
      </div>}
    </div>
    </div>
    <div ref={canvasRef} className="ve-canvas" data-paged={paged ? '' : undefined} data-paired={paired ? '' : undefined} style={initialViewport ? { '--ve-reader-inset': initialViewport.inset + 'px' } as React.CSSProperties : undefined}>
      {loading && <div className="ve-loading" role="status"><span className="spinner large"/><span>{t('Reading the document…')}</span></div>}
      {loadError && <div className="ve-error" role="alert">{loadError}<button type="button" className="note-link" onClick={() => void load()}>{t('Retry')}</button></div>}
      <div ref={stageRef} className="ve-stage" inert={loading}>
        <div ref={copyRef} className="ve-pdf-copy" tabIndex={-1} onKeyDown={event => {
          if ((event.ctrlKey || event.metaKey) && ['s', 'z', 'y'].includes(event.key.toLowerCase())) onKeyDown(event);
        }}/>
        <div ref={hostRef} className="ve-page" contentEditable suppressContentEditableWarning spellCheck={false}
          aria-label={t('Visual editor')} data-two-column={twoColumn ? 'true' : 'false'}
          onCompositionStart={() => { composingRef.current = true; }}
          onCompositionEnd={() => { composingRef.current = false; markDirty(); }}
          onInput={() => { markDirty(); refreshFormat(); }}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          onClick={onClick}
          onFocus={event => activateBlock(event.target as HTMLElement)}
          onMouseUp={onHostMouseUp}
          onDoubleClick={onDoubleClick}
          onPointerDown={onPointerDown}
          onPointerCancel={() => { selectionVersion.current++; textDrag.current = null; }}
          onPointerMove={onPointerMove} onPointerLeave={clearDivider}
          onPointerDownCapture={onPointerDownCapture}/>
      </div>
      {!loading && frame && (picture || cells.length > 0) && <ObjectTools frame={frame} cells={cells} actions={actions}
        edit={editingCell} finish={finishCellEditor} movable={!!picture}
        resize={!!picture || !!grid && (blocksRef.current.find(b => b.id === blockOf(grid)?.dataset.blockId)?.table?.env ?? 'tabular') === 'tabular'}
        onDrag={(event, handle) => startObjectDrag(event, frame, handle)}
        onNudge={(dx, dy, handle) => {
          const rect = frame.getBoundingClientRect(), scale = elementScale(frame) * POINT_TO_PX;
          const size = { width: rect.width / scale, height: rect.height / scale };
          resizeObject(frame, size, resizeBox(size, handle, dx, dy, true, 2), handle);
        }}/>}
      <input ref={replaceInputRef} type="file" accept="image/*,.pdf" hidden onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; const figure = figureBlock(); if (file && figure) void uploadImage(file, figure); }}/>
      {prompt && <div className="ve-prompt-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) setPrompt(null); }}>
        <div className="ve-prompt" role="dialog" aria-modal="true" aria-label={prompt.title}>
          <h3>{prompt.title}</h3>
          <textarea autoFocus value={prompt.value} placeholder={prompt.hint || ''} rows={prompt.value.length > 80 ? 6 : 3} onChange={event => setPrompt(current => current ? { ...current, value: event.target.value } : current)} onKeyDown={event => { if (event.nativeEvent.isComposing || (event.key === 'Enter' && event.nativeEvent.keyCode === 229)) return; if (event.key === 'Escape') setPrompt(null); if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); prompt.apply(prompt.value); setPrompt(null); } }}/>
          <div className="ve-prompt-actions"><button type="button" className="button secondary compact" onClick={() => setPrompt(null)}>{t('Cancel')}</button><button type="button" className="button primary compact" onClick={() => { prompt.apply(prompt.value); setPrompt(null); }}>{t('Apply')}</button></div>
        </div>
      </div>}
    </div>
  </div>;
}
