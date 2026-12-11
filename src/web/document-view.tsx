import {
  forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type ReactNode,
} from 'react';
import { canonicalGroup, type NoteGroup } from '../note-groups.ts';
import type { Annotation, InFlightMark, MarkKind } from '../shared.ts';
import { sendsMessage } from './composer.ts';
import { DocumentPage, blockLines, isLocalAssetPath, type Lines } from './document-page.tsx';
import { t } from './i18n.ts';
import { Icon } from './icons.tsx';
import { markText } from './note-content.tsx';
import { GroupAction, GroupPicker, groupName, groupStyle } from './note-groups.tsx';
import { NoteEditButton } from './pdf-suggestion.tsx';
import { PdfToolRail, type PdfTool } from './pdf-tool-rail.tsx';
import type { Stamp } from './stamps.ts';
import './pdf-suggestion.css';
import './pdf-tools.css';
import './source-panel.css';

export { DocumentPage, blockLines, isLocalAssetPath };

type Box = { left: number; top: number; width: number; height: number };

const NO_STAMPS: Stamp[] = [];
const NOOP = () => {};
const DOC_SHORTCUTS: Record<string, PdfTool> = { v: 'select', t: 'note', d: 'delete', e: 'source' };

export interface DocumentNoteActions {
  has: (id: string) => boolean;
  toggle: (note: Annotation) => void;
  remove: (note: Annotation) => Promise<void>;
  edit: (note: Annotation, comment: string) => Promise<void>;
  regroup: (note: Annotation, group: NoteGroup | null) => Promise<void>;
  onEditing: (editing: boolean) => void;
  disabled: boolean;
}

