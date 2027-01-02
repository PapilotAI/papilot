import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { tagLook, type Tag } from './library-controls.tsx';
import type { LibraryPaper, LibraryTagAdded, LibraryTags, LibraryWork, LibraryWorkCited, LibraryWorkEdit, LibraryWorkTarget } from '../shared.ts';
import { Icon } from './icons.tsx';
import { t, tn } from './i18n.ts';
import { WizardHeader, WizardPopup } from './wizard.tsx';
import { requireSavedBibliography } from './source-panel.tsx';
import type { LibraryRequest } from './library-reader.tsx';
import { fold, message, Retry, useLibraryRead, useWorkAction, workPath, TypeOptions, WorkSummary } from './library-work.tsx';

export function WorkDialog({ title, busy, close, error, children, actions }: {
  title: string; busy: boolean; close: () => void; error?: string; children: ReactNode; actions?: ReactNode;
}) {
  const id = useId();
  const body = useRef<HTMLDivElement>(null);
  // Close while the opener is still connected, including button-driven exits.
  useLayoutEffect(() => {
    const dialog = body.current?.closest('dialog');
    return () => { if (dialog?.open) dialog.close(); };
  }, []);
  useEffect(() => {
    // WizardPopup opens the native dialog in its effect.
    const frame = requestAnimationFrame(() => body.current?.parentElement?.querySelector<HTMLElement>('[data-initial]')?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);
  return <WizardPopup ariaLabelledBy={id} busy={busy} onClose={close}>
    <WizardHeader title={title} titleId={id} onClose={close} closeDisabled={busy}/>
    <div ref={body} className="work-dialog">{children}</div>
    {error && <div className="work-error" role="alert">{error}</div>}
    {actions && <footer className="work-footer">{actions}</footer>}
  </WizardPopup>;
}

// A filterable listbox. Keep DOM focus in the search field while the
// highlighted option moves. Choosing an option never submits its dialog.
export function WorkPicker({ label, prompt, icon, items, value, onPick, disabled }: {
  label: string; prompt: string; icon: string; items: { id: string; name: string; count?: number }[];
  value: string; onPick: (id: string) => void; disabled?: boolean;
}) {
  const id = useId(), button = useRef<HTMLButtonElement>(null), popup = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false), [text, setText] = useState(''), [index, setIndex] = useState(0);
  const matches = items.filter(item => fold(item.name).includes(fold(text.trim())));
  const active = Math.min(index, matches.length - 1);
  function close() { setOpen(false); button.current?.focus(); }
  function choose(i: number) { if (matches[i]) { onPick(matches[i].id); close(); } }
  useLayoutEffect(() => {
    const panel = popup.current, anchor = button.current;
    if (!open || !panel || !anchor) return;
    const position = () => {
      const rect = anchor.getBoundingClientRect(), below = innerHeight - rect.bottom - 12;
      panel.style.left = Math.max(8, Math.min(rect.left, innerWidth - panel.offsetWidth - 8)) + 'px';
      const above = below < 200 && rect.top > below;
      panel.style.top = above ? 'auto' : rect.bottom + 4 + 'px';
      panel.style.bottom = above ? innerHeight - rect.top + 4 + 'px' : 'auto';
      panel.style.maxHeight = Math.min(320, above ? rect.top - 12 : below) + 'px';
    };
    panel.showPopover?.();
    position();
    panel.querySelector('input')?.focus();
    const outside = (e: PointerEvent) => { if (!panel.contains(e.target as Node) && !anchor.contains(e.target as Node)) setOpen(false); };
    window.addEventListener('pointerdown', outside, true);
    window.addEventListener('resize', position);
    return () => { window.removeEventListener('pointerdown', outside, true); window.removeEventListener('resize', position); };
  }, [open]);
  useLayoutEffect(() => { if (open) document.getElementById(id + '-' + active)?.scrollIntoView({ block: 'nearest' }); }, [open, active]);
  return <>
    <button type="button" ref={button} className="button secondary compact work-picker" aria-label={label}
      aria-expanded={open} aria-haspopup="listbox" disabled={disabled} onClick={() => {
        setIndex(Math.max(0, items.findIndex(item => item.id === value))); setText(''); setOpen(!open);
      }}><Icon name={icon} size={14}/><span>{items.find(item => item.id === value)?.name || label}</span><Icon name="chevronDown" size={12}/></button>
    {open && <div popover="manual" ref={popup} className="work-options">
      <input type="search" role="combobox" aria-expanded="true" aria-autocomplete="list" aria-controls={id} aria-label={prompt}
        aria-activedescendant={active >= 0 ? id + '-' + active : undefined} placeholder={prompt} value={text}
        onChange={e => { setText(e.target.value); setIndex(0); }}
        onBlur={() => setOpen(false)}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          const next = { ArrowDown: active + 1, ArrowUp: active - 1, Home: 0, End: matches.length - 1 }[e.key];
          if (next !== undefined) setIndex(Math.max(0, Math.min(next, matches.length - 1)));
          else if (e.key === 'Enter') choose(active);
          else if (e.key === 'Escape') close();
          else return;
          e.preventDefault(); e.stopPropagation();
        }}/>
      <div role="listbox" id={id} aria-label={label}>
        {matches.map((item, i) => <div key={item.id} id={id + '-' + i} role="option" aria-selected={item.id === value}
          data-active={active === i} onMouseDown={e => e.preventDefault()} onClick={() => choose(i)}>
          <Icon name={item.id === value ? 'check' : icon} size={13}/><span>{item.name}</span>{item.count !== undefined && <small>{item.count}</small>}
        </div>)}
      </div>
      {!matches.length && <span role="status">{t('No matches')}</span>}
    </div>}
  </>;
}

