import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type MouseEvent as ReactMouseEvent, type RefObject } from 'react';

export const DEFAULT_SHIFT_GUARD_MS = 500;
export const DEFAULT_USER_ACTION_GRACE_MS = 400;
export const DEFAULT_BLOCKED_POINTER_CLICK_MS = 350;
export const DEFAULT_BLOCKED_DBLCLICK_MS = 600;
const POINTER_MATCH_Y_TOLERANCE = 16;

export interface RowVerticalGeometry {
  /** Row top relative to the scrollable list content (`box.top - listRect.top + scrollTop`). */
  contentTop: number;
  /** Rendered row height in CSS pixels. */
  height: number;
}

export interface ListViewportWindow {
  /** Visible content start (`container.scrollTop`). */
  visibleTop: number;
  /** Visible content end (`container.scrollTop + container.clientHeight`). */
  visibleBottom: number;
}

export interface GuardedContentBand {
  top: number;
  bottom: number;
}

export interface ShiftDetectionResult {
  shiftedRowIds: Set<string>;
  bands: GuardedContentBand[];
}

export interface BlockedPointerRecord {
  target: EventTarget | null;
  rowId: string | null;
  contentY: number;
  until: number;
}

function mergeBands(bands: GuardedContentBand[]): GuardedContentBand[] {
  if (bands.length <= 1) return bands;
  const sorted = [...bands].sort((a, b) => a.top - b.top || a.bottom - b.bottom);
  const merged: GuardedContentBand[] = [sorted[0]!];
  for (let i = 1; i < sorted.length; i++) {
    const next = sorted[i]!;
    const last = merged[merged.length - 1]!;
    if (next.top <= last.bottom + 1) {
      last.bottom = Math.max(last.bottom, next.bottom);
    } else {
      merged.push({ ...next });
    }
  }
  return merged;
}

function clipBand(band: GuardedContentBand, viewport?: ListViewportWindow): GuardedContentBand | null {
  if (!viewport) return band;
  const top = Math.max(band.top, viewport.visibleTop);
  const bottom = Math.min(band.bottom, viewport.visibleBottom);
  return bottom > top ? { top, bottom } : null;
}

function rangesOverlap(aTop: number, aBottom: number, bTop: number, bBottom: number): boolean {
  return aTop < bBottom && bTop < aBottom;
}

/**
 * Compares previous and next row vertical geometry in scroll-invariant list
 * content coordinates, projected onto the current visible viewport window.
 *
 * Any row whose `contentTop` shifted by at least half a row height contributes
 * guarded bands for both its previous and new content positions (plus any newly
 * inserted row overlapping a shifted row's previous position). Bands completely
 * outside the current visible viewport are dropped so offscreen reorders after
 * scrolling never block stationary visible rows.
 */
export function detectShiftedBands(
  previous: ReadonlyMap<string, RowVerticalGeometry>,
  next: ReadonlyMap<string, RowVerticalGeometry>,
  viewport?: ListViewportWindow,
): ShiftDetectionResult {
  const shiftedRowIds = new Set<string>();
  const visiblePreviousShiftedBands: GuardedContentBand[] = [];
  const rawBands: GuardedContentBand[] = [];

  for (const [id, nextRect] of next) {
    const prevRect = previous.get(id);
    if (!prevRect) continue;
    const rowHeight = nextRect.height > 0 ? nextRect.height : prevRect.height;
    if (rowHeight <= 0) continue;
    const delta = Math.abs(nextRect.contentTop - prevRect.contentTop);
    if (delta >= rowHeight / 2) {
      const prevBand = clipBand({ top: prevRect.contentTop, bottom: prevRect.contentTop + prevRect.height }, viewport);
      const nextBand = clipBand({ top: nextRect.contentTop, bottom: nextRect.contentTop + nextRect.height }, viewport);
      if (prevBand || nextBand) {
        if (nextBand) {
          shiftedRowIds.add(id);
          rawBands.push(nextBand);
        }
        if (prevBand) {
          visiblePreviousShiftedBands.push(prevBand);
          rawBands.push(prevBand);
        }
      }
    }
  }

  if (visiblePreviousShiftedBands.length > 0) {
    for (const [id, nextRect] of next) {
      if (shiftedRowIds.has(id)) continue;
      const clippedNext = clipBand({ top: nextRect.contentTop, bottom: nextRect.contentTop + nextRect.height }, viewport);
      if (!clippedNext) continue;
      if (visiblePreviousShiftedBands.some(band => rangesOverlap(clippedNext.top, clippedNext.bottom, band.top, band.bottom))) {
        shiftedRowIds.add(id);
        rawBands.push(clippedNext);
      }
    }
  }

  return { shiftedRowIds, bands: mergeBands(rawBands) };
}

