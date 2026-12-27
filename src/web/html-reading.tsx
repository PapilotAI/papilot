import { forwardRef, useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './icons.tsx';
import { errorText, t } from './i18n.ts';
import { browserStorage, onBrowserStorageWrite } from './storage.ts';
import { migrateHtmlAnchors, pdfAnchorsKey, readPdfAnchors, savePdfAnchors, type PdfAnchor } from './pdf-anchors.ts';
import { findInSegments, type FindSegment } from './html-find.ts';
import { clearWordMarks, DRAFT_MARK, elementText, locateSpanMatch, paintWordMarks, selectionSpan, spanFit, spanFromCaret, type SpanMatchPrecision, type TextSpan, type WordNote } from './html-note-span.ts';
import { AGENT_NAMES, isTaskReviewNote, type Annotation, type EvidenceMark, type HtmlReadingState, type InFlightMark, type MarkKind } from '../shared.ts';
import { CitedSentence, VerdictLabel, verdictName, type EvidenceActions } from './evidence-marks.tsx';
import type { NoteGroup } from '../note-groups.ts';
import { PdfToolRail, TOOL_KEYS, type PdfTool, type PdfToolRailHandle } from './pdf-tool-rail.tsx';
import { PdfContents, PdfFind, PdfFindButton, PdfHistoryControls } from './pdf-controls.tsx';
import { loadStamps, useStamps, type Stamp } from './stamps.ts';
import { readPlace, savePlace } from './places.ts';
import { pdfHistoryShortcutDirection } from './pdf-history.ts';
import { isFindShortcut } from './find-scope.ts';
import { StampWheel } from './stamp-wheel.tsx';
import { changeCards, type HtmlChangeCard } from './html-change-cards.ts';
import { GroupAction, groupName, GroupPicker, groupStyle } from './note-groups.tsx';
import { markText } from './note-content.tsx';
import { flightStatus, tagLabel, tagSpots, type Rect } from './note-marks.ts';
import { NoteAttachButton, NoteEditButton } from './pdf-suggestion.tsx';
import { ActionMenu } from './action-menu.tsx';
import { canonicalGroup } from '../note-groups.ts';
import { sendsMessage } from './composer.ts';
import { useTypelessNote } from './typeless.tsx';
import './html-reading.css';
import './pdf-anchors.css';

// The manuscript as a single HTML column, for reading on a phone. The server
// builds the document (LaTeXML) and serves it same-origin with its assets
// rewritten; this view polls the build state, shows the last good build while
// a new one runs, and frames the result without scripts. Same-origin access
// lets the parent set the reading size and theme inside the frame, keep wide
// formulas and tables scrolling sideways, and open figures full-screen.
// A place in the source an HTML element came from, stamped by the server as
// data-papilot-file / data-papilot-lines / data-papilot-kind. Elements
// without the stamp (bibliography, contents, page furniture, anything the
// stamper skipped) are still annotatable: the note anchors to the nearest
// stamped passage in document order and anchorPrecision says how exact
// that anchor is, so the server and the agent know to locate the real
// target from the quote instead. 'exact' is a stamped passage itself.
export type AnchorPrecision = 'exact' | 'bib' | 'generated' | 'section' | 'quote';
export interface HtmlAnchor { file: string; lines: [number, number]; kind: string; anchorPrecision?: AnchorPrecision }
interface Draft { anchor: HtmlAnchor; quote: string; kind?: MarkKind; opened?: number;
  /** The marked words' offsets in the element's normalized text, when the
   *  mark came from a selection or a point; whole-passage and region
   *  marks carry none and stay element-level. */
  textSpan?: TextSpan;
  /** The element(s) tapped/selected/boxed, so the sheet lists the notes
   *  the unified matcher placed there (see elementForNote). */
  element?: Element; elements?: Element[]; noteIds?: string[] }
interface SelectionOffer extends Draft { x: number; y: number;
  /** Where the selection ends, for the add-note action beside its last word. */
  end?: { x: number; y: number } }
export interface HtmlNoteOptions { group?: NoteGroup; stamp?: string; kind?: MarkKind; /** Include the new note in the task, like Enter in the PDF card. */ quote?: boolean; anchorPrecision?: AnchorPrecision; textSpan?: TextSpan;
  /** The document the note was made on: its conversion, and the sources its lines were matched against. */
  htmlVersion?: { key: string; sources: string } }
export interface HtmlNoteActions {
  edit: (note: Annotation, comment: string) => Promise<void>;
  remove: (note: Annotation) => Promise<void>;
  restore: (note: Annotation) => Promise<void>;
  regroup: (note: Annotation, group: NoteGroup | null) => Promise<void>;
  has: (note: Annotation) => boolean;
  toggle: (note: Annotation) => void;
  disabled?: boolean;
}
interface TapInfo extends Draft { x: number; y: number; image?: { src: string; alt: string }; pointQuote?: string }
const overlaps = (a: [number, number], b: [number, number]) => a[0] <= b[1] && b[0] <= a[1];
const anchorKey = (anchor: HtmlAnchor) => `${anchor.file}:${anchor.lines[0]}-${anchor.lines[1]}`;
// Problem and evidence files are named from the repository root, stamped
// passages from the source folder; either may carry the other's prefix.
const sameFile = (a: string, b: string) => a === b || a.endsWith('/' + b) || b.endsWith('/' + a);

/** What the page can ask of the reading view: show a source place in it. */
export interface HtmlReadingHandle { showSource: (file: string, line: number, end?: number) => boolean; save: () => Promise<boolean>;
  /** Whether typed text is still unsaved or being saved here. */
  unsaved: () => boolean }

// Saved places are the PDF view's anchors, shared: one list per manuscript
// (see pdf-anchors.ts), bound here to the source passage nearest the top of
// the view so a rebuilt document relocates it by source line, with the
// scroll fraction as the fallback when the passage is gone.
const bookmarkId = () => crypto.randomUUID?.()
  || Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
interface Peek { title: string; body: string; x: number; y: number; above: boolean }

const SIZE_KEY = 'papilot:html-reading-size';
const SIZES = [70, 80, 90, 100, 110, 125, 140, 160, 180];
function savedSize(): number {
  const value = Number(browserStorage.getItem(SIZE_KEY));
  return SIZES.includes(value) ? value : 100;
}

// Reading styles injected into the framed document. The page is the same
// sheet of paper on the grey canvas as the PDF and Markdown views, set in the
// workspace's reading serif at the reader's text size, with sideways
// scrolling for wide material. The frame cannot see the workspace's
// stylesheet, so the design tokens the marks use are copied in by value
// (which also keeps the theme right in Safari, where an iframe's
// prefers-color-scheme follows the system, not the embedding page).
// Paragraphs keep a papilot-para class so a later change can anchor notes
// to them.
const FRAME_TOKENS = ['--canvas', '--pdf-page', '--bg-muted', '--text', '--text-2', '--text-3', '--line', '--line-strong',
  '--accent', '--accent-fg', '--red', '--red-fg', '--purple', '--purple-fg', '--amber', '--amber-text', '--green',
  '--shadow-xs', '--serif', '--sans'];
function readingStyle(): string {
  const root = getComputedStyle(document.documentElement);
  const dark = document.documentElement.dataset.theme === 'dark';
  const tokens = FRAME_TOKENS.map(name => [name, root.getPropertyValue(name).trim()])
    .filter(([, value]) => value).map(([name, value]) => `${name}:${value}`).join(';');
  return `
:root{color-scheme:${dark ? 'dark' : 'light'};${tokens};--delete:var(--red);--stamp:var(--purple);
  --find:${dark ? '#6b4f12' : '#fde68a'};--find-current:#f59e0b}
html{background:var(--canvas)}
body{position:relative;box-sizing:border-box;max-width:min(var(--papilot-column,820px),calc(100% - 32px));margin:20px auto 64px;padding:48px 56px;
  background:var(--pdf-page);color:var(--text);box-shadow:0 0 0 1px rgb(0 0 0/.04),0 1px 3px rgb(0 0 0/.08);
  font-family:var(--serif);font-size:calc(17px * var(--papilot-reading-scale,1));line-height:1.6;overflow-wrap:break-word}
@media (max-width:680px){
  html{background:var(--pdf-page)}
  body{max-width:none;margin:0;padding:20px 16px 72px;box-shadow:none}
  body.papilot-tagged{padding-inline:34px}
}
.ltx_page_main,.ltx_page_content,.ltx_document{max-width:100%!important;width:auto!important;margin-inline:auto}
/* The converter's own footer ("Generated by…") is not part of the paper. */
.ltx_page_footer,.ltx_page_logo{display:none}
h1,h2,h3{text-wrap:balance}
a{color:var(--accent)}
.ltx_tocentry a,.ltx_ref{text-decoration:none}
img,svg,video{max-width:100%;height:auto}
img{cursor:zoom-in${dark ? ';background:#fff;border-radius:4px' : ''}}
/* A wide table scrolls inside its own box. The converter centres a float's
   children in a flex column, where a child is as wide as its content unless
   told otherwise: without the width limits the box would grow with its
   table and hang off both edges, the left one out of reach. */
.papilot-scroll{box-sizing:border-box;min-width:0;max-width:100%;overflow-x:auto;-webkit-overflow-scrolling:touch;margin:1em 0}
.papilot-scroll>table{margin:0 auto}
table{border-collapse:collapse}
th,td{border-color:var(--line)}
.math.display,.katex-display,mjx-container[display="true"],.ltx_equation,.ltx_eqn_table{
  display:block;overflow-x:auto;overflow-y:hidden;padding:.35em 0;-webkit-overflow-scrolling:touch}
pre{overflow-x:auto}
[data-papilot-file][data-papilot-lines]{cursor:pointer;border-radius:2px}
.ltx_bibitem,.ltx_toc li,[data-papilot-note-ids]{cursor:pointer}
[data-papilot-file][data-papilot-lines]:active{background:color-mix(in srgb,var(--accent) 10%,transparent)}
/* Marks follow the PDF's: the marked words carry the highlight in their
   group's color, and nothing here changes the text's layout. */
mark.papilot-note{background:color-mix(in srgb,var(--note-color,var(--accent)) 18%,transparent);color:inherit;padding:0;border-radius:2px;cursor:pointer}
mark.papilot-note-active{background:color-mix(in srgb,var(--note-color,var(--accent)) 32%,transparent)}
mark.papilot-note-group{background:color-mix(in srgb,var(--note-color) 26%,transparent)}
mark.papilot-note-group.papilot-note-active{background:color-mix(in srgb,var(--note-color) 42%,transparent)}
mark.papilot-note-stamp{background:color-mix(in srgb,var(--stamp) 15%,transparent)}
mark.papilot-note-stamp.papilot-note-active{background:color-mix(in srgb,var(--stamp) 28%,transparent)}
mark.papilot-note-draft{background:color-mix(in srgb,var(--accent) 24%,transparent)}
mark.papilot-note-delete{background:transparent;text-decoration-line:line-through;text-decoration-color:var(--delete);text-decoration-thickness:1.5px}
mark.papilot-note-delete.papilot-note-active{text-decoration-thickness:2.5px}
mark.papilot-note-point{background:transparent;box-shadow:inset 0 -2px var(--accent);border-radius:0}
mark.papilot-note-approx{text-decoration-line:underline;text-decoration-style:dashed;text-decoration-color:var(--amber-text);text-decoration-thickness:1px;text-underline-offset:3px}
.papilot-note-math{background:color-mix(in srgb,var(--note-color,var(--accent)) 18%,transparent);border-radius:2px;cursor:pointer}
.papilot-note-math.papilot-note-active{background:color-mix(in srgb,var(--note-color,var(--accent)) 32%,transparent)}
.papilot-note-math.papilot-note-delete{background:color-mix(in srgb,var(--delete) 16%,transparent)}
.papilot-note-math.papilot-note-approx{outline:1px dashed var(--amber-text);outline-offset:1px}
/* A note on a whole passage or a region fills it, as a region does on the PDF. */
.papilot-annotated-element{background:color-mix(in srgb,var(--note-color,var(--accent)) 12%,transparent)}
.papilot-annotated-element.papilot-annotated-approximate,.papilot-annotated-ambiguous{outline:1px dashed var(--amber-text);outline-offset:2px}
.papilot-draft{background:color-mix(in srgb,var(--accent) 16%,transparent)}
.papilot-changed{box-shadow:-9px 0 0 -6px var(--amber)}
.papilot-active{background:color-mix(in srgb,var(--note-color,var(--accent)) 26%,transparent)!important}
mark.papilot-find{background:var(--find);color:inherit;padding:0;border-radius:2px}
mark.papilot-find-current{background:var(--find-current);color:#111}
::highlight(papilot-find){background-color:var(--find)}
::highlight(papilot-find-current){background-color:var(--find-current);color:#111;text-decoration:underline}
.papilot-jump-target{outline:2px solid var(--accent);outline-offset:3px;border-radius:4px}
.papilot-inflight{outline:1.5px dashed color-mix(in srgb,var(--accent) 60%,transparent);outline-offset:2px;background:color-mix(in srgb,var(--accent) 5%,transparent)}
.papilot-deleted{text-decoration-line:line-through;text-decoration-color:var(--delete);text-decoration-thickness:1.5px}
body.papilot-hand{cursor:grab;user-select:none}
body.papilot-hand:active{cursor:grabbing}
body.papilot-region{cursor:crosshair;touch-action:none;user-select:none;-webkit-user-select:none}
body.papilot-region [data-papilot-file][data-papilot-lines]{cursor:crosshair}
.papilot-region-box{position:fixed;z-index:9999;pointer-events:none;border:1.5px solid var(--accent);border-radius:2px;background:color-mix(in srgb,var(--accent) 12%,transparent)}
/* Number tags sit in the page margin beside their mark, over the text's
   layout rather than in it. Their labels are generated content so the
   passage's own text stays what the reader wrote. */
.papilot-note-layer{position:absolute;inset:0;z-index:2;overflow:hidden;pointer-events:none;-webkit-user-select:none;user-select:none}
.papilot-note-tag{position:absolute;transform:translateY(-50%);box-sizing:border-box;min-width:20px;height:20px;margin:0;padding:0 6px;border:0;border-radius:999px;
  background:var(--note-color,var(--accent));color:var(--note-ink,var(--accent-fg));font:600 11px/20px var(--sans);text-align:center;
  box-shadow:var(--shadow-xs);pointer-events:auto;cursor:pointer}
.papilot-note-tag::before{content:attr(data-label)}
.papilot-note-tag[data-kind=delete]{background:var(--delete);color:var(--red-fg)}
.papilot-note-tag[data-stamp]:not([data-group]){background:var(--stamp);color:var(--purple-fg)}
.papilot-note-tag[data-state=approximate]{outline:1.5px dashed var(--amber-text);outline-offset:2px}
.papilot-note-tag[data-active]{outline:0;box-shadow:0 0 0 1.5px var(--pdf-page),0 0 0 3px var(--accent)}
.papilot-note-tag:focus-visible,.papilot-flight-tag:focus-visible,.papilot-evidence-tag:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.papilot-flight-tag{position:absolute;transform:translateY(-50%);display:grid;place-items:center;width:24px;height:24px;margin:0;padding:0;border:0;border-radius:50%;
  background:transparent;color:var(--accent);pointer-events:auto;cursor:pointer}
.papilot-flight-tag::before{content:"";box-sizing:border-box;width:8px;height:8px;border:2px solid currentColor;border-radius:50%;background:var(--pdf-page);box-shadow:0 0 0 2px var(--pdf-page)}
.papilot-flight-tag[data-status=reviewing]{color:var(--green)}
.papilot-flight-tag[data-status=reviewing]::before{background:currentColor}
.papilot-flight-tag:is([data-status=failed],[data-status=uncertain],[data-status=waiting_input],[data-status=interrupted]){color:var(--amber-text)}
@media (hover:hover){.papilot-flight-tag:hover{background:var(--bg-muted)}}
/* A finger gets a larger target than the 20px disc, kept clear of the tags stacked above and below. */
@media (pointer:coarse){.papilot-note-tag::after,.papilot-flight-tag::after{content:"";position:absolute;inset:-2px -10px}}
@keyframes papilot-flash{0%,60%{background:color-mix(in srgb,var(--accent) 28%,transparent)}100%{background:transparent}}
.papilot-flash{animation:papilot-flash 1.6s ease-out;border-radius:2px}
@media (prefers-reduced-motion:reduce){.papilot-flash{animation:none;outline:2px solid var(--accent);outline-offset:2px}}
.papilot-evidence-tag{display:inline-flex;gap:2px;vertical-align:super;margin-left:.45em;padding:2px 3px;border:1px solid var(--line);
  border-radius:999px;background:var(--pdf-page);cursor:pointer}
.papilot-evidence-tag>span{width:7px;height:7px;border-radius:50%;background:var(--text-3)}
.papilot-evidence-tag>[data-verdict=supported]{background:var(--green)}
.papilot-evidence-tag>[data-verdict=partial]{background:var(--amber)}
.papilot-evidence-tag>[data-verdict=unsupported]{background:var(--red)}
.papilot-evidence-tag>[data-verdict=suggested]{background:var(--accent)}
`;
}

interface FrameHandlers {
  onImage: (src: string, alt: string) => void;
  onTap: (tap: TapInfo) => void;
  onRegion: (draft: Draft, point: { x: number; y: number }) => void;
  /** The selection as it stands. `done` once the gesture that made it has
   *  ended (the mouse button or Shift is up); `touch` while it is made on a
   *  touch screen, where its handles can still be dragged; `preview` while
   *  it is still being dragged out. Only `done` may be acted on by itself. */
  onSelection: (offer: SelectionOffer | null, phase: 'preview' | 'done' | 'touch') => void;
  onUnanchored: () => void;
  onScroll: () => void;
  tool: () => PdfTool;
  /** A key pressed while focus is inside the frame; true when handled. */
  onKey: (event: KeyboardEvent) => boolean;
  onKeyUp: (event: KeyboardEvent) => boolean;
  /** A same-document link: scroll its target into view, in the jump history. */
  onInternalLink: (target: Element) => void;
  /** Pointer/wheel/touch in the frame: this view owns the keyboard now. */
  onInteract: () => void;
  onHandDrag: () => void;
  onSideButton: (direction: 'back' | 'forward') => void;
  onBlur: () => void;
  /** Reference preview, as PdfPeek on the PDF: null closes, 'leave' bridges. */
  onPeek: (peek: Peek | null) => void;
  onPeekLeave: () => void;
  peekEnabled: () => boolean;
  onEvidence: (ids: string[]) => void;
  /** The in-flight tag itself: open its task, as the PDF tag does. */
  onInFlight: (taskId: string) => void;
  /** A note's number tag in the margin: open that note. */
  onNoteTag: (id: string) => void;
  /** A click in the document that is not on a tag: an open card settles first. */
  onOutside: () => void;
  /** The document was resized or reflowed: tags and the open card follow. */
  onLayout: () => void;
}
interface HtmlPlace { fraction: number; anchor?: HtmlAnchor; offset?: number }
function anchorOf(element: Element | null): HtmlAnchor | null {
  const stamped = element?.closest?.('[data-papilot-file][data-papilot-lines]');
  const file = stamped?.getAttribute('data-papilot-file'), range = stamped?.getAttribute('data-papilot-lines');
  const match = range && /^(\d+)(?:-(\d+))?$/.exec(range.trim());
  if (!stamped || !file || !match) return null;
  const first = Number(match[1]);
  // A block the server could not match carries its section heading's lines
  // and says so; those lines are not the block's own source.
  const precision = stamped.getAttribute('data-papilot-precision') === 'section' ? 'section' : 'exact';
  return { file, lines: [first, Math.max(first, Number(match[2] ?? match[1]))], kind: stamped.getAttribute('data-papilot-kind') || 'para', anchorPrecision: precision };
}
// The words the reader selected are the note: they feed edit and delete
// instructions and PDF matching, so they are kept whole. Only a quote
// Papilot derives from a block is capped.
const selectedQuote = (selection: Selection | null | undefined) => selection?.toString().replace(/\s+/g, ' ').trim() || '';
const quoteOf = (element: Element) => (element.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 500);
// A sticky point's quote carries the words around the tap with ‸ where the
// point falls, as the PDF point tool quotes its line.
function pointQuoteOf(doc: Document, stamped: Element, clientX: number, clientY: number): string {
  const fallback = ('\u2038 ' + quoteOf(stamped)).slice(0, 500);
  try {
    const anyDoc = doc as Document & { caretRangeFromPoint?: (x: number, y: number) => Range | null;
      caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null };
    let node: Node | null = null, offset = 0;
    const range = anyDoc.caretRangeFromPoint?.(clientX, clientY);
    if (range) { node = range.startContainer; offset = range.startOffset; }
    else { const pos = anyDoc.caretPositionFromPoint?.(clientX, clientY); if (pos) { node = pos.offsetNode; offset = pos.offset; } }
    if (!node || !stamped.contains(node)) return fallback;
    const before = doc.createRange(); before.selectNodeContents(stamped); before.setEnd(node, offset);
    const after = doc.createRange(); after.selectNodeContents(stamped); after.setStart(node, offset);
    const head = before.toString().replace(/\s+/g, ' ').trim().slice(-200);
    const tail = after.toString().replace(/\s+/g, ' ').trim().slice(0, 300);
    return [head, '\u2038', tail].filter(Boolean).join(' ').slice(0, 500) || fallback;
  } catch { return fallback; }
}

/** A sticky point's quote plus the neighbouring word's span. */
function pointMarkOf(doc: Document, stamped: Element, clientX: number, clientY: number):
  { quote: string; textSpan?: TextSpan } {
  const quote = pointQuoteOf(doc, stamped, clientX, clientY);
  try {
    const anyDoc = doc as Document & { caretRangeFromPoint?: (x: number, y: number) => Range | null;
      caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null };
    let node: Node | null = null, offset = 0;
    const range = anyDoc.caretRangeFromPoint?.(clientX, clientY);
    if (range) { node = range.startContainer; offset = range.startOffset; }
    else { const pos = anyDoc.caretPositionFromPoint?.(clientX, clientY); if (pos) { node = pos.offsetNode; offset = pos.offset; } }
    if (!node || !stamped.contains(node)) return { quote };
    const { nodes, normalized } = elementText(stamped);
    const segment = nodes.indexOf(node as Text);
    if (segment < 0) return { quote };
    return { quote, textSpan: spanFromCaret(normalized, segment, offset) };
  } catch { return { quote }; }
}
// --- Annotating unstamped passages ---
// The stamper skips the bibliography, contents, page header/footer, index
// and lists of figures/tables, and anything it could not match. A note
// there anchors to the stamped passage nearest in document order (before
// or after, whichever is closer; ties go to the preceding one) and carries
// an anchorPrecision tier plus a quote that names the real target:
//   'bib'       a bibliography entry; the quote is the whole entry, led by
//               its citation key when the HTML carries one, so the agent
//               can find the entry in the .bib file (no .bib path or line
//               is available to this view: entries are never stamped and
//               LaTeXML ids are usually just bib.bibN).
//   'generated' contents, page furniture, index, front matter: text the
//               build generated, quoted as clicked or selected.
//   'section'   anything else unstamped; the quote is the selection or
//               the clicked block's text.
const GENERATED = '.ltx_toc,.ltx_page_header,.ltx_page_footer,.ltx_index,.ltx_lof,.ltx_lot,.ltx_title,.ltx_authors,.ltx_date,nav';
const BLOCK = 'p,li,h1,h2,h3,h4,h5,h6,td,th,figcaption,dt,dd,blockquote,pre,figure';
interface FallbackDraft extends Draft { element: Element }
function bibKeyOf(item: Element): string {
  const fromId = (value: string | null) => {
    const key = (value || '').replace(/^bib\./, '');
    // LaTeXML's sequential bib.bib1, bib.bib2, … ids name no source key.
    return key && !/^bib\d+$/.test(key) && /^[\w:.-]+$/.test(key) ? key : '';
  };
  return item.getAttribute('data-key') || item.getAttribute('data-cite')
    || fromId(item.id) || fromId(item.querySelector('a[name],a[id]')?.getAttribute('name') || item.querySelector('a[id]')?.id || null);
}
function fallbackDraft(doc: Document, element: Element, quoteOverride?: string): FallbackDraft | null {
  const stamped = [...doc.querySelectorAll('[data-papilot-file][data-papilot-lines]')];
  if (!stamped.length) return null;
  const order = new Map<Element, number>();
  doc.querySelectorAll('*').forEach((item, index) => order.set(item, index));
  const at = order.get(element) ?? 0;
  let nearest: Element | null = null, best = Infinity;
  for (const candidate of stamped) {
    const distance = Math.abs((order.get(candidate) ?? 0) - at);
    // Strictly closer wins, so an equidistant preceding passage (seen
    // first in document order) keeps the anchor.
    if (distance < best) { best = distance; nearest = candidate; }
  }
  const anchor = nearest && anchorOf(nearest);
  if (!nearest || !anchor) return null;
  const bibliography = element.closest('.ltx_bibliography,.ltx_biblist');
  const bibItem = element.closest('.ltx_bibitem') || (bibliography ? element.closest('li') : null);
  const block = element.closest(BLOCK) || element;
  let precision: AnchorPrecision, quote: string, quoted: Element = block;
  if (bibItem || bibliography) {
    precision = 'bib';
    quoted = bibItem || block;
    const key = bibItem ? bibKeyOf(bibItem) : '';
    const entry = quoteOf(quoted);
    // A selection or region with more text than the entry's own quote
    // (several entries, or a long stretch of one long entry) keeps its
    // text whole; otherwise the entry is the quote. The key leads either
    // way, outside the entry's 500-character cap, so nothing cuts it off.
    const body = quoteOverride && quoteOverride.length > entry.length ? quoteOverride : entry;
    quote = key ? `[@${key}] ${body}` : body;
  } else if (element.closest(GENERATED)) {
    precision = 'generated';
    quote = quoteOverride || quoteOf(block);
  } else {
    precision = 'section';
    const image = element.closest('img');
    quote = quoteOverride || quoteOf(block) || ((image as HTMLImageElement | null)?.alt || '').slice(0, 500);
  }
  if (!quote) quote = quoteOf(nearest);
  return { anchor: { ...anchor, anchorPrecision: precision }, quote, element: quoted };
}

// --- Placing a note on an element of the framed document ---
// One matcher for every consumer (badge counts, tapping an element, the
// sheet's existing-notes list, locating a note from the library), so they
// can never disagree about where a note sits. A note's source lines do
// not always overlap the element that shows its text: a PDF region over
// the title anchors to the \maketitle line while the HTML <h1> is stamped
// with the \title line, and a bib/generated/section note's source is a
// borrowed neighbour while its quote is the real target (the bibliography
// entry itself, which is never stamped). So, in order:
//   1. a stamped passage whose lines overlap the note's source (skipped
//      first for bib/generated/section notes, whose anchor is borrowed);
//   2. the element whose text best matches the quote, stamped or not;
//   3. the stamped passage nearest the source lines in the same file,
//      so any note with a source is visible and tappable somewhere.
type NoteLike = Pick<Annotation, 'quote' | 'source' | 'anchorPrecision' | 'textSpan'>;
interface Candidate { element: Element; anchor: HtmlAnchor | null; text: string; compact: string; order: number }
const candidateCache = new WeakMap<Document, Candidate[]>();
// Case, accents, punctuation and spacing differences (a PDF quote's
// hyphenation, a heading's numbering) must not defeat the quote match.
const normalizeText = (value: string) => value.toLowerCase().normalize('NFKD')
  .replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
function candidatesFor(doc: Document): Candidate[] {
  const cached = candidateCache.get(doc);
  if (cached) return cached;
  const order = new Map<Element, number>();
  doc.querySelectorAll('*').forEach((item, index) => order.set(item, index));
  const elements = new Set<Element>([
    ...doc.querySelectorAll('[data-papilot-file][data-papilot-lines]'),
    // Unstamped blocks are quote-match targets too: a bibliography entry,
    // a contents line, the title block. Containers stay out, so a match
    // lands on the passage itself, not the section around it.
    ...doc.querySelectorAll(BLOCK + ',caption,.ltx_bibitem,.ltx_title,.ltx_authors,.ltx_date,.ltx_abstract'),
  ]);
  const candidates = [...elements].map(element => {
    // Only the element's own stamp counts: an unstamped bibliography
    // entry inside a stamped container is still unstamped (anchorOf
    // would report the container's anchor for it).
    const anchor = element.matches('[data-papilot-file][data-papilot-lines]') ? anchorOf(element) : null;
    const raw = element.textContent || '';
    // A huge container's text only dilutes the quote match (and costs
    // memory); it stays a candidate for overlap/nearest placement.
    const text = raw.length <= 6000 ? normalizeText(raw) : '';
    return { element, anchor, text, compact: text.replace(/ /g, ''), order: order.get(element) ?? 0 };
  }).filter(candidate => candidate.anchor || candidate.text)
    .sort((a, b) => a.order - b.order);
  // Kept only for a document that has arrived whole: one still loading
  // gains passages, and a list made from its first ones would hide the rest.
  if (doc.readyState === 'complete') candidateCache.set(doc, candidates);
  return candidates;
}
const lineGap = (a: [number, number], b: [number, number]) =>
  overlaps(a, b) ? 0 : Math.min(Math.abs(a[0] - b[1]), Math.abs(b[0] - a[1]));
function overlapElement(note: NoteLike, candidates: Candidate[]): NotePlacement | null {
  if (!note.source) return null;
  const hits = candidates.filter(candidate => candidate.anchor
    && sameFile(candidate.anchor.file, note.source!.file)
    && overlaps(candidate.anchor.lines, note.source!.lines));
  if (!hits.length) return null;
  // A stamped container (a whole section) overlapping only because a
  // passage inside it does is not where the note sits.
  const leaf = hits.filter(hit => !hits.some(other => other !== hit && hit.element.contains(other.element)));
  const pool = leaf.length ? leaf : hits;
  pool.sort((a, b) => (a.anchor!.lines[1] - a.anchor!.lines[0]) - (b.anchor!.lines[1] - b.anchor!.lines[0])
    || Math.abs(a.anchor!.lines[0] - note.source!.lines[0]) - Math.abs(b.anchor!.lines[0] - note.source!.lines[0])
    || a.text.length - b.text.length || a.order - b.order);
  // Several passages can share the source lines: two paragraphs, a heading
  // and its text, or list items written on one line. The source cannot
  // tell them apart, so the quoted words do; without a usable quote the
  // shortest stays the pick.
  const first = pool[0]!;
  const tied = pool.filter(hit => hit.anchor!.lines[0] === first.anchor!.lines[0] && hit.anchor!.lines[1] === first.anchor!.lines[1]);
  if (tied.length < 2) return { element: first.element, ambiguous: false };
  // Among passages the source already narrowed to, even a two-letter
  // selection names its passage when only one of them carries it; the
  // document-wide quote search stays stricter about short quotes.
  const quote = quoteCompact(note);
  const carrying = quote ? tied.filter(hit => hit.compact.includes(quote)) : [];
  if (carrying.length === 1) return { element: carrying[0]!.element, ambiguous: false };
  // Several of them carry the words (a word repeated in two list items on
  // one line): the offsets and neighbouring text stored with the selection
  // say which one it was made in. When those cannot tell either, the note
  // is shown on one of them as ambiguous, not as an exact match.
  if (carrying.length > 1 && note.textSpan) {
    const fits = carrying.map(hit => ({ hit, fit: spanFit(elementText(hit.element).normalized.text, note.quote, note.textSpan!) }))
      .sort((a, b) => b.fit - a.fit);
    if (fits[0]!.fit > fits[1]!.fit) return { element: fits[0]!.hit.element, ambiguous: false };
    return { element: fits[0]!.hit.element, ambiguous: true };
  }
  if (carrying.length > 1) {
    // Without them, a passage that is the quote and nothing else is the one meant.
    const whole = carrying.filter(hit => hit.compact === quote);
    if (whole.length === 1) return { element: whole[0]!.element, ambiguous: false };
    return { element: quoteElement(note, carrying, false)?.element ?? carrying[0]!.element, ambiguous: true };
  }
  return quoteElement(note, tied, false) ?? { element: first.element, ambiguous: false };
}
// A bibliography quote leads with its citation key and a sticky point's
// with the tap marker; neither is in the element's text.
const quoteCompact = (note: NoteLike) =>
  normalizeText((note.quote || '').replace(/^\[@[^\]]+\]\s*/, '').replace(/\u2038/g, ' ')).replace(/ /g, '');
