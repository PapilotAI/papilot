import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type KeyboardEvent, type MouseEvent } from 'react';
import type { LibraryCitationLocation, LibraryWork, LibraryWorksPage, LibraryWorksQuery } from '../shared.ts';
import { ActionMenu, type MenuAction } from './action-menu.tsx';
import { menuKey, tagLook, useContextMenu, useTypeAhead, workDrag, type Tag } from './library-controls.tsx';
import { Icon } from './icons.tsx';
import { locale, t, tn } from './i18n.ts';
import { Byline, fold, Highlighted, TypeIcon, workType } from './library-work.tsx';
import type { fileDrop } from './library-import.tsx';
import { readPlace, savePlace } from './places.ts';

export type Sort = { sort: NonNullable<LibraryWorksQuery['sort']>; order: 'asc' | 'desc' };
const date = (time: number | null) => time ? new Date(time).toLocaleDateString(locale()) : '';
const rowHeight = 54;
// Room above the first row and below the last.
const inset = 5;

export type OpenCitation = (place: LibraryCitationLocation, paperId: string) => void;

// One shortcut per printed page within a section, or per source line if
// the preview is unavailable. The detail pane still lists every mention.
function citationLinks(work: LibraryWork, projectId?: string) {
  return work.citedBy.flatMap(paper => {
    if (projectId && paper.id !== projectId) return [];
    const seen = new Set<string>();
    return (paper.locations ?? []).flatMap(place => {
      const { file, line, section, page } = place;
      const source = file + ':' + line;
      const key = JSON.stringify([section, page ?? source]);
      if (seen.has(key)) return [];
      seen.add(key);
      const position = page ? t('p. {page}', { page }) : source;
      const label = [!projectId && paper.name, section, position].filter(Boolean).join(', ');
      return [{ paper, place, position, label }];
    });
  });
}

