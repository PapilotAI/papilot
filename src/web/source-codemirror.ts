import { ChangeSet, CharCategory, Compartment, EditorState, Prec, RangeSet, StateEffect, StateField, Text, type ChangeDesc, type Extension } from '@codemirror/state';
import { Decoration, EditorView, GutterMarker, ViewPlugin, WidgetType, drawSelection, gutter, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { acceptCompletion, autocompletion, closeCompletion, completionKeymap, startCompletion } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { HighlightStyle, bracketMatching, syntaxHighlighting } from '@codemirror/language';
import { getSearchQuery, highlightSelectionMatches, search, searchKeymap, searchPanelOpen } from '@codemirror/search';
import { Chunk, diff } from '@codemirror/merge';
import { tags } from '@lezer/highlight';
import type { SourceCompletionContext } from '../shared.ts';
import { personHue } from './overleaf-presence.ts';
import { editorFontSize, onEditorFontSize } from './editor-font.ts';
import {
  beginCompletionOriginRefresh,
  clearCompletionOrigin,
  commitCompletionOriginRefresh,
  completionOriginField,
  discardCompletionOriginRefresh,
  latexCompletionSource,
  shouldActivateAfterCompletion,
} from './source-completions.ts';
import { languageFor } from './source-languages.ts';

// The source editor of the manuscript's source tab (LaTeX, Typst or Markdown), loaded when a source is
// first opened. It shows the whole file, with bars beside the lines that
// changed since the last commit and their places along the scrollbar. In a
// task, it also shows the review's changes in the text, each with Accept and
// Reject, as an editor shows an agent's edits. In a paper synced with
// Overleaf, the words coauthors wrote there since the last commit carry
// their colour, and their cursors show where they are.

export type ChangeKind = 'added' | 'modified' | 'deleted';
export interface SourceEditorOptions {
  parent: HTMLElement; label: string;
  onChange: () => void; onSave: () => void;
  /** Escape outside the search panel; returns whether it was used. */
  onEscape: () => boolean;
  /** The main cursor moved to another line (0-based) by the author. */
  onCursor?: (line: number) => void;
  /** A change bar was clicked, at a line (0-based) of its change. */
  onChangeBar?: (line: number) => void;
  /** An action of a review card shown in the text was pressed, for its changes. */
  onDecide?: (changes: string[], action: string) => void;
}

// The colours of the source's markup, for light and dark pages.
const highlight = HighlightStyle.define([
  { tag: tags.tagName, color: 'var(--latex-command)' },
  { tag: tags.keyword, color: 'var(--latex-math)' },
  { tag: tags.number, color: 'var(--latex-math)' },
  { tag: tags.bracket, color: 'var(--latex-bracket)' },
  { tag: tags.atom, color: 'var(--latex-parameter)' },
  { tag: tags.comment, color: 'var(--latex-comment)', fontStyle: 'italic' },
  { tag: tags.invalid, color: 'var(--danger)' },
]);
// Text and line numbers follow the editor font size; lines keep the 12/20
// proportion of the default size.
const fontTheme = (size: number) => EditorView.theme({
  '&': { fontSize: `${size}px` },
  '.cm-scroller': { lineHeight: `${Math.round(size * 5 / 3)}px` },
  '.cm-lineNumbers .cm-gutterElement': { fontSize: `${size - 1}px` },
});
const visibleSlider = '&:hover .cm-overview-slider, .cm-overview-scrollbar[data-scrolling] .cm-overview-slider, .cm-overview-scrollbar[data-dragging] .cm-overview-slider';
const theme = EditorView.theme({
  '&': { height: '100%', color: 'var(--text)', backgroundColor: 'var(--bg)' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'var(--mono)' },
  '.cm-content': { padding: '6px 0 40vh', caretColor: 'var(--text)' },
  '.cm-line': { padding: '0 16px 0 10px' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--text)', borderLeftWidth: '1.5px' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, ::selection': { backgroundColor: 'color-mix(in srgb, var(--accent) 22%, transparent)' },
  '.cm-gutters': { backgroundColor: 'var(--bg)', color: 'var(--text-3)', border: 'none' },
  '.cm-lineNumbers .cm-gutterElement': { minWidth: '34px', padding: '0 6px 0 10px', fontVariantNumeric: 'tabular-nums' },
  '.cm-activeLine': { backgroundColor: 'color-mix(in srgb, var(--text) 4%, transparent)' },
  '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--text)' },
  '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': { backgroundColor: 'color-mix(in srgb, var(--accent) 18%, transparent)', outline: 'none' },
  '.cm-searchMatch': { backgroundColor: 'color-mix(in srgb, var(--amber, #d79b00) 28%, transparent)' },
  '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: 'color-mix(in srgb, var(--amber, #d79b00) 55%, transparent)' },
  '.cm-panels': { backgroundColor: 'var(--bg-subtle)', color: 'var(--text)', borderColor: 'var(--line)' },
  '.cm-panels.cm-panels-bottom': { borderTop: '1px solid var(--line)' },
  '.cm-panel.cm-search': { padding: '6px 10px', fontFamily: 'var(--sans)', fontSize: '12px' },
  '.cm-panel.cm-search input, .cm-panel.cm-search button': { fontFamily: 'var(--sans)', fontSize: '12px' },
  '.cm-textfield': { border: '1px solid var(--line)', borderRadius: '6px', backgroundColor: 'var(--bg)', color: 'var(--text)', padding: '3px 6px' },
  '.cm-button': { backgroundImage: 'none', backgroundColor: 'var(--bg)', border: '1px solid var(--line)', borderRadius: '6px', color: 'var(--text)', padding: '3px 8px' },
  // Context-aware LaTeX / Typst completion menu, using Papilot's floating surface tokens.
  '.cm-tooltip': {
    border: '1px solid var(--line)',
    borderRadius: '8px',
    backgroundColor: 'var(--raised)',
    color: 'var(--text)',
    boxShadow: 'var(--float)',
    overflow: 'hidden',
    zIndex: '40',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul': {
    fontFamily: 'var(--mono)',
    fontSize: '12px',
    minWidth: '220px',
    maxWidth: 'min(420px, calc(100vw - 24px))',
    maxHeight: '220px',
    padding: '4px',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li': {
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    minHeight: '26px',
    padding: '3px 8px',
    borderRadius: '5px',
    lineHeight: '1.35',
    color: 'var(--text)',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li:hover:not([aria-selected])': {
    backgroundColor: 'var(--bg-hover)',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]': {
    backgroundColor: 'var(--accent-soft)',
    color: 'var(--text)',
  },
  '.cm-tooltip.cm-tooltip-autocomplete-disabled > ul > li[aria-selected]': {
    backgroundColor: 'var(--bg-hover)',
    color: 'var(--text-2)',
  },
  '.cm-completionLabel': {
    flex: '0 1 auto',
    minWidth: '0',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  '.cm-completionMatchedText': {
    color: 'var(--accent)',
    fontWeight: '600',
    textDecoration: 'none',
  },
  '.cm-completionDetail': {
    marginInlineStart: 'auto',
    minWidth: '0',
    maxWidth: '58%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontFamily: 'var(--sans)',
    fontSize: '11px',
    fontStyle: 'normal',
    color: 'var(--text-2)',
  },
  '@media (pointer: coarse)': {
    '.cm-tooltip.cm-tooltip-autocomplete > ul > li': { minHeight: '34px', paddingBlock: '5px' },
  },
  '@media (forced-colors: active)': {
    '.cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]': { outline: '1px solid Highlight', outlineOffset: '-1px' },
  },
  // The lines a click on the PDF named, and lines shown briefly.
  '.cm-source-focus': { backgroundColor: 'color-mix(in srgb, var(--accent) 12%, transparent)' },
  '.cm-source-word': { backgroundColor: 'color-mix(in srgb, var(--accent) 28%, transparent)', borderRadius: '2px' },
  // What changed since the last commit, beside the line numbers and along the scrollbar.
  // A review's changes in the text, a block per card, as on the PDF: the
  // header, then the lines before and after, whose text starts where the
  // editor's lines do; the changed words stand out of their line's tint.
  '.cm-review-card': { marginTop: '6px', fontFamily: 'var(--sans)' },
  '.cm-review-head': { display: 'flex', alignItems: 'center', gap: '8px', height: '28px', padding: '0 4px 0 9px', borderRadius: '8px 8px 0 0', backgroundColor: 'var(--bg-muted)', fontSize: '12px', fontWeight: '500', color: 'var(--text)' },
  '.cm-review-title': { flex: '1' },
  '.cm-review-buttons': { display: 'flex', gap: '2px' },
  '.cm-review-buttons > button': { display: 'grid', placeItems: 'center', width: '26px', height: '24px', padding: '0', border: '0', borderRadius: '5px', backgroundColor: 'transparent', cursor: 'pointer' },
  '.cm-review-buttons > button:hover:not(:disabled)': { backgroundColor: 'var(--bg-hover)' },
  '.cm-review-buttons > button:disabled': { opacity: '0.4', cursor: 'default' },
  '.cm-review-buttons svg': { width: '15px', height: '15px' },
  '.cm-review-accept': { color: 'var(--green)' },
  '.cm-review-reject': { color: 'var(--danger)' },
  '.cm-review-comment': { color: 'var(--accent)' },
  '.cm-review-before': { position: 'relative', margin: '0', padding: '0 64px 0 6px', borderLeft: '3px solid color-mix(in srgb, var(--danger) 60%, transparent)', backgroundColor: 'color-mix(in srgb, var(--danger) 6%, var(--bg))', fontFamily: 'var(--mono)', whiteSpace: 'pre-wrap', wordBreak: 'break-word', overflowWrap: 'anywhere', color: 'var(--text-2)' },
  '.cm-line.cm-review-after': { position: 'relative', padding: '0 64px 0 6px', borderLeft: '3px solid color-mix(in srgb, var(--green) 60%, transparent)', backgroundColor: 'color-mix(in srgb, var(--green) 7%, var(--bg))' },
  // The labels use ::before: a flash of the line draws with ::after.
  '.cm-review-before::before, .cm-review-after::before': { content: 'attr(data-label)', position: 'absolute', top: '0', right: '8px', fontFamily: 'var(--sans)', fontSize: '11px', letterSpacing: '.04em', textTransform: 'uppercase' },
  '.cm-review-before::before': { color: 'var(--danger)' },
  '.cm-review-after::before': { color: 'var(--green)' },
  '.cm-review-removed': { backgroundColor: 'color-mix(in srgb, var(--danger) 16%, transparent)', color: 'var(--danger)', textDecoration: 'line-through', textDecorationColor: 'color-mix(in srgb, var(--danger) 60%, transparent)', borderRadius: '2px' },
  '.cm-review-added': { backgroundColor: 'color-mix(in srgb, var(--green) 20%, transparent)', borderRadius: '2px' },
  '.cm-overview-scrollbar': { display: 'none' },
  '@media (pointer: fine) and (forced-colors: none)': {
    '.cm-scroller': { scrollbarWidth: 'none' },
    '.cm-scroller::-webkit-scrollbar': { width: '0' },
    '.cm-content': { paddingRight: '14px' },
    '.cm-line': { paddingRight: '6px' },
    '.cm-overview-scrollbar': {
      display: 'block', position: 'absolute', right: '0', width: '14px', zIndex: '3', overflow: 'hidden',
      touchAction: 'none', userSelect: 'none',
    },
  },
  '.cm-change-ruler, .cm-overview-slider': { position: 'absolute', inset: '0', pointerEvents: 'none' },
  '.cm-change-ruler': { zIndex: '0' },
  '.cm-overview-slider': {
    left: '0', right: '0', borderRadius: '0', zIndex: '1', backgroundColor: 'var(--scroll-hover)', opacity: '0',
  },
  [visibleSlider]: { opacity: '1' },
  '.cm-overview-scrollbar:hover .cm-overview-slider, .cm-overview-scrollbar[data-dragging] .cm-overview-slider': { backgroundColor: 'var(--scroll-active)' },
  '@media (prefers-reduced-motion: no-preference)': {
    '.cm-overview-slider': { transition: 'opacity 0.5s ease-out 0.3s' },
    [visibleSlider]: { transition: 'opacity 0.12s ease-out' },
  },
  '.cm-ruler-mark': { position: 'absolute', left: '1px', width: '3px', borderRadius: '0' },
  '.cm-ruler-search': { left: '5px', width: '4px', backgroundColor: 'color-mix(in srgb, var(--amber, #d79b00) 68%, transparent)' },
  '.cm-ruler-problem': { left: 'auto', right: '1px', backgroundColor: 'color-mix(in srgb, var(--danger) 72%, transparent)' },
  '.cm-ruler-added': { backgroundColor: 'color-mix(in srgb, var(--green) 52%, transparent)' },
  '.cm-ruler-modified': { backgroundColor: 'color-mix(in srgb, var(--accent) 55%, transparent)' },
  '.cm-ruler-deleted': { backgroundColor: 'color-mix(in srgb, var(--danger) 58%, transparent)' },
  '.cm-change-bars': { width: '6px', marginRight: '2px' },
  '.cm-change-bars .cm-gutterElement': { position: 'relative', padding: '0', cursor: 'pointer' },
  '.cm-change-bar': { position: 'absolute', top: '0', bottom: '0', left: '1px', width: '3px', opacity: '0.75' },
  '.cm-change-first': { top: '1px', borderTopLeftRadius: '1px', borderTopRightRadius: '1px' },
  '.cm-change-last': { bottom: '1px', borderBottomLeftRadius: '1px', borderBottomRightRadius: '1px' },
  '.cm-change-added': { backgroundColor: 'var(--green, #2f9e44)' },
  '.cm-change-modified': { backgroundColor: 'var(--accent)' },
  // A deletion has no lines left: a short mark where they were.
  '.cm-change-deleted': { top: '-1.5px', bottom: 'auto', height: '3px', backgroundColor: 'var(--danger)' },
  // Words a coauthor wrote, in their colour, and their cursor with their name.
  '.cm-author': { backgroundColor: 'hsl(var(--author) 80% 55% / 0.13)', boxShadow: 'inset 0 -1.5px 0 hsl(var(--author) 65% 50% / 0.7)', borderRadius: '1px' },
  '.cm-remote-cursor': { position: 'relative', display: 'inline-block', width: '0', height: '1.25em', verticalAlign: 'text-top', borderLeft: '2px solid hsl(var(--author) 70% 48%)', marginLeft: '-1px', marginRight: '-1px', pointerEvents: 'auto' },
  // A wider place to point at than the caret's two pixels.
  '.cm-remote-cursor::before': { content: '""', position: 'absolute', top: '0', bottom: '0', left: '-5px', width: '9px' },
  '.cm-remote-flag': { position: 'absolute', bottom: '100%', left: '-2px', zIndex: '4', padding: '1px 6px', borderRadius: '4px 4px 4px 0', backgroundColor: 'hsl(var(--author) 70% 42%)', color: '#fff', font: '500 11px/1.45 var(--sans)', whiteSpace: 'nowrap', pointerEvents: 'none', opacity: '0', transition: 'opacity .15s' },
  '.cm-remote-flag::after': { content: 'attr(data-name)' },
  '.cm-remote-cursor[data-first] .cm-remote-flag': { bottom: 'auto', top: '100%', borderRadius: '0 4px 4px 4px' },
  // The name shows when the cursor arrives or moves, and under the pointer.
  '.cm-remote-cursor[data-fresh] .cm-remote-flag': { animation: 'cm-remote-flag 2.4s ease-out' },
  '.cm-remote-cursor:hover .cm-remote-flag': { opacity: '1', animation: 'none' },
  '@keyframes cm-remote-flag': { '0%, 70%': { opacity: '1' }, '100%': { opacity: '0' } },
  '@media (prefers-reduced-motion: reduce)': { '.cm-remote-cursor[data-fresh] .cm-remote-flag': { animation: 'none' } },
});

// Words coauthors wrote on Overleaf: marks that follow the author's edits
// until the file is shown again.
export interface AuthorSpan { from: number; to: number; id: string; label: string }
const setAuthors = StateEffect.define<AuthorSpan[]>();
const authorsField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setAuthors)) {
      const length = tr.state.doc.length;
      return Decoration.set(effect.value.filter(span => span.from < span.to && span.to <= length)
        .map(span => Decoration.mark({ class: 'cm-author', attributes: { style: `--author: ${personHue(span.id)}`, title: span.label } }).range(span.from, span.to)), true);
    }
    return value.map(tr.changes);
  },
  provide: field => EditorView.decorations.from(field),
});