interface QuotePlacement { element: Element; ambiguous: boolean }
interface NotePlacement { element: Element; ambiguous: boolean }
function quoteElement(note: NoteLike, candidates: Candidate[], preferUnstamped: boolean): QuotePlacement | null {
  const compact = quoteCompact(note);
  if (compact.length < 4) return null;
  const scored: { candidate: Candidate; score: number; gap: number }[] = [];
  let best: Candidate | null = null, bestScore = 0, bestGap = Infinity;
  for (const candidate of candidates) {
    const text = candidate.compact;
    if (text.length < 4) continue;
    let matched = 0;
    if (text.includes(compact)) matched = compact.length;
    else if (compact.includes(text)) {
      // The element's whole text (a heading, say) inside a longer quote.
      // A short common word inside any quote is not a placement.
      if (text.length < 8 && text.length * 2 < compact.length) continue;
      matched = text.length;
    } else if (compact.length >= 16 && text.includes(compact.slice(0, 24))) {
      // The quote's opening words in the element; extend to the longest
      // quote prefix the element carries, so a fuller match scores more.
      let low = 24, high = compact.length;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (text.includes(compact.slice(0, mid))) low = mid; else high = mid - 1;
      }
      matched = low;
    } else continue;
    if (matched < 4) continue;
    // Longest matched text wins, weighted by how much of the element it
    // covers: the entry/heading itself beats a container quoting it, and
    // a contents line carrying the title loses to the title heading.
    const coverage = matched / text.length;
    let score = Math.min(matched, 240) * (0.5 + coverage) + (matched / compact.length) * 10;
    if (preferUnstamped ? !candidate.anchor : candidate.anchor) score *= 1.02;
    const gap = candidate.anchor && note.source && sameFile(candidate.anchor.file, note.source.file)
      ? lineGap(candidate.anchor.lines, note.source.lines) : Infinity;
    scored.push({ candidate, score, gap });
    if (!best || score > bestScore * 1.01
      || (score >= bestScore * 0.99 && (gap < bestGap
        || (gap === bestGap && (candidate.text.length < best.text.length
          || (candidate.text.length === best.text.length && candidate.order < best.order)))))) {
      best = candidate; bestScore = Math.max(bestScore, score); bestGap = gap;
    }
  }
  if (!best) return null;
  // Two equally good passages (same score, source distance and text size)
  // are an ambiguous quote: keep the first for display, but tell the
  // reader rather than silently pretending it is the only match.
  const ambiguous = scored.some(entry => entry.candidate !== best
    && Math.abs(entry.score - bestScore) <= bestScore * 0.01
    && entry.gap === bestGap && entry.candidate.text.length === best.text.length);
  return { element: best.element, ambiguous };
}
function elementForNoteDetailed(note: NoteLike, candidates: Candidate[]): NotePlacement | null {
  const borrowed = Boolean(note.anchorPrecision && note.anchorPrecision !== 'exact');
  if (borrowed) {
    // The quote names the real target; the borrowed anchor is only a
    // fallback when the quoted text is nowhere in this document.
    const quoted = quoteElement(note, candidates, true);
    if (quoted) return quoted;
    const overlap = overlapElement(note, candidates);
    if (overlap) return overlap;
    const nearest = nearestElement(note, candidates);
    return nearest ? { element: nearest, ambiguous: false } : null;
  }
  const overlap = overlapElement(note, candidates);
  if (overlap) {
    // A container-only overlap (nothing stamped inside it overlaps too)
    // must not hide a passage the quote names exactly, as with the
    // title heading stamped from \title under a \maketitle anchor.
    const containerOnly = [...overlap.element.querySelectorAll('[data-papilot-file][data-papilot-lines]')].length > 0;
    if (!containerOnly) return overlap;
    return quoteElement(note, candidates, false) ?? overlap;
  }
  const quoted = quoteElement(note, candidates, false);
  if (quoted) return quoted;
  const nearest = nearestElement(note, candidates);
  return nearest ? { element: nearest, ambiguous: false } : null;
}
function elementForNote(note: NoteLike, candidates: Candidate[]): Element | null {
  return elementForNoteDetailed(note, candidates)?.element ?? null;
}
function nearestElement(note: NoteLike, candidates: Candidate[]): Element | null {
  if (!note.source) return null;
  let best: Candidate | null = null, bestGap = Infinity;
  for (const candidate of candidates) {
    if (!candidate.anchor || !sameFile(candidate.anchor.file, note.source.file)) continue;
    const gap = lineGap(candidate.anchor.lines, note.source.lines);
    if (gap < bestGap || (gap === bestGap && best
      && (candidate.anchor.lines[1] - candidate.anchor.lines[0])
        < (best.anchor!.lines[1] - best.anchor!.lines[0]))) {
      best = candidate; bestGap = gap;
    }
  }
  return best?.element ?? null;
}
/** Every note's element in this document, by note id. */
function assignNotePlacements(notes: Annotation[], candidates: Candidate[]): Map<string, NotePlacement> {
  const assigned = new Map<string, NotePlacement>();
  for (const note of notes) {
    const placement = elementForNoteDetailed(note, candidates);
    if (placement) assigned.set(note.id, placement);
  }
  return assigned;
}
function assignNotes(notes: Annotation[], candidates: Candidate[]): Map<string, Element> {
  const assigned = new Map<string, Element>();
  for (const [id, placement] of assignNotePlacements(notes, candidates)) assigned.set(id, placement.element);
  return assigned;
}
/** Notes placed on an element, inside it, or on a container around it. */
function notesAtElement(notes: Annotation[], assigned: Map<string, Element>, element: Element): Annotation[] {
  return notes.filter(note => {
    const placed = assigned.get(note.id);
    return placed && (placed === element || element.contains(placed) || placed.contains(element));
  });
}

// --- Margin tags ---
// A note's number sits in the page margin beside its mark, as on the PDF
// and Markdown pages: placed over the document from the measured text, so
// the text itself never reflows around it. An in-flight mark shows the same
// status dot the PDF does.
interface TagSpec {
  key: string; element: Element;
  /** The painted words' note id inside the element; without one the tag sits by the element's first line. */
  markId?: string;
  label: string; name: string; title?: string;
  note?: Annotation; active?: boolean; open?: boolean; approximate?: boolean;
  flight?: InFlightMark;
}
const marksOf = (element: Element, id: string) => [...element.querySelectorAll('mark.papilot-note,[data-papilot-note-mark]')]
  .filter(mark => (mark as HTMLElement).dataset.papilotNoteId === id
    || (mark.getAttribute('data-papilot-note-mark') || '').split(' ').includes(id));
function tagAnchor(spec: TagSpec): DOMRect | null {
  if (!spec.element.isConnected) return null;
  const marked = spec.markId ? marksOf(spec.element, spec.markId)[0]?.getClientRects()[0] : undefined;
  if (marked) return marked;
  const rect = spec.element.getClientRects()[0];
  if (!rect || (!rect.width && !rect.height)) return null;
  // A whole-passage or region note: level with its first line, in the
  // right margin, where the PDF puts a full-width mark's tag.
  const line = Math.min(rect.height, parseFloat(getComputedStyle(spec.element).lineHeight) || 24);
  return new DOMRect(rect.left + rect.width / 2 + 1, rect.top, Math.max(0, rect.width / 2 - 1), line);
}
function renderTags(doc: Document, specs: TagSpec[]) {
  let layer = doc.getElementById('papilot-note-layer');
  if (!layer) {
    layer = doc.createElement('div');
    layer.id = 'papilot-note-layer';
    layer.className = 'papilot-note-layer';
    doc.body.append(layer);
  }
  // A phone's margin is too narrow for a tag until the page makes room, as
  // the Markdown page does.
  doc.body.classList.toggle('papilot-tagged', specs.length > 0);
  const box = layer.getBoundingClientRect();
  const located = box.width && box.height ? specs.flatMap(spec => {
    const rect = tagAnchor(spec);
    return rect ? [{ spec, rect: [(rect.left - box.left) / box.width, (rect.top - box.top) / box.height,
      (rect.right - box.left) / box.width, (rect.bottom - box.top) / box.height] as Rect }] : [];
  }) : [];
  const spots = tagSpots(located.map(({ rect }) => ({ rect })), box.height || 1);
  const stale = new Map([...layer.children].map(child => [(child as HTMLElement).dataset.key || '', child as HTMLElement]));
  located.forEach(({ spec }, index) => {
    let tag = stale.get(spec.key);
    stale.delete(spec.key);
    if (!tag) {
      tag = doc.createElement('button');
      (tag as HTMLButtonElement).type = 'button';
      tag.dataset.key = spec.key;
      layer!.append(tag);
    }
    const spot = spots[index] as { left?: number; right?: number; top?: string };
    tag.style.left = spot.left === undefined ? '' : `${spot.left}px`;
    tag.style.right = spot.right === undefined ? '' : `${spot.right}px`;
    tag.style.top = spot.top || '';
    tag.setAttribute('aria-label', spec.name);
    if (spec.title) tag.title = spec.title; else tag.removeAttribute('title');
    const set = (name: string, value: string | undefined) => { if (value === undefined) tag!.removeAttribute(name); else tag!.setAttribute(name, value); };
    if (spec.flight) {
      tag.className = 'papilot-flight-tag';
      tag.dataset.task = spec.flight.taskId;
      set('data-status', spec.flight.ready ? 'reviewing' : spec.flight.status);
      return;
    }
    const note = spec.note;
    tag.className = 'papilot-note-tag';
    tag.dataset.label = spec.label;
    set('data-note', note?.id);
    set('data-group', note?.group ? canonicalGroup(note.group) : undefined);
    set('data-kind', note?.kind);
    set('data-stamp', note?.stamp ? '' : undefined);
    set('data-state', spec.approximate ? 'approximate' : undefined);
    set('data-active', spec.active ? '' : undefined);
    set('aria-expanded', note ? String(Boolean(spec.open)) : undefined);
    const color = groupStyle(note?.group) as Record<string, string>;
    for (const name of ['--note-color', '--note-ink']) {
      if (color[name]) tag.style.setProperty(name, color[name]); else tag.style.removeProperty(name);
    }
  });
  for (const tag of stale.values()) tag.remove();
}