/**
 * Distinguishes pointer-initiated clicks from keyboard activation (`Enter`/`Space`)
 * on native interactive controls. Keyboard activation emits `detail === 0` and
 * empty `pointerType` (with no preceding `pointerdown`).
 */
export function isPointerActivatedClick(event: { detail: number; pointerType?: string }): boolean {
  if (event.detail > 0) return true;
  return typeof event.pointerType === 'string' && event.pointerType.length > 0;
}

const OPEN_MENU_TARGET_SELECTOR = '[role="menu"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [popover], .action-menu';

/**
 * Returns true when an event targets an already-open popover/menu inside a task
 * row (e.g. clicking Archive in a menu that was opened before a background reorder).
 */
export function isOpenMenuTarget(target: EventTarget | null | undefined): boolean {
  if (!target || typeof target !== 'object') return false;
  const node = target as { nodeType?: number; parentElement?: Element | null; closest?: (selector: string) => Element | null };
  const element = node.nodeType === 1 ? (node as unknown as Element) : node.nodeType === 3 ? node.parentElement ?? null : null;
  return Boolean(element?.closest(OPEN_MENU_TARGET_SELECTOR));
}

export interface SidebarShiftGuardOptions {
  guardMs?: number;
  userActionGraceMs?: number;
  blockedPointerClickMs?: number;
  blockedDblClickMs?: number;
  now?: () => number;
}

export class SidebarShiftGuard {
  private readonly guardMs: number;
  private readonly userActionGraceMs: number;
  private readonly blockedPointerClickMs: number;
  private readonly blockedDblClickMs: number;
  private readonly now: () => number;

  private previousRects = new Map<string, RowVerticalGeometry>();
  private shifts: (ShiftDetectionResult & { expiresAt: number })[] = [];
  private pendingUserActions = 0;
  private userActionGraceUntil = 0;
  private blockedPointer: (BlockedPointerRecord & { pointerId: number }) | null = null;
  private blockedDblClick: BlockedPointerRecord | null = null;

  constructor(options: SidebarShiftGuardOptions = {}) {
    this.guardMs = options.guardMs ?? DEFAULT_SHIFT_GUARD_MS;
    this.userActionGraceMs = options.userActionGraceMs ?? DEFAULT_USER_ACTION_GRACE_MS;
    this.blockedPointerClickMs = options.blockedPointerClickMs ?? DEFAULT_BLOCKED_POINTER_CLICK_MS;
    this.blockedDblClickMs = options.blockedDblClickMs ?? DEFAULT_BLOCKED_DBLCLICK_MS;
    this.now = options.now ?? (() => Date.now());
  }

