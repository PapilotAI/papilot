import { createPortal } from 'react-dom';
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { Icon } from './icons.tsx';
import { t } from './i18n.ts';

export const SIDEBAR_UNDO_DURATION_MS = 5000;

export interface SidebarUndoItem {
  seq: number;
  taskId: string;
  projectId: string;
  title: string;
  restore: SidebarNavigation | null;
}

export interface SidebarNavigation {
  navSeq: number;
  page: 'manuscript' | 'library' | 'git';
  projectId: string;
  selected: string;
}

// Archiving the selected task clears only its selection. The underlying
// workspace page stays put, even when it was Library or Version Management.
export function afterArchive(origin: SidebarNavigation): SidebarNavigation {
  return { ...origin, selected: '', navSeq: origin.navSeq + 1 };
}

export function sameNavigation(a: SidebarNavigation, b: SidebarNavigation): boolean {
  return a.navSeq === b.navSeq && a.page === b.page && a.projectId === b.projectId && a.selected === b.selected;
}

export function canRestoreUndoFocus(expected: SidebarNavigation, current: SidebarNavigation, doc: Pick<Document, 'activeElement' | 'body'>): boolean {
  const active = doc.activeElement;
  return sameNavigation(expected, current) && (!active || active === doc.body || Boolean(active.closest('.sidebar-undo-notice')));
}

export interface PausableDismissTimerDeps {
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

/**
 * Deterministic auto-dismiss countdown that pauses cleanly on pointer hover,
 * keyboard focus, or in-flight Undo actions, and resumes with the exact
 * remaining duration once interaction leaves.
 */
export class PausableDismissTimer {
  private readonly onExpire: () => void;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (handle: ReturnType<typeof setTimeout>) => void;

  private remainingMs: number;
  private startedAt: number | null = null;
  private handle: ReturnType<typeof setTimeout> | null = null;
  private paused = false;
  private disposed = false;

  constructor(durationMs: number, onExpire: () => void, deps: PausableDismissTimerDeps = {}) {
    this.remainingMs = Math.max(0, durationMs);
    this.onExpire = onExpire;
    this.now = deps.now ?? (() => Date.now());
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? (handle => clearTimeout(handle));
  }

  start(): void {
    if (this.disposed || this.paused || this.handle !== null) return;
    if (this.remainingMs <= 0) {
      this.disposed = true;
      this.onExpire();
      return;
    }
    this.startedAt = this.now();
    this.handle = this.setTimer(() => {
      this.handle = null;
      this.startedAt = null;
      this.remainingMs = 0;
      if (!this.disposed && !this.paused) {
        this.disposed = true;
        this.onExpire();
      }
    }, this.remainingMs);
  }

  pause(): void {
    if (this.disposed || this.paused) return;
    this.paused = true;
    if (this.handle !== null) {
      this.clearTimer(this.handle);
      this.handle = null;
    }
    if (this.startedAt !== null) {
      const elapsed = Math.max(0, this.now() - this.startedAt);
      this.remainingMs = Math.max(0, this.remainingMs - elapsed);
      this.startedAt = null;
    }
  }

  resume(): void {
    if (this.disposed || !this.paused) return;
    this.paused = false;
    this.start();
  }

  isPaused(): boolean {
    return this.paused;
  }

  getRemainingMs(): number {
    if (this.disposed) return 0;
    if (this.startedAt !== null && !this.paused) {
      return Math.max(0, this.remainingMs - Math.max(0, this.now() - this.startedAt));
    }
    return this.remainingMs;
  }