function prepareDocument(doc: Document, size: number, wide: boolean, handlers: () => FrameHandlers, frame: () => HTMLIFrameElement | null) {
  doc.documentElement.style.setProperty('--papilot-reading-scale', String(size / 100));
  doc.documentElement.style.setProperty('--papilot-column', wide ? '100%' : '820px');
  let style = doc.getElementById('papilot-reading-style') as HTMLStyleElement | null;
  if (!style) {
    style = doc.createElement('style');
    style.id = 'papilot-reading-style';
    doc.head.append(style);
  }
  style.textContent = readingStyle();
  for (const paragraph of doc.querySelectorAll('p')) paragraph.classList.add('papilot-para');
  // A wide table scrolls inside its own box instead of stretching the column.
  for (const table of doc.querySelectorAll('table')) {
    if (table.parentElement?.classList.contains('papilot-scroll')) continue;
    const box = doc.createElement('div');
    box.className = 'papilot-scroll';
    table.replaceWith(box);
    box.append(table);
  }
  if (!doc.documentElement.dataset.papilotReading) {
    doc.documentElement.dataset.papilotReading = '1';
    doc.addEventListener('scroll', () => handlers().onScroll(), { passive: true });
    // Margin tags are placed from measured text; text size, column width,
    // late images and fonts all move it. The observer belongs to the
    // frame's own window, which is the one that lays this document out.
    const view = doc.defaultView as (Window & typeof globalThis) | null;
    if (view) {
      new view.ResizeObserver(() => handlers().onLayout()).observe(doc.body);
      view.addEventListener('resize', () => handlers().onLayout());
    }
    // Focus inside the frame must not lose the parent view's shortcuts:
    // every key is offered to the parent handler first, which decides
    // (tool keys, find, history, anchors, Space) and says whether the
    // frame's own default should still happen.
    doc.addEventListener('keydown', event => {
      if (handlers().onKey(event)) { event.preventDefault(); event.stopPropagation(); }
    });
    doc.addEventListener('keyup', event => {
      if (handlers().onKeyUp(event)) { event.preventDefault(); event.stopPropagation(); }
    });
    doc.defaultView?.addEventListener('blur', () => handlers().onBlur());
    doc.addEventListener('wheel', () => handlers().onInteract(), { passive: true });
    doc.addEventListener('touchstart', () => handlers().onInteract(), { passive: true });
    // Mouse side buttons travel the jump history, as in the PDF.
    doc.addEventListener('mousedown', event => {
      if (event.button === 3 || event.button === 4) event.preventDefault();
    });
    doc.addEventListener('mouseup', event => {
      if (event.button === 3 || event.button === 4) {
        event.preventDefault();
        handlers().onSideButton(event.button === 3 ? 'back' : 'forward');
      }
    });
    // Hand tool: drag anywhere to move around the document, as on the PDF.
    let drag: { x: number; y: number; left: number; top: number } | null = null;
    doc.addEventListener('pointerdown', event => {
      handlers().onInteract();
      if (handlers().tool() !== 'hand') return;
      drag = { x: event.clientX, y: event.clientY, left: doc.documentElement.scrollLeft, top: doc.documentElement.scrollTop };
      doc.body.classList.add('papilot-hand');
    });
    doc.addEventListener('pointermove', event => {
      if (!drag) return;
      handlers().onHandDrag();
      doc.documentElement.scrollTo(drag.left - (event.clientX - drag.x), drag.top - (event.clientY - drag.y));
    });
    const endHandDrag = () => { drag = null; doc.body.classList.remove('papilot-hand'); };
    doc.addEventListener('pointerup', endHandDrag);
    doc.addEventListener('pointercancel', endHandDrag);
    // Region tool: drag a box over the column; the stamped passages it
    // intersects become the note, quoted by their text. Document-level
    // listeners keep the drag alive outside the box (modern-web-guidance
    // "drag": primary button only, touch-action none while the tool is on).
    let regionDrag: { x: number; y: number; box: HTMLDivElement } | null = null;
    const endRegion = (event: PointerEvent, commit: boolean) => {
      const start = regionDrag; regionDrag = null;
      start?.box.remove();
      if (!start || !commit) return;
      const left = Math.min(start.x, event.clientX), right = Math.max(start.x, event.clientX);
      const top = Math.min(start.y, event.clientY), bottom = Math.max(start.y, event.clientY);
      if (right - left <= 8 && bottom - top <= 8) return;
      const hit = [...doc.querySelectorAll('[data-papilot-file][data-papilot-lines]')].filter(element => {
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && rect.left < right && rect.right > left && rect.top < bottom && rect.bottom > top;
      });
      const leaf = hit.filter(element => !hit.some(other => other !== element && element.contains(other)));
      const anchors = leaf.map(element => anchorOf(element)).filter((anchor): anchor is HtmlAnchor => Boolean(anchor));
      const frameBox = frame()?.getBoundingClientRect();
      const point = { x: (frameBox?.left ?? 0) + event.clientX, y: (frameBox?.top ?? 0) + event.clientY };
      if (!leaf.length || !anchors.length) {
        // A box over unstamped text (bibliography, contents, …) still
        // marks: quote the blocks it covers and anchor by the fallback
        // tiers, classified from the box's centre.
        const blocks = [...doc.querySelectorAll(BLOCK)].filter(element => {
          const rect = element.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0 && rect.left < right && rect.right > left && rect.top < bottom && rect.bottom > top;
        });
        const covered = blocks.filter(element => !blocks.some(other => other !== element && element.contains(other)));
        const quote = covered.map(element => quoteOf(element)).filter(Boolean).join(' ').slice(0, 500);
        const centre = doc.elementFromPoint((left + right) / 2, (top + bottom) / 2) || covered[0] || doc.body;
        const draft = centre && fallbackDraft(doc, centre, quote || undefined);
        if (draft) handlers().onRegion({ ...draft, element: draft.element, elements: covered }, point);
        else handlers().onUnanchored();
        return;
      }
      const first = anchors[0]!;
      // A box that takes in a section-level block is not exact as a whole.
      const base = anchors.find(item => item.anchorPrecision === 'section') ? { ...first, anchorPrecision: 'section' as const } : first;
      const anchor = anchors.every(item => item.file === first.file)
        ? { ...base, lines: [Math.min(...anchors.map(item => item.lines[0])), Math.max(...anchors.map(item => item.lines[1]))] as [number, number] }
        : base;
      const quote = leaf.map(element => quoteOf(element)).filter(Boolean).join(' ').slice(0, 500);
      handlers().onRegion({ anchor, quote, element: leaf[0], elements: leaf }, point);
    };
    doc.addEventListener('pointerdown', event => {
      if (handlers().tool() !== 'region' || event.button !== 0) return;
      event.preventDefault();
      const box = doc.createElement('div');
      box.className = 'papilot-region-box';
      box.style.left = event.clientX + 'px'; box.style.top = event.clientY + 'px';
      doc.body.append(box);
      regionDrag = { x: event.clientX, y: event.clientY, box };
    });
    doc.addEventListener('pointermove', event => {
      if (!regionDrag) return;
      const { x, y, box } = regionDrag;
      box.style.left = Math.min(x, event.clientX) + 'px';
      box.style.top = Math.min(y, event.clientY) + 'px';
      box.style.width = Math.abs(event.clientX - x) + 'px';
      box.style.height = Math.abs(event.clientY - y) + 'px';
    });
    doc.addEventListener('pointerup', event => endRegion(event, true));
    doc.addEventListener('pointercancel', event => endRegion(event, false));
    // Reference preview: hovering an internal link (or focusing it, or
    // Alt-clicking) shows where it leads without leaving the passage, as
    // PdfPeek does on the PDF. Marking tools own the pointer instead.
    let peekTimer: ReturnType<typeof setTimeout> | undefined, peekLink: HTMLAnchorElement | null = null;
    const internalTarget = (link: HTMLAnchorElement | null) => {
      const href = link?.getAttribute('href') || '';
      if (!link || !href.startsWith('#') || href.length < 2) return null;
      let id = href.slice(1);
      try { id = decodeURIComponent(id); } catch { /* keep the raw id */ }
      const target = doc.getElementById(id);
      return target ? { link, target } : null;
    };
    const showPeek = (link: HTMLAnchorElement) => {
      const found = internalTarget(link);
      if (!found || !handlers().peekEnabled()) return;
      const { target } = found;
      const heading = /^H[1-6]$/.test(target.tagName) ? target
        : target.querySelector('h1,h2,h3,h4,h5,h6') || target.closest('section,article,div')?.querySelector(':scope > h1,:scope > h2,:scope > h3,:scope > h4');
      const title = (heading?.textContent || link.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 160);
      const first = [...target.querySelectorAll('p,li,td')].find(element => (element.textContent || '').trim().length > 20);
      let body = ((first || target).textContent || '').replace(/\s+/g, ' ').trim();
      if (title && body.startsWith(title)) body = body.slice(title.length).trim();
      const rect = link.getBoundingClientRect(), box = frame()?.getBoundingClientRect();
      const y = (box?.top ?? 0) + rect.bottom;
      handlers().onPeek({ title: title || t('Preview'), body: body.slice(0, 600),
        x: (box?.left ?? 0) + rect.left, y, above: y > window.innerHeight - 240 });
    };
    const schedulePeek = (link: HTMLAnchorElement | null, immediate = false) => {
      clearTimeout(peekTimer);
      if (!link || !internalTarget(link) || !handlers().peekEnabled()) { peekLink = null; return; }
      peekLink = link;
      if (immediate) showPeek(link);
      else peekTimer = setTimeout(() => { if (peekLink === link) showPeek(link); }, 400);
    };
    doc.addEventListener('pointerover', event => {
      if (event.pointerType !== 'mouse' || event.buttons) return;
      const link = (event.target as Element).closest?.('a[href^="#"]') as HTMLAnchorElement | null;
      if (link && link !== peekLink) schedulePeek(link);
    });
    doc.addEventListener('pointerout', event => {
      if (!peekLink || !peekLink.contains(event.target as Node)) return;
      if (event.relatedTarget instanceof Node && peekLink.contains(event.relatedTarget)) return;
      clearTimeout(peekTimer); peekLink = null;
      handlers().onPeekLeave();
    });
    doc.addEventListener('focusin', event => {
      const link = (event.target as Element).closest?.('a[href^="#"]') as HTMLAnchorElement | null;
      if (link?.matches(':focus-visible')) schedulePeek(link);
    });
    doc.addEventListener('focusout', event => {
      if (peekLink && event.target === peekLink && !(event.relatedTarget instanceof Node && peekLink.contains(event.relatedTarget))) {
        clearTimeout(peekTimer); peekLink = null; handlers().onPeek(null);
      }
    });
    doc.addEventListener('keydown', event => {
      if (event.key === 'Escape' && peekLink) { clearTimeout(peekTimer); peekLink = null; handlers().onPeek(null); }
    });
    doc.addEventListener('click', event => {
      const target = event.target as Element;
      // Only the tag opens the in-flight task; the rest of its passage
      // stays clickable for the passage's own notes.
      const flightTag = target.closest?.('.papilot-flight-tag') as HTMLElement | null;
      if (flightTag) {
        event.preventDefault(); event.stopPropagation();
        if (flightTag.dataset.task) handlers().onInFlight(flightTag.dataset.task);
        return;
      }
      const noteTag = target.closest?.('.papilot-note-tag') as HTMLElement | null;
      if (noteTag) {
        event.preventDefault(); event.stopPropagation();
        if (noteTag.dataset.note) handlers().onNoteTag(noteTag.dataset.note);
        return;
      }
      handlers().onOutside();
      const evidenceTag = target.closest?.('.papilot-evidence-tag') as HTMLElement | null;
      if (evidenceTag) {
        event.preventDefault(); event.stopPropagation();
        handlers().onEvidence((evidenceTag.dataset.marks || '').split(' ').filter(Boolean));
        return;
      }
      const peeked = target.closest?.('a[href^="#"]') as HTMLAnchorElement | null;
      if (peeked && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && internalTarget(peeked) && handlers().peekEnabled()) {
        event.preventDefault(); event.stopPropagation();
        schedulePeek(peeked, true);
        return;
      }
      handlers().onPeek(null);
      const image = target.closest?.('img');
      const box = frame()?.getBoundingClientRect();
      const point = { x: (box?.left ?? 0) + event.clientX, y: (box?.top ?? 0) + event.clientY };
      const link = target.closest?.('a[href]') as HTMLAnchorElement | null;
      const modified = event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button === 1;
      if (image && !anchorOf(target) && !modified && (handlers().tool() === 'select' || handlers().tool() === 'hand')) {
        event.preventDefault();
        handlers().onImage((image as HTMLImageElement).currentSrc || (image as HTMLImageElement).src, (image as HTMLImageElement).alt || '');
        return;
      }
      // Links navigate only under Select/Hand. A marking tool owns the
      // click, as on the PDF, so a linked passage can still be annotated:
      // fall through to the passage tap below instead of following it.
      if (link && (handlers().tool() === 'select' || handlers().tool() === 'hand')) {
        // References and citations jump inside the document and enter the
        // jump history, so Back returns here; anything else (another
        // origin, another path, a modified click) opens a tab instead of
        // replacing the reading view inside the frame.
        event.preventDefault();
        const href = link.getAttribute('href') || '';
        if (/^\s*javascript:/i.test(href)) return;
        const hash = href.indexOf('#');
        const beforeHash = hash >= 0 ? href.slice(0, hash) : href;
        let sameDocument = !beforeHash;
        if (!sameDocument) {
          try {
            const url = new URL(link.href);
            sameDocument = url.origin === location.origin && url.pathname === doc.location.pathname;
          } catch { sameDocument = false; }
        }
        if (!modified && hash >= 0 && sameDocument) {
          let id = href.slice(hash + 1);
          try { id = decodeURIComponent(id); } catch { /* keep the raw id */ }
          const dest = id ? doc.getElementById(id)
            || [...doc.querySelectorAll('a[name]')].find(item => item.getAttribute('name') === id)
            : doc.body;
          if (dest) { handlers().onInternalLink(dest); return; }
          // A fragment this document does not carry goes nowhere rather
          // than reloading the frame.
          return;
        }
        if (/^(mailto|tel|sms):/i.test(href.trim())) { window.location.href = link.href; return; }
        window.open(link.href, '_blank', 'noopener');
        return;
      }
      // A marking tool's click on a link must not follow it either.
      if (link) event.preventDefault();
      // A tap on a stamped passage opens its note sheet; a live selection is
      // the selection flow's. An unstamped passage (bibliography, contents,
      // page furniture, …) taps through the same flow on a fallback anchor.
      if (doc.getSelection()?.toString().trim()) return;
      const imageInfo = image ? { image: { src: (image as HTMLImageElement).currentSrc || (image as HTMLImageElement).src, alt: (image as HTMLImageElement).alt || '' } } : {};
      // An unstamped element carrying a badge (a bibliography entry a
      // note's quote matched) opens that note's sheet; it must not fall
      // through to a fresh note on the borrowed anchor, whatever tool is
      // up. The parent resolves the ids against the shared notes list.
      const badged = target.closest?.('[data-papilot-note-ids]');
      // Clicking a word highlight (or a highlighted formula) under Select
      // opens that note, not every note on the passage.
      const wordMark = handlers().tool() === 'select'
        ? target.closest?.('mark.papilot-note,[data-papilot-note-mark]') : null;
      const markIds = wordMark
        ? [(wordMark as HTMLElement).dataset.papilotNoteId
          || wordMark.getAttribute('data-papilot-note-mark')?.split(' ')[0]].filter(Boolean) as string[]
        : [];
      const noteIds = markIds.length ? markIds : badged?.getAttribute('data-papilot-note-ids')?.split(' ').filter(Boolean)
        .map(id => { try { return decodeURIComponent(id); } catch { return id; } });
      if (badged && noteIds?.length && !badged.matches('[data-papilot-file][data-papilot-lines]')) {
        if (handlers().tool() === 'hand') return;
        const draft = fallbackDraft(doc, badged);
        if (!draft) { handlers().onUnanchored(); return; }
        handlers().onTap({ anchor: draft.anchor, quote: draft.quote, element: badged, noteIds, ...point, ...imageInfo });
        return;
      }
      // The region tool only marks by dragging a box; a plain tap is not a note.
      if (handlers().tool() === 'region') return;
      const stamped = target.closest?.('[data-papilot-file][data-papilot-lines]');
      const anchor = stamped ? anchorOf(stamped) : null;
      if (stamped && anchor) {
        const pointMark = handlers().tool() === 'point' ? pointMarkOf(doc, stamped, event.clientX, event.clientY) : null;
        handlers().onTap({ anchor, quote: quoteOf(stamped), element: stamped,
          ...(noteIds?.length && (badged === stamped || markIds.length) ? { noteIds } : {}),
          ...(pointMark ? { pointQuote: pointMark.quote, textSpan: pointMark.textSpan } : {}), ...point, ...imageInfo });
        return;
      }
      if (handlers().tool() === 'hand') return;
      const draft = fallbackDraft(doc, target);
      if (!draft) { handlers().onUnanchored(); return; }
      const pointMark = handlers().tool() === 'point' && draft.anchor.anchorPrecision !== 'bib'
        ? pointMarkOf(doc, draft.element, event.clientX, event.clientY) : null;
      handlers().onTap({ anchor: draft.anchor, quote: draft.quote, element: draft.element,
        ...(noteIds?.length && (badged === draft.element || markIds.length) ? { noteIds } : {}),
        // A sticky point quotes around the tap, except on a bibliography
        // entry, whose quote stays the whole entry.
        ...(pointMark ? { pointQuote: pointMark.quote, textSpan: pointMark.textSpan } : {}), ...point, ...imageInfo });
    });
    // Selected text offers a note on the passage it sits in. The offer is
    // placed in the parent page, so the frame's offset is added here.
    // A marking tool acts on a selection once, when the gesture that made
    // it ends: a pause while dragging it out must not save the words so
    // far, and the same selection is not handed over twice.
    let timer: ReturnType<typeof setTimeout> | undefined, pressed = false, shift = false, touch = false, consumed = '';
    const offerSelection = () => {
      if (frame()?.contentDocument !== doc) return;
      const phase = touch ? 'touch' : pressed || shift ? 'preview' : 'done';
      const read = selectionOffer(doc, frame()?.getBoundingClientRect(), handlers().tool() !== 'region');
      if (!read.live) consumed = '';
      if (!read.offer) {
        handlers().onSelection(null, phase);
        if (read.unanchored && phase !== 'preview') handlers().onUnanchored();
        return;
      }
      const { anchor: found, quote: finalQuote, textSpan } = read.offer;
      const signature = [found.file, found.lines.join('-'), textSpan?.start, textSpan?.end, finalQuote].join('\n');
      if (phase === 'done') { if (signature === consumed) return; consumed = signature; }
      handlers().onSelection(read.offer, phase);
    };
    const schedule = (delay: number) => { clearTimeout(timer); timer = setTimeout(offerSelection, delay); };
    doc.addEventListener('selectionchange', () => schedule(250));
    doc.addEventListener('pointerdown', event => { touch = event.pointerType === 'touch'; pressed = !touch && event.button === 0; }, true);
    const release = (event: PointerEvent) => { if (event.pointerType !== 'touch' && pressed) { pressed = false; schedule(0); } };
    doc.addEventListener('pointerup', release, true);
    doc.addEventListener('pointercancel', release, true);
    // A button let go outside the frame never reports there; the next move without it does.
    doc.addEventListener('pointermove', event => { if (pressed && event.buttons === 0) release(event); }, true);
    // A selection extended from the keyboard is finished when Shift is let go.
    doc.addEventListener('keydown', event => { if (event.key === 'Shift') { touch = false; shift = true; } }, true);
    doc.addEventListener('keyup', event => { if (event.key === 'Shift' && shift) { shift = false; schedule(0); } }, true);
    doc.addEventListener('touchstart', () => { touch = true; pressed = false; }, { capture: true, passive: true });
    doc.addEventListener('touchend', () => schedule(350));
  }
}

/** The version of the paper a draft was made on, read from the draft's own
 *  element: it stays the document the draft started on after the frame has
 *  moved on to a newer one, so old line numbers are never sent as new. */
function draftVersion(draft: Draft, shown: Document | null | undefined): Pick<HtmlNoteOptions, 'htmlVersion'> {
  const doc = (draft.element ?? draft.elements?.[0])?.ownerDocument ?? shown;
  const sources = doc?.documentElement?.dataset.papilotSources;
  let key = '';
  try { key = new URL(doc?.URL ?? '').searchParams.get('key') ?? ''; } catch { /* not a served document */ }
  return sources && key ? { htmlVersion: { key, sources } } : {};
}

/** The stamped passages a selection takes text from, innermost only, in
 *  document order. One that the selection merely touches at its edge (a
 *  triple click ends at the start of the next paragraph) does not count. */
function selectedPassages(doc: Document, range: Range): Element[] {
  const hit = [...doc.querySelectorAll('[data-papilot-file][data-papilot-lines]')].filter(element => {
    if (!range.intersectsNode(element)) return false;
    const part = doc.createRange();
    part.selectNodeContents(element);
    if (range.compareBoundaryPoints(range.START_TO_START, part) > 0) part.setStart(range.startContainer, range.startOffset);
    if (range.compareBoundaryPoints(range.END_TO_END, part) < 0) part.setEnd(range.endContainer, range.endOffset);
    return Boolean(part.toString().trim());
  });
  return hit.filter(element => !hit.some(other => other !== element && element.contains(other)));
}

/** The frame's selection as a markable draft, placed in the parent page
 *  (the frame's box is added). One reading for the floating button, the
 *  marking tools and their keys, so all of them store the same note. `live`
 *  says a usable selection exists; `unanchored` that it sits in text that
 *  cannot be annotated. */
function selectionOffer(doc: Document, box: DOMRect | undefined, enabled: boolean): { offer: SelectionOffer | null; live: boolean; unanchored: boolean } {
  const selection = doc.getSelection(), quote = selectedQuote(selection);
  // The passage is the one the selection starts in as the document
  // reads, whichever end it was dragged from.
  const node = selection?.rangeCount ? selection.getRangeAt(0).startContainer : selection?.anchorNode;
  // The node belongs to the frame's realm, where the page's own Element
  // is another class: a selection anchored on an element (a whole
  // paragraph) must not be taken for text and anchored to its parent.
  const element = node?.nodeType === 1 ? node as Element : node?.parentElement;
  const live = Boolean(enabled && quote.length >= 2 && selection && !selection.isCollapsed);
  const anchor = live ? anchorOf(element ?? null) : null;
  // A selection in unstamped text offers the same note on a fallback
  // anchor; a bibliography selection quotes its whole entry.
  const draft = live && !anchor && element ? fallbackDraft(doc, element, quote) : null;
  if ((!anchor && !draft) || !selection) return { offer: null, live, unanchored: Boolean(live && element && !draft) };
  const range = selection.getRangeAt(0);
  const rect = range.getBoundingClientRect();
  const host = draft?.element || element?.closest('[data-papilot-file][data-papilot-lines]') || undefined;
  const finalQuote = anchor ? quote : draft!.quote;
  // A selection running over several passages belongs to all of them,
  // like a region: its lines take them all in, and it carries no
  // offsets, which would call the part inside the first passage the
  // whole selection.
  const several = anchor ? selectedPassages(doc, range) : [];
  const spanned = several.length > 1 ? several.map(item => anchorOf(item)).filter((item): item is HtmlAnchor => Boolean(item)) : [];
  const joined = spanned.length > 1 && spanned.every(item => item.file === spanned[0]!.file)
    ? { ...spanned[0]!, ...(spanned.some(item => item.anchorPrecision === 'section') ? { anchorPrecision: 'section' as const } : {}),
      lines: [Math.min(...spanned.map(item => item.lines[0])), Math.max(...spanned.map(item => item.lines[1]))] as [number, number] }
    : null;
  // Offsets only when the stored quote is the selection itself (a
  // bibliography selection quotes its whole entry instead).
  const textSpan = host && finalQuote === quote && several.length < 2 ? selectionSpan(host, range) : undefined;
  const last = [...range.getClientRects()].filter(item => item.width > 0 && item.height > 0).at(-1) ?? rect;
  return { live, unanchored: false, offer: { anchor: joined || anchor || draft!.anchor, quote: finalQuote,
    element: several.length > 1 ? several[0] : host, ...(several.length > 1 ? { elements: several } : {}), ...(textSpan ? { textSpan } : {}),
    x: (box?.left ?? 0) + rect.left + rect.width / 2, y: (box?.top ?? 0) + rect.top,
    end: { x: (box?.left ?? 0) + last.right, y: (box?.top ?? 0) + last.bottom } } };
}

/** The tools that act on a selection themselves, without the Annotate offer. */
const markingTool = (tool: PdfTool) => tool === 'magic' || tool === 'delete' || tool === 'source' || tool === 'note' || tool === 'point';

/** Whether the frame holds something other than the converted paper: an
 *  error answer (JSON from the server, or any response with an error
 *  status where the browser reports it) or a page of the browser's own. A
 *  frame cannot see its response status otherwise, and would show the error
 *  as if it were the paper. */
function contentMissing(frame: HTMLIFrameElement): boolean {
  const doc = frame.contentDocument;
  if (!doc) return true;
  if (doc.contentType !== 'text/html') return true;
  const entry = frame.contentWindow?.performance?.getEntriesByType?.('navigation')[0] as (PerformanceNavigationTiming & { responseStatus?: number }) | undefined;
  return typeof entry?.responseStatus === 'number' && entry.responseStatus >= 400;
}

