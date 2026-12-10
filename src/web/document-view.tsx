import {
  forwardRef, memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type ReactNode,
} from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { GROUP_COLORS, NOTE_GROUPS, canonicalGroup, type NoteGroup } from '../note-groups.ts';
import type { Annotation, InFlightMark, MarkKind } from '../shared.ts';
import { sourceLines, withoutFrontMatter } from '../../engine/src/web/markdown-source.ts';
import { sendsMessage } from './composer.ts';
import { t } from './i18n.ts';
import { Icon } from './icons.tsx';
import { hasMath, normalizeMath, urlTransform, useMath } from './markdown.tsx';
import { NoteQuote, markText } from './note-content.tsx';

type Lines = [number, number];
type Box = { left: number; top: number; width: number; height: number };

export interface DocumentNoteActions {
  has: (id: string) => boolean;
  toggle: (note: Annotation) => void;
  remove: (note: Annotation) => Promise<void>;
  edit: (note: Annotation, comment: string) => Promise<void>;
  regroup: (note: Annotation, group: NoteGroup | null) => Promise<void>;
  onEditing: (editing: boolean) => void;
  disabled: boolean;
}

export interface DocumentViewHandle {
  goToNote: (note: Annotation) => void;
  save: () => Promise<boolean>;
}

export interface DocumentNoteCreate {
  buildKey: string;
  lines: Lines;
  quote: string;
  comment: string;
  group?: NoteGroup;
  kind?: MarkKind;
  quoteInTask?: boolean;
}

/** The block's source lines in the editor's terms: a 0-based start and an exclusive end. */
export function blockLines(element: Element | null): Lines | null {
  const match = /^(\d+)-(\d+)$/.exec(element?.closest('[data-line]')?.getAttribute('data-line') ?? '');
  return match ? [Number(match[1]) - 1, Number(match[2])] : null;
}

/** True when `src` is a relative path beside the Markdown document. */
export function isLocalAssetPath(src: string | undefined): src is string {
  const trimmed = src?.trim() ?? '';
  return Boolean(trimmed) && !trimmed.startsWith('/') && !trimmed.startsWith('\\') && !trimmed.startsWith('//') && !trimmed.startsWith('#') && !/^[a-z][a-z\d+.-]*:/i.test(trimmed);
}

function DocumentImage({ src, alt, title, resolve }: { src?: string; alt?: string; title?: string; resolve?: (src: string) => string | null }) {
  const url = src && resolve ? resolve(src) : null;
  const [broken, setBroken] = useState(false);
  useEffect(() => { setBroken(false); }, [url]);
  if (!url || broken) return <span className="document-image">{alt || ''}</span>;
  return <img src={url} alt={alt ?? ''} title={title} loading="lazy" decoding="async" onError={() => setBroken(true)}/>;
}

function buildComponents(resolveAsset?: (src: string) => string | null): Components {
  return {
    // Relative links point beside the author's file, which is not served.
    a: ({ href, children, title, node: _node, ...rest }) => !href || !/^(?:https?:\/\/|mailto:|#)/i.test(href) ? <>{children}</> : href.startsWith('#')
      ? <a href={href} title={title} {...rest}>{children}</a>
      : <a href={href} title={title} target="_blank" rel="noopener noreferrer" {...rest}>{children}</a>,
    img: ({ src, alt, title }) => <DocumentImage src={src} alt={alt} title={title} resolve={resolveAsset}/>,
  };
}

const defaultComponents = buildComponents();
const linesPlugin = sourceLines(), rehypeLines = [linesPlugin];

/** A Markdown document, rendered the way agent replies are: raw HTML stays
 *  text, local images resolve through the server, and mathematics is typeset
 *  once KaTeX has loaded. */
export const DocumentPage = memo(function DocumentPage({ text, assetUrl }: { text: string; assetUrl?: (src: string) => string | null }) {
  const math = useMath(hasMath(text));
  const remarkPlugins = useMemo(() => math ? [remarkGfm, ...math.remark] : [remarkGfm], [math]);
  const rehypePlugins = useMemo(() => math ? [...math.rehype, linesPlugin] : rehypeLines, [math]);
  const components = useMemo(() => assetUrl ? buildComponents(assetUrl) : defaultComponents, [assetUrl]);
  const source = withoutFrontMatter(text.replace(/\r\n?/g, '\n'));
  return <ReactMarkdown remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins} urlTransform={urlTransform} components={components}>{math ? normalizeMath(source, true) : source}</ReactMarkdown>;
});

function blockRange1Based(element: Element): Lines | null {
  const match = /^(\d+)-(\d+)$/.exec(element.getAttribute('data-line') ?? '');
  return match ? [Number(match[1]), Number(match[2])] : null;
}