  dispose(): void {
    this.disposed = true;
    if (this.handle !== null) {
      this.clearTimer(this.handle);
      this.handle = null;
    }
    this.startedAt = null;
  }
}

// A button can keep focus while React replaces its notice between press and
// click. Let the native click activate it only if the press still belongs to it.
export function undoButtonHandlers(pressedSeq: RefObject<number | null>, seq: number, activate: () => void) {
  const reset = () => { pressedSeq.current = null; };
  return {
    onPointerDown(event: Pick<PointerEvent, 'button'>) {
      if (event.button === 0) pressedSeq.current = seq;
    },
    onKeyDown(event: Pick<KeyboardEvent, 'key' | 'repeat' | 'preventDefault'>) {
      if (event.key !== ' ' && event.key !== 'Enter') return;
      if (event.repeat) {
        // Enter generates a click on each keydown. Space clicks once on release.
        if (event.key === 'Enter') event.preventDefault();
        return;
      }
      pressedSeq.current = seq;
    },
    onBlur: reset,
    onPointerCancel: reset,
    onClick() {
      const pressed = pressedSeq.current;
      reset();
      // Assistive technology can send a click without a preceding press.
      if (pressed === null || pressed === seq) activate();
    },
  };
}

export interface SidebarUndoNoticeProps {
  notice: SidebarUndoItem | null;
  floating?: boolean;
  busy?: boolean;
  durationMs?: number;
  onUndo: (notice: SidebarUndoItem) => void;
  onDismiss: (reason: 'timeout' | 'manual') => void;
}

/**
 * Undo stays in the sidebar when visible and moves into the workspace when
 * hidden. The same countdown follows it between locations, pausing on
 * hover, focus within, or in-flight undo. Never steals focus or intercepts Cmd+Z.
 */
export function SidebarUndoNotice({
  notice,
  floating = false,
  busy = false,
  durationMs = SIDEBAR_UNDO_DURATION_MS,
  onUndo,
  onDismiss,
}: SidebarUndoNoticeProps) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const noticeRef = useRef<HTMLDivElement>(null);
  const undoPress = useRef<number | null>(null);
  const dismissPress = useRef<number | null>(null);
  const timerRef = useRef<PausableDismissTimer | null>(null);
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  const paused = hovered || focused || busy;
  const pausedRef = useRef(paused);
  pausedRef.current = paused;

  useLayoutEffect(() => {
    // React can reuse the focused, hovered buttons for the next archive.
    // No new enter or focus event is guaranteed when only the title changes.
    const element = noticeRef.current;
    if (floating && element?.showPopover && !element.matches(':popover-open')) element.showPopover();
    setHovered(Boolean(element?.matches(':hover')));
    setFocused(Boolean(element?.contains(element.ownerDocument.activeElement)));
  }, [notice?.seq, floating]);

  useEffect(() => {
    timerRef.current?.dispose();
    timerRef.current = null;
    if (!notice) return;

    const timer = new PausableDismissTimer(durationMs, () => {
      onDismissRef.current('timeout');
    });
    timerRef.current = timer;
    if (pausedRef.current) timer.pause();
    else timer.start();

    return () => {
      timer.dispose();
      if (timerRef.current === timer) timerRef.current = null;
    };
  }, [notice?.seq, durationMs]);

  useEffect(() => {
    const timer = timerRef.current;
    if (!timer) return;
    if (paused) timer.pause();
    else timer.resume();
  }, [paused]);

  if (!notice) return null;

  const content = (
    <div
      ref={noticeRef}
      className="sidebar-undo-notice"
      data-floating={floating || undefined}
      data-undo-scope="none"
      popover={floating ? 'manual' : undefined}
      role="status"
      aria-live="polite"
      aria-atomic="true"
      data-paused={paused ? 'true' : undefined}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setFocused(false);
        }
      }}
    >
      <div className="sidebar-undo-copy" title={t('Archived {title}', { title: notice.title })}>
        <span className="sidebar-undo-label">{t('Archived')}{' '}</span>
        <span className="sidebar-undo-title">{notice.title}</span>
      </div>
      <div className="sidebar-undo-actions">
        <button
          type="button"
          className="sidebar-undo-button"
          disabled={busy}
          aria-busy={busy || undefined}
          {...undoButtonHandlers(undoPress, notice.seq, () => onUndo(notice))}
        >
          {t('Undo')}
        </button>
        <button
          type="button"
          className="icon-button sidebar-undo-dismiss"
          aria-label={t('Dismiss')}
          title={t('Dismiss')}
          disabled={busy}
          {...undoButtonHandlers(dismissPress, notice.seq, () => onDismiss('manual'))}
        >
          <Icon name="close" size={13}/>
        </button>
      </div>
    </div>
  );
  return floating ? createPortal(content, document.body) : content;
}