export const HtmlReading = forwardRef<HtmlReadingHandle, {
  projectId: string;
  /** The manuscript's saved-place name, shared with the PDF view's anchors. */
  place: string;
  /** The PDF build on screen; a new build may mean a new reading view. */
  buildKey?: string;
  load: (retry?: boolean) => Promise<HtmlReadingState>;
  lead?: ReactNode;
  tools?: ReactNode;
  onBackToPdf: () => void;
  /** The manuscript's notes, shared with the PDF side. */
  notes?: Annotation[];
  onAnnotate?: (quote: string, comment: string, anchor: HtmlAnchor, htmlKey: string, options?: HtmlNoteOptions) => Promise<void>;
  /** The note selected in the sidebar/library, shared with the PDF side. */
  active?: string;
  /** Ask to scroll a note into view (sidebar/library click), even if already active. */
  locate?: { id: string; at: number } | null;
  onSelectNote?: (note: Annotation) => void;
  onDeselect?: () => void;
  group?: NoteGroup | null;
  onGroupChange?: (group: NoteGroup | null) => void;
  history?: { canUndo: boolean; canRedo: boolean; undo: () => void; redo: () => void };
  markingDisabled?: boolean;
  onSource?: (anchor: HtmlAnchor) => void;
  noteActions?: HtmlNoteActions;
  inFlightMarks?: InFlightMark[];
  /** Open the task an in-flight mark belongs to, as its PDF tag does. */
  onOpenTask?: (taskId: string) => void;
  /** Opens the PDF for the passage: at the note the card had selected (or its only note), when there is one. */
  onViewInPdf?: (anchor: HtmlAnchor, noteId?: string) => void;
  /** Working-tree diffs of the manuscript sources, for the change cards. */
  loadDiffs?: () => Promise<{ path: string; diff: string }[]>;
  /** Names the state of the changed files: the diffs are read again when it changes, not on every render. */
  diffsKey?: string;
  onOpenChanges?: () => void;
  /** Citation-check marks, shared with the PDF margin (PaperEvidence). */
  evidence?: EvidenceMark[];
  evidenceActions?: EvidenceActions;
  evidenceFocus?: { id: string; at: number } | null;
  /** Report an open draft/edit so history locks, as the PDF card does. */
  onEditing?: (editing: boolean) => void;
}>(function HtmlReading({ projectId, place, buildKey, load, lead, tools, onBackToPdf, notes = [], onAnnotate, onViewInPdf, loadDiffs, diffsKey, onOpenChanges,
  active = '', locate, onSelectNote, onDeselect, group = null, onGroupChange, history, markingDisabled, onSource, noteActions, inFlightMarks = [], onOpenTask,
  evidence = [], evidenceActions, evidenceFocus, onEditing }, ref) {
  const [state, setState] = useState<HtmlReadingState | null>(null);
  const [loadError, setLoadError] = useState('');
  const [shownKey, setShownKey] = useState('');
  // The conversion whose document did not arrive: the frame then holds an
  // error response, not the paper.
  const [contentFailed, setContentFailed] = useState('');
  // A conversion that is ready was made from the sources on disk, so its
  // document should name those same sources. One fetched while they were
  // different (and then changed back) names the others, and every note
  // made on it would be refused: it is loaded again, once per such
  // document, under the same address.
  const [contentRound, setContentRound] = useState(0);
  const resynced = useRef('');
  const resync = (ready: HtmlReadingState | null) => {
    const doc = frame.current?.contentDocument, sources = doc?.documentElement?.dataset.papilotSources;
    if (ready?.status !== 'ready' || !ready.key || !sources || sources === ready.key || doc?.readyState !== 'complete') return;
    let key = '';
    try { key = new URL(doc.URL).searchParams.get('key') ?? ''; } catch { /* not a served document */ }
    const stale = `${ready.key}\n${sources}`;
    if (key !== ready.key || resynced.current === stale) return;
    resynced.current = stale;
    setContentRound(round => round + 1);
  };
  const resyncRef = useRef(resync); resyncRef.current = resync;
  const [size, setSize] = useState(savedSize);
  const [zoom, setZoom] = useState<{ src: string; alt: string } | null>(null);
  const [retry, setRetry] = useState(0);
  const retryRequested = useRef(false);
  const frame = useRef<HTMLIFrameElement>(null);
  const sizeRef = useRef(size);
  sizeRef.current = size;
  const zoomRef = useRef(setZoom);
  zoomRef.current = setZoom;
  const [draft, setDraft] = useState<Draft | null>(null);
  const [comment, setComment] = useState('');
  const [composer, setComposer] = useState(false);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [saveError, setSaveError] = useState('');
  const [offer, setOffer] = useState<SelectionOffer | null>(null);
  const [cards, setCards] = useState<HtmlChangeCard[]>([]);
  const [showCards, setShowCards] = useState(false);
  // Notes saved here mark their passage at once, before the shared notes
  // list comes back with the source anchor on the saved note.
  const [savedHere, setSavedHere] = useState<{ key: string; quote: string; element?: Element; textSpan?: TextSpan; kind?: MarkKind; group?: NoteGroup }[]>([]);
  // The same marking tools as the PDF rail, adapted to stamped passages.
  const [tool, setTool] = useState<PdfTool>('select');
  const toolRef = useRef(tool); toolRef.current = tool;
  const stamps = useStamps();
  const [locked, setLocked] = useState<number | null>(null);
  const [wheel, setWheel] = useState<{ x: number; y: number; draft: Draft } | null>(null);
  const [markError, setMarkError] = useState('');
  const [jumpNotice, setJumpNotice] = useState('');
  const [dismissed, setDismissed] = useState<Annotation | null>(null);
  const [editingNote, setEditingNote] = useState<{ id: string; value: string } | null>(null);
  const [busyNote, setBusyNote] = useState('');
  const editSaving = useRef(false);
  // What the last successful saves stored. A caller holding this component's
  // handle from before the re-render that follows a save still sees the draft
  // or edit as open; asking again must not store it a second time.
  const savedDraft = useRef<Draft | null>(null);
  const savedEdit = useRef<{ id: string; value: string } | null>(null);
  useEffect(() => { onEditing?.(Boolean(draft || editingNote || busyNote)); return () => onEditing?.(false); }, [draft, editingNote, busyNote, onEditing]);
  const [suggestionId, setSuggestionId] = useState('');
  const draftSeq = useRef(0);
  const typelessPending = useRef<{ current: boolean } | null>(null);
  // The sheet obeys the same lock as the PDF card: while a task is being
  // sent (or note actions are disabled) nothing in it can save.
  const sheetLocked = Boolean(markingDisabled || noteActions?.disabled);
  const [outline, setOutline] = useState<{ title: string; level: number; page: number; top: number | null; dest: unknown }[]>([]);
  const [section, setSection] = useState(-1);
  const navStack = useRef<{ back: number[]; forward: number[] }>({ back: [], forward: [] });
  const [, setNavTick] = useState(0);
  const [findOpen, setFindOpen] = useState(false);
  const [wide, setWide] = useState(false);
  const wideRef = useRef(false); wideRef.current = wide;
  const [query, setQuery] = useState('');
  const [matches, setMatches] = useState<Range[]>([]);
  // The framed document's text segments, cached per document for find.
  const findSegments = useRef<{ doc: Document; nodes: Text[]; segments: FindSegment[] } | null>(null);
  const findMarks = useRef<HTMLElement[][]>([]);
  const [matchIndex, setMatchIndex] = useState(0);
  const findInput = useRef<HTMLInputElement>(null);
  // One jump-history entry per find session: the place find started from,
  // recorded on the first jump far enough to count (the PDF's pending
  // find origin). Stepping between matches never adds entries.
  const findOrigin = useRef<{ from: number | null; recorded: boolean }>({ from: null, recorded: false });
  const rootRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<PdfToolRailHandle>(null);
  // Whether this view was the last one interacted with, for Ctrl/⌘+F with
  // neutral focus; it starts owned because mounting shows the manuscript.
  const ownedRef = useRef(true);
  // Holding Space borrows the hand, as in the PDF; a tap still pages.
  const [spaceHand, setSpaceHandState] = useState(false);
  const spaceHandRef = useRef(false);
  const setSpaceHand = (next: boolean) => { spaceHandRef.current = next; setSpaceHandState(next); };
  const spaceUsedRef = useRef(false);
  const spaceEndedRef = useRef(0);
  const lastBookmarkRef = useRef<number | null>(null);
  const restoringRef = useRef(false);
  const restoreTimers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const placeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Each root document keeps its own reading place, as its PDF place and
  // bookmarks do; the place saved before documents had their own goes to
  // the first one opened.
  const placeKey = useMemo(() => {
    const paper = 'html:' + projectId, own = 'html:' + place.replace(/^pdf:/, '');
    if (own !== paper && readPlace(own) === undefined) {
      const saved = readPlace(paper);
      if (saved !== undefined) { savePlace(own, saved); savePlace(paper, undefined); }
    }
    return own;
  }, [projectId, place]);
  const [bookmarks, setBookmarks] = useState<PdfAnchor[]>(() => migrateHtmlAnchors(place, projectId));
  // A different manuscript or root document has its own list.
  useEffect(() => { setBookmarks(migrateHtmlAnchors(place, projectId)); }, [place, projectId]);
  const [anchorsOpen, setAnchorsOpen] = useState(false);
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  // Which saved places the current document still holds, by source line;
  // null until the frame is read. The rest fall back to their fraction.
  const [relocated, setRelocated] = useState<Set<string> | null>(null);
  const anchorsId = useId(), anchorsTrigger = useRef<HTMLButtonElement>(null), anchorsPanel = useRef<HTMLDivElement>(null);
  const anchorsFocus = useRef<string | null>(null), currentBookmark = useRef<string | null>(null);
  const [peek, setPeek] = useState<Peek | null>(null);
  const peekLeave = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [evidenceOpen, setEvidenceOpen] = useState<string[] | null>(null);
  const suggestions = notes.filter(note => note.aiReview);
  const lockedStamp = locked === null ? undefined : stamps[locked];
  const saveNote = useCallback(async (draft: Draft, comment: string, options?: HtmlNoteOptions) => {
    if (!onAnnotate) return;
    setMarkError('');
    try {
      await onAnnotate(draft.quote, comment, draft.anchor, shownKey,
        { ...options, ...(draft.textSpan ? { textSpan: draft.textSpan } : {}), ...draftVersion(draft, frame.current?.contentDocument),
          anchorPrecision: draft.anchor.anchorPrecision ?? 'exact' });
      setSavedHere(current => [...current, { key: anchorKey(draft.anchor), quote: draft.quote, element: draft.element,
        textSpan: draft.textSpan, kind: options?.kind ?? draft.kind, group: options?.group }]);
    } catch (error) { setMarkError(error instanceof Error ? error.message : String(error)); }
  }, [onAnnotate, shownKey]);
  // One card is open at a time. Before another opens, the open one settles:
  // typed text and an open edit are saved first, and when that cannot
  // happen (still saving, failed, locked) it stays with its text instead of
  // being replaced. `compose` marks a note being written, which shows its
  // draft mark and takes the keyboard; without it the card only lists the
  // notes already there.
  const cardState = useRef<{ open: boolean; settle: (action: 'quote' | 'close') => Promise<boolean> }>(null as never);
  const showCard = useCallback((next: Draft, compose: boolean) => {
    const show = () => {
      setDraft(compose ? { ...next, opened: ++draftSeq.current } : next);
      setComment(''); setComposer(false); setSaveError(''); setOffer(null);
      if (compose) setSuggestionId('');
    };
    if (cardState.current.open) void cardState.current.settle('close').then(settled => { if (settled) show(); });
    else show();
  }, []);
  const openDraft = useCallback((next: Draft) => showCard(next, true), [showCard]);
  const mark = useCallback((draft: Draft, chosen: PdfTool, point?: { x: number; y: number }) => {
    if (!onAnnotate) return;
    if (markingDisabled) { setJumpNotice(t('Notes are being sent; wait a moment and try again.')); return; }
    if (chosen === 'delete') { void saveNote(draft, '', { kind: 'delete' }); return; }
    if (chosen === 'source') { onSource?.(draft.anchor); return; }
    if (chosen === 'magic') {
      if (lockedStamp) void saveNote(draft, lockedStamp.instruction, { stamp: lockedStamp.label });
      else setWheel({ x: point?.x ?? window.innerWidth / 2, y: point?.y ?? window.innerHeight / 2, draft });
      return;
    }
    if ((chosen === 'note' || chosen === 'region') && group) { void saveNote(draft, '', { group }); return; }
    // A sticky point never takes the group color, as on the PDF.
    if (chosen === 'point') { openDraft({ ...draft, kind: 'point' }); return; }
    openDraft(draft);
  }, [onAnnotate, markingDisabled, lockedStamp, group, onSource, saveNote, openDraft]);
  const chooseTool = useCallback((next: PdfTool) => {
    setTool(next); setWheel(null);
    if (next === 'magic') loadStamps();
    if (next !== 'magic') setLocked(null);
  }, []);
  // The frame's live selection as a markable draft, read synchronously so a
  // tool or number key pressed right after selecting still sees it.
  const currentSelection = useCallback((): SelectionOffer | null => {
    const doc = frame.current?.contentDocument;
    return doc ? selectionOffer(doc, frame.current?.getBoundingClientRect(), true).offer : null;
  }, []);
  const clearFrameSelection = useCallback(() => {
    frame.current?.contentDocument?.getSelection()?.removeAllRanges();
    setOffer(null);
  }, []);
  // A selection made first is marked by the tool picked next, as in the PDF:
  // note/delete/magic/source act on it at once, the rest just switch tool.
  const pickToolKey = useCallback((next: PdfTool) => {
    if (next === 'source' && !onSource) return;
    const selection = currentSelection();
    chooseTool(next);
    if (selection && (next === 'note' || next === 'delete' || next === 'magic' || next === 'source')) {
      mark(selection, next, selection);
      clearFrameSelection();
    }
  }, [onSource, currentSelection, chooseTool, mark, clearFrameSelection]);
  // Number keys lock a quick note on the magic pen without picking it
  // first; 1-8 are the slots, 0 (and the locked slot again) unlocks, and a
  // live selection is stamped at once.
  const digitKey = useCallback((digit: number) => {
    const slot = (digit + 9) % 10;
    if (locked === slot || !stamps[slot]) { setLocked(null); return; }
    const selection = currentSelection();
    loadStamps(); setWheel(null); setTool('magic'); setLocked(slot);
    if (selection && !markingDisabled) {
      void saveNote(selection, stamps[slot].instruction, { stamp: stamps[slot].label });
      clearFrameSelection();
    }
  }, [locked, stamps, currentSelection, markingDisabled, saveNote, clearFrameSelection]);

  const lockSlot = useCallback((slot: number | null) => {
    if (slot === null || !stamps[slot]) { setLocked(null); return; }
    const selection = currentSelection();
    loadStamps(); setWheel(null); setTool('magic'); setLocked(slot);
    if (selection && !markingDisabled) {
      void saveNote(selection, stamps[slot].instruction, { stamp: stamps[slot].label });
      clearFrameSelection();
    }
  }, [stamps, currentSelection, markingDisabled, saveNote, clearFrameSelection]);
  // Helpers defined further down (navigation, find, keys) reach the frame
  // through this ref, refreshed every render.
  const lateRef = useRef<{
    handleKey: (event: KeyboardEvent, source: 'parent' | 'frame') => boolean;
    handleKeyUp: (event: KeyboardEvent) => boolean;
    goElement: (element: Element) => void;
    goFraction: (fraction: number) => void;
    travel: (direction: 'back' | 'forward') => void;
    scheduleSavePlace: () => void;
    cancelRestore: () => void;
  }>(null as never);
  const handlersRef = useRef<FrameHandlers>(null as unknown as FrameHandlers);
  const layoutFrame = useRef(0), placeCard = useRef<() => void>(() => {});
  handlersRef.current = {
    onImage: (src, alt) => setZoom({ src, alt }),
    tool: () => spaceHandRef.current ? 'hand' : toolRef.current,
    onKey: event => lateRef.current.handleKey(event, 'frame'),
    onKeyUp: event => lateRef.current.handleKeyUp(event),
    onInternalLink: target => {
      if (target.tagName === 'BODY') { lateRef.current.goFraction(0); return; }
      lateRef.current.goElement(target);
      target.classList.add('papilot-jump-target');
      setTimeout(() => target.classList.remove('papilot-jump-target'), 1600);
    },
    onInteract: () => { ownedRef.current = true; lateRef.current.cancelRestore(); },
    onHandDrag: () => { spaceUsedRef.current = true; },
    onSideButton: direction => lateRef.current.travel(direction),
    onBlur: () => setSpaceHand(false),
    onScroll: () => {
      setPeek(current => current ? null : current);
      const doc = frame.current?.contentDocument;
      if (!doc?.documentElement) return;
      placeCard.current();
      let current = -1;
      doc.querySelectorAll('h1,h2,h3,h4').forEach((heading, index) => {
        if (heading.getBoundingClientRect().top <= 80) current = index;
      });
      setSection(current);
      lateRef.current.scheduleSavePlace();
    },
    onRegion: (regionDraft, point) => mark(regionDraft, 'region', point),
    onTap: tap => {
      if (toolRef.current === 'hand' || spaceHandRef.current) return;
      // The click that ends a Space-hand drag is not a tap.
      if (spaceUsedRef.current && Date.now() - spaceEndedRef.current < 350) return;
      if (toolRef.current === 'select' && tap.image) { setZoom(tap.image); return; }
      // Where notes sit is the unified matcher's call (elementForNote):
      // the badge's own ids, plus any note it placed on/inside/around
      // the tapped element.
      const doc = frame.current?.contentDocument;
      const at = tap.element && doc && (toolRef.current === 'select' || tap.noteIds?.length)
        ? notesAtElement(notes, assignNotes(notes, candidatesFor(doc)), tap.element) : [];
      const placed = notes.filter(note => tap.noteIds?.includes(note.id) || at.includes(note))
        .sort((a, b) => Number(tap.noteIds?.includes(b.id) || false) - Number(tap.noteIds?.includes(a.id) || false));
      const unstampedBadged = Boolean(tap.noteIds?.length
        && tap.anchor.anchorPrecision && tap.anchor.anchorPrecision !== 'exact');
      if (toolRef.current === 'select' || unstampedBadged) {
        // Select only opens the sheet where notes already sit, listing
        // them; a plain passage is just deselected, no sheet. An
        // unstamped badged element (a bibliography entry, say) opens its
        // note's sheet under any tool instead of starting a new note on
        // the borrowed anchor.
        const exact = !tap.anchor.anchorPrecision || tap.anchor.anchorPrecision === 'exact';
        const saved = savedHere.some(entry => (entry.element && tap.element
          ? entry.element === tap.element
          : entry.key === anchorKey(tap.anchor) && (exact || entry.quote === tap.quote)));
        if ((placed.length || saved) && onAnnotate) {
          const first = placed[0];
          const show = () => showCard(unstampedBadged && first?.source
            ? { anchor: { file: first.source.file, lines: first.source.lines, kind: tap.anchor.kind,
                anchorPrecision: first.anchorPrecision ?? tap.anchor.anchorPrecision },
              quote: first.quote, element: tap.element, noteIds: tap.noteIds }
            : { anchor: tap.anchor, quote: tap.quote, element: tap.element, noteIds: tap.noteIds }, false);
          // The card that is closing deselects its own note; select the
          // tapped one after it has.
          if (cardState.current.open) void cardState.current.settle('close').then(settled => { if (settled) { if (first) onSelectNote?.(first); show(); } });
          else { if (first) onSelectNote?.(first); else onDeselect?.(); show(); }
        } else if (!cardState.current.open) onDeselect?.();
        return;
      }
      if (toolRef.current === 'point') { mark({ ...tap, quote: tap.pointQuote || tap.quote }, 'point', tap); return; }
      mark(tap, toolRef.current, tap);
    },
    onSelection: (next, phase) => {
      if (!next || !onAnnotate || toolRef.current === 'hand' || spaceHandRef.current) { setOffer(null); return; }
      // A marking tool acts on the selection once its gesture has ended,
      // as on the PDF. On a touch screen the selection's handles can still
      // be dragged, so the tool waits behind the floating button, where
      // Select always leaves its Annotate offer.
      if (!markingTool(toolRef.current) || phase === 'touch') setOffer(next);
      else if (phase === 'done') { mark(next, toolRef.current, next); setOffer(null); }
      else setOffer(null);
    },
    onUnanchored: () => setJumpNotice(t('This part of the HTML view cannot be annotated yet. Switch to PDF to mark it.')),
    onPeek: next => { clearTimeout(peekLeave.current); setPeek(next); },
    // A short bridge lets the pointer cross from the link to the preview.
    onPeekLeave: () => { clearTimeout(peekLeave.current); peekLeave.current = setTimeout(() => setPeek(null), 300); },
    peekEnabled: () => toolRef.current === 'select' && !draft && !wheel,
    onEvidence: ids => { if (ids.length) setEvidenceOpen(ids); },
    onInFlight: taskId => onOpenTask?.(taskId),
    onNoteTag: id => {
      const note = notes.find(item => item.id === id), doc = frame.current?.contentDocument;
      if (!note || !doc?.body) return;
      const shown = (draft && draftNotes.some(item => item.id === id)) || suggestion?.id === id;
      // The open note's own tag closes its card, as on the PDF.
      if (shown && active === id) {
        if (suggestion) closeSuggestion(); else void settleSheet('close');
        return;
      }
      const open = () => {
        onSelectNote?.(note);
        if (note.aiReview) { setSuggestionId(note.id); return; }
        const element = elementForNote(note, candidatesFor(doc));
        const anchor = element && (element.matches('[data-papilot-file][data-papilot-lines]') ? anchorOf(element) : null);
        if (!element || !onAnnotate || (!anchor && !note.source)) return;
        showCard({ anchor: anchor ?? { file: note.source!.file, lines: note.source!.lines, kind: 'para', anchorPrecision: note.anchorPrecision ?? 'section' },
          quote: anchor ? quoteOf(element) : note.quote, element, noteIds: [id] }, false);
      };
      if (cardState.current.open) void cardState.current.settle('close').then(settled => { if (settled) open(); });
      else open();
    },
    onOutside: () => {
      if (showCards) setShowCards(false);
      if (evidenceOpen) setEvidenceOpen(null);
      if (suggestion && !draft) closeSuggestion();
      else if (draft) void settleSheet('close');
    },
    onLayout: () => {
      cancelAnimationFrame(layoutFrame.current);
      layoutFrame.current = requestAnimationFrame(() => { positionTags(); placeCard.current(); });
    },
  };
  const marksRef = useRef({ notes, savedHere, cards, active, inFlightMarks, evidence, draft, openIds: [] as string[] });
  marksRef.current = { ...marksRef.current, notes, savedHere, cards, active, inFlightMarks, evidence, draft };
  const tagSpecs = useRef<TagSpec[]>([]);
  const positionTags = useCallback(() => {
    const doc = frame.current?.contentDocument;
    if (doc?.body) renderTags(doc, tagSpecs.current);
  }, []);

  // Notes and changed passages are painted back onto the framed document.
  // Where each note sits is the unified matcher's call (elementForNote):
  // overlap, then quote, then nearest stamped passage, with
  // bib/generated/section notes placed by quote first -- so a bibliography
  // entry carries its note even though it is unstamped.
  const syncMarks = useCallback(() => {
    const doc = frame.current?.contentDocument;
    if (!doc?.body) return;
    const { notes: current, savedHere: local, cards: changed, active: activeId, inFlightMarks: flying, evidence: checked,
      draft: pending, openIds } = marksRef.current;
    // Word marks are repainted from scratch each sync: unwrap first so
    // removed notes leave nothing behind and marks never nest deeper
    // with every render.
    let wordMarksChanged = clearWordMarks(doc);
    const candidates = candidatesFor(doc);
    const placements = assignNotePlacements(current, candidates);
    const ambiguousNotes = new Set<string>();
    const byElement = new Map<Element, Annotation[]>();
    for (const [id, placement] of placements) {
      if (placement.ambiguous) ambiguousNotes.add(id);
      const note = current.find(item => item.id === id)!;
      byElement.set(placement.element, [...(byElement.get(placement.element) || []), note]);
    }
    const flightByElement = new Map<Element, InFlightMark>();
    for (const mark of flying) {
      const element = elementForNote(mark.note, candidates);
      if (element && !flightByElement.has(element)) flightByElement.set(element, mark);
    }
    const specs: TagSpec[] = [];
    let unsaved = 0;
    const applyNotes = (element: Element, placed: Annotation[], anchor: HtmlAnchor | null) => {
      const extras = local.filter(entry => (entry.element && doc.contains(entry.element)
        ? entry.element === element
        : anchor !== null && entry.key === anchorKey(anchor))
        && !placed.some(note => note.quote === entry.quote));
      // The marked words themselves carry the highlight, in their group's
      // color. Notes that cannot be placed on words (region, whole
      // passage, quote not found) fill the element instead, and an
      // unplaced delete keeps its whole-element strikethrough.
      const wordNotes: WordNote[] = [...placed,
        ...extras.map((entry, index) => ({ id: `local-${index}`, quote: entry.quote,
          textSpan: entry.textSpan, kind: entry.kind, group: entry.group }))];
      // A note shown on one of several possible passages fills it as an
      // uncertain place: highlighting its words there would read as exact.
      const certain = wordNotes.filter(note => !ambiguousNotes.has(note.id));
      const wordPaint = wordNotes.length ? paintWordMarks(element, certain, activeId)
        : { painted: new Set<string>(), match: new Map<string, SpanMatchPrecision>() };
      const painted = wordPaint.painted;
      if (painted.size) wordMarksChanged = true;
      const whole = wordNotes.filter(note => !painted.has(note.id));
      const ambiguous = placed.some(note => ambiguousNotes.has(note.id))
        || wordNotes.some(note => wordPaint.match.get(note.id) === 'ambiguous');
      const uncertain = (note: WordNote) => {
        const precision = wordPaint.match.get(note.id);
        return precision === 'approximate' || precision === 'unplaced';
      };
      element.classList.toggle('papilot-annotated-element', whole.some(note => note.kind !== 'delete'));
      element.classList.toggle('papilot-annotated-approximate', !ambiguous && whole.some(uncertain));
      element.classList.toggle('papilot-annotated-ambiguous', ambiguous);
      const tint = whole.find(note => note.group && note.kind !== 'delete' && note.kind !== 'point')?.group;
      const styled = element as HTMLElement;
      if (tint) styled.style.setProperty('--note-color', groupStyle(tint)['--note-color' as keyof ReturnType<typeof groupStyle>] as string);
      else styled.style?.removeProperty('--note-color');
      if (placed.length) element.setAttribute('data-papilot-note-ids',
        placed.map(note => encodeURIComponent(note.id)).join(' '));
      else element.removeAttribute('data-papilot-note-ids');
      element.classList.toggle('papilot-active',
        placed.some(note => note.id === activeId && !painted.has(note.id)));
      element.classList.toggle('papilot-deleted', whole.some(note => note.kind === 'delete'));
      wordNotes.forEach((item, index) => {
        const note = index < placed.length ? placed[index] : undefined;
        const number = note ? current.findIndex(other => other.id === note.id) + 1 : current.length + ++unsaved;
        specs.push({
          key: note ? `note:${note.id}` : `unsaved:${unsaved}`, element, markId: painted.has(item.id) ? item.id : undefined,
          label: String(number), name: note ? tagLabel(note, number) : String(number),
          title: note ? note.group ? t('Annotation groups') : note.comment || undefined : undefined,
          note, active: note?.id === activeId, open: Boolean(note && note.id === activeId && openIds.includes(note.id)),
          approximate: Boolean(note && (ambiguousNotes.has(note.id) || uncertain(item) || wordPaint.match.get(item.id) === 'ambiguous'
            || (note.anchorPrecision && note.anchorPrecision !== 'exact'))),
        });
      });
    };
    const applyFlight = (element: Element) => {
      const flight = flightByElement.get(element);
      element.classList.toggle('papilot-inflight', Boolean(flight));
      if (flight) specs.push({ key: `flight:${flight.taskId}:${flight.note.id}`, element, label: '', flight,
        name: `${t('Review')} \u00b7 ${flight.title} \u00b7 ${flightStatus(flight)}`, title: `${flight.title} \u00b7 ${flightStatus(flight)}` });
    };
    for (const element of doc.querySelectorAll('[data-papilot-file][data-papilot-lines]')) {
      const anchor = anchorOf(element);
      if (!anchor) continue;
      applyNotes(element, byElement.get(element) || [], anchor);
      element.classList.toggle('papilot-changed',
        changed.some(card => card.file === anchor.file && overlaps(card.lines, anchor.lines)));
      applyFlight(element);
      // Citation-check marks beside their paragraph, as in the PDF margin:
      // one dot per checked citation, coloured by verdict; clicking opens
      // the same findings the PDF card shows.
      const marks = checked.filter(mark => sameFile(mark.file, anchor.file)
        && mark.line >= anchor.lines[0] && mark.line <= anchor.lines[1]
        && ![...element.querySelectorAll('[data-papilot-file][data-papilot-lines]')].some(child => {
          const inner = anchorOf(child);
          return inner && sameFile(inner.file, anchor.file) && mark.line >= inner.lines[0] && mark.line <= inner.lines[1];
        }));
      let tag = element.querySelector(':scope > .papilot-evidence-tag') as HTMLButtonElement | null;
      if (!marks.length) { tag?.remove(); continue; }
      const ids = marks.map(mark => mark.id).join(' ');
      if (!tag) {
        tag = doc.createElement('button');
        tag.type = 'button';
        tag.className = 'papilot-evidence-tag';
        element.append(tag);
      }
      if (tag.dataset.marks !== ids) {
        tag.dataset.marks = ids;
        tag.setAttribute('aria-label', t('Citation check: {verdicts}', {
          verdicts: marks.flatMap(mark => mark.suggestion
            ? [`${mark.suggestion.key} ${verdictName('suggested')}`]
            : mark.findings.map(finding => `${finding.key} ${verdictName(finding.verdict)}`)).join(', '),
        }));
        tag.replaceChildren(...marks.flatMap(mark => mark.suggestion ? ['suggested'] : mark.findings.map(finding => finding.verdict))
          .map(verdict => { const dot = doc.createElement('span'); dot.dataset.verdict = verdict; return dot; }));
      }
    }
    // Unstamped elements the matcher placed notes on (bibliography
    // entries, contents lines, the title block) get the same marks and
    // tags; ones it no longer places anything on are cleared.
    const unstamped = new Set<Element>([
      ...byElement.keys(), ...flightByElement.keys(),
      ...local.map(entry => entry.element).filter((element): element is Element => Boolean(element && doc.contains(element))),
      ...doc.querySelectorAll('[data-papilot-note-ids],.papilot-annotated-element,.papilot-deleted,.papilot-inflight'),
    ]);
    for (const element of unstamped) {
      if (element.matches('[data-papilot-file][data-papilot-lines]')) continue;
      applyNotes(element, byElement.get(element) || [], null);
      applyFlight(element);
    }
    // The note being written marks its words (or its passage) like the
    // PDF's draft mark, so the card beside it needs no quote of its own.
    for (const element of doc.querySelectorAll('.papilot-draft')) element.classList.remove('papilot-draft');
    if (pending?.opened) {
      const targets = (pending.elements?.length ? pending.elements : pending.element ? [pending.element] : [])
        .filter(element => doc.contains(element));
      const words = targets.length === 1 && pending.textSpan
        ? paintWordMarks(targets[0]!, [{ id: DRAFT_MARK, quote: pending.quote, textSpan: pending.textSpan, kind: pending.kind }], '').painted.size > 0
        : false;
      if (words) wordMarksChanged = true;
      else for (const element of targets) element.classList.add('papilot-draft');
    }
    tagSpecs.current = specs;
    renderTags(doc, specs);
    // Wrapping and unwrapping rebuilt text nodes the find cache points at.
    if (wordMarksChanged) findSegments.current = null;
  }, []);
  useEffect(() => { syncMarks(); }, [notes, savedHere, cards, shownKey, active, inFlightMarks, evidence, draft, syncMarks]);
  // Local save badges retire once the note list carries the note, and a
  // deleted note's badge goes with it instead of haunting the passage.
  useEffect(() => {
    setSavedHere(current => current.filter(entry => !notes.some(note => note.quote === entry.quote)));
  }, [notes]);
  useEffect(() => {
    if (dismissed && notes.some(note => note.id === dismissed.id)) setDismissed(null);
  }, [notes, dismissed]);

  // The diffs are read when the changed files, the build or the HTML itself change, not on
  // every render of the page around the reader, and an answer that a later
  // request has overtaken is dropped.
  const loadDiffsRef = useRef(loadDiffs); loadDiffsRef.current = loadDiffs;
  const diffsRequest = useRef(0);
  const refreshCards = useCallback(async () => {
    const read = loadDiffsRef.current, request = ++diffsRequest.current;
    if (!read) return;
    try {
      const diffs = await read();
      if (request === diffsRequest.current) setCards(diffs.flatMap(entry => changeCards(entry.path, entry.diff)));
    } catch (error) { if (request === diffsRequest.current) setMarkError(error instanceof Error ? error.message : String(error)); }
  }, []);
  useEffect(() => { void refreshCards(); }, [refreshCards, buildKey, diffsKey, shownKey, Boolean(loadDiffs)]);

  // Closing the card deselects the note it showed, as closing the PDF card does.
  const closeDraft = useCallback(() => {
    setDraft(null); setComment(''); setComposer(false); setSaveError(''); setEditingNote(null);
    const { active: selected, openIds } = marksRef.current;
    if (selected && openIds.includes(selected)) onDeselect?.();
  }, [onDeselect]);
  // Enter saves and includes the note in the task ('quote'); Escape or a
  // click outside saves without including it ('close'). Empty text is
  // discarded either way, and a locked sheet keeps its text, as the PDF
  // card does while busy. Resolves true only when no typed text is left
  // unsaved (saved, or empty and discarded), so a caller about to leave the
  // reader stays while a save is running, blocked or failed.
  const saveDraft = async (action: 'quote' | 'close'): Promise<boolean> => {
    if (!draft || savedDraft.current === draft) return true;
    // Several Escape paths can reach here in one tick; save once.
    if (!onAnnotate || savingRef.current || typelessPending.current?.current) return false;
    const text = comment.trim();
    if (!text) { closeDraft(); return true; }
    if (sheetLocked) return false;
    savingRef.current = true;
    setSaving(true); setSaveError('');
    try {
      await onAnnotate(draft.quote, text, draft.anchor, shownKey,
        { ...(draft.kind ? { kind: draft.kind } : {}), ...(action === 'quote' ? { quote: true } : {}),
          ...(draft.textSpan ? { textSpan: draft.textSpan } : {}), ...draftVersion(draft, frame.current?.contentDocument),
          anchorPrecision: draft.anchor.anchorPrecision ?? 'exact' });
      setSavedHere(current => [...current, { key: anchorKey(draft.anchor), quote: draft.quote, element: draft.element,
        textSpan: draft.textSpan, kind: draft.kind }]);
      savedDraft.current = draft;
      closeDraft();
      return true;
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
      return false;
    } finally { savingRef.current = false; setSaving(false); }
  };
  const noteNumber = (note: Annotation) => notes.findIndex(item => item.id === note.id) + 1;
  // Editing follows the PDF card: a delete mark's text is its replacement
  // (empty deletes), a group highlight can stand empty, and clearing any
  // other note discards the edit instead of saving an empty comment.
  // Resolves true only when the edit is no longer open, as saveDraft does.
  const saveEdit = async (note: Annotation, action: 'quote' | 'keep'): Promise<boolean> => {
    // Several paths can reach here in one tick; save once.
    if (editingNote && savedEdit.current === editingNote) return true;
    if (!noteActions || busyNote || editSaving.current) return false;
    const value = (editingNote?.id === note.id ? editingNote.value : note.comment).trim();
    if (!value && note.kind !== 'delete' && !note.group) { setEditingNote(null); return true; }
    if (sheetLocked) return false;
    editSaving.current = true;
    setBusyNote(note.id); setSaveError('');
    try {
      await noteActions.edit(note, value);
      if (action === 'quote' && !noteActions.has(note)) noteActions.toggle(note);
      savedEdit.current = editingNote;
      setEditingNote(null);
      return true;
    } catch (error) { setSaveError(error instanceof Error ? error.message : String(error)); return false; }
    finally { editSaving.current = false; setBusyNote(''); }
  };
  // An edit left open on an existing note is typed text too. Before the
  // sheet closes, another edit opens or the reader is left, it is saved;
  // true means no edit is left open. Unchanged text needs no request, and
  // only the edit's own Cancel or Escape, or the sheet's Cancel, discards.
  const settleEdit = async (): Promise<boolean> => {
    if (!editingNote || savedEdit.current === editingNote) return true;
    if (busyNote || editSaving.current) return false;
    const note = notes.find(item => item.id === editingNote.id);
    if (!note || editingNote.value.trim() === note.comment.trim()) { setEditingNote(null); return true; }
    return saveEdit(note, 'keep');
  };
  // The edit goes first and the new note only after it succeeded, so a
  // failure of either leaves its text open and a retry repeats nothing
  // that was already saved.
  // Everything that closes the card asks at once (a click elsewhere and the
  // navigation it starts, Escape, another note's tag), so they share one run.
  const settling = useRef<Promise<boolean> | null>(null);
  const settleSheet = (action: 'quote' | 'close'): Promise<boolean> => {
    if (settling.current) return settling.current;
    const run = (async () => await settleEdit() && saveDraft(action))();
    settling.current = run;
    const done = () => { if (settling.current === run) settling.current = null; };
    run.then(done, done);
    return run;
  };
  const regroupNote = async (note: Annotation, next: NoteGroup | null) => {
    if (!noteActions || sheetLocked || busyNote) return;
    setBusyNote(note.id); setSaveError('');
    try { await noteActions.regroup(note, next); }
    catch (error) { setSaveError(error instanceof Error ? error.message : String(error)); }
    finally { setBusyNote(''); }
  };
  const removeNote = async (note: Annotation) => {
    if (!noteActions || sheetLocked || busyNote) return;
    setBusyNote(note.id); setSaveError('');
    try {
      await noteActions.remove(note);
      setDismissed(note);
      if (editingNote?.id === note.id) setEditingNote(null);
      if (suggestionId === note.id) {
        const rest = suggestions.filter(item => item.id !== note.id);
        const index = suggestions.findIndex(item => item.id === note.id);
        const next = rest[Math.min(index, rest.length - 1)];
        if (next) { setSuggestionId(next.id); onSelectNote?.(next); locateNote(next); }
        else { setSuggestionId(''); onDeselect?.(); }
      }
    } catch (error) { setSaveError(error instanceof Error ? error.message : String(error)); }
    finally { setBusyNote(''); }
  };
  // The sheet lists the notes the unified matcher placed on the draft's
  // element(s) -- not every note overlapping a borrowed anchor, and
  // including a note placed here by quote or nearest-passage fallback.
  const draftNotes = useMemo(() => {
    if (!draft) return [];
    const doc = frame.current?.contentDocument;
    if (!doc?.body) return notes.filter(note => draft.noteIds?.includes(note.id));
    const candidates = candidatesFor(doc);
    const assigned = assignNotes(notes, candidates);
    const targets = (draft.elements?.length ? draft.elements : draft.element ? [draft.element] : [])
      .filter(element => doc.contains(element));
    if (!targets.length) {
      // A draft with no element (restored, or its document rebuilt) is
      // placed by the same matcher from its anchor and quote.
      const placed = elementForNote({ quote: draft.quote, anchorPrecision: draft.anchor.anchorPrecision,
        source: { file: draft.anchor.file, lines: draft.anchor.lines } }, candidates);
      if (placed) targets.push(placed);
    }
    return notes.filter(note => draft.noteIds?.includes(note.id)
      || targets.some(target => notesAtElement([note], assigned, target).length));
  }, [draft, notes]);

  useEffect(() => {
    let cancelled = false, timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        // An explicit retry overrides the server's failure hold once. Sent on
        // every poll it would restart a conversion that fails again at once,
        // so the reader would report building forever and hide the failure.
        const next = await load(retryRequested.current);
        retryRequested.current = false;
        if (cancelled) return;
        setLoadError('');
        setState(next);
        setShownKey(next.status === 'ready' || next.status === 'building' ? next.key ?? '' : '');
        // A document that did not arrive is asked for again with each answer.
        setContentFailed('');
        resyncRef.current(next);
        // Building polls fast; a failed or unavailable conversion with an old
        // copy showing retries slowly instead of hashing sources every 2s;
        // ready rechecks occasionally so external source edits refresh.
        const delay = next.status === 'building' ? 2000
          : next.status === 'ready' ? 30_000
          : next.stale ? 30_000 : 0;
        if (delay) timer = setTimeout(poll, delay);
      } catch (error) {
        if (cancelled) return;
        setLoadError(error instanceof Error ? error.message : String(error));
        timer = setTimeout(poll, 5000);
      }
    };
    void poll();
    return () => { cancelled = true; clearTimeout(timer); };
    // A new PDF build or an explicit retry asks the server again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, buildKey, retry]);

  const onFrameLoad = () => {
    setOffer(null);
    if (frame.current && contentMissing(frame.current)) { setContentFailed(shownKey); return; }
    // The document is whole now: whatever was read from it earlier is not.
    if (frame.current?.contentDocument) candidateCache.delete(frame.current.contentDocument);
    findSegments.current = null;
    resync(state);
    applyToFrame();
    // Which anchors this document still holds can only be read once it loads.
    refreshRelocated();
    const note = locate ? notes.find(item => item.id === locate.id) : undefined;
    if (note) locateNote(note);
    else restorePlace();
    if (findOpen && query) runFind(query);
  };
  const applyToFrame = useCallback(() => {
    const doc = frame.current?.contentDocument;
    if (doc?.body) {
      prepareDocument(doc, sizeRef.current, wideRef.current, () => handlersRef.current, () => frame.current);
      doc.body.classList.toggle('papilot-region', toolRef.current === 'region');
      syncMarks();
      if (!doc.querySelector('[data-papilot-file]'))
        setJumpNotice(t('This part of the HTML view cannot be annotated yet. Switch to PDF to mark it.'));
      setOutline([...doc.querySelectorAll('h1,h2,h3,h4')].map((heading, index) => ({
        title: (heading.textContent || '').replace(/\s+/g, ' ').trim(),
        level: Number(heading.tagName[1]) - 1, page: index + 1, top: null, dest: index,
      })).filter(item => item.title));
      handlersRef.current.onScroll();
    }
  }, [syncMarks]);

  const scrollFraction = () => {
    const el = frame.current?.contentDocument?.documentElement;
    if (!el) return 0;
    const max = el.scrollHeight - el.clientHeight;
    return max > 0 ? el.scrollTop / max : 0;
  };
  // Jumps shorter than a quarter screen are not history, as in the PDF;
  // adjacent stops within that distance coalesce, and the stack is capped.
  const jumpThreshold = () => {
    const el = frame.current?.contentDocument?.documentElement;
    if (!el) return 0.01;
    const max = el.scrollHeight - el.clientHeight;
    return max > 0 ? (0.25 * el.clientHeight) / max : 1;
  };
  const pushStop = (stack: number[], stop: number) => {
    const last = stack[stack.length - 1];
    if (last !== undefined && Math.abs(last - stop) <= jumpThreshold()) stack[stack.length - 1] = stop;
    else stack.push(stop);
    if (stack.length > 50) stack.splice(0, stack.length - 50);
  };
  const recordJump = (from: number, to: number): boolean => {
    if (Math.abs(to - from) <= jumpThreshold()) return false;
    pushStop(navStack.current.back, from);
    navStack.current.forward = [];
    setNavTick(v => v + 1);
    return true;
  };
  const cancelRestore = () => {
    restoringRef.current = false;
    restoreTimers.current.forEach(clearTimeout);
    restoreTimers.current = [];
  };
  const goFraction = (fraction: number, record = true) => {
    const el = frame.current?.contentDocument?.documentElement;
    if (!el) return;
    cancelRestore();
    if (record) recordJump(scrollFraction(), fraction);
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollTo({ top: fraction * Math.max(0, el.scrollHeight - el.clientHeight), behavior: reduced ? 'auto' : 'smooth' });
  };
  const goElement = (element: Element | null | undefined, align: 'center' | 'start' = 'center') => {
    if (!element) return;
    cancelRestore();
    const el = frame.current?.contentDocument?.documentElement;
    const max = el ? el.scrollHeight - el.clientHeight : 0;
    if (el && max > 0) {
      const rect = element.getBoundingClientRect();
      const centred = (el.scrollTop + rect.top + rect.height / 2 - el.clientHeight / 2) / max;
      recordJump(scrollFraction(), Math.min(1, Math.max(0, centred)));
    }
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    element.scrollIntoView({ block: align, behavior: reduced ? 'auto' : 'smooth' });
  };
  const travel = (direction: 'back' | 'forward') => {
    const from = direction === 'back' ? navStack.current.back : navStack.current.forward;
    const to = direction === 'back' ? navStack.current.forward : navStack.current.back;
    const current = scrollFraction(), threshold = jumpThreshold();
    let target: number | undefined;
    while (from.length) {
      const candidate = from.pop()!;
      if (Math.abs(candidate - current) > threshold) { target = candidate; break; }
    }
    setNavTick(v => v + 1);
    if (target === undefined) return;
    pushStop(to, current);
    goFraction(target, false);
  };
  const pageScroll = (direction: 1 | -1) => {
    const el = frame.current?.contentDocument?.documentElement;
    if (!el) return;
    cancelRestore();
    el.scrollBy({ top: direction * 0.9 * el.clientHeight });
  };
  const focusFrame = () => {
    frame.current?.contentWindow?.focus();
    if (!frame.current?.contentWindow) frame.current?.focus();
  };

  // Reading place, kept per project like the PDF's place: the scroll
  // fraction plus the nearest stamped passage at the top of the view, so a
  // rebuilt document (or a return visit) lands on the same passage even
  // when its length changed.
  const savePlaceNow = () => {
    if (restoringRef.current) return;
    const doc = frame.current?.contentDocument;
    // Never overwrite the place from the blank document shown while a
    // rebuilt reading view loads.
    if (!doc?.body || !doc.location.pathname.endsWith('/manuscript/html/content')) return;
    let anchor: HtmlAnchor | undefined, offset: number | undefined;
    for (const element of doc.querySelectorAll('[data-papilot-file][data-papilot-lines]')) {
      const rect = element.getBoundingClientRect();
      if (rect.top > 96) break;
      if (rect.height > 0 && rect.bottom > 0) {
        anchor = anchorOf(element) ?? undefined;
        offset = Math.min(rect.height, Math.max(0, -rect.top));
      }
    }
    savePlace(placeKey, { fraction: scrollFraction(), anchor, offset } satisfies HtmlPlace);
  };
  const scheduleSavePlace = () => {
    clearTimeout(placeTimer.current);
    placeTimer.current = setTimeout(savePlaceNow, 250);
  };
  const restorePlace = () => {
    const saved = readPlace<HtmlPlace>(placeKey);
    const doc = frame.current?.contentDocument;
    if (!doc?.body || !saved || !Number.isFinite(saved.fraction) || saved.fraction <= 0) return;
    const apply = () => {
      const el = doc.documentElement, max = Math.max(0, el.scrollHeight - el.clientHeight);
      let top = saved.fraction * max;
      if (saved.anchor) {
        const stamped = [...doc.querySelectorAll('[data-papilot-file][data-papilot-lines]')];
        const exact = stamped.find(element => {
          const anchor = anchorOf(element);
          return anchor?.file === saved.anchor!.file
            && anchor.lines[0] === saved.anchor!.lines[0] && anchor.lines[1] === saved.anchor!.lines[1];
        });
        const near = exact ?? stamped.find(element => {
          const anchor = anchorOf(element);
          return anchor && anchor.file === saved.anchor!.file && overlaps(anchor.lines, saved.anchor!.lines);
        });
        if (near) top = el.scrollTop + near.getBoundingClientRect().top + (saved.offset ?? 0);
      }
      el.scrollTop = Math.min(max, Math.max(0, top));
    };
    // Images and fonts can still move the text after load; re-apply a few
    // times until the reader touches the view (which cancels the restore).
    cancelRestore();
    restoringRef.current = true;
    apply();
    for (const delay of [120, 400, 1000]) {
      restoreTimers.current.push(setTimeout(() => { if (restoringRef.current) apply(); }, delay));
    }
    restoreTimers.current.push(setTimeout(() => { restoringRef.current = false; }, 1200));
  };
  useEffect(() => {
    const hidden = () => { if (document.visibilityState === 'hidden') savePlaceNow(); };
    document.addEventListener('visibilitychange', hidden);
    return () => {
      document.removeEventListener('visibilitychange', hidden);
      clearTimeout(placeTimer.current);
      savePlaceNow();
      cancelRestore();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [placeKey]);
  // Sidebar/library click: scroll the note's passage into view and flash it.
  const locateNote = useCallback((note: Annotation) => {
    const doc = frame.current?.contentDocument;
    if (!doc?.body) return;
    // The same element its badge sits on, however it was matched there.
    const placement = elementForNoteDetailed(note, candidatesFor(doc));
    if (!placement) {
      setJumpNotice(t('This note is not located in the HTML view; use the PDF to find it.'));
      return;
    }
    if (placement.ambiguous) setJumpNotice(t('This quote appears in more than one passage; showing one possible location. Use the PDF to confirm.'));
    const element = placement.element;
    goElement(element);
    element.classList.add('papilot-active');
    setTimeout(() => syncMarks(), 1600);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [syncMarks]);
  useEffect(() => {
    if (!locate) return;
    const note = notes.find(item => item.id === locate.id);
    if (note) locateNote(note);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locate]);
  useEffect(() => {
    if (!active) return;
    const note = notes.find(item => item.id === active);
    if (note) locateNote(note);
    // Only when the selection changes, not on every notes refresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);
  // A suggestion selected elsewhere (sidebar, library) opens its card here,
  // like the active PDF suggestion card.
  useEffect(() => {
    if (active && suggestions.some(note => note.id === active)) setSuggestionId(active);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);
  const suggestionIndex = suggestions.findIndex(note => note.id === suggestionId);
  const suggestion = !draft && suggestionIndex >= 0 ? suggestions[suggestionIndex] : undefined;
  const stepSuggestion = useCallback((direction: -1 | 1) => {
    if (sheetLocked) return;
    const index = suggestions.findIndex(note => note.id === suggestionId);
    const next = suggestions[index + direction];
    if (!next) return;
    setSuggestionId(next.id);
    onSelectNote?.(next);
    locateNote(next);
  }, [sheetLocked, suggestions, suggestionId, onSelectNote, locateNote]);
  // Escape closes the card (saving an open edit first); handleKey owns it
  // so focus inside the frame closes the card too, not just deselects.
  const closeSuggestion = () => {
    if (!suggestion) return;
    const close = () => { setSuggestionId(''); setEditingNote(null); onDeselect?.(); };
    void settleEdit().then(saved => { if (saved) close(); });
  };
  // What the open card shows, for the tags (which one is expanded) and for
  // whatever opens the next card (see showCard).
  const openIds = draft ? draftNotes.map(note => note.id) : suggestion ? [suggestion.id] : [];
  const openKey = openIds.join(' ');
  marksRef.current.openIds = openIds;
  cardState.current = {
    open: Boolean(draft || suggestion),
    settle: action => draft ? settleSheet(action) : settleEdit().then(saved => {
      if (saved && suggestion) { setSuggestionId(''); setEditingNote(null); onDeselect?.(); }
      return saved;
    }),
  };
  useEffect(() => { syncMarks(); }, [openKey, syncMarks]);

  // The card floats beside what it is about, like the PDF's: under the
  // marked words (above when there is no room below), inside the reading
  // area and clear of the phone's tool capsule and on-screen keyboard. The
  // mark lives in the frame, so the place is measured, not anchored in CSS.
  const cardEl = useRef<HTMLElement>(null);
  placeCard.current = () => {
    const card = cardEl.current, host = rootRef.current, view = frame.current?.getBoundingClientRect();
    const doc = frame.current?.contentDocument;
    if (!card || !host || !view || !doc?.body) return;
    const origin = host.getBoundingClientRect(), viewport = window.visualViewport;
    const left = view.left + 8, right = view.right - 8, top = view.top + 8;
    const capsule = onAnnotate && window.matchMedia('(max-width: 680px)').matches ? 60 : 8;
    const bottom = Math.max(top + 120, Math.min(view.bottom - capsule, viewport ? viewport.offsetTop + viewport.height - 8 : Infinity));
    const width = Math.min(suggestion ? 330 : 300, right - left);
    card.style.width = `${width}px`;
    card.style.maxHeight = `${bottom - top}px`;
    const height = card.getBoundingClientRect().height;
    const shown = suggestion ?? (draft && !draft.opened ? draftNotes.find(note => note.id === active) ?? draftNotes[0] : undefined);
    const element = shown ? elementForNote(shown, candidatesFor(doc))
      : draft?.element && doc.contains(draft.element) ? draft.element : null;
    const boxes = element ? [
      ...marksOf(element, shown ? shown.id : DRAFT_MARK).flatMap(mark => [...mark.getClientRects()]),
    ] : [];
    if (element && !boxes.length) boxes.push(element.getBoundingClientRect());
    let x = left + (right - left - width) / 2, y = bottom - height;
    if (boxes.length) {
      const anchor = { left: view.left + Math.min(...boxes.map(box => box.left)), top: view.top + Math.min(...boxes.map(box => box.top)),
        bottom: view.top + Math.max(...boxes.map(box => box.bottom)) };
      x = Math.max(left, Math.min(anchor.left, right - width));
      const below = bottom - anchor.bottom, above = anchor.top - top;
      y = below >= height + 10 || below >= above ? anchor.bottom + 10 : anchor.top - height - 10;
      y = Math.max(top, Math.min(y, bottom - height));
    }
    card.style.left = `${x - origin.left}px`;
    card.style.top = `${y - origin.top}px`;
    card.style.visibility = 'visible';
  };
  useLayoutEffect(() => { placeCard.current(); });
  // A card that only lists notes takes focus itself (a note being written
  // gives it to its text), so the keyboard and a screen reader start in it.
  useLayoutEffect(() => {
    const card = cardEl.current;
    if (card && !draft?.opened && !card.contains(document.activeElement)) card.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openKey, Boolean(draft), Boolean(suggestion)]);
  const cardOpen = Boolean(draft || suggestion), panelOpen = showCards || Boolean(evidenceOpen);
  const outside = useRef<() => void>(() => {});
  outside.current = handlersRef.current.onOutside;
  useEffect(() => {
    if (!cardOpen && !panelOpen) return;
    const place = () => placeCard.current();
    // A click anywhere else in the workspace settles the card, as with the
    // PDF's; clicks inside the frame arrive through its own listener.
    const pointer = (event: PointerEvent) => {
      if (event.button !== 0) return;
      const path = event.composedPath();
      if (path.some(node => node instanceof Element && node.matches('.html-note-card,.html-reading-panel,.html-reading-panel-trigger'))) return;
      outside.current();
    };
    const observer = new ResizeObserver(place);
    if (cardEl.current) observer.observe(cardEl.current);
    window.addEventListener('resize', place);
    window.visualViewport?.addEventListener('resize', place);
    window.visualViewport?.addEventListener('scroll', place);
    document.addEventListener('pointerdown', pointer, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', place);
      window.visualViewport?.removeEventListener('resize', place);
      window.visualViewport?.removeEventListener('scroll', place);
      document.removeEventListener('pointerdown', pointer, true);
    };
  }, [cardOpen, panelOpen, openKey]);
  // Arrow keys step through suggestions while the card is open, as on the
  // PDF. A keyboard module elsewhere can drive the same navigation by
  // dispatching window CustomEvent('papilot:html-suggestion-nav',
  // { detail: { direction: -1 | 1 } }); it is honoured only while the
  // suggestion card is open.
  useEffect(() => {
    if (!suggestion) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      const target = event.target as Element | null;
      if (target?.closest('input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[role="combobox"],[role="menu"],[role="listbox"]')) return;
      if (window.getSelection()?.isCollapsed === false) return;
      event.preventDefault(); event.stopPropagation();
      stepSuggestion(event.key === 'ArrowLeft' ? -1 : 1);
    };
    const onEvent = (event: Event) => {
      const direction = (event as CustomEvent<{ direction?: number }>).detail?.direction;
      if (direction === -1 || direction === 1) stepSuggestion(direction);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('papilot:html-suggestion-nav', onEvent);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('papilot:html-suggestion-nav', onEvent);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [suggestion, stepSuggestion]);
  // Escape while the sheet is open saves the draft, as the PDF card does,
  // wherever focus sits: the editor's own handler covers its textarea, this
  // covers the rest of the parent page, and handleKey covers the frame and
  // any other field. Layers above the sheet (image, anchors, wheel) still
  // step back first, in handleKey's order.
  useEffect(() => {
    if (!draft || zoom || peek || evidenceOpen || anchorsOpen || wheel) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      const target = event.target as Element | null;
      if (target?.closest('input,textarea,select,[contenteditable]')) return;
      event.preventDefault();
      void settleSheet('close');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // settleSheet reads the current draft, comment and edit; rebind when they change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, comment, editingNote, notes, busyNote, sheetLocked, saving, zoom, peek, evidenceOpen, anchorsOpen, wheel]);
  // The region tool owns touch drags inside the frame.
  useEffect(() => {
    frame.current?.contentDocument?.body?.classList.toggle('papilot-region', tool === 'region');
  }, [tool, shownKey]);

  // Find in the framed document, mirroring the PDF find bar: the text
  // nodes are read as one stream (html-find.ts), so a phrase split by
  // inline markup or running through a formula matches as it does in the
  // PDF text layer, and the count is matches, not passages. Matches paint
  // through the CSS Custom Highlight API, which leaves the document —
  // formulas included — untouched; where it is unavailable, matched text
  // outside maths and SVG is wrapped in <mark> instead.
  const clearFind = (doc: Document) => {
    const view = doc.defaultView as (Window & { CSS?: { highlights?: Map<string, unknown> } }) | null;
    view?.CSS?.highlights?.delete('papilot-find');
    view?.CSS?.highlights?.delete('papilot-find-current');
    let unwrapped = false;
    for (const mark of doc.querySelectorAll('mark.papilot-find')) {
      const parent = mark.parentNode;
      mark.replaceWith(doc.createTextNode(mark.textContent || ''));
      parent?.normalize();
      unwrapped = true;
    }
    // Unwrapping rebuilt the text nodes the cached segments point at.
    if (unwrapped) findSegments.current = null;
    findMarks.current = [];
  };
  const collectFindSegments = (doc: Document) => {
    if (findSegments.current?.doc === doc) return findSegments.current;
    const filter = doc.defaultView?.NodeFilter ?? NodeFilter;
    const blocks = new Set(['ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BR', 'DD', 'DETAILS', 'DIV', 'DL', 'DT',
      'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'HR',
      'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'TABLE', 'TD', 'TH', 'TR', 'UL']);
    const walker = doc.createTreeWalker(doc.body, filter.SHOW_ELEMENT | filter.SHOW_TEXT);
    const nodes: Text[] = [], segments: FindSegment[] = [];
    let breakBefore = false;
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (node.nodeType === 1) {
        const element = node as Element;
        if (blocks.has(element.tagName) || (element.tagName === 'math' && element.getAttribute('display') === 'block'))
          breakBefore = true;
        continue;
      }
      const parent = (node as Text).parentElement;
      // Script/style text is not reading matter; a formula's TeX annotation
      // and KaTeX's visual duplicate would double-count its text, and the
      // evidence badges are interface, not manuscript.
      if (!parent || parent.closest('script,style,noscript,textarea,annotation,.katex-html,.papilot-evidence-tag,.papilot-note-layer,mark.papilot-find'))
        continue;
      nodes.push(node as Text);
      segments.push({ text: node.nodeValue || '', breakBefore: breakBefore && segments.length > 0 });
      breakBefore = false;
    }
    // As with the passages: kept only once the document has arrived whole.
    const found = { doc, nodes, segments };
    if (doc.readyState === 'complete') findSegments.current = found;
    return found;
  };
  const paintFind = (doc: Document, ranges: Range[], current: number) => {
    const view = doc.defaultView as (Window & {
      CSS?: { highlights?: Map<string, unknown> };
      Highlight?: new (...ranges: Range[]) => { priority: number };
    }) | null;
    if (!view?.CSS?.highlights || !view.Highlight) return false;
    view.CSS.highlights.delete('papilot-find');
    view.CSS.highlights.delete('papilot-find-current');
    if (ranges.length) {
      const all = new view.Highlight(...ranges);
      all.priority = 0;
      view.CSS.highlights.set('papilot-find', all);
      const active = new view.Highlight(ranges[current]!);
      active.priority = 1;
      view.CSS.highlights.set('papilot-find-current', active);
    }
    return true;
  };
  // The <mark> fallback: wrap each matched segment from the end of the
  // document backwards so earlier offsets stay put, skipping segments
  // inside maths or SVG where a mark would break the rendering.
  const wrapFindMarks = (doc: Document, found: ReturnType<typeof findInSegments>,
    nodes: Text[], current: number) => {
    findMarks.current = found.map(() => []);
    const pieces = found.flatMap((match, index) => {
      const list: { index: number; node: Text; from: number; to: number }[] = [];
      for (let segment = match.startSegment; segment <= match.endSegment; segment++) {
        const node = nodes[segment]!;
        if (node.parentElement?.closest('math,svg')) continue;
        list.push({
          index, node,
          from: segment === match.startSegment ? match.startOffset : 0,
          to: segment === match.endSegment ? match.endOffset : (node.nodeValue || '').length,
        });
      }
      return list;
    }).filter(piece => piece.to > piece.from).reverse();
    for (const piece of pieces) {
      const range = doc.createRange();
      range.setStart(piece.node, piece.from);
      range.setEnd(piece.node, piece.to);
      const mark = doc.createElement('mark');
      mark.className = 'papilot-find' + (piece.index === current ? ' papilot-find-current' : '');
      try { range.surroundContents(mark); findMarks.current[piece.index]!.push(mark); } catch { /* A segment boundary moved; the count still stands. */ }
    }
  };
  const goRange = (range: Range) => {
    const el = frame.current?.contentDocument?.documentElement;
    if (!el) return;
    const rect = range.getBoundingClientRect();
    const max = Math.max(0, el.scrollHeight - el.clientHeight);
    if (!max) return;
    const centred = Math.min(1, Math.max(0,
      (el.scrollTop + rect.top + rect.height / 2 - el.clientHeight / 2) / max));
    const origin = findOrigin.current;
    if (!origin.recorded) {
      origin.from ??= scrollFraction();
      if (recordJump(origin.from, centred)) origin.recorded = true;
    }
    goFraction(centred, false);
  };
  const runFind = useCallback((text: string) => {
    setQuery(text);
    const doc = frame.current?.contentDocument;
    if (!doc?.body) { setMatches([]); setMatchIndex(0); return; }
    clearFind(doc);
    if (!text.trim()) { setMatches([]); setMatchIndex(0); return; }
    const { nodes, segments } = collectFindSegments(doc);
    const found = findInSegments(segments, text);
    const ranges = found.map(match => {
      const range = doc.createRange();
      range.setStart(nodes[match.startSegment]!, match.startOffset);
      range.setEnd(nodes[match.endSegment]!, match.endOffset);
      return range;
    });
    setMatches(ranges);
    if (!ranges.length) { setMatchIndex(0); return; }
    // Start at the first match at or below the top of the view, wrapping
    // to the first, as the PDF find starts from the current page.
    let index = ranges.findIndex(range => range.getBoundingClientRect().top >= -4);
    if (index < 0) index = 0;
    setMatchIndex(index);
    if (!paintFind(doc, ranges, index)) wrapFindMarks(doc, found, nodes, index);
    goRange(ranges[index]!);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const stepFind = (previous: boolean) => {
    if (!matches.length) return;
    const next = (matchIndex + (previous ? -1 : 1) + matches.length) % matches.length;
    const doc = frame.current?.contentDocument;
    if (doc && !paintFind(doc, matches, next))
      findMarks.current.forEach((marks, index) =>
        marks.forEach(mark => mark.classList.toggle('papilot-find-current', index === next)));
    setMatchIndex(next);
    goRange(matches[next]!);
  };
  const closeFind = () => {
    const doc = frame.current?.contentDocument;
    if (doc) clearFind(doc);
    findOrigin.current = { from: null, recorded: false };
    setFindOpen(false); setQuery(''); setMatches([]); setMatchIndex(0);
    focusFrame();
  };
  const openFind = () => {
    if (!findOpen) findOrigin.current = { from: null, recorded: false };
    setFindOpen(true);
    requestAnimationFrame(() => { findInput.current?.focus(); findInput.current?.select(); });
  };

  // Writes go through the shared list, re-read first so a change made in
  // the PDF view or another tab is never overwritten by a stale copy.
  const updateBookmarks = useCallback((change: (current: PdfAnchor[]) => PdfAnchor[]) => {
    const next = change(readPdfAnchors(place));
    savePdfAnchors(place, next);
    setBookmarks(next);
  }, [place]);
  useEffect(() => {
    const sync = () => setBookmarks(readPdfAnchors(place));
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && !event.key.endsWith(pdfAnchorsKey(place))) return;
      sync();
    };
    const offWrite = onBrowserStorageWrite(key => { if (key === pdfAnchorsKey(place)) sync(); });
    window.addEventListener('storage', onStorage);
    return () => { window.removeEventListener('storage', onStorage); offWrite(); };
  }, [place]);
  // The stamped passage a source place belongs to: an overlapping one, else
  // the nearest in the same file, so a moved paragraph still lands close.
  const elementForSource = useCallback((file: string, lines: [number, number], nearest = false) => {
    const doc = frame.current?.contentDocument;
    if (!doc) return null;
    let best: Element | null = null, bestScore = Infinity;
    for (const element of doc.querySelectorAll('[data-papilot-file][data-papilot-lines]')) {
      const anchor = anchorOf(element);
      if (!anchor || !sameFile(anchor.file, file)) continue;
      const score = overlaps(anchor.lines, lines)
        ? (anchor.lines[1] - anchor.lines[0]) * 1000 + Math.abs(anchor.lines[0] - lines[0])
        : nearest ? 1e9 + Math.min(Math.abs(anchor.lines[0] - lines[1]), Math.abs(lines[0] - anchor.lines[1])) : Infinity;
      if (score < bestScore) { bestScore = score; best = element; }
    }
    return best;
  }, []);
  const refreshRelocated = useCallback(() => {
    if (!frame.current?.contentDocument?.body) return;
    setRelocated(new Set(bookmarks
      .filter(bookmark => bookmark.source && elementForSource(bookmark.source.file, bookmark.source.lines))
      .map(bookmark => bookmark.id)));
  }, [bookmarks, elementForSource]);
  useEffect(() => { refreshRelocated(); }, [bookmarks, shownKey, refreshRelocated]);
  const flash = (element: Element) => {
    element.classList.remove('papilot-flash');
    void (element as HTMLElement).offsetWidth;
    element.classList.add('papilot-flash');
    setTimeout(() => element.classList.remove('papilot-flash'), 1700);
  };
  // A compilation problem (or any source place) shown in the reading view:
  // scroll its passage into view and flash it, as showPlace does on the PDF.
  useImperativeHandle(ref, () => ({
    save: async () => {
      // A failed, blocked or still-running save keeps its text open, and
      // the caller must not navigate away from it.
      if (settling.current) return settling.current;
      if (!await settleEdit()) return false;
      return draft && comment.trim() ? saveDraft('close') : true;
    },
    unsaved: () => Boolean(editingNote || busyNote || saving || (draft && comment.trim())),
    showSource: (file, line, end) => {
      const element = elementForSource(file, [line, Math.max(line, end ?? line)], true);
      if (!element) {
        // A place the reading view does not carry (a .bib entry, say)
        // must not fail silently.
        setJumpNotice(`${t('Source unavailable')}: ${file}:${line}`);
        return false;
      }
      setJumpNotice('');
      goElement(element);
      flash(element);
      return true;
    },
  }));
  const jumpBookmark = (bookmark: PdfAnchor) => {
    currentBookmark.current = bookmark.id;
    lastBookmarkRef.current = bookmarks.findIndex(item => item.id === bookmark.id);
    // Locate by source passage; without one (or when it is gone from the
    // document) the saved scroll fraction is the fallback, and a source
    // with neither lands on the nearest passage in its file.
    const element = bookmark.source ? elementForSource(bookmark.source.file, bookmark.source.lines) : null;
    if (element) { goElement(element); flash(element); }
    else if (bookmark.fraction !== undefined) goFraction(bookmark.fraction);
    else if (bookmark.source) {
      const near = elementForSource(bookmark.source.file, bookmark.source.lines, true);
      if (near) { goElement(near); flash(near); }
    }
  };
  const addBookmark = () => {
    if (!shownKey || !frame.current?.contentDocument?.body) { setJumpNotice(t('Preparing the HTML reading view…')); return; }
    // Bind to the stamped passage at the top of the view, like the PDF
    // anchor binds to the source under the page's top.
    const doc = frame.current?.contentDocument;
    let bound: HtmlAnchor | undefined, boundElement: Element | null = null, best = Infinity;
    if (doc) for (const element of doc.querySelectorAll('[data-papilot-file][data-papilot-lines]')) {
      const rect = element.getBoundingClientRect();
      if (rect.bottom < 0) continue;
      const distance = Math.abs(rect.top - 64);
      if (distance < best) { best = distance; boundElement = element; bound = anchorOf(element) ?? undefined; }
      if (rect.top > 64) break;
    }
    const heading = boundElement && /^H[1-6]$/.test(boundElement.tagName) ? quoteOf(boundElement) : '';
    const name = (heading || outline[section]?.title || (boundElement ? quoteOf(boundElement).slice(0, 60) : '')
      || t('Anchors') + ' ' + (bookmarks.length + 1)).slice(0, 80);
    const bookmark: PdfAnchor = {
      id: bookmarkId(), name, fraction: scrollFraction(),
      ...(bound ? { source: { file: bound.file, lines: bound.lines, kind: bound.kind,
        ...(boundElement ? { quote: quoteOf(boundElement) } : {}) } } : {}),
    };
    currentBookmark.current = bookmark.id;
    lastBookmarkRef.current = bookmarks.length;
    updateBookmarks(current => [...current, bookmark]);
    anchorsFocus.current = anchorsId + '-' + bookmark.id;
    // The PDF opens the anchors panel on the new anchor; do the same so
    // the tap has visible effect instead of silently filing it away.
    showAnchors();
  };
  const removeBookmark = (bookmark: PdfAnchor) => {
    if (renaming?.id === bookmark.id) setRenaming(null);
    const index = bookmarks.findIndex(item => item.id === bookmark.id);
    const next = bookmarks[index + 1] || bookmarks[index - 1];
    anchorsFocus.current = anchorsOpen ? anchorsId + '-' + (next?.id ?? 'add')
      : next ? anchorsId + '-slot-' + next.id : anchorsId + '-quick-add';
    if (currentBookmark.current === bookmark.id) currentBookmark.current = null;
    if (lastBookmarkRef.current !== null && lastBookmarkRef.current >= index)
      lastBookmarkRef.current = lastBookmarkRef.current === index ? null : lastBookmarkRef.current - 1;
    updateBookmarks(current => current.filter(item => item.id !== bookmark.id));
  };
  const finishRename = (save = true) => {
    if (!renaming) return;
    if (save && renaming.name.trim())
      updateBookmarks(current => current.map(bookmark => bookmark.id === renaming.id ? { ...bookmark, name: renaming.name.trim() } : bookmark));
    anchorsFocus.current = anchorsId + '-' + renaming.id;
    setRenaming(null);
  };
  // Where an anchor sits in this document, as a scroll fraction: its source
  // passage when the document still holds it, else its saved fraction.
  const bookmarkPlace = (bookmark: PdfAnchor) => {
    const el = frame.current?.contentDocument?.documentElement;
    const element = bookmark.source ? elementForSource(bookmark.source.file, bookmark.source.lines) : null;
    if (el && element) {
      const max = Math.max(1, el.scrollHeight - el.clientHeight);
      return Math.min(1, Math.max(0, (el.scrollTop + element.getBoundingClientRect().top) / max));
    }
    return bookmark.fraction ?? 0;
  };
  // [ and ] step through the anchors in document order, wrapping, starting
  // from the last one visited or the nearest to the current place; the jump
  // itself is source-bound where the anchor carries a source.
  const travelBookmark = (direction: -1 | 1) => {
    if (!bookmarks.length) return;
    const places = bookmarks.map(bookmarkPlace);
    const order = bookmarks.map((_, index) => index)
      .sort((x, y) => places[x]! - places[y]!);
    const current = bookmarks.findIndex(bookmark => bookmark.id === currentBookmark.current);
    const last = current >= 0 ? current : lastBookmarkRef.current;
    let index: number;
    if (last !== null && bookmarks[last]) {
      const at = order.indexOf(last);
      index = order[(at + direction + order.length) % order.length]!;
    } else {
      const fraction = scrollFraction();
      const after = order.find(i => places[i]! > fraction + 0.001);
      const before = [...order].reverse().find(i => places[i]! < fraction - 0.001);
      index = (direction === 1 ? after ?? order[0] : before ?? order[order.length - 1])!;
    }
    lastBookmarkRef.current = index;
    jumpBookmark(bookmarks[index]!);
  };
  const anchorsNative = typeof HTMLElement !== 'undefined' && 'popover' in HTMLElement.prototype;
  const positionAnchors = useCallback(() => {
    const element = anchorsPanel.current, trigger = anchorsTrigger.current;
    if (!element || !trigger) return;
    const viewport = window.visualViewport;
    element.style.maxHeight = `${Math.max(0, (viewport?.height ?? window.innerHeight) - 16)}px`;
    element.style.setProperty('--anchor-keyboard-inset', `${Math.max(0, window.innerHeight - (viewport?.height ?? window.innerHeight) - (viewport?.offsetTop ?? 0))}px`);
    if (window.matchMedia('(max-width: 680px)').matches) { element.style.left = ''; element.style.top = ''; return; }
    const rect = trigger.getBoundingClientRect(), right = rect.right + 6, left = rect.left - element.offsetWidth - 6;
    element.style.left = `${right + element.offsetWidth <= window.innerWidth - 8 || left < 8 ? Math.max(8, Math.min(right, window.innerWidth - element.offsetWidth - 8)) : left}px`;
    element.style.top = `${Math.max(8, Math.min(rect.top - 5, window.innerHeight - element.offsetHeight - 8))}px`;
  }, []);
  const closeAnchors = (restoreFocus = false) => {
    if (renaming) finishRename();
    if (restoreFocus) anchorsFocus.current = anchorsId + '-trigger';
    if (anchorsNative && anchorsPanel.current?.matches(':popover-open')) anchorsPanel.current.hidePopover();
    setAnchorsOpen(false);
  };
  const showAnchors = () => {
    if (anchorsOpen) { positionAnchors(); return; }
    if (anchorsNative) anchorsPanel.current?.showPopover();
    anchorsFocus.current = anchorsId + '-add';
    setAnchorsOpen(true);
  };
  const focusAnchors = () => {
    if (window.matchMedia('(max-width: 680px)').matches) { showAnchors(); return; }
    railRef.current?.expand();
    requestAnimationFrame(() => {
      document.getElementById(bookmarks.length ? anchorsId + '-slot-' + bookmarks[0]!.id : anchorsId + '-quick-add')?.focus();
    });
  };
  useLayoutEffect(() => {
    if (anchorsOpen) positionAnchors();
    if (anchorsFocus.current) {
      document.getElementById(anchorsFocus.current)?.focus();
      anchorsFocus.current = null;
    }
  }, [anchorsOpen, bookmarks, renaming, positionAnchors]);
  useEffect(() => {
    if (!anchorsOpen) return;
    const outside = (event: PointerEvent) => {
      if (!anchorsNative && event.target instanceof Node
        && !anchorsPanel.current?.contains(event.target) && !anchorsTrigger.current?.contains(event.target)) closeAnchors();
    };
    window.addEventListener('resize', positionAnchors);
    document.addEventListener('pointerdown', outside);
    return () => { window.removeEventListener('resize', positionAnchors); document.removeEventListener('pointerdown', outside); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anchorsOpen, anchorsNative, positionAnchors]);
  // A mark shown from elsewhere: its paragraph into view, its card open.
  useEffect(() => {
    if (!evidenceFocus) return;
    const mark = evidence.find(item => item.id === evidenceFocus.id);
    if (!mark) return;
    const element = elementForSource(mark.file, [mark.line, mark.line], true);
    if (element) { goElement(element); flash(element); }
    setEvidenceOpen([mark.id]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [evidenceFocus]);

  // The same keyboard as the PDF view, whether focus is in the parent page
  // or inside the frame (whose keydown is forwarded here): tool keys,
  // number-key magic lock, Ctrl/⌘+F find, B/Shift+B and [ ] anchors,
  // Alt+arrows / ⌘[ ] jump history, arrows between notes of a kind, and
  // Space borrowing the hand. Escape steps back one layer at a time:
  // image, wheel, sheet, find, selection offer, lock, tool, note.
  const adjacentNote = (direction: -1 | 1): boolean => {
    const current = notes.find(note => note.id === active);
    if (!current || !onSelectNote || noteActions?.disabled) return false;
    const frameSelection = frame.current?.contentDocument?.getSelection();
    if (frameSelection && !frameSelection.isCollapsed) return false;
    if (window.getSelection() && !window.getSelection()!.isCollapsed) return false;
    const peers = notes.filter(note => Boolean(note.aiReview) === Boolean(current.aiReview))
      .sort((a, b) => (a.source?.file || '').localeCompare(b.source?.file || '')
        || (a.source?.lines[0] ?? 0) - (b.source?.lines[0] ?? 0)
        || a.page - b.page || a.rect[1] - b.rect[1] || a.createdAt - b.createdAt);
    const next = peers[peers.findIndex(note => note.id === current.id) + direction];
    if (!next) return false;
    onSelectNote(next);
    return true;
  };
  const handleKey = (event: KeyboardEvent, source: 'parent' | 'frame'): boolean => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return false;
    const target = event.target instanceof Element ? event.target : null;
    const typing = Boolean(target?.closest(
      'input,textarea,select,[contenteditable]:not([contenteditable="false"])'));
    const modal = Boolean(zoom || wheel || draft || showCards || evidenceOpen);
    if (source === 'parent') {
      const inside = Boolean(target && rootRef.current?.contains(target));
      const neutral = !target || target === document.body || target === document.documentElement;
      if (!inside && !neutral && !((modal || suggestion) && event.key === 'Escape')) return false;
      // Ctrl/⌘+F with neutral focus belongs to the last view touched.
      if (neutral && !inside && !ownedRef.current && isFindShortcut(event)) return false;
    }
    if (isFindShortcut(event)) {
      if (modal) return true;
      if (typing && target !== findInput.current) return false;
      openFind();
      return true;
    }
    if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'g'
      && findOpen && !modal && (!typing || target === findInput.current)) {
      stepFind(event.shiftKey);
      return true;
    }
    // Undo/redo never reaches the parent from inside the frame.
    if (source === 'frame' && (event.metaKey || event.ctrlKey) && !event.altKey && history && !typing && !modal) {
      const key = event.key.toLowerCase();
      if (key === 'z') { if (event.shiftKey) history.redo(); else history.undo(); return true; }
      if (key === 'y' && event.ctrlKey && !event.metaKey) { history.redo(); return true; }
    }
    const mac = /Mac|iPhone|iPad/.test(navigator.platform);
    const direction = pdfHistoryShortcutDirection(event, mac);
    if (direction && !typing && !modal) { travel(direction); return true; }
    if (event.key === 'Escape') {
      if (typing && !modal && !findOpen) return false;
      if (zoom) { setZoom(null); focusFrame(); }
      else if (peek) setPeek(null);
      else if (evidenceOpen) setEvidenceOpen(null);
      else if (anchorsOpen) closeAnchors(true);
      else if (wheel) { setWheel(null); focusFrame(); }
      // Escape saves the open draft (empty text discards), as on the PDF,
      // even when focus has left the sheet for the frame or another field.
      else if (draft) { void settleSheet('close'); focusFrame(); }
      else if (showCards) { setShowCards(false); focusFrame(); }
      else if (findOpen) closeFind();
      else if (offer) setOffer(null);
      // The suggestion card closes before Escape unlocks the magic pen or
      // returns to Select, wherever focus sits.
      else if (suggestion) closeSuggestion();
      else if (locked !== null) setLocked(null);
      else if (tool !== 'select') chooseTool('select');
      else if (active) onDeselect?.();
      else return false;
      return true;
    }
    if (typing) return false;
    const key = event.key.toLowerCase();
    const ours = event.key === ' ' || event.key === 'ArrowLeft' || event.key === 'ArrowRight'
      || key === 'b' || key === '[' || key === ']'
      || /^[0-9]$/.test(event.key) || Boolean(TOOL_KEYS[key]);
    if (modal) return ours;
    if (event.metaKey || event.ctrlKey || event.altKey) return false;
    cancelRestore();
    if (event.key === ' ') {
      // Space on a button or link keeps its native meaning.
      if (target?.closest('button,a,[role="button"]')) return false;
      if (toolRef.current === 'hand' && !spaceHandRef.current) {
        pageScroll(event.shiftKey ? -1 : 1);
        return true;
      }
      if (!event.repeat && !spaceHandRef.current) {
        spaceUsedRef.current = false;
        setSpaceHand(true);
      }
      return true;
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      if (event.shiftKey) return false;
      return adjacentNote(event.key === 'ArrowLeft' ? -1 : 1);
    }
    if (key === 'b' && onAnnotate) {
      if (event.shiftKey) { railRef.current?.expand(); addBookmark(); } else focusAnchors();
      return true;
    }
    if ((key === '[' || key === ']') && !event.shiftKey && onAnnotate) {
      travelBookmark(key === '[' ? -1 : 1);
      return true;
    }
    if (event.shiftKey || !onAnnotate) return false;
    if (/^[0-9]$/.test(event.key)) { digitKey(Number(event.key)); return true; }
    const next = TOOL_KEYS[key];
    if (next) { pickToolKey(next); return true; }
    return false;
  };
  const handleKeyUp = (event: KeyboardEvent): boolean => {
    if (event.key !== ' ' || !spaceHandRef.current) return false;
    setSpaceHand(false);
    spaceEndedRef.current = Date.now();
    // A tap pages 0.9 of a screen; a drag with the borrowed hand does not.
    if (!spaceUsedRef.current && !zoom && !wheel && !draft && !showCards)
      pageScroll(event.shiftKey ? -1 : 1);
    return true;
  };
  lateRef.current = { handleKey, handleKeyUp, goElement, goFraction, travel, scheduleSavePlace, cancelRestore };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (lateRef.current.handleKey(event, 'parent')) event.preventDefault();
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (lateRef.current.handleKeyUp(event)) event.preventDefault();
    };
    const onBlur = () => setSpaceHand(false);
    const remember = (event: Event) => {
      ownedRef.current = Boolean(rootRef.current?.contains(event.target as Node));
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    document.addEventListener('pointerdown', remember, true);
    document.addEventListener('focusin', remember, true);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('pointerdown', remember, true);
      document.removeEventListener('focusin', remember, true);
    };
  }, []);

  // The borrowed hand shows its cursor in the frame while Space is held.
  useEffect(() => {
    frame.current?.contentDocument?.body?.classList.toggle('papilot-hand', spaceHand);
  }, [spaceHand, shownKey]);
  // Text size and theme reach into the frame without reloading it.
  useEffect(() => {
    const doc = frame.current?.contentDocument;
    doc?.documentElement?.style.setProperty('--papilot-column', wide ? '100%' : '820px');
  }, [wide, shownKey]);
  useEffect(() => {
    browserStorage.setItem(SIZE_KEY, String(size));
    const doc = frame.current?.contentDocument;
    doc?.documentElement?.style.setProperty('--papilot-reading-scale', String(size / 100));
  }, [size]);
  useEffect(() => {
    const observer = new MutationObserver(applyToFrame);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'style'] });
    return () => observer.disconnect();
  }, [applyToFrame]);
  const noteText = (note: Annotation) => note.kind === 'delete' ? markText(note)
    : note.comment || (note.group ? t('Highlighted in {group}', { group: groupName(note.group) }) : note.quote);
  const noteMatchHint = (note: Annotation) => {
    const doc = frame.current?.contentDocument;
    if (!doc?.body) return '';
    const placement = elementForNoteDetailed(note, candidatesFor(doc));
    if (!placement) return t('This note is not located in the HTML view; use the PDF to find it.');
    if (placement.ambiguous) return t('This quote appears in more than one passage; showing one possible location. Use the PDF to confirm.');
    const normalized = elementText(placement.element).normalized.text;
    const quoteLength = note.quote.replace(/^\[@[^\]]+\]\s*/, '').replace(/\s+/g, ' ').trim().length;
    const wholeElement = !note.textSpan && note.kind !== 'point' && quoteLength >= normalized.length * 0.92;
    const tooLong = !note.textSpan && note.kind !== 'point' && quoteLength > normalized.length;
    if (!wholeElement && !tooLong) {
      const match = locateSpanMatch(normalized, note.quote, note.textSpan);
      if (match.precision === 'ambiguous') return t('This quote appears more than once in this passage; its exact words are not highlighted. Use the PDF to distinguish them.');
      if (match.precision === 'approximate') return t('The marked words are an approximate match in the HTML view.');
      if (match.precision === 'unplaced') return t('The marked words were not found in this passage; the whole passage is marked instead.');
    }
    if (note.anchorPrecision && note.anchorPrecision !== 'exact') return t('This note is anchored approximately in the HTML view.');
    return '';
  };
  const editable = (note: Annotation) => Boolean(noteActions) && !isTaskReviewNote(note);
  const startEdit = (note: Annotation) => {
    if (sheetLocked || busyNote) return;
    void settleEdit().then(settled => { if (settled) setEditingNote({ id: note.id, value: note.comment }); });
  };
  const noteEditForm = (note: Annotation) => editingNote?.id === note.id && <div className="html-reading-note-edit">
    <GrowingTextarea className="pdf-note-input" autoFocus value={editingNote.value} readOnly={sheetLocked || busyNote === note.id}
      aria-label={t('Edit note {n}', { n: noteNumber(note) })} placeholder={note.kind === 'delete' ? t('Replace with… (leave empty to delete)') : t('Write a note…')}
      onChange={event => setEditingNote({ id: note.id, value: event.target.value })}
      onKeyDown={event => {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setEditingNote(null); }
        else if (sendsMessage(event.nativeEvent, window.matchMedia('(pointer: coarse)').matches)) { event.preventDefault(); void saveEdit(note, 'quote'); }
      }}/>
    <button type="button" className="icon-button" aria-label={t('Cancel')} title={t('Cancel')} onClick={() => setEditingNote(null)}><Icon name="close" size={14}/></button>
    <button type="button" className="icon-button" aria-label={t('Save')} title={t('Save')} disabled={sheetLocked || busyNote === note.id}
      onClick={() => void saveEdit(note, 'keep')}>{busyNote === note.id ? <span className="spinner"/> : <Icon name="check" size={14}/>}</button>
  </div>;
  // The same icon actions as the PDF note card: color, edit, delete, and the
  // arrow that puts the note in the task.
  const noteTools = (note: Annotation, lead?: ReactNode) => noteActions && <div className="pdf-note-tools">
    {lead}
    <span className="pdf-note-tools-space"/>
    {editable(note) && <GroupPicker forNote value={note.group ?? null} disabled={sheetLocked || busyNote === note.id || editingNote?.id === note.id}
      onChange={next => void regroupNote(note, next)}/>}
    {editable(note) && editingNote?.id !== note.id && <NoteEditButton number={noteNumber(note)} disabled={sheetLocked || Boolean(busyNote)} onEdit={() => startEdit(note)}/>}
    <button type="button" className="icon-button pdf-note-delete" disabled={sheetLocked || Boolean(busyNote)}
      aria-label={note.aiReview ? t('Ignore suggestion {n}', { n: noteNumber(note) }) : t('Delete note {n}', { n: noteNumber(note) })}
      title={note.aiReview ? t('Ignore') : t('Delete note')} onClick={() => void removeNote(note)}><Icon name="trash" size={14}/></button>
    <NoteAttachButton number={noteNumber(note)} ai={Boolean(note.aiReview)} selected={noteActions.has(note)} disabled={sheetLocked} onClick={() => noteActions.toggle(note)}/>
  </div>;
  const noteBody = (note: Annotation) => editingNote?.id === note.id ? noteEditForm(note)
    : editable(note) ? <p className="pdf-note-text note-edit-trigger" role="button" tabIndex={sheetLocked ? -1 : 0} aria-disabled={sheetLocked}
        aria-label={t('Edit note {n}: {comment}', { n: noteNumber(note), comment: noteText(note) })} title={note.kind === 'delete' ? t('Give a replacement') : t('Edit note')}
        onClick={event => { if (window.getSelection()?.isCollapsed === false && event.currentTarget.contains(window.getSelection()!.anchorNode)) return; startEdit(note); }}
        onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); startEdit(note); } }}>{stampChip(note)}{noteText(note)}</p>
      : <p>{stampChip(note)}{noteText(note)}</p>;
  const stampChip = (note: Annotation) => note.stamp &&
    <span className="pdf-note-stamp"><Icon name="spark" size={12}/>{note.stamp}</span>;
  const viewMenu = (className: string) => <ActionMenu label={t('Text size')} className={className} align={className === 'rail-tool' ? 'side' : 'end'} actions={[
    ...SIZES.map(value => ({ id: `size-${value}`, label: `${value}%`, checked: size === value, select: () => setSize(value) })),
    { id: 'width-standard', label: t('Standard'), checked: !wide, divider: true, select: () => setWide(false) },
    { id: 'width-full', label: t('Full width'), checked: wide, select: () => setWide(true) },
  ]}><Icon name="heading" size={16}/></ActionMenu>;
  const coarse = typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches;
  // The button hangs below the end of the selection, and stays above the
  // phone's tool capsule when the selection ends under it.
  const offerAt = offer && rootRef.current ? (() => {
    const origin = rootRef.current!.getBoundingClientRect(), end = offer.end ?? { x: offer.x, y: offer.y };
    const below = (coarse ? 62 : 36) + (window.matchMedia('(max-width: 680px)').matches ? 68 : 8);
    return { left: Math.min(Math.max(end.x - origin.left, 110), origin.width - 8), top: Math.max(Math.min(end.y - origin.top, origin.height - below), 8) };
  })() : null;
  // Panels open under whatever sits above the document (toolbar, find bar,
  // a status line), however many rows that takes.
  const panelAt = rootRef.current && frame.current
    ? { top: frame.current.getBoundingClientRect().top - rootRef.current.getBoundingClientRect().top + 8 } : undefined;
  // A card on existing notes keeps the new-note editor behind "Add note";
  // a note being written, or text already typed, shows it.
  const composing = Boolean(draft?.opened) || composer || Boolean(comment.trim());
  const viewInPdf = draft && onViewInPdf && <button type="button" className="icon-button" aria-label={t('View in PDF')} title={t('View in PDF')} disabled={saving || Boolean(busyNote)}
    onClick={() => {
      // The note chosen before the card closes: its own tag was the one selected.
      const anchor = draft.anchor, chosen = draftNotes.find(note => note.id === active) ?? (draftNotes.length === 1 ? draftNotes[0] : undefined);
      void settleSheet('close').then(saved => { if (saved) onViewInPdf(anchor, chosen?.id); });
    }}><Icon name="pdf" size={15}/></button>;
  const cardActions = <>
    {viewInPdf}
    {onAnnotate && <button type="button" className="icon-button" aria-label={t('Add note')} title={t('Add note')} disabled={sheetLocked}
      onClick={() => setComposer(true)}><Icon name="plus" size={15}/></button>}
  </>;
  const findButton = (className: string) => <PdfFindButton className={className} open={findOpen} label={t('Search')} onClick={() => { if (findOpen) closeFind(); else openFind(); }}/>;

  const status = state?.status;
  const blocked = status === 'failed' || status === 'unsupported' || status === 'unavailable' || Boolean(loadError && !shownKey);
  const contentLost = Boolean(shownKey) && contentFailed === shownKey && !blocked;
  const banner = shownKey && status === 'building'
    ? state?.stale ? t('Showing an earlier version while the reading view updates.') : t('Updating the HTML reading view…')
    : '';
  const blockedTitle = status === 'unsupported'
    ? t('HTML reading is not supported for this document.')
    : status === 'unavailable'
      ? t('HTML reading is not available for this document.')
      : t('The HTML reading view could not be built.');

  const bookmarkStale = (bookmark: PdfAnchor) =>
    Boolean(bookmark.source && relocated && !relocated.has(bookmark.id));
  const bookmarkNote = (bookmark: PdfAnchor) => bookmarkStale(bookmark)
    ? t('Source unavailable') : bookmark.source?.file;
  const anchorsPanelContent = <div ref={anchorsPanel} id={anchorsId} popover={anchorsNative ? 'auto' : undefined}
      hidden={!anchorsNative && !anchorsOpen} role="dialog" aria-label={t('Anchors')} tabIndex={-1}
      className="action-menu pdf-anchors-menu" data-open={anchorsOpen || undefined}
      onToggle={event => { const shown = (event.nativeEvent as ToggleEvent).newState === 'open'; if (!shown && renaming) finishRename(); setAnchorsOpen(shown); }}
      onKeyDown={event => {
        event.stopPropagation();
        if ((event.target as Element).closest('input')) return;
        if (event.key === 'Escape' || event.key === 'ArrowLeft') { event.preventDefault(); closeAnchors(true); }
        else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
          event.preventDefault();
          const buttons = Array.from(anchorsPanel.current!.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
          const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
          const index = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
            : (current + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
          buttons[index]?.focus();
        }
      }}>
      <div className="pdf-anchors-heading">{t('Anchors')}</div>
      {bookmarks.length ? <ul className="pdf-anchor-list">{bookmarks.map((bookmark, index) => {
        const isRenaming = renaming?.id === bookmark.id, note = bookmarkNote(bookmark);
        return <li key={bookmark.id} className="pdf-anchor-row"
          onBlur={event => { if (renaming?.id === bookmark.id && !event.currentTarget.contains(event.relatedTarget as Node | null)) finishRename(); }}>
          <span className="pdf-anchor-page" aria-hidden="true">{bookmark.fraction !== undefined ? Math.round(bookmark.fraction * 100) + '%' : '—'}</span>
          {isRenaming ? <input autoFocus className="pdf-anchor-name" aria-label={t('Edit anchor: {name}', { name: bookmark.name })} value={renaming.name}
            onFocus={event => event.currentTarget.select()}
            onChange={event => setRenaming({ id: bookmark.id, name: event.target.value })}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === 'Enter' || event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finishRename(event.key === 'Enter'); }
            }}/>
            : <button id={anchorsId + '-' + bookmark.id} className="pdf-anchor-jump" type="button" aria-label={bookmark.name}
              aria-description={bookmarkStale(bookmark) ? t('Source unavailable') : undefined}
              onClick={() => { closeAnchors(); jumpBookmark(bookmark); }}>
              <span>{bookmark.name}</span>{note && <small>{note}</small>}
            </button>}
          <button type="button" className="pdf-anchor-action"
            aria-label={isRenaming ? t('Save') : t('Edit anchor: {name}', { name: bookmark.name })}
            title={isRenaming ? t('Save') : t('Edit anchor: {name}', { name: bookmark.name })}
            onClick={() => { if (isRenaming) finishRename(); else setRenaming({ id: bookmark.id, name: bookmark.name }); }}>
            <Icon name={isRenaming ? 'check' : 'pencil'} size={15}/></button>
          <button type="button" className="pdf-anchor-action pdf-anchor-remove"
            aria-label={t('Delete') + ': ' + bookmark.name} title={t('Delete')}
            onClick={() => removeBookmark(bookmark)}><Icon name="trash" size={15}/></button>
        </li>;
      })}</ul> : <p className="pdf-anchors-empty">{t('Save a place to return to later.')}</p>}
      <button id={anchorsId + '-add'} type="button" className="pdf-anchor-add" onClick={addBookmark}>
        <Icon name="plus" size={16}/>{t('Add anchor')}</button>
    </div>;
  const anchorsRail = <div className="pdf-anchor-tools" role="group" aria-label={t('Anchors')}>
    <span className="menu-anchor">
      <button ref={anchorsTrigger} id={anchorsId + '-trigger'} type="button" className="rail-tool pdf-anchors-trigger"
        aria-label={t('Anchors')} title={anchorsNative ? undefined : t('Anchors')} aria-haspopup="dialog"
        aria-expanded={anchorsOpen} aria-controls={anchorsId} popoverTarget={anchorsNative ? anchorsId : undefined}
        onClick={event => { event.preventDefault(); if (anchorsOpen) closeAnchors(); else showAnchors(); }}
        onKeyDown={event => { if (['ArrowDown', 'ArrowUp', 'ArrowRight'].includes(event.key)) { event.preventDefault(); showAnchors(); } }}>
        <Icon name="bookmark" size={18}/>
        <span className="rail-tip" popover="manual" aria-hidden="true"><span className="rail-tip-title">{t('Anchors')}<kbd>B</kbd></span></span>
      </button>
      {anchorsNative ? anchorsPanelContent : createPortal(anchorsPanelContent, document.body)}
    </span>
    <div className="pdf-anchor-slots" role="group" aria-label={t('Saved anchors')}
      onKeyDown={event => {
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault(); event.stopPropagation();
        const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button'));
        const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
        const index = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
          : (current + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
        buttons[index]?.focus();
      }}>
      {bookmarks.map((bookmark, index) => {
        const label = `${index + 1}. ${bookmark.name}`, note = bookmarkNote(bookmark);
        return <div key={bookmark.id} className="pdf-anchor-item">
          <button id={anchorsId + '-slot-' + bookmark.id} type="button" className="rail-tool pdf-anchor-slot"
            aria-label={label} aria-description={bookmarkStale(bookmark) ? t('Source unavailable') : note}
            title={anchorsNative ? undefined : label + (note ? ' · ' + note : '')}
            onClick={() => jumpBookmark(bookmark)}>
            <span>{index + 1}</span>
            <span className="rail-tip" popover="manual" aria-hidden="true">
              <span className="rail-tip-title">{bookmark.name}</span>{note && <span>{note}</span>}</span>
          </button>
          <button type="button" className="pdf-anchor-slot-remove"
            aria-label={t('Delete') + ': ' + bookmark.name} title={t('Delete') + ': ' + bookmark.name}
            onClick={() => removeBookmark(bookmark)}><Icon name="close" size={12}/></button>
        </div>;
      })}
    </div>
    <button id={anchorsId + '-quick-add'} type="button" className="rail-tool pdf-anchor-quick-add"
      aria-label={t('Add anchor')} aria-keyshortcuts="Shift+B"
      title={anchorsNative ? undefined : t('Add anchor') + ' (Shift+B)'} onClick={addBookmark}>
      <Icon name="plus" size={17}/>
      <span className="rail-tip" popover="manual" aria-hidden="true"><span className="rail-tip-title">{t('Add anchor')}<kbd>Shift+B</kbd></span></span>
    </button>
  </div>;
  const evidenceShown = evidenceOpen ? evidence.filter(mark => evidenceOpen.includes(mark.id)) : [];

  return <div ref={rootRef} className="html-reading"
    onMouseDown={event => { if (event.button === 3 || event.button === 4) event.preventDefault(); }}
    onMouseUp={event => {
      if (event.button === 3 || event.button === 4) {
        event.preventDefault();
        travel(event.button === 3 ? 'back' : 'forward');
      }
    }}>
    <div className="pdf-toolbar manuscript-lead" role="toolbar" aria-label={t('HTML reading controls')}>
      {lead}
      {/* Contents appear with the document's headings; a paper without any has none to offer. */}
      {outline.length > 0 && <PdfContents outline={outline} section={outline.findIndex(item => item.dest === section)} showPage={false}
        onSelect={item => goElement(frame.current?.contentDocument?.querySelectorAll('h1,h2,h3,h4')[item.dest as number], 'start')}/>}
      <PdfHistoryControls canBack={navStack.current.back.length > 0} canForward={navStack.current.forward.length > 0}
        backLabel={t('Go back')} forwardLabel={t('Go forward')} label={t('Navigate')}
        onBack={() => travel('back')} onForward={() => travel('forward')}/>
      <div className="pdf-toolbar-spacer"/>
      {/* With the tool rail, find and text size sit in it, as find and crop do on the PDF. */}
      {!onAnnotate && <>{findButton('icon-button')}{viewMenu('icon-button')}</>}
      {onOpenChanges && cards.length > 0 && <button type="button" className="pdf-suggestion-trigger html-reading-changes html-reading-panel-trigger" aria-label={t('Changes')} title={t('Changes')}
        aria-pressed={showCards} onClick={() => { if (showCards) { setShowCards(false); return; } void refreshCards(); setShowCards(true); }}>
        <Icon name="diff" size={15}/><span>{cards.length}</span>
      </button>}
      {suggestions.length > 0 && <button type="button" className="pdf-suggestion-trigger" aria-label={t('AI suggestions')} title={t('AI suggestions')}
        aria-pressed={Boolean(suggestion)} disabled={sheetLocked}
        onClick={() => {
          if (suggestion) { closeSuggestion(); return; }
          const note = suggestions.find(item => item.id === active) || suggestions[0]!;
          setSuggestionId(note.id); onSelectNote?.(note); locateNote(note);
        }}>
        <Icon name="spark" size={15}/><span>{suggestions.length}</span></button>}
      {tools}
    </div>
    {findOpen && <PdfFind inputRef={findInput} query={query} label={t('Search')} placeholder={t('Search')}
      matches={{ current: matches.length ? matchIndex + 1 : 0, total: matches.length }}
      notFound={query.trim().length >= 1 && !matches.length}
      onQuery={runFind} onNext={stepFind} onClose={closeFind}/>}
    {lockedStamp && <div className="stamp-lock html-reading-lock" role="status"><Icon name="toolMagic" size={14}/><span>{t('Magic pen: {name}', { name: lockedStamp.label })}</span><button type="button" onClick={() => setLocked(null)} title={t('Unlock (Esc)')} aria-label={t('Unlock quick note')}><Icon name="close" size={12}/></button></div>}
    {markError && <div className="pdf-suggestion-undo html-reading-toast" role="alert">{markError}<button type="button" onClick={() => setMarkError('')}>{t('Close')}</button></div>}
    {jumpNotice && <div className="pdf-suggestion-undo html-reading-toast" role="status">{jumpNotice}<button type="button" onClick={() => setJumpNotice('')}>{t('Close')}</button></div>}
    {dismissed && <div className="pdf-suggestion-undo html-reading-toast" role="status">{dismissed.aiReview ? t('Suggestion ignored.') : t('Note deleted.')}<button type="button" disabled={sheetLocked} onClick={() => { const note = dismissed; void noteActions?.restore(note).then(() => setDismissed(null)).catch(error => setMarkError(error instanceof Error ? error.message : String(error))); }}>{t('Undo')}</button><button type="button" onClick={() => setDismissed(null)}>{t('Close')}</button></div>}
    {banner && <div className="manuscript-note html-reading-banner" role="status">
      <span>{banner}</span>
    </div>}
    {contentLost ? <div className="review-placeholder">
          <div className="placeholder-icon"><Icon name="alert" size={22}/></div>
          <h2>{t('Could not prepare the document')}</h2>
          <p role="alert">{t('Check your connection and try again.')}</p>
          <div className="html-reading-actions">
            <button type="button" className="button" onClick={() => setContentFailed('')}>{t('Try again')}</button>
            <button type="button" className="button" onClick={onBackToPdf}>{t('Back to PDF')}</button>
          </div>
        </div>
      : shownKey && !blocked ? <div className="pdf-body html-reading-body">
        {onAnnotate && <PdfToolRail controller={railRef} tool={spaceHand ? 'hand' : tool} onTool={pickToolKey} group={group} onGroup={onGroupChange}
          disabled={markingDisabled} editing={Boolean(draft)} stamps={stamps} locked={locked} onLock={lockSlot}
          history={history} sourceTool={Boolean(onSource)}
          anchors={anchorsRail} readingTools={findButton('rail-tool')} endTools={viewMenu('rail-tool')}/>}
        <iframe key={contentRound} ref={frame} className="html-reading-frame" title={t('HTML reading view')}
        sandbox="allow-same-origin"
        src={`/api/projects/${encodeURIComponent(projectId)}/manuscript/html/content?key=${encodeURIComponent(shownKey)}`}
        onLoad={onFrameLoad}/>
      </div>
      : blocked ? <div className="review-placeholder">
          <div className="placeholder-icon"><Icon name="alert" size={22}/></div>
          <h2>{blockedTitle}</h2>
          {(state?.error || loadError) && <p role="alert">{state?.error ? errorText(state.error) : loadError}</p>}
          <div className="html-reading-actions">
            {status !== 'unsupported' && <button type="button" className="button" onClick={() => { retryRequested.current = true; setLoadError(''); setState(null); setRetry(value => value + 1); }}>{t('Try building again')}</button>}
            <button type="button" className="button" onClick={onBackToPdf}>{t('Back to PDF')}</button>
          </div>
        </div>
      : <div className="review-placeholder">
          <div className="placeholder-icon"><span className="spinner large"/></div>
          <h2 role="status">{t('Preparing the HTML reading view…')}</h2>
        </div>}
    {offer && offerAt && !draft && <button type="button" className={'add-note html-reading-add' + (coarse ? ' touch' : '')} style={offerAt}
      onPointerDown={event => event.preventDefault()} onMouseDown={event => event.preventDefault()}
      onClick={() => {
        const target = offer;
        clearFrameSelection();
        mark({ anchor: target.anchor, quote: target.quote, element: target.element, ...(target.elements ? { elements: target.elements } : {}), ...(target.textSpan ? { textSpan: target.textSpan } : {}) },
          markingTool(tool) ? tool : 'note', target);
      }}>
      {tool === 'delete' ? <><Icon name="trash" size={14}/>{t('Delete')}</> : <><Icon name="pencil" size={14}/><GroupAction group={group}/></>}</button>}
    {draft && <section ref={cardEl} className={'pdf-note-card pdf-personal-note html-note-card' + (draftNotes.length ? '' : ' pdf-note-compose')}
      role="dialog" aria-modal={false} aria-label={t('Annotate')} tabIndex={-1}>
      {draftNotes.length > 0 && <ul className="html-reading-existing">{draftNotes.map(note =>
        <li key={note.id} className={note.id === active ? 'active' : undefined} style={groupStyle(note.group)}>
          {draftNotes.length > 1 && <span className="note-tag" data-group={note.group ? canonicalGroup(note.group) : undefined} data-kind={note.kind}
            data-stamp={note.stamp ? true : undefined} aria-hidden="true">{noteNumber(note)}</span>}
          <div className="html-note-row">
            <div className="pdf-suggestion-body">{noteBody(note)}</div>
            {noteMatchHint(note) && <small className="html-reading-note-match">{noteMatchHint(note)}</small>}
            {/* One note keeps the card's own actions on its row, as the PDF card has a single row. */}
            {noteTools(note, draftNotes.length === 1 && !composing ? cardActions : undefined)}
          </div>
        </li>)}</ul>}
      {composing ? <div className="pdf-note-content html-note-compose">
        <HtmlNoteInput key={draft.opened ?? 'notes'} value={comment} focus={Boolean(draft.opened) || composer} disabled={sheetLocked || saving || Boolean(busyNote)} pendingRef={typelessPending}
          onChange={setComment} onEnter={() => void settleSheet('quote')} onEscape={() => void settleSheet('close')}/>
        <div className="pdf-note-compose-tools html-reading-sheet-actions">
          {viewInPdf}
          {/* Escape or a click elsewhere keeps what was typed; this discards it. */}
          {(comment.trim() || editingNote) && <button type="button" className="icon-button" aria-label={t('Cancel')} title={t('Cancel')} disabled={saving}
            onClick={closeDraft}><Icon name="close" size={14}/></button>}
          <button type="button" className="note-send" aria-label={saving ? t('Saving…') : t('Save')} title={saving ? t('Saving…') : t('Save')}
            disabled={!comment.trim() || saving || sheetLocked} onClick={() => void settleSheet('quote')}>
            {saving ? <span className="spinner light"/> : <Icon name="arrowRight" size={15}/>}</button>
        </div>
      </div> : draftNotes.length !== 1 && <div className="pdf-note-tools html-reading-sheet-actions">{cardActions}</div>}
      {saveError && <p className="inline-error" role="alert">{saveError}</p>}
    </section>}
    {suggestion && <section ref={cardEl} className="pdf-note-card pdf-suggestion html-note-card" role="dialog" aria-modal={false} aria-label={t('AI suggestions')} tabIndex={-1}>
      <div className="pdf-note-content">
        <div className="pdf-suggestion-body">{noteBody(suggestion)}</div>
        <button type="button" className="icon-button pdf-note-close" aria-label={t('Close suggestion')} title={t('Close suggestion')}
          onClick={closeSuggestion}><Icon name="close" size={14}/></button>
      </div>
      {noteMatchHint(suggestion) && <p className="html-reading-note-match" role="status">{noteMatchHint(suggestion)}</p>}
      {saveError && <p className="inline-error" role="alert">{saveError}</p>}
      {noteTools(suggestion, <>
        {suggestion.aiReview && <span className="pdf-note-origin" title={t('AI suggestion')}>{AGENT_NAMES[suggestion.aiReview.agent]}</span>}
        {suggestions.length > 1 && <div className="pdf-suggestion-navigation">
          <button type="button" className="icon-button" aria-label={t('Previous suggestion')} title={t('Previous suggestion (\u2190)')}
            aria-keyshortcuts="ArrowLeft" disabled={sheetLocked || suggestionIndex <= 0} onClick={() => stepSuggestion(-1)}><Icon name="chevronLeft" size={14}/></button>
          <span aria-label={t('{current} of {total}', { current: suggestionIndex + 1, total: suggestions.length })}>{suggestionIndex + 1}/{suggestions.length}</span>
          <button type="button" className="icon-button" aria-label={t('Next suggestion')} title={t('Next suggestion (\u2192)')}
            aria-keyshortcuts="ArrowRight" disabled={sheetLocked || suggestionIndex >= suggestions.length - 1} onClick={() => stepSuggestion(1)}><Icon name="chevronRight" size={14}/></button>
        </div>}
      </>)}
    </section>}
    {showCards && <section className="html-reading-panel html-reading-cards" style={panelAt} role="dialog" aria-modal={false} aria-label={t('Uncommitted changes')}>
      <div className="html-reading-cards-head">
        <strong>{t('Uncommitted changes')}</strong>
        <button type="button" className="icon-button" aria-label={t('Close')} title={t('Close')} onClick={() => setShowCards(false)}><Icon name="close" size={14}/></button>
      </div>
      <div className="html-reading-card-list">
        {cards.map((card, index) => <article key={index} className="html-reading-card" role="button" tabIndex={0}
          onClick={() => { const element = elementForSource(card.file, card.lines, true); if (element) { setShowCards(false); goElement(element); flash(element); } else setJumpNotice(`${t('Source unavailable')}: ${card.file}:${card.lines[0]}`); }}
          onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); event.currentTarget.click(); } }}>
          <header>{card.file}:{card.lines[0]}{card.lines[1] > card.lines[0] ? `-${card.lines[1]}` : ''}</header>
          {card.before && <div className="html-reading-card-side before"><span>{t('Before')}</span><p>{card.before}</p></div>}
          {card.after && <div className="html-reading-card-side after"><span>{t('After')}</span><p>{card.after}</p></div>}
        </article>)}
      </div>
      <div className="html-reading-panel-actions">
        <button type="button" className="button compact"
          onClick={() => { setShowCards(false); onOpenChanges?.(); }}>{t('Review in Changes')}</button>
      </div>
    </section>}
    {peek && <div className="html-reading-peek" role="tooltip"
      style={{ left: Math.min(Math.max(peek.x, 8), Math.max(8, window.innerWidth - 428)),
        ...(peek.above ? { bottom: Math.max(8, window.innerHeight - peek.y + 28) } : { top: peek.y + 6 }) }}
      onPointerEnter={() => clearTimeout(peekLeave.current)}
      onPointerLeave={() => setPeek(null)}>
      <div className="html-reading-peek-title">{peek.title}</div>
      {peek.body && <p>{peek.body}</p>}
    </div>}
    {evidenceOpen && evidenceShown.length > 0 && <>
      <section className="html-reading-panel html-reading-evidence" style={panelAt} role="dialog" aria-modal={false}
        aria-label={t('Citation check: {verdicts}', { verdicts: evidenceShown.flatMap(mark => mark.suggestion
          ? [`${mark.suggestion.key} ${verdictName('suggested')}`]
          : mark.findings.map(finding => `${finding.key} ${verdictName(finding.verdict)}`)).join(', ') })}
        onKeyDown={event => { if (event.key === 'Escape') setEvidenceOpen(null); }}>
        <div className="html-reading-cards-head">
          <strong>{t('Citation check: {verdicts}', { verdicts: evidenceShown.flatMap(mark => mark.suggestion ? [mark.suggestion.key] : mark.findings.map(finding => finding.key)).join(', ') })}</strong>
          <button type="button" className="icon-button" aria-label={t('Close')} onClick={() => setEvidenceOpen(null)}><Icon name="close" size={16}/></button>
        </div>
        <ol className="evidence-list">{evidenceShown.map(mark => <li key={mark.id}>
          <p className="evidence-sentence-text"><CitedSentence text={mark.sentence}/></p>
          {mark.suggestion ? <div className="evidence-row" data-verdict="suggested">
              <p className="evidence-row-head"><VerdictLabel verdict="suggested"/>
                <span className="evidence-work">{mark.suggestion.title || mark.suggestion.key}</span></p>
              {mark.suggestion.note && <p className="evidence-note">{mark.suggestion.note}</p>}
              {mark.suggestion.evidence.map((item, index) => <button key={index} type="button" className="evidence-quote"
                onClick={() => { setEvidenceOpen(null); evidenceActions?.open?.({ entry: mark.suggestion!.entry, hash: mark.suggestion!.pdf, key: mark.suggestion!.key }, item); }}>
                <q>{item.quote}</q><span>{t('p. {page}', { page: item.page })}</span></button>)}
              <div className="evidence-actions">
                {evidenceActions?.cite && <button type="button" className="button secondary compact"
                  onClick={() => { setEvidenceOpen(null); evidenceActions.cite!(mark.suggestion!); }}>{t('Ask an agent to cite it')}</button>}
                {evidenceActions?.dismiss && <button type="button" className="button ghost compact"
                  onClick={() => { setEvidenceOpen(null); evidenceActions.dismiss!(mark.suggestion!); }}>{t('Dismiss')}</button>}
              </div>
            </div>
            : [...mark.findings].sort((a, b) => ['unsupported', 'partial', 'unclear', 'suggested', 'supported'].indexOf(a.verdict) - ['unsupported', 'partial', 'unclear', 'suggested', 'supported'].indexOf(b.verdict)).map(finding =>
              <div key={finding.key} className="evidence-row" data-verdict={finding.verdict}>
                <p className="evidence-row-head"><VerdictLabel verdict={finding.verdict}/>
                  <span className="evidence-work">{finding.title || finding.key}</span></p>
                {finding.note && <p className="evidence-note">{finding.note}</p>}
                {finding.evidence.map((item, index) => <button key={index} type="button" className="evidence-quote"
                  onClick={() => { setEvidenceOpen(null); evidenceActions?.open?.(finding, item); }}>
                  <q>{item.quote}</q><span>{t('p. {page}', { page: item.page })}</span></button>)}
              </div>)}
        </li>)}</ol>
      </section>
    </>}
    {wheel && <StampWheel x={wheel.x} y={wheel.y} stamps={stamps}
      onPick={stamp => { const target = wheel.draft; setWheel(null); if (!sheetLocked) void saveNote(target, stamp.instruction, { stamp: stamp.label }); }}
      onFree={() => { const target = wheel.draft; setWheel(null); openDraft(target); }}
      onClose={() => setWheel(null)}/>}
    {zoom && <div className="html-reading-zoom" role="dialog" aria-modal="true" aria-label={t('Enlarged image')} onClick={() => setZoom(null)}>
      <img src={zoom.src} alt={zoom.alt}/>
      <button type="button" className="icon-button html-reading-zoom-close" aria-label={t('Close')} title={t('Close')} onClick={() => setZoom(null)}><Icon name="close" size={18}/></button>
    </div>}
  </div>;
});


