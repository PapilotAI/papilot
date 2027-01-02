import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { LibraryCollections, LibraryEntry, LibraryPaper, LibraryTags, LibraryWork, LibraryWorkIdentified, LibraryWorksPage, LibraryWorksQuery, ZoteroImportStatus, ZoteroStatus } from '../shared.ts';
import { type MenuAction, ActionMenu } from './action-menu.tsx';
import { libraryQueryTooLong } from '../library-text.ts';
import { getActiveEnvironmentId } from './api.ts';
import { Icon } from './icons.tsx';
import { t, tn } from './i18n.ts';
import { AddWorkDialog, type AddMode } from './library-add.tsx';
import { fileDrop, importPdfs, ImportRows, takeArrival, useFileDrop, useImports, type PdfPlace } from './library-import.tsx';
import { collectionPath, EditWorkDialog, PaperDialog, TagsDialog, type WorkDestination } from './library-dialogs.tsx';
import { LibraryNav, TagSelector, type CollectionRename } from './library-nav.tsx';
import { LibraryReader, type LibraryReaderProps, type LibraryRequest } from './library-reader.tsx';
import type { ReferenceTools } from './library-panel.tsx';
import { LibraryTabs, useReaderTabs, type Reading } from './library-tabs.tsx';
import { PassageResults } from './library-search.tsx';
import { isPdf, online, options, pdfState, pdfUrl, Retry, useLibraryRead, useNarrow, useWorkAction, workPath, zoteroActions } from './library-work.tsx';
import { readPlace, savePlace } from './places.ts';
import { SortMenu, WorkList, type OpenCitation, type Sort } from './library-list.tsx';
import { ItemPane, useEditGuard, useMetadata } from './library-item.tsx';
import { batch, exportWorks, Divider, usePreference, type Location } from './library-controls.tsx';
import { BatchDialog, type BatchAction } from './library-batch.tsx';
import './library-page.css';
import './library-layout.css';

export type { WorkDestination };
interface Props {
  navigationGuard?: LibraryReaderProps['navigationGuard']; onReading?: LibraryReaderProps['onReading'];
  navigation: ReactNode; papers: LibraryPaper[]; request: LibraryRequest; destination?: WorkDestination;
  onReferences: (target: WorkDestination) => void;
  onImport?: () => void; settingsOpen?: boolean;
  /** Where the filters go in the sidebar. */
  sidebar?: { element: HTMLElement | null; onPicked: () => void };
  references?: ReferenceTools;
  onOpenCitation?: OpenCitation;
  manuscriptRevision?: string;
}

function DetailNavigation({ back, onLibrary, id }: { back: () => void; onLibrary?: (id?: string) => void; id?: string }) {
  return <div className="library-detail-nav">
    <button type="button" className="button ghost compact library-back" onClick={back}>
      <Icon name="chevronLeft" size={14}/>{onLibrary ? t('Back to References') : t('Back to Library')}
    </button>
    {onLibrary && id && <button type="button" className="button secondary compact" onClick={() => onLibrary(id)}>{t('Open Library')}</button>}
  </div>;
}


type Relation = LibraryWorksQuery['relation'] | ReferenceTools['filters'][number]['id'];
type View = Location & { relation?: Relation; q: string; tags: string[]; open?: string; detail?: boolean; mode?: 'fields' | 'title' | 'everything' };
const empty: View = { q: '', tags: [] };
type WorkAction = 'edit' | 'trash' | 'collect' | 'bib';
type Dialog = { action: WorkAction | BatchAction | 'tags'; works: LibraryWork[] };

function restore(place: string): View {
  const old = readPlace<View & { tag?: string; passages?: boolean }>(place);
  return old ? { ...old, tags: old.tags ?? (old.tag ? [old.tag] : []), mode: old.mode ?? (old.passages ? 'everything' : 'fields') } : empty;
}

// A cursor belongs to one snapshot. Refresh through the loaded rows before
// swapping pages. Never expose a previous location's rows under a new filter.
function useWorks(request: LibraryRequest, query: string, revision: unknown, importing: ZoteroImportStatus['running'], groups: boolean, retain?: LibraryWork[]) {
  const [loaded, setLoaded] = useState<{ query: string; page: LibraryWorksPage }>();
  const [failure, setFailure] = useState(false), [loading, setLoading] = useState(true), [attempt, setAttempt] = useState(0);
  const [next, setNext] = useState<{ page: LibraryWorksPage; all: boolean }>();
  const page = loaded?.query === query ? loaded.page : undefined;
  useEffect(() => {
    const controller = new AbortController(), { signal } = controller;
    async function read(append: boolean, retry: boolean) {
      let cursor = append ? page?.nextCursor : undefined;
      const works = cursor ? page!.works.slice() : [];
      // Do not offer batch actions for a partial selection after a sort or tag change.
      const missing = new Set(retain?.map(work => work.id));
      try {
        for (;;) {
          const batch = await request<LibraryWorksPage>('/library/works?' + query + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''), { signal });
          if (signal.aborted) return;
          works.push(...batch.works);
          if (missing.size) for (const work of batch.works) missing.delete(work.id);
          cursor = batch.nextCursor;
          if (!cursor || !groups && !missing.size && !(next?.page === page && next?.all) && works.length >= (page?.works.length ?? 0)) {
            setLoaded({ query, page: { ...batch, works } }); setLoading(false);
            break;
          }
        }
      } catch (e) {
        if (signal.aborted) return;
        if (cursor && retry && (e as { status?: number }).status === 409) return void read(false, false);
        setFailure(true); setLoading(false);
      }
    }
    setFailure(false); setLoading(true);
    void read(!!next && next.page === page, true);
    return () => controller.abort();
  }, [request, query, revision, next, attempt, importing, groups]);
  return { page, loading, failure, retry: () => setAttempt(n => n + 1), more: (all = false) => {
    if (page?.nextCursor && !loading && !failure) setNext({ page, all });
  } };
}

