import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ActionMenu, type MenuAction } from './action-menu.tsx';
import { Icon } from './icons.tsx';
import { t } from './i18n.ts';
import { menuKey, useContextMenu } from './library-controls.tsx';
import type { WorkDestination } from './library-dialogs.tsx';
import type { LibraryReaderProps } from './library-reader.tsx';
import { readPlace, savePlace } from './places.ts';

type Tab = { workId: string; hash: string; title: string };
export type Reading = Tab & Pick<LibraryReaderProps, 'passage' | 'noteId' | 'startSticky' | 'showNotes'>;
interface Session { tabs: Tab[]; active: string }

// Only identities and titles belong to the session. A request to reveal a
// passage, select a note or start a sticky note is for this visit alone.
function initial(key?: string, destination?: WorkDestination) {
  const session = key && readPlace<Session>(key);
  const tabs = session ? session.tabs : [];
  const reading: Reading | undefined = !destination && session ? tabs.find(tab => tab.workId === session.active) : undefined;
  return { tabs, reading };
}
function withTab(tabs: Tab[], { workId, title, hash }: Tab) {
  const next = { workId, title, hash };
  return tabs.some(tab => tab.workId === workId) ? tabs.map(tab => tab.workId === workId ? next : tab) : [...tabs, next];
}

// Retain the current PDF and the last two for quick comparisons. Ten
// mounted readers held ~62 MiB of page canvases at 1x in the tab fixture.
const mountedLimit = 3;
export function useReaderTabs(key: string | undefined, destination: WorkDestination | undefined, guard: LibraryReaderProps['navigationGuard']) {
  const [{ tabs, reading }, set] = useState(() => initial(key, destination));
  const id = useId(), active = reading?.workId ?? '';
  const [recent, setRecent] = useState(() => active ? [active] : []);
  useLayoutEffect(() => {
    if (key) savePlace(key, { tabs, active });
  }, [key, tabs, active]);
  function select(target?: Reading, remaining = tabs) {
    if (key && active && target?.workId !== active && guard?.current && !guard.current(true)) return false;
    const keep = target ? [target.workId, ...recent.filter(other => other !== target.workId)] : recent;
    setRecent(keep.filter(id => remaining.some(tab => tab.workId === id)).slice(0, mountedLimit));
    set({ reading: target, tabs: remaining });
    return true;
  }
  function close(tab: Tab, mode: 'one' | 'others' | 'all' = 'one') {
    const remaining = mode === 'all' ? [] : mode === 'others' ? [tab] : tabs.filter(t => t !== tab);
    const neighbor = remaining[Math.min(tabs.indexOf(tab), remaining.length - 1)];
    const next = reading && remaining.some(t => t.workId === active) ? reading : mode === 'others' ? tab : reading && neighbor;
    return select(next, remaining);
  }
  function reorder(tab: Tab, index: number) {
    const next = tabs.filter(other => other !== tab);
    next.splice(index, 0, tab);
    set({ tabs: next, reading });
  }
  function rename(workId: string, title: string) {
    set(state => ({
      reading: state.reading?.workId === workId ? { ...state.reading, title } : state.reading,
      tabs: state.tabs.map(tab => tab.workId === workId ? { ...tab, title } : tab),
    }));
  }
  const mounted = key ? tabs.filter(tab => recent.includes(tab.workId)) : reading ? [reading] : [];
  return { id, tabs, active, reading, mounted, rename, select, close, reorder, open: (target: Reading) => select(target, key ? withTab(tabs, target) : tabs) };
}