// A textarea that is one line until its text needs more, like the PDF card's.
const GrowingTextarea = forwardRef<HTMLTextAreaElement, React.TextareaHTMLAttributes<HTMLTextAreaElement>>(function GrowingTextarea(props, ref) {
  const own = useRef<HTMLTextAreaElement>(null);
  useImperativeHandle(ref, () => own.current!);
  useLayoutEffect(() => {
    const element = own.current;
    if (element) { element.style.height = '0'; element.style.height = `${element.scrollHeight}px`; }
  }, [props.value]);
  return <textarea ref={own} rows={1} {...props}/>;
});

// The new-note editor, remounted per draft so Typeless dictation starts the
// same way it does for a fresh PDF compose card. Enter saves and includes
// the note in the task (Shift+Enter, or Enter on a touch keyboard, adds a
// line); Escape saves and closes, discarding empty text. It takes the
// keyboard only for a note being written, not when a card just lists notes.
function HtmlNoteInput({ value, disabled, focus, pendingRef, onChange, onEnter, onEscape }: {
  value: string; disabled: boolean; focus: boolean;
  pendingRef: { current: { current: boolean } | null };
  onChange: (value: string) => void; onEnter: () => void; onEscape: () => void;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  const typeless = useTypelessNote(input, !disabled);
  useEffect(() => {
    pendingRef.current = typeless.pending;
    return () => { if (pendingRef.current === typeless.pending) pendingRef.current = null; };
  }, [pendingRef, typeless.pending]);
  return <>
    <div className="pdf-suggestion-body">
      <GrowingTextarea ref={input} id={typeless.inputId} className="pdf-note-input html-reading-input" autoFocus={focus} value={value}
        readOnly={disabled} placeholder={t('Add a comment…')} aria-label={t('Add a comment…')}
        onChange={event => onChange(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Escape') { event.preventDefault(); if (!typeless.pending.current) onEscape(); }
          else if (sendsMessage(event.nativeEvent, window.matchMedia('(pointer: coarse)').matches)) {
            event.preventDefault();
            if (!typeless.pending.current && !typeless.sending) onEnter();
          }
        }}/>
      {typeless.hint}
    </div>
    {typeless.button}
  </>;
}