function elementOf(node: Node | null): Element | null {
  return node?.nodeType === 1 ? node as Element : node?.parentElement ?? null;
}

/** 1-based inclusive source line range covered by a DOM selection inside `article`. */
function selectionLines(article: HTMLElement, range: Range): Lines | null {
  let start = Infinity, end = 0;
  for (const block of article.querySelectorAll('[data-line]')) {
    if (block.querySelector('[data-line]')) continue;
    try {
      if (!range.intersectsNode(block)) continue;
    } catch { continue; }
    const span = blockRange1Based(block);
    if (!span) continue;
    start = Math.min(start, span[0]);
    end = Math.max(end, span[1]);
  }
  if (end >= start && Number.isFinite(start)) return [start, end];
  const from = elementOf(range.startContainer)?.closest('[data-line]');
  const to = elementOf(range.endContainer)?.closest('[data-line]');
  const a = from ? blockRange1Based(from) : null, b = to ? blockRange1Based(to) : null;
  if (a && b) return [Math.min(a[0], b[0]), Math.max(a[1], b[1])];
  return a ?? b;
}

function mergeRects(raw: Box[]): Box[] {
  const sorted = raw.filter(r => r.width > 1 && r.height > 1).sort((a, b) => a.top - b.top || a.left - b.left);
  const merged: Box[] = [];
  for (const r of sorted) {
    const prev = merged.at(-1);
    if (prev && Math.abs(prev.top - r.top) < Math.min(prev.height, r.height) * 0.6 && r.left <= prev.left + prev.width + 6) {
      const right = Math.max(prev.left + prev.width, r.left + r.width);
      const bottom = Math.max(prev.top + prev.height, r.top + r.height);
      prev.left = Math.min(prev.left, r.left);
      prev.top = Math.min(prev.top, r.top);
      prev.width = right - prev.left;
      prev.height = bottom - prev.top;
    } else merged.push({ ...r });
  }
  return merged;
}

function rectRelativeTo(rect: DOMRect, origin: DOMRect): Box {
  return { left: rect.left - origin.left, top: rect.top - origin.top, width: rect.width, height: rect.height };
}

/** Finds a quote inside `blocks` using whitespace-collapsed text matching so
 *  highlights span across inline emphasis, links or code without touching the DOM. */
function findQuoteRange(blocks: Element[], quote: string): Range | null {
  const needle = quote.replace(/\s+/g, ' ').trim();
  if (!needle) return null;
  let flat = '';
  const map: { node: Text; offset: number }[] = [];
  let pendingSpace: { node: Text; offset: number } | null = null;
  for (const block of blocks) {
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    for (let current = walker.nextNode() as Text | null; current; current = walker.nextNode() as Text | null) {
      // Skip KaTeX's hidden MathML subtree so highlight rects align with visible glyphs.
      if (current.parentElement?.closest('.katex-mathml')) continue;
      const value = current.nodeValue ?? '';
      for (let i = 0; i < value.length; i++) {
        if (/\s/.test(value[i])) {
          if (flat.length && !pendingSpace) pendingSpace = { node: current, offset: i };
        } else {
          if (pendingSpace) { flat += ' '; map.push(pendingSpace); pendingSpace = null; }
          flat += value[i];
          map.push({ node: current, offset: i });
        }
      }
    }
    if (flat.length && !pendingSpace && map.length) pendingSpace = map.at(-1)!;
  }
  let at = flat.indexOf(needle);
  if (at < 0) at = flat.toLowerCase().indexOf(needle.toLowerCase());
  if (at < 0 || at + needle.length > map.length) return null;
  const start = map[at], end = map[at + needle.length - 1];
  const range = document.createRange();
  try {
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, Math.min(end.node.length, end.offset + 1));
    return range;
  } catch { return null; }
}

interface PlacedNote {
  note: Annotation;
  number: number;
  rects: Box[];
  anchor: Box;
  badgeTop: number;
  inFlight?: InFlightMark;
}