// Coauthors' cursors, at the line and column Overleaf reports.
export interface RemoteCursor { client: string; id: string; name: string; line: number; column: number }
const setCursors = StateEffect.define<RemoteCursor[]>();
const cursorsField = StateField.define<RemoteCursor[]>({
  create: () => [],
  update: (value, tr) => { for (const effect of tr.effects) if (effect.is(setCursors)) return effect.value; return value; },
});
class CursorWidget extends WidgetType {
  constructor(readonly cursor: RemoteCursor, readonly first: boolean) { super(); }
  eq(other: CursorWidget) { return other.cursor.client === this.cursor.client && other.cursor.name === this.cursor.name && other.cursor.line === this.cursor.line && other.cursor.column === this.cursor.column && other.first === this.first; }
  toDOM(view: EditorView) {
    const doc = view.dom.ownerDocument, caret = doc.createElement('span'), flag = doc.createElement('span');
    caret.className = 'cm-remote-cursor'; caret.style.setProperty('--author', String(personHue(this.cursor.id)));
    caret.setAttribute('aria-hidden', 'true'); caret.dataset.fresh = '';
    if (this.first) caret.dataset.first = '';
    // The name is drawn, so it is never part of the text read or copied.
    flag.className = 'cm-remote-flag'; flag.dataset.name = this.cursor.name;
    caret.append(flag);
    return caret;
  }
  ignoreEvent() { return true; }
}
const cursorsView = EditorView.decorations.compute([cursorsField, 'doc'], state => {
  const doc = state.doc;
  return Decoration.set(state.field(cursorsField).map(cursor => {
    const line = doc.line(Math.min(Math.max(cursor.line, 0), doc.lines - 1) + 1), at = line.from + Math.min(Math.max(cursor.column, 0), line.length);
    return Decoration.widget({ widget: new CursorWidget(cursor, line.number === 1), side: 1 }).range(at);
  }), true);
});

