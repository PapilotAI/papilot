import type { PdfPosition } from './pdf-anchors.ts';

export const PDF_HISTORY_LIMIT = 50;
// Fallback threshold (~20% of a 792pt page) when viewport metrics are not ready.
export const DEFAULT_JUMP_THRESHOLD = 150;
const PDF_TO_CSS_UNITS = 96 / 72;

export interface PdfJumpHistory {
  back: PdfPosition[];
  forward: PdfPosition[];
}

export function emptyPdfHistory(): PdfJumpHistory {
  return { back: [], forward: [] };
}

/** Identifies the logical PDF document across recompilations of the same source. */
export function pdfDocumentIdentity(place: string | undefined, url: string): string {
  if (place) return place;
  return url.split('?')[0];
}

/** 25% of the current viewport height expressed in PDF points. */
export function jumpThresholdForViewport(clientHeight: number, scale: number): number {
  if (!Number.isFinite(clientHeight) || clientHeight <= 0 || !Number.isFinite(scale) || scale <= 0) {
    return DEFAULT_JUMP_THRESHOLD;
  }
  return (clientHeight / (scale * PDF_TO_CSS_UNITS)) * 0.25;
}

export function isValidPdfPosition(position: PdfPosition | null | undefined): position is PdfPosition {
  return Boolean(
    position
    && Number.isInteger(position.page)
    && position.page >= 1
    && Number.isFinite(position.left)
    && Number.isFinite(position.top),
  );
}

export function samePdfPosition(a: PdfPosition, b: PdfPosition, threshold = DEFAULT_JUMP_THRESHOLD): boolean {
  const limit = Number.isFinite(threshold) && threshold >= 0 ? threshold : DEFAULT_JUMP_THRESHOLD;
  return a.page === b.page && Math.abs(a.top - b.top) <= limit && Math.abs(a.left - b.left) <= limit;
}

function clampPage(page: number, pageCount?: number): number {
  if (!Number.isInteger(pageCount) || !pageCount || pageCount < 1) return Math.max(1, page);
  return Math.min(pageCount, Math.max(1, page));
}

function clampPosition(position: PdfPosition, pageCount?: number): PdfPosition {
  const page = clampPage(position.page, pageCount);
  return page === position.page ? position : { ...position, page };
}

function trimStack(stack: PdfPosition[], limit: number): PdfPosition[] {
  return stack.length > limit ? stack.slice(-limit) : stack;
}

/**
 * Records a deliberate jump from `from` to `to`.
 * Ignores trivial jumps within `threshold` on the same page, deduplicates
 * adjacent identical Back entries, bounds the stack, and clears Forward.
 */
export function recordPdfJump(
  history: PdfJumpHistory,
  from: PdfPosition | null | undefined,
  to: PdfPosition | null | undefined,
  options: { threshold?: number; limit?: number } = {},
): PdfJumpHistory {
  if (!isValidPdfPosition(from) || !isValidPdfPosition(to)) return history;
  const threshold = options.threshold ?? DEFAULT_JUMP_THRESHOLD;
  const limit = options.limit ?? PDF_HISTORY_LIMIT;
  if (samePdfPosition(from, to, threshold)) return history;
  const previous = history.back.at(-1);
  const entry: PdfPosition = { page: from.page, left: from.left, top: from.top };
  const back = previous && samePdfPosition(previous, entry, threshold)
    ? [...history.back.slice(0, -1), entry]
    : [...history.back, entry];
  return { back: trimStack(back, limit), forward: [] };
}

/**
 * Steps Back or Forward in jump history, pushing `current` onto the opposite
 * stack and clamping the restored destination to `pageCount` when provided.
 */
export function stepPdfHistory(
  history: PdfJumpHistory,
  direction: 'back' | 'forward',
  current: PdfPosition | null | undefined,
  options: { pageCount?: number; limit?: number } = {},
): { history: PdfJumpHistory; target: PdfPosition } | null {
  const source = direction === 'back' ? history.back : history.forward;
  if (!source.length) return null;
  const limit = options.limit ?? PDF_HISTORY_LIMIT;
  const rawTarget = source[source.length - 1];
  const target = clampPosition(rawTarget, options.pageCount);
  const remaining = source.slice(0, -1);
  const oppositeBase = direction === 'back' ? history.forward : history.back;
  const opposite = isValidPdfPosition(current)
    ? trimStack([...oppositeBase, clampPosition({ page: current.page, left: current.left, top: current.top }, options.pageCount)], limit)
    : oppositeBase;
  return {
    target,
    history: direction === 'back'
      ? { back: remaining, forward: opposite }
      : { back: opposite, forward: remaining },
  };
}

/** Clamps stored history entries when a recompiled PDF changes page count. */
export function clampPdfHistory(history: PdfJumpHistory, pageCount: number): PdfJumpHistory {
  if (!Number.isInteger(pageCount) || pageCount < 1) return emptyPdfHistory();
  let changed = false;
  const clampList = (items: PdfPosition[]) => items.map(item => {
    const clamped = clampPosition(item, pageCount);
    if (clamped !== item) changed = true;
    return clamped;
  });
  const back = clampList(history.back);
  const forward = clampList(history.forward);
  return changed ? { back, forward } : history;
}

export function pdfHistoryShortcutDirection(
  event: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>,
  mac: boolean,
): 'back' | 'forward' | null {
  if (event.shiftKey || event.ctrlKey) return null;
  if (mac && event.metaKey && !event.altKey) {
    if (event.key === '[') return 'back';
    if (event.key === ']') return 'forward';
    return null;
  }
  if (event.altKey && !event.metaKey) {
    if (event.key === 'ArrowLeft') return 'back';
    if (event.key === 'ArrowRight') return 'forward';
  }
  return null;
}

export function pdfHistoryMouseButtonDirection(button: number): 'back' | 'forward' | null {
  if (button === 3) return 'back';
  if (button === 4) return 'forward';
  return null;
}
