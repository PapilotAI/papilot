import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { LibrarySearchMatch, LibrarySearchPage } from '../shared.ts';
import { pdfWordBreak } from '../library-text.ts';
import { Icon } from './icons.tsx';
import { t, tn } from './i18n.ts';
import type { LibraryRequest } from './library-reader.tsx';
import { Byline, fold, Retry } from './library-work.tsx';

// Keep original spelling and offsets when folding accents and PDF ligatures.
const passageUnits = new RegExp('(' + pdfWordBreak.source + ')|.\\p{M}*', 'gsu');
function Passage({ text, query }: { text: string; query: string }) {
  const words = new Set(fold(query).match(/[\p{L}\p{N}]+/gu));
  if (!words.size) return text;
  const offsets: number[] = [];
  let plain = '';
  for (const match of text.matchAll(passageUnits)) {
    if (match[1]) continue;
    const letters = fold(match[0]);
    plain += letters;
    for (let i = 0; i < letters.length; i++) offsets.push(match.index);
  }
  offsets.push(text.length);
  const pattern = new RegExp([...words].sort((a, b) => b.length - a.length).join('|'), 'gu');
  const parts: ReactNode[] = [];
  let at = 0;
  for (const match of plain.matchAll(pattern)) {
    const start = offsets[match.index];
    if (start < at) continue;
    let end = match.index + match[0].length;
    while (offsets[end] === offsets[end - 1]) end++;
    parts.push(text.slice(at, start), <mark key={start}>{text.slice(start, offsets[end])}</mark>);
    at = offsets[end];
  }
  return <>{parts}{text.slice(at)}</>;
}

function identity(match: LibrarySearchMatch) {
  return JSON.stringify([match.workId, match.noteId ?? [match.pdfHash, match.page, match.marks[0], match.text]]);
}

