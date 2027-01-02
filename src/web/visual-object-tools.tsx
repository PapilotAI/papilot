import { useLayoutEffect, useRef, type PointerEvent } from 'react';
import { handles, type Handle } from './visual-objects.ts';
import { t } from './i18n.ts';
import { Icon } from './icons.tsx';

type Action = { label: string; icon: string; run: () => void; pressed?: boolean };
export interface CellEditor { cell: HTMLTableCellElement; original: string; value: string }

// Keep controls in screen pixels, outside contenteditable and its history.
// The floating layer follows the same measured cells that receive clicks.
export function ObjectTools({ frame, cells, actions, edit, finish, resize, movable, onDrag, onNudge }: {
  frame: HTMLElement; cells: HTMLTableCellElement[]; actions: Action[];
  edit: CellEditor | null; finish: (value?: string, tab?: boolean, save?: boolean) => void;
  resize: boolean; movable: boolean;
  onDrag: (event: PointerEvent, handle: Handle) => void;
  onNudge: (dx: number, dy: number, handle: Handle) => void;
}) {
  const layer = useRef<HTMLDivElement>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const closing = useRef(false);
  useLayoutEffect(() => {
    const root = layer.current!, canvas = root.parentElement!;
    const bar = toolbar.current;
    const position = () => {
      if (!frame.isConnected || root.classList.contains('ve-gesturing')) return;
      const rect = frame.getBoundingClientRect(), view = canvas.getBoundingClientRect();
      const x = canvas.scrollLeft - view.left, y = canvas.scrollTop - view.top;
      Object.assign(root.style, { left: rect.left + x + 'px', top: rect.top + y + 'px',
        width: rect.width + 'px', height: rect.height + 'px' });
      const selected = cells.filter(cell => cell.isConnected).map(cell => cell.getBoundingClientRect());
      const anchor = selected.length ? {
        left: Math.min(...selected.map(b => b.left)), top: Math.min(...selected.map(b => b.top)),
        right: Math.max(...selected.map(b => b.right)), bottom: Math.max(...selected.map(b => b.bottom)),
      } : rect;
      if (bar) {
        bar.style.maxWidth = Math.max(0, canvas.clientWidth - 12) + 'px';
        const { width, height } = bar.getBoundingClientRect();
        const left = Math.min(view.left + canvas.clientWidth - width - 6, Math.max(view.left + 6, (anchor.left + anchor.right - width) / 2));
        const title = frame.closest('.ve-table-block')?.querySelector<HTMLElement>('.ve-table-caption[data-printed-caption]');
        const caption = (title ?? frame.parentElement?.querySelector<HTMLElement>('.ve-figure-caption'))?.getBoundingClientRect();
        const above = (title && caption ? Math.min(caption.top, rect.top) : rect.top) - height - 14;
        const ceiling = title ? Math.max(view.top, canvas.closest('.visual-editor')?.querySelector('.ve-toolbar-bottom')?.getBoundingClientRect().bottom ?? 0) : view.top;
        const below = Math.max(rect.bottom, caption?.bottom || 0) + 14;
        const top = above >= ceiling + 4 ? above : below + height < view.bottom ? below :
          anchor.top - height - 14 >= view.top ? anchor.top - height - 14 :
          Math.min(view.bottom - height - 4, anchor.bottom + 14);
        bar.style.left = left - rect.left + 'px';
        bar.style.top = top - rect.top + 'px';
        bar.style.visibility = anchor.bottom <= view.top || anchor.top >= view.bottom ||
          anchor.right <= view.left || anchor.left >= view.right ? 'hidden' : 'visible';
      }
      if (input.current && edit) {
        const r = edit.cell.getBoundingClientRect();
        Object.assign(input.current.style, { left: r.left - rect.left + 'px', top: r.top - rect.top + 'px',
          width: r.width + 'px', height: r.height + 'px', textAlign: getComputedStyle(edit.cell).textAlign,
          fontSize: Math.max(10, Math.min(r.height * .92, 14 * rect.width / (frame.offsetWidth || rect.width))) + 'px' });
      }
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(canvas);
    observer.observe(frame);
    if (bar) observer.observe(bar);
    // Capture already includes the canvas's own non-bubbling scroll event.
    window.addEventListener('scroll', position, true);
    window.addEventListener('resize', position);
    return () => {
      observer.disconnect();
      window.removeEventListener('scroll', position, true);
      window.removeEventListener('resize', position);
    };
  });
  useLayoutEffect(() => {
    closing.current = false;
    if (!edit || !input.current) return;
    input.current.focus({ preventScroll: true });
    input.current.setSelectionRange(edit.value.length, edit.value.length);
  }, [edit]);

  useLayoutEffect(() => {
    const bar = toolbar.current;
    if (!bar || 'focusGroup' in HTMLElement.prototype) return;
    const items = Array.from(bar.querySelectorAll('button'));
    const focus = (event?: FocusEvent) => {
      const target = event?.target ?? (items.find(item => item === document.activeElement) || items[0]);
      for (const item of items) item.tabIndex = item === target ? 0 : -1;
    };
    const key = (event: KeyboardEvent) => {
      const current = items.indexOf(event.target as HTMLButtonElement);
      const rtl = getComputedStyle(bar).direction === 'rtl' ? -1 : 1;
      const target = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 :
        event.key === 'ArrowLeft' ? current - rtl : event.key === 'ArrowRight' ? current + rtl : null;
      if (target === null) return;
      event.preventDefault();
      items[(target + items.length) % items.length].focus();
    };
    focus();
    bar.addEventListener('focusin', focus);
    bar.addEventListener('keydown', key);
    return () => { bar.removeEventListener('focusin', focus); bar.removeEventListener('keydown', key); };
  }, [edit, actions.length]);
  const close = (commit: boolean, tab?: boolean, save?: boolean) => {
    if (closing.current) return;
    closing.current = true;
    finish(commit ? input.current?.value : undefined, tab, save);
  };
  return <div ref={layer} className={'ve-object-tools' + (cells.length ? ' ve-grid-tools' : '')}>
    {edit ? <textarea ref={input} className="ve-cell-editor" rows={1} aria-label={t('Edit cell')}
      defaultValue={edit.value} spellCheck={false} onBlur={() => close(true)}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
        const save = (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's';
        if (e.key === 'Enter' && e.shiftKey) return;
        if (save || ['Escape', 'Enter', 'Tab'].includes(e.key)) {
          e.preventDefault();
          e.stopPropagation();
          close(e.key !== 'Escape', e.key === 'Tab' ? e.shiftKey : undefined, save);
        }
      }}/> : <>
      {resize && handles.map(handle => <button key={handle} className="ve-object-handle" data-handle={handle}
        type="button" tabIndex={handle === 'se' ? 0 : -1} aria-label={t('Resize with arrow keys')}
        onPointerDown={e => onDrag(e, handle)}
        onKeyDown={e => {
          if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'].includes(e.key)) return;
          e.preventDefault();
          const step = e.shiftKey ? 10 : 1;
          onNudge(e.key === 'ArrowRight' ? step : e.key === 'ArrowLeft' ? -step : 0,
            e.key === 'ArrowDown' ? step : e.key === 'ArrowUp' ? -step : 0, handle);
        }}/>)}
      <div className="ve-context" role="toolbar" {...{ focusgroup: 'toolbar wrap' }}
        aria-label={movable ? t('Image tools') : t('Table tools')} ref={toolbar}>
        {actions.map(({ label, icon, run, pressed }) => <button type="button" className="ve-tool"
          key={label} aria-label={label} title={label} aria-pressed={pressed} onMouseDown={e => e.preventDefault()} onClick={run}>
          <Icon name={icon} size={16}/>
        </button>)}
      </div>
    </>}
  </div>;
}