// The focus: lines named by a click on the PDF or a change in the Changes
// view, and within them the words picked on the PDF, until the text is edited.
const setFocus = StateEffect.define<{ lines: [number, number][]; word?: [number, number] }>();
const focusField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setFocus)) {
      const doc = tr.state.doc, lines = new Set<number>(), word = effect.value.word;
      for (const [from, to] of effect.value.lines) for (let line = from; line < Math.max(to, from + 1) && line < doc.lines; line++) lines.add(line);
      const marks = [...lines].sort((a, b) => a - b).map(line => Decoration.line({ class: 'cm-source-focus' }).range(doc.line(line + 1).from));
      if (word && word[1] > word[0] && word[1] <= doc.length) marks.push(Decoration.mark({ class: 'cm-source-word' }).range(word[0], word[1]));
      return Decoration.set(marks, true);
    }
    return tr.docChanged ? Decoration.none : value;
  },
  provide: field => EditorView.decorations.from(field),
});

// A flash: lines shown briefly, as the PDF marks a place it shows.
const setFlash = StateEffect.define<[number, number][]>();
const flashField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setFlash)) {
      const doc = tr.state.doc, lines = new Set<number>();
      for (const [from, to] of effect.value) for (let line = from; line < Math.max(to, from + 1) && line < doc.lines; line++) lines.add(line);
      return Decoration.set([...lines].sort((a, b) => a - b).map(line => Decoration.line({ class: 'cm-source-flash' }).range(doc.line(line + 1).from)));
    }
    return value.map(tr.changes);
  },
  provide: field => EditorView.decorations.from(field),
});

// One line's part of a change's bar: the bars of a change's lines join into
// one rounded mark, drawn like the marks along the scrollbar.
class ChangeBar extends GutterMarker {
  constructor(readonly name: string) { super(); }
  eq(other: ChangeBar) { return other.name === this.name; }
  toDOM(view: EditorView) { const bar = view.dom.ownerDocument.createElement('div'); bar.className = this.name; return bar; }
}
const bars = new Map<string, ChangeBar>();
const bar = (kind: ChangeKind, first: boolean, last: boolean) => {
  const name = `cm-change-bar cm-change-${kind}${first ? ' cm-change-first' : ''}${last ? ' cm-change-last' : ''}`;
  if (!bars.has(name)) bars.set(name, new ChangeBar(name));
  return bars.get(name)!;
};

/** Lines (0-based, end excluded) that differ from `base`, by kind. A deletion
 *  is an empty range at the line after it. */
