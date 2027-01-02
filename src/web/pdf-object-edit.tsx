import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import type { SourceFile, SourcePlace, SourceSave } from '../shared.ts';
import { t } from './i18n.ts';
import { editGraphic, resizeBox, type Handle, type ImageAction } from './visual-objects.ts';
import { applyTextEdits } from './lasuit/edits.ts';
import { findIncludegraphics } from './lasuit/includegraphics.ts';
import { LineIndex, detectEol } from './lasuit/position.ts';
import { computeTableResizeEdits, findResizeboxWrapper } from './lasuit/tableResize.ts';
import { findTableEnvironments, parseTabularAt, serializeTabular } from './lasuit/tabular.ts';
import { insertTableColumn, insertTableRow, setTableCellText } from './lasuit/tableModelOps.ts';
import { cellInputValue } from './visual-latex.ts';
import './pdf-object-edit.css';

function cellEditorLatex(value: string) {
  const lines = value.replace(/\r\n?/g, '\n').split('\n').map(line => line.trim());
  return lines.length > 1 ? `\\shortstack{${lines.join(' \\\\ ')}}` : (lines[0] || '');
}

export type PdfObjectEditApi = <T>(route: string, body?: unknown, signal?: AbortSignal, wait?: number) => Promise<T>;

export interface PdfObjectEditConfig {
  api: PdfObjectEditApi;
  projectId: string;
  document: string;
  pages: [number, number][];
}

type Rect = [number, number, number, number];

interface ObjectBase {
  id: string;
  file: string;
  page: number;
  rect: Rect;
  /** Largest width and height allowed by the column or page around it. */
  maxWidth?: number;
  maxHeight?: number;
}

export interface PdfImageObject extends ObjectBase {
  kind: 'image';
  path: string;
  offset: number;
  clearance?: number;
  widthPt: number;
  heightPt: number;
}

export interface PdfTableObject extends ObjectBase {
  kind: 'table';
  envStart: number;
  envEnd: number;
  columns: number;
  rows: number;
  columnEdges: number[];
  rowEdges: number[];
  texts: string[][];
  aligns: ('l' | 'c' | 'r')[];
  widthPt: number;
  heightPt: number;
  baseWidth?: number;
  baseHeight?: number;
}

export type PdfObjectItem = PdfImageObject | PdfTableObject;

export interface PdfObjectActions {
  moveImage: (item: PdfImageObject, dxPt: number, dyPt: number) => Promise<void>;
  resizeImage: (item: PdfImageObject, widthPt: number, heightPt: number, free: boolean) => Promise<void>;
  alignImage: (item: PdfImageObject, align: 'left' | 'center' | 'right') => Promise<void>;
  resizeTable: (item: PdfTableObject, widthPt: number, heightPt: number) => Promise<void>;
  editCell: (item: PdfTableObject, row: number, col: number, value: string) => Promise<void>;
  insertRowCol: (item: PdfTableObject, kind: 'row' | 'col', index: number) => Promise<void>;
}

const uuid = () => crypto.randomUUID?.() || Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');

function includeTargets(text: string) {
  const out: { target: string }[] = [];
  const re = /\\(?:input|include|subfile)\s*\{([^{}]+)\}/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) {
    const lineStart = text.lastIndexOf('\n', match.index) + 1;
    if (text.slice(lineStart, match.index).trimStart().startsWith('%')) continue;
    const target = match[1].trim().replace(/\\/g, '/');
    if (target) out.push({ target });
  }
  return out;
}