interface DialogProps { request: LibraryRequest; close: () => void }
export function TagsDialog({ request, close, ids, existing = [], onResult }: DialogProps & {
  ids: string[]; existing?: string[]; onResult: (result: LibraryTagAdded) => void;
}) {
  const { data, error, retry } = useLibraryRead<LibraryTags>(request, '/library/tags');
  const [text, setText] = useState(''), [chosen, setChosen] = useState<string[]>([]);
  const action = useWorkAction(), name = text.trim().normalize();
  const options = new Map(data?.tags.map(tag => [tag.name, tag.works]));
  for (const tag of chosen) if (!options.has(tag)) options.set(tag, 0);
  const canCreate = name && !options.has(name) && !existing.includes(name);
  const matches = [...options].filter(([tag]) => fold(tag).includes(fold(name)));
  const sameSpelling = (tag: string) => tag.toLowerCase() === name.toLowerCase();
  matches.sort(([a], [b]) => Number(sameSpelling(b)) - Number(sameSpelling(a)));
  const toggle = (tag: string) => setChosen(tags => tags.includes(tag) ? tags.filter(item => item !== tag) : [...tags, tag]);
  const create = () => { if (canCreate) { toggle(name); setText(''); } };
  const save = () => action.run(async () => {
    const result = await request<LibraryTagAdded>('/library/works/tags', { method: 'POST', body: { workIds: ids, tags: chosen } });
    if (result.failed.length) {
      action.setError(tn(result.failed.length, 'Couldn’t tag {n} work.', 'Couldn’t tag {n} works.') + ' ' + result.failed[0].error);
    } else close();
    onResult(result);
  });
  return <WorkDialog title={ids.length === 1 ? t('Add tags') : tn(ids.length, 'Add tags to {n} work', 'Add tags to {n} works')}
    busy={action.busy} close={close} error={action.error} actions={<>
      <button type="button" className="button ghost" disabled={action.busy} onClick={close}>{t('Cancel')}</button>
      <button type="button" className="button primary" disabled={!chosen.length || action.busy} onClick={save}>{tn(chosen.length, 'Add {n} tag', 'Add {n} tags')}</button>
    </>}>
    <label>{t('Find or create a tag')}<input data-initial="" value={text} placeholder={t('Tag name…')} disabled={action.busy} onChange={e => setText(e.target.value)}
      onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) { e.preventDefault(); create(); } }}/></label>
    {error && <Retry error={error} retry={retry}/>}
    <div className="work-tag-list">
      {matches.map(([tag, count]) =>
        <label key={tag}><input type="checkbox" checked={chosen.includes(tag) || existing.includes(tag)} disabled={action.busy || existing.includes(tag)} onChange={() => toggle(tag)}/>
          <span>{tag}</span><small>{count || ''}</small></label>)}
    </div>
    {canCreate && <button type="button" className="button secondary compact" disabled={action.busy} onClick={create}>{t('Create “{name}”', { name })}</button>}
  </WorkDialog>;
}

export function WorkTags({ work, colors, request, refresh, embedded }: { embedded?: boolean; work: LibraryWork; colors: Tag[]; request: LibraryRequest; refresh: () => void }) {
  const [adding, setAdding] = useState(false), action = useWorkAction();
  const remove = (tag: string) => action.run(async () => {
    const result = await request<LibraryTagAdded>('/library/works/tags', { method: 'POST', body: { workIds: [work.id], remove: [tag] } });
    if (result.failed.length) throw new Error(result.failed[0].error);
    refresh();
  });
  return <div className="work-tags">
    {!embedded && <h3>{t('Tags')}</h3>}
    {work.tags.map(tag => <span key={tag} {...tagLook(colors.find(item => item.name === tag)?.color)} title={tag}><span>{tag}</span>
      <button type="button" className="icon-button" aria-label={t('Remove tag {tag}', { tag })} disabled={action.busy} onClick={() => remove(tag)}><Icon name="close" size={11}/></button></span>)}
    <button type="button" className="icon-button" aria-label={t('Add tags')} disabled={action.busy} onClick={() => setAdding(true)}><Icon name="plus" size={14}/></button>
    {action.error && <span role="alert">{action.error}</span>}
    {adding && <TagsDialog request={request} ids={[work.id]} existing={work.tags} onResult={refresh} close={() => setAdding(false)}/>}
  </div>;
}