export function changedLines(base: Text, doc: Text, chunks = Chunk.build(base, doc)) {
  return chunks.map(chunk => {
    const kind: ChangeKind = !base.length || chunk.fromA === chunk.toA ? 'added' : chunk.fromB === chunk.toB ? 'deleted' : 'modified';
    const from = doc.lineAt(Math.min(chunk.fromB, doc.length)).number - 1;
    const to = kind === 'deleted' ? from : doc.lineAt(Math.max(chunk.fromB, Math.min(chunk.toB, doc.length + 1) - 1)).number;
    return { kind, from, to };
  });
}

function mapPositions(fromDoc: Text, toDoc: Text, positions: number[]) {
  if (!positions.length) return positions;
  const changes = diff(fromDoc.toString(), toDoc.toString(), { timeout: 100 });
  return positions.map(pos => {
    let delta = 0;
    for (const change of changes) {
      if (pos < change.fromA) break;
      if (change.fromA === change.toA) {
        if (pos === change.fromA) return Math.max(0, Math.min(toDoc.length, change.toB));
      } else if (pos < change.toA) {
        const target = change.fromB + Math.min(pos - change.fromA, change.toB - change.fromB);
        return Math.max(0, Math.min(toDoc.length, target));
      }
      delta = change.toB - change.toA;
    }
    return Math.max(0, Math.min(toDoc.length, pos + delta));
  });
}

export const markCompileBase = StateEffect.define<void>();
export const setProblemLines = StateEffect.define<number[]>();
export const problemPositions = StateField.define<{ source: number[]; positions: number[]; compileDoc: Text; compileMap: ChangeDesc | null }>({
  create: state => ({ source: [], positions: [], compileDoc: state.doc, compileMap: ChangeSet.empty(state.doc.length) }),
  update(value, tr) {
    let { source, positions, compileDoc, compileMap } = value;
    if (tr.docChanged) {
      if (tr.isUserEvent('input.replace')) {
        positions = mapPositions(tr.startState.doc, tr.newDoc, positions);
        compileMap = null;
      } else {
        positions = positions.map(pos => tr.changes.mapPos(pos, 1));
        compileMap = compileMap ? compileMap.composeDesc(tr.changes) : null;
      }
    }
    for (const effect of tr.effects) {
      if (effect.is(markCompileBase)) {
        compileDoc = tr.newDoc;
        compileMap = ChangeSet.empty(tr.newDoc.length);
      } else if (effect.is(setProblemLines)) {
        source = effect.value;
        const offsets = source
          .filter(n => n >= 1 && n <= compileDoc.lines)
          .map(n => compileDoc.line(n).from);
        positions = compileMap
          ? offsets.map(offset => compileMap!.mapPos(offset, 1))
          : mapPositions(compileDoc, tr.newDoc, offsets);
      }
    }
    if (source === value.source && positions === value.positions && compileDoc === value.compileDoc && compileMap === value.compileMap) return value;
    return { source, positions, compileDoc, compileMap };
  },
});

const MAX_SEARCH_MARKS = 600;
const SEARCH_SLICE = 64_000;
const flatDocs = new WeakMap<Text, string>();

function flatText(doc: Text): string {
  let text = flatDocs.get(doc);
  if (text === undefined) {
    text = doc.toString();
    flatDocs.set(doc, text);
  }
  return text;
}

function codePointBefore(text: string, pos: number) {
  if (pos <= 0) return '';
  const code = text.charCodeAt(pos - 1);
  if (code >= 0xdc00 && code <= 0xdfff && pos >= 2) {
    const hi = text.charCodeAt(pos - 2);
    if (hi >= 0xd800 && hi <= 0xdbff) return text.slice(pos - 2, pos);
  }
  return text[pos - 1];
}

function codePointAtPos(text: string, pos: number) {
  if (pos >= text.length) return '';
  return String.fromCodePoint(text.codePointAt(pos)!);
}

function isWholeWord(text: string, from: number, to: number, cat: (ch: string) => CharCategory) {
  return (cat(codePointBefore(text, from)) !== CharCategory.Word || cat(codePointAtPos(text, from)) !== CharCategory.Word)
    && (cat(codePointAtPos(text, to)) !== CharCategory.Word || cat(codePointBefore(text, to)) !== CharCategory.Word);
}

// Scan one time-bounded slice of non-empty overview search marks.
// - Literal queries slice CodeMirror's NFKD SearchCursor to 64 KB windows with
//   full pattern overlap so large documents never stall a frame and long
//   boundary-crossing matches stay intact.
// - Regex queries run native RegExp against the cached full-document string so
//   anchors, lookarounds and multi-line matches keep exact full-document
//   semantics without artificial slice-boundary artifacts, yielding between
//   matches when the budget elapses.
export function scanSearchSlice(
  state: EditorState,
  from: number,
  offsets: number[],
  query = getSearchQuery(state),
  budgetMs = 8,
): { nextFrom: number; done: boolean } {
  if (!query.valid) return { nextFrom: state.doc.length + 1, done: true };
  const { doc } = state, stride = Math.max(1, Math.ceil(doc.lines / MAX_SEARCH_MARKS));
  const started = performance.now();

  if (query.regexp) {
    let re: RegExp;
    try {
      re = new RegExp(query.search, query.caseSensitive ? 'gmu' : 'gmui');
    } catch {
      return { nextFrom: doc.length + 1, done: true };
    }
    const text = flatText(doc);
    const wordAt = query.wholeWord ? state.charCategorizer(state.selection.main.head) : null;
    let pos = from, checks = 0;
    while (pos <= text.length && offsets.length < MAX_SEARCH_MARKS) {
      re.lastIndex = pos;
      const match = re.exec(text);
      if (!match) return { nextFrom: doc.length + 1, done: true };
      const matchFrom = match.index, matchTo = matchFrom + match[0].length;
      if (matchFrom < matchTo
        && (!wordAt || isWholeWord(text, matchFrom, matchTo, wordAt))
        && (!query.test || query.test(match[0], state, matchFrom, matchTo))) {
        const line = doc.lineAt(matchFrom);
        const prevLine = offsets.length ? doc.lineAt(offsets[offsets.length - 1]).number : 0;
        if (line.number > prevLine) offsets.push(matchFrom);
        const nextLine = line.number + stride;
        if (nextLine > doc.lines) return { nextFrom: doc.length + 1, done: true };
        pos = Math.max(matchTo, doc.line(nextLine).from);
      } else if (matchFrom < matchTo) {
        pos = matchTo;
      } else {
        if (matchFrom >= text.length) return { nextFrom: doc.length + 1, done: true };
        const cp = text.codePointAt(matchFrom)!;
        pos = matchFrom + (cp > 0xffff ? 2 : 1);
      }
      if (((++checks & 15) === 0 || budgetMs <= 0) && performance.now() - started >= budgetMs) {
        return { nextFrom: pos, done: false };
      }
    }
    return { nextFrom: doc.length + 1, done: true };
  }

  const overlap = Math.max(16, query.search.length * 3);
  const sliceSize = Math.max(SEARCH_SLICE, overlap * 2);
  while (from <= doc.length && offsets.length < MAX_SEARCH_MARKS) {
    const sliceEnd = Math.min(doc.length, from + sliceSize);
    let pos = from, exhausted = false;
    while (pos <= sliceEnd && offsets.length < MAX_SEARCH_MARKS) {
      const match = query.getCursor(state, pos, sliceEnd).next();
      if (match.done) { exhausted = true; break; }
      if (match.value.from < match.value.to) {
        const line = doc.lineAt(match.value.from);
        const prevLine = offsets.length ? doc.lineAt(offsets[offsets.length - 1]).number : 0;
        if (line.number > prevLine) offsets.push(match.value.from);
        const nextLine = line.number + stride;
        if (nextLine > doc.lines) return { nextFrom: doc.length + 1, done: true };
        pos = Math.max(match.value.to, doc.line(nextLine).from);
      } else {
        pos = match.value.from + 1;
      }
      if (performance.now() - started >= budgetMs) return { nextFrom: pos, done: false };
    }
    if (offsets.length >= MAX_SEARCH_MARKS || (exhausted && sliceEnd >= doc.length) || pos > doc.length) {
      return { nextFrom: doc.length + 1, done: true };
    }
    from = exhausted ? Math.max(pos, from + 1, sliceEnd - overlap) : pos;
    if (performance.now() - started >= budgetMs) return { nextFrom: from, done: false };
  }
  return { nextFrom: doc.length + 1, done: true };
}

