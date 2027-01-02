import { createPortal } from 'react-dom';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { isPointerActivatedClick } from './sidebar-shift-guard.ts';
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
  archiveSeq: number;
  page: 'manuscript' | 'library' | 'references' | 'git';
  projectId: string;
  selected: string;
}

// Archiving the selected task clears only its selection. The underlying
// workspace page stays put, even when it was Library or Version Management.
export function afterArchive(origin: SidebarNavigation): SidebarNavigation {
  return { ...origin, selected: '', navSeq: origin.navSeq + 1 };
}

export function sameNavigation(a: SidebarNavigation, b: SidebarNavigation): boolean {
  return a.navSeq === b.navSeq && a.archiveSeq === b.archiveSeq && a.page === b.page && a.projectId === b.projectId && a.selected === b.selected;
}

export function canRestoreUndoFocus(expected: SidebarNavigation, current: SidebarNavigation, doc: Pick<Document, 'activeElement' | 'body'>): boolean {
  const active = doc.activeElement;
  return sameNavigation(expected, current) && (!active || active === doc.body || !active.isConnected || active.matches(':disabled'));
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

export interface UndoButtonPress {
  pointerPressSeq?: { seq: number | null; pointerId: number };
  enterPressSeq?: number | null;
  spacePressSeq?: number | null;
}

// A release outside the button won't produce a click on it. Keep the original
// press through the native click, without clearing a new press on the next frame.
export function finishUndoPointer(press: UndoButtonPress, event: Pick<PointerEvent, 'type' | 'pointerId'>, afterClick: (clear: () => void) => void) {
  const pointer = press.pointerPressSeq;
  if (!pointer || pointer.pointerId !== event.pointerId) return;
  if (event.type === 'pointercancel') press.pointerPressSeq = undefined;
  else afterClick(() => {
    if (press.pointerPressSeq === pointer) press.pointerPressSeq = undefined;
  });
}

// A failed attempt re-enables the same notice. Treat presses already in
// progress as busy, retaining the pointer identity until its native click.
function invalidatePress(press: UndoButtonPress) {
  if (press.pointerPressSeq) press.pointerPressSeq.seq = null;
  if (press.enterPressSeq !== undefined) press.enterPressSeq = null;
  if (press.spacePressSeq !== undefined) press.spacePressSeq = null;
}

// React can reuse a button across notices. Tab cancels keyboard activation
// but the browser still sends a click when the held pointer is released.
// A press that starts while busy (null) must not trigger a retry if the
// request fails before the user releases the pointer or Space key.
export function undoButtonHandlers(press: UndoButtonPress, seq: number | null, activate: () => void) {
  return {
    onPointerDown(event: Pick<PointerEvent, 'button' | 'pointerId'>) {
      if (event.button === 0) press.pointerPressSeq = { seq, pointerId: event.pointerId };
    },
    onKeyDown(event: Pick<KeyboardEvent, 'key' | 'repeat' | 'preventDefault'>) {
      if (event.key !== ' ' && event.key !== 'Enter') return;
      if (event.repeat) {
        // Enter generates a click on each keydown. Space clicks once on release.
        if (event.key === 'Enter') event.preventDefault();
        return;
      }
      if (event.key === 'Enter') press.enterPressSeq = seq;
      else press.spacePressSeq = seq;
    },
    onKeyUp(event: Pick<KeyboardEvent, 'key' | 'preventDefault'>) {
      if (event.key === 'Enter') press.enterPressSeq = undefined;
      if (event.key !== ' ') return;
      // Space's native click follows keyup. Reject stale or blurred presses
      // here, so an intervening Enter click cannot consume a held Space.
      if (press.spacePressSeq !== seq) event.preventDefault();
      press.spacePressSeq = undefined;
    },
    onBlur() {
      press.enterPressSeq = undefined;
      press.spacePressSeq = undefined;
    },
    onClick({ nativeEvent }: { nativeEvent: { detail: number; pointerType?: string } }) {
      const pointer = isPointerActivatedClick(nativeEvent);
      const pressed = pointer ? press.pointerPressSeq?.seq : press.enterPressSeq;
      if (pointer) press.pointerPressSeq = undefined;
      else press.enterPressSeq = undefined;
      // Assistive technology can send a click without a preceding press.
      if (seq !== null && (pressed === undefined || pressed === seq)) {
        invalidatePress(press);
        activate();
      }
    },
  };
}

export interface SidebarUndoNoticeProps {
  notice: SidebarUndoItem | null;
  floating?: boolean;
  busy?: boolean;
  taskLocked?: boolean;
  durationMs?: number;
  onUndo: (notice: SidebarUndoItem) => void;
  onDismiss: (reason: 'timeout' | 'manual') => void;
}

/**
 * Undo stays in the sidebar when visible and moves into the workspace when
 * hidden. The same countdown follows it between locations, pausing on
 * hover, focus within, or an action on the archived task. Never steals focus or intercepts Cmd+Z.
 */
export function SidebarUndoNotice({
  notice,
  floating = false,
  busy = false,
  taskLocked = false,
  durationMs = SIDEBAR_UNDO_DURATION_MS,
  onUndo,
  onDismiss,
}: SidebarUndoNoticeProps) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const seq = notice?.seq;
  const relocating = useRef<{ seq: number; action: 'undo' | 'dismiss' } | null>(null);
  const undoPress = useRef<UndoButtonPress>({});
  const dismissPress = useRef<UndoButtonPress>({});
  const timerRef = useRef<PausableDismissTimer | null>(null);
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  // Other actions on this task block restoration, but not manual dismissal.
  const undoDisabled = busy || taskLocked;
  const paused = hovered || focused || undoDisabled;
  const pausedRef = useRef(paused);
  pausedRef.current = paused;

  useLayoutEffect(() => {
    if (undoDisabled) invalidatePress(undoPress.current);
  }, [undoDisabled]);

  useEffect(() => {
    const finish = (event: PointerEvent) => {
      finishUndoPointer(undoPress.current, event, requestAnimationFrame);
      finishUndoPointer(dismissPress.current, event, requestAnimationFrame);
    };
    window.addEventListener('pointerup', finish, true);
    window.addEventListener('pointercancel', finish, true);
    return () => {
      window.removeEventListener('pointerup', finish, true);
      window.removeEventListener('pointercancel', finish, true);
    };
  }, []);

  const attachNotice = useCallback((element: HTMLDivElement) => {
    const doc = element.ownerDocument;
    const previous = relocating.current;
    relocating.current = null;
    if (floating && element.showPopover && !element.matches(':popover-open')) element.showPopover();
    if (previous && previous.seq === seq && doc.activeElement === doc.body) {
      const selector = previous.action === 'undo' ? '.sidebar-undo-button' : '.sidebar-undo-dismiss';
      element.querySelector<HTMLButtonElement>(selector)?.focus({ preventScroll: true });
    }

    let action: 'undo' | 'dismiss' | null = null;
    const remember = () => {
      const active = doc.activeElement;
      action = active && element.contains(active)
        ? active.matches('.sidebar-undo-button') ? 'undo' : 'dismiss'
        : null;
      setFocused(action !== null);
    };
    const forget = () => {
      action = null;
      setFocused(false);
    };
    const events = new AbortController();
    const blur = (event: FocusEvent) => {
      // With reduced motion the drawer can hide before React moves the notice.
      // Keep the action through that blur, unless the user moves on first.
      if (!event.relatedTarget && doc.activeElement === doc.body && getComputedStyle(element).visibility === 'hidden') {
        doc.addEventListener('pointerdown', forget, { capture: true, signal: events.signal });
        doc.addEventListener('focusin', forget, { capture: true, signal: events.signal });
      } else {
        forget();
      }
    };
    // A replacement notice can reuse the focused and hovered buttons.
    setHovered(element.matches(':hover'));
    remember();
    element.addEventListener('focusin', remember, { signal: events.signal });
    element.addEventListener('focusout', blur, { signal: events.signal });
    return () => {
      events.abort();
      if (seq !== undefined && action) relocating.current = { seq, action };
    };
  }, [seq, floating]);

  useLayoutEffect(() => {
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

  useLayoutEffect(() => {
    const timer = timerRef.current;
    if (!timer) return;
    if (paused) timer.pause();
    else timer.resume();
  }, [paused]);

  if (!notice) return null;

  const content = (
    <div
      ref={attachNotice}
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
    >
      <div className="sidebar-undo-copy" title={t('Archived {title}', { title: notice.title })}>
        <span className="sidebar-undo-label">{t('Archived')}{' '}</span>
        <span className="sidebar-undo-title">{notice.title}</span>
      </div>
      <div className="sidebar-undo-actions">
        <button
          type="button"
          className="sidebar-undo-button"
          aria-disabled={undoDisabled || undefined}
          aria-busy={undoDisabled || undefined}
          {...undoButtonHandlers(undoPress.current, undoDisabled ? null : notice.seq, () => {
            invalidatePress(dismissPress.current);
            onUndo(notice);
          })}
        >
          {t('Undo')}
        </button>
        <button
          type="button"
          className="icon-button sidebar-undo-dismiss"
          aria-label={t('Dismiss')}
          title={t('Dismiss')}
          aria-disabled={busy || undefined}
          {...undoButtonHandlers(dismissPress.current, busy ? null : notice.seq, () => onDismiss('manual'))}
        >
          <Icon name="close" size={13}/>
        </button>
      </div>
    </div>
  );
  return floating ? createPortal(content, document.body) : content;
}