export const collectionPath = (id: string, paper: string) => workPath(id) + '/collected/' + encodeURIComponent(paper);
export type WorkDestination = { workId?: string; paper: LibraryPaper; collected?: boolean; fromLibrary?: boolean; collectionId?: string };

export function PaperDialog({ request, close, work, papers, suggestion, collect, fixed, onReferences, done }: DialogProps & {
  work: LibraryWork; papers: LibraryPaper[]; suggestion?: LibraryPaper; collect: boolean; fixed: boolean;
  onReferences: (target: WorkDestination) => void; done: (cited?: LibraryWorkCited) => void;
}) {
  const [id, setId] = useState(suggestion?.id ?? ''), paper = papers.find(item => item.id === id);
  const action = useWorkAction();
  const [file, setFile] = useState(''), [key, setKey] = useState<string>();
  const [conflict, setConflict] = useState<{ key: string; message: string }>();
  const keyInput = useRef<HTMLInputElement>(null), keyError = useId();
  const path = workPath(work.id) + '/bibliography';
  const { data: target, error, retry } = useLibraryRead<LibraryWorkTarget>(request,
    !collect && paper ? path + '?projectId=' + encodeURIComponent(id) : undefined);
  const already = collect ? work.citedBy.find(item => item.id === id)?.keys : target?.existing.map(item => item.key);
  const collected = collect && work.collectedFor.some(item => item.id === id);
  const files = target?.files ?? [], selected = files.includes(file) ? file : files[0], citationKey = (key ?? target?.key ?? '').trim();
  const invalid = citationKey === conflict?.key;
  useEffect(() => { if (invalid && !action.busy) keyInput.current?.focus(); }, [invalid, action.busy]);
  const save = () => action.run(async () => {
    if (!paper) return;
    if (collect) {
      await request(collectionPath(work.id, paper.id), { method: 'PUT' });
      done();
    } else {
      try {
        requireSavedBibliography(id, selected);
        done(await request<LibraryWorkCited>(path, { method: 'POST', body: { projectId: id, file: selected, key: citationKey } }));
      } catch (e) {
        // A concurrent append can change both the proposed key and membership.
        retry();
        if ((e as { code?: string }).code === 'CITATION_KEY_TAKEN') {
          setKey(key ?? citationKey);
          setConflict({ key: citationKey, message: message(e) });
          return;
        }
        throw e;
      }
    }
  });
  return <WorkDialog title={collect ? t('Collect for paper') : t('Add to bibliography')} busy={action.busy} close={close} error={action.error}
    actions={<>
      <button type="button" className="button ghost" disabled={action.busy} onClick={close}>{t('Cancel')}</button>
      {paper && already?.length ? <button type="button" className="button primary" onClick={() => onReferences({ workId: work.id, paper })}>{t('Open References')}</button>
        : <button type="button" className="button primary" disabled={!paper || action.busy || collected || (!collect && (!selected || !citationKey || invalid || !!error))} onClick={save}>
          {collect ? t('Collect for this paper') : t('Add to bibliography')}</button>}
    </>}>
    <WorkSummary work={work}/>
    <div className="work-field">{t('Your paper')}
      {fixed ? <strong>{paper?.name}</strong> : <WorkPicker value={id} icon="paper" items={papers} prompt={t('Find a paper…')} label={paper?.name || t('Choose a paper…')}
        disabled={action.busy} onPick={value => { if (value !== id) { setId(value); setKey(undefined); setConflict(undefined); setFile(''); action.setError(''); } }}/>}
    </div>
    {paper && (already?.length ? <span>{t('Already in the bibliography as {keys}.', { keys: already.join(', ') })}</span>
      : collected ? <span>{t('Already collected for this paper.')}</span>
      : collect ? <span>{t('Saves the work under Collected. The bibliography stays unchanged.')}</span>
      : error ? <Retry error={error} retry={retry}/>
      : !target ? <span role="status">{t('Reading the bibliography…')}</span>
      : !files.length ? <span>{t('This paper has no bibliography.')}</span>
      : <>
        <div className="work-field">{t('Bibliography')}
          {files.length === 1 ? <code>{selected}</code> : <WorkPicker label={selected} icon="paper" items={files.map(name => ({ id: name, name }))}
            prompt={t('Find a bibliography…')} value={selected} disabled={action.busy} onPick={setFile}/>}
        </div>
        <div className="work-field">
          <label>{t('Citation key')}<input ref={keyInput} value={key ?? target.key} disabled={action.busy} aria-invalid={invalid}
            aria-describedby={invalid ? keyError : undefined} onChange={e => { setKey(e.target.value); action.setError(''); }}/></label>
          {invalid && <span id={keyError} className="work-error">{conflict.message}</span>}
        </div>
        {invalid && target.key !== conflict.key && <button type="button" className="button secondary compact" onClick={() => { setKey(target.key); action.setError(''); }}>{t('Use {key}', { key: target.key })}</button>}
        <span>{t('Adds one entry to {file}. The manuscript text stays unchanged.', { file: selected })}</span>
      </>)}
  </WorkDialog>;
}

