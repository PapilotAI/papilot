import { useRef, useState, useSyncExternalStore, type CSSProperties, type SetStateAction, type KeyboardEvent, type MouseEvent } from 'react';
import type { LibraryCollection, LibraryPlace, LibraryTagAdded, LibraryTags } from '../shared.ts';
import { ActionMenu, type MenuAction } from './action-menu.tsx';
import { getActiveEnvironmentId } from './api.ts';
import { t, tn } from './i18n.ts';
import { readPlace, savePlace } from './places.ts';
import type { LibraryRequest } from './library-reader.tsx';
import { fold } from './library-work.tsx';

export type Location = { projectId?: string; collectionId?: string; place?: LibraryPlace };
export type Tag = LibraryTags['tags'][number];
export const workDrag = 'application/x-papilot-works';
/** A tag looks the same wherever it is shown. A color only tints it. */
export const tagLook = (color?: string | null) => ({ className: 'work-tag', 'data-color': !!color || undefined, style: color ? { '--tag-color': color } as CSSProperties : undefined });

// The table and mounted readers share pane preferences, including section folds.
const changes = new EventTarget();
export function usePreference<T>(name: string, initial: T) {
  const key = 'library:' + getActiveEnvironmentId() + ':' + name, fallback = useRef(initial);
  const read = () => readPlace<T>(key) ?? fallback.current;
  const value = useSyncExternalStore(update => {
    changes.addEventListener(key, update);
    return () => changes.removeEventListener(key, update);
  }, read);
  function setValue(action: SetStateAction<T>) {
    const old = read(), next = typeof action === 'function' ? (action as (v: T) => T)(old) : action;
    if (old === next) return;
    savePlace(key, next);
    changes.dispatchEvent(new Event(key));
  }
  return [value, setValue] as const;
}

export function useContextMenu(label: string) {
  const [menu, setMenu] = useState<{ actions: MenuAction[]; context: { target: HTMLElement; x: number; y: number; dismiss: () => void } }>();
  function open(e: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>, actions: MenuAction[]) {
    if (!actions.length) return;
    e.preventDefault(); e.stopPropagation();
    const target = e.currentTarget, rect = target.getBoundingClientRect();
    const pointer = 'clientX' in e && (e.clientX || e.clientY);
    target.focus({ preventScroll: true });
    setMenu({ actions, context: { target, x: pointer ? e.clientX : rect.left + 20, y: pointer ? e.clientY : rect.bottom,
      dismiss: () => setMenu(undefined) } });
  }
  return { open, popup: menu && <ActionMenu label={label} align="start" {...menu}/> };
}

export const menuKey = (e: KeyboardEvent) => e.key === 'ContextMenu' || e.key === 'F10' && e.shiftKey;

export function useTypeAhead() {
  const previous = useRef({ value: '', time: 0 });
  return (key: string) => {
    const time = performance.now();
    const value = (time - previous.current.time < 800 ? previous.current.value : '') + fold(key);
    previous.current = { value, time };
    return value;
  };
}

export function Divider({ label, size, min, max, resize, reverse = false }: {
  label: string; size: number; min: number; max: number; resize: (value: number) => void; reverse?: boolean;
}) {
  const drag = useRef<{ start: number; size: number; pointer: number }>(null);
  const change = (start: number, delta: number) => resize(Math.max(min, Math.min(max, start + (reverse ? -delta : delta))));
  return <span className="library-divider" role="separator" aria-label={label} tabIndex={0}
    aria-orientation="vertical" aria-valuemin={min} aria-valuemax={max} aria-valuenow={size}
    onPointerDown={e => {
      if (e.button || drag.current) return;
      e.preventDefault(); e.stopPropagation();
      e.currentTarget.setPointerCapture(e.pointerId);
      drag.current = { start: e.clientX, size, pointer: e.pointerId };
    }}
    onPointerMove={e => {
      const d = drag.current;
      if (d?.pointer === e.pointerId) change(d.size, e.clientX - d.start);
    }}
    onLostPointerCapture={() => { drag.current = null; }}
    onKeyDown={e => {
      if (e.key === 'Home') resize(min);
      else if (e.key === 'End') resize(max);
      else if (e.key === 'ArrowLeft') change(size, -10);
      else if (e.key === 'ArrowRight') change(size, 10);
      else return;
      e.preventDefault(); e.stopPropagation();
    }}/>;
}

export function collectionChoices(collections: LibraryCollection[], exclude?: string) {
  const byId = new Map(collections.map(c => [c.id, c]));
  return collections.flatMap(c => {
    const path = [];
    for (let node: LibraryCollection | undefined = c; node; node = byId.get(node.parentId ?? '')) {
      if (node.id === exclude) return [];
      path.unshift(node.name);
    }
    return [{ id: c.id, name: path.join(' / ') }];
  }).sort((a, b) => a.name.localeCompare(b.name));
}

export async function exportWorks(request: LibraryRequest, body: { workIds: string[] } | { collectionId: string; nested: boolean }) {
  const bib = await request<string>('/library/export', { method: 'POST', body });
  if (typeof bib !== 'string') throw new Error(t('Couldn’t export works.'));
  const url = URL.createObjectURL(new Blob([bib], { type: 'text/plain;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url; link.download = 'library.bib'; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function batch(request: LibraryRequest, path: string, body: unknown, refresh: () => void, method: 'POST' | 'DELETE' = 'POST') {
  const result = await request<LibraryTagAdded>(path, { method, body });
  refresh();
  if (result.failed?.length) throw new Error(tn(result.failed.length, 'Couldn’t update {n} work.', 'Couldn’t update {n} works.') + ' ' + result.failed[0].error);
}