  beginUserAction(): () => void {
    this.pendingUserActions += 1;
    this.clearGuard();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.pendingUserActions = Math.max(0, this.pendingUserActions - 1);
      this.userActionGraceUntil = Math.max(this.userActionGraceUntil, this.now() + this.userActionGraceMs);
    };
  }

  markUserAction(graceMs: number = this.userActionGraceMs): void {
    this.userActionGraceUntil = Math.max(this.userActionGraceUntil, this.now() + graceMs);
    this.clearGuard();
  }

  isUserActionActive(): boolean {
    return this.pendingUserActions > 0 || this.now() < this.userActionGraceUntil;
  }

  clearGuard(): void {
    this.shifts = [];
    this.blockedPointer = null;
    this.blockedDblClick = null;
  }

  reset(): void {
    this.previousRects = new Map();
    this.clearGuard();
  }

  /** Refreshes stored content geometry without activating the guard (e.g. after resize). */
  refreshBaseline(nextRects: Map<string, RowVerticalGeometry>): void {
    this.previousRects = nextRects;
  }

  reconcile(nextRects: Map<string, RowVerticalGeometry>, viewport?: ListViewportWindow): boolean {
    const previous = this.previousRects;
    this.previousRects = nextRects;

    if (previous.size === 0 || nextRects.size === 0) return false;
    if (this.isUserActionActive()) {
      this.clearGuard();
      return false;
    }

    const shift = detectShiftedBands(previous, nextRects, viewport);
    if (!shift.bands.length) return false;

    // Each shift owns its bands and row ids for exactly one guard interval.
    const now = this.now();
    this.shifts = this.shifts.filter(entry => entry.expiresAt > now);
    this.shifts.push({ ...shift, expiresAt: now + this.guardMs });
    return true;
  }

  remainingMs(): number {
    const latest = this.shifts.at(-1);
    return latest ? Math.max(0, latest.expiresAt - this.now()) : 0;
  }

  isActive(): boolean {
    return this.remainingMs() > 0;
  }

  isRowGuarded(rowId: string | null | undefined): boolean {
    const now = this.now();
    return Boolean(rowId && this.shifts.some(shift => shift.expiresAt > now && shift.shiftedRowIds.has(rowId)));
  }

  shouldBlockPointer(contentY: number, rowId?: string | null): boolean {
    const now = this.now();
    return this.shifts.some(shift => shift.expiresAt > now && (
      (rowId && shift.shiftedRowIds.has(rowId)) ||
      shift.bands.some(band => contentY >= band.top && contentY <= band.bottom)
    ));
  }

  recordBlockedPointer(target: EventTarget | null, rowId: string | null, contentY: number, pointerId: number): void {
    this.blockedPointer = { target, rowId, contentY, pointerId, until: Infinity };
  }

  releaseBlockedPointer(pointerId: number): void {
    if (this.blockedPointer?.pointerId !== pointerId || this.blockedPointer.until !== Infinity) return;
    this.blockedPointer.until = this.now() + this.blockedPointerClickMs;
  }

  cancelBlockedPointer(pointerId: number, lostCapture = false): void {
    const record = this.blockedPointer;
    // Touch implicitly releases capture between pointerup and click.
    if (record?.pointerId === pointerId && (!lostCapture || record.until === Infinity)) this.blockedPointer = null;
  }

  consumeBlockedPointerClick(target: EventTarget | null, rowId: string | null, contentY: number, pointerId?: number): boolean {
    const record = this.blockedPointer;
    if (!record || (pointerId !== undefined && record.pointerId !== pointerId)) return false;
    if (this.now() > record.until) {
      this.blockedPointer = null;
      return false;
    }
    if (!this.matchesBlockedRecord(record, target, rowId, contentY)) return false;
    this.blockedPointer = null;
    this.recordBlockedClick(target, rowId, contentY);
    return true;
  }

  recordBlockedClick(target: EventTarget | null, rowId: string | null, contentY: number): void {
    this.blockedDblClick = { target, rowId, contentY, until: this.now() + this.blockedDblClickMs };
  }

  consumeBlockedDoubleClick(target: EventTarget | null, rowId: string | null, contentY: number): boolean {
    const record = this.blockedDblClick;
    if (!record) return false;
    if (this.now() > record.until) {
      this.blockedDblClick = null;
      return false;
    }
    if (!this.matchesBlockedRecord(record, target, rowId, contentY)) return false;
    this.blockedDblClick = null;
    return true;
  }

  private matchesBlockedRecord(record: BlockedPointerRecord, target: EventTarget | null, rowId: string | null, contentY: number): boolean {
    // The same control can move under a held pointer. Only the row fallback needs a position check.
    if (record.target !== null && target !== null) {
      if (target === record.target) return true;
      const recordControl = interactiveControlOf(record.target);
      const targetControl = interactiveControlOf(target);
      if (recordControl !== null || targetControl !== null) {
        return recordControl !== null && recordControl === targetControl;
      }
    }
    return record.rowId !== null && record.rowId === rowId &&
      Math.abs(contentY - record.contentY) <= POINTER_MATCH_Y_TOLERANCE;
  }
}

