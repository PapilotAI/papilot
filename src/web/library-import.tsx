import { useEffect, useRef, useState, useSyncExternalStore, type DragEvent as ReactDragEvent } from 'react';
import type { LibraryPdfAdded, LibraryWork } from '../shared.ts';
import { getActiveEnvironmentId } from './api.ts';
import { Icon } from './icons.tsx';
import { t } from './i18n.ts';
import type { LibraryRequest } from './library-reader.tsx';
import { isPdf, message, online, options, workPath } from './library-work.tsx';

/** Where a PDF goes besides the library: a collection, a tag, or a paper that collects it. */
export interface PdfPlace { collectionId?: string; projectId?: string; tag?: string }
interface Item {
  id: number; run: number; environment: string; file: File; place: PdfPlace; request: LibraryRequest;
  state: 'waiting' | 'running' | 'done' | 'failed'; error?: string; result?: LibraryPdfAdded;
}
interface Imports {
  items: Item[]; run: number;
  /** Counts the PDFs saved, and the changes made to saved ones since. */
  saved: number;
  /** The works of the last run, once all of it is done. */
  finished?: { works: string[] };
}

// PDFs keep going into the library while the author reads or writes
// elsewhere, so what is on its way does not belong to a page.
let imports: Imports = { items: [], run: 0, saved: 0 };
let arrived: PdfPlace | undefined, count = 0;
const listeners = new Set<() => void>();
const parallel = 3;
const active = (item: Item) => item.state === 'waiting' || item.state === 'running';
const unreached = (item: Item) => item.result?.problem?.kind === 'unreachable';
// The library shows a new work itself. What stays is what the author would
// not see there: a failure, or a PDF of a work that was already there.
const notable = (item: Item) => item.state === 'failed' || !item.result?.created || unreached(item);

function set(change: Partial<Imports>) {
  imports = { ...imports, ...change };
  for (const listener of listeners) listener();
}
const update = (id: number, change: Partial<Item>) =>
  set({ items: imports.items.map(item => item.id === id ? { ...item, ...change } : item), ...(change.result && { saved: imports.saved + 1 }) });

async function work(item: Item, action: () => Promise<Partial<Item>>) {
  update(item.id, { state: 'running', error: undefined });
  try { update(item.id, { state: 'done', ...await action() }); }
  catch (e) { update(item.id, { state: 'failed', error: message(e) }); }
  next();
  if (imports.items.some(active)) return;
  const { items, run } = imports;
  set({ items: items.filter(notable), finished: { works: items.flatMap(i => i.run === run && i.result ? [i.result.work.id] : []) } });
}

function next() {
  // Switching to another computer leaves the rest for when the author is back.
  const here = imports.items.filter(item => item.environment === getActiveEnvironmentId());
  const free = parallel - here.filter(item => item.state === 'running').length;
  for (const item of here.filter(item => item.state === 'waiting').slice(0, Math.max(0, free))) {
    void work(item, async () => {
      const place = Object.entries(item.place).filter((entry): entry is [string, string] => !!entry[1]);
      const query = new URLSearchParams([...new URLSearchParams(options()), ...place]);
      return { result: await item.request<LibraryPdfAdded>('/library/works/pdf?' + query, { method: 'POST', body: item.file }) };
    });
  }
}

/** Save PDFs as they are. Papilot finds out what they are. The library opens the place they go into. */
export function importPdfs(files: File[], place: PdfPlace, request: LibraryRequest) {
  if (!files.length) return;
  const run = imports.items.some(active) ? imports.run : imports.run + 1;
  arrived = place;
  set({ run, items: [...imports.items.filter(item => item.run === run || item.state === 'failed'), ...files.map(file => ({
    id: ++count, run, environment: getActiveEnvironmentId(), file, place, request,
    ...(isPdf(file) ? { state: 'waiting' as const } : { state: 'failed' as const, error: t('This is not a PDF.') }),
  }))] });
  next();
}
export function takeArrival() {
  const place = arrived;
  arrived = undefined;
  return place;
}
const dismiss = (id: number) => set({ items: imports.items.filter(item => item.id !== id) });
type Identify = (group: LibraryWork[]) => Promise<string>;
function retry(item: Item, identify: Identify) {
  const { result } = item;
  if (!result) { update(item.id, { state: 'waiting', error: undefined }); next(); return; }
  // The PDF is saved. Only its details are still to be found.
  void work(item, async () => {
    const problem = await identify([result.work]);
    if (problem) throw new Error(problem);
    return { result: { ...result, problem: undefined } };
  });
}
const replace = (item: Item) => void work(item, async () => {
  const saved = await item.request<LibraryWork>(workPath(item.result!.work.id) + '/pdf', { method: 'PUT', body: item.file });
  return { result: { ...item.result!, work: saved, attached: true } };
});

