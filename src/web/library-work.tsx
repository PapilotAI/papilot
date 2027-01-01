import { lazy, Suspense, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { LibraryEntry, LibraryNotes, LibraryWork, LibraryWorkMetadata } from '../shared.ts';
import { isZoteroItem } from '../../desktop/zotero-link.ts';
import { familyNames, workKind } from '../library-text.ts';
import type { MenuAction } from './action-menu.tsx';
import { Icon } from './icons.tsx';
import { t } from './i18n.ts';
import { groupStyle } from './note-groups.tsx';
import { browserStorage } from './storage.ts';
import { readingNoteLocation, ZoteroOrigin, type LibraryRequest } from './library-reader.tsx';

export function zoteroActions(work?: LibraryWork): MenuAction[] {
  const open = window.papilotDesktop?.openZoteroItem;
  const items = work?.zotero?.filter(item => isZoteroItem(item.url)) ?? [];
  return items.map(({ url, library }) => ({
    label: t('Open in Zotero'), id: url, icon: 'external',
    detail: items.length > 1 ? [library ?? t('My Library'), url.split('/').at(-1)].join(', ') : undefined,
    ...(open ? { select: async () => {
      if (!await open(url).catch(() => false)) window.alert(t('Couldn’t open this item. Check that Zotero is installed.'));
    } } : { href: url }),
  }));
}

// Preserve the source's BibTeX spelling (including aliases) until the author picks a different type.
function workTypes() {
  return [
    { kind: 'article', icon: 'journal', label: t('Journal Article') }, { kind: 'inproceedings', icon: 'presentation', label: t('Conference Paper') },
    { kind: 'book', icon: 'book', label: t('Book') }, { kind: 'incollection', icon: 'bookSection', label: t('Book Section') },
    { kind: 'phdthesis', icon: 'graduation', label: t('Thesis') }, { kind: 'techreport', icon: 'report', label: t('Report') },
    { kind: 'unpublished', icon: 'preprint', label: t('Preprint') }, { kind: 'online', icon: 'globe', label: t('Web Page') },
    { kind: 'software', icon: 'toolSource', label: t('Software') }, { kind: 'dataset', icon: 'database', label: t('Dataset') },
    { kind: 'misc', icon: 'paper', label: t('Document') },
  ];
}
type Typed = Pick<LibraryWork, 'type'> & Partial<Pick<LibraryWork, 'venue' | 'arxiv'>>;
const typeOf = ({ type, venue, arxiv }: Typed) => workTypes().find(({ kind }) => kind === workKind(type, venue, arxiv));
export const workType = (work: Typed) => typeOf(work)?.label ?? work.type;
/** What kind of publication it is, at a glance. Its name belongs in the text beside it. */
export function TypeIcon({ work }: { work: Typed }) {
  const type = typeOf(work);
  return <span className="work-type" title={type?.label ?? work.type} aria-hidden="true"><Icon name={type?.icon ?? 'paper'} size={16}/></span>;
}

export function TypeOptions({ work }: { work: Typed }) {
  const { type: original } = work, types = workTypes(), current = typeOf(work)?.kind;
  return <>
    {!current && <option value={original}>{original}</option>}
    {types.filter(({ kind }) => kind === current || kind !== original.toLowerCase()).map(({ kind, label }) => <option key={kind} value={kind === current ? original : kind}>{label}</option>)}
  </>;
}

export const ONLINE_LOOKUPS = 'papilot:review:references';
export const online = () => browserStorage.getItem(ONLINE_LOOKUPS) !== 'off';
export const options = () => 'online=' + (online() ? 1 : 0);
export const workPath = (id: string) => '/library/works/' + encodeURIComponent(id);
export const pdfUrl = (id: string, hash: string) => '/api' + workPath(id) + '/pdfs/' + encodeURIComponent(hash);
export const fold = (text: string) => text.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
export const isPdf = (file: File) => file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
export const message = (error: unknown) => error instanceof Error ? error.message : String(error);

const query = '(max-width: 760px)';
const subscribe = (change: () => void) => {
  const media = window.matchMedia(query);
  media.addEventListener('change', change);
  return () => media.removeEventListener('change', change);
};
export const useNarrow = () => useSyncExternalStore(subscribe, () => window.matchMedia(query).matches);

// Ignore responses for an earlier selection, including a return to the same work.
export function useLibraryRead<T>(request: LibraryRequest, path?: string, revision?: unknown) {
  const [result, setResult] = useState<{ path: string; data?: T; error?: string; status?: number }>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController(), { signal } = controller;
    void request<T>(path, { signal }).then(data => {
      if (!signal.aborted) setResult({ path, data });
    }, error => {
      if (!signal.aborted) setResult(previous => ({ path, data: previous?.path === path ? previous.data : undefined, error: message(error), status: (error as { status?: number }).status }));
    });
    return () => controller.abort();
  }, [request, path, revision, attempt]);
  return { ...(result?.path === path && result), retry: () => setAttempt(n => n + 1) };
}

export function Retry({ error, retry }: { error: string; retry: () => void }) {
  return <div className="work-error" role="alert">{error}<button type="button" className="button secondary compact" onClick={retry}>{t('Retry')}</button></div>;
}

export function useWorkAction() {
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true); setError('');
    try { await action(); } catch (e) { setError(message(e)); } finally { setBusy(false); }
  }
  return { busy, error, setError, run };
}