// Synchronous helper for small documents and unit tests.
export function searchMarkOffsets(state: EditorState, query = getSearchQuery(state)): number[] {
  const offsets: number[] = [];
  let cursor = 0;
  for (;;) {
    const { nextFrom, done } = scanSearchSlice(state, cursor, offsets, query, Number.POSITIVE_INFINITY);
    if (done || nextFrom <= cursor) break;
    cursor = nextFrom;
  }
  return offsets;
}

// The scroller remains the source of truth for wheel, keyboard and pointer scrolling.
// Only the slider moves on scroll. Rebuild the three lanes when their inputs change.
function changeRuler() {
  return ViewPlugin.fromClass(class {
    readonly track: HTMLDivElement;
    readonly ruler: HTMLDivElement;
    readonly slider: HTMLDivElement;
    private travel = 0;
    private range = 0;
    private grab = 0;
    private fadeTimer?: number;
    private searchTimer?: number;
    private searchToken = 0;
    private searchOffsets: number[] = [];

    constructor(readonly view: EditorView) {
      const doc = view.dom.ownerDocument;
      this.track = doc.createElement('div');
      this.track.className = 'cm-overview-scrollbar';
      this.track.setAttribute('aria-hidden', 'true');
      this.ruler = doc.createElement('div');
      this.ruler.className = 'cm-change-ruler';
      this.slider = doc.createElement('div');
      this.slider.className = 'cm-overview-slider';
      this.track.append(this.ruler, this.slider);
      view.dom.appendChild(this.track);
      view.scrollDOM.addEventListener('scroll', this.onScroll);
      this.track.onpointerdown = event => {
        if (!event.isPrimary || event.button !== 0 || !this.travel) return;
        event.preventDefault();
        const slider = this.slider.getBoundingClientRect();
        this.grab = event.clientY >= slider.top && event.clientY <= slider.bottom ? event.clientY - slider.top : slider.height / 2;
        this.track.setPointerCapture(event.pointerId);
        this.track.toggleAttribute('data-dragging', true);
        this.move(event);
      };
      this.track.onpointermove = event => { if (this.track.hasPointerCapture(event.pointerId)) this.move(event); };
      this.track.onlostpointercapture = () => this.track.removeAttribute('data-dragging');
      this.track.onwheel = event => {
        if (event.ctrlKey || !this.range) return;
        const unit = event.deltaMode === 1 ? view.defaultLineHeight : event.deltaMode === 2 ? view.scrollDOM.clientHeight : 1;
        event.preventDefault();
        view.scrollDOM.scrollBy(event.deltaX * unit, event.deltaY * unit);
      };
      this.syncSearch();
      this.draw();
    }

    private cancelSearch() {
      this.searchToken++;
      this.track.ownerDocument.defaultView?.clearTimeout(this.searchTimer);
      this.searchTimer = undefined;
    }

    private syncSearch() {
      this.cancelSearch();
      const { state } = this.view;
      if (!searchPanelOpen(state) || !this.track.offsetWidth) {
        this.searchOffsets = [];
        return;
      }
      const win = this.track.ownerDocument.defaultView;
      const query = getSearchQuery(state);
      if (!query.valid) {
        this.searchOffsets = [];
        return;
      }
      const token = this.searchToken;
      const runSlice = (cursor: number, offsets: number[]) => {
        if (token !== this.searchToken || !this.track.isConnected || !this.track.offsetWidth) return;
        const { nextFrom, done } = scanSearchSlice(this.view.state, cursor, offsets, query, 8);
        this.searchOffsets = offsets;
        this.draw();
        if (!done && win) {
          this.searchTimer = win.setTimeout(() => {
            this.searchTimer = undefined;
            runSlice(nextFrom, offsets);
          }, 0);
        }
      };
      if (state.doc.length > 100_000 && win) {
        this.searchOffsets = [];
        this.searchTimer = win.setTimeout(() => {
          this.searchTimer = undefined;
          runSlice(0, []);
        }, 120);
        return;
      }
      runSlice(0, []);
    }

    private move(event: PointerEvent) {
      if (!this.travel) return;
      const y = event.clientY - this.track.getBoundingClientRect().top - this.grab;
      this.view.scrollDOM.scrollTop = y * this.range / this.travel;
    }

    private onScroll = () => {
      this.position();
      const win = this.track.ownerDocument.defaultView!;
      this.track.toggleAttribute('data-scrolling', true);
      win.clearTimeout(this.fadeTimer);
      this.fadeTimer = win.setTimeout(() => this.track.removeAttribute('data-scrolling'), 800);
    };

    private position = () => {
      const fraction = this.range ? Math.max(0, Math.min(1, this.view.scrollDOM.scrollTop / this.range)) : 0;
      this.slider.style.transform = `translateY(${fraction * this.travel}px)`;
    };

    update(update: ViewUpdate) {
      const { state, startState } = update;
      const searchChanged = searchPanelOpen(state) !== searchPanelOpen(startState)
        || (searchPanelOpen(state) && (update.docChanged || getSearchQuery(state) !== getSearchQuery(startState)))
        || (update.geometryChanged && searchPanelOpen(state) && !this.searchOffsets.length && !this.searchTimer && Boolean(this.track.offsetWidth));
      if (searchChanged) this.syncSearch();
      if (update.docChanged || update.geometryChanged || update.heightChanged || baseMoved(update)
        || state.field(problemPositions) !== startState.field(problemPositions)
        || searchChanged) this.draw();
    }

    draw() {
      const view = this.view;
      view.requestMeasure({
        key: this,
        read: () => {
          if (!this.track.offsetWidth) return null;
          const { state, scrollDOM } = view, { doc } = state;
          const rect = scrollDOM.getBoundingClientRect(), viewport = scrollDOM.clientHeight;
          if (!viewport) return null;
          // Only the thumb includes the blank space for scrolling past the last line.
          const height = Math.max(scrollDOM.scrollHeight, 1);
          const docHeight = Math.max(view.lineBlockAt(doc.length).bottom, 1);
          const scale = Math.min(1, viewport / docHeight);
          const topOffset = docHeight < viewport ? view.documentTop - rect.top + scrollDOM.scrollTop : 0;
          const line = (number: number) => view.lineBlockAt(doc.line(Math.min(number, doc.lines)).from);
          const marks: { kind: string; top: number; height: number }[] = [];
          const mark = (kind: string, top: number, bottom = top) => {
            const size = Math.max(2, (bottom - top) * scale);
            marks.push({ kind, top: Math.max(0, Math.min(viewport - size, (top + topOffset) * scale)), height: size });
          };
          for (const change of barChanges(state)) {
            const start = line(change.from + 1).top;
            const end = change.to === doc.lines - 1 && !doc.line(doc.lines).length ? docHeight : line(Math.max(change.to, change.from + 1)).bottom;
            mark(change.kind, start, change.kind === 'deleted' ? start : end);
          }
          for (const pos of state.field(problemPositions).positions) {
            mark('problem', view.lineBlockAt(Math.min(pos, doc.length)).top);
          }
          if (searchPanelOpen(state) && this.searchOffsets.length) {
            let lastTop = -Infinity;
            for (const offset of this.searchOffsets) {
              const top = view.lineBlockAt(Math.min(offset, doc.length)).top;
              if (top * scale - lastTop >= 2) {
                mark('search', top);
                lastTop = top * scale;
              }
            }
          }
          return { top: rect.top - view.dom.getBoundingClientRect().top, viewport, height, marks };
        },
        write: layout => {
          if (!layout) return;
          const { top, viewport, height, marks } = layout;
          this.track.style.top = `${top}px`;
          this.track.style.height = `${viewport}px`;
          const size = Math.min(viewport, Math.max(28, viewport * viewport / height));
          this.range = Math.max(0, height - viewport);
          this.travel = viewport - size;
          this.slider.hidden = !this.range;
          this.slider.style.height = `${size}px`;
          this.position();
          this.ruler.replaceChildren(...marks.map(mark => {
            const element = view.dom.ownerDocument.createElement('div');
            element.className = `cm-ruler-mark cm-ruler-${mark.kind}`;
            element.style.top = `${mark.top}px`;
            element.style.height = `${mark.height}px`;
            return element;
          }));
        },
      });
    }
    destroy() {
      this.view.scrollDOM.removeEventListener('scroll', this.onScroll);
      this.track.ownerDocument.defaultView?.clearTimeout(this.fadeTimer);
      this.cancelSearch();
      this.track.remove();
    }
  });
}