function placeNote(article: HTMLElement, origin: DOMRect, note: Annotation): { rects: Box[]; anchor: Box } | null {
  const span = note.source?.lines;
  const blocks: Element[] = [];
  if (span) {
    for (const block of article.querySelectorAll('[data-line]')) {
      if (block.querySelector('[data-line]')) continue;
      const lines = blockRange1Based(block);
      if (lines && lines[0] <= span[1] && lines[1] >= span[0]) blocks.push(block);
    }
  }
  const searchIn = blocks.length ? blocks : [article];
  const range = note.quote ? findQuoteRange(searchIn, note.quote) : null;
  let rects: Box[] = [];
  if (range) {
    rects = mergeRects(Array.from(range.getClientRects()).map(r => rectRelativeTo(r, origin)));
  }
  if (!rects.length && blocks.length) {
    rects = mergeRects(blocks.map(block => rectRelativeTo(block.getBoundingClientRect(), origin)));
  }
  if (!rects.length) return null;
  const left = Math.min(...rects.map(r => r.left)), top = Math.min(...rects.map(r => r.top));
  const right = Math.max(...rects.map(r => r.left + r.width)), bottom = Math.max(...rects.map(r => r.top + r.height));
  return { rects, anchor: { left, top, width: right - left, height: bottom - top } };
}

function noteColorStyle(group?: NoteGroup): CSSProperties | undefined {
  if (!group) return undefined;
  const canonical = canonicalGroup(group);
  return { '--note-color': GROUP_COLORS[canonical], '--note-ink': canonical === 'yellow' ? '#422f00' : '#fff' } as CSSProperties;
}

function groupLabel(group: NoteGroup): string {
  switch (canonicalGroup(group)) {
    case 'yellow': return t('Yellow');
    case 'green': return t('Green');
    case 'purple': return t('Purple');
    case 'orange': return t('Orange');
    case 'red': return t('Red');
  }
}

function noteLinesLabel(note: Annotation) {
  if (!note.source) return t('Document');
  const [start, end] = note.source.lines;
  return `${note.source.file}:${start}${end !== start ? `–${end}` : ''}`;
}

interface SelectionDraft {
  buildKey: string;
  lines: Lines;
  quote: string;
  anchor: Box;
  rects: Box[];
}

/** The manuscript of a Markdown document. Clicking a block opens its lines in
 *  the source editor; selecting text lets the reader attach notes that go to
 *  agents with the exact source lines and quoted text. */