export function pdfState(state: LibraryEntry | undefined) {
  if (state?.pdf) {
    if (state.pdf.text === 'pending') return { key: 'reading', label: t('Reading…') };
    return { key: 'pdf', label: ({ zotero: t('Zotero'), arxiv: 'arXiv', 'open-access': t('Open access'), author: t('Added by you'), agent: t('Found by an agent') } as Record<string, string>)[state.pdf.source] };
  }
  return ({
    waiting: { key: 'finding', label: t('Finding…') }, searching: { key: 'finding', label: t('Finding…') },
    paywalled: { key: 'paywalled', label: t('Not open access') }, unidentified: { key: 'unidentified', label: t('No DOI or arXiv ID') },
    unreachable: { key: 'unreachable', label: t('Lookup failed') },
  } as Record<string, { key: string; label: string }>)[state?.find ?? ''] ?? { key: 'none', label: t('No PDF') };
}

export function Highlighted({ text, query }: { text: string; query: string }) {
  const wanted = query.trim().replace(/\s+/g, ' ').toLocaleLowerCase(), at = text.toLocaleLowerCase().indexOf(wanted);
  if (!wanted || at < 0) return <>{text}</>;
  return <>{text.slice(0, at)}<mark>{text.slice(at, at + wanted.length)}</mark>{text.slice(at + wanted.length)}</>;
}

export function WorkRow({ title, byline, problem, icon, tally, children }: {
  title: string; byline: string; problem?: boolean; icon: ReactNode; tally?: ReactNode; children?: ReactNode;
}) {
  return <>
    <span className="library-row-status" data-state={problem ? 'problem' : undefined} aria-hidden="true">{icon}</span>
    <span className="library-row-text">
      <span className="library-row-title">{title}</span>
      <span className="library-row-top"><span className="library-byline">{byline}</span>{tally}</span>
      {children}
    </span>
  </>;
}

/** "Kaposi et al. 2019", as a reference manager names a work, from its BibTeX author list. */
export function shortCitation(authors: string, year?: string | number | null) {
  const names = familyNames(authors);
  return [names.length > 2 || names[1] === 'others' ? t('{name} et al.', { name: names[0] }) : names.join(' & '), year].filter(Boolean).join(' ');
}

type Metadata = Pick<LibraryWorkMetadata, 'title' | 'authors' | 'year' | 'venue'>;
// Who and when, then where in a lighter color. A narrow list cuts off only the venue.
export function Byline({ work, query = '', full }: { work: Omit<Metadata, 'title'> & { fields?: LibraryWorkMetadata['fields'] }; query?: string; full?: boolean }) {
  const who = full ? [work.authors.join(', '), work.year].filter(Boolean).join(' ')
    : shortCitation(work.fields?.author || work.fields?.editor || work.authors.join(' and '), work.year);
  if (!who && !work.venue) return null;
  return <span className="library-byline">{who && <span><Highlighted text={who} query={query}/></span>} {work.venue && <span className="work-venue"><Highlighted text={work.venue} query={query}/></span>}</span>;
}
export function WorkSummary({ work }: { work: Metadata }) {
  return <div className="work-summary"><strong>{work.title}</strong><Byline work={work} full/></div>;
}

export function WorkMetadata({ title, authors, venue, year, doi, arxiv, children, citation }: {
  title: string; authors: string[]; venue?: string | null; year?: string | number | null; doi?: string | null; arxiv?: string | null; children?: ReactNode; citation?: string;
}) {
  return <div className="library-work-meta">
    <h2 id={citation} className="library-work-title">{title}</h2>
    {!!authors.length && <p className="library-work-authors">{authors.join(', ')}</p>}
    {(venue || year) && <p className="library-work-venue">{[venue, year].filter(Boolean).join(', ')}</p>}
    {(doi || arxiv) && <p className="library-work-source">
      {doi && <a href={'https://doi.org/' + doi} target="_blank" rel="noopener noreferrer">DOI {doi} <Icon name="external" size={12}/></a>}
      {arxiv && <a href={'https://arxiv.org/abs/' + arxiv} target="_blank" rel="noopener noreferrer">arXiv {arxiv} <Icon name="external" size={12}/></a>}
    </p>}
    {children}
  </div>;
}

export const PdfThumbnail = lazy(() => import('./pdf-view.tsx').then(module => ({ default: module.PdfThumbnail })));
export function WorkCover({ url, label, status, onOpen, opener }: {
  url?: string; label: string; status: string; onOpen: () => void; opener?: string;
}) {
  return url ? <button type="button" className="library-cover" aria-label={label} data-opener={opener} onClick={onOpen}>
    <Suspense fallback={null}><PdfThumbnail key={url} url={url} width={104}/></Suspense>
  </button> : <div className="library-cover library-cover-none"><Icon name="paper" size={22}/><span>{status}</span></div>;
}

export function ReadingNotes({ request, id, hash, revision, onRead }: {
  request: LibraryRequest; id: string; hash?: string; revision?: unknown; onRead: (noteId: string) => void;
}) {
  const { data, error, retry } = useLibraryRead<LibraryNotes>(request, workPath(id) + '/notes', JSON.stringify([hash, revision]));
  if (error) return <Retry error={error} retry={retry}/>;
  if (!data?.notes.length) return null;
  return <section className="work-notes">
    <h3>{t('Notes')} <span>{data.notes.length}</span></h3>
    {data.notes.map((note, index) => {
      const place = readingNoteLocation(note, hash);
      return <button type="button" key={note.id} data-opener={'note:' + note.id} disabled={!place} onClick={() => onRead(note.id)}>
        <span className="work-note-index" style={groupStyle(note.group)}>{index + 1}</span>
        <span><span>{note.quote || (note.kind === 'region' ? t('Region') : note.kind === 'sticky' ? t('Sticky note') : t('Note'))}</span>{note.comment && <strong>{note.comment}</strong>}<ZoteroOrigin note={note}/></span>
        <span>{place ? t('p. {page}', { page: place.page + 1 }) : t('Location unavailable')}</span>
      </button>;
    })}
  </section>;
}
