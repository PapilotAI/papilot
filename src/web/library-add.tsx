import { useEffect, useRef, useState } from 'react';
import type { LibraryCandidate, LibraryCandidates, LibraryWork, LibraryWorkAdded } from '../shared.ts';
import { batch } from './library-controls.tsx';
import { Icon } from './icons.tsx';
import { t, tn } from './i18n.ts';
import { WorkDialog } from './library-dialogs.tsx';
import type { LibraryRequest } from './library-reader.tsx';
import { message, online, options, Retry, useLibraryRead, workPath, WorkSummary } from './library-work.tsx';

const additions = '/library/additions';
const candidatePath = (id: string) => additions + '/' + encodeURIComponent(id);

interface Row { candidate: LibraryCandidate; checked: boolean; error?: string }

function issue(candidate: LibraryCandidate) {
  const problem = candidate.problem;
  if (candidate.status === 'unidentified' && !online()) return t('Online lookups are off. Paste a BibTeX entry.');
  if (problem?.kind === 'unreachable') return candidate.source === 'doi'
    ? t('Couldn’t look up this DOI. Try again or paste a BibTeX entry.')
    : t('Couldn’t look up this arXiv ID. Try again or paste a BibTeX entry.');
  return problem?.message || t('No matching works');
}

function Existing({ id, request, close, open }: { id: string; request: LibraryRequest; close: () => void; open: () => void }) {
  const { data, error, retry } = useLibraryRead<LibraryWork>(request, workPath(id));
  return <WorkDialog title={t('Already in Library')} busy={false} close={close} actions={<>
    <button className="button ghost" type="button" onClick={close}>{t('Back')}</button>
    <button className="button primary" type="button" onClick={open}>{t('Open in Library')}</button>
  </>}>
    {error ? <Retry error={error} retry={retry}/> : data ? <>
      <WorkSummary work={data}/><span>{[data.doi, data.arxiv, ...data.tags].filter(Boolean).join(', ')}</span>
    </> : <span role="status">{t('Loading works…')}</span>}
  </WorkDialog>;
}