function CitationLinks({ work, projectId, open, tabIndex }: {
  work: LibraryWork; projectId?: string; open: OpenCitation; tabIndex: number;
}) {
  const links = useMemo(() => citationLinks(work, projectId), [work, projectId]);
  const strip = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(links.length);
  useLayoutEffect(() => {
    const node = strip.current;
    if (!node || links.length < 2) return;
    // Keep links on one line. Measure their natural widths even when they
    // are hidden, so a wider pane can bring them back without a reload.
    const measure = () => {
      const buttons = node.querySelectorAll<HTMLElement>('.work-location');
      // Compare fractional edges. Summing rounded widths can hide a tag
      // even when the strip fits its contents exactly.
      const end = node.getBoundingClientRect().right;
      let count = links.length;
      if (buttons[count - 1].getBoundingClientRect().right > end) {
        const more = node.querySelector<HTMLElement>('.work-more')!;
        const limit = more.getBoundingClientRect().left - 4;
        while (count > 0 && buttons[count - 1].getBoundingClientRect().right > limit) count--;
        // Even the page number can be wider than the space beside a long
        // citation key. Keep all destinations in the menu in that case.
        if (buttons[0].scrollWidth > buttons[0].clientWidth) count = 0;
      }
      setVisible(count);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [links]);
  if (!links.length) return null;
  const count = links.length === 1 ? 1 : Math.min(links.length, visible);
  const rest = links.slice(count);
  return <span ref={strip} className="work-links" data-more={rest.length || undefined}
    onClick={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()} onDragStart={e => e.preventDefault()}>
    {links.map(({ paper, place, position, label }, i) => {
      const previous = links[i - 1];
      const newPaper = previous?.paper.id !== paper.id;
      const section = (newPaper || previous.place.section !== place.section) && place.section;
      const number = section && /^(\d+(?:\.\d+)*)(?:\s|$)/.exec(section)?.[1];
      const action = [place.page ? t('Open PDF') : t('Open source editor'), projectId && paper.name, label].filter(Boolean).join(', ');
      return <button key={i} className="work-location" type="button" tabIndex={tabIndex} data-overflow={i >= count || undefined}
        title={action} aria-label={action} onClick={() => open(place, paper.id)}>
        {!projectId && newPaper && <span className="work-document">{paper.name}</span>}
        {section && <span className="work-section">{number ? '§' + number : section}</span>}
        <span className="work-position">{place.page ? position : <><span className="work-file" dir="rtl"><bdi dir="ltr">{place.file.split('/').pop()}</bdi></span><span>:{place.line}</span></>}</span>
      </button>;
    })}
    {links.length > 1 && <ActionMenu label={t('Show more')} className="work-more" tabIndex={tabIndex}
      actions={rest.map(({ label, place, paper }) => ({ label, select: () => open(place, paper.id) }))}>+{rest.length}</ActionMenu>}
  </span>;
}

export function SortMenu({ sort, order, onSort }: Sort & { onSort: (sort: Sort) => void }) {
  const fields: Record<Sort['sort'], string> = { title: t('Title'), creator: t('Creator'), year: t('Year'), venue: t('Venue'), type: t('Type'),
    createdAt: t('Date added'), updatedAt: t('Date modified'), lastRead: t('Last read') };
  // Dates start with the newest, names with A.
  const first = (key: Sort['sort']) => ['year', 'createdAt', 'updatedAt', 'lastRead'].includes(key) ? 'desc' : 'asc';
  const label = t('Sort by {field}', { field: fields[sort] });
  return <ActionMenu label={label} align="start" className="button ghost compact library-sort" actions={[
    ...(Object.keys(fields) as Sort['sort'][]).map(key => ({ id: key, label: fields[key], checked: key === sort, select: () => { if (key !== sort) onSort({ sort: key, order: first(key) }); } })),
    ...([['asc', t('Ascending')], ['desc', t('Descending')]] as const).map(([key, label], i) => ({ id: key, label, divider: !i, checked: key === order, select: () => { if (key !== order) onSort({ sort, order: key }); } })),
  ]}><Icon name="sort" size={16}/><span>{label}</span><Icon name={order === 'asc' ? 'arrowUp' : 'arrowDown'} size={12}/></ActionMenu>;
}

/** Its tags, notes and PDF. The value it is sorted by goes below when the row does not say it already. */
function Marks({ work, colors, sort, projectId, tally }: { tally?: ReactNode; work: LibraryWork; colors: Tag[]; sort?: Sort['sort']; projectId?: string }) {
  const tags: { name: string; color?: string | null }[] = colors.filter(tag => work.tags.includes(tag.name));
  for (const name of work.tags) if (!tags.some(tag => tag.name === name)) tags.push({ name });
  const rest = tags.slice(3).map(tag => tag.name);
  const value = sort === 'createdAt' || sort === 'updatedAt' || sort === 'lastRead' ? date(work[sort]) : sort === 'type' ? workType(work) : '';
  const keys = projectId && work.citedBy.find(p => p.id === projectId)?.keys.join(', ');
  return <span className="work-side">
    <span className="work-marks">
      {tags.slice(0, 3).map(({ name, color }) => <span key={name} {...tagLook(color)} title={name}><span>{name}</span></span>)}
      {!!rest.length && <span {...tagLook()} title={rest.join(', ')}>+{rest.length}</span>}
      {tally}
      {!!work.notes && <span className="work-note-count"><Icon name="notes" size={14}/><span aria-hidden="true">{work.notes}</span>
        <span className="sr-only">{tn(work.notes, '{n} note', '{n} notes')}</span></span>}
      <span className="work-pdf">{work.pdf && <><Icon name="pdf" size={16}/><span className="sr-only">PDF</span></>}</span>
    </span>
    <span className="work-reference">
      {value && <span>{value}</span>}{value && projectId && ' '}
      {projectId && (keys ? <code title={t('Bibliography')}>{keys}</code> : <span>{t('Collected')}</span>)}
    </span>
    {sort !== 'type' && <span className="sr-only">{workType(work)}</span>}
  </span>;
}

export function WorkList({ page, sort, projectId, references, openCitation, retaining, selected, select, choices, colors, toggleTag, query, read, more, loading, place,
  compact, checking, visible, reveal, onRevealed }: {
  openCitation?: OpenCitation;
  references?: { tally: (id: string) => ReactNode; drop: (work: LibraryWork) => ReturnType<typeof fileDrop> | undefined };
  page: LibraryWorksPage; sort?: Sort['sort']; projectId?: string; retaining?: 'sort' | 'tags';
  selected: Set<string>; select: (works: LibraryWork[], open?: boolean) => void; choices: (works: LibraryWork[]) => MenuAction[];
  colors: Tag[]; toggleTag: (name: string) => void; query: string; read: (work: LibraryWork) => void;
  more: (all?: boolean) => void; loading: boolean; place: string; compact: boolean; checking: boolean; visible: boolean; reveal?: string; onRevealed: () => void;
}) {
  const { works, nextCursor, total } = page;
  const [focus, setFocus] = useState(() => retaining ? selected.values().next().value ?? '' : '');
  const [height, setHeight] = useState(innerHeight), [top, setTop] = useState(() => readPlace<number>(place) ?? 0);
  const box = useRef<HTMLDivElement>(null), anchor = useRef(focus), origin = useRef<{ id: string; offset: number }>(null);
  const pending = useRef<{ key: string; shift: boolean; prefix?: string }>(null);
  const focusAfterRender = useRef('');
  const menu = useContextMenu(t('More work actions')), ahead = useTypeAhead();
  const start = Math.max(0, Math.min(works.length - 1, Math.floor(top / rowHeight)) - 5);
  const end = Math.min(works.length, start + Math.ceil(height / rowHeight) + 11);
  const current = works.findIndex(w => w.id === focus);
  const tab = current >= start && current < end ? current : Math.min(works.length - 1, Math.floor(top / rowHeight));
  const selectedWorks = works.filter(w => selected.has(w.id));
  useLayoutEffect(() => {
    const panel = box.current!;
    const observer = new ResizeObserver(() => { if (panel.clientHeight) setHeight(panel.clientHeight); });
    observer.observe(panel);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (!visible) return;
    const panel = box.current!, saved = origin.current, index = saved ? works.findIndex(w => w.id === saved.id) : -1;
    const offset = retaining && current >= 0 ? current * rowHeight - panel.clientHeight / 2
      : index >= 0 ? index * rowHeight + saved!.offset : top;
    if (offset >= works.length * rowHeight && nextCursor) { more(true); return; }
    panel.scrollTop = offset;
    setTop(panel.scrollTop);
    if (retaining && current >= 0 && document.activeElement === document.body) focusRow(focus);
  }, [works, visible]);
  useLayoutEffect(() => {
    if (!visible || !reveal) return;
    const index = works.findIndex(w => w.id === reveal);
    if (index < 0 && nextCursor) { more(true); return; }
    if (index >= 0) {
      const panel = box.current!, y = index * rowHeight;
      if (y < panel.scrollTop || y + rowHeight + inset > panel.scrollTop + panel.clientHeight)
        panel.scrollTop = y - panel.clientHeight / 2;
      anchor.current = reveal;
      setTop(panel.scrollTop); focusRow(reveal);
    }
    onRevealed();
  }, [visible, reveal, works, loading]);
  // A frame can run before React mounts the destination of a long jump.
  // Focus the row by identity once its virtual window has committed.
  function focusRow(id: string) {
    focusAfterRender.current = id;
    setFocus(id);
  }
  useLayoutEffect(() => {
    if (!focusAfterRender.current || focusAfterRender.current !== focus) return;
    focusAfterRender.current = '';
    if (visible) box.current?.querySelector<HTMLElement>('[data-index="' + current + '"]')?.focus({ preventScroll: true });
  });
  function move(index: number, shift = false, toggle = false, open = false) {
    const work = works[index];
    if (!work) return;
    pending.current = null;
    const previous = works.findIndex(w => w.id === anchor.current);
    if (shift && previous >= 0) {
      select(works.slice(Math.min(previous, index), Math.max(previous, index) + 1));
    } else {
      anchor.current = work.id;
      select(toggle ? selected.has(work.id) ? selectedWorks.filter(w => w !== work) : [...selectedWorks, work] : [work], open);
    }
    if (open && compact) return;
    focusRow(work.id);
    const panel = box.current!, y = index * rowHeight;
    if (y < panel.scrollTop) panel.scrollTop = y;
    else if (y + rowHeight + inset > panel.scrollTop + panel.clientHeight)
      panel.scrollTop = y + rowHeight + inset - panel.clientHeight;
    setTop(panel.scrollTop);
  }
  function run(key: string, shift: boolean, prefix = '') {
    const match = (work: LibraryWork) => fold(work.title).startsWith(prefix);
    const next = prefix ? works.findIndex((w, i) => i > current && match(w)) : -1;
    if (nextCursor && next === -1) {
      pending.current = { key, shift, prefix }; more(true); return;
    }
    if (key === 'End') move(works.length - 1, shift);
    else if (key === 'all') select(works);
    else if (prefix) move(next === -1 ? works.findIndex(match) : next);
  }
  useEffect(() => {
    if (!loading && pending.current) {
      const { key, shift, prefix } = pending.current;
      pending.current = null;
      run(key, shift, prefix);
    }
  }, [loading, page]);
  function selectTarget(work: LibraryWork) {
    if (selected.has(work.id)) return selectedWorks;
    const group = work.duplicates ? works.filter(w => w.duplicates === work.duplicates) : [work];
    anchor.current = work.id;
    select(group);
    return group;
  }
  const context = (e: KeyboardEvent<HTMLElement> | MouseEvent<HTMLElement>, work: LibraryWork) => {
    menu.open(e, choices(selectTarget(work)));
  };
  const activate = (work: LibraryWork) => {
    if (work.pdf && !work.trashedAt) read(work);
    else select([work], true);
  };
  function keyDown(e: KeyboardEvent<HTMLElement>, work: LibraryWork, i: number) {
    if (e.target !== e.currentTarget || e.nativeEvent.isComposing || e.keyCode === 229) return;
    const { key, shiftKey: shift } = e;
    const ctrl = e.ctrlKey || e.metaKey;
    // A late cursor must not steal focus back after a different keystroke.
    pending.current = null;
    if (menuKey(e)) return context(e, work);
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      const n = i + (key === 'ArrowDown' ? 1 : -1);
      if (n === works.length) more();
      else move(n, shift);
    } else if (compact) return;
    else if (key === 'Home') move(0, shift);
    else if (key === 'End') run(key, shift);
    else if (key === 'Enter') activate(work);
    else if (key === ' ') move(i, shift, ctrl, true);
    else if (ctrl && key.toLowerCase() === 'a') run('all', false);
    else if (key === 'Escape') select([]);
    else if (key === 'Delete') choices(selectedWorks).find(item => item.id === 'delete')?.select?.();
    else if (!ctrl && !e.altKey && key.length === 1) {
      const tag = colors.find(tag => tag.position === Number(key));
      if (tag && selected.size) toggleTag(tag.name);
      else run(key, false, ahead(key));
    } else return;
    e.preventDefault(); e.stopPropagation();
  }
  const indices = Array.from({ length: end - start }, (_, n) => start + n);
  // Retain the focused row when scrolling it out of the virtual window.
  if (current >= 0 && current < start) indices.unshift(current);
  if (current >= end) indices.push(current);
  const painted = indices.map(index => {
    const work = works[index], { id } = work;
    const active = selected.has(id), roving = index === tab ? 0 : -1;
    const controls = { ...references?.drop(work), 'data-index': index, tabIndex: roving, onFocus: () => setFocus(id), onBlur: () => { pending.current = null; },
      onKeyDown: (e: KeyboardEvent<HTMLElement>) => keyDown(e, work, index) };
    const style = { top: index * rowHeight + inset, height: rowHeight - 2 };
    const content = <>
      <TypeIcon work={work}/>
      <span className="library-row-text">
        <span className="library-row-title" title={work.title}><Highlighted text={work.title} query={query}/></span>
        <span className="work-info">
          <Byline work={work} query={query}/>
          {openCitation && !checking && <CitationLinks work={work} projectId={projectId} open={openCitation} tabIndex={roving}/>}
        </span>
      </span>
      <Marks tally={references?.tally(id)} work={work} colors={colors} sort={sort} projectId={projectId}/>
    </>;
    if (compact)
      return <div key={id} role="listitem" className="library-item" data-selected={active} aria-posinset={index + 1} aria-setsize={total} style={style}>
        {checking ? <label className="library-row"><input {...controls} type="checkbox" checked={active} onChange={() => move(index, false, true)}/>{content}</label>
          : <div className="library-row">
            <button type="button" {...controls} className="work-open" aria-label={work.title} aria-current={active || undefined} onClick={() => move(index, false, false, true)}/>
            {content}
          </div>}
      </div>;
    return <div key={id} {...controls} role="row" className="library-item" style={style} aria-rowindex={index + 1} aria-selected={active} draggable={!work.trashedAt}
      onDragStart={e => {
        const group = selectTarget(work);
        e.dataTransfer.setData(workDrag, group.map(w => w.id).join('\n')); e.dataTransfer.effectAllowed = 'copy';
      }}
      onClick={e => move(index, e.shiftKey, e.ctrlKey || e.metaKey, !e.shiftKey && !e.ctrlKey && !e.metaKey)}
      onDoubleClick={() => activate(work)} onContextMenu={e => context(e, work)}>
      <div role="gridcell" className="library-row">{content}</div>
    </div>;
  });
  return <>
    <div ref={box} className="library-list-scroll" onClick={e => {
      if (!compact && (e.target === e.currentTarget || e.target === e.currentTarget.firstElementChild)) select([]);
    }} onScroll={e => {
      const panel = e.currentTarget;
      if (!panel.clientHeight) return;
      const work = works[Math.floor(panel.scrollTop / rowHeight)];
      origin.current = work ? { id: work.id, offset: panel.scrollTop % rowHeight } : null;
      savePlace(place, panel.scrollTop); setTop(panel.scrollTop);
      if (panel.scrollHeight - panel.scrollTop - panel.clientHeight < 5 * rowHeight) more();
    }}>
      <div className="library-list works-window" role={compact ? 'list' : 'grid'} style={{ height: works.length * rowHeight + 2 * inset - 2 }} {...!compact && { 'aria-rowcount': total, 'aria-multiselectable': true, 'aria-label': t('Works') }}>{painted}</div>
      {nextCursor && <button type="button" className="button ghost compact" disabled={loading} onClick={() => more()}>{t('Show more')}</button>}
    </div>
    {menu.popup}
  </>;
}