// Bars beside the lines that changed since the last commit, and their marks
// along the scrollbar, kept up to date as the author types. A save moves the
// base the bars compare with (setBase); the field stays, so every reader,
// including a measure asked for before the save, finds it.
// null means untracked. A committed empty file still has a real comparison base.
export const setBase = StateEffect.define<Text | null>();
const buildBars = (base: Text | null, doc: Text) => ({ base, chunks: base ? Chunk.build(base, doc) : [] });
const barsField = StateField.define<{ base: Text | null; chunks: readonly Chunk[] }>({
  create: state => buildBars(null, state.doc),
  update: (value, tr) => {
    // Effects apply in order: the last base wins.
    const base = tr.effects.reduce<Text | null | undefined>((last, effect) => effect.is(setBase) ? effect.value : last, undefined);
    if (base !== undefined) return buildBars(base, tr.newDoc);
    return tr.docChanged && value.base ? { base: value.base, chunks: Chunk.updateB(value.chunks, value.base, tr.newDoc, tr.changes) } : value;
  },
});
/** The lines that changed since the bars' base. */
export const barChanges = (state: EditorState) => { const { base, chunks } = state.field(barsField); return base ? changedLines(base, state.doc, chunks) : []; };
// The ruler redraws on edits; a base moved without one needs its own redraw.
const baseMoved = (update: ViewUpdate) => update.startState.field(barsField).base !== update.state.field(barsField).base;
export function changeBars(base: Text | null, onClick?: (line: number) => void): Extension {
  return [barsField.init(state => buildBars(base, state.doc)), problemPositions, changeRuler(), gutter({
    class: 'cm-change-bars',
    markers: view => {
      const doc = view.state.doc, marks: { from: number; marker: GutterMarker }[] = [];
      for (const change of barChanges(view.state)) {
        if (change.kind === 'deleted') marks.push({ from: doc.line(Math.min(change.from + 1, doc.lines)).from, marker: bar('deleted', true, true) });
        else for (let line = change.from; line < change.to; line++) marks.push({ from: doc.line(line + 1).from, marker: bar(change.kind, line === change.from, line === change.to - 1) });
      }
      return RangeSet.of(marks.map(mark => mark.marker.range(mark.from)), true);
    },
    domEventHandlers: { mousedown: (view, line) => { onClick?.(view.state.doc.lineAt(line.from).number - 1); return Boolean(onClick); } },
  })];
}