async function readDocumentSources(api: PdfObjectEditApi, projectId: string, document: string) {
  const sources = new Map<string, SourceFile>();
  const queue = [document];
  while (queue.length) {
    const file = queue.shift()!;
    if (sources.has(file)) continue;
    let source: SourceFile;
    try {
      source = await api<SourceFile>(`/projects/${encodeURIComponent(projectId)}/manuscript/source?file=${encodeURIComponent(file)}`);
    } catch {
      if (file === document) throw new Error(t('Could not read the source file.'));
      continue;
    }
    sources.set(file, source);
    const baseDir = file.includes('/') ? file.slice(0, file.lastIndexOf('/') + 1) : '';
    for (const { target } of includeTargets(source.text)) {
      if (target.includes('\\') || target.includes('#')) continue;
      const clean = target.replace(/^\.\//, '');
      const candidates = [...new Set([baseDir + clean, baseDir + clean + '.tex', clean, clean + '.tex'])];
      for (const candidate of candidates) {
        if (!sources.has(candidate)) {
          try {
            const next = await api<SourceFile>(`/projects/${encodeURIComponent(projectId)}/manuscript/source?file=${encodeURIComponent(candidate)}`);
            sources.set(candidate, next);
            queue.push(candidate);
            break;
          } catch { /* try the next extension or path */ }
        }
      }
    }
  }
  return sources;
}

function nearestTableEnv(source: string, item: PdfTableObject) {
  const envs = findTableEnvironments(source).filter(env => env.env === 'tabular');
  return envs.find(env => env.start === item.envStart) ??
    envs.sort((a, b) => Math.abs(a.start - item.envStart) - Math.abs(b.start - item.envStart))[0] ?? null;
}

function imageIndex(source: string, item: PdfImageObject) {
  const list = findIncludegraphics(source);
  const exact = list.findIndex(info => info.start === item.offset);
  if (exact >= 0) return exact;
  const path = item.path.trim();
  const candidates = list.map((info, index) => ({ info, index })).filter(({ info }) => info.path.trim() === path);
  if (candidates.length) return candidates.sort((a, b) => Math.abs(a.info.start - item.offset) - Math.abs(b.info.start - item.offset))[0].index;
  return list.length ? list.map((info, index) => ({ info, index })).sort((a, b) => Math.abs(a.info.start - item.offset) - Math.abs(b.info.start - item.offset))[0].index : -1;
}

const easeStatus = (error: unknown) => error instanceof Error ? error.message : String(error);

export function usePdfObjectEdit(config: PdfObjectEditConfig | undefined, key: string | undefined, enabled: boolean) {
  const [items, setItems] = useState<PdfObjectItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const generation = useRef(0);
  const busy = useRef(false);

  const load = async () => {
    if (!config || !key || !enabled) return;
    const current = ++generation.current;
    setLoading(true); setError(''); setStatus('');
    try {
      const { api, projectId, document, pages } = config;
      const sources = await readDocumentSources(api, projectId, document);
      const next: PdfObjectItem[] = [];
      const pageLimits = new Map<number, { column: number; full: number; height: number }>();
      const limitsFor = async (page: number) => {
        const cached = pageLimits.get(page);
        if (cached) return cached;
        const size = pages[page];
        if (!size) return null;
        let value = { column: size[0] * 0.76, full: size[0] * 0.9, height: size[1] * 0.9 };
        try {
          const data = await api<{ width: number; height: number; words: [string, number, number, number, number, number][] }>(`/projects/${encodeURIComponent(projectId)}/manuscript/words?key=${encodeURIComponent(key)}&page=${page}`);
          // Margin line numbers sit left of the text block and would otherwise
          // stretch the measured column and full-page width.
          const words = data.words.filter(word => word[4] > 0 && word[1] >= data.width * 0.06 && word[1] <= data.width * 0.96);
          if (words.length) {
            const top = Math.min(...words.map(word => word[2] - word[3] * 0.95));
            const bottom = Math.max(...words.map(word => word[2] + word[3] * 0.35));
            const height = Math.min(data.height, Math.max(8, bottom - top));
            const center = data.width / 2;
            // Group words into printed line runs (same baseline, split at the
            // column gutter) so a one-column page is not mistaken for two.
            const baselines = new Map<number, typeof words>();
            for (const word of words) {
              const key = Math.round(word[2]);
              const line = baselines.get(key);
              if (line) line.push(word); else baselines.set(key, [word]);
            }
            const runs: { left: number; right: number; y: number }[] = [];
            for (const [y, line] of baselines) {
              line.sort((a, b) => a[1] - b[1]);
              let run = { left: line[0][1], right: line[0][1] + line[0][4], y };
              for (const word of line.slice(1)) {
                if (word[1] - run.right > data.width * 0.02) {
                  runs.push(run);
                  run = { left: word[1], right: word[1] + word[4], y };
                } else {
                  run.right = Math.max(run.right, word[1] + word[4]);
                }
              }
              runs.push(run);
            }
            const leftRuns = runs.filter(run => run.right <= center);
            const rightRuns = runs.filter(run => run.left >= center);
            const spanningRuns = runs.filter(run => run.right > center && run.left < center && run.right - run.left > data.width * 0.5);
            const twoColumns = leftRuns.length > 5 && rightRuns.length > 5 &&
              spanningRuns.length < Math.max(2, runs.length * 0.25);
            if (twoColumns) {
              const leftMin = Math.min(...leftRuns.map(run => run.left)), leftMax = Math.max(...leftRuns.map(run => run.right));
              const rightMin = Math.min(...rightRuns.map(run => run.left)), rightMax = Math.max(...rightRuns.map(run => run.right));
              // A full column's worth of text is the usual line width; short
              // table/display lines would drag a mean or median down.
              const columnWidths = [...leftRuns, ...rightRuns].map(run => run.right - run.left).sort((a, b) => a - b);
              const column = columnWidths[Math.floor((columnWidths.length - 1) * 0.8)];
              value = {
                column: Math.min(data.width, Math.max(8, column)),
                full: Math.min(data.width, Math.max(8, Math.max(leftMax, rightMax) - Math.min(leftMin, rightMin))),
                height,
              };
            } else {
              const min = Math.min(...words.map(word => word[1])), max = Math.max(...words.map(word => word[1] + word[4]));
              const width = Math.min(data.width, Math.max(8, max - min));
              value = { column: width, full: width, height };
            }
            value.full = Math.max(value.column, value.full);
          }
        } catch { /* keep the page-based fallback */ }
        pageLimits.set(page, value);
        return value;
      };
      const starred = (text: string, offset: number, env: 'figure' | 'table') => {
        const re = new RegExp(`\\\\begin\\{${env}(\\*?)\\}`, 'g');
        let match: RegExpExecArray | null, found = false;
        while ((match = re.exec(text)) && match.index < offset) found = match[1] === '*';
        return found;
      };
      let near = 0;
      for (const [file, source] of sources) {
        if (current !== generation.current) return;
        const text = source.text;
        const lineIndex = new LineIndex(text);
        const occurrences = new Map<number, number>();
        for (const image of findIncludegraphics(text)) {
          if (current !== generation.current) return;
          const startLine = lineIndex.positionAt(image.start).line;
          const endLine = lineIndex.positionAt(image.end).line;
          const occurrence = (occurrences.get(startLine) ?? 0) + 1;
          occurrences.set(startLine, occurrence);
          try {
            const { place } = await api<{ place: SourcePlace | null }>(`/projects/${encodeURIComponent(projectId)}/manuscript/source/place?key=${encodeURIComponent(key)}&file=${encodeURIComponent(file)}&start=${startLine}&end=${Math.max(startLine + 1, endLine + 1)}&near=${near}&image=${occurrence}`);
            if (!place) continue;
            const size = pages[place.page];
            if (!size) continue;
            const [x0, y0, x1, y1] = place.rect;
            const limits = await limitsFor(place.page);
            next.push({
              id: `image:${file}:${image.start}`, kind: 'image', file, page: place.page,
              rect: [x0, y0, x1, y1], path: image.path, offset: image.start,
              clearance: place.imageClearance, widthPt: (x1 - x0) * size[0], heightPt: (y1 - y0) * size[1],
              maxWidth: limits ? (starred(text, image.start, 'figure') ? limits.full : limits.column) : undefined,
              maxHeight: limits?.height,
            });
            near = place.page;
          } catch { /* a source outside the build has no printed box */ }
        }
        const envs = findTableEnvironments(text).filter(env => env.env === 'tabular');
        for (const env of envs) {
          if (current !== generation.current) return;
          const parsed = parseTabularAt(text, env);
          if (!parsed.supported) continue;
          const startLine = lineIndex.positionAt(env.start).line;
          const endLine = lineIndex.positionAt(Math.max(env.start, env.end - 1)).line;
          const rows = parsed.model.rows.map(row => [...row.cells]);
          const columns = parsed.model.columns.length;
          const scaled = !!findResizeboxWrapper(text, env.start, env.end);
          try {
            const { place } = await api<{ place: SourcePlace | null }>(`/projects/${encodeURIComponent(projectId)}/manuscript/source/place?key=${encodeURIComponent(key)}&file=${encodeURIComponent(file)}&start=${startLine}&end=${Math.max(startLine + 1, endLine + 1)}&near=${near}&columns=${columns}&rows=${rows.length}${scaled ? '&scaled=1' : ''}`);
            if (!place?.columnEdges || !place.rowEdges) continue;
            const size = pages[place.page];
            if (!size) continue;
            const columnEdges = place.columnEdges.map(edge => edge / size[0]);
            const rowEdges = place.rowEdges.map(edge => edge / size[1]);
            const limits = await limitsFor(place.page);
            next.push({
              id: `table:${file}:${env.start}`, kind: 'table', file, page: place.page,
              rect: [columnEdges[0], rowEdges[0], columnEdges[columnEdges.length - 1], rowEdges[rowEdges.length - 1]],
              envStart: env.start, envEnd: env.end, columns, rows: rows.length, columnEdges, rowEdges,
              texts: rows, aligns: parsed.model.columns.map(col => col.align),
              widthPt: place.columnEdges[place.columnEdges.length - 1] - place.columnEdges[0],
              heightPt: place.rowEdges[place.rowEdges.length - 1] - place.rowEdges[0],
              baseWidth: place.tableBaseWidth, baseHeight: place.tableBaseHeight,
              maxWidth: limits ? (starred(text, env.start, 'table') ? limits.full : limits.column) : undefined,
              maxHeight: limits?.height,
            });
            near = place.page;
          } catch { /* try the remaining tables */ }
        }
      }
      if (current !== generation.current) return;
      setItems(next);
    } catch (problem) {
      if (current === generation.current) setError(easeStatus(problem));
    } finally {
      if (current === generation.current) setLoading(false);
    }
  };

  useEffect(() => {
    if (!enabled || !key || !config) { generation.current++; setItems([]); setStatus(''); setError(''); setLoading(false); return; }
    void load();
    return () => { generation.current++; };
    // config.api is stable; the document and build key describe the source.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, key, config?.projectId, config?.document, config?.api]);

  const save = async (item: PdfObjectItem, mutate: (text: string) => string | null | undefined) => {
    if (!config || busy.current) return;
    busy.current = true; setSaving(true); setError(''); setStatus(t('Saving…'));
    try {
      const { api, projectId } = config;
      const fresh = await api<SourceFile>(`/projects/${encodeURIComponent(projectId)}/manuscript/source?file=${encodeURIComponent(item.file)}`);
      const next = mutate(fresh.text);
      if (next === null || next === undefined) throw new Error(t('This object can no longer be found in the source.'));
      if (next === fresh.text) { setStatus(t('No changes to save')); return; }
      await api<SourceSave>(`/projects/${encodeURIComponent(projectId)}/manuscript/source`, { id: uuid(), file: item.file, revision: fresh.revision, text: next });
      setStatus(t('Saved and recompiling…'));
      window.dispatchEvent(new Event('papilot:manuscript'));
    } catch (problem) {
      setError(easeStatus(problem));
      setStatus('');
    } finally { busy.current = false; setSaving(false); }
  };

  const actions: PdfObjectActions = {
    async moveImage(item, dxPt, dyPt) {
      await save(item, source => {
        const index = imageIndex(source, item);
        if (index < 0) return null;
        const dy = item.clearance === undefined ? dyPt : Math.max(dyPt, -item.clearance);
        return editGraphic(source, { move: { dx: dxPt, dy } }, index) ?? null;
      });
    },
    async resizeImage(item, widthPt, heightPt, free) {
      await save(item, source => {
        const index = imageIndex(source, item);
        if (index < 0) return null;
        return editGraphic(source, { size: { width: item.widthPt, height: item.heightPt }, next: { width: widthPt, height: heightPt }, free }, index) ?? null;
      });
    },
    async alignImage(item, align: 'left' | 'center' | 'right') {
      await save(item, source => {
        const index = imageIndex(source, item);
        if (index < 0) return null;
        return editGraphic(source, { align }, index) ?? null;
      });
    },
    async resizeTable(item, widthPt, heightPt) {
      await save(item, source => {
        const env = nearestTableEnv(source, item);
        if (!env) return null;
        const parsed = parseTabularAt(source, env);
        if (!parsed.supported) throw new Error(parsed.reason);
        const outcome = computeTableResizeEdits({
          text: source, envStart: env.start, envEnd: env.end, columnCount: parsed.model.columns.length,
          boxWidthPt: item.widthPt, boxHeightPt: item.heightPt, newWidthPt: widthPt, newHeightPt: heightPt,
          baseWidthPt: item.baseWidth, baseHeightPt: item.baseHeight,
        });
        if (outcome.error) throw new Error(outcome.error);
        return outcome.edits.length ? applyTextEdits(source, outcome.edits) : null;
      });
    },
    async editCell(item, row, col, value) {
      await save(item, source => {
        const env = nearestTableEnv(source, item);
        if (!env) return null;
        const parsed = parseTabularAt(source, env);
        if (!parsed.supported) throw new Error(parsed.reason);
        if (!setTableCellText(parsed.model, row, col, value.trim())) return null;
        return source.slice(0, env.start) + serializeTabular(parsed.model, detectEol(source)) + source.slice(env.end);
      });
    },
    async insertRowCol(item, kind, index) {
      await save(item, source => {
        const env = nearestTableEnv(source, item);
        if (!env) return null;
        const parsed = parseTabularAt(source, env);
        if (!parsed.supported) throw new Error(parsed.reason);
        if (kind === 'row') insertTableRow(parsed.model, index); else insertTableColumn(parsed.model, index);
        return source.slice(0, env.start) + serializeTabular(parsed.model, detectEol(source)) + source.slice(env.end);
      });
    },
  };

  return { enabled: enabled && Boolean(config), items, loading, busy: saving, status, error, actions };
}

// ---------------------------------------------------------------------------
// Page overlay: LaSuit's PDF-native image and table gestures on pdf.js pages.
// ---------------------------------------------------------------------------

interface Gesture {
  pointerId: number;
  kind: 'move' | 'resize';
  handle?: Handle;
  item: PdfObjectItem;
  element: HTMLElement;
  startX: number;
  startY: number;
  scaleX: number;
  scaleY: number;
  size: { width: number; height: number };
  rect: Rect;
  moved: boolean;
  next?: { width: number; height: number; x: number; y: number; free: boolean };
}

interface CellSelection {
  tableId: string;
  anchor: { row: number; col: number };
  focus: { row: number; col: number };
}

function cellRect(table: PdfTableObject, row: number, col: number): Rect {
  return [
    table.columnEdges[col], table.rowEdges[row],
    table.columnEdges[col + 1], table.rowEdges[row + 1],
  ];
}

const HANDLES: Handle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

export function PdfObjectPage({ page, pageSize, items, actions, busy }: {
  page: number;
  pageSize: [number, number] | undefined;
  items: PdfObjectItem[];
  actions: PdfObjectActions;
  busy: boolean;
}) {
  const [selectedImage, setSelectedImage] = useState<string | null>(null);
  const [selection, setSelection] = useState<CellSelection | null>(null);
  const [editing, setEditing] = useState<{ table: PdfTableObject; row: number; col: number; value: string } | null>(null);
  const layer = useRef<HTMLDivElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const cellDrag = useRef<{ pointerId: number; tableId: string; anchor: { row: number; col: number }; moved: boolean; startX: number; startY: number } | null>(null);
  const pageItems = items.filter(item => item.page === page);

  useEffect(() => {
    setSelectedImage(null); setSelection(null); setEditing(null);
  }, [items]);

  const beginGesture = (event: ReactPointerEvent<HTMLElement>, item: PdfObjectItem, box: HTMLElement, handle?: Handle) => {
    if (busy || event.button !== 0 || !pageSize) return;
    const host = layer.current?.parentElement;
    if (!host) return;
    const hostRect = host.getBoundingClientRect();
    if (!hostRect.width || !hostRect.height) return;
    event.preventDefault();
    event.stopPropagation();
    const isTable = item.kind === 'table';
    const size = item.kind === 'image' ? { width: item.widthPt, height: item.heightPt } : { width: item.widthPt, height: item.heightPt };
    gesture.current = {
      pointerId: event.pointerId, kind: handle ? 'resize' : 'move', handle, item, element: box,
      startX: event.clientX, startY: event.clientY,
      scaleX: hostRect.width / pageSize[0], scaleY: hostRect.height / pageSize[1],
      size, rect: item.rect, moved: false,
    };
    if (isTable && !handle) { gesture.current = null; return; }
    box.setPointerCapture?.(event.pointerId);
    if (isTable) setSelectedImage(null);
    else { setSelection(null); setSelectedImage(item.id); }
  };

  const moveGesture = (event: ReactPointerEvent<HTMLElement>) => {
    const current = gesture.current;
    if (!current || current.pointerId !== event.pointerId) return;
    event.preventDefault();
    const dxScreen = event.clientX - current.startX, dyScreen = event.clientY - current.startY;
    if (!current.moved && Math.hypot(dxScreen, dyScreen) < 3) return;
    current.moved = true;
    const dxPt = dxScreen / current.scaleX, dyPt = dyScreen / current.scaleY;
    if (current.kind === 'move') {
      if (current.item.kind !== 'image') return;
      const dy = current.item.clearance === undefined ? dyPt : Math.max(dyPt, -current.item.clearance);
      current.next = { width: current.size.width, height: current.size.height, x: dxPt, y: dy, free: false };
      current.element.style.transform = `translate(${dxPt * current.scaleX}px, ${dy * current.scaleY}px)`;
    } else {
      let next = resizeBox(current.size, current.handle!, dxPt, dyPt, event.shiftKey, Math.max(2, 8 / Math.max(current.scaleX, 0.01)));
      const maxWidth = current.item.maxWidth ?? Infinity, maxHeight = current.item.maxHeight ?? Infinity;
      if (Number.isFinite(maxWidth) || Number.isFinite(maxHeight)) {
        let width = Math.min(next.width, maxWidth), height = Math.min(next.height, maxHeight);
        if (!next.free) {
          const ratio = Math.min(1, maxWidth / next.width, maxHeight / next.height);
          width = next.width * ratio;
          height = next.height * ratio;
        }
        const handle = current.handle!;
        next = {
          ...next, width, height,
          x: handle.includes('w') ? current.size.width - width : next.x,
          y: handle.includes('n') ? current.size.height - height : next.y,
        };
      }
      current.next = next;
      const x0 = current.rect[0] + (next.x / current.size.width) * (current.rect[2] - current.rect[0]);
      const y0 = current.rect[1] + (next.y / current.size.height) * (current.rect[3] - current.rect[1]);
      const width = (next.width / current.size.width) * (current.rect[2] - current.rect[0]);
      const height = (next.height / current.size.height) * (current.rect[3] - current.rect[1]);
      Object.assign(current.element.style, {
        left: `${x0 * 100}%`, top: `${y0 * 100}%`, width: `${width * 100}%`, height: `${height * 100}%`,
      });
    }
  };

  const endGesture = (event: ReactPointerEvent<HTMLElement>) => {
    const current = gesture.current;
    if (!current || current.pointerId !== event.pointerId) return;
    gesture.current = null;
    try { current.element.releasePointerCapture?.(event.pointerId); } catch { /* ignore */ }
    if (!current.moved) {
      if (current.item.kind === 'image') setSelectedImage(current.item.id);
      return;
    }
    const next = current.next;
    current.element.style.transform = '';
    if (current.kind === 'resize') {
      // Keep the printed page as the source of truth until the edit compiles.
      Object.assign(current.element.style, {
        left: `${current.rect[0] * 100}%`, top: `${current.rect[1] * 100}%`,
        width: `${(current.rect[2] - current.rect[0]) * 100}%`, height: `${(current.rect[3] - current.rect[1]) * 100}%`,
      });
    }
    if (!next) return;
    if (current.kind === 'move' && current.item.kind === 'image') void actions.moveImage(current.item, next.x, next.y);
    else if (current.kind === 'resize' && current.item.kind === 'image') void actions.resizeImage(current.item, next.width, next.height, next.free);
    else if (current.kind === 'resize' && current.item.kind === 'table') void actions.resizeTable(current.item, next.width, next.height);
  };

  const cellRange = (table: PdfTableObject, anchor: { row: number; col: number }, focus: { row: number; col: number }) => ({
    r1: Math.min(anchor.row, focus.row), r2: Math.max(anchor.row, focus.row),
    c1: Math.min(anchor.col, focus.col), c2: Math.max(anchor.col, focus.col),
  });

  const startCell = (event: ReactPointerEvent<HTMLElement>, table: PdfTableObject, row: number, col: number) => {
    if (busy || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    setSelectedImage(null);
    if (editing) { setEditing(null); return; }
    const anchor = event.shiftKey && selection?.tableId === table.id ? selection.anchor : { row, col };
    setSelection({ tableId: table.id, anchor, focus: { row, col } });
    cellDrag.current = { pointerId: event.pointerId, tableId: table.id, anchor, moved: false, startX: event.clientX, startY: event.clientY };
    (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
  };

  const moveCell = (event: ReactPointerEvent<HTMLElement>) => {
    const drag = cellDrag.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (!drag.moved && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 4) return;
    drag.moved = true;
    const el = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('.pdf-object-cell');
    if (!el || el.dataset.tableId !== drag.tableId) return;
    const row = Number(el.dataset.row), col = Number(el.dataset.col);
    if (!Number.isFinite(row) || !Number.isFinite(col)) return;
    setSelection({ tableId: drag.tableId, anchor: drag.anchor, focus: { row, col } });
  };

  const endCell = (event: ReactPointerEvent<HTMLElement>) => {
    const drag = cellDrag.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    cellDrag.current = null;
    try { (event.currentTarget as HTMLElement).releasePointerCapture?.(event.pointerId); } catch { /* ignore */ }
  };

  const selectedTable = selection ? pageItems.find((item): item is PdfTableObject => item.kind === 'table' && item.id === selection.tableId) : undefined;
  const selectedImageItem = selectedImage ? pageItems.find((item): item is PdfImageObject => item.kind === 'image' && item.id === selectedImage) : undefined;

  const barForSelection = () => {
    if (selectedTable && selection) {
      const bounds = cellRange(selectedTable, selection.anchor, selection.focus);
      const rect: Rect = [
        selectedTable.columnEdges[bounds.c1], selectedTable.rowEdges[bounds.r1],
        selectedTable.columnEdges[bounds.c2 + 1], selectedTable.rowEdges[bounds.r2 + 1],
      ];
      const single = bounds.r1 === bounds.r2 && bounds.c1 === bounds.c2;
      const below = rect[3] < 0.9;
      return <div className="pdf-object-bar" role="toolbar" aria-label={t('Table tools')} style={{ left: `${Math.max(2, Math.min(rect[0] * 100, 68))}%`, top: `${(below ? rect[3] : rect[1]) * 100}%`, transform: below ? 'translateY(8px)' : 'translateY(calc(-100% - 8px))' }}>
        {single && <button type="button" onClick={() => { const cell = selectedTable; setEditing({ table: cell, row: bounds.r1, col: bounds.c1, value: cell.texts[bounds.r1]?.[bounds.c1] ?? '' }); }}>{t('Edit cell')}</button>}
        <button type="button" onClick={() => void actions.insertRowCol(selectedTable, 'row', bounds.r1)}>{t('Row above')}</button>
        <button type="button" onClick={() => void actions.insertRowCol(selectedTable, 'row', bounds.r2 + 1)}>{t('Row below')}</button>
        <button type="button" onClick={() => void actions.insertRowCol(selectedTable, 'col', bounds.c1)}>{t('Column left')}</button>
        <button type="button" onClick={() => void actions.insertRowCol(selectedTable, 'col', bounds.c2 + 1)}>{t('Column right')}</button>
      </div>;
    }
    if (selectedImageItem) {
      const rect = selectedImageItem.rect;
      const below = rect[1] < 0.08;
      return <div className="pdf-object-bar" role="toolbar" aria-label={t('Image tools')} style={{ left: `${Math.max(2, Math.min(rect[0] * 100, 72))}%`, top: `${(below ? rect[3] : rect[1]) * 100}%`, transform: below ? 'translateY(8px)' : 'translateY(calc(-100% - 8px))' }}>
        <button type="button" onClick={() => void actions.alignImage(selectedImageItem, 'left')}>{t('Left')}</button>
        <button type="button" onClick={() => void actions.alignImage(selectedImageItem, 'center')}>{t('Center')}</button>
        <button type="button" onClick={() => void actions.alignImage(selectedImageItem, 'right')}>{t('Right')}</button>
      </div>;
    }
    return null;
  };

  return <div ref={layer} className="pdf-object-layer" data-page={page}>
    {pageItems.map(item => {
      const rectStyle = { left: `${item.rect[0] * 100}%`, top: `${item.rect[1] * 100}%`, width: `${(item.rect[2] - item.rect[0]) * 100}%`, height: `${(item.rect[3] - item.rect[1]) * 100}%` };
      if (item.kind === 'image') {
        const selected = selectedImage === item.id;
        return <div key={item.id} className={'pdf-object-box pdf-object-image' + (selected ? ' selected' : '')} data-object-id={item.id} style={rectStyle}
          title={item.path}
          onPointerDown={event => { if ((event.target as HTMLElement).closest('.pdf-object-handle')) return; beginGesture(event, item, event.currentTarget); }}
          onPointerMove={moveGesture} onPointerUp={endGesture} onPointerCancel={endGesture}>
          <span className="pdf-object-tag">{item.path}</span>
          {HANDLES.map(handle => <span key={handle} className="pdf-object-handle" data-handle={handle} style={{ cursor: handle.includes('n') ? handle.includes('w') ? 'nwse-resize' : handle.includes('e') ? 'nesw-resize' : 'ns-resize' : handle.includes('w') ? 'ew-resize' : handle === 'e' ? 'ew-resize' : 'ns-resize' }}
            onPointerDown={event => { event.stopPropagation(); beginGesture(event, item, event.currentTarget.closest<HTMLElement>('.pdf-object-box')!, handle); }}/>)}
        </div>;
      }
      const bounds = selection && selection.tableId === item.id ? cellRange(item, selection.anchor, selection.focus) : null;
      return <div key={item.id} className={'pdf-object-box pdf-object-table' + (selection?.tableId === item.id ? ' selected' : '')} data-object-id={item.id} style={rectStyle}
        onPointerMove={moveGesture} onPointerUp={endGesture} onPointerCancel={endGesture}>
        <div className="pdf-object-cells">
          {Array.from({ length: item.rows }, (_, row) => Array.from({ length: item.columns }, (_, col) => {
            const cell = cellRect(item, row, col);
            const selected = !!bounds && row >= bounds.r1 && row <= bounds.r2 && col >= bounds.c1 && col <= bounds.c2;
            const anchor = selected && selection && row === selection.anchor.row && col === selection.anchor.col;
            return <div key={row + ':' + col} className={'pdf-object-cell' + (selected ? ' selected' : '') + (anchor ? ' anchor' : '')}
              data-table-id={item.id} data-row={row} data-col={col}
              style={{ left: `${((cell[0] - item.rect[0]) / (item.rect[2] - item.rect[0])) * 100}%`, top: `${((cell[1] - item.rect[1]) / (item.rect[3] - item.rect[1])) * 100}%`, width: `${((cell[2] - cell[0]) / (item.rect[2] - item.rect[0])) * 100}%`, height: `${((cell[3] - cell[1]) / (item.rect[3] - item.rect[1])) * 100}%` }}
              onPointerDown={event => startCell(event, item, row, col)}
              onPointerMove={moveCell} onPointerUp={endCell} onPointerCancel={endCell}
              onDoubleClick={event => { event.preventDefault(); event.stopPropagation(); setEditing({ table: item, row, col, value: cellInputValue(item.texts[row]?.[col] ?? '') }); }}/>
          }))}
        </div>
        {HANDLES.map(handle => <span key={handle} className="pdf-object-handle" data-handle={handle}
          onPointerDown={event => { event.stopPropagation(); beginGesture(event, item, event.currentTarget.closest<HTMLElement>('.pdf-object-box')!, handle); }}/>)}
      </div>;
    })}
    {editing && (() => {
      const table = editing.table;
      const rect = cellRect(table, editing.row, editing.col);
      const submit = (value?: string) => {
        const current = editing;
        setEditing(null);
        if (!current || value === undefined) return;
        const existing = current.table.texts[current.row]?.[current.col] ?? '';
        if (value.trim() === cellInputValue(existing).trim()) return;
        void actions.editCell(current.table, current.row, current.col, cellEditorLatex(value));
      };
      return <textarea className="pdf-object-cell-input" autoFocus rows={1}
        aria-label={t('Edit cell')}
        style={{ left: `${rect[0] * 100}%`, top: `${rect[1] * 100}%`, width: `${(rect[2] - rect[0]) * 100}%`, height: `${(rect[3] - rect[1]) * 100}%`, textAlign: table.aligns[editing.col] === 'c' ? 'center' : table.aligns[editing.col] === 'r' ? 'right' : 'left' }}
        defaultValue={editing.value}
        onBlur={event => submit(event.currentTarget.value)}
        onKeyDown={event => {
          event.stopPropagation();
          if (event.key === 'Enter' && event.shiftKey) return;
          if (event.key === 'Enter') { event.preventDefault(); submit(event.currentTarget.value); }
          else if (event.key === 'Escape') { event.preventDefault(); setEditing(null); }
        }}/>;
    })()}
    {barForSelection()}
  </div>;
}
