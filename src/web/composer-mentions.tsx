import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Skill, SourceCompletionContext } from '../shared.ts';
import type { ConversationApi } from './conversation.tsx';
import { t } from './i18n.ts';
import { Icon } from './icons.tsx';
import { viewOf } from './owner-window.ts';
import { skillDescription, skillIcon, skillName } from './skills.tsx';

export type DismissedTrigger = { value: string; start: number };

export function composerTrigger(text: string, caret: number, dismissed?: DismissedTrigger | null) {
  if (caret < 0 || caret > text.length) return null;
  const match = /(?:^|[\s(…，。；：！？、（）【】「」『』《》“”‘’])(@[\p{L}\p{M}\p{N}_§.:/+-]*|\/[\p{L}\p{M}\p{N}_-]*)$/u.exec(text.slice(0, caret));
  if (!match) return null;
  const token = match[1], start = caret - token.length;
  if (dismissed?.value === text && dismissed.start === start) return null;
  return { paper: token.startsWith('@'), query: token.slice(1).toLowerCase(), start, end: caret };
}

const TOKEN_CONTINUE = /[\p{L}\p{M}\p{N}_§.:/+-]/u;
const SKILL_CONTINUE = /[\p{L}\p{M}\p{N}_-]/u;
const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

// Only an entire candidate suffix belongs to the trigger. A shared prefix
// of the next word (including CJK prose) is never enough to replace it.
export function completionEnd(text: string, { paper, query, end }: NonNullable<ReturnType<typeof composerTrigger>>, candidate: string) {
  const value = candidate.toLowerCase();
  if (!query || !value.startsWith(query)) return end;
  const remainder = value.slice(query.length), next = end + remainder.length;
  if (text.slice(end, next).toLowerCase() !== remainder) return end;
  const boundary = text.codePointAt(next);
  if (boundary === undefined) return next;
  const char = String.fromCodePoint(boundary);
  return !(paper ? TOKEN_CONTINUE : SKILL_CONTINUE).test(char) || CJK_CHAR.test(char) || char === '.' ? next : end;
}

export type Mention = { token: string; detail: string };
export function paperObjects(context: SourceCompletionContext): Mention[] {
  return [
    ...context.labels.map(({ label, file, line }) => ({ token: label, detail: line ? file + ':' + line : file })),
    ...(context.headings ?? []).map(({ title, number, file, line }) => ({
      token: number ? '§' + number : file + ':' + line, detail: title + ' · ' + file + ':' + line,
    })),
    ...context.bibliography.map(({ key, title, author, year }) => ({
      token: 'cite:' + key, detail: [title, author, year].filter(Boolean).join(' · '),
    })),
    ...(context.files ?? []).map(token => ({ token, detail: '' })),
  ];
}

function score(text: string, query: string) {
  const value = text.toLowerCase();
  if (value === query) return 0;
  if (value.startsWith(query)) return 1;
  if (value.includes(query)) return 2;
  let at = 0;
  for (const char of query) {
    at = value.indexOf(char, at);
    if (at < 0) return Infinity;
    at += char.length;
  }
  return 4;
}

export function rankMentions(items: Mention[], query: string) {
  if (!query) return items;
  // Scores are small integers. Preserve source order within each rank
  // without sorting thousands of bibliography entries on every keystroke.
  const buckets: Mention[][] = [];
  for (const item of items) {
    const rank = Math.min(score(item.token, query), score(item.detail, query) + 1);
    if (Number.isFinite(rank)) (buckets[rank] ??= []).push(item);
  }
  return buckets.flat();
}

// One request per opening, never per keystroke. Cache only in this composer.
export function usePaperObjects(api: ConversationApi, route: string | null) {
  const [result, setResult] = useState<{ route: string; items: Mention[] | null; at: number }>();
  useEffect(() => {
    if (!route || (result?.route === route && result.items && Date.now() - result.at < 15000)) return;
    const controller = new AbortController();
    const done = (items: Mention[] | null) => {
      if (!controller.signal.aborted) setResult({ route, items, at: Date.now() });
    };
    void api<SourceCompletionContext>(route, undefined, controller.signal).then(data => done(paperObjects(data))).catch(() => done(null));
    return () => controller.abort();
  }, [route, api]);
  return result?.route === route ? result.items : undefined;
}

export function completionEdit(text: string, trigger: NonNullable<ReturnType<typeof composerTrigger>>, candidate: string) {
  const end = completionEnd(text, trigger, candidate);
  const after = text.slice(end);
  const separate = after ? /^[\p{L}\p{N}]/u.test(after) : end === trigger.end;
  const insert = trigger.paper ? '@' + candidate + (separate ? ' ' : '') : '';
  return { start: trigger.start, end, insert };
}

// Native editing keeps a completion in the textarea's undo stack.
export function replaceTrigger(area: HTMLTextAreaElement, trigger: NonNullable<ReturnType<typeof composerTrigger>>, choice: Choice) {
  const { start, end, insert } = completionEdit(area.value, trigger, 'token' in choice ? choice.token : choice.id);
  area.focus({ preventScroll: true });
  area.setSelectionRange(start, end);
  if (area.ownerDocument.execCommand?.(insert ? 'insertText' : 'delete', false, insert)) return;
  area.setRangeText(insert, start, end, 'end');
  return area.value;
}

type Choice = Skill | Mention;

function revealActiveOption(menu: HTMLElement) {
  const option = menu.querySelector<HTMLElement>('[aria-selected=true]');
  if (!option) return;
  const rect = option.getBoundingClientRect();
  const top = menu.getBoundingClientRect().top + menu.clientTop;
  const bottom = top + menu.clientHeight;
  if (rect.top < top) menu.scrollTop += rect.top - top - 6;
  else if (rect.bottom > bottom) menu.scrollTop += rect.bottom - bottom + 6;
}

const menuHeight = 300;
export function CompletionMenu({ id, paper, matches, active, onPick, onActive, empty }: {
  id: string; paper: boolean; matches: Choice[]; active: number; onPick: (item: Choice) => void; onActive: (index: number) => void; empty: string;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const [first, setFirst] = useState(0);
  // A 300px menu fits seven rows. Keep two screens of overscan in either
  // direction, plus the active descendant even when scrolling by touch.
  const row = 46, screen = Math.ceil(menuHeight / row), windowed = paper && matches.length > 5 * screen;
  const start = windowed ? Math.max(0, Math.min(first, matches.length - screen) - 2 * screen) : 0;
  const end = windowed ? Math.min(matches.length, start + 5 * screen) : matches.length;
  const indices = Array.from({ length: end - start }, (_, offset) => start + offset);
  if (active >= 0 && active < start) indices.unshift(active);
  if (active >= end) indices.push(active);
  useLayoutEffect(() => {
    const node = menu.current!, form = node.closest('form')!, view = viewOf(node);
    // The on-screen keyboard can shrink the visual viewport without a layout resize.
    const clips: HTMLElement[] = [];
    for (let parent = form.parentElement; parent; parent = parent.parentElement) {
      if (view.getComputedStyle(parent).overflowY !== 'visible') clips.push(parent);
    }
    const position = () => {
      const box = form.getBoundingClientRect(), viewport = view.visualViewport;
      let top = viewport?.offsetTop ?? 0, bottom = top + (viewport?.height ?? view.innerHeight);
      for (const parent of clips) {
        const edge = parent.getBoundingClientRect().top + parent.clientTop;
        top = Math.max(top, edge);
        bottom = Math.min(bottom, edge + parent.clientHeight);
      }
      // Position relative to the form's padding box, even when the form
      // itself is partly scrolled out of the visible area.
      const flip = bottom - box.bottom > box.top - top;
      const origin = box.top + form.clientTop;
      // If neither side fits one row plus padding and borders, overlap
      // the composer just enough to show one option inside the clip.
      const minimum = Math.min(row + 14, Math.max(0, bottom - top));
      const edge = flip ? Math.max(top, Math.min(box.bottom + 6, bottom - minimum))
        : Math.min(bottom, Math.max(box.top - 6, top + minimum));
      const available = flip ? bottom - edge : edge - top;
      const height = Math.max(0, Math.floor(Math.min(menuHeight, available)));
      // Border-box sizing cannot shrink below the menu's padding and borders.
      node.style.paddingBlock = height < row + 14 ? '0' : '';
      node.style.borderBlockWidth = height < 2 ? '0' : '';
      node.style.maxHeight = height + 'px';
      node.style.top = flip ? Math.min(edge, bottom) - origin + 'px' : 'auto';
      node.style.bottom = flip ? 'auto' : origin + form.clientHeight - Math.max(edge, top) + 'px';
    };
    position();
    // A smaller scrollport can hide the current selection without changing it.
    const menuObserver = new ResizeObserver(() => revealActiveOption(node));
    menuObserver.observe(node);
    const observer = new ResizeObserver(position);
    observer.observe(form);
    for (const parent of clips) {
      observer.observe(parent);
      parent.addEventListener('scroll', position);
    }
    view.addEventListener('resize', position);
    view.visualViewport?.addEventListener('resize', position);
    view.visualViewport?.addEventListener('scroll', position);
    return () => {
      menuObserver.disconnect();
      observer.disconnect();
      for (const parent of clips) parent.removeEventListener('scroll', position);
      view.removeEventListener('resize', position);
      view.visualViewport?.removeEventListener('resize', position);
      view.visualViewport?.removeEventListener('scroll', position);
    };
  }, []);
  useLayoutEffect(() => revealActiveOption(menu.current!), [active, matches]);
  return <div ref={menu} className="skill-menu" role="listbox" id={id} aria-label={paper ? t('Paper') : t('Skills')}
    onScroll={windowed ? event => setFirst(Math.floor(event.currentTarget.scrollTop / row)) : undefined}
    onMouseDown={event => event.preventDefault()} onClick={event => event.stopPropagation()}>
    {matches.length ? <div style={windowed ? { position: 'relative', height: matches.length * row } : undefined}>
      {indices.map(index => {
        const item = matches[index];
        return <div key={index} role="option" id={id + '-' + index}
          aria-posinset={index + 1} aria-setsize={matches.length}
          style={windowed ? { position: 'absolute', top: index * row, insetInline: 0, height: row } : undefined}
          title={'token' in item ? item.detail || item.token : skillDescription(item)} aria-selected={index === active}
          className={'skill-option' + (index === active ? ' active' : '')}
          onClick={() => onPick(item)} onPointerMove={() => onActive(index)}>
          {'token' in item ? <span className="paper-option"><strong>@{item.token}</strong>{item.detail && <small>{item.detail}</small>}</span> : <>
            <span className="skill-name" data-skill-icon={skillIcon(item)}><Icon name={skillIcon(item)} size={14}/>{skillName(item)}</span>
            {item.source !== 'builtin' && <span className="skill-source">{item.source === 'paper' ? t('This document') : t('Yours')}</span>}
          </>}
        </div>;
      })}
    </div> : <p className="skill-empty">{empty}</p>}
  </div>;
}