// A review's changes in the text, as its cards show them on the PDF: a block
// per card, under a header with the card's title and actions, the lines as
// they were (read-only, struck words marked), then the lines as they are now
// with the written words marked. The parts keep their places as the author
// types; a decided change leaves its block.
export interface ReviewState {
  /** The text each change replaced its parts of. */
  before: string;
  labels: { before: string; after: string };
  /** Each change's parts: [from, to) in `before`, [at, end) in the document. */
  parts: Map<string, { from: number; to: number; at: number; end: number }[]>;
  decisions: Map<string, string>;
  cards: { title: string; units: string[]; actions: { kind: string; label: string; lock: string | null }[] }[];
}
const setReview = StateEffect.define<ReviewState | null>();
const updateReview = StateEffect.define<Pick<ReviewState, 'decisions' | 'cards' | 'labels'>>();
const ICONS: Record<string, string> = {
  accept: '<path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
  reject: '<path d="M4.5 4.5l7 7M11.5 4.5l-7 7" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
  comment: '<path d="M3 4.5A1.5 1.5 0 014.5 3h7A1.5 1.5 0 0113 4.5v5a1.5 1.5 0 01-1.5 1.5H7l-3 2.5V11h.5A1.5 1.5 0 013 9.5z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>',
};
class CardHead extends WidgetType {
  constructor(readonly card: ReviewState['cards'][number], readonly units: string[], readonly before: string, readonly removed: [number, number][], readonly label: string, readonly options: SourceEditorOptions) { super(); }
  eq(other: CardHead) {
    return other.before === this.before && other.label === this.label && JSON.stringify([other.card, other.units, other.removed]) === JSON.stringify([this.card, this.units, this.removed]);
  }
  toDOM(view: EditorView) {
    const doc = view.dom.ownerDocument;
    const block = doc.createElement('div'), head = doc.createElement('div'), title = doc.createElement('span'), buttons = doc.createElement('span');
    block.className = 'cm-review-card'; head.className = 'cm-review-head'; title.className = 'cm-review-title'; buttons.className = 'cm-review-buttons';
    title.textContent = this.card.title;
    for (const action of this.card.actions) {
      const button = doc.createElement('button');
      button.type = 'button'; button.className = `cm-review-${action.kind}`;
      button.title = action.lock || action.label; button.setAttribute('aria-label', action.label); button.disabled = Boolean(action.lock);
      button.innerHTML = `<svg viewBox="0 0 16 16" aria-hidden="true">${ICONS[action.kind] ?? ''}</svg>`;
      // The caret stays where it was.
      button.addEventListener('mousedown', event => event.preventDefault());
      button.addEventListener('click', () => this.options.onDecide?.(this.units, action.kind));
      buttons.append(button);
    }
    head.append(title, buttons); block.append(head);
    if (this.before) {
      const row = doc.createElement('div');
      row.className = 'cm-review-before'; row.dataset.label = this.label;
      let at = 0;
      for (const [from, to] of this.removed) {
        row.append(this.before.slice(at, from));
        const word = doc.createElement('span');
        word.className = 'cm-review-removed'; word.textContent = this.before.slice(from, to);
        row.append(word); at = to;
      }
      row.append(this.before.slice(at));
      block.append(row);
    }
    return block;
  }
  ignoreEvent() { return true; }
}
// The start of the line holding `at`, and the end of the line holding the
// character before `end` (a part that ends with a line break ends its line).
const lineStart = (text: string, at: number) => text.lastIndexOf('\n', at - 1) + 1;
const lineEnd = (text: string, at: number, end: number) => { const last = end > at && text[end - 1] === '\n' ? end - 1 : end, next = text.indexOf('\n', last); return next < 0 ? text.length : next; };
function reviewDecorations(review: ReviewState | null, doc: Text, options: SourceEditorOptions) {
  if (!review) return Decoration.none;
  const ranges = [], text = doc.toString();
  for (const card of review.cards) {
    const units = card.units.filter(id => review.parts.has(id) && (review.decisions.get(id) ?? 'pending') === 'pending');
    const parts = units.flatMap(id => review.parts.get(id)!);
    if (!parts.length) continue;
    const removing = parts.filter(part => part.to > part.from), adding = parts.filter(part => part.end > part.at);
    const first = Math.min(...parts.map(part => part.at)), last = Math.max(...parts.map(part => part.end));
    // The lines as they were, around what was removed.
    let before = '', removed: [number, number][] = [];
    if (removing.length) {
      const from = lineStart(review.before, Math.min(...removing.map(part => part.from)));
      const to = lineEnd(review.before, from, Math.max(...removing.map(part => part.to)));
      before = review.before.slice(from, to);
      removed = removing.map(part => [part.from - from, Math.min(part.to, to) - from] as [number, number]).sort((a, b) => a[0] - b[0]);
    }
    const top = lineStart(text, first);
    ranges.push(Decoration.widget({ widget: new CardHead(card, units, before, removed, review.labels.before, options), block: true, side: -1 }).range(top));
    // The lines as they are now, with what was written.
    if (adding.length) {
      const end = lineEnd(text, first, last);
      for (let line = doc.lineAt(top); ; line = doc.line(line.number + 1)) {
        ranges.push(Decoration.line({ class: 'cm-review-after', attributes: line.from === top ? { 'data-label': review.labels.after } : {} }).range(line.from));
        if (line.to >= end || line.number === doc.lines) break;
      }
      for (const part of adding) ranges.push(Decoration.mark({ class: 'cm-review-added' }).range(part.at, part.end));
    }
  }
  return Decoration.set(ranges, true);
}
const reviewField = StateField.define<ReviewState | null>({
  create: () => null,
  update(review, tr) {
    for (const effect of tr.effects) if (effect.is(setReview)) return effect.value;
    if (!review) return review;
    let next = review;
    if (tr.docChanged) next = { ...next, parts: new Map([...next.parts].map(([id, parts]) => [id, parts.map(part => {
      const at = tr.changes.mapPos(part.at, 1);
      return { ...part, at, end: Math.max(at, tr.changes.mapPos(part.end, -1)) };
    })])) };
    for (const effect of tr.effects) if (effect.is(updateReview)) next = { ...next, ...effect.value };
    return next;
  },
});
const reviewView = (options: SourceEditorOptions) => EditorView.decorations.compute([reviewField, 'doc'], state => reviewDecorations(state.field(reviewField), state.doc, options));

export class SourceCodeEditor {
  view: EditorView;
  private editable = new Compartment();
  private font = new Compartment();
  private unsubscribeFont: () => void;
  private silent = false;
  private review: Extension;
  // The version whose review changes are shown.
  private reviewKey: string | null = null;
  private completionContext: SourceCompletionContext | null = null;
  private fileName: string | undefined;

  constructor(private options: SourceEditorOptions) {
    this.review = [reviewField, reviewView(options)];
    // The editor may open inside a panel that is already in a pop-out window.
    this.view = new EditorView({ parent: options.parent, state: this.state('', null), root: options.parent.getRootNode() as Document | ShadowRoot });
    this.unsubscribeFont = onEditorFontSize(size => this.view.dispatch({ effects: this.font.reconfigure(fontTheme(size)) }));
  }

  private state(text: string, base: Text | null, file?: string) {
    const options = this.options;
    return EditorState.create({ doc: text, extensions: [
      lineNumbers(), highlightActiveLineGutter(), highlightActiveLine(), drawSelection(), history(), bracketMatching(),
      autocompletion({
        override: [latexCompletionSource(() => this.completionContext, () => this.fileName)],
        icons: false,
        defaultKeymap: false,
        activateOnCompletion: shouldActivateAfterCompletion,
        maxRenderedOptions: 40,
      }),
      Prec.highest(keymap.of([
        ...completionKeymap,
        { key: 'Mod-i', run: startCompletion },
        { key: 'Tab', run: acceptCompletion },
      ])),
      search({ top: false }), highlightSelectionMatches(), languageFor(file), syntaxHighlighting(highlight), EditorView.lineWrapping, theme, this.font.of(fontTheme(editorFontSize())),
      this.editable.of(EditorState.readOnly.of(false)), changeBars(base, options.onChangeBar), completionOriginField, focusField, flashField, this.review, authorsField, cursorsField, cursorsView,
      EditorView.contentAttributes.of({ 'aria-label': options.label, spellcheck: 'false', autocapitalize: 'off', autocorrect: 'off' }),
      keymap.of([
        { key: 'Mod-s', preventDefault: true, run: () => { options.onSave(); return true; } },
        { key: 'Mod-Enter', preventDefault: true, run: () => { options.onSave(); return true; } },
        ...searchKeymap, ...historyKeymap, indentWithTab, ...defaultKeymap,
        { key: 'Escape', run: view => closeCompletion(view) || options.onEscape() },
      ]),
      EditorView.updateListener.of(update => {
        if (update.docChanged && !this.silent) options.onChange();
        if (options.onCursor && update.selectionSet && !this.silent && update.transactions.some(tr => tr.isUserEvent('select') || tr.isUserEvent('input') || tr.isUserEvent('delete')))
          options.onCursor(update.state.doc.lineAt(update.state.selection.main.head).number - 1);
      }),
    ] });
  }