function ReferenceMenu({ total, relation, change, actions, results, cited }: {
  results?: ReferenceTools['filters']; cited?: string | null;
  total: string; relation: Relation; change: (relation: Relation) => void; actions: MenuAction[];
}) {
  const filters = [[undefined, t('All')], ['cited', t('Bibliography')], ['collected', t('Collected')]] as const;
  const extra = results?.filter(result => result.ids.size || result.id === relation) ?? [];
  const active = extra.find(result => result.id === relation);
  const selected = active?.label ?? filters.find(([value]) => value === relation)?.[1] ?? t('All');
  const label = [t('References'), selected, total].filter(Boolean).join(', ');
  return <div className="reference-menu" data-filtered={relation}>
    <ActionMenu className="button ghost compact" label={label} align="start" actions={[
      ...filters.map(([value, label]) => ({ label, detail: value === 'cited' && cited || undefined, checked: value === relation, select: () => change(value) })),
      ...extra.map(({ id, label }, i) => ({ label, divider: !i, checked: id === relation, select: () => change(id) })), ...actions,
    ]}>
      <Icon name="quote" size={15}/>
      <span role="status">{active ? active.label : relation ? <>{selected} <span>{total}</span></> : total || t('References')}</span>
      <Icon name="chevronDown" size={11}/>
    </ActionMenu>
  </div>;
}

