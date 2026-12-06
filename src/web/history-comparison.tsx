import { lazy, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState, type ComponentProps, type RefObject } from 'react';
import type { Annotation, GitPdfComparison, GitVersion, ManuscriptBuild } from '../shared.ts';
import { t } from './i18n.ts';
import { Icon } from './icons.tsx';
import type { OutlineItem, PdfHandle, PdfView as PdfViewer, Rect } from './pdf-view.tsx';
import './history-comparison.css';

const PdfView = lazy(() => import('./pdf-view.tsx').then(module => ({ default: module.PdfView })));
type ViewerProps = ComponentProps<typeof PdfViewer>;
type NoteControls = Pick<ViewerProps, 'active' | 'onSelect' | 'onDeselect' | 'group' | 'onGroupChange' | 'noteActions'>;
type Side = 'before' | 'after';
const noop = () => {};

function HistoryPdf({ comparison, side, projectId, version, chosen, difference, viewer, controls, onCreate, notes, stale, recoveredDraft }: {
  comparison: GitPdfComparison; side: Side; projectId: string; version: GitVersion; chosen: Side; difference: number;
  viewer?: RefObject<PdfHandle | null>; controls: NoteControls; onCreate: ViewerProps['onCreate']; notes: Annotation[]; stale: boolean; recoveredDraft?: ViewerProps['recoveredDraft'];
}) {
  const isCurrent = side === 'after', key = isCurrent ? comparison.currentKey : comparison.oldKey;
  const base = '/api/projects/' + projectId, query = '?key=' + encodeURIComponent(key);
  const url = (isCurrent ? base : base + '/git/history/' + version.hash) + '/manuscript.pdf' + query;
  const [region, setRegion] = useState(false), [outline, setOutline] = useState<OutlineItem[]>([]), [section, setSection] = useState(-1);
  const [pdf, setPdf] = useState<PdfHandle | null>(null);
  const connect = useCallback((handle: PdfHandle | null) => { if (viewer) viewer.current = handle; setPdf(handle); }, [viewer]);
  const pages = useMemo(() => {
    const pages = new Map<number, { difference: number; rect: Rect }[]>();
    comparison.differences.forEach((change, index) => {
      for (const { page, rects } of change[side]) {
        const marks = pages.get(page) ?? [];
        for (const rect of rects) marks.push({ difference: index, rect });
        pages.set(page, marks);
      }
    });
    return pages;
  }, [comparison, side]);
  const target = comparison.differences[difference]?.[side][0];
  useEffect(() => {
    if (pdf && target?.rects.length) pdf.showPlace(target.page, target.rects[0], { keep: true });
  }, [pdf, target, chosen]);
  const errorCount = isCurrent ? comparison.currentErrors : comparison.oldErrors;
  return <section className="history-pdf" data-side={side} aria-label={isCurrent ? t('Current draft') : t('Saved version')}>
    <h3><span>{isCurrent ? t('Current draft') : t('Saved version')}</span>
      <small title={isCurrent ? comparison.document : version.message}>{isCurrent ? comparison.document : version.hash.slice(0, 7) + ' · ' + version.message.split('\n')[0]}</small>
    </h3>
    {errorCount ? <p className="history-pdf-warning" role="status"><Icon name="alert" size={14}/>{t('Compiled with LaTeX errors; some pages may be incomplete.')}</p> : null}
    <Suspense fallback={<p className="history-comparison-status" role="status">{t('Opening the PDF…')}</p>}>
      <PdfView ref={connect} url={url} pdfKey={key} keyedNotes words={isCurrent ? base + '/manuscript/words' + query : undefined}
        readOnly={!isCurrent || stale} notes={isCurrent ? notes.map((note, index) => ({ note, number: index + 1 })) : []}
        active={isCurrent ? controls.active : ''} onSelect={isCurrent ? controls.onSelect : noop} onCreate={onCreate}
        region={region && !stale} setRegion={setRegion} outline={outline} onOutline={setOutline} section={section} onSection={setSection}
        {...(isCurrent && { group: controls.group, onGroupChange: controls.onGroupChange, onDeselect: controls.onDeselect, noteActions: controls.noteActions, markingDisabled: stale || controls.noteActions?.disabled, recoveredDraft })}
        margin={page => pages.get(page)?.map(({ difference: index, rect: [left, top, right, bottom] }, n) =>
          <span key={n} className="history-pdf-mark" data-selected={index === difference || undefined} aria-hidden="true" style={{ left: left * 100 + '%', top: top * 100 + '%', width: (right - left) * 100 + '%', height: (bottom - top) * 100 + '%' }}/>)}/>
    </Suspense>
  </section>;
}

