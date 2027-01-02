import { useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { LibraryCollection, LibraryWork, LibraryWorkEdit } from '../shared.ts';
import { ActionMenu, type MenuAction } from './action-menu.tsx';
import { Icon } from './icons.tsx';
import { locale, t } from './i18n.ts';
import { batch, collectionChoices, type Tag } from './library-controls.tsx';
import { collectionPath, WorkTags, type WorkDestination } from './library-dialogs.tsx';
import type { LibraryReaderProps, LibraryRequest } from './library-reader.tsx';
import { message, ReadingNotes, useWorkAction, workPath, TypeOptions, workType } from './library-work.tsx';
import { useScrollPlace } from './places.ts';

interface Draft { original: LibraryWork; name: string; text: string; error?: string; saving?: boolean; conflict?: LibraryWork }
const core = ['title', 'authors', 'year', 'type', 'venue', 'url', 'doi', 'arxiv'] as const;
type Field = typeof core[number];
function value(work: LibraryWork, name: string) {
  return name === 'authors' ? work.authors.join('\n') : String((core.includes(name as Field) ? work[name as Field] : work.fields[name]) ?? '');
}
const draftKey = (work: LibraryWork, name: string) => JSON.stringify([work.id, name]);
function patch(name: string, text: string): LibraryWorkEdit {
  const next = text.trim();
  if (name === 'authors') return { authors: next.split('\n').map(s => s.trim()).filter(Boolean) };
  if (name === 'year') return { year: next ? Number(next) : null };
  return core.includes(name as Field) ? { [name]: next || null } : { fields: { [name]: next || null } };
}

// A blur save may finish after selection has moved on. Keep failed drafts with
// the page, keyed by work and field, so returning to a row restores its input.
export function useMetadata(request: LibraryRequest, saved: (before: string, work: LibraryWork) => void) {
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  // The page reloads after a save. Until then the pane shows what was saved,
  // so that a field neither falls back to its old value nor loses its row.
  const [result, setResult] = useState<LibraryWork>();
  const latest = (work: LibraryWork) => result && result.id === work.id && result.updatedAt > work.updatedAt ? { ...work, ...result } : work;
  function change(key: string, draft?: Draft) {
    setDrafts(previous => {
      const next = { ...previous };
      if (draft) next[key] = draft; else delete next[key];
      return next;
    });
  }
  async function save(key: string, draft: Draft) {
    if (draft.saving) return;
    const { name } = draft;
    let current = draft.conflict ?? draft.original;
    if (value(current, name) === draft.text) return change(key);
    change(key, { ...draft, saving: true, error: undefined });
    try {
      for (let attempt = 0; ; attempt++) {
        const path = workPath(current.id);
        try {
          const result = await request<LibraryWork>(path + '?updatedAt=' + current.updatedAt, { method: 'PATCH', body: patch(name, draft.text) });
          change(key); setResult(result);
          saved(draft.original.id, result);
          return;
        } catch (error) {
          if ((error as { code?: string }).code !== 'WORK_CHANGED') throw error;
          const fresh = await request<LibraryWork>(path);
          // A background PDF update also advances the revision.
          if (attempt || current.id !== fresh.id || value(current, name) !== value(fresh, name)) {
            if (current.id === fresh.id) saved(current.id, fresh);
            change(key, { ...draft, conflict: fresh, error: t('This work changed in another window. Review it and try again.') });
            return;
          }
          current = fresh;
        }
      }
    } catch (error) { change(key, { ...draft, error: message(error) }); }
  }
  return { drafts, change, save, latest };
}

type Metadata = ReturnType<typeof useMetadata>;

// Field drafts survive row and PDF switches, but leaving the page unmounts
// them. While reading, combine this check with the active note's guard.
export function useEditGuard(guard: LibraryReaderProps['navigationGuard'], reading: boolean, { drafts }: Metadata,
  rename?: { text: string; original: string; saving?: boolean }) {
  const pending = rename?.saving || Object.values(drafts).some(d => d.saving);
  const dirty = pending || rename?.text !== rename?.original || Object.values(drafts).some(d => d.text !== value(d.conflict ?? d.original, d.name));
  const confirmEdits = !dirty ? undefined : () => window.confirm(pending
    ? t('Changes are still saving. Leave anyway?') : t('Discard unsaved library changes?'));
  useImperativeHandle(reading || !confirmEdits ? undefined : guard, () => confirmEdits!, [confirmEdits]);
  useEffect(() => {
    if (!dirty) return;
    const unload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener('beforeunload', unload);
    return () => window.removeEventListener('beforeunload', unload);
  }, [dirty]);
  return confirmEdits;
}

function Editable({ work, name, label, metadata, multiline = false, heading }: {
  work: LibraryWork; name: string; label: string; metadata: Metadata; multiline?: boolean; heading?: boolean;
}) {
  const id = useId(), key = draftKey(work, name);
  const draft = metadata.drafts[key], original = value(work, name);
  const button = useRef<HTMLButtonElement>(null), restoreFocus = useRef(false);
  useLayoutEffect(() => {
    if (draft) return;
    if (restoreFocus.current && document.activeElement === document.body) button.current?.focus({ preventScroll: true });
    restoreFocus.current = false;
  }, [draft]);
  const cancel = () => { restoreFocus.current = true; metadata.change(key); };
  const commit = (draft: Draft) => { restoreFocus.current = true; void metadata.save(key, draft); };
  const edit = () => metadata.change(key, { original: work, name, text: original });
  const input = draft && {
    name, autoFocus: true, value: draft.text, readOnly: draft.saving, 'aria-label': label,
    'aria-invalid': !!draft.error, 'aria-describedby': draft.error ? id : undefined,
    required: name === 'title' || name === 'type',
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => metadata.change(key, { ...draft, text: e.target.value, error: undefined }),
    onBlur: (e: React.FocusEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => {
      // Disabling the type picker while saving can itself dispatch blur.
      if (!e.currentTarget.disabled) restoreFocus.current = false;
      if (!draft.error && !draft.conflict && !draft.saving && e.target.reportValidity()) void metadata.save(key, draft);
    },
    onKeyDown: (e: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => {
      if (e.nativeEvent.isComposing || e.keyCode === 229 || draft.saving) return;
      if (e.key === 'Escape') cancel();
      else if (e.key === 'Enter' && !e.shiftKey) {
        if (e.currentTarget.reportValidity()) commit(draft);
      } else return;
      e.stopPropagation(); e.preventDefault();
    },
  };
  const shown = <button type="button" ref={button} aria-label={t('Edit {field}', { field: label })} title={t('Edit {field}', { field: label })} onClick={edit}>
    {name === 'type' ? workType(work) : name === 'authors' ? work.authors.join(', ') : original}</button>;
  return <div className="item-value" data-field={name}>
    {input && draft ? <>
      {name === 'type' ? <select {...input} disabled={draft.saving} onKeyDown={e => {
        if (e.key === 'Escape') { e.stopPropagation(); cancel(); }
      }} onChange={e => commit({ ...draft, text: e.target.value })}><TypeOptions work={work}/></select>
        : multiline ? <textarea rows={Math.min(12, Math.max(3, draft.text.split('\n').length))} {...input}/>
        : <input {...input} type={name === 'year' ? 'number' : name === 'url' ? 'url' : 'text'} min={1} max={9999}/>}
      {draft.saving && <span className="spinner"/>}
      {(draft.error || draft.conflict) && <div role="alert" className="work-error" id={id}>
        {draft.error}
        {draft.conflict && <span>{draft.conflict.id === work.id ? t('Current value') : t('Current value in {title}', { title: draft.conflict.title })} <strong>{value(draft.conflict, name) || t('Empty')}</strong></span>}
        <button type="button" className="button secondary compact" onClick={cancel}>{t('Cancel')}</button>
        <button type="button" className="button primary compact" disabled={draft.saving} onClick={() => commit(draft)}>{t('Save')}</button>
      </div>}
    </> : heading ? <h2 className="library-work-title" aria-label={original}>{shown}</h2> : shown}
  </div>;
}

// What a BibTeX export notes for itself, which says nothing about the work.
const internal = /^(author|abstract|archiveprefix|eprint(type|class)?|primaryclass|timestamp|biburl|bibsource|file|langid|urldate|(bdsk|date|mendeley)-.*)$/;

export function ItemPane({ request, work: loaded, actions, papers, onReferences, onRead, refresh, revision, collections, colors, choose, file, pdf, cover, citations, metadata }: {
  request: LibraryRequest; work: LibraryWork; colors: Tag[]; actions: MenuAction[]; papers: boolean; onReferences: (target: WorkDestination) => void;
  onRead?: (note?: string) => void; refresh: () => void; revision?: number; collections?: LibraryCollection[]; choose?: (id: string) => void;
  file?: () => void; pdf?: ReactNode; cover?: ReactNode; citations?: ReactNode; metadata: Metadata;
}) {
  const pane = useRef<HTMLElement>(null), action = useWorkAction(), work = metadata.latest(loaded);
  useScrollPlace(pane, 'library-item:' + work.id);
  const labels: Record<string, string> = { type: t('Type'), year: t('Year'), venue: t('Venue'), volume: t('Volume'), number: t('Issue'), pages: t('Pages'),
    doi: 'DOI', arxiv: 'arXiv', url: 'URL', isbn: 'ISBN', issn: 'ISSN', language: t('Language'), authors: t('Authors'), abstract: t('Abstract') };
  const rare: Record<string, string> = { editor: t('Editor'), edition: t('Edition'), series: t('Series'), publisher: t('Publisher') };
  const venue = ['journal', 'journaltitle', 'booktitle', 'publisher', 'institution', 'school'].find(k => work.fields[k]);
  for (const name of Object.keys(work.fields)) if (/^[a-z][a-z0-9_-]*$/.test(name) && !Object.hasOwn(labels, name) && !internal.test(name) && name !== venue && name !== 'title')
    labels[name] = rare[name] ?? name[0].toUpperCase() + name.slice(1);
  // A link made from an identifier repeats the row above it.
  const repeated = (name: string) => name === 'url' && [work.doi, work.arxiv].some(id => id && work.url?.toLowerCase().includes(id.toLowerCase()));
  const shown = Object.keys(labels).filter(name => metadata.drafts[draftKey(work, name)] || value(work, name) && !repeated(name));
  const field = (name: string) => shown.includes(name) && <Editable key={name} work={work} name={name} label={labels[name]} metadata={metadata}
    multiline={['authors', 'abstract', 'note'].includes(name)}/>;
  // An emptied field takes its row along, so the focus moves to where it can come back.
  const rows = useRef({ id: work.id, count: shown.length });
  useLayoutEffect(() => {
    const { id, count } = rows.current;
    rows.current = { id: work.id, count: shown.length };
    if (id === work.id && shown.length < count && document.activeElement === document.body)
      pane.current?.querySelector<HTMLElement>('.item-add')?.focus({ preventScroll: true });
  });
  const cite = actions.filter(a => a.id === 'bib' || a.id === 'collect');
  return <article className="library-work library-item-pane" ref={pane}>
    <div className="item-heading">
      {cover}
      <div>
        <Editable work={work} name="title" label={t('Title')} metadata={metadata} multiline heading/>
        {field('authors')}
        {pdf && <div className="library-work-actions">{pdf}</div>}
      </div>
      {!!actions.length && <ActionMenu className="icon-button" label={t('More work actions')} actions={actions}/>}
    </div>
    {action.error && <div role="alert" className="work-error">{action.error}</div>}
    {citations}
    <div className="item-fields">
      {shown.filter(name => name !== 'authors' && name !== 'abstract').map(name => <div key={name}><span>{labels[name]}</span>{field(name)}</div>)}
      <div><span>{t('Date added')}</span><time>{new Date(work.createdAt).toLocaleDateString(locale())}</time></div>
      <div className="item-more"><ActionMenu className="item-add" align="start" label={t('Add details…')} title={false} actions={Object.keys(labels).filter(name => !shown.includes(name)).map(name => ({
        id: name, label: labels[name], select: () => metadata.change(draftKey(work, name), { original: work, name, text: value(work, name) }),
      }))}><Icon name="plus" size={13}/>{t('Add details…')}</ActionMenu></div>
      {(papers || !!work.citedBy.length) && <div><span>{t('Papers')}</span><div className="item-list">
        {work.citedBy.map(p => <div key={p.id}><button type="button" onClick={() => onReferences({ paper: p, workId: work.id })}>{p.name}</button><code>{p.keys.join(', ')}</code></div>)}
        {work.collectedFor.map(p => <div key={p.id}>
          <button type="button" onClick={() => onReferences({ paper: p, workId: work.id, collected: true })}>{p.name}</button><small>{t('Collected')}</small>
          {/* i18n: Remove this work from a paper's collected works. */}
          <button type="button" className="icon-button" aria-label={t('Remove from {paper}', { paper: p.name })} title={t('Remove from {paper}', { paper: p.name })} disabled={action.busy}
            onClick={() => action.run(async () => { await request(collectionPath(work.id, p.id), { method: 'DELETE' }); refresh(); })}><Icon name="close" size={12}/></button>
        </div>)}
        {!!cite.length && <ActionMenu className="icon-button" align="start" label={t('Add to a paper')} actions={cite}><Icon name="plus" size={14}/></ActionMenu>}
      </div></div>}
      {collections && <div><span>{t('Collections')}</span><div className="item-list">
        {collectionChoices(collections).filter(c => work.collections?.includes(c.id)).map(c => <div key={c.id}>
          <button type="button" onClick={() => choose?.(c.id)}>{c.name}</button>
          {/* i18n: Remove this work from a library collection. */}
          <button type="button" className="icon-button" disabled={action.busy} aria-label={t('Remove from {collection}', { collection: c.name })} title={t('Remove from {collection}', { collection: c.name })}
            onClick={() => action.run(() => batch(request, '/library/works/collections', { workIds: [work.id], remove: [c.id] }, refresh))}><Icon name="close" size={12}/></button>
        </div>)}
        <button type="button" className="icon-button" aria-label={t('Add to collection…')} title={t('Add to collection…')} onClick={file}><Icon name="plus" size={14}/></button>
      </div></div>}
      <div><span>{t('Tags')}</span><WorkTags work={work} colors={colors} request={request} refresh={refresh} embedded/></div>
    </div>
    {shown.includes('abstract') && <section className="item-abstract"><h3>{t('Abstract')}</h3>{field('abstract')}</section>}
    {onRead && (!work.pdf || work.notes > 0) && <ReadingNotes request={request} id={work.id} hash={work.pdf?.hash} revision={revision} onRead={onRead}/>}
  </article>;
}
