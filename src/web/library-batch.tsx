import { useState } from 'react';
import type { LibraryCollection, LibraryMerge, LibraryPaper, LibraryWork } from '../shared.ts';
import { locale, t, tn } from './i18n.ts';
import { batch, collectionChoices, type Location } from './library-controls.tsx';
import { WorkDialog, WorkPicker } from './library-dialogs.tsx';
import type { LibraryRequest } from './library-reader.tsx';
import { useWorkAction, workPath, WorkSummary, workType } from './library-work.tsx';

export type BatchAction = 'file' | 'remove' | 'trash' | 'delete' | 'empty' | 'merge' | 'collectMany';
function differences(before: LibraryWork, after: LibraryWork, collections: LibraryCollection[]) {
  function values(w: LibraryWork): Record<string, string> {
    const names = (w.collections ?? []).map(id => collections.find(c => c.id === id)?.name ?? id);
    const fields = Object.fromEntries(Object.entries(w.fields).filter(([key]) =>
      !['title', 'author', 'year', 'doi', 'url', 'eprint'].includes(key)));
    return { ...fields, [t('Title')]: w.title, [t('Authors')]: w.authors.join(', '), [t('Year')]: String(w.year ?? ''),
      [t('Type')]: workType(w), [t('Venue')]: w.venue ?? '', DOI: w.doi ?? '', arXiv: w.arxiv ?? '', URL: w.url ?? '',
      [t('Tags')]: w.tags.join(', '), [t('Collections')]: names.join(', '), [t('Notes')]: String(w.notes),
      [t('Papers')]: [...w.citedBy, ...w.collectedFor].map(p => p.name).join(', ') };
  }
  const a = values(before), b = values(after);
  const labels = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(key => a[key] !== b[key]);
  return <>
    {labels.map(key => <small key={key}><strong>{key}</strong> {a[key] || t('Empty')} → {b[key] || t('Empty')}</small>)}
    {before.pdf?.hash !== after.pdf?.hash && <small>{t('PDF changed')}</small>}
    {!labels.length && before.pdf?.hash === after.pdf?.hash && <small>{t('Date modified')} {new Date(after.updatedAt).toLocaleString(locale())}</small>}
  </>;
}

export function BatchDialog({ request, works: original, action, location, papers, collections, close, refresh, done, collect }: {
  request: LibraryRequest; works: LibraryWork[]; action: BatchAction; location: Location; papers: LibraryPaper[]; collections: LibraryCollection[];
  close: () => void; refresh: () => void; done: (id?: string) => void; collect: (ids: string[], paper: string) => Promise<void>;
}) {
  const [works, setWorks] = useState(original), [unavailable, setUnavailable] = useState('');
  const state = useWorkAction(), workIds = works.map(w => w.id), [target, setTarget] = useState(action === 'merge' ? workIds[0] : '');
  const [name, setName] = useState('');
  const label = { file: t('Add to collection'), remove: t('Remove from collection'), trash: t('Move to Trash'), delete: t('Delete permanently'),
    empty: t('Empty Trash'), merge: t('Merge works'), collectMany: t('Collect for paper') }[action];
  const cited = action === 'trash' || action === 'delete' ? works.filter(w => w.citedBy.length) : [];
  const deleting = action === 'delete' || action === 'empty', danger = deleting || action === 'remove' || action === 'trash';
  const choices = action === 'collectMany' ? papers : collectionChoices(collections);
  const disabled = !!unavailable || !!cited.length || state.busy || (action === 'file' || action === 'collectMany') && !target || target === 'new:' && !name.trim();
  const save = () => state.run(async () => {
    if (action === 'merge') {
      const body: LibraryMerge = { keep: target, workIds, updatedAt: Object.fromEntries(works.map(w => [w.id, w.updatedAt])) };
      try {
        const merged = await request<LibraryWork>('/library/works/merge', { method: 'POST', body });
        return done(merged.id);
      } catch (error) {
        if ((error as { code?: string }).code !== 'WORK_CHANGED') throw error;
        // A record can also have been trashed or merged into another work.
        // Never substitute an alias or retry a destructive operation automatically.
        refresh();
        const latest = [];
        for (const work of works) {
          const fresh = await request<LibraryWork>(workPath(work.id)).catch(error => {
            if (error.status !== 404) throw error;
          });
          if (!fresh || fresh.trashedAt || fresh.id !== work.id) {
            setUnavailable(t('“{title}” is no longer available. Select the works to merge again.', { title: work.title }));
            return;
          }
          latest.push(fresh);
        }
        setWorks(latest);
        state.setError(t('These works changed in another window. Review the changes before merging.'));
        return;
      }
    }
    if (action === 'collectMany') await collect(workIds, target);
    else if (action === 'file' && target === 'new:') await request('/library/collections', { method: 'POST', body: { name: name.trim(), workIds } });
    else if (action === 'file' || action === 'remove') await batch(request, '/library/works/collections',
      { workIds, ...(action === 'file' ? { add: [target] } : { remove: [location.collectionId] }) }, refresh);
    else if (deleting) await batch(request, '/library/trash', action === 'empty' ? {} : { workIds }, refresh, 'DELETE');
    else await batch(request, '/library/works/trash', { workIds }, refresh);
    if (danger) done(); else { close(); refresh(); }
  });
  return <WorkDialog title={label} close={close} busy={state.busy} error={unavailable || state.error} actions={<>
    <button type="button" className="button ghost" data-initial={danger ? '' : undefined} disabled={state.busy} onClick={close}>{t('Cancel')}</button>
    <button type="button" className={danger ? 'button danger' : 'button primary'} disabled={disabled} onClick={save}>{label}</button>
  </>}>
    {action === 'merge' ? <fieldset className="merge-works"><legend>{t('Choose the work to keep')}</legend>
      {works.map((w, i) => <label key={w.id}><input type="radio" name="keep" disabled={state.busy} checked={target === w.id} onChange={() => setTarget(w.id)}/>
        <WorkSummary work={w}/><small>{[w.doi, w.arxiv, new Date(w.createdAt).toLocaleString(locale())].filter(Boolean).join(', ')}</small>
        {w.updatedAt !== original[i].updatedAt && differences(original[i], w, collections)}</label>)}
    </fieldset> : action !== 'empty' && (works.length === 1 ? <WorkSummary work={works[0]}/> : tn(works.length, '{n} work', '{n} works'))}
    {action === 'remove' && t('Remove from “{name}”? The works stay in your library.', { name: collections.find(c => c.id === location.collectionId)?.name ?? '' })}
    {deleting && (action === 'empty' ? t('Permanently delete every work in the trash and its notes? You can’t undo this.') : t('Permanently delete these works and their notes? You can’t undo this.'))}
    {action === 'trash' && !cited.length && t('Move to the trash? You can restore these works later.')}
    {cited.map(w => <span key={w.id} role="alert">{t('“{title}” is cited by {papers}. Remove the citations before deleting this work.', { title: w.title, papers: w.citedBy.map(p => p.name).join(', ') })}</span>)}
    {(action === 'file' || action === 'collectMany') && <WorkPicker label={action === 'file' ? t('Choose a collection…') : t('Choose a paper…')}
      prompt={action === 'file' ? t('Find a collection') : t('Find a paper…')} value={target} icon={action === 'file' ? 'folder' : 'paper'}
      items={action === 'file' ? [...choices, { id: 'new:', name: t('New collection…') }] : choices} onPick={setTarget}/>}
    {target === 'new:' && <label>{t('Collection name')}<input value={name} onChange={e => setName(e.target.value)}/></label>}
  </WorkDialog>;
}