export function HistoryComparison({ projectId, version, api, build, read, observe, notes, onCreate, onClose, ...controls }: NoteControls & {
  projectId: string; version: GitVersion; api: (route: string, body: object, signal: AbortSignal) => Promise<GitPdfComparison>;
  build?: ManuscriptBuild; read?: number; observe: (projectId: string) => number; notes: Annotation[]; onClose: () => void;
  onCreate: (comparison: GitPdfComparison, ...args: Parameters<ViewerProps['onCreate']>) => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null), title = useId(), current = useRef<PdfHandle>(null);
  const [data, setData] = useState<GitPdfComparison | null>(null), [error, setError] = useState(''), [attempt, setAttempt] = useState(0);
  const [difference, setDifference] = useState(0), [chosen, setChosen] = useState<Side>('after');
  const lastRead = useRef(0), rejected = useRef<GitPdfComparison | null>(null);
  const [conflict, setConflict] = useState<GitPdfComparison | null>(null);
  const [draft, setDraft] = useState(''), draftText = useRef(''), draftId = useId();
  const [closing, setClosing] = useState(false);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setData(null); setError('');
    api('/projects/' + projectId + '/git/history/' + version.hash + '/compare', {}, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      lastRead.current = observe(projectId);
      setData(result); setDifference(0);
      setChosen(result.differences[0] && !result.differences[0].after.length ? 'before' : 'after');
    }, failure => { if (!controller.signal.aborted) setError(failure.message); });
    return () => controller.abort();
  }, [api, projectId, version.hash, attempt, observe]);

  // Only fresh working-tree observations started after this comparison was
  // captured can make it stale; an older in-progress build reports its prior
  // tree until it finishes. Save-time 409 checks still guard every annotation.
  const sameSource = build?.tree === data?.currentTree && (!build?.document || build.document === data?.document);
  const settled = Boolean(build && build.status !== 'building');
  const ready = build?.current && build.status === 'ready';
  const sameKey = build?.key === data?.currentKey;
  const changed = Boolean(data && (read ?? 0) > lastRead.current && settled && build?.tree && (!sameSource || (ready && !sameKey)));
  const stale = Boolean(data && (conflict === data || changed));
  useEffect(() => { if (data && changed) expire(data); }, [data, changed]);

  function retain(text: string) { draftText.current = text; setDraft(text); }
  function expire(comparison: GitPdfComparison) { rejected.current = comparison; setConflict(comparison); }
  async function create(...args: Parameters<ViewerProps['onCreate']>) {
    if (!data || stale || rejected.current === data) throw new Error(t('The current draft has changed. Refresh the comparison to add annotations.'));
    try { await onCreate(data, ...args); }
    catch (failure) {
      if (failure instanceof Error && 'status' in failure && failure.status === 409) expire(data);
      throw failure;
    }
  }
  async function leave(action: 'close' | 'refresh') {
    // A save already in flight can discover a conflict before the next poll.
    // Only the wording can travel across that change. The author picks its new position.
    if (await current.current?.save() === false) {
      if (!data || (!stale && rejected.current !== data)) return;
      const text = current.current?.takeNewNoteDraft();
      if (text == null) return;
      if (text.trim()) retain(text);
    }
    if (action === 'refresh') { setClosing(false); setAttempt(value => value + 1); }
    else if (draftText.current) setClosing(true);
    else dialog.current?.close();
  }
  async function move(next: number) {
    const change = data?.differences[next];
    if (!change || await current.current?.save() === false) return;
    setDifference(next);
    if (!change[chosen].length) setChosen(chosen === 'after' ? 'before' : 'after');
  }
  const count = data?.differences.length ?? 0;
  return <dialog ref={dialog} className="history-comparison" aria-labelledby={title} onCancel={event => {
    if (event.target !== event.currentTarget) return;
    event.preventDefault(); if (closing) setClosing(false); else void leave('close');
  }} onClose={event => { if (event.target === event.currentTarget && !event.currentTarget.open) onClose(); }}>
    <header>
      <h2 id={title}>{t('Compare with current draft')}</h2>
      {data && <button type="button" className="icon-button" aria-label={t('Refresh comparison')} title={t('Refresh comparison')} onClick={() => void leave('refresh')}><Icon name="refresh"/></button>}
      <button type="button" className="icon-button" autoFocus aria-label={t('Close')} title={t('Close')} onClick={() => void leave('close')}><Icon name="close"/></button>
    </header>
    {draft && <section className="history-comparison-draft">
      <label htmlFor={draftId}>{t('Unsaved annotation')}</label>
      <textarea id={draftId} value={draft} readOnly rows={2}/>
      {closing ? <div><button type="button" autoFocus className="button secondary compact" onClick={() => setClosing(false)}>{t('Cancel')}</button>
        <button type="button" className="button danger compact" onClick={() => dialog.current?.close()}>{t('Discard and close')}</button></div>
        : <p>{t('Select a passage in the refreshed PDF to place this annotation.')}</p>}
    </section>}
    {!data ? error ? <div className="history-comparison-status" role="alert"><p>{error}</p><button type="button" className="button secondary" onClick={() => void leave('refresh')}>{t('Retry')}</button></div>
      : <p className="history-comparison-status" role="status"><span className="spinner"/>{t('Preparing the PDF comparison…')}</p>
      : <>
        <div className="history-comparison-nav">
          <div className="history-comparison-switch">
            <button type="button" aria-pressed={chosen === 'before'} onClick={async () => { if (await current.current?.save() !== false) setChosen('before'); }}>{t('Saved version')}</button>
            <button type="button" aria-pressed={chosen === 'after'} onClick={() => setChosen('after')}>{t('Current draft')}</button>
          </div>
          <div className="history-comparison-count">
            {count > 0 && <button type="button" className="icon-button" aria-label={t('Previous difference')} title={t('Previous difference')} disabled={difference === 0} onClick={() => void move(difference - 1)}><Icon name="chevronLeft"/></button>}
            <span role="status">{count ? t('Difference {current} of {total}', { current: difference + 1, total: count }) : t('No changed passages or figures.')}</span>
            {count > 0 && <button type="button" className="icon-button" aria-label={t('Next difference')} title={t('Next difference')} disabled={difference + 1 >= count} onClick={() => void move(difference + 1)}><Icon name="chevronRight"/></button>}
          </div>
        </div>
        {stale && <p className="history-comparison-stale" role="status">{t('The current draft has changed. Refresh the comparison to add annotations.')} <button type="button" className="note-link" onClick={() => void leave('refresh')}>{t('Refresh comparison')}</button></p>}
        <div className="history-comparison-pages" data-chosen={chosen}>
          {(['before', 'after'] as const).map(side => <HistoryPdf key={side} side={side} projectId={projectId} version={version} comparison={data} chosen={chosen} difference={difference}
            viewer={side === 'after' ? current : undefined} controls={controls} onCreate={create} notes={notes} stale={stale}
            recoveredDraft={draft ? { text: draft, placed: () => { retain(''); setClosing(false); } } : undefined}/>)}
        </div>
      </>}
  </dialog>;
}