export type AddMode = 'identifier' | 'manual';
export function AddWorkDialog({ request, close, added, mode, collectionId, projectId }: {
  mode?: AddMode; collectionId?: string; projectId?: string;
  request: LibraryRequest; close: () => void; added: (id: string, collectionId?: string, projectId?: string) => void;
}) {
  const [quick, setQuick] = useState(mode), [text, setText] = useState(''), [error, setError] = useState('');
  const [rows, setRows] = useState<Row[]>([]), [existing, setExisting] = useState('');
  const [lookup, setLookup] = useState(false), [saving, setSaving] = useState(false);
  // Even a response received after Cancel owns a staging ID to release.
  const staged = useRef(new Set<string>()), closed = useRef(false);
  const release = (id: string) => {
    staged.current.delete(id);
    void request(candidatePath(id), { method: 'DELETE' }).catch(() => { /* Unreachable stages expire. */ });
  };
  function stage(candidate: LibraryCandidate): Row {
    if (closed.current) release(candidate.id);
    else staged.current.add(candidate.id);
    return { candidate, checked: candidate.status === 'new' };
  }
  useEffect(() => {
    closed.current = false;
    return () => { closed.current = true; staged.current.forEach(release); };
  }, []);
  function back() {
    staged.current.forEach(release);
    setRows([]); setError('');
  }
  async function preview() {
    if (lookup || !text.trim()) return;
    setLookup(true); setError('');
    try {
      // A manual work enters through the same reviewed BibTeX staging path.
      const lookupText = quick === 'manual' ? '@misc{manual, title={' + text.trim().replace(/[{}]/g, '\\$&') + '}}' : text;
      const result = await request<LibraryCandidates>(additions + '?' + options(), { method: 'POST', body: { text: lookupText } });
      const draft = result.candidates.map(stage);
      if (closed.current) return;
      if (quick && draft.length === 1 && draft[0].candidate.status === 'new' && draft[0].candidate.metadata?.title &&
        (quick === 'manual' || ['doi', 'arxiv'].includes(draft[0].candidate.source))) {
        await commit(draft[0], draft);
        setQuick(undefined);
        return;
      }
      setQuick(undefined);
      if (!draft.length) setError(t('No matching works'));
      else if (draft.length === 1 && ['failed', 'unidentified'].includes(result.candidates[0].status)) {
        setError(issue(result.candidates[0])); release(result.candidates[0].id);
      } else setRows(draft);
    } catch (e) { setError(message(e)); }
    finally { setLookup(false); }
  }
  function change(index: number, patch: Partial<Row>) {
    setRows(list => list.map((row, i) => i === index ? { ...row, ...patch } : row));
  }
  const checked = rows.filter(row => row.checked);
  const single = rows.length === 1;
  async function commit(attach?: Row, pendingRows = rows) {
    if (saving) return;
    setSaving(true);
    const remaining = [...pendingRows], created: string[] = [];
    let first = '';
    for (const row of attach ? [attach] : checked) {
      const { candidate } = row;
      try {
        const { work, created: isNew } = await request<LibraryWorkAdded>('/library/works', { method: 'POST', body: { candidateId: candidate.id, projectId } });
        staged.current.delete(candidate.id);
        first ||= work.id;
        if (isNew) created.push(work.id);
        remaining.splice(remaining.indexOf(row), 1);
      } catch (e) {
        const { code, candidate: next } = e as { code?: string; candidate?: LibraryCandidate };
        // The server answers with a new preview in place of the old one.
        let review = row;
        if (code === 'CANDIDATE_CHANGED' && next) {
          staged.current.delete(candidate.id);
          review = stage(next);
        }
        remaining[remaining.indexOf(row)] = { ...review, error: message(e) };
      }
    }
    if (collectionId && created.length) {
      try { await batch(request, '/library/works/collections', { workIds: created, add: [collectionId] }, () => {}); }
      catch (error) {
        setError(t('Saved in My Library. Couldn’t add to the collection.') + ' ' + message(error));
        setRows(remaining); setSaving(false); setText(''); added(first); return;
      }
    }
    setSaving(false); setRows(remaining);
    if (first) {
      added(first, created.includes(first) ? collectionId : undefined, projectId);
      if (!remaining.length || !projectId && remaining.every(row => row.candidate.status === 'existing' && !row.error)) close();
    }
  }
  if (quick) {
    const manual = quick === 'manual', label = manual ? t('Title') : t('DOI or arXiv ID');
    return <WorkDialog title={manual ? t('Add by hand') : t('Add by identifier')} busy={saving} close={close} error={error}>
      <form className="library-quick" onSubmit={e => { e.preventDefault(); void preview(); }}>
        <label>{label}<input data-initial="" required autoCapitalize="none" autoCorrect="off" spellCheck={manual} value={text}
          disabled={lookup || saving} onChange={e => setText(e.target.value)}/></label>
        <button type="submit" className="button primary" disabled={lookup || saving || !text.trim()}>{t('Add')}</button>
      </form>
      {(lookup || saving) && <span role="status">{saving ? t('Adding…') : t('Looking up…')}</span>}
      {!manual && !online() && <span>{t('Online lookups are off. Paste a BibTeX entry.')}</span>}
    </WorkDialog>;
  }
  const multiple = (text.match(/@\w+\s*[{(]/g)?.length ?? 0) > 1;
  return <WorkDialog title={rows.length > 1 ? t('Review entries') : t('Add work')}
    busy={saving} close={close} error={error} actions={rows.length > 0 && <>
      <button type="button" className="button ghost" disabled={saving} onClick={back}>{t('Back')}</button>
      {rows.some(row => row.candidate.status === 'new') && <button type="button" className="button primary" onClick={() => void commit()} disabled={!checked.length || saving}>
        {single ? t('Add to Library') : tn(checked.length, 'Add {n} work', 'Add {n} works')}</button>}
    </>}>
    {!rows.length ? <>
      <label>{t('DOI, arXiv ID or BibTeX')}<textarea data-initial="" rows={4} value={text} disabled={lookup} onChange={e => { setText(e.target.value); setError(''); }}
        onKeyDown={e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing && e.keyCode !== 229) { e.preventDefault(); void preview(); } }}/></label>
      {!online() && !error && <span>{t('Online lookups are off. Paste a BibTeX entry.')}</span>}
      <button type="button" className="button primary work-lookup" disabled={!text.trim() || lookup} onClick={preview}><Icon name="search" size={14}/>
        {lookup ? t('Looking up…') : error ? t('Retry') : multiple ? t('Review entries') : t('Look up')}</button>
    </> : rows.map((row, i) => {
      const { candidate } = row, match = candidate.existing;
      return <div key={candidate.id} className="work-candidate">
        {candidate.status === 'new' && (multiple || !single) ? <input type="checkbox" checked={row.checked} disabled={saving}
          aria-label={candidate.metadata?.title} onChange={e => change(i, { checked: e.target.checked })}/> : <Icon name={match ? 'library' : 'paper'} size={16}/>}
        <div>
          {candidate.metadata ? <WorkSummary work={candidate.metadata}/> : match && <strong>{match.title}</strong>}
          {match ? <>
            <span>{t('Already in Library')}</span>
            {projectId ? <button type="button" className="button secondary compact" disabled={saving} onClick={() => void commit(row)}>{t('Collect for paper')}</button>
              : <button type="button" className="button ghost compact" disabled={saving} onClick={() => setExisting(match.workId)}>{t('Open existing work')}</button>}
          </> : candidate.status !== 'new' && <span role="alert">{issue(candidate)}</span>}
          {row.error && <span role="alert">{row.error}</span>}
        </div>
      </div>;
    })}
    {existing && <Existing id={existing} request={request} close={() => setExisting('')} open={() => { added(existing); close(); }}/>}
  </WorkDialog>;
}
