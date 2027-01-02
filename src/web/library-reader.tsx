import { lazy, memo, Suspense, useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { getActiveEnvironmentId, type ApiMethod } from './api.ts';
import { ActionMenu, type MenuAction } from './action-menu.tsx';
import { Divider, usePreference } from './library-controls.tsx';
import type { OutlineItem, PdfHandle, PdfPassage, Target } from './pdf-view.tsx';
import { Icon } from './icons.tsx';
import { t } from './i18n.ts';
import { SourceEvidence, type SourceUse } from './evidence-marks.tsx';

import type { Annotation, LibraryNote, LibraryNoteAdd, LibraryNotes, LibraryNoteUndo, LibraryPaper, LibraryWork } from '../shared.ts';
import { EvidenceDialog } from './library-evidence.tsx';
import { fold, PdfThumbnail, Retry, useLibraryRead, useNarrow, workPath } from './library-work.tsx';
import { canonicalGroup, NOTE_GROUPS, type NoteGroup } from '../note-groups.ts';
import { groupName, GroupPicker, groupStyle } from './note-groups.tsx';
import { usePdfNotePosition } from './pdf-suggestion.tsx';
import { isImeComposing } from './composer.ts';
import './library-reader.css';

const PdfView = lazy(() => import('./pdf-view.tsx').then(module => ({ default: module.PdfView })));

/** The work routes, which use every method. */
export type LibraryRequest = <T>(route: string, options?: { method?: ApiMethod; body?: unknown; signal?: AbortSignal }) => Promise<T>;

export interface LibraryReaderProps {
  navigationGuard?: RefObject<((withinPage?: boolean) => boolean) | null>;
  confirmEdits?: () => boolean;
  /** Told when the reader opens and closes. */
  onReading?: (open: boolean) => void;
  /** The work whose reading notes belong with this PDF. */
  workId: string;
  tabbed?: boolean; suspended?: boolean; revision?: number;
  onTitle?: (title: string) => void;
  item: (work: LibraryWork) => ReactNode;
  hash: string; url: string; title: string;
  /** The citation key, when a paper opens the PDF. */
  label?: string;
  paper?: LibraryPaper;
  /** Where the back button leads, as its label. */
  back: string;
  request: LibraryRequest;
  /** Lines to open the PDF at. */
  passage?: PdfPassage;
  /** A reading note to open the PDF at. It wins over passage. */
  noteId?: string;
  showNotes?: boolean;
  startSticky?: boolean;
  /** What a paper cites from this PDF, shown beside its pages. */
  uses?: SourceUse[]; onShow?: (use: SourceUse) => void;
  onClose: () => void;
}

// randomUUID is unavailable over LAN HTTP.
const newId = () => crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0'))
  .join('').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');

export function readingNoteLocation(note: LibraryNote, hash?: string) {
  if (note.placement === null) return;
  const place = note.placement ?? note;
  if (place.pdfHash !== hash) return;
  return place;
}

export function ZoteroOrigin({ note }: { note: LibraryNote }) {
  if (!note.zotero) return null;
  return <small className="reading-origin">{note.zotero.state === 'edited' ? t('Zotero, edited here and no longer synced') : t('Zotero')}{note.zotero.author && <span>{note.zotero.author}</span>}</small>;
}

interface Draft {
  id: string; saved?: LibraryNote; mark: LibraryNoteAdd;
}

function Editor({ draft, layer, busy, error, change, cancel, save }: {
  draft: Draft; layer?: HTMLElement; busy: boolean; error: string; change: (mark: LibraryNoteAdd) => void;
  cancel: () => void; save: () => void;
}) {
  const card = useRef<HTMLFormElement>(null), input = useRef<HTMLTextAreaElement>(null), id = useId();
  const { mark, saved } = draft;
  usePdfNotePosition(card, mark.rect, 324, Boolean(layer), layer, undefined, true);
  useLayoutEffect(() => {
    const field = input.current!;
    field.focus({ preventScroll: true });
    field.setSelectionRange(field.value.length, field.value.length);
  }, []);
  useLayoutEffect(() => {
    const field = input.current!;
    field.style.height = 'auto';
    field.style.height = field.scrollHeight + 'px';
  }, [mark.comment]);
  const required = mark.kind === 'sticky' || (!saved && !mark.group);
  const label = saved ? t('Edit note') : t('Add note');
  return <form className={saved ? 'reading-editor' : 'pdf-note-card reading-editor'} ref={card} aria-label={label} method="post"
    data-detached={!layer || undefined} onSubmit={event => { event.preventDefault(); if (!busy) save(); }}>
    <label className="sr-only" htmlFor={id}>{label}</label>
    <textarea ref={input} id={id} name="comment" className="pdf-note-input" placeholder={t('Write a note…')} rows={2} value={mark.comment}
      required={required} readOnly={busy} aria-describedby={error ? id + '-error' : undefined}
      onChange={event => change({ ...mark, comment: event.target.value })} onKeyDown={event => {
        if (event.key !== 'Enter' || event.shiftKey || window.matchMedia('(pointer: coarse)').matches || isImeComposing(event.nativeEvent)) return;
        event.preventDefault();
        if (!event.repeat) card.current?.requestSubmit();
      }}/>
    {error && <p id={id + '-error'} className="inline-error" role="alert">{error}</p>}
    <div className="pdf-note-tools">
      {!saved && mark.kind !== 'sticky' && <GroupPicker forNote value={mark.group ?? null} disabled={busy}
        onChange={group => change({ ...mark, group: group ?? undefined })}/>}
      {mark.group && <span>{groupName(mark.group)}</span>}
      <span className="pdf-note-tools-space"/>
      <button type="button" className="button ghost compact" disabled={busy} onClick={cancel}>{t('Cancel')}</button>
      <button type="submit" className="button primary compact" disabled={busy || (required && !mark.comment.trim())}>{error ? t('Retry') : t('Save')}</button>
    </div>
  </form>;
}

type View = 'notes' | 'pages' | 'info';
function Sheet({ id, label, close, children }: { id: string; label: string; close: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const sheet = dialog.current!;
    sheet.showModal();
    return () => sheet.close();
  }, []);
  return <dialog id={id} className="reading-sheet" aria-label={label} ref={dialog}
    onCancel={e => { e.preventDefault(); close(); }}
    onClick={e => { if (e.target === dialog.current && e.clientY < dialog.current!.getBoundingClientRect().top) close(); }}>
    {children}
  </dialog>;
}