// Each query owns its own list, scroll position and cursor. Keep it mounted
// behind the reader so even a long, paginated search survives the round trip.
export function PassageResults({ request, query, projectId, revision, importing, onRead }: {
  request: LibraryRequest; query: string; projectId: string; onRead: (match: LibrarySearchMatch) => void;
  revision: number; importing: { done: number; total: number } | null;
}) {
  const [page, setPage] = useState<LibrarySearchPage & { depth: number }>(), [error, setError] = useState('');
  const [depth, setDepth] = useState(1), [attempt, setAttempt] = useState(0), [focus, setFocus] = useState('');
  const [loading, setLoading] = useState(true);
  const more = useRef<HTMLButtonElement>(null), scroll = useRef<HTMLDivElement>(null);
  const anchor = useRef<{ row: HTMLElement; top: number }>(null);
  const matches = page?.matches ?? [], next = page?.nextCursor;
  const keys = matches.map(identity), loaded = Math.max(depth, page?.depth ?? 0);
  const current = keys.includes(focus) ? focus : keys[0];
  useEffect(() => {
    const controller = new AbortController(), { signal } = controller;
    // A new index invalidates every cursor. Rebuild the loaded batches before
    // swapping the list, even when the cursor expires during "Show more".
    async function read(append: boolean, retry: boolean) {
      const params = new URLSearchParams({ q: query });
      if (projectId) params.set('projectId', projectId);
      let cursor = append ? page?.nextCursor : null, count = cursor ? page!.depth : 0;
      const items = cursor ? matches.slice() : [];
      try {
        for (;;) {
          if (cursor) params.set('cursor', cursor);
          const batch = await request<LibrarySearchPage>('/library/search?' + params, { signal });
          if (signal.aborted) return;
          items.push(...batch.matches);
          cursor = batch.nextCursor;
          if (++count < loaded && cursor) continue;
          const box = scroll.current;
          if (box?.clientHeight) {
            const { top, bottom } = box.getBoundingClientRect();
            const focused = box.querySelector<HTMLElement>('li:focus-within');
            const bounds = focused?.getBoundingClientRect();
            const row = bounds && bounds.bottom > top && bounds.top < bottom ? focused
              : box.scrollTop && Array.from(box.querySelectorAll<HTMLElement>('li')).find(item => item.getBoundingClientRect().bottom > top);
            if (row) {
              // Newly indexed matches may push the row into another batch.
              const key = keys[Number(row.getAttribute('aria-posinset')) - 1];
              if (cursor && !items.some(item => identity(item) === key)) continue;
              anchor.current = { row, top: row.getBoundingClientRect().top };
            }
          }
          setPage({ ...batch, matches: items, depth: count });
          setLoading(false);
          return;
        }
      } catch (failure) {
        if (signal.aborted) return;
        if (cursor && (failure as { status?: number }).status === 409) {
          if (retry) return void read(false, false);
          // A busy index can invalidate even the second snapshot. Keep the
          // visible rows and let the next scheduled refresh try again.
          if (page?.indexing || importing) { setLoading(false); return; }
        }
        setLoading(false);
        setError(t('Couldn’t search PDFs and notes.'));
      }
    }
    setLoading(true); setError('');
    void read(!!page?.nextCursor && depth > page.depth, true);
    return () => controller.abort();
  }, [query, projectId, depth, attempt, request, revision, !!importing]);
  useLayoutEffect(() => {
    const saved = anchor.current, box = scroll.current;
    if (saved?.row.isConnected && box) box.scrollTop += saved.row.getBoundingClientRect().top - saved.top;
    anchor.current = null;
  }, [page]);
  useEffect(() => {
    if (loading || error || (!page?.indexing && !importing)) return;
    const timer = setTimeout(() => setAttempt(n => n + 1), 1500);
    return () => clearTimeout(timer);
  }, [loading, error, page, !!importing]);
  useEffect(() => {
    if (!more.current || !next || loading || error || depth > (page?.depth ?? 0)) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) setDepth(loaded + 1);
    }, { rootMargin: '160px' });
    observer.observe(more.current);
    return () => observer.disconnect();
  }, [next, loaded, depth, page, loading, error]);
  return <div className="library-list-scroll passage-results" ref={scroll}>
    <div role="status" className="passage-status">
      {importing && <span>{t('Importing {done} of {total}…', importing)}</span>}
      {page?.indexing && <span>{t('Reading PDFs… {done} of {total}', page.indexing)}</span>}
      {loading && !page ? <span>{t('Searching PDFs and notes…')}</span> : !error && (matches.length
        ? tn(matches.length, '{n} match', '{n} matches') : !importing && !page?.indexing && t('No matching passages'))}
    </div>
    <ul className="library-list" aria-label={t('PDFs and notes')}>
      {matches.map((match, index) => <li className="library-item" key={keys[index]} aria-posinset={index + 1} aria-setsize={next ? -1 : matches.length}>
        <button type="button" className="library-row" tabIndex={keys[index] === current ? 0 : -1} onFocus={() => setFocus(keys[index])}
          onKeyDown={event => {
            if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
            event.preventDefault();
            const row = event.currentTarget.closest('li')!;
            const target = event.key === 'ArrowDown' ? row.nextElementSibling : row.previousElementSibling;
            target?.querySelector('button')?.focus();
          }} onClick={() => onRead(match)}>
          <span className="library-row-status"><Icon name={match.noteId ? 'notes' : 'pdf'} size={15}/></span>
          <span className="library-row-text">
            <span className="library-row-title">{match.title}</span>
            <span className="library-row-meta"><span>{match.noteId ? t('Note') : 'PDF'} {match.stale ? t('Location unavailable') : t('p. {page}', { page: match.page })}</span>
              <Byline work={{ authors: match.authors, year: match.year, venue: null }}/></span>
            <span className="passage-quote"><Passage text={match.text} query={query}/></span>
          </span>
        </button>
      </li>)}
    </ul>
    {error ? <Retry error={error} retry={() => { setError(''); setAttempt(n => n + 1); }}/>
      : next && <button type="button" ref={more} className="button ghost compact" aria-disabled={loading} onClick={() => !loading && setDepth(loaded + 1)}>{t('Show more')}</button>}
  </div>;
}