export function useImports() {
  const { items, ...rest } = useSyncExternalStore(listener => {
    listeners.add(listener); next();
    return () => { listeners.delete(listener); };
  }, () => imports);
  const here = items.filter(item => item.environment === getActiveEnvironmentId()), run = here.filter(item => item.run === rest.run && isPdf(item.file));
  return { ...rest, items: here, busy: here.some(active), done: run.filter(item => item.result?.attached).length, total: run.length };
}

/** The PDFs on their way, as rows like those of the works they become. */
export function ImportRows({ items, open, identify }: { items: Item[]; open: (id: string) => void; identify: Identify }) {
  const rows = items.filter(item => item.state === 'running' || !active(item) && notable(item));
  if (!rows.length) return null;
  return <ul className="library-list library-imports" aria-label={t('PDFs being added')} aria-live="polite">{rows.map(item => {
    const { id, file, state, error, result } = item, known = result && state !== 'running' ? result.work : undefined;
    const status = state === 'running' ? online() ? t('Finding its details…') : t('Adding…')
      : error ?? (unreached(item) ? t('Saved. Couldn’t look up its details.') : result!.attached ? t('Already in Library') : t('Already in Library with another PDF'));
    const text = <>
      <span className="work-type">{state === 'running' ? <span className="spinner"/> : <Icon name={known && !unreached(item) ? 'library' : 'alert'} size={16}/>}</span>
      <span className="library-row-text"><span className="library-row-title">{known?.title ?? file.name}</span>
        <span className="library-byline" data-failed={state === 'failed' || undefined}>{status}</span></span>
    </>;
    return <li key={id} className="library-item">
      {known ? <button type="button" className="library-row" onClick={() => open(known.id)}>{text}</button> : <div className="library-row">{text}</div>}
      {state !== 'running' && <>
        {result && !result.attached ? <button type="button" className="button ghost compact" onClick={() => replace(item)}>{t('Use this PDF')}</button>
          : (result ? unreached(item) : isPdf(file)) && <button type="button" className="button ghost compact" onClick={() => retry(item, identify)}>{t('Retry')}</button>}
        <button type="button" className="icon-button" aria-label={t('Dismiss')} title={t('Dismiss')} onClick={() => dismiss(id)}><Icon name="close" size={14}/></button>
      </>}
    </li>;
  })}</ul>;
}

export const hasFiles = (transfer: DataTransfer | null) => !!transfer?.types.includes('Files');

/** Props for one place to drop files on. The page around it takes those dropped elsewhere. */
export const fileDrop = (accept: (files: File[]) => void, single = false) => ({
  onDragOver(event: ReactDragEvent) {
    if (!hasFiles(event.dataTransfer) || single && [...event.dataTransfer.items].filter(item => item.kind === 'file').length > 1) return;
    event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; event.currentTarget.setAttribute('data-over', '');
  },
  onDragLeave(event: ReactDragEvent) {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) event.currentTarget.removeAttribute('data-over');
  },
  onDrop(event: ReactDragEvent) {
    event.currentTarget.removeAttribute('data-over');
    if (!event.dataTransfer.files.length || single && event.dataTransfer.files.length !== 1) return;
    event.preventDefault(); accept([...event.dataTransfer.files]);
  },
});

const modal = () => !!document.querySelector('dialog[open], [role=dialog][aria-modal=true]');
/** Takes files dropped anywhere in the window that no other target wants. Says whether they are over it now. */
export function useFileDrop(accept: (files: File[]) => void) {
  const [over, setOver] = useState(false), latest = useRef(accept);
  useEffect(() => { latest.current = accept; });
  useEffect(() => {
    const move = (e: DragEvent) => {
      if (!hasFiles(e.dataTransfer)) return;
      const taken = e.defaultPrevented, blocked = modal();
      // A PDF that misses would otherwise replace Papilot in the window.
      e.preventDefault();
      if (!taken) e.dataTransfer!.dropEffect = blocked ? 'none' : 'copy';
      setOver(!taken && !blocked);
    };
    const leave = (e: DragEvent) => { if (!e.relatedTarget) setOver(false); };
    const drop = (e: DragEvent) => {
      setOver(false);
      if (!hasFiles(e.dataTransfer) || e.defaultPrevented) return;
      e.preventDefault();
      if (!modal()) latest.current([...e.dataTransfer!.files]);
    };
    window.addEventListener('dragover', move);
    window.addEventListener('dragleave', leave);
    window.addEventListener('drop', drop);
    return () => {
      window.removeEventListener('dragover', move);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('drop', drop);
    };
  }, []);
  return over;
}