// One observer per list. Keep the numbered buttons available to keyboard
// navigation, but release canvases as soon as they leave the surrounding area.
function Pages({ source, url, go }: { source: { document: PDFDocumentProxy; page: number }; url: string; go: (page: number) => void }) {
  const list = useRef<HTMLDivElement>(null), [near, setNear] = useState(new Set<number>());
  useLayoutEffect(() => {
    const root = list.current!;
    const observer = new IntersectionObserver(entries => setNear(old => {
      const next = new Set(old);
      for (const entry of entries) {
        const page = Number(entry.target.getAttribute('data-page'));
        if (entry.isIntersecting) next.add(page); else next.delete(page);
      }
      return next;
    }), { root, rootMargin: '300px 0px' });
    for (const button of root.children) observer.observe(button);
    return () => observer.disconnect();
  }, [source.document]);
  useLayoutEffect(() => { list.current?.children[source.page - 1]?.scrollIntoView({ block: 'nearest' }); }, [source.page]);
  return <div className="reading-pages" ref={list}>
    {Array.from({ length: source.document.numPages }, (_, index) => {
      const page = index + 1;
      return <button key={page} type="button" data-page={page} aria-current={page === source.page ? 'page' : undefined}
        aria-label={t('Page {page}', { page })} onClick={() => go(page)}>
        <span>{near.has(page) && <Suspense fallback={null}><PdfThumbnail document={source.document} url={url} width={122} page={page}/></Suspense>}</span>{page}
      </button>;
    })}
  </div>;
}

/** A work's PDF, read in place of the list that opened it. The caller restores its own place and focus. */
export const LibraryReader = memo(function LibraryReader(props: LibraryReaderProps) {
  return <Reader key={JSON.stringify([props.workId, props.hash])} {...props}/>;
}, (before, after) => !!before.suspended && !!after.suspended && before.hash === after.hash && before.workId === after.workId);