export function EditWorkDialog({ request, close, work, done }: DialogProps & {
  work: LibraryWork; done: (id: string) => void;
}) {
  const fields = { title: t('Title'), authors: t('Authors, one per line'), year: t('Year'),
    // i18n: Fields of a published work: the journal or conference it appeared in, and its kind, such as article or book.
    venue: t('Venue'), type: t('Type'), doi: 'DOI', arxiv: 'arXiv', url: 'URL' };
  type Field = keyof typeof fields;
  const action = useWorkAction(), form = useRef<HTMLDivElement>(null);
  // This revision belongs to the dialog, even if the underlying list refreshes.
  const [version, setVersion] = useState(work);
  const [draft, setDraft] = useState<Partial<Record<Field, string>>>({});
  const original = (name: Field, work = version) => name === 'authors' ? work.authors.join('\n') : String(work[name] ?? '');
  function change(name: Field, value: string) {
    setDraft({ ...draft, [name]: value === original(name) ? undefined : value });
  }
  const save = () => action.run(async () => {
    // Patch only changed fields so unrelated BibTeX spelling is retained.
    const edits: LibraryWorkEdit = {};
    for (const input of form.current!.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>('input,textarea,select')) {
      if (!input.reportValidity()) return;
      const name = input.name as Field;
      if (draft[name] === undefined || input.value === original(name)) continue;
      const value = input.value.trim();
      if (name === 'authors') edits.authors = value.split('\n').map(author => author.trim()).filter(Boolean);
      else if (name === 'year') edits.year = value ? Number(value) : null;
      else Object.assign(edits, { [name]: value || null });
    }
    if (!Object.keys(edits).length) return done(version.id);
    let current = version;
    for (let attempt = 0; attempt < 2; attempt++) {
      const path = workPath(current.id), url = path + '?updatedAt=' + current.updatedAt;
      try {
        const saved = await request<LibraryWork>(url, { method: 'PATCH', body: edits });
        return done(saved.id);
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code !== 'WORK_CHANGED') throw error;
        current = await request<LibraryWork>(path);
        const merged = current.id !== version.id;
        setVersion(current);
        // A background PDF or collection update also advances the revision.
        // Retry once if this is still the same work and the author's fields match the initial values.
        const changed = (Object.keys(edits) as Field[]).some(name => original(name) !== original(name, current));
        if (merged || changed || attempt > 0) {
          action.setError(t('This work changed in another window. Review it and try again.'));
          return;
        }
      }
    }
  });
  return <WorkDialog title={t('Edit work')} busy={action.busy} close={close} error={action.error} actions={<>
    <button type="button" className="button ghost" disabled={action.busy} onClick={close}>{t('Cancel')}</button>
    <button type="button" className="button primary" disabled={action.busy} onClick={save}>{t('Save')}</button>
  </>}>
      <div ref={form} className="work-fields">
        {(Object.keys(fields) as Field[]).map(name => <label key={name}>{fields[name]}
          {name === 'type' ? <select name={name} disabled={action.busy} value={draft[name] ?? original(name)} onChange={e => change(name, e.target.value)}>
            <TypeOptions work={version}/></select> : name === 'authors' ? <textarea name={name} disabled={action.busy} value={draft[name] ?? original(name)} onChange={e => change(name, e.target.value)} rows={3}/>
            : <input name={name} disabled={action.busy} value={draft[name] ?? original(name)} onChange={e => change(name, e.target.value)}
              data-initial={name === 'title' ? '' : undefined} required={name === 'title'}
              type={name === 'year' ? 'number' : name === 'url' ? 'url' : 'text'} min={1} max={9999}/>}</label>)}
      </div>
  </WorkDialog>;
}
