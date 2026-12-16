import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import { fullPageViewport } from './pdf-crop.ts';

export async function resolvePdfDestination(document: PDFDocumentProxy, destination: string | unknown[]) {
  const explicit = typeof destination === 'string' ? await document.getDestination(destination) : destination;
  if (!Array.isArray(explicit)) return null;
  const [target] = explicit;
  let pageNumber: number | null = null;
  if (target && typeof target === 'object') {
    const ref = target as { num: number; gen: number };
    pageNumber = document.cachedPageNumber(ref) ?? await document.getPageIndex(ref).then(index => index + 1, () => null);
  } else if (Number.isInteger(target)) pageNumber = (target as number) + 1;
  return pageNumber && pageNumber >= 1 && pageNumber <= document.numPages ? { pageNumber, explicit } : null;
}

// Hyperref marks the start of each bibliography entry. Read the name tree
// once per PDF and keep only the citation coordinates, grouped by page.
type CitationAnchor = { x: number; y: number };
const citationAnchors = new WeakMap<PDFDocumentProxy, Promise<Map<number, CitationAnchor[]>>>();
export async function citationEnd(document: PDFDocumentProxy, page: PDFPageProxy, name: unknown, destination: unknown[]) {
  const [, kind, x, y] = destination;
  if (typeof name !== 'string' || !name.startsWith('cite.') || (kind as { name?: string })?.name !== 'XYZ'
    || typeof x !== 'number' || typeof y !== 'number' || page.rotate || !page.ref) return;
  let anchors = citationAnchors.get(document);
  if (!anchors) {
    anchors = document.getDestinations().then(entries => {
      const points = new Map<number, CitationAnchor[]>();
      for (const [key, [ref, type, left, top]] of entries) {
        if (!key.startsWith('cite.') || type?.name !== 'XYZ' || !ref?.num || !Number.isFinite(left) || !Number.isFinite(top)) continue;
        const group = points.get(ref.num) ?? [];
        group.push({ x: left, y: top });
        points.set(ref.num, group);
      }
      return points;
    });
    citationAnchors.set(document, anchors);
  }
  const group = (await anchors).get(page.ref.num);
  // A horizontal strip would mix entries from different columns. Keep the
  // ordinary destination preview when there isn't one clear left edge.
  if (!group || group.some(point => Math.abs(point.x - x) >= 1)) return;
  return group.reduce((end, point) => point.y < y ? Math.max(end, point.y) : end, page.view[1]);
}

// Use the original viewport: reader margin crops must not hide a reference.
export function pdfPeekRegion(page: PDFPageProxy, destination: unknown[], width: number, height: number, text?: Awaited<ReturnType<PDFPageProxy['getTextContent']>> | null, end?: number) {
  const full = fullPageViewport(page, { scale: 1 });
  // Keep ordinary PDF text at least at its 96-dpi reading size. Shrinking an
  // entire page into a small card makes equations and references unreadable.
  const viewport = fullPageViewport(page, { scale: Math.max(96 / 72, width / full.width) });
  const [x0, , , y1] = page.view;
  const number = (value: unknown, fallback: number) => typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  const kind = (destination[1] as { name?: string } | undefined)?.name;
  let x = x0, y = y1;
  if (kind === 'XYZ') { x = number(destination[2], x); y = number(destination[3], y); }
  else if (kind === 'FitH' || kind === 'FitBH') y = number(destination[2], y);
  else if (kind === 'FitV' || kind === 'FitBV') x = number(destination[2], x);
  else if (kind === 'FitR') { x = number(destination[2], x); y = number(destination[5], y); }
  if (end !== undefined && text) {
    // The destination can be on the baseline itself. Use anchors to select
    // the lines, then bound the padding by the neighboring text's ink.
    let before = 0, after = full.height;
    const lines = text.items.flatMap(item => {
      if (!('str' in item) || !item.str.trim()) return [];
      const [left, baseline] = full.convertToViewportPoint(item.transform[4], item.transform[5]);
      const size = item.height * page.userUnit;
      const top = baseline - size, bottom = baseline + size * 0.3;
      if (item.transform[5] > y) { before = Math.max(before, bottom); return []; }
      if (item.transform[5] <= end) { after = Math.min(after, top); return []; }
      return [{ left, baseline, right: left + item.width * page.userUnit, size, top, bottom }];
    }).sort((a, b) => a.baseline - b.baseline);
    if (lines.length) {
      let { left: low, right: high, top, bottom } = lines[0], last = lines[0];
      for (const line of lines) {
        // The final entry can be followed by a running footer.
        if (line.baseline - last.baseline > 2.5 * Math.max(last.size, line.size)) break;
        top = Math.min(top, line.top); bottom = Math.max(bottom, line.bottom);
        low = Math.min(low, line.left); high = Math.max(high, line.right); last = line;
      }
      const scale = Math.min(viewport.scale, (width - 16) / (high - low));
      if (scale > 0 && Math.max(before, top) < Math.min(after, bottom)) {
        const fitted = fullPageViewport(page, { scale });
        top = Math.max(before, top - 8 / scale);
        bottom = Math.min(after, bottom + 8 / scale);
        const left = Math.max(0, Math.min((low + high) * scale / 2 - width / 2, fitted.width - width));
        return { viewport: fitted, left, top: top * scale, width, height: Math.min(height, (bottom - top) * scale) };
      }
    }
  }
  const [targetX, targetY] = viewport.convertToViewportPoint(x, y);
  const clipWidth = Math.min(width, viewport.width);
  const clipHeight = Math.min(height, viewport.height);
  // Include context above caption destinations as well as the lines below.
  const top = Math.max(0, Math.min(targetY - clipHeight * 0.4, viewport.height - clipHeight));
  // Captions can anchor at the middle of a table. When its local text fits,
  // center the excerpt on that content rather than cutting off its left side.
  const boxes = text?.items.flatMap(item => {
    if (!('str' in item) || !item.str.trim()) return [];
    const [left, bottom] = viewport.convertToViewportPoint(item.transform[4], item.transform[5]);
    const [right, itemTop] = viewport.convertToViewportPoint(item.transform[4] + item.width, item.transform[5] + item.height);
    return Math.max(itemTop, bottom) >= top && Math.min(itemTop, bottom) <= top + clipHeight ? [[Math.min(left, right), Math.max(left, right)]] : [];
  });
  const low = boxes?.length ? Math.min(...boxes.map(box => box[0])) : targetX;
  const high = boxes?.length ? Math.max(...boxes.map(box => box[1])) : targetX;
  const horizontal = high - low <= clipWidth - 16 ? (low + high - clipWidth) / 2 : targetX - 32;
  const left = Math.max(0, Math.min(horizontal, viewport.width - clipWidth));
  return { viewport, left, top, width: clipWidth, height: clipHeight };
}