function interactiveControlOf(target: EventTarget | null): Element | null {
  if (typeof Element === 'undefined' || !(target instanceof Element)) return null;
  return target.closest('button, a, input, [role="button"], [role="menuitem"]');
}

function measureTaskRows(container: HTMLElement): { rects: Map<string, RowVerticalGeometry>; viewport: ListViewportWindow } {
  const rects = new Map<string, RowVerticalGeometry>();
  const listRect = container.getBoundingClientRect();
  const scrollTop = container.scrollTop;
  const rows = container.querySelectorAll<HTMLElement>('.task-row[data-task]');
  for (const row of rows) {
    const id = row.dataset.task;
    if (!id) continue;
    const box = row.getBoundingClientRect();
    if (box.height <= 0) continue;
    rects.set(id, {
      contentTop: box.top - listRect.top + scrollTop,
      height: box.height,
    });
  }
  return {
    rects,
    viewport: {
      visibleTop: scrollTop,
      visibleBottom: scrollTop + container.clientHeight,
    },
  };
}

function contentYFromEvent(container: HTMLElement | null, clientY: number): number {
  if (!container) return clientY;
  const listRect = container.getBoundingClientRect();
  return clientY - listRect.top + container.scrollTop;
}

function rowIdFromTarget(target: EventTarget | null): string | null {
  if (!(target instanceof Element)) return null;
  return target.closest<HTMLElement>('.task-row[data-task]')?.dataset.task ?? null;
}

export interface UseSidebarShiftGuardResult {
  listRef: RefObject<HTMLElement | null>;
  active: boolean;
  beginUserAction: () => () => void;
  markUserAction: (graceMs?: number) => void;
  reset: () => void;
  onPointerDownCapture: (event: ReactPointerEvent<HTMLElement>) => void;
  onClickCapture: (event: ReactMouseEvent<HTMLElement>) => void;
  onDoubleClickCapture: (event: ReactMouseEvent<HTMLElement>) => void;
}

/**
 * Guards the sidebar task list against accidental pointer misclicks for ~500ms
 * when a background update shifts visible row geometry by at least half a row
 * height. Keyboard activations, open popover/menu actions, non-primary pointer
 * presses, and user-initiated list mutations are never blocked.
 */