  get text() { return this.view.state.doc.toString(); }

  /** Snapshots the saved buffer as the pending origin for an in-flight completion refresh. */
  beginCompletionRefresh() {
    this.view.dispatch({ effects: beginCompletionOriginRefresh.of() });
  }

  /** Discards a pending completion-origin snapshot if the refresh failed. */
  discardCompletionRefresh() {
    this.view.dispatch({ effects: discardCompletionOriginRefresh.of() });
  }

  /** Updates project-scoped metadata used by LaTeX/Typst completions. */
  setCompletions(context: SourceCompletionContext | null) {
    this.completionContext = context;
    if (context) this.view.dispatch({ effects: commitCompletionOriginRefresh.of() });
    else this.view.dispatch({ effects: discardCompletionOriginRefresh.of() });
  }

  /** Shows a file, with a fresh undo history, beside its last commit. */
  load(text: string, base: string | null, file?: string) {
    this.fileName = file;
    this.silent = true;
    try { this.view.setState(this.state(text, base === null ? null : this.view.state.toText(base), file)); } finally { this.silent = false; }
    this.reviewKey = null;
  }

  /** Shows a review's changes in the text. `key` names the version of the
   *  file they were found in, `text`: they are placed only over that text,
   *  then follow the author's edits, and while the key stays only their
   *  decisions and cards change. */
  showReview(review: (ReviewState & { key: string; text: string }) | null) {
    if (!review) {
      if (this.reviewKey !== null) { this.reviewKey = null; this.view.dispatch({ effects: setReview.of(null) }); }
      return;
    }
    const { key, text, ...state } = review;
    if (key === this.reviewKey) {
      this.view.dispatch({ effects: updateReview.of({ decisions: state.decisions, cards: state.cards, labels: state.labels }) });
      return;
    }
    if (this.view.state.doc.toString() !== text) return;
    this.reviewKey = key;
    this.view.dispatch({ effects: setReview.of(state) });
  }

  /** Marks the words coauthors wrote, where they changed the file since
   *  its last commit; `text` is the file they were found in. */
  showAuthors(spans: AuthorSpan[], text: string) {
    if (this.view.state.doc.toString() !== text) return;
    // Untracked files have no Git bars, but all their authors are relevant.
    const { base, chunks } = this.view.state.field(barsField);
    const changed = base ? chunks.map(chunk => [chunk.fromB, chunk.toB]) : [[0, this.view.state.doc.length]];
    const shown = spans.flatMap(span => changed.flatMap(([from, to]) => { const start = Math.max(from, span.from), end = Math.min(to, span.to); return end > start ? [{ ...span, from: start, to: end }] : []; }));
    this.view.dispatch({ effects: setAuthors.of(shown) });
  }

  /** Shows coauthors' cursors in this file. */
  showCursors(cursors: RemoteCursor[]) {
    const now = this.view.state.field(cursorsField);
    if (JSON.stringify(now) !== JSON.stringify(cursors)) this.view.dispatch({ effects: setCursors.of(cursors) });
  }

  /** The text the bars compare with changed: after a commit, or when a
   *  task's save starts a new round. */
  setBase(base: string | null) {
    this.view.dispatch({ effects: setBase.of(base === null ? null : this.view.state.toText(base)) });
  }

  /** Snapshots the compiled document so late diagnostics map across edits made during the build. */
  markCompileBase() {
    this.view.dispatch({ effects: markCompileBase.of() });
  }

  setProblems(lines: number[]) {
    const previous = this.view.state.field(problemPositions).source;
    if (previous.length !== lines.length || previous.some((line, i) => line !== lines[i]))
      this.view.dispatch({ effects: setProblemLines.of(lines) });
  }

  /** Replaces the whole text as one edit, which the author can undo. */
  replace(text: string) { this.view.dispatch({ changes: { from: 0, to: this.view.state.doc.length, insert: text }, userEvent: 'input.replace', effects: clearCompletionOrigin.of() }); }

  setReadOnly(readOnly: boolean) { this.view.dispatch({ effects: this.editable.reconfigure(EditorState.readOnly.of(readOnly)) }); }

  /** Scrolls lines into view, a third down the editor, puts the caret at
   *  their start (or at `word`, characters picked within them) and, with
   *  `mark`, highlights them (or the `marks` within them) and the word until
   *  the text changes. */
  reveal([from, to]: [number, number], { mark = false, caret = true, marks, word, smooth = false }: { mark?: boolean; caret?: boolean; marks?: [number, number][]; word?: [number, number]; smooth?: boolean } = {}) {
    const view = this.view, doc = view.state.doc, first = doc.line(Math.min(Math.max(from, 0), doc.lines - 1) + 1);
    const picked = word && word[1] <= doc.length ? word : undefined, at = picked ? picked[0] : first.from;
    const margin = Math.round(view.scrollDOM.clientHeight / 3);
    this.silent = true;
    try {
      view.dispatch({
        ...(caret ? { selection: { anchor: at } } : {}),
        effects: [setFocus.of({ lines: mark ? marks ?? [[from, Math.max(to, from + 1)]] : [], word: mark ? picked : undefined }),
          ...(smooth ? [] : [EditorView.scrollIntoView(at, { y: 'start', yMargin: margin })])],
      });
    } finally { this.silent = false; }
    // Gliding to a place in a file already open keeps the reader oriented.
    if (smooth) view.scrollDOM.scrollTo({ top: Math.max(0, view.lineBlockAt(at).top - margin), behavior: 'smooth' });
  }

  /** Shows lines briefly, as the PDF marks a place. A flash starts over
   *  when one is still showing. */
  private flashTimer: ReturnType<typeof setTimeout> | undefined;
  flash(ranges: [number, number][]) {
    clearTimeout(this.flashTimer);
    this.view.dispatch({ effects: setFlash.of([]) });
    // The editor's own window paints it, which may be a pop-out's.
    (this.view.dom.ownerDocument.defaultView ?? window).requestAnimationFrame(() => {
      if (!this.view.dom.isConnected) return;
      this.view.dispatch({ effects: setFlash.of(ranges) });
      this.flashTimer = setTimeout(() => { if (this.view.dom.isConnected) this.view.dispatch({ effects: setFlash.of([]) }); }, 1100);
    });
  }

  focus() { this.view.focus(); }

  /** Moves the editor, with its text, history and scroll, into another
   *  element, which may be in another window. The view is built afresh
   *  there: its observers and frames belong to the window it was made in. */
  attach(parent: HTMLElement) {
    if (this.view.dom.parentNode === parent) return;
    const { state } = this.view, scrollTo = this.view.scrollSnapshot();
    this.view.destroy();
    this.view = new EditorView({ parent, state, scrollTo, root: parent.getRootNode() as Document | ShadowRoot });
  }

  destroy() { clearTimeout(this.flashTimer); this.unsubscribeFont(); this.view.destroy(); }
}
