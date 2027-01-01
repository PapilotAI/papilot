import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ProjectSearchHit, ProjectSearchResult } from '../shared.ts';
import { PROJECT_QUERY_LIMIT, validProjectQuery } from '../project-search.ts';
import { Icon } from './icons.tsx';
import { t, tn } from './i18n.ts';
import './project-search.css';

type Api = <T>(route: string, body: unknown, signal: AbortSignal) => Promise<T>;

// Only remember the query and location. Reopen against the files on disk.
export interface ProjectSearchPlace {
  query: string;
  selected?: string;
}

function locationOf(hit: ProjectSearchHit) {
  return JSON.stringify([hit.file, hit.line, hit.column]);
}

export function ProjectSearch({ api, projectId, projectName, version, initial, remember, onOpen, onBack, onClose }: {
  api: Api;
  projectId: string;
  projectName: string;
  version?: number;
  initial?: ProjectSearchPlace;
  remember: (place: ProjectSearchPlace) => void;
  onOpen: (hit: ProjectSearchHit) => void;
  onBack: () => void;
  onClose: () => void;
}) {
  const id = useId(), input = useRef<HTMLInputElement>(null), activeRow = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState(initial ?? { query: '' });
  const { query, selected } = place;
  const caseSensitive = /\p{Lu}/u.test(query);
  const [retry, setRetry] = useState(0);
  // Returning to a previous query also starts a new request. Only its own
  // response can re-enable the rows, even when the query text is identical.
  const request = useMemo(() => ({ query, caseSensitive }), [query, caseSensitive, version, retry]);
  const [result, setResult] = useState<{ request: typeof request; data: ProjectSearchResult | 'error' }>();
  // Keep the last list visible while typing, but never navigate to a stale hit.
  const searchable = validProjectQuery(query);
  const invalid = !!query && !searchable;
  const pending = searchable && result?.request !== request;
  const data = searchable ? result?.data : undefined;
  const hits = data && data !== 'error' ? data.hits : undefined;

  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);

  useEffect(() => {
    if (!searchable) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const data = await api<ProjectSearchResult>('/projects/' + encodeURIComponent(projectId) + '/files/search', request, controller.signal);
        if (!controller.signal.aborted) setResult({ request, data });
      } catch {
        if (!controller.signal.aborted) setResult({ request, data: 'error' });
      }
    }, 180);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [api, projectId, request, searchable]);

  const groups = useMemo(() => {
    const files = new Map<string, number[]>();
    hits?.forEach((hit, i) => {
      if (!files.has(hit.file)) files.set(hit.file, []);
      files.get(hit.file)!.push(i);
    });
    return files;
  }, [hits]);

  const index = selected && hits ? Math.max(0, hits.findIndex(hit => locationOf(hit) === selected)) : 0;
  const active = pending ? undefined : hits?.[index];
  useLayoutEffect(() => {
    if (active) activeRow.current?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  function update(next: ProjectSearchPlace) {
    setPlace(next);
    remember(next);
  }
  function open(hit: ProjectSearchHit) {
    if (pending) return;
    remember({ query, selected: locationOf(hit) });
    onOpen(hit);
  }

  return <search className="project-search" aria-label={t('Search project files')}>
    <div className="project-search-header">
      <button type="button" className="icon-button" aria-label={t('Back')} title={t('Back')} onClick={onBack}><Icon name="arrowLeft" size={16}/></button>
      <label htmlFor={id}>{t('Search project files')}</label>
      <span dir="auto">{projectName}</span>
      <button type="button" className="icon-button project-search-close" aria-label={t('Close project search')} title={t('Close project search')} onClick={onClose}><Icon name="close" size={15}/></button>
    </div>
    <div className="project-search-field">
      <Icon name="search" size={17}/>
      <input ref={input} id={id} type="search" role="combobox" aria-autocomplete="list" aria-expanded="true"
        aria-controls={id + '-results'} aria-activedescendant={active && id + '-' + index}
        aria-invalid={invalid} aria-describedby={invalid ? id + '-error' : undefined}
        autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false} placeholder={t('Search source files…')}
        maxLength={PROJECT_QUERY_LIMIT} value={query} onChange={e => update({ query: e.target.value })}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          } else if (event.key === 'Backspace' && !query && !event.repeat &&
            !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
            event.preventDefault();
            onBack();
          } else if (event.key === 'Enter') {
            event.preventDefault();
            if (active) open(active);
          } else if (active && hits && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
            event.preventDefault();
            const next = (index + hits.length + (event.key === 'ArrowDown' ? 1 : -1)) % hits.length;
            update({ query, selected: locationOf(hits[next]) });
          }
        }}/>
      <span>{caseSensitive ? t('Case sensitive') : t('Ignoring case')}</span>
    </div>
    <div className="project-search-status" role="status">
      {active && <span>{index + 1} / {hits?.length}</span>}
      {!query ? t('Search saved source files in this project.')
        : invalid ? <div id={id + '-error'}>{t('Enter a single line of up to {max} characters.', { max: PROJECT_QUERY_LIMIT })}</div>
        : pending ? t('Searching…')
        : data === 'error' ? <>{t('Could not search project files.')} <button type="button" onClick={() => { setRetry(n => n + 1); input.current?.focus(); }}>{t('Retry')}</button></>
        : data && <>
          {data.hits.length ? tn(data.hits.length, '{n} match', '{n} matches') + ' · ' + tn(groups.size, '{n} file', '{n} files') : !data.truncated && t('No matches')}
          {data.truncated && <div>{t('Partial results. Try a more specific search.')}</div>}
        </>}
      <div>{t('Unsaved changes are not searched.')}</div>
    </div>
    <div id={id + '-results'} className="command-palette-list" role="listbox" aria-label={t('Search project files')} aria-busy={pending}>
      {hits && [...groups].map(([file, rows]) => <div key={file} role="group" aria-label={file}>
        <div className="project-search-file"><Icon name="code" size={14}/><span dir="auto">{file}</span><small>{rows.length}</small></div>
        {rows.map(i => {
          const hit = hits[i], before = Array.from(hit.before.trimStart()), after = Array.from(hit.after.trimEnd());
          return <div key={locationOf(hit)} id={id + '-' + i} ref={active === hit ? activeRow : null}
            className="command-palette-item project-search-hit" role="option" aria-selected={active === hit}
            aria-disabled={pending || undefined} data-active={active === hit}
            title={file + ':' + (hit.line + 1) + ':' + (hit.column + 1)}
            onMouseDown={e => e.preventDefault()} onClick={() => open(hit)}>
            <span>{hit.line + 1}</span>
            <code dir="ltr">{before.length > 28 && '…'}{before.slice(-28).join('')}<mark>{hit.match}</mark>{after.slice(0, 42).join('')}{after.length > 42 && '…'}</code>
          </div>;
        })}
      </div>)}
    </div>
  </search>;
}