function Reader({ workId, hash, url, title, label, paper, back: backLabel, request, passage, noteId, showNotes, startSticky, uses = [], onShow, onClose, onReading, navigationGuard,
  tabbed, suspended, revision, onTitle, item, confirmEdits }: LibraryReaderProps) {
  useEffect(() => {
    onReading?.(true);
    return () => onReading?.(false);
  }, []);
  const mobile = useNarrow();
  const [size, resize] = usePreference('pane', 356), [closed, setClosed] = usePreference('reader-closed', false);
  const [view, setView] = useState<View>('notes');
  const [source, setSource] = useState<{ document: PDFDocumentProxy; page: number }>();
  const [width, setWidth] = useState(0);
  const [query, setQuery] = useState(''), [colors, setColors] = useState<NoteGroup[]>([]);
  const [workRevision, refreshWork] = useState(0);
  const work = useLibraryRead<LibraryWork>(request, suspended ? undefined : workPath(workId), revision + ':' + workRevision);
  const unavailable = tabbed && (work.status === 404 ? t('This work is no longer in the library.')
    : work.data && (work.data.id !== workId ? t('This work was merged into another work.')
      : work.data.trashedAt ? t('This work is in the trash.')
      : work.data.pdf?.hash !== hash ? t('This PDF is no longer attached to the work.') : ''));
  useEffect(() => {
    if (!suspended && work.data && !unavailable && work.data.title !== title) onTitle?.(work.data.title);
  }, [work.data, suspended]);
  const readable = !suspended && !!work.data && !unavailable;
  useEffect(() => {
    if (readable) void request(workPath(workId) + '/read', { method: 'POST' }).catch(() => {});
  }, [workId, request, readable]);
  const [outline, setOutline] = useState<OutlineItem[]>([]), [section, setSection] = useState(-1);
  const [group, setGroup] = useState<NoteGroup | null>(null), [region, setRegion] = useState(false);
  const [list, setList] = useState<LibraryNotes>(), [loadError, setLoadError] = useState(false);
  const [draft, setDraft] = useState<Draft>(), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [active, setActive] = useState(''), [attempt, setAttempt] = useState(0);
  // Beside the page where there is room, over it elsewhere. Until the reader chooses, the last choice decides.
  const floating = mobile || width < size + 540, [open, setOpen] = useState<boolean | undefined>(showNotes || undefined);
  const beside = !suspended && (open ?? (!floating && !closed));
  const wasFloating = useRef<boolean>(undefined);
  useLayoutEffect(() => {
    if (!width) return;
    if (wasFloating.current !== undefined && wasFloating.current !== floating && !draft?.saved) setOpen(undefined);
    wasFloating.current = floating;
  }, [floating, width]);
  const cards = useRef<HTMLOListElement>(null);
  const trigger = useRef<HTMLButtonElement>(null), root = useRef<HTMLElement>(null), panelId = useId();
  const pdf = useRef<PdfHandle | null>(null), focused = useRef(false), shown = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    // A hidden tab has no width. Keep the last one, so that it opens as it was.
    const measure = () => { if (root.current?.clientWidth) setWidth(root.current.clientWidth); };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(root.current!);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (suspended) {
      setDraft(undefined); setError(''); setEvidence(undefined); shown.current = undefined;
      setOpen(undefined);
    }
  }, [suspended]);
  const path = workPath(workId), base = path + '/notes';
  const pending = useRef<AbortController | null>(null);
  const load = useCallback(async () => {
    pending.current?.abort();
    const controller = pending.current = new AbortController();
    setLoadError(false);
    try {
      const result = await request<LibraryNotes>(base, { signal: controller.signal });
      if (controller.signal.aborted) return;
      setList(result);
      return result;
    } catch { if (!controller.signal.aborted) setLoadError(true); }
  }, [base, request, workId]);
  useEffect(() => {
    if (!suspended) void load();
    return () => pending.current?.abort();
  }, [load, suspended]);
  useEffect(() => {
    if (suspended || busy || draft) return;
    const refresh = () => { void load(); refreshWork(n => n + 1); };
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [load, suspended, busy, draft]);
  const undo = list?.undo;
  useEffect(() => {
    if (!undo) return;
    const timer = setTimeout(() => setList(current => current?.undo === undo ? { ...current, undo: undefined } : current), Math.max(0, undo.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [undo]);

  const back = useCallback((button: HTMLButtonElement | null) => { if (button && !focused.current) { focused.current = true; button.focus(); } }, []);
  const notes = list?.notes ?? [];
  const [evidence, setEvidence] = useState<LibraryNote>(), [recorded, setRecorded] = useState('');
  useEffect(() => {
    if (!recorded) return;
    const timer = setTimeout(() => setRecorded(''), 2500);
    return () => clearTimeout(timer);
  }, [recorded]);
  const papers = work.data?.citedBy ?? [];
  const markers = notes.flatMap((note, index) => {
    const place = readingNoteLocation(note, hash);
    if (!place) return [];
    const mark: Annotation = { ...note, ...place, projectId: '', source: null, key: hash, kind: note.kind === 'sticky' ? 'point' : undefined,
      rects: note.kind === 'note' ? place.rects : undefined };
    return [{ note: mark, number: index + 1 }];
  });

  const reader = useCallback((handle: PdfHandle | null) => {
    pdf.current = handle;
    if (!handle || suspended || !passage?.marks.length || noteId || shown.current) return;
    shown.current = 'passage';
    const rects = passage.marks;
    handle.showPlace(passage.page, [Math.min(...rects.map(r => r[0])), Math.min(...rects.map(r => r[1])), Math.max(...rects.map(r => r[2])), Math.max(...rects.map(r => r[3]))], { keep: true });
  }, [passage, noteId, suspended]);
  useEffect(() => {
    if (suspended || !noteId || !list || shown.current === noteId) return;
    shown.current = noteId;
    setActive(noteId); setReveal(noteId); clearFilters(); setView('notes');
    if (!floating || !markers.some(entry => entry.note.id === noteId)) setOpen(true);
  }, [noteId, list, markers, suspended]);
  const [reveal, setReveal] = useState<string>();

  function clearFilters() { setQuery(''); setColors([]); }
  useLayoutEffect(() => {
    cards.current?.querySelector('[data-active]')?.scrollIntoView({ block: 'nearest' });
  }, [active, beside, view, list, draft?.id]);
  function openPanel() { setOpen(true); if (!floating) setClosed(false); void load(); }
  function closePanel() {
    if (draft?.saved && !canLeave()) return;
    if (draft?.saved) cancel();
    setOpen(false); if (!floating) setClosed(true);
    trigger.current?.focus({ preventScroll: true });
  }
  function cancel() {
    setDraft(undefined); setError(''); setActive('');
    const marker = root.current?.querySelector<HTMLButtonElement>('.note-tag.active');
    if (marker) marker.focus({ preventScroll: true }); else pdf.current?.focus();
  }
  const dirty = draft && (draft.saved ? draft.mark.comment !== draft.saved.comment || draft.mark.group !== draft.saved.group : Boolean(draft.mark.comment || error));
  function canLeave() {
    return !busy && (!dirty || window.confirm(t('Discard this unsaved note?')));
  }
  // Pending navigation may reuse a confirmation only while this draft is unchanged.
  useImperativeHandle(navigationGuard, () => withinPage => canLeave() && (withinPage || !confirmEdits || confirmEdits()), [draft, busy, dirty, confirmEdits]);
  useEffect(() => {
    if (suspended || !draft && !beside) return;
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || isImeComposing(event) || (event.target as Element)?.closest?.('[role="menu"],[popover],dialog')) return;
      if ((event.target as Element)?.closest?.('.reading-item :is(input,textarea,select)')) return;
      if (!draft && !floating) return;
      event.preventDefault();
      if (draft) { if (!busy) cancel(); }
      else closePanel();
    }
    function unload(event: BeforeUnloadEvent) { event.preventDefault(); event.returnValue = true; }
    if (dirty || busy) window.addEventListener('beforeunload', unload);
    window.addEventListener('keydown', escape, true);
    return () => {
      window.removeEventListener('beforeunload', unload);
      window.removeEventListener('keydown', escape, true);
    };
  }, [draft, beside, dirty, busy, suspended, floating]);

  // Keep the author's edits. A retry and a newly opened editor must both
  // start from the revision we read after the conflict.
  async function refreshConflict(cause: unknown) {
    if ((cause as { status?: number }).status !== 409) return;
    const current = await load();
    setDraft(previous => {
      const saved = previous?.saved;
      const latest = current?.notes.find(item => item.id === saved?.id);
      if (!previous || !saved || !latest) return previous;
      const { mark } = previous;
      return { ...previous, saved: latest, mark: { ...mark,
        comment: mark.comment === saved.comment ? latest.comment : mark.comment,
        group: mark.group === saved.group ? latest.group : mark.group,
      } };
    });
  }
  async function save(value: Draft) {
    if (busy) return;
    setBusy(true); setError('');
    const { mark, id, saved } = value;
    try {
      if (saved) await request(base + '/' + id + '?updatedAt=' + saved.updatedAt, { method: 'PATCH', body: { comment: mark.comment, group: mark.group ?? null } });
      else await request(base + '?requestId=' + id, { method: 'POST', body: mark });
      setDraft(undefined);
      setActive(id);
      pdf.current?.focus();
      await load();
    } catch (cause) {
      setDraft(value);
      await refreshConflict(cause);
      setError(cause instanceof Error ? cause.message : t('Couldn’t save the note.'));
    } finally { setBusy(false); }
  }
  async function removeOrRestore(note: LibraryNote | LibraryNoteUndo, restore: boolean) {
    if (busy || (!restore && !canLeave())) return;
    setBusy(true); setError('');
    try {
      await request(base + '/' + note.id + (restore ? '/restore' : '') + '?updatedAt=' + note.updatedAt, { method: restore ? 'POST' : 'DELETE' });
      cancel();
      await load();
    } catch (cause) {
      await refreshConflict(cause);
      setError(cause instanceof Error ? cause.message : t('Couldn’t update the note.'));
    }
    finally { setBusy(false); }
  }

  function create(target: Target, color: NoteGroup | null) {
    if (draft || busy) return;
    const { page, rect, rects, quote, point } = target;
    const next: Draft = { id: newId(), mark: { pdfHash: hash, kind: point ? 'sticky' : rects.length ? 'note' : 'region',
      page, rect, rects, quote: point ? '' : quote, comment: '', group: color ?? undefined } };
    setActive(''); setError('');
    if (color) void save(next); else setDraft(next);
  }
  function choose(note: LibraryNote, edit: boolean) {
    if (!canLeave()) return;
    const place = readingNoteLocation(note, hash);
    setActive(note.id); setDraft(undefined); setError(''); setRegion(false);
    if (floating && place && !edit) setOpen(false);
    if (!place || edit) {
      clearFilters(); setView('notes'); setOpen(true);
      const { id, kind, comment, quote, group } = note;
      const { pdfHash, page, rect, rects } = place ?? note;
      setDraft({ id, saved: note, mark: { pdfHash, page, rect, rects, kind, comment, quote, group } });
    }
    if (place && !edit) { setReveal(note.id); pdf.current?.focus(); }
    return true;
  }

  // An open editor without edits follows its note, which can change or go elsewhere.
  useEffect(() => {
    if (!list || !draft?.saved || dirty || busy) return;
    const latest = list.notes.find(note => note.id === draft.id);
    if (!latest) cancel(); else if (latest.updatedAt !== draft.saved.updatedAt) choose(latest, true);
  }, [list]);

  const editor = (layer?: HTMLElement) => draft && <Editor key={draft.id} draft={draft} layer={layer}
    busy={busy} error={error} change={mark => { setDraft({ ...draft, mark }); setError(''); }}
    save={() => void save(draft)} cancel={cancel}/>;
  const colorOf = (note: LibraryNote) => note.group && canonicalGroup(note.group);
  const available = NOTE_GROUPS.filter(group => colors.includes(group) || notes.some(note => colorOf(note) === group));
  const search = fold(query.trim());
  const filtered = notes.filter(note => draft?.id === note.id || ((!colors.length || colors.some(group => colorOf(note) === group))
    && (!search || fold(note.quote + ' ' + note.comment).includes(search))));
  // A concurrent delete can remove the card underneath a failed save.
  // Keep the author's text accessible until they explicitly discard it.
  if (draft?.saved && !filtered.some(note => note.id === draft.id)) filtered.unshift(draft.saved);
  function noteActions(note: LibraryNote): MenuAction[] {
    const editing = draft?.id === note.id;
    const disabled = busy || !!draft && !editing;
    const current = editing ? draft.mark.group : note.group;
    return [
      { label: t('Edit note'), icon: 'pencil', disabled: disabled || editing, select: () => choose(note, true) },
      ...[...NOTE_GROUPS, undefined].map(group => ({
        id: group ?? 'none', label: group ? groupName(group) : t('Individual notes'), disabled,
        icon: <i className="reading-swatch" style={groupStyle(group)}/>, checked: (current && canonicalGroup(current)) === group,
        select: () => {
          if (editing) { setDraft({ ...draft, mark: { ...draft.mark, group } }); setError(''); }
          else if (current !== group) {
            void save({ id: note.id, saved: note, mark: { ...note, group } });
          }
        },
      })),
      ...(readingNoteLocation(note, hash) && (paper || papers.length) ? [{
        label: recorded === note.id ? t('Evidence saved') : t('Use as evidence…'), icon: 'quote', disabled: disabled || !!dirty,
        select: () => setEvidence(note),
      }] : []),
      { label: t('Delete note'), icon: 'trash', danger: true, disabled, select: () => void removeOrRestore(note, false) },
    ];
  }
  function showView(next: View) {
    if (next === view) return;
    if (draft?.saved && !canLeave()) return;
    if (draft?.saved) cancel();
    setView(next);
  }
  const views: Record<View, string> = { notes: t('Notes'), pages: t('Thumbnails'), info: t('Info') };
  const keys = Object.keys(views) as View[];
  const panel = <div className="reading-pane">
    {!floating && <Divider label={t('Item pane width')} size={size} min={260} max={Math.max(356, width - 540)} reverse resize={resize}/>}
    <div className="reading-head panel-strip">
      <div className="panel-tabs" role="tablist" aria-label={title} onKeyDown={event => {
        const step = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
        if (!step) return;
        event.preventDefault();
        const next = (keys.indexOf(view) + step + keys.length) % keys.length;
        showView(keys[next]);
        event.currentTarget.querySelectorAll<HTMLElement>('[role=tab]')[next].focus();
      }}>
        {keys.map(key => <span className="panel-tab" role="presentation" key={key} data-selected={key === view || undefined}>
          <button type="button" role="tab" aria-selected={key === view} tabIndex={key === view ? 0 : -1} onClick={() => showView(key)}>{views[key]}</button>
        </span>)}
      </div>
      {view === 'notes' && markers.length > 0 && <a className="icon-button" href={'/api' + path + '/pdfs/' + hash + '/annotated'} download
        aria-label={t('Export PDF with notes')} title={t('Export PDF with notes')}><Icon name="download" size={16}/></a>}
      <button type="button" className="icon-button" aria-label={t('Close notes')} title={t('Close')} onClick={closePanel}><Icon name="close" size={16}/></button>
    </div>
    {view === 'info' ? <div className="reading-item">{work.error ? <Retry error={work.error} retry={work.retry}/> : work.data ? item(work.data) : <span className="spinner"/>}</div>
      : view === 'pages' ? source && <Pages source={source} url={url} go={page => { pdf.current?.goToPage(page); if (floating) closePanel(); }}/> : <>
      {loadError ? <p role="alert" className="reading-message">{t('Couldn’t load notes.')} <button type="button" onClick={load}>{t('Retry')}</button></p>
        : !list ? <p role="status" className="reading-message">{t('Loading notes…')}</p> : !filtered.length &&
          <p className="reading-message">{notes.length ? t('No matching notes') : t('No notes yet')}</p>}
      {error && !draft && !undo && <p role="alert" className="reading-message">{error}</p>}
      <ol role="list" className="reading-list" ref={cards}>
        {filtered.map(note => {
          const place = readingNoteLocation(note, hash), number = notes.indexOf(note) + 1;
          const kind = note.kind === 'sticky' ? t('Sticky note') : note.kind === 'region' ? t('Region') : t('Highlight');
          const editing = draft?.id === note.id, color = editing ? draft.mark.group : note.group;
          const quote = note.quote || note.kind === 'region' && t('Marked region');
          return <li key={note.id} style={groupStyle(color)} data-active={active === note.id || undefined}>
            <button type="button" className="reading-row" aria-current={active === note.id || undefined} onClick={() => choose(note, false)}>
              <span className="note-head">
                {number > 0 && <span className="note-number">{number}</span>}
                <span className="sr-only">{kind}{color && ', ' + groupName(color)}</span>
                <span className="note-where">{place ? t('Page {n}', { n: place.page + 1 }) : t('Location unavailable')}</span>
              </span>
              {quote && <span className="note-quote"><span className="note-quote-text">{quote}</span></span>}
              {!editing && note.comment && <span className="reading-comment">{note.comment}</span>}
              <ZoteroOrigin note={note}/>
            </button>
            <ActionMenu label={t('Note actions')} actions={noteActions(note)}/>
            {editing && editor()}
          </li>;
        })}
      </ol>
      {notes.length > 0 && <div className="reading-filter">
        {!!available.length && <div>{available.map(group => <button type="button" key={group} title={groupName(group)}
          aria-label={groupName(group)} aria-pressed={colors.includes(group)} onClick={() => setColors(old => old.includes(group)
            ? old.filter(g => g !== group) : [...old, group])}><i className="reading-swatch" style={groupStyle(group)}/></button>)}</div>}
        <input type="search" value={query} placeholder={t('Search notes')} aria-label={t('Search notes')} onChange={event => setQuery(event.target.value)}/>
      </div>}
    </>}
  </div>;
  const failure = unavailable || (work.error && !work.data);
  return <section ref={root} className="library-reader" aria-label={t('PDF of {key}', { key: label ?? title })}
    style={{ '--pane-size': size + 'px' } as React.CSSProperties}
    onPaste={event => event.stopPropagation()} onContextMenu={event => event.stopPropagation()}>
    {failure && !draft && tabbed ? <div className="library-empty">
      <Retry error={unavailable || work.error!} retry={work.retry}/>
    </div> : <>
      <Suspense fallback={<p className="library-empty" role="status">{t('Opening the PDF…')}</p>}>
        <PdfView key={attempt} ref={reader} place={'pdf:library:' + getActiveEnvironmentId() + ':' + workId + ':' + hash} url={url} pdfKey={hash} notes={markers} active={active}
          revealNote={reveal} onNoteShown={() => setReveal(undefined)} region={region} setRegion={setRegion} group={group} onGroupChange={setGroup}
          onCreate={async () => {}} onSelect={mark => { const note = notes.find(n => n.id === mark.id); if (note) choose(note, true); }}
          markingDisabled={Boolean(draft || busy)} suspended={suspended || mobile && beside}
          reading={{
            startSticky, mark: create, retry: () => setAttempt(attempt + 1), onPage: (document, page) => setSource({ document, page }),
            draft: draft && !draft.saved ? { ...draft.mark, rects: draft.mark.rects ?? [], point: draft.mark.kind === 'sticky' } : undefined,
            editor: draft && !draft.saved ? layers => editor(layers.get(draft.mark.page + 1)) : undefined,
          }}
          outline={outline} section={section} onOutline={setOutline} onSection={setSection} passage={passage}
          margin={uses.length ? page => <SourceEvidence uses={uses.filter(use => use.page === page)} onShow={onShow}/> : undefined}
          lead={<>
            {!tabbed && <div className="library-reader-lead"><button ref={back} type="button" className="icon-button" aria-label={backLabel} title={backLabel}
              onClick={() => { if (canLeave()) onClose(); }}><Icon name="arrowLeft" size={16}/></button>{label && <code>{label}</code>}<span title={title}>{title}</span></div>}
          </>}
          tools={<button type="button" ref={trigger} className={'reading-toggle icon-button' + (beside ? ' active' : '')} aria-expanded={beside} aria-controls={beside ? panelId : undefined}
            aria-label={list ? t('Notes ({n})', { n: notes.length }) : t('Notes')} title={t('Notes')} onClick={() => { if (beside) closePanel(); else openPanel(); }}>
            <Icon name="notes" size={16}/>{notes.length > 0 && <span className="notes-count" aria-hidden="true">{notes.length}</span>}</button>}/>
      </Suspense>
      {beside && (mobile ? <Sheet id={panelId} label={views[view]} close={closePanel}>{panel}</Sheet>
        : <aside id={panelId} className="reading-right" data-overlay={floating || undefined} aria-label={views[view]}>{panel}</aside>)}
    </>}
    {evidence && <EvidenceDialog note={evidence} hash={hash} paper={paper} papers={papers} request={request} refresh={() => void load()} close={() => setEvidence(undefined)}
      saved={() => { setRecorded(evidence.id); setEvidence(undefined); }}/>}
    {undo && !draft && <div className="pdf-suggestion-undo" role="status">{t('Note deleted.')}
      <button type="button" disabled={busy} onClick={() => void removeOrRestore(undo, true)}>{t('Undo')}</button>{error && <p role="alert">{error}</p>}</div>}
  </section>;
}