export function useSidebarShiftGuard(
  orderSignature: string,
  resetSignature: string,
  guardMs: number = DEFAULT_SHIFT_GUARD_MS,
): UseSidebarShiftGuardResult {
  const listRef = useRef<HTMLElement | null>(null);
  const guardRef = useRef<SidebarShiftGuard | null>(null);
  if (!guardRef.current) guardRef.current = new SidebarShiftGuard({ guardMs });
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastResetRef = useRef(resetSignature);
  const [active, setActive] = useState(false);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => clearTimer, [clearTimer]);

  // A press can end outside the list or after the original row unmounts.
  useEffect(() => {
    const guard = guardRef.current!;
    const release = (event: PointerEvent) => guard.releaseBlockedPointer(event.pointerId);
    const cancel = (event: PointerEvent) => guard.cancelBlockedPointer(event.pointerId, event.type === 'lostpointercapture');
    document.addEventListener('pointerup', release, true);
    document.addEventListener('pointercancel', cancel, true);
    document.addEventListener('lostpointercapture', cancel, true);
    return () => {
      document.removeEventListener('pointerup', release, true);
      document.removeEventListener('pointercancel', cancel, true);
      document.removeEventListener('lostpointercapture', cancel, true);
    };
  }, []);

  useEffect(() => {
    const container = listRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (listRef.current) guardRef.current?.refreshBaseline(measureTaskRows(listRef.current).rects);
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [resetSignature]);

  const reset = useCallback(() => {
    clearTimer();
    guardRef.current?.reset();
    setActive(false);
  }, [clearTimer]);

  const beginUserAction = useCallback(() => {
    clearTimer();
    setActive(false);
    return guardRef.current!.beginUserAction();
  }, [clearTimer]);

  const markUserAction = useCallback((graceMs?: number) => {
    clearTimer();
    setActive(false);
    guardRef.current?.markUserAction(graceMs);
  }, [clearTimer]);

  useLayoutEffect(() => {
    const guard = guardRef.current!;
    const container = listRef.current;
    if (lastResetRef.current !== resetSignature) {
      lastResetRef.current = resetSignature;
      clearTimer();
      guard.reset();
      setActive(false);
      if (container) {
        const measured = measureTaskRows(container);
        guard.reconcile(measured.rects, measured.viewport);
      }
      return;
    }
    if (!container) return;
    const measured = measureTaskRows(container);
    const activated = guard.reconcile(measured.rects, measured.viewport);
    if (activated) {
      setActive(true);
      clearTimer();
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        if (!guard.isActive()) setActive(false);
      }, guard.remainingMs() + 16);
    }
  }, [orderSignature, resetSignature, clearTimer]);

  const onPointerDownCapture = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    const guard = guardRef.current!;
    guard.cancelBlockedPointer(event.pointerId);
    // Never block right/middle-click or interactions inside an already-open task menu.
    if (event.pointerType !== 'touch' && event.button !== 0) return;
    if (isOpenMenuTarget(event.target)) return;
    const rowId = rowIdFromTarget(event.target);
    const contentY = contentYFromEvent(listRef.current, event.clientY);
    if (!guard.shouldBlockPointer(contentY, rowId)) return;
    guard.recordBlockedPointer(event.target, rowId, contentY, event.pointerId);
    event.preventDefault();
    event.stopPropagation();
  }, []);

  const onClickCapture = useCallback((event: ReactMouseEvent<HTMLElement>) => {
    if (isOpenMenuTarget(event.target)) return;
    const guard = guardRef.current!;
    const native = event.nativeEvent as MouseEvent & { pointerType?: string; pointerId?: number };
    const pointerClick = isPointerActivatedClick({ detail: event.detail, pointerType: native.pointerType });
    if (!pointerClick) return;
    const rowId = rowIdFromTarget(event.target);
    const contentY = contentYFromEvent(listRef.current, event.clientY);
    if (guard.consumeBlockedPointerClick(event.target, rowId, contentY, native.pointerId)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (!guard.shouldBlockPointer(contentY, rowId)) return;
    guard.recordBlockedClick(event.target, rowId, contentY);
    event.preventDefault();
    event.stopPropagation();
  }, []);

  const onDoubleClickCapture = useCallback((event: ReactMouseEvent<HTMLElement>) => {
    if (isOpenMenuTarget(event.target)) return;
    const guard = guardRef.current!;
    const rowId = rowIdFromTarget(event.target);
    const contentY = contentYFromEvent(listRef.current, event.clientY);
    if (guard.consumeBlockedDoubleClick(event.target, rowId, contentY) || guard.shouldBlockPointer(contentY, rowId)) {
      event.preventDefault();
      event.stopPropagation();
    }
  }, []);

  return {
    listRef,
    active,
    beginUserAction,
    markUserAction,
    reset,
    onPointerDownCapture,
    onClickCapture,
    onDoubleClickCapture,
  };
}