export const DocumentView = forwardRef<DocumentViewHandle, {
  projectId?: string;
  load: (key: string) => Promise<{ text: string }>;
  buildKey: string;
  lead: ReactNode;
  tools: ReactNode;
  onSource?: (lines: Lines) => void;
  notes?: { note: Annotation; number: number }[];
  inFlightMarks?: InFlightMark[];
  active?: string;
  revealNote?: string;
  onNoteShown?: (id: string) => void;
  onSelect?: (note: Annotation) => void;
  onDeselect?: () => void;
  onCreate?: (draft: DocumentNoteCreate) => Promise<void>;
  noteActions?: DocumentNoteActions;
  onOpenTask?: (id: string) => void;
}>(function DocumentView({
  projectId, load, buildKey, lead, tools, onSource,
  notes = [], inFlightMarks = [], active = '', revealNote, onNoteShown, onSelect, onDeselect, onCreate, noteActions, onOpenTask,
}, ref) {
  const [text, setText] = useState<string | null>(null), [error, setError] = useState('');
  const [passage, setPassage] = useState<Lines | null>(null);
  const article = useRef<HTMLElement>(null), scroll = useRef<HTMLDivElement>(null), wrap = useRef<HTMLDivElement>(null);
  const [placed, setPlaced] = useState<PlacedNote[]>([]);
  const [selection, setSelection] = useState<SelectionDraft | null>(null);
  const [composing, setComposing] = useState<(SelectionDraft & { kind?: MarkKind; group?: NoteGroup }) | null>(null);
  const [composeText, setComposeText] = useState(''), [composeBusy, setComposeBusy] = useState(false), [composeError, setComposeError] = useState('');
  const [editingActive, setEditingActive] = useState(false), [activeDraft, setActiveDraft] = useState(''), [activeBusy, setActiveBusy] = useState(false), [activeError, setActiveError] = useState('');
  const [flashId, setFlashId] = useState('');
  const popoverRef = useRef<HTMLElement>(null);
  const dismissedOnPointerDown = useRef(false);
  const revealedRef = useRef('');
  const composeInput = useRef<HTMLTextAreaElement>(null), editInput = useRef<HTMLTextAreaElement>(null);

  const assetUrl = useMemo(() => projectId ? (src: string) => isLocalAssetPath(src) ? `/api/projects/${projectId}/manuscript/asset?path=${encodeURIComponent(src)}&v=${encodeURIComponent(buildKey)}` : null : undefined, [projectId, buildKey]);

  useEffect(() => {
    setSelection(null);
    let current = true;
    load(buildKey).then(value => { if (current) { setText(value.text); setError(''); } },
      failure => { if (current) setError(failure instanceof Error ? failure.message : String(failure)); });
    return () => { current = false; };
  }, [buildKey]);

  useEffect(() => {
    const root = article.current;
    if (!root) return;
    for (const block of root.querySelectorAll('.source-passage')) block.classList.remove('source-passage');
    if (!passage) return;
    const [start, end] = passage;
    // The innermost blocks only: a list item, not its whole list.
    for (const block of root.querySelectorAll('[data-line]')) {
      const lines = blockLines(block);
      if (lines && lines[0] < end && lines[1] > start && !block.querySelector('[data-line]')) block.classList.add('source-passage');
    }
  }, [text, passage?.[0], passage?.[1]]);

  const currentNotes = useMemo(() => notes.filter(({ note }) => note.key === buildKey), [notes, buildKey]);
  const currentInFlight = useMemo(() => inFlightMarks.filter(mark => mark.note.key === buildKey), [inFlightMarks, buildKey]);

  // Measure highlight boxes relative to the rendered article without mutating React's DOM.
  const measureNotes = useCallback(() => {
    const root = article.current;
    if (!root || text === null) { setPlaced([]); return; }
    const origin = root.getBoundingClientRect();
    if (!origin.width) return;
    const next: PlacedNote[] = [];
    for (const { note, number } of currentNotes) {
      const box = placeNote(root, origin, note);
      if (box) next.push({ note, number, badgeTop: box.anchor.top, ...box });
    }
    for (const mark of currentInFlight) {
      const box = placeNote(root, origin, mark.note);
      if (box) next.push({ note: mark.note, number: 0, badgeTop: box.anchor.top, inFlight: mark, ...box });
    }
    // Keep margin badges from stacking on top of each other when notes share a line.
    const gap = window.matchMedia('(pointer: coarse)').matches ? 36 : 28;
    const order = next.map((item, index) => ({ index, top: item.anchor.top })).sort((a, b) => a.top - b.top || a.index - b.index);
    let minTop = -Infinity;
    for (const entry of order) {
      const top = Math.max(entry.top, minTop);
      next[entry.index].badgeTop = top;
      minTop = top + gap;
    }
    setPlaced(next);
  }, [text, currentNotes, currentInFlight]);

  useLayoutEffect(() => {
    measureNotes();
    const root = article.current;
    if (!root) return;
    let frame = 0;
    const schedule = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(measureNotes); };
    const observer = new ResizeObserver(schedule);
    observer.observe(root);
    root.addEventListener('load', schedule, true);
    window.addEventListener('resize', schedule);
    return () => { cancelAnimationFrame(frame); observer.disconnect(); root.removeEventListener('load', schedule, true); window.removeEventListener('resize', schedule); };
  }, [measureNotes]);

  const activePlaced = useMemo(() => placed.find(item => !item.inFlight && item.note.id === active) ?? null, [placed, active]);

  useEffect(() => {
    setEditingActive(false);
    setActiveDraft(activePlaced?.note.comment ?? '');
    setActiveError('');
  }, [active, activePlaced?.note.comment]);

  useEffect(() => {
    noteActions?.onEditing(editingActive || Boolean(composing));
    return () => noteActions?.onEditing(false);
  }, [editingActive, composing, noteActions]);

  const saveActiveEdit = useCallback(async () => {
    if (!editingActive || !activePlaced || !noteActions) return true;
    const trimmed = activeDraft.trim();
    const optional = activePlaced.note.kind === 'delete' || Boolean(activePlaced.note.group);
    if (!trimmed && !optional) { setActiveError(t('Write a note first.')); return false; }
    if (trimmed === activePlaced.note.comment.trim()) { setEditingActive(false); setActiveError(''); return true; }
    setActiveBusy(true); setActiveError('');
    try {
      await noteActions.edit(activePlaced.note, trimmed);
      setEditingActive(false);
      return true;
    } catch (e) {
      setActiveError(e instanceof Error ? e.message : String(e));
      return false;
    } finally { setActiveBusy(false); }
  }, [editingActive, activePlaced, activeDraft, noteActions]);

  const scrollToNote = useCallback((note: Annotation) => {
    const root = article.current, scroller = scroll.current;
    if (!root || !scroller) return;
    const target = placed.find(item => !item.inFlight && item.note.id === note.id);
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (target) {
      const topInScroller = scroller.scrollTop + root.getBoundingClientRect().top - scroller.getBoundingClientRect().top + target.anchor.top;
      const y = Math.max(0, topInScroller - scroller.clientHeight * 0.35);
      scroller.scrollTo({ top: y, behavior: reduced ? 'auto' : 'smooth' });
      setFlashId(note.id);
      setTimeout(() => setFlashId(current => current === note.id ? '' : current), 1200);
    } else if (note.source?.lines) {
      const [start, end] = note.source.lines;
      for (const block of root.querySelectorAll('[data-line]')) {
        const span = blockRange1Based(block);
        if (span && span[0] <= end && span[1] >= start) {
          block.scrollIntoView({ block: 'center', behavior: reduced ? 'auto' : 'smooth' });
          break;
        }
      }
    }
  }, [placed]);

  useImperativeHandle(ref, () => ({
    goToNote: scrollToNote,
    save: saveActiveEdit,
  }), [scrollToNote, saveActiveEdit]);

  // Reveal a note returned from a task once the page and its note boxes are measured.
  useEffect(() => {
    if (!revealNote) { revealedRef.current = ''; return; }
    if (revealedRef.current === revealNote || text === null) return;
    const entry = notes.find(({ note }) => note.id === revealNote);
    if (!entry) return;
    if (entry.note.key === buildKey && !placed.some(item => !item.inFlight && item.note.id === revealNote)) return;
    revealedRef.current = revealNote;
    if (entry.note.key === buildKey) scrollToNote(entry.note);
    onNoteShown?.(revealNote);
  }, [revealNote, text, notes, buildKey, placed, scrollToNote, onNoteShown]);

  // Capture text selection inside the document page to offer the note toolbar.
  const readSelection = useCallback(() => {
    const root = article.current;
    if (!root || !onCreate || noteActions?.disabled) { setSelection(null); return; }
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) { setSelection(null); return; }
    const range = sel.getRangeAt(0);
    if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) { setSelection(null); return; }
    const quote = range.toString().replace(/\s+/g, ' ').trim();
    if (!quote) { setSelection(null); return; }
    const lines = selectionLines(root, range);
    if (!lines) { setSelection(null); return; }
    const origin = root.getBoundingClientRect();
    const rects = mergeRects(Array.from(range.getClientRects()).map(r => rectRelativeTo(r, origin)));
    if (!rects.length) { setSelection(null); return; }
    const left = Math.min(...rects.map(r => r.left)), top = Math.min(...rects.map(r => r.top));
    const right = Math.max(...rects.map(r => r.left + r.width)), bottom = Math.max(...rects.map(r => r.top + r.height));
    setSelection({ buildKey, lines, quote, rects, anchor: { left, top, width: right - left, height: bottom - top } });
  }, [buildKey, onCreate, noteActions?.disabled]);

  useEffect(() => {
    let frame = 0;
    const onSelectionChange = () => {
      if (composing) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(readSelection);
    };
    document.addEventListener('selectionchange', onSelectionChange);
    return () => { cancelAnimationFrame(frame); document.removeEventListener('selectionchange', onSelectionChange); };
  }, [composing, readSelection]);

  // Close popovers on outside click or Escape.
  useEffect(() => {
    if (!composing && !activePlaced) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (popoverRef.current?.contains(target) || target?.closest('.document-note-badge,.document-selection-bar')) return;
      // Swallow the ensuing article click so dismissing a popover does not open the source editor.
      dismissedOnPointerDown.current = true;
      setTimeout(() => { dismissedOnPointerDown.current = false; }, 0);
      if (composing) { setComposing(null); setComposeText(''); setComposeError(''); }
      if (activePlaced) void saveActiveEdit().then(ok => { if (ok) onDeselect?.(); });
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      if (composing) { setComposing(null); setComposeText(''); setComposeError(''); return; }
      if (editingActive) { setEditingActive(false); setActiveDraft(activePlaced?.note.comment ?? ''); setActiveError(''); return; }
      if (activePlaced) onDeselect?.();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => { document.removeEventListener('pointerdown', onPointerDown, true); document.removeEventListener('keydown', onKeyDown, true); };
  }, [composing, activePlaced, editingActive, saveActiveEdit, onDeselect]);

  useLayoutEffect(() => {
    if (composing) composeInput.current?.focus({ preventScroll: true });
  }, [composing]);

  useLayoutEffect(() => {
    if (editingActive && editInput.current) {
      editInput.current.focus({ preventScroll: true });
      editInput.current.setSelectionRange(editInput.current.value.length, editInput.current.value.length);
    }
  }, [editingActive]);

  async function submitCompose(quoteInTask = false) {
    if (!composing || !onCreate || composeBusy) return;
    const trimmed = composeText.trim();
    const optional = composing.kind === 'delete' || Boolean(composing.group);
    if (!trimmed && !optional) { setComposeError(t('Write a note first.')); return; }
    setComposeBusy(true); setComposeError('');
    try {
      await onCreate({ buildKey: composing.buildKey, lines: composing.lines, quote: composing.quote, comment: trimmed, group: composing.group, kind: composing.kind, quoteInTask });
      setComposing(null); setComposeText(''); setSelection(null);
      window.getSelection()?.removeAllRanges();
    } catch (e) {
      setComposeError(e instanceof Error ? e.message : String(e));
    } finally { setComposeBusy(false); }
  }

  async function createGroupHighlight(group: NoteGroup) {
    if (!selection || !onCreate || composeBusy) return;
    setComposeBusy(true); setError('');
    try {
      await onCreate({ buildKey: selection.buildKey, lines: selection.lines, quote: selection.quote, comment: '', group });
      setSelection(null);
      window.getSelection()?.removeAllRanges();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally { setComposeBusy(false); }
  }

  function popoverStyle(anchor: Box, preferAbove = false, estWidth = 304): CSSProperties {
    const pageWidth = article.current?.clientWidth ?? 640;
    const left = Math.max(8, Math.min(anchor.left, Math.max(8, pageWidth - estWidth - 8)));
    const top = preferAbove && anchor.top > 52 ? anchor.top - 44 : anchor.top + anchor.height + 10;
    return { left, top };
  }

  return <div className="document-view">
    <div className="pdf-toolbar manuscript-lead" role="toolbar" aria-label={t('Document controls')}>{lead}<div className="pdf-toolbar-spacer"/>{tools}</div>
    <div ref={scroll} className="document-scroll">
      {error && <div className="manuscript-note error brief" role="alert"><span>{error}</span><button type="button" className="icon-button" aria-label={t('Dismiss')} onClick={() => setError('')}><Icon name="close" size={14}/></button></div>}
      {text !== null && <div ref={wrap} className="document-page-wrap">
        <article ref={article} className="document-page" aria-label={t('Document')}
          onClick={event => {
            if (dismissedOnPointerDown.current) { dismissedOnPointerDown.current = false; return; }
            if (!onSource) return;
            const target = event.target as Element;
            // Following a link, clicking a note UI control, or selecting text is not asking for the source.
            if (target.closest('a[href],.document-note-popover,.document-selection-bar,.document-note-badge') || !window.getSelection()?.isCollapsed) return;
            if (composing || activePlaced) return;
            const lines = blockLines(target);
            if (lines) { setPassage(lines); onSource(lines); }
          }}><DocumentPage text={text} assetUrl={assetUrl}/></article>

        {/* Non-destructive overlay layer for saved notes, in-flight task marks, and active selection highlight. */}
        <div className="document-note-overlay" aria-hidden="false">
          {placed.map(item => {
            const { note, number, rects, badgeTop, inFlight } = item;
            const isActive = !inFlight && note.id === active;
            const isFlashing = note.id === flashId;
            const style = noteColorStyle(note.group);
            return <div key={inFlight ? `flight:${note.id}` : note.id} className={'document-note-group' + (isActive ? ' active' : '') + (isFlashing ? ' flashing' : '') + (inFlight ? ' in-flight' : '')} data-kind={note.kind} data-group={note.group ? canonicalGroup(note.group) : undefined} style={style}>
              {rects.map((r, i) => <span key={i} className="document-note-mark" style={{ left: r.left, top: r.top, width: r.width, height: r.height }} aria-hidden="true"/>)}
              {inFlight
                ? <button type="button" className="document-note-badge in-flight" style={{ top: badgeTop }} title={inFlight.title} aria-label={t('Open task: {title}', { title: inFlight.title })} onClick={() => onOpenTask?.(inFlight.taskId)}><Icon name="chat" size={12}/></button>
                : <button type="button" className={'document-note-badge' + (isActive ? ' active' : '') + (noteActions?.has(note.id) ? ' selected' : '')} style={{ top: badgeTop }} aria-label={t('Note {n}', { n: number })} aria-expanded={isActive} title={note.comment || markText(note)} onClick={event => { event.stopPropagation(); setSelection(null); setComposing(null); if (isActive) onDeselect?.(); else onSelect?.(note); }}>{number}</button>}
            </div>;
          })}
          {composing && composing.rects.map((r, i) => <span key={`draft:${i}`} className="document-note-mark draft" data-kind={composing.kind} style={{ left: r.left, top: r.top, width: r.width, height: r.height, ...noteColorStyle(composing.group) }} aria-hidden="true"/>)}
        </div>

        {/* Floating toolbar shown while text is selected on the Markdown page. */}
        {selection && !composing && onCreate && <div className="document-selection-bar" role="toolbar" aria-label={t('Selection actions')} style={popoverStyle(selection.anchor, true, 340)} onPointerDown={event => event.preventDefault()}>
          <button type="button" className="document-selection-btn primary" onClick={() => { setComposing({ ...selection }); setComposeText(''); setComposeError(''); setSelection(null); onDeselect?.(); }}>
            <Icon name="notes" size={14}/><span>{t('Add note')}</span>
          </button>
          <button type="button" className="document-selection-btn" aria-label={t('Delete or replace')} title={t('Delete or replace')} onClick={() => { setComposing({ ...selection, kind: 'delete' }); setComposeText(''); setComposeError(''); setSelection(null); onDeselect?.(); }}>
            <Icon name="toolStrike" size={14}/>
          </button>
          <span className="document-selection-sep" role="separator" aria-orientation="vertical"/>
          <div className="document-selection-groups" role="group" aria-label={t('Annotation groups')}>
            {NOTE_GROUPS.map(group => {
              const name = groupLabel(group);
              return <button key={group} type="button" className="document-group-dot" style={noteColorStyle(group)} aria-label={t('Highlight in {group}', { group: name })} title={name} disabled={composeBusy} onClick={() => void createGroupHighlight(group)}><span/></button>;
            })}
          </div>
          {onSource && <>
            <span className="document-selection-sep" role="separator" aria-orientation="vertical"/>
            <button type="button" className="document-selection-btn" aria-label={t('Edit source')} title={t('Edit source')} onClick={() => { const span: Lines = [selection.lines[0] - 1, selection.lines[1]]; setPassage(span); onSource(span); setSelection(null); window.getSelection()?.removeAllRanges(); }}>
              <Icon name="toolSource" size={14}/>
            </button>
          </>}
        </div>}

        {/* Inline compose popover for creating a new note on the selected text. */}
        {composing && <section ref={popoverRef} className="document-note-popover" role="dialog" aria-modal="false" aria-label={composing.kind === 'delete' ? t('Delete or replace') : t('Add note')} style={popoverStyle(composing.anchor)}>
          <div className="document-note-head">
            <span className="document-note-lines">{composing.lines[0] === composing.lines[1] ? t('Line {n}', { n: composing.lines[0] }) : t('Lines {start}–{end}', { start: composing.lines[0], end: composing.lines[1] })}</span>
            <button type="button" className="icon-button" aria-label={t('Close note')} onClick={() => { setComposing(null); setComposeText(''); setComposeError(''); }}><Icon name="close" size={14}/></button>
          </div>
          <NoteQuote text={composing.quote} kind={composing.kind}/>
          <form onSubmit={event => { event.preventDefault(); void submitCompose(false); }}>
            <textarea ref={composeInput} className="document-note-input" rows={2} aria-label={composing.kind === 'delete' ? t('Replacement text') : t('Note')} placeholder={composing.kind === 'delete' ? t('Replace with… (leave empty to delete)') : t('Write a note…')} value={composeText} readOnly={composeBusy} onChange={event => setComposeText(event.target.value)}
              onKeyDown={event => { if (sendsMessage(event.nativeEvent, window.matchMedia('(pointer: coarse)').matches)) { event.preventDefault(); void submitCompose(false); } }}/>
            {composeError && <p className="inline-error" role="alert">{composeError}</p>}
            <div className="document-note-foot">
              <div className="document-selection-groups" role="group" aria-label={t('Annotation groups')}>
                {NOTE_GROUPS.map(group => {
                  const name = groupLabel(group);
                  return <button key={group} type="button" className={'document-group-dot' + (composing.group === group ? ' active' : '')} style={noteColorStyle(group)} aria-pressed={composing.group === group} aria-label={name} title={name} onClick={() => setComposing(current => current ? { ...current, group: current.group === group ? undefined : group } : null)}><span/></button>;
                })}
              </div>
              <span className="document-note-foot-space"/>
              <button type="button" className="button ghost compact" disabled={composeBusy || (!composeText.trim() && composing.kind !== 'delete' && !composing.group)} onClick={() => void submitCompose(true)} title={t('Quote in chat')}>{t('Add to task')}</button>
              <button type="submit" className="button primary compact" disabled={composeBusy || (!composeText.trim() && composing.kind !== 'delete' && !composing.group)}>{composeBusy ? <span className="spinner light"/> : t('Save')}</button>
            </div>
          </form>
        </section>}

        {/* Active note card popover for viewing, editing, grouping, deleting or attaching to a task. */}
        {activePlaced && !composing && noteActions && <section ref={popoverRef} className="document-note-popover" role="dialog" aria-modal="false" aria-label={t('Note {n}', { n: activePlaced.number })} style={popoverStyle(activePlaced.anchor)}>
          <div className="document-note-head">
            <span className="document-note-pill" style={noteColorStyle(activePlaced.note.group)}>{activePlaced.number}</span>
            <span className="document-note-lines">{noteLinesLabel(activePlaced.note)}</span>
            <button type="button" className="icon-button" aria-label={t('Close note')} onClick={() => void saveActiveEdit().then(ok => { if (ok) onDeselect?.(); })}><Icon name="close" size={14}/></button>
          </div>
          <NoteQuote text={activePlaced.note.quote} kind={activePlaced.note.kind}/>
          {editingActive ? <form onSubmit={event => { event.preventDefault(); void saveActiveEdit(); }}>
            <textarea ref={editInput} className="document-note-input" rows={2} aria-label={t('Edit note {n}', { n: activePlaced.number })} placeholder={activePlaced.note.kind === 'delete' ? t('Replace with… (leave empty to delete)') : t('Write a note…')} value={activeDraft} readOnly={activeBusy} onChange={event => setActiveDraft(event.target.value)}
              onKeyDown={event => { if (sendsMessage(event.nativeEvent, window.matchMedia('(pointer: coarse)').matches)) { event.preventDefault(); void saveActiveEdit(); } }}/>
            {activeError && <p className="inline-error" role="alert">{activeError}</p>}
            <div className="document-note-foot">
              <span className="document-note-foot-space"/>
              <button type="button" className="button ghost compact" disabled={activeBusy} onClick={() => { setEditingActive(false); setActiveDraft(activePlaced.note.comment); setActiveError(''); }}>{t('Cancel')}</button>
              <button type="submit" className="button primary compact" disabled={activeBusy}>{t('Save')}</button>
            </div>
          </form> : <>
            <p className="document-note-text" data-kind={activePlaced.note.kind} onClick={() => { if (!noteActions.disabled) setEditingActive(true); }}>
              {activePlaced.note.stamp && <span className="pdf-note-stamp"><Icon name="spark" size={12}/>{activePlaced.note.stamp}</span>}
              {markText(activePlaced.note) || (activePlaced.note.group ? t('Color group') : '')}
            </p>
            {activeError && <p className="inline-error" role="alert">{activeError}</p>}
            <div className="document-note-foot">
              <div className="document-selection-groups" role="group" aria-label={t('Annotation groups')}>
                {NOTE_GROUPS.map(group => {
                  const selected = activePlaced.note.group ? canonicalGroup(activePlaced.note.group) === group : false;
                  const name = groupLabel(group);
                  return <button key={group} type="button" className={'document-group-dot' + (selected ? ' active' : '')} style={noteColorStyle(group)} aria-pressed={selected} aria-label={name} title={name} disabled={activeBusy || noteActions.disabled} onClick={() => {
                    setActiveBusy(true); setActiveError('');
                    void noteActions.regroup(activePlaced.note, selected ? null : group).catch(e => setActiveError(e instanceof Error ? e.message : String(e))).finally(() => setActiveBusy(false));
                  }}><span/></button>;
                })}
              </div>
              <span className="document-note-foot-space"/>
              {onSource && activePlaced.note.source && <button type="button" className="icon-button" aria-label={t('Edit source')} title={t('Edit source')} onClick={() => { const [s, e] = activePlaced.note.source!.lines; const span: Lines = [s - 1, e]; setPassage(span); onSource(span); }}><Icon name="toolSource" size={14}/></button>}
              <button type="button" className="icon-button" aria-label={t('Edit note {n}', { n: activePlaced.number })} title={t('Edit note')} disabled={activeBusy || noteActions.disabled} onClick={() => setEditingActive(true)}><Icon name="pencil" size={14}/></button>
              <button type="button" className="icon-button document-note-delete" aria-label={t('Delete note {n}', { n: activePlaced.number })} title={t('Delete note')} disabled={activeBusy || noteActions.disabled} onClick={() => {
                setActiveBusy(true); setActiveError('');
                void noteActions.remove(activePlaced.note).then(() => onDeselect?.(), e => setActiveError(e instanceof Error ? e.message : String(e))).finally(() => setActiveBusy(false));
              }}><Icon name="trash" size={14}/></button>
              <button type="button" className={'note-send' + (noteActions.has(activePlaced.note.id) ? ' active' : '')} aria-label={t('Include note {n} in this task', { n: activePlaced.number })} aria-pressed={noteActions.has(activePlaced.note.id)} title={noteActions.has(activePlaced.note.id) ? t('Remove note {n} from task', { n: activePlaced.number }) : t('Quote in chat')} disabled={activeBusy || noteActions.disabled} onClick={() => noteActions.toggle(activePlaced.note)}>
                {noteActions.has(activePlaced.note.id) ? <Icon name="close" size={12}/> : <Icon name="arrowRight" size={15}/>}
              </button>
            </div>
          </>}
        </section>}
      </div>}
    </div>
  </div>;
});