export function LibraryTabs({ session, navigation, narrow, show }: {
  session: ReturnType<typeof useReaderTabs>; navigation: ReactNode; narrow: boolean; show: (id: string) => void;
}) {
  const { id, tabs, active, select, close, reorder } = session;
  const context = useContextMenu(t('Tab actions')), strip = useRef<HTMLDivElement>(null);
  const drag = useRef<Tab | null>(null);
  const current = tabs.find(tab => tab.workId === active);
  const entries = [undefined, ...tabs];
  const focus = (index: number) => requestAnimationFrame(() => strip.current?.querySelectorAll<HTMLElement>('[role=tab]')[index]?.focus());
  const choose = (tab?: Tab) => {
    if (active === (tab?.workId ?? '') || select(tab)) focus(entries.indexOf(tab));
  };
  function remove(tab: Tab, mode?: 'all' | 'others') {
    if (close(tab, mode)) requestAnimationFrame(() => strip.current?.querySelector<HTMLElement>('[aria-selected=true]')?.focus());
  }
  useLayoutEffect(() => {
    const selected = strip.current?.querySelector<HTMLElement>('[aria-selected=true]');
    if (active && (document.activeElement === document.body || document.activeElement?.closest('[hidden]'))) selected?.focus({ preventScroll: true });
    // Reveal both the title and its sibling close button.
    selected?.parentElement?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [active, tabs]);
  useEffect(() => {
    if (!window.papilotDesktop) return;
    function closeTab(event: Event) {
      if (event.defaultPrevented) return;
      event.preventDefault();
      if (current && !document.querySelector('dialog:modal')) remove(current);
    }
    function key(event: KeyboardEvent) {
      if (event.defaultPrevented || event.altKey || event.isComposing || document.querySelector('dialog:modal')) return;
      const index = entries.indexOf(current);
      if (event.ctrlKey && event.key === 'Tab') {
        event.preventDefault();
        choose(entries[(index + (event.shiftKey ? -1 : 1) + entries.length) % entries.length]);
      } else if ((event.ctrlKey || event.metaKey) && !event.shiftKey && /^[1-9]$/.test(event.key)) {
        const number = event.key === '9' ? tabs.length : Number(event.key) - 1;
        if (number <= tabs.length) { event.preventDefault(); choose(entries[number]); }
      }
    }
    window.addEventListener('papilot:close-tab', closeTab);
    window.addEventListener('keydown', key);
    return () => { window.removeEventListener('papilot:close-tab', closeTab); window.removeEventListener('keydown', key); };
  });
  function actions(tab: Tab): MenuAction[] {
    return [
      { label: t('Close tab'), select: () => remove(tab) },
      { label: t('Close other tabs'), disabled: tabs.length < 2, select: () => remove(tab, 'others') },
      { label: t('Close all tabs'), select: () => remove(tab, 'all') },
      { label: t('Show in Library'), icon: 'library', select: () => { if (select()) show(tab.workId); } },
    ];
  }
  const tabFor = (tab: Tab | undefined, index: number) => {
    const name = tab?.title ?? t('My Library'), key = tab?.workId ?? '', selected = key === active;
    return <span key={key} className={'panel-tab' + (tab ? '' : ' library-home')} role="presentation" data-selected={selected || undefined} draggable={!!tab}
      onAuxClick={event => { if (tab && event.button === 1) { event.preventDefault(); remove(tab); } }}
      onDragStart={e => { if (tab) { drag.current = tab; e.dataTransfer.setData('text/plain', name); e.dataTransfer.effectAllowed = 'move'; } }}
      onDragOver={e => { if (tab && drag.current) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; } }}
      onDrop={e => { if (tab && drag.current) { e.preventDefault(); reorder(drag.current, index - 1); focus(index); } }}
      onDragEnd={() => { drag.current = null; }}>
      <button type="button" role="tab" id={id + key} title={name} aria-selected={selected} tabIndex={selected ? 0 : -1}
        aria-controls={selected ? id + 'panel-' + key : undefined}
        onClick={() => tab ? choose(tab) : select()} onContextMenu={e => { if (tab) context.open(e, actions(tab)); }}
        onKeyDown={e => {
          if (tab && menuKey(e)) return context.open(e, actions(tab));
          if (tab && e.key === 'Delete') { e.preventDefault(); remove(tab); return; }
          const step = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
          if (!step && e.key !== 'Home' && e.key !== 'End') return;
          e.preventDefault();
          const next = step ? (index + step + entries.length) % entries.length : e.key === 'Home' ? 0 : tabs.length;
          if (tab && e.shiftKey && next) { reorder(tab, next - 1); focus(next); }
          else choose(entries[next]);
        }}>
        <Icon name={tab ? 'pdf' : 'library'} size={14}/><span className="tab-label">{name}</span>
      </button>
      {tab && <button type="button" className="panel-tab-close" tabIndex={-1} aria-label={t('Close {title}', { title: name })} title={t('Close tab')} onClick={() => remove(tab)}><Icon name="close" size={12}/></button>}
    </span>;
  };
  return <div className="library-tabs panel-strip">
    {navigation}
    {narrow ? <>
      <button type="button" className="library-home-tab" onClick={() => select()} aria-pressed={!active}>{t('My Library')}</button>
      <span className="cell-value">{current?.title}</span>
      <ActionMenu label={t('Open PDFs')} actions={[
        ...tabs.map(tab => ({ id: tab.workId, label: tab.title, checked: tab === current, select: () => choose(tab) })),
        ...(current ? actions(current) : []),
      ]}><Icon name="chevronDown" size={16}/></ActionMenu>
    </> : <div ref={strip} className="panel-tabs" role="tablist" aria-label={t('Library')}>
      {tabFor(undefined, 0)}
      {/* A strip that scrolls would take the middle button for panning before it can close a tab. */}
      <div className="panel-tabs-scroll" role="none" onMouseDown={event => { if (event.button === 1) event.preventDefault(); }} onWheel={event => { if (!event.deltaX && event.deltaY) event.currentTarget.scrollLeft += event.deltaY; }}>
        {tabs.map((tab, i) => tabFor(tab, i + 1))}
      </div>
    </div>}
    {context.popup}
  </div>;
}