export function LibraryPage({ papers, request, navigation, navigationGuard, onReading, references, onOpenCitation, manuscriptRevision, destination, onReferences, onImport, settingsOpen, sidebar }: Props) {
  const paper = references?.paper;
  const place = 'works:' + getActiveEnvironmentId() + ':' + (paper?.id ?? '');
  const narrow = useNarrow();
  const [view, setView] = useState<View>(() => destination ? {
    ...empty, open: destination.workId, detail: narrow && !!destination.workId, collectionId: destination.collectionId,
  } : restore(place));
  const projectId = paper?.id ?? view.projectId;
  const context = paper ?? papers.find(p => p.id === projectId);
  const relation = projectId ? view.relation : undefined;
  const result = references?.filters.find(filter => filter.id === relation);
  const [input, setInput] = useState(view.q), [composing, setComposing] = useState(false);
  const queryError = useId(), tooLong = !composing && libraryQueryTooLong(input.trim());
  const [noteWork, setNoteWork] = useState<string>();
  const [revision, setRevision] = useState(0);
  const [tagsOpen, setTagsOpen] = useState(true);
  const worksRevision = useMemo(() => [revision, references?.report, manuscriptRevision], [revision, references?.report, manuscriptRevision]);
  const [multiple, setMultiple] = useState<string[]>([]), [checking, setChecking] = useState(false);
  const [adding, setAdding] = useState<{ mode?: AddMode; collectionId?: string; projectId?: string }>();
  const [dialog, setDialog] = useState<Dialog>();
  const session = useReaderTabs(paper ? undefined : place + ':tabs', destination, navigationGuard);
  const { reading, tabs } = session;
  const [reveal, setReveal] = useState(destination?.workId);
  const [sort, setSort] = usePreference<Sort>('sort', { sort: 'title', order: 'asc' });
  const [size, resize] = usePreference('pane', 356), [hidden, hide] = usePreference('hidden', false);
  const [recentSort, setRecentSort] = useState<Sort>({ sort: 'lastRead', order: 'desc' });
  const overlay = narrow || !!noteWork;
  const passages = view.mode === 'everything' && !!input.trim();
  const readerOpener = useRef<HTMLElement>(null);
  const library = useRef<HTMLElement>(null), hadTabs = useRef(!!tabs.length);
  const search = useRef<HTMLInputElement>(null), opener = useRef<HTMLElement>(null), pane = useRef<HTMLElement>(null);
  const files = useRef<HTMLInputElement>(null), attach = useRef<HTMLInputElement>(null);
  const action = useWorkAction();
  const collections = useLibraryRead<LibraryCollections>(request, '/library/collections', revision);
  const folders = collections.data?.collections;
  const duplicates = useLibraryRead<LibraryWorksPage>(request, sidebar && folders && '/library/works?place=duplicates&limit=1', revision).data?.total;
  const order = view.place === 'recent' ? recentSort : sort;
  const query = new URLSearchParams();
  if (view.q && !libraryQueryTooLong(view.q)) query.set('q', view.q);
  if (view.mode === 'title') query.set('in', 'title');
  for (const tag of view.tags) query.append('tag', tag);
  if (projectId) query.set('projectId', projectId);
  if (relation) query.set('relation', result ? 'cited' : relation);
  if (view.collectionId) query.set('collectionId', view.collectionId);
  if (view.place) query.set('place', view.place);
  const scope = query.toString();
  query.set('sort', order.sort); query.set('order', order.order); query.set('limit', '200');
  const zotero = useLibraryRead<ZoteroStatus>(request, onImport && !settingsOpen ? '/library/zotero' : undefined, revision + ':' + (passages ? view.q : ''));
  const importing = zotero.error ? null : zotero.data?.import?.running ?? null;
  useEffect(() => {
    if (!importing) return;
    const timer = setTimeout(zotero.retry, 1500);
    return () => clearTimeout(timer);
  }, [importing]);
  const [retain, setRetain] = useState<{ reason: 'sort' | 'tags'; works: LibraryWork[] }>();
  // Verdicts belong to the local paper report. Only filter a complete snapshot
  // so a matching work beyond the first cursor is still selectable.
  const { page: loaded, loading, failure, more, retry } = useWorks(request, query.toString(), worksRevision, importing, view.place === 'duplicates' || !!result, retain?.works);
  const page = useMemo(() => {
    if (!loaded || !result) return loaded;
    if (loaded.nextCursor) return;
    const works = loaded.works.filter(work => result.ids.has(work.id));
    return { ...loaded, works, total: works.length };
  }, [loaded, result]);
  useLayoutEffect(() => { if (page && retain) setRetain(undefined); }, [page, retain]);
  const tags = useLibraryRead<LibraryTags>(request, '/library/tags', revision);
  const scoped = useLibraryRead<LibraryTags>(request, scope ? '/library/tags?' + scope : undefined, revision);
  // A number key can apply a color even when no work in this view has it yet.
  const { allTags, colors } = useMemo(() => {
    const global = tags.data?.tags ?? [], local = scoped.data?.tags;
    const colors = global.filter(c => c.color).sort((a, b) => a.position! - b.position!);
    const missing = local ? colors.filter(c => !local.some(tag => tag.name === c.name)) : [];
    const allTags = local ? [...missing.map(tag => ({ ...tag, works: 0 })), ...local] : global;
    return { allTags, colors };
  }, [tags.data, scoped.data]);
  const works = page?.works ?? [], filtered = !!(view.q || view.projectId || view.tags.length || view.collectionId || view.place);
  const listed = works.find(w => w.id === view.open);
  const link = noteWork ?? (!result && !retain && !listed && (!filtered || page?.nextCursor) ? view.open : undefined);
  const linked = useLibraryRead<LibraryWork>(request, link ? workPath(link) : undefined, worksRevision);
  const linkedWork = !linked.error && linked.data && (!projectId ||
    relation !== 'collected' && linked.data.citedBy.some(item => item.id === projectId) ||
    relation !== 'cited' && linked.data.collectedFor.some(item => item.id === projectId)) ? linked.data : undefined;
  const current = noteWork ? linkedWork : listed ?? linkedWork;
  const chosen = new Set(multiple);
  const selected = current ? [current] : works.filter(w => chosen.has(w.id));
  const detail = !!noteWork || narrow && !!view.detail && !!selected.length && !checking && !passages;
  const blank = !!page && !works.length && !filtered && !paper && !linkedWork;
  const wasOpen = useRef(settingsOpen);
  useEffect(() => {
    if (wasOpen.current && !settingsOpen) setRevision(n => n + 1);
    wasOpen.current = settingsOpen;
  }, [settingsOpen]);
  const refresh = () => { setRevision(n => n + 1); references?.refresh(); };
  // PDFs go where the author is looking, except into places that fill by themselves.
  const here: PdfPlace = { collectionId: view.collectionId, projectId };
  // A single-document reader has no persistent tabs to run the leave guard.
  function leaveReader() {
    if (!reading) return true;
    if (paper && navigationGuard?.current && !navigationGuard.current(true)) return false;
    return session.select();
  }
  const addPdfs = (files: File[], place = here) => importPdfs(files, place, request);
  const dropping = useFileDrop(addPdfs), imports = useImports();
  // The works just added are selected, unless the author has turned to something else.
  const follow = useRef(false), arrived = useRef<string[]>([]);
  const saved = useRef(imports.saved), finished = useRef(imports.finished);
  useEffect(() => {
    const place = takeArrival();
    if (!place) return;
    const { tag, ...to } = place, unfiled = view.place === 'unfiled' && !to.collectionId && !to.projectId && !tag;
    if (!leaveReader()) { follow.current = false; return; }
    if (input || view.q || relation || view.tags.join() !== (tag ?? '') || view.place && !unfiled || !paper && (view.collectionId !== to.collectionId || view.projectId !== to.projectId)) {
      setInput('');
      reset({ ...empty, collectionId: undefined, projectId: undefined, place: undefined, relation: undefined, ...(paper ? {} : to), ...(unfiled && { place: 'unfiled' }), tags: tag ? [tag] : [], mode: undefined });
    } else { setNoteWork(undefined); setView(v => ({ ...v, detail: false })); }
    follow.current = true;
  }, [imports.items]);
  useEffect(() => {
    if (saved.current === imports.saved && finished.current === imports.finished) return;
    if (finished.current !== imports.finished) arrived.current = imports.finished!.works;
    saved.current = imports.saved; finished.current = imports.finished;
    refresh();
  }, [imports.saved, imports.finished]);
  useLayoutEffect(() => {
    const ids = arrived.current;
    if (!page || !ids.length) return;
    arrived.current = [];
    if (!follow.current || reading || dialog || adding) return;
    const group = works.filter(work => ids.includes(work.id));
    if (ids.length > 1 && !narrow) { if (group.length) select(group); }
    else setView(v => ({ ...v, open: ids[0] }));
    if (!narrow && !document.activeElement?.matches('input, textarea, select')) setReveal(group[0]?.id ?? ids[0]);
    follow.current = false;
  }, [page]);
  /** Looks for the details of these works. Answers with what to tell the author, if anything. */
  async function identify(group: LibraryWork[]) {
    let missing = 0, unreachable = false;
    for (const work of group) {
      const found = await request<LibraryWorkIdentified>(workPath(work.id) + '/identify?' + options(), { method: 'POST' });
      if (found.same && group.length === 1) {
        show('merge', [await request<LibraryWork>(workPath(found.same)), found.work]);
        return '';
      }
      if (found.same || !found.identified) missing++;
      unreachable ||= found.problem?.kind === 'unreachable';
    }
    refresh();
    return !missing ? '' : unreachable ? t('Couldn’t reach the lookup services. Try again later.')
      : group.length === 1 ? t('No details found. Correct the title or add a DOI, then try again.')
      : tn(missing, 'No details found for {n} work.', 'No details found for {n} works.');
  }
  const close = () => setDialog(undefined);
  const reset = (changes: Partial<View>) => {
    setRetain(undefined);
    setMultiple([]); setNoteWork(undefined); setChecking(false);
    savePlace(place + ':top', 0);
    setView(v => ({ ...v, open: undefined, detail: false, ...changes }));
  };
  const afterRemoval = useRef<number>(null);
  const removed = (group?: LibraryWork[]) => {
    if (group?.length && !narrow && !reading && !passages) {
      const ids = new Set(group.map(work => work.id));
      afterRemoval.current = works.findIndex(work => ids.has(work.id));
    }
    close(); setMultiple([]); setNoteWork(undefined); setChecking(false);
    setView(v => ({ ...v, open: undefined, detail: false })); refresh();
  };
  // Use the refreshed list so the successor can come from the next cursor.
  useLayoutEffect(() => {
    const index = afterRemoval.current;
    afterRemoval.current = null;
    if (index === null || index < 0 || !page || selected.length || document.activeElement !== document.body) return;
    const next = works[Math.min(index, works.length - 1)];
    if (next) { select([next]); setReveal(next.id); }
    else search.current?.focus();
  }, [page]);
  const added = (id: string, collectionId?: string, inPaper?: string) => {
    setInput(''); hide(false);
    reset({ ...empty, projectId: paper ? undefined : inPaper, relation: undefined, place: undefined, collectionId, open: id, detail: narrow }); refresh();
  };
  const metadata = useMetadata(request, (before, work) => {
    setView(v => v.open === before ? { ...v, open: work.id } : v); refresh();
  });
  const [rename, setRename] = useState<CollectionRename>();
  const confirmEdits = useEditGuard(navigationGuard, !!reading, metadata, rename);
  const unsaved = Object.values(metadata.drafts).find(d => d.error && (d.original.id !== current?.id || hidden || narrow && !detail));
  useEffect(() => { savePlace(place, view); }, [view, place]);
  const previous = useRef(!!reading);
  useEffect(() => {
    if (previous.current && !reading) refresh();
    previous.current = !!reading;
  }, [!!reading]);
  useEffect(() => {
    if (composing || tooLong || input.trim() === view.q) return;
    const timer = setTimeout(() => reset({ q: input.trim() }), 300);
    return () => clearTimeout(timer);
  }, [input, composing, tooLong, view.q]);
  useEffect(() => {
    const again = () => setRevision(n => n + 1);
    window.addEventListener('focus', again);
    return () => window.removeEventListener('focus', again);
  }, []);
  useLayoutEffect(() => {
    const lastClosed = hadTabs.current && !tabs.length;
    hadTabs.current = !!tabs.length;
    if (reading) return;
    const restore = readerOpener.current ? readerOpener : !detail ? opener : undefined;
    if (restore?.current?.getClientRects().length) { restore.current.focus({ preventScroll: true }); restore.current = null; }
    // A reloaded PDF has no live opener. Closing the last tab removes the entire strip.
    if (lastClosed && document.activeElement === document.body) {
      const target = library.current?.querySelector<HTMLElement>(detail ? '.library-back' : '.library-item[aria-selected=true], .work-open[aria-current=true]');
      (target ?? search.current)?.focus({ preventScroll: true });
    }
  }, [reading, detail, !!tabs.length]);
  useEffect(() => {
    if (!detail || reading || document.activeElement?.closest('.library-detail-pane')) return;
    pane.current?.querySelector<HTMLElement>('.library-back')?.focus({ preventScroll: true });
  }, [detail, current?.id]);
  const read = (target: Reading) => {
    readerOpener.current = document.activeElement as HTMLElement;
    follow.current = false;
    session.open(target);
  };
  const focus = references?.reading;
  useEffect(() => {
    if (!focus) return;
    setInput('');
    reset({ ...empty, relation: undefined, open: focus.workId, detail: narrow });
    setReveal(focus.workId);
    read(focus);
    references?.onFocused?.();
  }, [focus]);
  const openPdf = (work: LibraryWork, noteId?: string, startSticky = false) => {
    if (work.pdf) read({ workId: work.id, title: work.title, hash: work.pdf.hash, noteId, startSticky });
  };
  function pick(location: Location, filter?: string[]) {
    if (!leaveReader()) return;
    follow.current = false;
    const tags = filter ?? [];
    readerOpener.current = null; opener.current = null;
    const passagesOff = (tags.length || location.collectionId || location.place) && view.mode === 'everything';
    reset({ collectionId: undefined, projectId: undefined, place: undefined, relation: filter ? relation : undefined, ...location, tags,
      ...(!tooLong && !composing && { q: input.trim() }), ...(passagesOff ? { mode: 'fields' } : {}) });
    if (filter && !narrow && !passages && view.place !== 'duplicates' && input.trim() === view.q) {
      const matches = (retain?.works ?? selected).filter(work => tags.every(tag => work.tags.includes(tag)));
      if (matches.length) { select(matches); setRetain({ reason: 'tags', works: matches }); }
    }
    sidebar?.onPicked();
  }
  function chooseCollection(collectionId: string) {
    if (references) references.onLibrary(undefined, collectionId);
    else pick({ collectionId });
  }
  function showPaper(target: WorkDestination) {
    if (!paper || target.paper.id !== paper.id) return onReferences(target);
    if (!leaveReader()) return;
    close();
    setInput('');
    reset({ ...empty, relation: undefined, open: target.workId, detail: narrow });
  }
  function select(group: LibraryWork[], open = false) {
    follow.current = false;
    if (group.length === 1 && group[0].duplicates && !checking) group = works.filter(w => w.duplicates === group[0].duplicates);
    if (open && narrow) opener.current = document.activeElement as HTMLElement;
    const single = group.length === 1 && !checking;
    setMultiple(single ? [] : group.map(w => w.id));
    setView(v => ({ ...v, open: single ? group[0].id : undefined, detail: open && narrow }));
  }
  async function collect(ids: string[], projectId: string) {
    try { for (const id of ids) await request(collectionPath(id, projectId), { method: 'PUT' }); }
    finally { refresh(); }
  }
  const show = (action: Dialog['action'], works = selected) => {
    if (reading && action === 'trash' && navigationGuard?.current && !navigationGuard.current()) return;
    setDialog({ action, works });
  };
  const attachTo = useRef('');
  function choices(group: LibraryWork[], inReader = false): MenuAction[] {
    if (!group.length) return [];
    const work = group.length === 1 ? group[0] : undefined, workIds = group.map(w => w.id);
    const run = (name: Dialog['action']) => () => show(name, group);
    if ((!inReader && view.place === 'trash') || work?.trashedAt) return [
      { label: t('Restore'), icon: 'restore', select: () => action.run(async () => {
        await batch(request, '/library/works/trash', { workIds, restore: true }, refresh);
        removed(group);
      }) },
      { label: t('Delete permanently…'), id: 'delete', danger: true, icon: 'trash', select: run('delete') },
    ];
    const items: MenuAction[] = [];
    // A global PDF tab can belong to a different paper than the list behind it.
    const scope = inReader ? paper : context;
    if (work) {
      if (work.pdf && !inReader) items.push(
        { label: t('Open PDF'), icon: 'pdf', select: () => openPdf(work) },
        { label: t('Add sticky note…'), id: 'note', icon: 'notes', select: () => openPdf(work, undefined, true) },
      );
      else if (!work.pdf) items.push({ label: t('Add PDF…'), id: 'attach', icon: 'attachment', select: () => { attachTo.current = work.id; attach.current?.click(); } });
      const href = work.doi ? 'https://doi.org/' + work.doi : work.arxiv ? 'https://arxiv.org/abs/' + work.arxiv : work.url;
      if (href && /^https?:\/\//i.test(href)) items.push({ label: t('View online'), icon: 'external', href });
      items.push(...zoteroActions(work));
      if (!inReader) items.push({ label: t('Edit work…'), icon: 'pencil', select: run('edit') });
      if (inReader && references) items.push({ label: t('Open Library'), icon: 'library', select: () => references.onLibrary(work.id) });
      if (scope && work.citedBy.some(p => p.id === scope.id)) {
        if (!references) items.push({ label: t('References'), icon: 'quote', select: () => onReferences({ paper: scope, fromLibrary: true, workId: work.id }) });
        else if (inReader) items.push(...references.readerActions(work.id));
        else items.push(...(references.menu(work) ?? []));
      } else if (papers.length) items.push({ label: t('Add to bibliography…'), id: 'bib', icon: 'quote', select: run('bib') });
    }
    const bare = group.filter(work => !work.authors.length);
    if (bare.length && online()) items.push({ label: t('Find details'), id: 'identify', icon: 'search', select: () => action.run(async () => {
      const problem = await identify(bare);
      if (problem) throw new Error(problem);
    }) });
    if (papers.some(p => p.id !== scope?.id)) items.push({ label: t('Collect for paper…'), id: 'collect', icon: 'paper', select: run(work ? 'collect' : 'collectMany') });
    items.push({ label: t('Add to collection…'), icon: 'folder', select: run('file') });
    items.push({ label: t('Add tags…'), icon: 'tag', select: run('tags') });
    if (!work) items.push({ label: t('Merge works…'), id: 'merge', icon: 'layers', select: run('merge') });
    items.push({ label: t('Export BibTeX…'), icon: 'download', select: () => action.run(() => exportWorks(request, { workIds })) });
    if (!inReader && view.collectionId) items.push({ label: t('Remove from collection…'), id: 'delete', icon: 'minus', select: run('remove') });
    const collected = projectId && group.every(w => w.collectedFor.some(p => p.id === projectId));
    if (collected && !inReader) items.push({ label: t('Remove from Collected'), id: 'delete', icon: 'minus', select: () => action.run(async () => {
      try { for (const id of workIds) await request(collectionPath(id, projectId), { method: 'DELETE' }); }
      finally { removed(group); }
    }) });
    items.push({ label: t('Move to Trash…'), id: view.collectionId || collected ? 'trash' : 'delete', icon: 'trash', danger: true, select: run('trash') });
    return items;
  }
  const actions = choices(selected);
  const add = (mode?: AddMode) => setAdding({ mode, ...here });
  const modes = { title: t('Title, Creator, Year'), fields: t('All Fields & Tags'), everything: t('Everything') };
  const mode = view.mode ?? 'fields';
  const find = <search className="library-search">
    <ActionMenu label={t('Search in')} align="start" actions={(Object.keys(modes) as (keyof typeof modes)[]).map(key => ({
      label: modes[key], checked: key === mode, select: () => {
        reset({ mode: key, ...(key === 'everything' ? { tags: [], collectionId: undefined, place: undefined, relation: undefined } : {}) });
        search.current?.focus();
      },
    }))}><Icon name="search" size={14}/><Icon name="chevronDown" size={11}/></ActionMenu>
    <input type="search" aria-label={t('Search works')} ref={search} placeholder={relation === 'collected' && mode === 'fields' ? t('Search collected works…') : modes[mode]}
      autoCorrect="off" autoCapitalize="none" spellCheck={false} aria-invalid={tooLong || undefined} aria-describedby={tooLong ? queryError : undefined}
      value={input} onChange={e => { follow.current = false; setInput(e.target.value); }} onCompositionStart={() => setComposing(true)} onCompositionEnd={e => { setInput(e.currentTarget.value); setComposing(false); }}
      onKeyDown={e => { if (e.key === 'Escape' && input && !composing && !e.nativeEvent.isComposing) { e.preventDefault(); e.stopPropagation(); setInput(''); } }}/>
  </search>;
  const status = failure ? <Retry error={t('Couldn’t load works.')} retry={retry}/> : loading ? <div role="status" className="library-empty"><span className="spinner"/>{t('Loading works…')}</div> : null;
  const adder = <ActionMenu label={t('Add work')} align={blank ? 'start' : 'end'} className={blank ? 'button secondary' : 'icon-button'} actions={[
    { label: t('By identifier…'), icon: 'bolt', select: () => add('identifier') },
    { label: t('From PDFs…'), icon: 'pdf', select: () => files.current?.click() },
    { label: t('From BibTeX…'), icon: 'paper', select: () => add() },
    { label: t('By hand…'), icon: 'pencil', select: () => add('manual') },
  ]}><Icon name="plus" size={16}/>{blank && t('Add work')}</ActionMenu>;
  const showPane = detail || !narrow && !hidden && !passages;
  const location = { collectionId: view.collectionId, projectId: view.projectId, place: view.place };
  const target = context?.name ?? folders?.find(c => c.id === here.collectionId)?.name ?? t('My Library');
  const landing = dropping && <div className="work-drop-overlay"><span><Icon name="pdf" size={18}/>{t('Add to “{place}”', { place: target })}</span></div>;
  // My Library shows everything on its way, any other place only its own.
  const arriving = imports.items.filter(({ place }) => !paper && !location.collectionId && !location.projectId && !location.place
    || view.place !== 'trash' && view.place !== 'duplicates' && place.collectionId === here.collectionId && place.projectId === here.projectId);
  const progress = imports.busy && (imports.total > 1 || !arriving.length) ? t('Added {done} of {total} PDFs…', { done: imports.done, total: imports.total }) : importing ? t('Importing {done} of {total}…', importing) : '';
  const total = page && !passages ? tn(page.total, '{n} work', '{n} works') : '';
  const referenceActions = references ? [
    ...(references.back ? [{ label: t('Back to Library'), icon: 'chevronLeft', select: references.back }] : []),
    { label: t('Open Library'), icon: 'library', divider: true, select: () => references.onLibrary(current?.id) },
  ] : context ? [{ label: t('References'), icon: 'quote', divider: true,
    select: () => onReferences({ paper: context, fromLibrary: true, workId: current?.id }) }] : [];
  const citation = current && references?.item(current, read);
  const first = dialog?.works[0];
  const citePaper = dialog?.action === 'bib' ? reading ? paper : context : undefined;
  return <>
    {!!tabs.length && <LibraryTabs session={session} navigation={navigation} narrow={narrow} show={id => {
      readerOpener.current = null; setReveal(id); added(id);
    }}/>}
    {references?.tags && createPortal(<TagSelector request={request} refresh={refresh} tags={allTags} open={tagsOpen} toggle={() => setTagsOpen(!tagsOpen)}
      selected={view.tags} onTags={tags => pick(location, tags)} addPdfs={(files, place) => addPdfs(files, { ...place, projectId })}/>, references.tags)}
    {sidebar?.element && createPortal(<LibraryNav request={request} papers={papers} collections={folders} tags={allTags} duplicates={duplicates} location={location}
      selected={view.tags} onPlace={pick} onTags={tags => pick(location, tags)} refresh={refresh} collect={collect} addPdfs={addPdfs} rename={rename} setRename={setRename}
      emptyTrash={() => show('empty', [])}/>, sidebar.element)}
    <section ref={library} className="library-page library-browser" hidden={!!reading} id={session.id + 'panel-'}
      role={tabs.length && !narrow ? 'tabpanel' : undefined} aria-labelledby={tabs.length && !narrow ? session.id : undefined} aria-label={paper ? t('References') : t('Library')}
      onKeyDown={e => { if (checking && !dialog && e.key === 'Escape' && !e.defaultPrevented && !e.nativeEvent.isComposing) { e.preventDefault(); removed(); } }}>
      {!detail && <header className="library-page-head library-tools">
          {!tabs.length && navigation}
          {references?.check && <button type="button" className="icon-button reference-action" aria-label={t('Check citations')} title={t('Check citations')}
            disabled={references.starting} onClick={references.check}>{references.starting ? <span className="spinner"/> : <Icon name="checklist" size={16}/>}<span>{t('Check citations')}</span></button>}
          {!narrow && !!references?.actions.length && <ActionMenu label={t('More library actions')} className="icon-button" actions={references.actions}/>}
          {!narrow && referenceActions.map(action => <button type="button" className="icon-button reference-action" key={action.label} title={action.label}
            aria-label={action.label} onClick={action.select}><Icon name={action.icon} size={16}/>{action.icon === 'quote' && <span>{action.label}</span>}</button>)}
          <div className="library-import" role="status">{progress}</div>
          {context && <ReferenceMenu total={total} relation={relation} results={references?.filters} cited={references?.cited} actions={narrow ? [...referenceActions, ...(references?.actions ?? [])] : []} change={next => {
            if (next !== relation) reset({ relation: next, ...(mode === 'everything' && { mode: 'fields' }) });
          }}/>}
          {!passages && !(page && !works.length) && <>
            {!context && <div className="library-total" role="status">{total}</div>}
            <SortMenu {...order} onSort={next => {
              setRetain({ reason: 'sort', works: selected }); savePlace(place + ':top', 0);
              if (view.place === 'recent') setRecentSort(next); else setSort(next);
            }}/>
          </>}
          {selected.length > 0 && !narrow && (!showPane || selected.length > 1) && <ActionMenu label={t('More work actions')} actions={actions}/>}
          {find}
          {!blank && adder}
          {narrow && !passages && <button type="button" className="button ghost compact" disabled={!works.length && !checking} onClick={() => {
            select([]); setChecking(!checking);
          }}>{checking ? t('Done') : t('Select')}</button>}
          {!narrow && !passages && <button type="button" className="icon-button" aria-label={hidden ? t('Show item pane') : t('Hide item pane')} title={hidden ? t('Show item pane') : t('Hide item pane')}
            aria-pressed={!hidden} onClick={() => hide(!hidden)}><Icon name="dockRight" size={16}/></button>}
        </header>}
      {checking && <div className="work-filters"><span role="status">{t('{n} selected', { n: selected.length })}</span>
        <ActionMenu label={t('More work actions')} disabled={!selected.length} actions={actions}/></div>}
      {references?.pdfPicker}
      <input ref={files} hidden type="file" multiple accept="application/pdf,.pdf" onChange={e => {
        addPdfs([...e.target.files ?? []]); e.target.value = '';
      }}/>
      <input ref={attach} hidden type="file" accept="application/pdf,.pdf" onChange={e => {
        const file = e.target.files?.[0]; e.target.value = '';
        if (file) void action.run(async () => { await request(workPath(attachTo.current) + '/pdf', { method: 'PUT', body: file }); refresh(); });
      }}/>
      {landing}
      {action.error && <div className="work-error" role="alert">{action.error}<button type="button" onClick={() => action.setError('')}>{t('Dismiss')}</button></div>}
      {unsaved && <div className="work-error" role="alert">{unsaved.error}
        <button type="button" onClick={() => added(unsaved.original.id)}>{unsaved.original.title}</button></div>}
      <div className="library-panel" data-detail={detail || undefined}>
        <div className="library-body" data-passages={passages || undefined} data-pane={showPane || undefined}
          style={{ '--pane-size': size + 'px' } as React.CSSProperties}>
          <section className="library-list-pane" aria-label={t('Works')}>
            {references && !passages && <div className="reference-notices">{references.notices(read)}</div>}
            {tooLong && <div className="work-error" id={queryError} role="status">{t('Search queries can contain up to 1,000 characters.')}</div>}
            {collections.error && <Retry error={t('Couldn’t load collections.')} retry={collections.retry}/>}
            {!passages && (tags.error || scoped.error) && <Retry error={tags.error || scoped.error!} retry={tags.error ? tags.retry : scoped.retry}/>}
            {!!page?.unavailable.length && <span className="work-error">{t('Couldn’t read the bibliography for {papers}.', { papers: page.unavailable.map(item => item.name).join(', ') })}</span>}
            {passages && input.trim() === view.q && !composing && !tooLong && <PassageResults key={JSON.stringify([view.q, projectId])} request={request}
              query={view.q} projectId={projectId ?? ''} revision={revision} importing={importing} onRead={match => {
                if (!match.pdfHash) {
                  opener.current = document.activeElement as HTMLElement;
                  setNoteWork(match.workId);
                  return;
                }
                read({ workId: match.workId, title: match.title, hash: match.pdfHash, noteId: match.noteId, passage: match.stale ? undefined : {
                  page: match.page - 1, marks: match.marks.filter(mark => mark.page === match.page).map(mark => mark.rect),
                } });
              }}/>}
            {!passages && <ImportRows items={arriving} identify={identify} open={id => { select(works.filter(work => work.id === id)); setView(v => ({ ...v, open: id, detail: narrow })); setReveal(id); }}/>}
            {!passages && status && (page && loading ? <span className="work-refresh" role="status"><span className="spinner"/><span className="sr-only">{t('Loading works…')}</span></span> : status)}
            {!passages && page && (works.length ?
              <WorkList references={references} openCitation={onOpenCitation} key={query.toString() + ':' + (result?.id ?? '')} page={page} place={place + ':top'} visible={!detail && !reading}
                compact={narrow} checking={checking} query={view.q} sort={order.sort} projectId={projectId} reveal={reveal} onRevealed={() => setReveal(undefined)}
                retaining={retain?.reason}
                selected={new Set(selected.map(w => w.id))} select={select} colors={colors} read={openPdf} choices={choices}
                toggleTag={name => { if (view.place !== 'trash') void action.run(() => batch(request, '/library/works/tags', {
                  workIds: selected.map(w => w.id), [selected.every(w => w.tags.includes(name)) ? 'remove' : 'tags']: [name],
                }, refresh)); }} more={more} loading={loading || failure}/>
              : !status && !imports.busy && <div className="library-empty works-blank">
                {blank ? <>{t('No works yet')}
                  {!narrow && <span>{t('Drop PDFs here. Papilot finds their details.')}</span>}
                  {adder}
                  {!!zotero.data?.import?.libraries.length && <button type="button" className="button secondary compact" onClick={onImport}>
                    {importing ? t('Importing {done} of {total}…', importing) : t('Import from Zotero')}
                  </button>}</> : filtered ? <>{t('No matching works')}
                  <button type="button" className="button secondary" onClick={() => { setInput(''); pick({}); search.current?.focus(); }}>{t('Clear search and filters')}</button></> : result ? result.empty : relation === 'collected' ? t('No collected works') : t('No works yet')}
              </div>)}
          </section>
          {showPane && <section className="library-detail-pane" ref={pane} aria-label={t('Selected work')}>
            {!overlay && <Divider label={t('Item pane width')} size={size} min={260} max={Math.max(356, innerWidth - 590)} reverse resize={resize}/>}
            {detail && <DetailNavigation onLibrary={references?.onLibrary} id={current?.id} back={() => {
              setNoteWork(undefined); setView(v => ({ ...v, detail: false }));
            }}/>}
            {linked.error && <Retry error={linked.error} retry={linked.retry}/>}
            {noteWork && !current && !linked.error && <span className="spinner"/>}
            {current && !current.trashedAt && view.place !== 'trash' ? <ItemPane key={current.id} request={request} work={current} colors={colors} actions={actions}
                metadata={metadata} papers={!!papers.length} onReferences={showPaper} revision={revision} refresh={refresh} collections={folders}
                cover={citation?.cover} citations={citation?.citations} onRead={note => openPdf(current, note)} choose={chooseCollection} file={() => show('file')}
                pdf={<>
                  {current.pdf ? <button type="button" className="button secondary compact" onClick={() => openPdf(current)}><Icon name="pdf" size={14}/>{t('Open PDF')}</button>
                    : citation ? citation.pdf : <MissingPdf work={current} request={request} refresh={refresh}/>}
                  {context && current.collectedFor.some(p => p.id === projectId) &&
                    <button type="button" className="button secondary compact" onClick={() => show('bib')}>{t('Add to bibliography…')}</button>}
                  {!current.authors.length && online() && <FindDetails find={() => identify([current])}/>}
                </>}/>
              : <>
                <div className="library-count">
                  <span role="status">{selected.length ? t('{n} selected', { n: selected.length }) : !!works.length && t('Select a work to see its details')}</span>
                  {actions.filter(a => view.place === 'trash' || view.place === 'duplicates' && a.id === 'merge' || a.id === 'identify').map(a =>
                    <button key={a.label} type="button" className="button secondary compact" onClick={a.select}>{a.label}</button>)}
                </div>
              </>}
          </section>}
        </div>
      </div>
    </section>
    {dialog && (dialog.action === 'edit' ?
      <EditWorkDialog work={first!} request={request} close={() => { close(); refresh(); }} done={id => {
        close(); setView(v => ({ ...v, open: id })); refresh();
      }}/>
      : dialog.action === 'collect' || dialog.action === 'bib' ? <PaperDialog work={first!} request={request} papers={papers} suggestion={citePaper ?? (!reading && dialog.action === 'bib' ? destination?.paper : undefined)} fixed={!!citePaper}
        collect={dialog.action === 'collect'} close={close} onReferences={showPaper}
        done={cited => { close(); refresh(); if (citePaper && cited) { setInput(''); reset({ ...empty, relation: undefined, open: first!.id, detail: narrow }); } }}/>
      : dialog.action === 'tags' ? <TagsDialog request={request} ids={dialog.works.map(w => w.id)} close={close} onResult={result => {
        if (result.failed.length) {
          const failed = dialog.works.filter(w => result.failed.some(f => f.id === w.id));
          setDialog({ ...dialog, works: failed }); select(failed);
        } else if (checking) setChecking(false);
        refresh();
      }}/>
      : <BatchDialog action={dialog.action} works={dialog.works} request={request} collections={folders ?? []} papers={papers} close={close}
        location={location} refresh={refresh} collect={collect} done={id => { close(); if (id) added(id); else removed(dialog.works); }}/>)}
    {adding && <AddWorkDialog request={request} {...adding} close={() => setAdding(undefined)} added={added}/>}
    {session.mounted.map(tab => {
      const visible = tab.workId === session.active;
      return <div className="library-pdf-panel" id={session.id + 'panel-' + tab.workId} key={tab.workId} hidden={!visible} role={!paper && !narrow ? 'tabpanel' : undefined}
        aria-labelledby={!paper && !narrow ? session.id + tab.workId : undefined}>
        {visible && landing}
        <LibraryReader navigationGuard={visible ? navigationGuard : undefined} confirmEdits={confirmEdits} onReading={onReading} request={request} {...(visible ? reading! : tab)}
          {...references?.reader(tab.workId, tab.hash)} suspended={!visible} tabbed={!paper} revision={revision}
          url={pdfUrl(tab.workId, tab.hash)} back={t('Back to References')} onClose={() => session.select()}
          onTitle={title => session.rename(tab.workId, title)}
          item={work => <ItemPane request={request} work={work} colors={colors} metadata={metadata}
            actions={choices([work], true)} papers={!!papers.length} onReferences={showPaper} collections={folders} refresh={refresh}
            choose={chooseCollection} file={() => show('file', [work])}/>}/>
      </div>;
    })}
  </>;
}

function FindDetails({ find }: { find: () => Promise<string> }) {
  const action = useWorkAction(), [note, setNote] = useState('');
  return <>
    <button type="button" className="button secondary compact" disabled={action.busy} onClick={() => action.run(async () => { setNote(''); setNote(await find()); })}>
      {action.busy ? <span className="spinner"/> : <Icon name="search" size={14}/>}{t('Find details')}</button>
    {(note || action.error) && <span role="status">{action.error || note}</span>}
  </>;
}

function MissingPdf({ request, work, refresh }: Pick<Props, 'request'> & { work: LibraryWork; refresh: () => void }) {
  const picker = useRef<HTMLInputElement>(null), action = useWorkAction();
  const [entry, setEntry] = useState<LibraryEntry>(), [search, setSearch] = useState(0);
  const path = workPath(work.id) + '/pdf/find?' + options();
  const [checking, setChecking] = useState(false), [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController(), { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    async function check(start: boolean) {
      setChecking(true); setError('');
      try {
        const next = await request<LibraryEntry>(path, { method: start ? 'POST' : 'GET', signal });
        if (signal.aborted) return;
        setEntry(next);
        if (next.pdf) refresh();
        else if (next.find === 'waiting' || next.find === 'searching') {
          timer = setTimeout(() => void check(false), 1500);
          return;
        }
      } catch { if (!signal.aborted) setError(t('Couldn’t look for a PDF.')); }
      if (!signal.aborted) setChecking(false);
    }
    void check(search > 0);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [path, search, request]);
  const status = pdfState(entry);
  const add = (files: File[]) => action.run(async () => {
    if (files.length !== 1 || !isPdf(files[0])) throw new Error(t('Choose one PDF file.'));
    await request(workPath(work.id) + '/pdf', { method: 'PUT', body: files[0] });
    refresh();
  });
  return <>
    <input ref={picker} type="file" hidden accept=".pdf,application/pdf" onChange={e => {
      if (e.target.files?.length) void add([...e.target.files]);
      e.target.value = '';
    }}/>
    {entry?.find && entry.find !== 'off' && entry.find !== 'removed' && <span role="status">{status.label}</span>}
    {error && <span role="alert">{error}</span>}
    {online() && <button type="button" className="button secondary compact" disabled={checking || action.busy} onClick={() => setSearch(n => n + 1)}>
      <Icon name="search" size={14}/>{error || (entry?.find && !['off', 'removed', 'waiting', 'searching'].includes(entry.find)) ? t('Retry') : t('Find PDF')}</button>}
    <button type="button" className="button secondary compact" disabled={action.busy} onClick={() => picker.current?.click()} {...fileDrop(add)}><Icon name="plus" size={14}/>{t('Add PDF')}</button>
    {action.error && <span role="alert">{action.error}</span>}
  </>;
}