export interface DocumentHistoryActions {
  canUndo: boolean;
  canRedo: boolean;
  undo: () => void | Promise<void>;
  redo: () => void | Promise<void>;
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

function blockRange1Based(element: Element): Lines | null {
  const match = /^(\d+)-(\d+)$/.exec(element.getAttribute('data-line') ?? '');
  return match ? [Number(match[1]), Number(match[2])] : null;
}

function selectionLines(article: Element, range: Range): Lines | null {
  const toElement = (node: Node | null) => node?.nodeType === Node.ELEMENT_NODE ? node as Element : node?.parentElement ?? null;
  const startBlock = toElement(range.startContainer)?.closest('[data-line]');
  const endBlock = toElement(range.endContainer)?.closest('[data-line]');
  const a = startBlock && article.contains(startBlock) ? blockRange1Based(startBlock) : null;
  const b = endBlock && article.contains(endBlock) ? blockRange1Based(endBlock) : null;
  if (a && b) return [Math.min(a[0], b[0]), Math.max(a[1], b[1])];
  return a ?? b;
}

function mergeRects(raw: Box[]): Box[] {
  const clean = raw.filter(r => r.width > 0.5 && r.height > 0.5).sort((a, b) => a.top - b.top || a.left - b.left);
  const merged: Box[] = [];
  for (const r of clean) {
    const prev = merged.at(-1);
    if (prev && Math.abs(prev.top - r.top) < 4 && Math.abs(prev.height - r.height) < 6 && r.left <= prev.left + prev.width + 6) {
      const right = Math.max(prev.left + prev.width, r.left + r.width);
      const bottom = Math.max(prev.top + prev.height, r.top + r.height);
      prev.left = Math.min(prev.left, r.left);
      prev.top = Math.min(prev.top, r.top);
      prev.width = right - prev.left;
      prev.height = bottom - prev.top;
    } else {
      merged.push({ ...r });
    }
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

function flightStatus(mark: InFlightMark) {
  if (mark.status === 'reviewing' || mark.ready) return t('Ready for review');
  if (mark.status === 'waiting_input') return t('Needs your reply');
  if (mark.status === 'interrupted') return t('Paused');
  if (mark.status === 'failed' || mark.status === 'uncertain') return t('Needs attention');
  return t('Running');
}

function isTyping(target: EventTarget | null) {
  return target instanceof HTMLElement && Boolean(target.closest('input,textarea,select,[contenteditable="true"],.cm-editor'));
}

interface SelectionDraft {
  buildKey: string;
  lines: Lines;
  quote: string;
  anchor: Box;
  end: { x: number; y: number };
  rects: Box[];
}

/** The manuscript of a Markdown document, styled to match Papilot's canvas-tool
 *  PDF workspace: paper sheet on --canvas, floating left PdfToolRail, flat
 *  translucent .note-mark highlights, filled .note-tag pins, blue .add-note
 *  selection pill, and borderless .pdf-note-card popovers. */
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
  group?: NoteGroup | null;
  onGroupChange?: (group: NoteGroup | null) => void;
  revealNote?: string;
  onNoteShown?: (id: string) => void;
  onSelect?: (note: Annotation) => void;
  onDeselect?: () => void;
  onCreate?: (draft: DocumentNoteCreate) => Promise<void>;
  noteActions?: DocumentNoteActions;
  history?: DocumentHistoryActions;
  onOpenTask?: (id: string) => void;
}>(function DocumentView({
  projectId, load, buildKey, lead, tools, onSource,
  notes = [], inFlightMarks = [], active = '', group = null, onGroupChange,
  revealNote, onNoteShown, onSelect, onDeselect, onCreate, noteActions, history, onOpenTask,
}, ref) {
  const [text, setText] = useState<string | null>(null), [error, setError] = useState('');
  const [passage, setPassage] = useState<Lines | null>(null);
  const [tool, setTool] = useState<PdfTool>('select');
  const rootRef = useRef<HTMLDivElement>(null);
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

  const railTools = useMemo<readonly PdfTool[]>(() => ['note', 'delete', ...(onSource ? ['source' as const] : []), 'select'], [onSource]);
  const railHistory = useMemo(() => history ? {
    canUndo: history.canUndo,
    canRedo: history.canRedo,
    undo: () => void history.undo(),
    redo: () => void history.redo(),
  } : undefined, [history]);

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
      if (box) next.push({ note, number, badgeTop: box.anchor.top + box.anchor.height / 2, ...box });
    }
    for (const mark of currentInFlight) {
      const box = placeNote(root, origin, mark.note);
      if (box) next.push({ note: mark.note, number: 0, badgeTop: box.anchor.top + box.anchor.height / 2, inFlight: mark, ...box });
    }
    // Keep margin pins from stacking on top of each other when notes share a line.
    const gap = window.matchMedia('(pointer: coarse)').matches ? 34 : 26;
    const order = next.map((item, index) => ({ index, top: item.badgeTop })).sort((a, b) => a.top - b.top || a.index - b.index);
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

  // Auto-grow borderless .pdf-note-input textareas, matching PdfNoteCard.
  useLayoutEffect(() => {
    const el = composeInput.current;
    if (el) { el.style.height = '0'; el.style.height = `${el.scrollHeight}px`; }
  }, [composeText, composing]);

  useLayoutEffect(() => {
    const el = editInput.current;
    if (el) { el.style.height = '0'; el.style.height = `${el.scrollHeight}px`; }
  }, [activeDraft, editingActive]);

  const saveActiveEdit = useCallback(async () => {
    if (!editingActive || !activePlaced || !noteActions) return true;
    const trimmed = activeDraft.trim();
    const optional = activePlaced.note.kind === 'delete' || Boolean(activePlaced.note.group);
    if (!trimmed && !optional) { setEditingActive(false); setActiveDraft(activePlaced.note.comment); setActiveError(''); return true; }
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

  const submitCompose = useCallback(async (quoteInTask = false): Promise<boolean> => {
    if (!composing || !onCreate || composeBusy) return false;
    const trimmed = composeText.trim();
    const optional = composing.kind === 'delete' || Boolean(composing.group);
    if (!trimmed && !optional) {
      setComposing(null); setComposeText(''); setComposeError('');
      return true;
    }
    setComposeBusy(true); setComposeError('');
    try {
      await onCreate({ buildKey: composing.buildKey, lines: composing.lines, quote: composing.quote, comment: trimmed, group: composing.group, kind: composing.kind, quoteInTask });
      setComposing(null); setComposeText(''); setSelection(null);
      window.getSelection()?.removeAllRanges();
      return true;
    } catch (e) {
      setComposeError(e instanceof Error ? e.message : String(e));
      return false;
    } finally { setComposeBusy(false); }
  }, [composing, onCreate, composeBusy, composeText]);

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
    save: async () => {
      if (composing) return submitCompose(false);
      return saveActiveEdit();
    },
  }), [scrollToNote, composing, submitCompose, saveActiveEdit]);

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

  // Single-key tool shortcuts matching PdfView (V Select, T Note, D Delete, E Edit source, Esc back to Select).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
      if (isTyping(event.target) || composing || editingActive) return;
      const activeEl = document.activeElement;
      if (activeEl && activeEl !== document.body && !rootRef.current?.contains(activeEl)) return;
      if (event.key === 'Escape' && tool !== 'select') {
        event.preventDefault();
        setTool('select');
        return;
      }
      const next = DOC_SHORTCUTS[event.key.toLowerCase()];
      if (next && railTools.includes(next)) {
        event.preventDefault();
        setTool(next);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [tool, railTools, composing, editingActive]);

  const readCurrentSelection = useCallback((): SelectionDraft | null => {
    const root = article.current;
    if (!root || !onCreate || noteActions?.disabled) return null;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const range = sel.getRangeAt(0);
    if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;
    const quote = range.toString().replace(/\s+/g, ' ').trim();
    if (!quote) return null;
    const lines = selectionLines(root, range);
    if (!lines) return null;
    const origin = root.getBoundingClientRect();
    const rects = mergeRects(Array.from(range.getClientRects()).map(r => rectRelativeTo(r, origin)));
    if (!rects.length) return null;
    const left = Math.min(...rects.map(r => r.left)), top = Math.min(...rects.map(r => r.top));
    const right = Math.max(...rects.map(r => r.left + r.width)), bottom = Math.max(...rects.map(r => r.top + r.height));
    const last = rects[rects.length - 1];
    return {
      buildKey,
      lines,
      quote,
      rects,
      anchor: { left, top, width: right - left, height: bottom - top },
      end: { x: last.left + last.width, y: last.top + last.height },
    };
  }, [buildKey, onCreate, noteActions?.disabled]);

  const applySelectionWithTool = useCallback(async (draft: SelectionDraft, chosenTool: PdfTool) => {
    if (!onCreate || composeBusy) return;
    if (chosenTool === 'delete') {
      setComposeBusy(true); setError('');
      try {
        await onCreate({ buildKey: draft.buildKey, lines: draft.lines, quote: draft.quote, comment: '', kind: 'delete' });
        setSelection(null);
        window.getSelection()?.removeAllRanges();
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally { setComposeBusy(false); }
      return;
    }
    if (group) {
      setComposeBusy(true); setError('');
      try {
        await onCreate({ buildKey: draft.buildKey, lines: draft.lines, quote: draft.quote, comment: '', group });
        setSelection(null);
        window.getSelection()?.removeAllRanges();
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally { setComposeBusy(false); }
      return;
    }
    setComposing({ ...draft });
    setComposeText('');
    setComposeError('');
    setSelection(null);
    onDeselect?.();
  }, [onCreate, composeBusy, group, onDeselect]);

  useEffect(() => {
    let frame = 0;
    const onSelectionChange = () => {
      if (composing) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const next = readCurrentSelection();
        setSelection(tool === 'select' ? next : null);
      });
    };
    document.addEventListener('selectionchange', onSelectionChange);
    return () => { cancelAnimationFrame(frame); document.removeEventListener('selectionchange', onSelectionChange); };
  }, [composing, tool, readCurrentSelection]);

  // Continuous marking when Note (T) or Delete (D) tool is active: releasing a drag marks immediately.
  const handleArticlePointerUp = useCallback(() => {
    if (tool !== 'note' && tool !== 'delete') return;
    if (composing || noteActions?.disabled) return;
    const draft = readCurrentSelection();
    if (!draft) return;
    void applySelectionWithTool(draft, tool);
  }, [tool, composing, noteActions?.disabled, readCurrentSelection, applySelectionWithTool]);

  // Close/save popovers on outside click or Escape, matching PdfNoteCard.
  useEffect(() => {
    if (!composing && !activePlaced) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0) return;
      const target = event.target as Element | null;
      if (popoverRef.current?.contains(target) || target?.closest('.note-tag,.add-note,.add-source,.group-palette,.pdf-rail')) return;
      // Swallow the ensuing article click so dismissing a popover does not open the source editor.
      dismissedOnPointerDown.current = true;
      setTimeout(() => { dismissedOnPointerDown.current = false; }, 0);
      if (composing) void submitCompose(false);
      if (activePlaced) void saveActiveEdit().then(ok => { if (ok) onDeselect?.(); });
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      const target = event.target instanceof Element ? event.target.closest('dialog,[role="dialog"],[role="menu"],[role="listbox"]') : null;
      if (target && target !== popoverRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      if (composing) { void submitCompose(false); return; }
      if (editingActive) { void saveActiveEdit(); return; }
      if (activePlaced) onDeselect?.();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => { document.removeEventListener('pointerdown', onPointerDown, true); document.removeEventListener('keydown', onKeyDown, true); };
  }, [composing, activePlaced, editingActive, submitCompose, saveActiveEdit, onDeselect]);

  useLayoutEffect(() => {
    if (composing) composeInput.current?.focus({ preventScroll: true });
  }, [composing]);

  useLayoutEffect(() => {
    if (editingActive && editInput.current) {
      editInput.current.focus({ preventScroll: true });
      editInput.current.setSelectionRange(editInput.current.value.length, editInput.current.value.length);
    }
  }, [editingActive]);

  function cardStyle(anchor: Box, width = 280): CSSProperties {
    const pageWidth = article.current?.clientWidth ?? 640;
    const left = Math.max(8, Math.min(anchor.left, Math.max(8, pageWidth - width - 8)));
    const top = anchor.top + anchor.height + 10;
    return { left, top, width: `min(${width}px, calc(100% - 16px))` };
  }

  function selectionPillStyle(end: { x: number; y: number }): CSSProperties {
    const pageWidth = article.current?.clientWidth ?? 640;
    const left = Math.max(120, Math.min(end.x, pageWidth - (onSource ? 44 : 12)));
    return { left, top: end.y };
  }

  return <div ref={rootRef} className={`document-view tool-${tool}`}>
    <div className="pdf-toolbar manuscript-lead" role="toolbar" aria-label={t('Document controls')}>{lead}<div className="pdf-toolbar-spacer"/>{tools}</div>
    <div className="pdf-body">
      {onCreate && <PdfToolRail tool={tool} onTool={next => { setTool(next); if (next !== 'select') setSelection(null); }} tools={railTools} group={group} onGroup={onGroupChange} disabled={noteActions?.disabled} editing={Boolean(composing || editingActive)} stamps={NO_STAMPS} locked={null} onLock={NOOP} history={railHistory} sourceTool={Boolean(onSource)}/>}
      <div className="pdf-scroll-host">
        <div ref={scroll} className="document-scroll" tabIndex={0} aria-label={t('Document')}>
          {text !== null && <div ref={wrap} className="document-page-wrap">
            <article ref={article} className="document-page" aria-label={t('Document')}
              onPointerUp={handleArticlePointerUp}
              onClick={event => {
                if (dismissedOnPointerDown.current) { dismissedOnPointerDown.current = false; return; }
                if (!onSource || (tool !== 'select' && tool !== 'source')) return;
                const target = event.target as Element;
                // Following a link, clicking a note UI control, or selecting text is not asking for the source.
                if (target.closest('a[href],.pdf-note-card,.add-note,.add-source,.note-tag,.in-flight-tag') || !window.getSelection()?.isCollapsed) return;
                if (composing || activePlaced) return;
                const lines = blockLines(target);
                if (lines) { setPassage(lines); onSource(lines); }
              }}><DocumentPage text={text} assetUrl={assetUrl}/></article>

            {/* Non-destructive overlay using Papilot's exact .note-mark, .note-tag & .in-flight-* classes. */}
            <div className="document-note-overlay" aria-hidden="false">
              {placed.map(item => {
                const { note, number, rects, badgeTop, inFlight } = item;
                const isActive = !inFlight && note.id === active;
                const isFlashing = note.id === flashId;
                const style = groupStyle(note.group);
                if (inFlight) {
                  return <div key={`flight:${note.id}`} className="document-note-group">
                    {rects.map((r, i) => <div key={i} className="in-flight-mark" data-note={note.id} style={{ left: r.left, top: r.top, width: r.width, height: r.height }} aria-hidden="true"/>)}
                    <button type="button" className="in-flight-tag" data-note={note.id} data-status={inFlight.ready ? 'reviewing' : inFlight.status} data-side="right" style={{ top: badgeTop, right: 12 }} aria-label={`${t('Review')} · ${inFlight.title} · ${flightStatus(inFlight)}`} onClick={() => onOpenTask?.(inFlight.taskId)}>
                      <span className="in-flight-dot" aria-hidden="true"/>
                      <span className="in-flight-label" aria-hidden="true">{inFlight.title} · {flightStatus(inFlight)}</span>
                    </button>
                  </div>;
                }
                return <div key={note.id} className="document-note-group">
                  {rects.map((r, i) => <div key={i} className={'note-mark' + (isActive ? ' active' : '') + (isFlashing ? ' flashing' : '')} data-note={note.id} data-group={note.group ? canonicalGroup(note.group) : undefined} data-kind={note.kind} style={{ left: r.left, top: r.top, width: r.width, height: r.height, ...style }} aria-hidden="true"/>)}
                  <button type="button" className={'note-tag' + (isActive ? ' active' : '')} data-note={note.id} data-group={note.group ? canonicalGroup(note.group) : undefined} data-kind={note.kind} style={{ top: badgeTop, right: 12, ...style }} aria-label={t('Note {n}', { n: number })} aria-expanded={isActive} title={note.group ? t('Annotation groups') : note.comment} onClick={event => { event.stopPropagation(); setSelection(null); setComposing(null); if (isActive) onDeselect?.(); else onSelect?.(note); }}>{number}</button>
                </div>;
              })}
              {composing && composing.rects.map((r, i) => <div key={`draft:${i}`} className="note-mark draft" data-kind={composing.kind} data-group={composing.group ? canonicalGroup(composing.group) : undefined} style={{ left: r.left, top: r.top, width: r.width, height: r.height, ...groupStyle(composing.group) }} aria-hidden="true"/>)}
            </div>

            {/* Papilot's native floating blue selection pill (+ Edit source icon beside it on desktop). */}
            {selection && !composing && onCreate && tool === 'select' && <>
              <button type="button" className="add-note" aria-label={group ? t('Add to {group}', { group: groupName(group) }) : t('Add note')} style={selectionPillStyle(selection.end)} onPointerDown={e => e.preventDefault()} onMouseDown={e => e.preventDefault()} onClick={() => void applySelectionWithTool(selection, 'note')}>
                <Icon name="pencil" size={14}/><GroupAction group={group}/>
              </button>
              {onSource && <button type="button" className="add-source" aria-label={t('Edit source')} title={t('Edit source')} style={selectionPillStyle(selection.end)} onPointerDown={e => e.preventDefault()} onMouseDown={e => e.preventDefault()} onClick={() => { const span: Lines = [selection.lines[0] - 1, selection.lines[1]]; setPassage(span); onSource(span); setSelection(null); window.getSelection()?.removeAllRanges(); }}>
                <Icon name="toolSource" size={15}/>
              </button>}
            </>}

            {/* Compact borderless compose popover, matching PdfNoteCard (.pdf-note-compose). */}
            {composing && <section ref={popoverRef} className="pdf-note-card pdf-personal-note pdf-note-compose" role="dialog" aria-modal="false" aria-label={composing.kind === 'delete' ? t('Delete') : t('Add note')} style={cardStyle(composing.anchor, 280)}>
              <div className="pdf-note-content">
                <div className="pdf-suggestion-body">
                  <textarea ref={composeInput} className="pdf-note-input" rows={1} aria-label={composing.kind === 'delete' ? t('Replacement for mark {n}', { n: notes.length + 1 }) : t('Edit note {n}', { n: notes.length + 1 })} placeholder={composing.kind === 'delete' ? t('Replace with… (leave empty to delete)') : t('Write a note…')} value={composeText} readOnly={composeBusy} onChange={event => setComposeText(event.target.value)}
                    onKeyDown={event => { if (sendsMessage(event.nativeEvent, window.matchMedia('(pointer: coarse)').matches)) { event.preventDefault(); void submitCompose(true); } }}/>
                </div>
                <div className="pdf-note-compose-tools">
                  {composeText.trim() && <button type="button" className="icon-button pdf-note-delete" aria-label={t('Delete note')} title={t('Delete note')} disabled={composeBusy} onClick={() => { setComposing(null); setComposeText(''); setComposeError(''); }}><Icon name="trash" size={14}/></button>}
                  <button type="button" className="note-send" aria-label={t('Include note {n} in this task', { n: notes.length + 1 })} title={t('Quote in chat')} disabled={composeBusy || (!composeText.trim() && composing.kind !== 'delete' && !composing.group)} onClick={() => void submitCompose(true)}>
                    {composeBusy ? <span className="spinner light"/> : <Icon name="arrowRight" size={15}/>}
                  </button>
                </div>
              </div>
              {composeError && <p className="inline-error" role="alert">{composeError}</p>}
            </section>}

            {/* Active note popover, matching PdfNoteCard (.pdf-note-card.pdf-personal-note). */}
            {activePlaced && !composing && noteActions && (() => {
              const { note, number, anchor } = activePlaced;
              const deleting = note.kind === 'delete';
              const shown = deleting ? markText(note) : note.comment || (note.group ? t('Highlighted in {group}', { group: groupName(note.group) }) : '');
              const selected = noteActions.has(note.id);
              const optional = deleting || Boolean(note.group);
              return <section ref={popoverRef} className="pdf-note-card pdf-personal-note" role="dialog" aria-modal="false" aria-label={t('Note {n}', { n: number })} style={cardStyle(anchor, 280)}>
                <div className="pdf-note-content">
                  <div className="pdf-suggestion-body">
                    {note.stamp && <span className="pdf-note-stamp"><Icon name="spark" size={12}/>{note.stamp}</span>}
                    {editingActive
                      ? <textarea ref={editInput} className="pdf-note-input" rows={1} aria-label={deleting ? t('Replacement for mark {n}', { n: number }) : t('Edit note {n}', { n: number })} placeholder={deleting ? t('Replace with… (leave empty to delete)') : t('Write a note…')} value={activeDraft} readOnly={activeBusy} onChange={event => setActiveDraft(event.target.value)}
                          onKeyDown={event => { if (sendsMessage(event.nativeEvent, window.matchMedia('(pointer: coarse)').matches)) { event.preventDefault(); void saveActiveEdit(); } }}/>
                      : <p className="pdf-note-text note-edit-trigger" role="button" tabIndex={activeBusy ? -1 : 0} aria-disabled={activeBusy} aria-label={t('Edit note {n}: {comment}', { n: number, comment: shown })} title={deleting ? t('Give a replacement') : t('Edit note')} data-kind={note.kind} onClick={() => { if (!noteActions.disabled && !activeBusy) setEditingActive(true); }} onKeyDown={event => { if ((event.key === 'Enter' || event.key === ' ') && !noteActions.disabled && !activeBusy) { event.preventDefault(); setEditingActive(true); } }}>{shown}</p>}
                  </div>
                </div>
                {activeError && <p className="inline-error" role="alert">{activeError}</p>}
                <div className="pdf-note-tools">
                  <span className="pdf-note-tools-space"/>
                  <GroupPicker forNote value={note.group ?? null} disabled={activeBusy || noteActions.disabled || editingActive} onChange={nextGroup => {
                    setActiveBusy(true); setActiveError('');
                    void noteActions.regroup(note, nextGroup).catch(e => setActiveError(e instanceof Error ? e.message : String(e))).finally(() => setActiveBusy(false));
                  }}/>
                  {!editingActive && <NoteEditButton number={number} disabled={activeBusy || noteActions.disabled} onEdit={() => setEditingActive(true)}/>}
                  <button type="button" className="icon-button pdf-note-delete" aria-label={t('Delete note {n}', { n: number })} title={t('Delete note')} disabled={activeBusy || noteActions.disabled} onClick={() => {
                    setActiveBusy(true); setActiveError('');
                    void noteActions.remove(note).then(() => onDeselect?.(), e => setActiveError(e instanceof Error ? e.message : String(e))).finally(() => setActiveBusy(false));
                  }}><Icon name="trash" size={14}/></button>
                  <button type="button" className="note-send" aria-label={t('Include note {n} in this task', { n: number })} aria-pressed={selected} title={selected ? t('Remove note {n} from task', { n: number }) : t('Quote in chat')} disabled={activeBusy || noteActions.disabled || (editingActive && !activeDraft.trim() && !optional)} onClick={() => {
                    void (editingActive ? saveActiveEdit() : Promise.resolve(true)).then(ok => {
                      if (!ok) return;
                      noteActions.toggle(note);
                      if (!selected) onDeselect?.();
                    });
                  }}>
                    {activeBusy ? <span className="spinner light"/> : selected ? <Icon name="close" size={12}/> : <Icon name="arrowRight" size={15}/>}
                  </button>
                </div>
              </section>;
            })()}
          </div>}
        </div>
        {error && <div className="pdf-suggestion-undo" role="alert">{error}<button type="button" onClick={() => setError('')}>{t('Close')}</button></div>}
      </div>
    </div>
  </div>;
});
