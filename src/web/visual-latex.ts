import katex from 'katex';
import { figureProperties, tableRegion } from './visual-objects.ts';
import { buildFigureModel } from './lasuit/figureEditor.ts';
import { findIncludegraphics, parseOptionSegments } from './lasuit/includegraphics.ts';

// A small visual document model for the rendered LaTeX editor. Blocks keep
// their file and source range so a visual edit can be written back without
// touching the rest of the file. Inline formatting is represented by the
// HTML fragments the editor renders; the DOM serializer turns them back into
// LaTeX commands.

export interface VisualCellBorders {
  top?: boolean;
  bottom?: boolean;
  left?: boolean;
  right?: boolean;
}
export interface VisualTableCell {
  latex: string;
  colspan: number;
  rowspan: number;
  align?: 'left' | 'center' | 'right';
  valign?: 'top' | 'middle' | 'bottom';
  bg?: string;
  color?: string;
  sourceColor?: string;
  font?: string;
  size?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  /** Per-cell border overrides; undefined inherits the table border. */
  borders?: VisualCellBorders;
}
export interface VisualTableRow { cells: VisualTableCell[]; height?: string; spacing?: string; }
export interface VisualTable {
  paged?: 'longtable' | 'supertabular';
  layout?: string;
  env: 'tabular' | 'tabular*' | 'tabularx' | 'longtable';
  width?: string;
  height?: string;
  outer?: 'table' | 'table*' | 'center' | 'bare';
  placement?: string;
  fontSize?: string;
  colSpec: string;
  columns: { align: 'l' | 'c' | 'r'; width?: string }[];
  rows: VisualTableRow[];
  caption?: string;
  label?: string;
  centering?: boolean;
  alignment?: TableAlignment;
  booktabs?: boolean;
  span?: boolean;
  fit?: 'linewidth' | 'column' | 'percent' | 'auto';
  scale?: string;
  equal?: boolean;
  borders?: {
    top?: boolean; bottom?: boolean; left?: boolean; right?: boolean; innerH?: boolean; innerV?: boolean;
    style?: string; width?: string; color?: string;
  };
}
export interface VisualStatement {
  env: string;
  /** Exact opening command and following whitespace. */
  open: string;
  /** Exact preceding whitespace and closing command. */
  close: string;
  /** Editable inline body without the environment wrapper. */
  body: string;
}
export interface VisualFigure {
  env: 'figure' | 'figure*';
  path: string;
  width?: string;
  height?: string;
  lock?: boolean;
  align?: 'left' | 'center' | 'right';
  caption?: string;
  label?: string;
  marginTop?: string;
  marginBottom?: string;
  span?: boolean;
  extraOptions?: string[];
}
export interface VisualFigurePreview {
  /** 0-based source lines (end exclusive) whose compiled area is the figure. */
  startLine: number;
  endLine: number;
  env: string;
  width?: string;
  height?: string;
  lock?: boolean;
  align?: 'left' | 'center' | 'right';
  caption?: string;
  label?: string;
  span?: boolean;
  marginTop?: string;
  marginBottom?: string;
}
export type VisualBlockKind = 'paragraph' | 'heading' | 'math' | 'figure' | 'figure-preview' | 'table' | 'list' | 'statement' | 'raw' | 'comment';
export interface VisualBlock {
  id: string;
  file: string;
  start: number;
  end: number;
  kind: VisualBlockKind;
  latex: string;
  command?: string;
  trailing?: string;
  table?: VisualTable;
  figure?: VisualFigure;
  preview?: VisualFigurePreview;
  statement?: VisualStatement;
  listKind?: 'itemize' | 'enumerate';
}
export interface VisualFileState {
  text: string;
  revision: string;
  filesBlocks: { id: string; start: number; end: number }[];
  prefix: string;
  gaps: string[];
  suffix: string;
}
export interface ParsedVisualDocument {
  main: string;
  files: Record<string, VisualFileState>;
  blocks: VisualBlock[];
  twoColumn: boolean;
}
export interface SourceText { text: string; revision: string; }

const attr = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const escapeHtml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unescapeHtml = (value: string) => value.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

function stripCommentLines(text: string) {
  return text;
}

function readBraced(text: string, open: number): { content: string; end: number } | null {
  if (text[open] !== '{') return null;
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') { i++; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return { content: text.slice(open + 1, i), end: i + 1 }; }
  }
  return null;
}
function readOptional(text: string, open: number): { content: string; end: number } | null {
  if (text[open] !== '[') return null;
  let depth = 0;
  for (let i = open + 1; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') { i++; continue; }
    if (c === '[') depth++;
    else if (c === ']') { if (depth === 0) return { content: text.slice(open + 1, i), end: i + 1 }; depth--; }
  }
  return null;
}
function readCommandArgs(text: string, start: number, optional: number, required: number) {
  let at = start, opts: string[] = [], args: string[] = [];
  for (let i = 0; i < optional; i++) {
    while (/\s/.test(text[at] || '')) at++;
    const opt = readOptional(text, at);
    if (opt) { opts.push(opt.content); at = opt.end; }
  }
  for (let i = 0; i < required; i++) {
    while (/\s/.test(text[at] || '')) at++;
    const arg = readBraced(text, at);
    if (!arg) break;
    args.push(arg.content); at = arg.end;
  }
  return { opts, args, end: at };
}

const namedColors: Record<string, string> = {
  black: '#000000', white: '#ffffff', red: '#ff0000', green: '#00ff00', blue: '#0000ff', cyan: '#00ffff', magenta: '#ff00ff', yellow: '#ffff00',
  gray: '#808080', grey: '#808080', darkgray: '#a9a9a9', lightgray: '#d3d3d3', orange: '#ffa500', purple: '#800080', brown: '#a52a2a', pink: '#ffc0cb', olive: '#808000', teal: '#008080', navy: '#000080', maroon: '#800000', lime: '#00ff00', violet: '#ee82ee',
};
function hexToColor(hex: string) { return /^#?[0-9a-f]{6}$/i.test(hex) ? '#' + hex.replace('#', '').toUpperCase() : hex; }
function colorCss(spec: string, model?: string) {
  const clean = spec.trim();
  if (/^#[0-9a-f]{3,8}$/i.test(clean)) return clean;
  if (/^[0-9a-f]{6}$/i.test(clean) && model?.toLowerCase() === 'html') return '#' + clean;
  if (namedColors[clean.toLowerCase()]) return namedColors[clean.toLowerCase()];
  const rgb = clean.split(',').map(part => Number(part.trim()));
  if (rgb.length >= 3 && rgb.every(Number.isFinite)) {
    const values = rgb.slice(0, 3).map(v => model === 'RGB' ? Math.round(v) : model === 'rgb' || v <= 1 ? Math.round(v * 255) : Math.round(v));
    return `rgb(${values.join(',')})`;
  }
  return clean;
}
// Keep the TeX colour definition alongside its screen approximation. In
// particular a named colour or an xcolor blend cannot be recovered from CSS.
function sourceColor(spec: string, model?: string) {
  if (model === 'HTML' && /^[\da-f]{6}$/i.test(spec)) return undefined;
  return (model ? `[${model}]` : '') + `{${spec}}`;
}
function colorAttributes(css: string, source?: string) {
  return `data-color="${attr(css)}"` + (source ? ` data-source-color="${attr(source)}"` : '');
}
function textColor(content: string, css: string, source?: string) {
  return `\\textcolor${source || `[HTML]{${colorToHex(css)}}`}{${content}}`;
}
function colorToHex(value: string) {
  if (/^#[0-9a-f]{6}$/i.test(value)) return value.slice(1).toUpperCase();
  const rgb = /^rgba?\(([^)]+)\)$/i.exec(value);
  if (rgb) {
    const parts = rgb[1].split(',').slice(0, 3).map(part => Math.max(0, Math.min(255, Math.round(Number(part)))));
    if (parts.every(Number.isFinite)) return parts.map(part => part.toString(16).padStart(2, '0')).join('').toUpperCase();
  }
  const named = namedColors[value.toLowerCase()];
  return named ? named.slice(1).toUpperCase() : '000000';
}

function mathHtml(latex: string, display = false) {
  let clean = latex.replace(/\\label\s*\{[^}]*\}/g, '').replace(/\\(?:nonumber|notag)\b/g, '');
  if (display && /(^|[^\\])&/.test(clean) && !/\\begin\{/.test(clean)) clean = `\\begin{aligned}${clean}\\end{aligned}`;
  try { return katex.renderToString(clean, { throwOnError: false, displayMode: display, strict: 'ignore' }); }
  catch { return '<span class="ve-math-unavailable"></span>'; }
}
const rawSpan = (latex: string, label?: string, className = 've-raw-inline') =>
  `<span class="${className}" data-latex="${attr(latex)}" contenteditable="false" title="${attr(latex)}">${escapeHtml(label ?? latex)}</span>`;
// Commands whose printed form is readable text, without showing LaTeX markup.
const SYMBOL_COMMANDS: Record<string, string> = {
  LaTeX: 'LaTeX', TeX: 'TeX', LaTeXe: 'LaTeX2e', ldots: '…', dots: '…', textellipsis: '…',
  textemdash: '—', textendash: '–', textquotedblleft: '“', textquotedblright: '”', textquoteleft: '‘', textquoteright: '’',
  textbackslash: '\\', textasciitilde: '~', textasciicircum: '^', copyright: '©', registered: '®', trademark: '™',
  S: '§', P: '¶', pounds: '£', euro: '€', dag: '†', ddag: '‡', times: '×', div: '÷', pm: '±', mp: '∓', cdot: '·',
  quad: '\u2003', qquad: '\u2003\u2003',
};
const commandSpan = (latex: string, label: string, className = 've-command-inline') =>
  `<span class="${className}" data-latex="${attr(latex)}" contenteditable="false">${label}</span>`;
const mathSpan = (latex: string) => `<span class="ve-math-inline" data-latex="${attr(latex)}" contenteditable="false">${mathHtml(latex)}</span>`;
const styledSpan = (tag: string, style: string, content: string, attrs = '') => `<${tag}${attrs ? ' ' + attrs : ''}${style ? ` style="${attr(style)}"` : ''}>${content}</${tag}>`;

const SIZE_NAMES: Record<string, string> = {
  tiny: '5pt', scriptsize: '7pt', footnotesize: '8pt', small: '9pt', normalsize: '10pt', large: '12pt', Large: '14.4pt', LARGE: '17.28pt', huge: '20.74pt', Huge: '24.88pt',
};
function fontCss(kind: string) {
  switch (kind) {
    case 'sf': return 'font-family:var(--ve-sans,Segoe UI,Arial,sans-serif)';
    case 'tt': return 'font-family:var(--ve-mono,Consolas,monospace)';
    case 'rm': return 'font-family:var(--ve-serif,Georgia,"Times New Roman",serif)';
    default: return '';
  }
}
function fontCommand(kind: string) {
  return kind === 'sf' ? '\\textsf' : kind === 'tt' ? '\\texttt' : kind === 'normal' ? '\\textnormal' : '\\textrm';
}
function fontSizeWrap(size: string, content: string) {
  const value = /^\d+(?:\.\d+)?$/.test(size) ? `${size}pt` : size;
  const number = parseFloat(value) || 10;
  const skip = `${Math.round(number * 1.2 * 100) / 100}pt`;
  return `{\\fontsize{${value}}{${skip}}\\selectfont ${content}}`;
}

// Inline LaTeX -> HTML for the editable page.
export function inlineToHtml(latex: string): string {
  let i = 0, out = '';
  const parse = (stop?: string): string => {
    let buf = '';
    while (i < latex.length) {
      if (stop && latex.startsWith(stop, i)) break;
      const c = latex[i];
      if (c === '%') {
        const end = latex.indexOf('\n', i), raw = latex.slice(i, end < 0 ? latex.length : end);
        buf += rawSpan(raw, '%', 've-comment-inline'); i = end < 0 ? latex.length : end; continue;
      }
      if (c === '$') {
        const display = latex[i + 1] === '$';
        const close = display ? '$$' : '$';
        const end = findClosing(latex, i + close.length, close);
        if (end >= 0) {
          const body = latex.slice(i + close.length, end);
          if (display) buf += `<span class="ve-math-inline ve-math-display-inline" data-latex="${attr(body)}" contenteditable="false">${mathHtml(body, true)}</span>`;
          else buf += mathSpan(body);
          i = end + close.length; continue;
        }
      }
      if (c === '\\') {
        if (latex.startsWith('\\(', i)) {
          const end = findClosing(latex, i + 2, '\\)');
          if (end >= 0) { const body = latex.slice(i + 2, end); buf += mathSpan(body); i = end + 2; continue; }
        }
        if (latex.startsWith('\\[', i)) {
          const end = findClosing(latex, i + 2, '\\]');
          if (end >= 0) { const body = latex.slice(i + 2, end); buf += `<span class="ve-math-inline ve-math-display-inline" data-latex="${attr(body)}" contenteditable="false">${mathHtml(body, true)}</span>`; i = end + 2; continue; }
        }
        if (latex[i + 1] === '\\') {
          buf = buf.replace(/[ \t]+$/, '');
          i += 2;
          while (latex[i] === ' ' || latex[i] === '\t') i++;
          buf += '<br>'; continue;
        }
        if (i + 1 >= latex.length) { i++; continue; }
        const next = latex[i + 1];
        if ('&%$#_{}'.includes(next)) { buf += escapeHtml(next); i += 2; continue; }
        if (next === ' ') { buf += ' '; i += 2; continue; }
        if (next === ',' || next === ';' || next === ':' || next === '!') { buf += next === '!' ? '' : ' '; i += 2; continue; }
        if (next === '-' ) { buf += '-'; i += 2; continue; }
        const match = /^\\([A-Za-z@]+\*?)/.exec(latex.slice(i));
        if (!match) { i += 2; continue; }
        const command = match[1], after = i + match[0].length;
        if (Object.hasOwn(SYMBOL_COMMANDS, command)) {
          let end = after;
          const brace = readBraced(latex, skipWs(latex, after));
          if (brace && brace.content === '') end = brace.end;
          buf += commandSpan(latex.slice(i, end), escapeHtml(SYMBOL_COMMANDS[command]));
          i = end; continue;
        }
        const simple: Record<string, [string, string]> = {
          textbf: ['strong', ''], textit: ['em', ''], papilotit: ['em', ''], emph: ['em', ''], textsl: ['em', 'font-style:italic'], textup: ['span', 'font-style:normal'],
          underline: ['u', ''], uline: ['u', ''],
          textsf: ['span', ''], texttt: ['span', ''], textrm: ['span', ''], textnormal: ['span', ''], mbox: ['span', ''],
          textsc: ['span', 'font-variant:small-caps'], textmd: ['span', 'font-weight:normal'],
          textsuperscript: ['sup', ''], textsubscript: ['sub', ''],
        };
        if (Object.hasOwn(simple, command)) {
          const { end } = readCommandArgs(latex, after, 0, 0);
          const arg = readBraced(latex, skipWs(latex, after));
          if (arg) {
            const [tag, style] = simple[command];
            let inner = inlineToHtml(arg.content);
            let attrs = command === 'underline' || command === 'uline' ? ' data-source-underline' : '';
            if (tag === 'em') attrs = ' data-source-italic';
            if (command === 'textsf') { attrs = ' data-font="sf"'; inner = styledSpan('span', fontCss('sf'), inner) && inner; }
            if (command === 'texttt') attrs = ' data-font="tt"';
            if (command === 'textrm') attrs = ' data-font="rm"';
            if (command === 'textnormal') attrs = ' data-font="normal"';
            const css = command === 'textsf' || command === 'texttt' || command === 'textrm' ? fontCss(command === 'textsf' ? 'sf' : command === 'texttt' ? 'tt' : 'rm') : style;
            buf += `<${tag}${attrs}${css ? ` style="${attr(css)}"` : ''}>${inner}</${tag}>`;
            i = arg.end; continue;
          }
        }
        if (command === 'papilotulhl') {
          const parsed = readCommandArgs(latex, after, 0, 2);
          if (parsed.args.length === 2 && /^[0-9A-Fa-f]{6}$/.test(parsed.args[0])) {
            const css = `#${parsed.args[0]}`;
            buf += `<span data-bg="${css}" style="background-color:${css}"><u data-source-underline>${inlineToHtml(parsed.args[1])}</u></span>`;
            i = parsed.end; continue;
          }
        }
        if (command === 'textcolor' || command === 'colorbox') {
          const parsed = readCommandArgs(latex, after, 1, command === 'colorbox' ? 2 : 2);
          if (parsed.args.length >= 2) {
            const css = colorCss(parsed.args[0], parsed.opts[0]);
            const content = inlineToHtml(parsed.args[1]);
            if (command === 'textcolor') buf += `<span ${colorAttributes(css, sourceColor(parsed.args[0], parsed.opts[0]))} style="color:${attr(css)}">${content}</span>`;
            else buf += `<span data-bg="${attr(css)}" style="background-color:${attr(css)};border-radius:2px">${content}</span>`;
            i = parsed.end; continue;
          }
        }
        if (command === 'href') {
          const parsed = readCommandArgs(latex, after, 0, 2);
          if (parsed.args.length === 2) { buf += `<a href="${attr(parsed.args[0])}" data-href="${attr(parsed.args[0])}">${inlineToHtml(parsed.args[1])}</a>`; i = parsed.end; continue; }
        }
        if (command === 'url') {
          const parsed = readCommandArgs(latex, after, 0, 1);
          if (parsed.args.length) { buf += `<a href="${attr(parsed.args[0])}">${escapeHtml(parsed.args[0])}</a>`; i = parsed.end; continue; }
        }
        if (command === 'footnote') {
          const parsed = readCommandArgs(latex, after, 0, 1);
          if (parsed.args.length) {
            const full = latex.slice(i, parsed.end);
            buf += `<sup class="ve-command-inline ve-footnote-inline" data-latex="${attr(full)}" contenteditable="false">${inlineToHtml(parsed.args[0])}</sup>`;
            i = parsed.end; continue;
          }
        }
        if (['cite', 'citep', 'citet', 'citealp', 'citeauthor', 'citeyear', 'ref', 'eqref', 'autoref', 'pageref', 'cref', 'Cref', 'label', 'includegraphics'].includes(command)) {
          const parsed = readCommandArgs(latex, after, 2, 1);
          const full = latex.slice(i, parsed.end);
          const arg = parsed.args[0] ?? '';
          if (command === 'label') { buf += rawSpan(full, '', 've-label-inline'); i = parsed.end; continue; }
          if (command === 'includegraphics') { buf += rawSpan(full, '[image]', 've-ref-inline'); i = parsed.end; continue; }
          const label = command.startsWith('cite') ? `[${arg}]` : arg || '?';
          buf += rawSpan(full, label, 've-ref-inline'); i = parsed.end; continue;
        }
        if (command === 'shortstack') {
          const parsed = readCommandArgs(latex, after, 1, 1);
          if (parsed.args.length) {
            buf += `<span class="ve-shortstack">${inlineToHtml(parsed.args[0])}</span>`;
            i = parsed.end; continue;
          }
        }
        if (command === 'newline' || command === 'linebreak') { buf += '<br>'; i = after; continue; }
        if (/^(tiny|scriptsize|footnotesize|small|normalsize|large|Large|LARGE|huge|Huge)$/.test(command)) {
          const rest = skipWs(latex, after);
          const arg = readBraced(latex, rest);
          if (arg) { buf += `<span data-size="${SIZE_NAMES[command]}" style="font-size:${SIZE_NAMES[command]}">${inlineToHtml(arg.content)}</span>`; i = arg.end; continue; }
        }
        // Unknown commands that take a braced argument show the argument's
        // rendered text (they are not editable LaTeX source in the page);
        // the original markup stays in data-latex for saving.
        {
          const rest = skipWs(latex, after);
          const opt = readOptional(latex, rest);
          const arg = readBraced(latex, skipWs(latex, opt ? opt.end : rest));
          if (arg) {
            buf += commandSpan(latex.slice(i, arg.end), inlineToHtml(arg.content));
            i = arg.end; continue;
          }
          buf += rawSpan(latex.slice(i, opt ? opt.end : after), '', 've-command-inline ve-command-hidden');
          i = opt ? opt.end : after; continue;
        }
      }
      if (c === '{') {
        const arg = readBraced(latex, i);
        if (arg) {
          const inner = arg.content;
          // Breakable text highlight emitted by the visual editor:
          // {\sethlcolor{papilotbgRRGGBB}\hl{...}}
          const hl = /^\s*\\sethlcolor\{papilotbg([0-9A-Fa-f]{6})\}\s*\\hl\s*/.exec(inner);
          const hlBody = hl ? readBraced(inner, hl[0].length) : null;
          if (hl && hlBody && hlBody.end === inner.length) {
            const css = `#${hl[1].toUpperCase()}`;
            buf += `<span data-bg="${attr(css)}" style="background-color:${attr(css)};border-radius:2px">${inlineToHtml(hlBody.content)}</span>`;
            i = arg.end; continue;
          }
          const size = /^\s*\\(tiny|scriptsize|footnotesize|small|normalsize|large|Large|LARGE|huge|Huge)\b\s*([\s\S]*)$/.exec(inner);
          if (size) {
            const value = SIZE_NAMES[size[1]];
            buf += `<span data-size="${value}" style="font-size:${value}">${inlineToHtml(size[2])}</span>`;
          } else {
            const fs = /^\s*\\fontsize\{([^}]+)\}\{[^}]*\}\\selectfont\s*([\s\S]*)$/.exec(inner);
            if (fs) {
              const value = /^\d+(?:\.\d+)?$/.test(fs[1]) ? `${fs[1]}pt` : fs[1];
              buf += `<span data-size="${attr(value)}" style="font-size:${attr(value)}">${inlineToHtml(fs[2])}</span>`;
            } else {
              const color = /^\s*\\color(?:\[([^\]]*)\])?\{([^}]+)\}\s*([\s\S]*)$/.exec(inner);
              if (color) {
                const css = colorCss(color[2], color[1]);
                buf += `<span ${colorAttributes(css, sourceColor(color[2], color[1]))} style="color:${attr(css)}">${inlineToHtml(color[3])}</span>`;
              } else buf += inlineToHtml(inner);
            }
          }
          i = arg.end; continue;
        }
      }
      if (c === '~') { buf += '&nbsp;'; i++; continue; }
      if (c === '-' && latex[i + 1] === '-' && latex[i + 2] === '-') { buf += '—'; i += 3; continue; }
      if (c === '-' && latex[i + 1] === '-') { buf += '–'; i += 2; continue; }
      if (c === '`' && latex[i + 1] === '`') { buf += '“'; i += 2; continue; }
      if (c === "'" && latex[i + 1] === "'") { buf += '”'; i += 2; continue; }
      if (c === '\n') { buf += ' '; i++; continue; }
      buf += escapeHtml(c); i++;
    }
    return buf;
  };
  out = parse();
  return out;
}
function skipWs(text: string, at: number) { while (at < text.length && /\s/.test(text[at])) at++; return at; }
function findClosing(text: string, from: number, stop: string) {
  let at = from;
  while (at < text.length) {
    const index = text.indexOf(stop, at);
    if (index < 0) return -1;
    let backslashes = 0;
    for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) backslashes++;
    if (stop.startsWith('\\') || backslashes % 2 === 0) return index;
    at = index + 1;
  }
  return -1;
}

// Match a visible word by its occurrence within the paragraph or item.
// Control sequences and comments do not contribute words to the PDF.
export function sourceWordOffset(source: string, word: string, before: string) {
  let occurrence = 0;
  for (const match of before.matchAll(/[\p{L}\p{N}]+/gu)) if (match[0] === word) occurrence++;
  for (const match of source.matchAll(/\\[a-zA-Z@]+|\\.|%[^\n]*|([\p{L}\p{N}]+)/gu)) {
    if (match[1] === word && occurrence-- === 0) return match.index;
  }
}

// ---- Inline HTML -> LaTeX ----
function escapeText(text: string) {
  const collapsed = text.replace(/\u200b/g, '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ');
  let out = '';
  for (const ch of collapsed) {
    if (ch === '\\') out += '\\textbackslash{}';
    else if (ch === '{') out += '\\{';
    else if (ch === '}') out += '\\}';
    else if (ch === '$') out += '\\$';
    else if (ch === '&') out += '\\&';
    else if (ch === '#') out += '\\#';
    else if (ch === '%') out += '\\%';
    else if (ch === '_') out += '\\_';
    else if (ch === '~') out += '\\textasciitilde{}';
    else if (ch === '^') out += '\\textasciicircum{}';
    else out += ch;
  }
  return out;
}
interface LatexOptions { underline?: boolean; runBg?: string; highlightBg?: string; skipBg?: boolean; skipColor?: boolean; movingArg?: boolean }
const highlightColorName = (hex: string) => `papilotbg${hex}`;
function highlightWrap(hex: string, content: string) {
  return `{\\sethlcolor{${highlightColorName(hex)}}\\hl{${content}}}`;
}
// Text highlights must be able to break across lines. A \colorbox is an
// unbreakable box, so highlight text with soul's \hl instead and keep colors
// outside it, where soul cannot stumble over \textcolor.
function serializeBackground(el: HTMLElement, hex: string, options: LatexOptions): string {
  let out = '', chunk = '';
  const wrap = (content: string) => options.movingArg ? `\\colorbox[HTML]{${hex}}{${content}}` : highlightWrap(hex, content);
  const flush = () => {
    if (!chunk) return;
    if (chunk.trim()) out += wrap(chunk); else out += chunk;
    chunk = '';
  };
  for (const child of Array.from(el.childNodes)) {
    const childEl = child.nodeType === Node.ELEMENT_NODE ? child as HTMLElement : null;
    if (childEl && childEl.dataset.color && !childEl.dataset.bg) {
      flush();
      const inner = serializeBackground(childEl, hex, options);
      out += textColor(inner, childEl.dataset.color, childEl.dataset.sourceColor);
    } else {
      chunk += domToLatex(child, { ...options, highlightBg: hex, skipBg: true });
    }
  }
  flush();
  return out;
}
const cjkText = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
function italicText(content: string) {
  return cjkText.test(content) ? `\\papilotit{${content}}` : `\\textit{${content}}`;
}
// Splitting a coloured phrase can leave a space at the edge of any enclosing
// style. Keep it between words, outside commands that consume leading spaces.
function wrapInline(text: string, wrap: (content: string) => string) {
  const content = text.trim();
  return content ? text.replace(content, () => wrap(content)) : text;
}
// Put the rule inside font and colour commands. Even \uline cannot split a
// long \textit{...} group. Keep boundary spaces and explicit breaks outside.
function underlineText(text: string, bg?: string) {
  const content = text.trim();
  if (!content) return text;
  const command = bg ? `papilotulhl{${bg}}`
    : /\s/.test(content) || cjkText.test(content) ? 'uline' : 'underline';
  return text.replace(content, () => `\\${command}{${content}}`);
}
export function domToLatex(node: Node, options: LatexOptions = {}): string {
  if (node.nodeType === Node.TEXT_NODE) {
    const text = escapeText(node.textContent || '');
    if (options.underline) return underlineText(text, options.runBg);
    if (options.runBg && text.trim()) return options.movingArg ? `\\colorbox[HTML]{${options.runBg}}{${text}}` : highlightWrap(options.runBg, text);
    return text;
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return '';
  const el = node as HTMLElement;
  if (el.dataset.latex !== undefined) {
    const value = el.dataset.latex;
    const raw = el.classList.contains('ve-math-inline')
      ? el.classList.contains('ve-math-display-inline') ? `$$${value}$$` : `$${value}$`
      : value;
    // soul cannot parse arbitrary commands; keep fragile reference commands in
    // a protected box so highlighted prose around them still wraps.
    const content = options.underline ? `\\underline{${raw}}` : raw;
    if (options.runBg && options.movingArg) return `\\colorbox[HTML]{${options.runBg}}{${content}}`;
    if (!options.runBg && !options.highlightBg) return content;
    const protectedText = content.includes('\\') && !el.classList.contains('ve-math-inline') ? `\\mbox{${content}}` : content;
    return options.runBg ? highlightWrap(options.runBg, protectedText) : protectedText;
  }
  const tag = el.tagName.toLowerCase();
  const children = (style = options) => {
    let out = '';
    for (const child of Array.from(el.childNodes)) out += domToLatex(child, style);
    return out;
  };
  if (tag === 'br') return '\\\\ ';
  if (tag === 'div' || tag === 'p') {
    const inner = children().trim();
    if (!inner) return '';
    const previous = el.previousSibling;
    const hasPrevious = Boolean(previous && (previous.nodeType === Node.ELEMENT_NODE || previous.textContent?.trim()));
    return hasPrevious ? `\\\\ ${inner}` : inner;
  }
  if (tag === 'strong' || tag === 'b') return wrapInline(children(), text => `\\textbf{${text}}`);
  if (tag === 'em' || tag === 'i') return wrapInline(children(), italicText);
  if (tag === 'u') return children({ ...options, underline: true });
  if (tag === 'sup') return `\\textsuperscript{${children().trim()}}`;
  if (tag === 'sub') return `\\textsubscript{${children().trim()}}`;
  if (tag === 'a') {
    const href = el.getAttribute('href') || el.dataset.href || '';
    const link = href ? `\\href{${href}}{${children().trim()}}` : children();
    return options.highlightBg && href ? `\\mbox{${link}}` : link;
  }
  if (tag === 'span' || tag === 'font') {
    const bg = el.dataset.bg;
    if (bg && !options.skipBg && !options.highlightBg) {
      // soul and ulem cannot nest their drawing commands. Emit the two
      // decorations together only on runs where both styles are active.
      if (options.underline || el.querySelector('u') || (cjkText.test(el.textContent || '') && el.querySelector('em,i'))) options = { ...options, runBg: colorToHex(bg) };
      else return serializeBackground(el, colorToHex(bg), options);
    }
    let inner = children();
    const font = el.dataset.font;
    if (font) inner = wrapInline(inner, text => `${fontCommand(font)}{${text}}`);
    const size = el.dataset.size;
    if (size) inner = wrapInline(inner, text => {
      const sized = fontSizeWrap(size, text);
      return options.highlightBg ? `\\mbox{${sized}}` : sized;
    });
    const color = el.dataset.color;
    if (color && !options.skipColor) inner = wrapInline(inner, text => {
      const colored = textColor(text, color, el.dataset.sourceColor);
      return options.highlightBg ? `\\mbox{${colored}}` : colored;
    });
    return inner;
  }
  return children();
}
function editableLatex(el: HTMLElement, options: LatexOptions = {}) {
  if (!el.textContent?.trim() && !el.querySelector('[data-latex], .ve-math-inline')) return '';
  let out = '';
  for (const child of Array.from(el.childNodes)) out += domToLatex(child, options);
  return out.trim();
}

// ---- Tables ----
function splitTopLevel(text: string, separator: '&' | '\\\\') {
  const parts: string[] = [];
  let start = 0, depth = 0, envDepth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '%' && (i === 0 || text[i - 1] !== '\\')) { const end = text.indexOf('\n', i); i = end < 0 ? text.length : end; continue; }
    if (c === '\\') {
      if (text.startsWith('\\begin{', i)) envDepth++;
      else if (text.startsWith('\\end{', i)) envDepth = Math.max(0, envDepth - 1);
      if (separator === '\\\\' && text[i + 1] === '\\') {
        if (depth === 0 && envDepth === 0) {
          parts.push(text.slice(start, i)); start = i + 2;
        }
        i++; continue;
      }
      if (text[i + 1] === '{' || text[i + 1] === '}') { i++; continue; }
      if (separator === '&' && text[i + 1] !== '&') { i++; continue; }
    }
    if (c === '{') depth++;
    else if (c === '}') depth = Math.max(0, depth - 1);
    if (separator === '&' && c === '&' && depth === 0 && envDepth === 0) { parts.push(text.slice(start, i)); start = i + 1; }
  }
  parts.push(text.slice(start));
  return parts;
}
interface ColumnToken { start: number; end: number }
function parseColSpec(spec: string, tokens?: ColumnToken[]) {
  const columns: { align: 'l' | 'c' | 'r'; width?: string }[] = [];
  let pendingAlign: 'l' | 'c' | 'r' | undefined;
  for (let i = 0; i < spec.length; i++) {
    const c = spec[i];
    if (c === '|' || c === ' ') continue;
    if (c === '@' || c === '!' || c === '>' || c === '<') {
      const arg = readBraced(spec, skipWs(spec, i + 1));
      if (arg) {
        if (c === '>') {
          if (/\\centering\b/.test(arg.content)) pendingAlign = 'c';
          else if (/\\raggedleft\b/.test(arg.content)) pendingAlign = 'r';
          else if (/\\raggedright\b/.test(arg.content)) pendingAlign = 'l';
        }
        i = arg.end - 1;
      }
      continue;
    }
    if ('lcrX'.includes(c)) {
      tokens?.push({ start: i, end: i + 1 });
      columns.push({ align: pendingAlign || (c === 'l' ? 'l' : c === 'r' ? 'r' : 'c') });
      pendingAlign = undefined;
      continue;
    }
    if ('pmb'.includes(c)) {
      const arg = readBraced(spec, skipWs(spec, i + 1));
      if (arg) {
        tokens?.push({ start: i, end: arg.end });
        columns.push({ align: pendingAlign || (c === 'p' ? 'l' : 'c'), width: arg.content });
        pendingAlign = undefined;
        i = arg.end - 1;
      }
    }
  }
  return columns;
}
function parseEnvCommand(text: string, command: string, required: number, optional = 0) {
  const at = skipWs(text, command.length);
  const parsed = readCommandArgs(text, at, optional, required);
  return parsed;
}
function parseCell(raw: string): VisualTableCell {
  let cell: VisualTableCell = { latex: raw.trim(), colspan: 1, rowspan: 1 };
  let content = raw.trim();
  let changed = true;
  while (changed) {
    changed = false;
    const multi = /^\\multicolumn\s*\{/.exec(content);
    if (multi) {
      const parsed = readCommandArgs(content, multi[0].length - 1, 0, 3);
      if (parsed.args.length === 3) {
        const spec = parsed.args[1];
        cell = {
          ...cell,
          latex: parsed.args[2].trim(),
          colspan: Math.max(1, Number(parsed.args[0]) || 1),
          // A multicolumn spec replaces the column's vertical rules; keep
          // whether each edge was drawn so per-cell borders round-trip.
          borders: { ...(cell.borders || {}), left: /^\s*\|/.test(spec), right: /\|\s*$/.test(spec) },
        };
        const align = /[lcr]/.exec(spec);
        if (align) cell.align = align[0] === 'l' ? 'left' : align[0] === 'r' ? 'right' : 'center';
        content = parsed.args[2].trim(); changed = true; continue;
      }
    }
    const row = /^\\multirow\s*\{/.exec(content);
    if (row) {
      const parsed = readCommandArgs(content, row[0].length - 1, 0, 3);
      if (parsed.args.length === 3) {
        cell = { ...cell, latex: parsed.args[2].trim(), rowspan: Math.max(1, Number(parsed.args[0]) || 1) };
        content = parsed.args[2].trim(); changed = true; continue;
      }
    }
    const cellcolor = /^\\cellcolor\s*(?:\[([^\]]*)\])?\s*\{/.exec(content);
    if (cellcolor) {
      const arg = readBraced(content, cellcolor[0].length - 1);
      if (arg) {
        cell.bg = colorCss(arg.content, cellcolor[1]);
        content = content.slice(arg.end).trim();
        changed = true; continue;
      }
    }
    const command = /^\\(textbf|textit|papilotit|underline|uline|textsf|texttt|textrm|textcolor)\b/.exec(content);
    if (command) {
      const name = command[1];
      const parsed = readCommandArgs(content, command[0].length, name === 'textcolor' ? 1 : 0, name === 'textcolor' ? 2 : 1);
      if (parsed.end === content.length && parsed.args.length === (name === 'textcolor' ? 2 : 1)) {
        if (name === 'textcolor') {
          cell.color = colorCss(parsed.args[0], parsed.opts[0]);
          cell.sourceColor = sourceColor(parsed.args[0], parsed.opts[0]);
          content = parsed.args[1].trim();
        }
        else if (name === 'textbf') { cell.bold = true; content = parsed.args[0].trim(); }
        else if (name === 'textit' || name === 'papilotit') { cell.italic = true; content = parsed.args[0].trim(); }
        else if (name === 'underline' || name === 'uline') { cell.underline = true; content = parsed.args[0].trim(); }
        else { cell.font = name === 'textsf' ? 'sf' : name === 'texttt' ? 'tt' : 'rm'; content = parsed.args[0].trim(); }
        changed = true; continue;
      }
    }
    if (content.startsWith('{')) {
      const group = readBraced(content, 0);
      if (group && group.end === content.length) {
        const fs = /^\s*\\fontsize\{([^}]+)\}\{[^}]*\}\\selectfont\s*([\s\S]*)$/.exec(group.content);
        if (fs) { cell.size = /^\d+(?:\.\d+)?$/.test(fs[1]) ? `${fs[1]}pt` : fs[1]; content = fs[2].trim(); changed = true; continue; }
      }
    }
  }
  return { ...cell, latex: content };
}
// Keep float settings scoped and reversible without a second copy of the
// cells. The group also keeps local spacing and font commands out of the text.
const pagedStart = /^\\begingroup% Papilot (longtable|supertabular)(\[[!htbpH\s]*\])?\r?\n/;
const pagedEnd = '\\par\\endgroup{}';
const captionSlot = '% Papilot caption\n';

function captionRange(text: string) {
  const cap = /\\caption\b/.exec(text);
  if (!cap) return;
  const title = readCommandArgs(text, cap.index + cap[0].length, 1, 1);
  if (!title.args.length) return;
  const gap = /^(?:\s|%[^\n]*\n)*/.exec(text.slice(title.end))![0];
  const at = title.end + gap.length;
  const label = /^\\label\b/.exec(text.slice(at));
  const end = label ? readCommandArgs(text, at + label[0].length, 0, 1).end : title.end;
  return { start: cap.index, end, raw: text.slice(cap.index, end) };
}

export function pagedTable(source: string, twoColumn: boolean) {
  const opening = /^\\begin\{table\}(\s*\[[!htbpH\s]*\])?/.exec(source);
  const region = tableRegion(source), header = tableHeader(source);
  if (!opening || !region || !header || header.env !== 'tabular' || !source.endsWith('\\end{table}')) return;
  let before = source.slice(opening[0].length, region.start);
  let after = source.slice(region.end, -'\\end{table}'.length);
  if (/%[^\n]*\\(?:caption|label|begin|end)\b|\\(?:begingroup|endgroup)\b/.test(source)) return;
  const cap = captionRange(before);
  const bottom = captionRange(after);
  if ((cap && bottom) || /\\(?:resizebox|scalebox|parbox|begin|end|makebox)\b/.test(before + after)) return;
  if ((before + after).includes('\\label{') && !(cap || bottom)?.raw.includes('\\label{')) return;
  if (/\\caption\b/.test(before + after) && !cap && !bottom) return;
  const env = twoColumn ? 'supertabular' : 'longtable';
  const direction = tableAlignmentDeclaration(before)?.[0];
  const align = direction === '\\centering' ? 'c' : direction === '\\raggedleft' ? 'r' : 'l';
  let body = source.slice(header.colArg.end, region.end - '\\end{tabular}'.length);
  if (twoColumn) {
    before = before.replace(/\\caption\b/, '\\topcaption');
    if (bottom) {
      before += '\\bottomcaption' + bottom.raw.slice(8) + '\n';
      after = after.slice(0, bottom.start) + captionSlot + after.slice(bottom.end);
    }
  } else if (cap) {
    before = before.slice(0, cap.start) + captionSlot + before.slice(cap.end);
    body = '\n' + cap.raw + '\\\\' + body;
  } else if (bottom) {
    if (!/\\\\\s*(?:\\(?:bottomrule|hline)\s*)*$/.test(body)) return;
    after = after.slice(0, bottom.start) + captionSlot + after.slice(bottom.end);
    body += '\n' + bottom.raw + '\\\\\n';
  }
  const position = twoColumn ? '' : '[' + align + ']';
  return '\\begingroup% Papilot ' + env + (opening[1]?.trim() || '') + '\n' + before +
    '\\begin{' + env + '}' + position + '{' + header.colArg.content + '}' + body +
    '\\end{' + env + '}' + after + '\n' + pagedEnd;
}

export function shortTable(source: string) {
  const marker = pagedStart.exec(source);
  if (marker && !source.endsWith(pagedEnd)) return;
  if (!marker && /%[^\n]*\\(?:caption|label|end)\b/.test(source)) return;
  if (marker) source = source.replace(/% Papilot caption\r\n/g, captionSlot);
  const env = marker?.[1] || 'longtable';
  const opening = new RegExp('\\\\begin\\{' + env + '\\}(?:\\[([lcr])\\])?').exec(source);
  if (!opening || (!marker && opening.index !== 0)) return;
  const spec = readBraced(source, skipWs(source, opening.index + opening[0].length));
  const close = '\\end{' + env + '}';
  const end = source.lastIndexOf(close);
  if (!spec || end < spec.end || /\\end(?:firsthead|head|foot|lastfoot)\b/.test(source)) return;
  let before = source.slice(marker?.[0].length || 0, opening.index);
  let after = source.slice(end + close.length, marker ? -pagedEnd.length : undefined).replace(/\r?\n$/, '');
  let body = source.slice(spec.end, end);
  if (env === 'supertabular') {
    const bottom = before.indexOf('\\bottomcaption');
    if (bottom >= 0) {
      if (!after.includes(captionSlot)) return;
      after = after.replace(captionSlot, () => '\\caption' + before.slice(bottom + 14).trimEnd());
      before = before.slice(0, bottom);
    } else before = before.replace(/\\topcaption\b/, '\\caption');
  } else {
    const cap = captionRange(body);
    if (cap) {
      const sep = /^\s*\\\\/.exec(body.slice(cap.end));
      if (!sep) return;
      const rest = body.slice(cap.end + sep[0].length);
      if (marker && after.includes(captionSlot)) {
        after = after.replace(captionSlot, () => cap.raw);
        body = body.slice(0, cap.start).replace(/\r?\n$/, '') + rest.replace(/^\r?\n/, '');
      } else if (marker && before.includes(captionSlot)) {
        before = before.replace(captionSlot, () => cap.raw);
        body = body.slice(0, cap.start).replace(/\r?\n$/, '') + rest;
      } else if (!marker && !body.slice(0, cap.start).trim()) {
        before = '\n' + cap.raw;
        body = rest;
      } else if (!marker && !rest.trim()) {
        after = '\n' + cap.raw;
        body = body.slice(0, cap.start);
      } else return;
    }
    if (!marker) before = '\n' + (opening[1] === 'l' ? '\\raggedright' : opening[1] === 'r' ? '\\raggedleft' : '\\centering') + before + '\n';
  }
  return '\\begin{table}' + (marker?.[2] || '') + before + '\\begin{tabular}{' + spec.content + '}' +
    body + '\\end{tabular}' + after + (marker ? '' : '\n') + '\\end{table}';
}

function tableHeader(latex: string) {
  const match = /\\begin\{(tabular\*?|tabularx|longtable)\}/.exec(latex);
  if (!match) return;
  const env = match[1] as VisualTable['env'];
  let at = match.index + match[0].length;
  if (env === 'longtable') at = readOptional(latex, skipWs(latex, at))?.end ?? at;
  let width: string | undefined;
  if (env === 'tabular*' || env === 'tabularx') {
    const arg = readBraced(latex, skipWs(latex, at));
    if (!arg) return;
    width = arg.content;
    at = arg.end;
  }
  const colArg = readBraced(latex, skipWs(latex, at));
  if (colArg) return { env, width, colArg, start: match.index };
}

// SyncTeX measures the full column, including its share of the gutters.
// TeX p/m/b widths describe only the content. Let TeX subtract the actual
// spacing at the table's font size, including suppressed padding at @{}.
function columnSpecParts(spec: string, count: number) {
  const tokens: ColumnToken[] = [];
  parseColSpec(spec, tokens);
  if (tokens.length !== count || tokens.some(token => spec[token.start] === 'X')) return;
  const gaps = [...tokens.map((token, i) => spec.slice(tokens[i - 1]?.end ?? 0, token.start)), spec.slice(tokens.at(-1)?.end)];
  const spacing = gaps.map(gap => gap.replace(/[<>]\s*\{[^{}]*\}|\s/g, ''));
  if (spacing.some(gap => !['', '|', '@{}'].includes(gap))) return;
  return { tokens, spacing };
}
export function adjustableTable(table: VisualTable) {
  return table.columns.length > 1 && table.env !== 'tabularx' && table.env !== 'tabular*' &&
    !table.scale && !table.fit && !table.height && !!columnSpecParts(table.colSpec, table.columns.length);
}

function fixedSpec(spec: string, widths: (number | undefined)[], relative = false, extraRules = 0) {
  const parts = columnSpecParts(spec, widths.length);
  if (!parts) return spec;
  const { tokens, spacing } = parts;
  for (let i = tokens.length - 1; i >= 0; i--) {
    const width = widths[i];
    if (!width || !Number.isFinite(width) || width <= 0) continue;
    const { start, end } = tokens[i];
    const padding = Number(spacing[i] !== '@{}') + Number(spacing[i + 1] !== '@{}');
    const rules = Number(i === 0 && spacing[i] === '|') + Number(spacing[i + 1] === '|') + extraRules;
    const trim = (padding ? `-${padding}\\tabcolsep` : '') + (rules ? `-${rules}\\arrayrulewidth` : '');
    const dim = relative ? `${Number(width.toFixed(7))}\\linewidth` : `${Number(width.toFixed(4))}bp`;
    const c = spec[start];
    const alignment = c === 'c' ? '>{\\centering\\arraybackslash}' : c === 'r' ? '>{\\raggedleft\\arraybackslash}' : '';
    const column = `${alignment}${'pmb'.includes(c) ? c : 'p'}{${trim ? `\\dimexpr ${dim}${trim}\\relax` : dim}}`;
    spec = spec.slice(0, start) + column + spec.slice(end);
  }
  return spec;
}

// Patch only the changed column tokens. In particular, leave the float,
// caption, row spacing, comments and any untouched column declarations alone.
// When the resolved widths of every column are supplied, a spanning cell is
// also turned into a wrapping p column sized to the columns it covers so its
// text cannot force the table wider than the requested widths.
export function withColumnWidths(latex: string, widths: (number | undefined)[], relative = false, resolved?: (number | undefined)[]) {
  const header = tableHeader(latex);
  if (!header || !widths.some(Boolean)) return latex;
  const { colArg, env } = header;
  const spec = fixedSpec(colArg.content, widths, relative);
  const end = latex.indexOf(`\\end{${env}}`, colArg.end);
  if (end < 0) return latex;
  let body = latex.slice(colArg.end, end);
  const columns = columnSpecParts(colArg.content, widths.length);
  const internalRules = (start: number, span: number) => {
    if (!columns || span <= 1) return 0;
    let count = 0;
    for (let index = start + 1; index < start + span; index++) {
      count += (columns.spacing[index] ?? '').split('|').length - 1;
    }
    return count;
  };
  // Per-cell borders and alignments use \multicolumn{1}, which replaces
  // the preamble for that cell. A true span keeps its own specification.
  if (body.includes('\\multicolumn')) {
    body = splitTopLevel(body, '\\\\').map(row => {
      let col = 0;
      return splitTopLevel(row, '&').map(cell => {
        const match = /\\multicolumn\s*\{(\d+)\}\s*\{/.exec(cell);
        const span = Math.max(1, Number(match?.[1]) || 1);
        const start = col;
        col += span;
        if (!match) return cell;
        const arg = readBraced(cell, match.index + match[0].length - 1);
        if (!arg) return cell;
        let width: number | undefined;
        if (span === 1) {
          width = resolved?.[start] ?? widths[start];
        } else if (resolved) {
          const parts = resolved.slice(start, start + span);
          if (parts.length === span && parts.every(value => typeof value === 'number' && Number.isFinite(value) && value > 0)) {
            width = (parts as number[]).reduce((sum, value) => sum + value, 0);
          }
        }
        if (!width) return cell;
        return cell.slice(0, arg.end - 1 - arg.content.length) + fixedSpec(arg.content, [width], relative, internalRules(start, span)) + cell.slice(arg.end - 1);
      }).join('&');
    }).join('\\\\');
  }
  return latex.slice(0, colArg.end - 1 - colArg.content.length) + spec + '}' + body + latex.slice(end);
}

// Prefer a native target width when the environment takes one. A longtable
// must stay breakable across pages, so size its columns rather than boxing it.
export function fillTableLine(latex: string, proportions: number[]) {
  const header = tableHeader(latex);
  if (!header) return latex;
  if (header.env === 'tabularx' || header.env === 'tabular*') {
    const start = latex.indexOf('}', header.start) + 1;
    const width = readBraced(latex, skipWs(latex, start));
    return width ? latex.slice(0, start) + '{\\linewidth}' + latex.slice(width.end) : latex;
  }
  return withColumnWidths(latex, proportions, true, proportions);
}

function tableRowParts(rawRow: string) {
  const rulePattern = /\\(?:toprule|midrule|bottomrule|hline|endhead|endfirsthead|endfoot|endlastfoot)\b|\\cmidrule(?:\([^)]*\))?\{[^}]*\}|\\cline\{[^}]*\}/g;
  const spacing = /^\s*\[([^\]]+)\]/.exec(rawRow);
  const text = spacing ? rawRow.slice(spacing[0].length) : rawRow;
  const rules = (text.match(rulePattern) || []).join('\n');
  const rowText = text.replace(rulePattern, '').replace(/^\s*\\(?:caption|label)\s*(?:\[[^\]]*\])?\{[^}]*\}\s*/g, '').trim();
  return { spacing: spacing?.[1].trim(), rules, rowText };
}

// Change only the zero-width strut in each affected first cell, including
// inside a multicolumn. Decline ambiguous input rather than editing a cell
// that wasn't selected. The caller also checks the normalized DOM round trip.
export function withRowHeights(latex: string, before: VisualTableRow[], after: VisualTableRow[]) {
  const header = tableHeader(latex);
  if (!header || before.length !== after.length) return;
  const start = header.colArg.end, end = latex.indexOf('\\end{' + header.env + '}', start);
  if (end < 0) return;
  const rows = splitTopLevel(latex.slice(start, end), '\\\\');
  let index = 0;
  for (const [i, raw] of rows.entries()) {
    const { rowText } = tableRowParts(raw);
    if (!rowText) continue;
    const previous = before[index]?.height, height = after[index]?.height;
    index++;
    if (previous === height) continue;
    const first = splitTopLevel(rowText, '&')[0];
    const content = parseCell(first).latex;
    const strut = /^\\rule\s*\{0pt\}\s*\{([^}]*)\}/.exec(content);
    if (!content || first.includes('%') || strut?.[1].trim() !== previous ||
        (strut && /^\s*\\rule\s*\{0pt\}/.test(content.slice(strut[0].length)))) return;
    const trimmed = raw.trimEnd();
    if (!trimmed.endsWith(rowText)) return;
    const rule = height ? '\\rule{0pt}{' + height + '}' : '';
    const updated = rule + content.slice(strut?.[0].length ?? 0);
    // The text may also occur in a column spec or a trailing label. Only
    // accept a replacement that the cell parser reads as the new content.
    let offset = first.lastIndexOf(content);
    let patched: string;
    for (;;) {
      if (offset < 0) return;
      patched = first.slice(0, offset) + updated + first.slice(offset + content.length);
      if (parseCell(patched).latex === updated.trim()) break;
      if (offset === 0) return;
      offset = first.lastIndexOf(content, offset - 1);
    }
    const at = trimmed.length - rowText.length;
    rows[i] = raw.slice(0, at) + patched + raw.slice(at + first.length);
  }
  if (index === after.length) return latex.slice(0, start) + rows.join('\\\\') + latex.slice(end);
}

// Only declarations in the float prefix control the table. A column's
// >{\centering\arraybackslash} and the caption's formatting are local.
const tableAlignmentCommands = { left: '\\raggedright', center: '\\centering', right: '\\raggedleft' };
export type TableAlignment = keyof typeof tableAlignmentCommands;
function tableAlignmentDeclaration(prefix: string) {
  let depth = 0, declaration;
  for (const match of prefix.matchAll(/%[^\n]*|\\[{}%]|\[[^\]]*\]|[{}]|\\(?:raggedright|raggedleft|centering)\b/g)) {
    if (match[0] === '{') depth++;
    else if (match[0] === '}') depth--;
    else if (!depth && match[0].length > 2 && match[0][0] === '\\') declaration = match;
  }
  return declaration;
}

export function withTableAlignment(latex: string, align: TableAlignment) {
  const header = tableHeader(latex);
  const opening = /\\begin\{(?:table\*?|center)\}(?:\s*\[[^\]]*\])?/.exec(latex);
  if (!header || !opening || opening.index >= header.start) return latex;
  const declaration = tableAlignmentDeclaration(latex.slice(0, header.start));
  const command = tableAlignmentCommands[align];
  if (declaration) return latex.slice(0, declaration.index) + command + latex.slice(declaration.index + declaration[0].length);
  const at = opening.index + opening[0].length;
  return latex.slice(0, at) + '\n' + command + ' ' + latex.slice(at);
}

function parseTableEnv(latex: string): { model: VisualTable; env: 'table' | 'table*' | 'center' | 'bare' } | null {
  const outer = /^\\begin\{(table\*?|center)\}(\s*\[[!htbpH\s]+\])?/.exec(latex);
  const outerName = !outer ? 'bare' : outer[1] === 'center' ? 'center' : outer?.[1] === 'table*' ? 'table*' : 'table';
  const span = outerName === 'table*';
  const header = tableHeader(latex);
  if (!header) return null;
  const { env, width, colArg } = header;
  const colSpec = colArg.content;
  const at = colArg.end;
  const endToken = `\\end{${env}}`;
  const end = latex.indexOf(endToken, at);
  if (end < 0) return null;
  const body = latex.slice(at, end);
  const caption = /\\caption\s*(?:\[[^\]]*\])?\s*\{/.exec(latex);
  let captionText: string | undefined;
  if (caption) { const arg = readBraced(latex, caption.index + caption[0].length - 1); if (arg) captionText = arg.content; }
  const label = /\\label\s*\{([^}]*)\}/.exec(latex)?.[1];
  const booktabs = /\\(?:toprule|midrule|bottomrule|cmidrule)\b/.test(body);
  const borders = {
    top: /\\(?:toprule|hline)\b/.test(body.split('\\\\\\\\')[0] || '') || /^\s*\\(?:toprule|hline)/.test(body),
    bottom: /\\(?:bottomrule|hline)\b[^]*$/.test(body.trim()),
    innerH: /\\(?:midrule|hline)\b/.test(body.replace(/^\s*\\(?:toprule|hline)\b/, '').replace(/\\(?:bottomrule|hline)\b\s*$/, '')) || booktabs,
    left: colSpec.trim().startsWith('|'), right: colSpec.trim().endsWith('|'), innerV: /\|/.test(colSpec.slice(1, -1)),
  };
  const rows: VisualTableRow[] = [];
  const rowRules: string[] = [];
  let trailingRules = '';
  const rawRows = splitTopLevel(body, '\\\\');
  for (const rawRow of rawRows) {
    const { spacing, rules, rowText } = tableRowParts(rawRow);
    if (spacing !== undefined && rows.length) rows[rows.length - 1].spacing = spacing;
    if (!rowText) {
      if (rules) trailingRules += (trailingRules ? '\n' : '') + rules;
      continue;
    }
    const cells = splitTopLevel(rowText, '&').map(parseCell);
    // Row heights set in the visual editor are stored as a zero-width strut
    // in the first cell; extract it so the cell shows only its text.
    let rowHeight: string | undefined;
    const first = cells[0];
    if (first) {
      let content = first.latex;
      const strut = /^\\rule\s*\{0pt\}\s*\{([^}]*)\}\s*/;
      let match: RegExpExecArray | null;
      while ((match = strut.exec(content))) { rowHeight = match[1].trim(); content = content.slice(match[0].length); }
      if (rowHeight !== undefined) first.latex = content;
    }
    if (cells.length) {
      rows.push({ cells, ...(rowHeight ? { height: rowHeight } : {}) });
      rowRules.push(rules);
    }
  }
  if (!rows.length) return null;
  const columns = parseColSpec(colSpec);
  while (columns.length < Math.max(...rows.map(row => row.cells.reduce((sum, cell) => sum + Math.max(1, cell.colspan), 0)))) columns.push({ align: 'c' });
  // Per-cell horizontal rules from \cline/\cmidrule and the printed extent of
  // a boundary. A missing rule on a boundary that otherwise has table-wide
  // rules is an explicit "no border" for that row, so it round-trips.
  const setCellSide = (cell: VisualTableCell, side: keyof NonNullable<VisualTableCell['borders']>, value: boolean) => {
    cell.borders = { ...(cell.borders || {}), [side]: value };
  };
  const rowCells = (row: VisualTableRow) => {
    const items: { cell: VisualTableCell; start: number; end: number }[] = [];
    let col = 0;
    for (const cell of row.cells) {
      const span = Math.max(1, cell.colspan);
      items.push({ cell, start: col, end: col + span - 1 });
      col += span;
    }
    return items;
  };
  const ruleRanges = (rules: string) => {
    const ranges: [number, number][] = [];
    for (const match of rules.matchAll(/\\(?:cline|cmidrule(?:\([^)]*\))?)\s*\{([^}]*)\}/g)) {
      for (const part of match[1].split(',')) {
        const pair = /^\s*(\d+)\s*-\s*(\d+)\s*$/.exec(part);
        if (pair) ranges.push([Number(pair[1]), Number(pair[2])]);
        else {
          const single = /^\s*(\d+)\s*$/.exec(part);
          if (single) ranges.push([Number(single[1]), Number(single[1])]);
        }
      }
    }
    return ranges;
  };
  const applyBoundary = (rowIndex: number, side: 'top' | 'bottom', rules: string, defaultOn: boolean) => {
    const row = rows[rowIndex];
    if (!row) return;
    if (/\\(?:hline|toprule|midrule|bottomrule)\b/.test(rules)) return;
    const ranges = ruleRanges(rules);
    const items = rowCells(row);
    if (ranges.length) {
      for (const { cell, start, end } of items) {
        const covered = ranges.some(([from, to]) => from <= end + 1 && to >= start + 1);
        if (covered) setCellSide(cell, side, true);
        else if (defaultOn) setCellSide(cell, side, false);
      }
    } else if (defaultOn) {
      for (const { cell } of items) setCellSide(cell, side, false);
    }
  };
  const topDefault = booktabs ? borders.top !== false : borders.top;
  const bottomDefault = booktabs ? borders.bottom !== false : borders.bottom;
  const internalDefault = (afterRow: number) => booktabs ? afterRow === 0 && borders.innerH !== false : borders.innerH;
  applyBoundary(0, 'top', rowRules[0] || '', topDefault);
  for (let r = 1; r < rows.length; r++) applyBoundary(r, 'top', rowRules[r] || '', internalDefault(r - 1));
  applyBoundary(rows.length - 1, 'bottom', trailingRules, bottomDefault);
  // Multicolumn specs replace vertical rules. Keep only cell edge overrides
  // that differ from the table's own vertical rules.
  const columnCount = Math.max(columns.length, ...rows.map(row => row.cells.reduce((sum, cell) => sum + Math.max(1, cell.colspan), 0)));
  for (const row of rows) {
    let col = 0;
    for (const cell of row.cells) {
      const span = Math.max(1, cell.colspan);
      if (cell.borders) {
        const defaultLeft = col === 0 ? borders.left : borders.innerV;
        const defaultRight = col + span - 1 === columnCount - 1 ? borders.right : borders.innerV;
        if (cell.borders.left === defaultLeft) delete cell.borders.left;
        if (cell.borders.right === defaultRight) delete cell.borders.right;
        if (!Object.keys(cell.borders).length) delete cell.borders;
      }
      col += span;
    }
  }
  const resize = /\\resizebox\*?\{([^}]*)\}\{([^}]*)\}/.exec(latex);
  const resizeWidth = resize?.[1].trim();
  const resizeHeight = resize?.[2].trim();
  const preamble = latex.slice(0, header.start);
  const direction = tableAlignmentDeclaration(preamble)?.[0];
  const alignment = direction === '\\raggedleft' ? 'right' :
    direction === '\\centering' || (!direction && outerName === 'center') ? 'center' : 'left';
  const fontSize = /\\(tiny|scriptsize|footnotesize|small|normalsize|large|Large|LARGE|huge|Huge)\b/.exec(preamble)?.[1];
  return {
    env: outerName,
    model: {
      env, width, colSpec, columns, rows, caption: captionText, label,
      layout: tableRegion(latex)?.layout?.raw,
      outer: outerName, placement: outer?.[2], fontSize,
      alignment, centering: alignment === 'center', booktabs, span, borders,
      ...(resizeWidth ? {
        fit: /\\linewidth|\\textwidth|\\columnwidth/.test(resizeWidth) ? 'linewidth' as const : 'percent' as const,
        scale: resizeWidth,
        ...(resizeHeight && resizeHeight !== '!' ? { height: resizeHeight } : {}),
      } : {}),
    },
  };
}
const attrTable = (value: string) => attr(value);

// The comment records the grid, not a second copy of the text. Each nonempty
// slot owns one braced item of the shortstack, including any nested line breaks.
// Ordinary hand-written stacks have no such contract and are never guessed at.
const mergePrefix = '\\shortstack{% papilot-merge ';
const sides = ['top', 'right', 'bottom', 'left'] as const;
export function mergeTableCells(cells: VisualTableCell[], rows: number, cols: number) {
  const lines: string[] = [];
  const slots = cells.map(cell => {
    const { bg, ...rest } = cell;
    const content = wrapCellFormatting(rest, cell.latex);
    if (content) {
      const ink = bg ? `\\colorbox[HTML]{${colorToHex(bg)}}{${content}}` : content;
      lines.push('{' + ink + '}');
    }
    const borders = sides.map(side => cell.borders?.[side] === undefined ? '-' : Number(cell.borders[side])).join('');
    const shading = bg ? (content ? 'box' : colorToHex(bg)) : '';
    return [content ? 1 : 0, cell.align || '', cell.valign || '', borders, shading].join(':');
  });
  return mergePrefix + rows + 'x' + cols + ' ' + slots.join(' ') + '\n' + (lines.join('\\\\ ') || '{}') + '}';
}

export function mergedTableCells(latex: string, rows: number, cols: number): VisualTableCell[] | null {
  const prefix = mergePrefix + rows + 'x' + cols + ' ';
  if (!latex.startsWith(prefix) || !latex.endsWith('}')) return null;
  const newline = latex.indexOf('\n');
  if (newline < 0) return null;
  const slots = latex.slice(prefix.length, newline).trim().split(' ');
  if (slots.length !== rows * cols) return null;
  const body = latex.slice(newline + 1, -1).trim();
  const lines = body === '{}' ? [] : splitTopLevel(body, '\\\\');
  const result: VisualTableCell[] = [];
  let index = 0;
  for (const slot of slots) {
    const match = /^([01]):(left|center|right)?:(top|middle|bottom)?:([01-]{4}):(box|[0-9a-fA-F]{6})?$/.exec(slot);
    if (!match) return null;
    const [, filled, align, valign, borders, shading] = match;
    let bg = shading;
    let text = '';
    if (filled === '1') {
      const line = lines[index++]?.trim();
      const item = line && readBraced(line, 0);
      if (!item || item.end !== line.length) return null;
      text = item.content;
      if (shading === 'box') {
        const box = /^\\colorbox\[HTML\]\{([0-9a-fA-F]{6})\}/.exec(text);
        const arg = box && readBraced(text, box[0].length);
        if (!arg || arg.end !== text.length) return null;
        bg = box[1];
        text = arg.content;
      }
    } else if (shading === 'box') return null;
    const cell = parseCell(text);
    if (cell.colspan !== 1 || cell.rowspan !== 1) return null;
    if (bg) cell.bg = '#' + bg;
    if (align) cell.align = align as VisualTableCell['align'];
    if (valign) cell.valign = valign as VisualTableCell['valign'];
    sides.forEach((side, i) => {
      if (borders[i] !== '-') (cell.borders ??= {})[side] = borders[i] === '1';
    });
    result.push(cell);
  }
  return index === lines.length ? result : null;
}

function mergeInk(latex: string) {
  return inlineToHtml(latex.slice(latex.indexOf('\n') + 1, -1));
}

// Re-read the live cell before saving or splitting. Typing, paste or a
// whole-cell format change must never bring back a stale merge.
function currentMerge(cell: HTMLTableCellElement) {
  const latex = cell.dataset.merge;
  if (!latex || !latex.startsWith(mergePrefix + cell.rowSpan + 'x' + cell.colSpan + ' ')) return;
  if (cell.matches('[data-bold],[data-italic],[data-underline],[data-bg],[data-font],[data-color],[data-size]')) return;
  const original = document.createElement('td');
  original.innerHTML = mergeInk(latex);
  if (cellText(original) === cellText(cell)) return latex;
}

export function mergeGridCells(grid: (HTMLTableCellElement | undefined)[], rows: number, cols: number) {
  const cells: VisualTableCell[] = grid.map(cell => cell ? readTableCell(cell) : { latex: '', colspan: 1, rowspan: 1 });
  const first = cells[0];
  const latex = mergeTableCells(cells, rows, cols);
  return tableCellElement({ latex, colspan: cols, rowspan: rows, align: first.align, valign: first.valign,
    borders: { top: first.borders?.top, left: first.borders?.left, right: cells[cols - 1].borders?.right, bottom: cells[(rows - 1) * cols].borders?.bottom } });
}

export function splitGridCell(cell: HTMLTableCellElement) {
  const latex = currentMerge(cell);
  if (latex) return mergedTableCells(latex, cell.rowSpan, cell.colSpan)?.map(model => tableCellElement(model));
}

function tableCellElement(model: VisualTableCell) {
  const tr = document.createElement('tr');
  tr.innerHTML = renderCellHtml(model);
  return tr.cells[0];
}

function renderCellHtml(cell: VisualTableCell, columnAlign?: 'l' | 'c' | 'r') {
  // Never move a structural comment into editable text, even if a source
  // edit has changed the stack shape and restoration is no longer possible.
  const marked = cell.latex.startsWith(mergePrefix) && cell.latex.includes('\n') && cell.latex.endsWith('}');
  const merged = marked && mergedTableCells(cell.latex, cell.rowspan, cell.colspan);
  const style: string[] = [];
  if (cell.align) style.push(`text-align:${cell.align}`);
  if (cell.valign) style.push(`vertical-align:${cell.valign}`);
  if (cell.bg) style.push(`background-color:${attr(cell.bg)}`);
  if (cell.color) style.push(`color:${attr(cell.color)}`);
  if (cell.font) style.push(fontCss(cell.font));
  if (cell.size) style.push(`font-size:${attr(cell.size)}`);
  if (cell.bold) style.push('font-weight:700');
  if (cell.italic) style.push('font-style:italic');
  if (cell.underline) style.push('text-decoration:underline');
  const borderData = (side: keyof VisualCellBorders) => cell.borders?.[side] === undefined ? '' : `data-border-${side}="${cell.borders[side] ? '1' : '0'}"`;
  const attrs = [
    merged ? `data-merge="${attr(cell.latex)}"` : '',
    cell.colspan > 1 ? `colspan="${cell.colspan}"` : '',
    cell.rowspan > 1 ? `rowspan="${cell.rowspan}"` : '',
    cell.align ? `data-align="${cell.align}"` : '',
    cell.valign ? `data-valign="${cell.valign}"` : '',
    cell.bg ? `data-bg="${attr(cell.bg)}"` : '',
    cell.color ? colorAttributes(cell.color, cell.sourceColor) : '',
    cell.font ? `data-font="${cell.font}"` : '',
    cell.size ? `data-size="${attr(cell.size)}"` : '',
    cell.bold ? 'data-bold="true"' : '',
    cell.italic ? 'data-italic="true" data-source-italic' : '',
    cell.underline ? 'data-underline="true" data-source-underline' : '',
    borderData('top'), borderData('bottom'), borderData('left'), borderData('right'),
  ].filter(Boolean).join(' ');
  const columnClass = !cell.align && columnAlign ? ` class="ve-col-${columnAlign}"` : '';
  const html = marked ? mergeInk(cell.latex) : inlineToHtml(cell.latex);
  return `<td${attrs ? ' ' + attrs : ''}${columnClass} contenteditable="true"${style.length ? ` style="${style.join(';')}"` : ''}>${html}</td>`;
}
function tableCssLength(length: string | undefined) {
  if (!length) return '';
  const value = length.trim();
  const line = /^(-?[\d.]+)?\s*\\(?:linewidth|textwidth|columnwidth|hsize)$/.exec(value);
  if (line) { const factor = line[1] === undefined ? 1 : Number(line[1]); return `${Math.round(factor * 10000) / 100}%`; }
  return value;
}
function tableFontCss(name?: string) {
  if (!name) return '';
  return SIZE_NAMES[name] || name;
}
function coveredPlaceholder(occupied: boolean[] | undefined, col: number, cell?: VisualTableCell) {
  if (!occupied?.[col] || !cell || cell.latex || cell.rowspan !== 1) return false;
  for (let i = 1; i < cell.colspan; i++) if (!occupied[col + i]) return false;
  return true;
}
function renderTableHtml(table: VisualTable, id: string) {
  const tableEnv = table.outer === 'bare' ? 'bare' : table.outer === 'center' ? 'center' : table.span ? 'table*' : 'table';
  const border = table.borders || {};
  const style: string[] = ['border-collapse:collapse'];
  const fixedLayout = Boolean(table.width || table.fit || table.scale || table.equal || table.columns.some(col => col.width));
  style.push(`table-layout:${fixedLayout ? 'fixed' : 'auto'}`);
  if (table.fit === 'linewidth' || table.fit === 'column') style.push('width:100%');
  else if (table.scale) style.push(`width:${tableCssLength(table.scale)}`);
  if (table.equal) style.push('width:100%');
  if (table.width) style.push(`width:${tableCssLength(table.width)}`);
  if (table.height) style.push(`height:${tableCssLength(table.height)}`);
  if (table.fontSize) style.push(`font-size:${tableFontCss(table.fontSize)}`);
  if (table.centering === false) style.push('margin-left:0;margin-right:auto');
  else style.push('margin-left:auto;margin-right:auto');
  const borderColor = border.color || 'currentColor';
  const borderWidth = border.width || '1px';
  style.push(`--ve-rule:${borderWidth} ${border.style || 'solid'} ${borderColor}`);
  const cols = table.columns.map(col => `<col data-width="${attrTable(col.width || '')}" style="${col.width ? `width:${tableCssLength(col.width)}` : ''}"${col.align ? ` data-align="${col.align}"` : ''}/>`).join('');
  const occupied: boolean[][] = [];
  const rowsHtml = table.rows.map((row, r) => {
    let col = 0;
    const rendered: string[] = [];
    for (const cell of row.cells) {
      // TeX explicitly separates empty slots under a multirow. The DOM
      // already covers those slots with rowSpan, including at the row end.
      if (coveredPlaceholder(occupied[r], col, cell)) {
        col += cell.colspan;
        continue;
      }
      while (occupied[r]?.[col]) col++;
      const colspan = Math.max(1, cell.colspan), rowspan = Math.max(1, cell.rowspan);
      for (let rr = 0; rr < rowspan; rr++) for (let cc = 0; cc < colspan; cc++) {
        if (!occupied[r + rr]) occupied[r + rr] = [];
        occupied[r + rr][col + cc] = true;
      }
      rendered.push(renderCellHtml(cell, table.columns[col]?.align));
      col += colspan;
    }
    const cells = rendered.join('');
    const displayHeight = row.height || row.spacing;
    const attrs = `${row.height ? ` data-height="${attr(row.height)}"` : ''}${row.spacing ? ` data-spacing="${attr(row.spacing)}"` : ''}${displayHeight ? ` style="height:${tableCssLength(displayHeight)}"` : ''}`;
    return `<tr${attrs}>${cells}</tr>`;
  }).join('');
  const showCaption = table.caption !== undefined || (tableEnv !== 'center' && tableEnv !== 'bare');
  const caption = showCaption ? `<div class="ve-table-caption" contenteditable="true" data-placeholder="Table caption">${table.caption ? inlineToHtml(table.caption) : ''}</div>` : '';
  return `<div class="ve-block ve-table-block" contenteditable="false" data-kind="table" data-block-id="${id}" data-env="${attrTable(tableEnv)}" data-outer="${attrTable(tableEnv)}" data-span="${table.span ? 'true' : 'false'}" data-booktabs="${table.booktabs ? 'true' : 'false'}" data-fit="${attrTable(table.fit || '')}" data-scale="${attrTable(table.scale || '')}" data-table-height="${attrTable(table.height || '')}" data-equal="${table.equal ? 'true' : 'false'}" data-width="${attrTable(table.width || '')}" data-font-size="${attrTable(table.fontSize || '')}" data-colspec="${attrTable(table.colSpec)}" data-border-top="${border.top ? '1' : '0'}" data-border-bottom="${border.bottom ? '1' : '0'}" data-border-left="${border.left ? '1' : '0'}" data-border-right="${border.right ? '1' : '0'}" data-border-inner-h="${border.innerH ? '1' : '0'}" data-border-inner-v="${border.innerV ? '1' : '0'}" data-border-style="${attrTable(border.style || 'solid')}" data-border-width="${attrTable(border.width || '1px')}" data-border-color="${attrTable(border.color || '#444444')}" data-label="${attrTable(table.label || '')}" data-table-align="${table.alignment ?? (table.centering === false ? 'left' : 'center')}" data-centering="${table.centering === false ? 'false' : 'true'}">
    ${caption}
    <div class="ve-table-scroll" style="text-align:${table.centering === false ? 'left' : 'center'}"><div class="ve-table-frame"><table class="ve-table" style="${style.join(';')}" data-border-top="${border.top ? '1' : '0'}" data-border-bottom="${border.bottom ? '1' : '0'}" data-border-left="${border.left ? '1' : '0'}" data-border-right="${border.right ? '1' : '0'}" data-border-inner-h="${border.innerH ? '1' : '0'}" data-border-inner-v="${border.innerV ? '1' : '0'}" data-booktabs="${table.booktabs ? 'true' : 'false'}"><colgroup>${cols}</colgroup><tbody>${rowsHtml}</tbody></table></div></div>
  </div>`;
}

// ---- Figures ----
const FIG_ENV_RE = /^\\begin\{(figure\*?)\}/;
export function parseFigureEnv(latex: string): { figure: VisualFigure } | null {
  const envMatch = FIG_ENV_RE.exec(latex);
  if (!envMatch) return null;
  const span = envMatch[1] === 'figure*';
  const images = findIncludegraphics(latex);
  if (images.length !== 1) return null;
  const graph = images[0];
  const options = parseOptionSegments(graph.rawOptions).map(option => option.raw);
  let width: string | undefined, height: string | undefined, keepAspect = false;
  const extraOptions: string[] = [];
  for (const option of options) {
    const pair = /^([^=]+)=(.*)$/.exec(option);
    if (!pair) { extraOptions.push(option); continue; }
    const key = pair[1].trim(), value = pair[2].trim();
    if (key === 'width') width = value;
    else if (key === 'height') height = value;
    else if (key === 'keepaspectratio') keepAspect = true;
    else extraOptions.push(option);
  }
  // LaTeX keeps the aspect ratio whenever only one dimension is given.
  const lock = keepAspect || !(width && height);
  const captionArg = /\\caption\s*(?:\[[^\]]*\])?\s*\{/.exec(latex);
  let caption: string | undefined;
  if (captionArg) { const arg = readBraced(latex, captionArg.index + captionArg[0].length - 1); if (arg) caption = arg.content; }
  const label = /\\label\s*\{([^}]*)\}/.exec(latex)?.[1];
  const align = buildFigureModel(latex, graph.start, '')?.align ?? 'center';
  const marginTop = /\\vspace\*?\{([^}]*)\}/.exec(latex.slice(0, graph.start))?.[1];
  const marginBottom = /\\vspace\*?\{([^}]*)\}/.exec(latex.slice(graph.end))?.[1];
  return {
    figure: {
      env: span ? 'figure*' : 'figure', path: graph.path, width, height, lock, align, caption, label, extraOptions, span,
      marginTop, marginBottom,
    },
  };
}
// Figures drawn directly in LaTeX (TikZ, pgfplots) have no image file to load.
// Keep the original environment untouched and preview the compiled page region.
function unwrapPreviewResizebox(latex: string) {
  const index = latex.indexOf('\\resizebox');
  if (index < 0) return null;
  let at = index + '\\resizebox'.length;
  if (latex[at] === '*') at++;
  at = skipWs(latex, at);
  const width = readBraced(latex, at);
  if (!width) return null;
  at = skipWs(latex, width.end);
  const height = readBraced(latex, at);
  if (!height) return null;
  at = skipWs(latex, height.end);
  const body = readBraced(latex, at);
  if (!body || !/\\begin\{(?:tikzpicture|pgfplots|axis)\}/.test(body.content)) return null;
  return { before: latex.slice(0, index), after: latex.slice(body.end), body: body.content, width: width.content.trim(), height: height.content.trim() };
}
function stripResizeboxComments(body: string) {
  return body.replace(/^(\s*%[^\n]*\n)+/, '').replace(/(\n\s*%[^\n]*)+$/, '').trim();
}
export function figurePreviewLatex(latex: string, width?: string, height?: string, options?: { align?: string; span?: boolean }) {
  const existing = unwrapPreviewResizebox(latex);
  let base = existing ? existing.before + stripResizeboxComments(existing.body) + existing.after : latex;
  if (options?.span !== undefined) {
    const env = options.span ? 'figure*' : 'figure';
    base = base.replace(/^\\begin\{figure\*?\}/, `\\begin{${env}}`).replace(/\\end\{figure\*?\}/, `\\end{${env}}`);
  }
  if (options?.align) {
    const command = options.align === 'left' ? '\\raggedright' : options.align === 'right' ? '\\raggedleft' : '\\centering';
    if (/\\centering\b|\\raggedright\b|\\raggedleft\b/.test(base)) base = base.replace(/\\centering\b|\\raggedright\b|\\raggedleft\b/, command);
    else base = base.replace(/^(\\begin\{figure\*?\})/, `$1\n${command}`);
  }
  if (!width && !height) return base;
  const target = /\\begin\{tikzpicture\}[\s\S]*?\\end\{tikzpicture\}/.exec(base)?.[0]
    ?? /\\begin\{axis\}[\s\S]*?\\end\{axis\}/.exec(base)?.[0];
  if (!target) return base;
  return base.replace(target, `\\resizebox{${width || '!'}}{${height || '!'}}{%\n${target}%\n}`);
}
function parseFigurePreview(latex: string, sourceText: string, blockStart: number): VisualFigurePreview | null {
  const envMatch = FIG_ENV_RE.exec(latex);
  if (!envMatch) return null;
  const lines = latex.split('\n');
  const axisStart = lines.findIndex(line => /^\s*\\begin\{axis\}/.test(line));
  const axisEnd = axisStart >= 0 ? lines.findIndex((line, index) => index >= axisStart && /^\s*\\end\{axis\}/.test(line)) : -1;
  let env = 'axis', innerStart = axisStart, innerEnd = axisEnd;
  if (innerStart < 0 || innerEnd < 0) {
    env = 'tikzpicture';
    const tikzStart = lines.findIndex(line => /^\s*\\begin\{tikzpicture\}/.test(line));
    const tikzEnd = tikzStart >= 0 ? lines.findIndex((line, index) => index >= tikzStart && /^\s*\\end\{tikzpicture\}/.test(line)) : -1;
    if (tikzStart < 0 || tikzEnd < 0) return null;
    innerStart = Math.min(tikzStart + 1, tikzEnd);
    innerEnd = tikzEnd;
  }
  const captionArg = /\\caption\s*(?:\[[^\]]*\])?\s*\{/.exec(latex);
  let caption: string | undefined;
  if (captionArg) { const arg = readBraced(latex, captionArg.index + captionArg[0].length - 1); if (arg) caption = arg.content; }
  const label = /\\label\s*\{([^}]*)\}/.exec(latex)?.[1];
  const align = /\\raggedright\b/.test(latex) ? 'left' : /\\raggedleft\b/.test(latex) ? 'right' : 'center';
  const marginTop = /\\vspace\*?\{([^}]*)\}/.exec(latex)?.[1];
  const marginBottom = [...latex.matchAll(/\\vspace\*?\{([^}]*)\}/g)].at(-1)?.[1];
  const resize = unwrapPreviewResizebox(latex);
  const width = resize?.width && resize.width !== '!' ? resize.width : undefined;
  const height = resize?.height && resize.height !== '!' ? resize.height : undefined;
  const lock = resize ? (resize.height === '!' || !height) : true;
  const blockStartLine = (sourceText.slice(0, blockStart).match(/\n/g) || []).length;
  return {
    startLine: blockStartLine + innerStart,
    endLine: blockStartLine + innerEnd + 1,
    env,
    width,
    height,
    lock,
    align,
    marginTop,
    marginBottom: marginBottom && marginBottom !== marginTop ? marginBottom : undefined,
    caption,
    label,
    span: envMatch[1] === 'figure*',
  };
}
function renderFigurePreviewHtml(preview: VisualFigurePreview, latex: string, id: string) {
  const shape: VisualFigure = {
    env: preview.span ? 'figure*' : 'figure', path: '', width: preview.width, height: preview.height, lock: preview.lock,
    align: preview.align || 'center', marginTop: preview.marginTop, marginBottom: preview.marginBottom,
  };
  const caption = preview.caption ? `<figcaption class="ve-figure-caption ve-figure-preview-caption">${inlineToHtml(preview.caption)}</figcaption>` : '';
  return `<figure class="ve-block ve-figure ve-figure-preview${preview.span ? ' ve-figure-span' : ''}" contenteditable="false" data-kind="figure-preview" data-block-id="${id}" data-span="${preview.span ? 'true' : 'false'}" data-start-line="${preview.startLine}" data-end-line="${preview.endLine}" data-width="${attr(preview.width || '')}" data-height="${attr(preview.height || '')}" data-lock="${preview.lock !== false ? 'true' : 'false'}" data-align="${preview.align || 'center'}" data-margin-top="${attr(preview.marginTop || '')}" data-margin-bottom="${attr(preview.marginBottom || '')}" data-latex="${attr(latex)}">
    <div class="ve-figure-box" style="${attr(figureCss(shape))}">
      <div class="ve-figure-frame ve-figure-preview-frame" style="${attr(figureFrameCss(shape))}"><div class="ve-figure-preview-media"></div></div>
      ${caption}
    </div>
  </figure>`;
}
function figureCss(figure: VisualFigure) {
  const style: string[] = [];
  if (figure.width) style.push(`width:${tableCssLength(figure.width)}`);
  if (figure.align === 'left') style.push('margin-left:0;margin-right:auto');
  else if (figure.align === 'right') style.push('margin-left:auto;margin-right:0');
  else style.push('margin-left:auto;margin-right:auto');
  if (figure.marginTop) style.push(`margin-top:${tableCssLength(figure.marginTop)}`);
  if (figure.marginBottom) style.push(`margin-bottom:${tableCssLength(figure.marginBottom)}`);
  return style.join(';');
}
function figureFrameCss(figure: VisualFigure) {
  const style: string[] = [];
  if (figure.height) style.push(`height:${tableCssLength(figure.height)}`);
  return style.join(';');
}
function renderFigureHtml(figure: VisualFigure, id: string, projectId: string, document: string) {
  const src = `/api/projects/${encodeURIComponent(projectId)}/manuscript/figure?path=${encodeURIComponent(figure.path)}&doc=${encodeURIComponent(document)}`;
  const isPdf = /\.pdf$/i.test(figure.path);
  const image = isPdf
    ? `<object class="ve-figure-pdf-object" data="${src}" type="application/pdf" aria-label="${escapeHtml(figure.path)}"><span class="ve-figure-missing">${escapeHtml(figure.path)}</span></object>`
    : `<img class="ve-figure-img" src="${src}" alt="${escapeHtml(figure.path)}" draggable="false"/>`;
  return `<figure class="ve-block ve-figure${figure.span ? ' ve-figure-span' : ''}" contenteditable="false" data-kind="figure" data-block-id="${id}" data-span="${figure.span ? 'true' : 'false'}" data-align="${figure.align || 'center'}" data-width="${attr(figure.width || '')}" data-height="${attr(figure.height || '')}" data-lock="${figure.lock !== false ? 'true' : 'false'}" data-path="${attr(figure.path)}" data-label="${attr(figure.label || '')}" data-margin-top="${attr(figure.marginTop || '')}" data-margin-bottom="${attr(figure.marginBottom || '')}" data-caption="${attr(figure.caption || '')}">
    <div class="ve-figure-box" style="${attr(figureCss(figure))}">
      <div class="ve-figure-frame" style="${attr(figureFrameCss(figure))}">${image}</div>
      <figcaption class="ve-figure-caption" contenteditable="true" data-placeholder="Figure caption">${figure.caption ? inlineToHtml(figure.caption) : ''}</figcaption>
    </div>
  </figure>`;
}

// ---- Block parsing ----
const BLOCK_ENVS: Record<string, VisualBlockKind> = {
  figure: 'figure', 'figure*': 'figure', table: 'table', 'table*': 'table', center: 'table',
  equation: 'math', 'equation*': 'math', align: 'math', 'align*': 'math', gather: 'math', 'gather*': 'math',
  multline: 'math', 'multline*': 'math', eqnarray: 'math', 'eqnarray*': 'math', displaymath: 'math', math: 'math',
  itemize: 'list', enumerate: 'list', longtable: 'table', tabular: 'table',
};
const STATEMENT_ENVS = new Set([
  'definition', 'proposition', 'lemma', 'theorem', 'corollary', 'assumption',
  'proof', 'remark', 'example', 'claim', 'conjecture', 'axiom',
]);
function parseStatementEnv(latex: string, env: string): VisualStatement | null {
  const base = env.replace(/\*$/, '');
  if (!STATEMENT_ENVS.has(base)) return null;
  const open = `\\begin{${env}}`, close = `\\end{${env}}`;
  if (!latex.startsWith(open) || !latex.endsWith(close)) return null;
  const inner = latex.slice(open.length, latex.length - close.length);
  // Optional theorem titles and nested block environments need the raw view.
  if (/^\s*\[/.test(inner) || /\\begin\s*\{|\\end\s*\{|\n[ \t]*\n/.test(inner)) return null;
  const leading = /^\s*/.exec(inner)![0], trailing = /\s*$/.exec(inner)![0];
  const body = inner.slice(leading.length, inner.length - trailing.length);
  if (!body) return null;
  return { env, open: open + leading, close: trailing + close, body };
}
function findEnvEnd(text: string, start: number, env: string, limit: number) {
  const token = /\\begin\{([^}]+)\}|\\end\{([^}]+)\}/g;
  token.lastIndex = start;
  let depth = 1, match: RegExpExecArray | null;
  while ((match = token.exec(text))) {
    if (match.index >= limit) break;
    if (match[1] === env) depth++;
    else if (match[2] === env) { depth--; if (depth === 0) return match.index + match[0].length; }
  }
  return -1;
}
function headingAt(text: string, pos: number, limit: number) {
  const match = /^\\(chapter|section|subsection|subsubsection|paragraph|subparagraph)(\*?)/.exec(text.slice(pos, limit));
  if (!match) return null;
  const command = `\\${match[1]}${match[2]}`;
  let at = pos + match[0].length;
  at = skipWs(text, at);
  const short = readOptional(text, at);
  if (short) at = skipWs(text, short.end);
  const arg = readBraced(text, at);
  if (!arg) return null;
  let end = arg.end;
  let trailing = '';
  const after = skipWs(text, end);
  if (text.startsWith('\\label', after)) {
    const labelAt = skipWs(text, after + '\\label'.length);
    const label = readBraced(text, labelAt);
    if (label) { trailing = text.slice(after, label.end); end = label.end; }
  }
  return { end, command, title: arg.content, trailing, short: short?.content };
}
function includeAt(text: string, pos: number, limit: number) {
  const match = /^\\(input|include)\s*\{/.exec(text.slice(pos, limit));
  if (!match) return null;
  const arg = readBraced(text, pos + match[0].length - 1);
  if (!arg) return null;
  return { end: arg.end, name: arg.content.trim() };
}
function resolveInclude(current: string, name: string, files: Record<string, SourceText>) {
  const clean = name.replace(/\\/g, '/').replace(/^\.\//, '');
  const base = current.includes('/') ? current.slice(0, current.lastIndexOf('/') + 1) : '';
  const candidates = [base + clean, clean, base + clean + '.tex', clean + '.tex'].map(path => path.replace(/\/+/g, '/'));
  for (const candidate of candidates) if (Object.hasOwn(files, candidate)) return candidate;
  return null;
}
// Commands that only affect the document structure (title, contents, page
// breaks, bibliography commands) are not page text. Keep them as raw blocks so
// the visual editor does not display LaTeX source in place of the printed page.
function isStructuralParagraph(latex: string) {
  let rest = latex.replace(/(^|[^\\])%.*$/gm, '$1');
  const structural = [
    /\\(?:maketitle|tableofcontents|listoffigures|listoftables|appendix|clearpage|cleardoublepage|newpage|pagebreak|nopagebreak|noindent|centering|raggedright|raggedleft|phantomsection|bigskip|medskip|smallskip|vfill|hfill|hrulefill|dotfill|par)\b(?:\s*\[[^\]]*\])?/g,
    /\\(?:bibliographystyle|bibliography|nocite|label|pagenumbering)\s*\{[^}]*\}/g,
    /\\(?:vspace|hspace)\*?\s*\{[^}]*\}/g,
    /\\printbibliography(?:\s*\[[^\]]*\])?/g,
    /\\addcontentsline\s*\{[^}]*\}\s*\{[^}]*\}\s*\{[^}]*\}/g,
    /\\setlength\s*\{[^}]*\}\s*\{[^}]*\}/g,
    /\\addtocounter\s*\{[^}]*\}\s*\{[^}]*\}/g,
  ];
  for (const pattern of structural) rest = rest.replace(pattern, '');
  rest = rest.replace(/\\(?:[,;:!])/g, '').replace(/\s+/g, '');
  return rest === '' && /\\[A-Za-z]/.test(latex);
}
function parseParagraphEnd(text: string, pos: number, limit: number) {
  let depth = 0, i = pos;
  while (i < limit) {
    const c = text[i];
    if (c === '%' && (i === 0 || text[i - 1] !== '\\')) {
      const end = text.indexOf('\n', i);
      i = end < 0 || end >= limit ? limit : end; continue;
    }
    if (c === '\\') {
      if (i > pos && depth === 0 && (text.startsWith('\\begin{', i) || text.startsWith('\\begingroup% Papilot ', i) || text.startsWith('\\[', i))) {
        // Keep the command in the following block.
        return trimEndPos(text, pos, i, limit);
      }
      if (i > pos && depth === 0 && /^\\(chapter|section|subsection|subsubsection|paragraph|subparagraph)\b/.test(text.slice(i, Math.min(limit, i + 30)))) return trimEndPos(text, pos, i, limit);
      if (i > pos && depth === 0 && /^\\(input|include)\s*\{/.test(text.slice(i, Math.min(limit, i + 30)))) return trimEndPos(text, pos, i, limit);
      i++; continue;
    }
    if (c === '{') depth++;
    else if (c === '}') depth = Math.max(0, depth - 1);
    else if (c === '\n' && depth === 0) {
      let j = i + 1;
      while (j < limit && (text[j] === ' ' || text[j] === '\t' || text[j] === '\r')) j++;
      if (j < limit && text[j] === '\n') return trimEndPos(text, pos, i, limit);
    }
    i++;
  }
  return trimEndPos(text, pos, limit, limit);
}
function trimEndPos(text: string, start: number, end: number, limit: number) {
  while (end > start && /\s/.test(text[end - 1])) end--;
  return end;
}
function parseListBlock(latex: string, listKind: 'itemize' | 'enumerate'): string[] {
  const inner = latex.replace(/^\\begin\{(?:itemize|enumerate)\}/, '').replace(/\\end\{(?:itemize|enumerate)\}\s*$/, '');
  return inner.split(/\\item\b/).slice(1).map(item => item.trim()).filter(Boolean);
}
function renderBlockHtml(block: VisualBlock, projectId: string, document: string) {
  const id = attr(block.id);
  if (block.kind === 'heading') {
    const level = block.command?.replace(/\\/, '').replace('*', '') || 'section';
    const size = level === 'chapter' ? 'h1' : level === 'section' ? 'h2' : level === 'subsection' ? 'h3' : 'h4';
    return `<${size} class="ve-block ve-heading" data-kind="heading" data-block-id="${id}" data-command="${attr(block.command || '\\section')}" data-trailing="${attr(block.trailing || '')}">${inlineToHtml(block.latex)}</${size}>`;
  }
  if (block.kind === 'math') {
    const body = mathBody(block.latex);
    return `<div class="ve-block ve-math-block" contenteditable="false" data-kind="math" data-block-id="${id}" data-latex="${attr(block.latex)}">${mathHtml(body, true)}</div>`;
  }
  if (block.kind === 'figure' && block.figure) return renderFigureHtml(block.figure, block.id, projectId, document);
  if (block.kind === 'figure-preview' && block.preview) return renderFigurePreviewHtml(block.preview, block.latex, block.id);
  if (block.kind === 'table' && block.table) return renderTableHtml(block.table, block.id);
  if (block.kind === 'list') {
    const items = parseListBlock(block.latex, block.listKind || 'itemize');
    const tag = block.listKind === 'enumerate' ? 'ol' : 'ul';
    return `<${tag} class="ve-block ve-list" data-kind="list" data-list-kind="${block.listKind || 'itemize'}" data-block-id="${id}" contenteditable="true">${items.map(item => `<li>${inlineToHtml(item)}</li>`).join('')}</${tag}>`;
  }
  if (block.kind === 'statement' && block.statement) return `<div class="ve-block ve-statement" contenteditable="true" data-kind="statement" data-block-id="${id}" data-env="${attr(block.statement.env)}" data-statement-latex="${attr(block.latex)}">${inlineToHtml(block.statement.body)}</div>`;
  if (block.kind === 'raw') return `<pre class="ve-block ve-raw" contenteditable="false" data-kind="raw" data-block-id="${id}" data-latex="${attr(block.latex)}">${escapeHtml(block.latex)}</pre>`;
  if (block.kind === 'comment') return `<div class="ve-block ve-comment" contenteditable="false" data-kind="comment" data-block-id="${id}" data-latex="${attr(block.latex)}" hidden></div>`;
  return `<p class="ve-block ve-paragraph" data-kind="paragraph" data-block-id="${id}">${inlineToHtml(block.latex)}</p>`;
}
function mathBody(latex: string) {
  const trimmed = latex.trim();
  if (trimmed.startsWith('\\[') && trimmed.endsWith('\\]')) return trimmed.slice(2, -2);
  if (trimmed.startsWith('$$') && trimmed.endsWith('$$')) return trimmed.slice(2, -2);
  const env = /^\\begin\{(equation\*?|align\*?|gather\*?|multline\*?|eqnarray\*?|displaymath|math)\}/.exec(trimmed);
  if (env) {
    const end = `\\end{${env[1]}}`;
    return trimmed.slice(env[0].length, trimmed.toLowerCase().endsWith(end.toLowerCase()) ? -end.length : undefined);
  }
  return trimmed;
}

export function parseVisualDocument(main: string, sources: Record<string, SourceText>): ParsedVisualDocument {
  const files: Record<string, VisualFileState> = {};
  const allBlocks: VisualBlock[] = [];
  const perFile = new Map<string, VisualBlock[]>();
  const parsing = new Set<string>();
  let seq = 0;
  const addBlock = (block: Omit<VisualBlock, 'id'> & { id?: string }) => {
    const full = { ...block, id: block.id || `b${++seq}` } as VisualBlock;
    allBlocks.push(full);
    if (!perFile.has(full.file)) perFile.set(full.file, []);
    perFile.get(full.file)!.push(full);
    return full;
  };
  const parseFile = (file: string) => {
    const source = sources[file];
    if (!source || parsing.has(file)) return;
    parsing.add(file);
    const text = source.text;
    let bodyStart = 0, bodyEnd = text.length;
    if (file === main) {
      const begin = /\\begin\{document\}/.exec(text);
      if (begin) bodyStart = begin.index + begin[0].length;
      const end = text.lastIndexOf('\\end{document}');
      if (end >= bodyStart) bodyEnd = end;
    }
    let pos = bodyStart;
    const advance = () => { if (pos < bodyEnd && /\s/.test(text[pos])) { while (pos < bodyEnd && /\s/.test(text[pos])) pos++; return true; } return false; };
    while (pos < bodyEnd) {
      if (/\s/.test(text[pos])) { pos++; continue; }
      if (text.startsWith('\\begingroup% Papilot ', pos)) {
        const end = text.indexOf(pagedEnd, pos);
        if (end >= pos && end < bodyEnd) {
          const latex = text.slice(pos, end + pagedEnd.length);
          const short = shortTable(latex), parsed = short && parseTableEnv(short);
          if (parsed) {
            parsed.model.paged = latex.startsWith('\\begingroup% Papilot supertabular') ? 'supertabular' : 'longtable';
            addBlock({ file, start: pos, end: pos + latex.length, kind: 'table', table: parsed.model, latex });
            pos += latex.length;
            continue;
          }
        }
      }
      if (text.startsWith('\\begin{', pos)) {
        const envMatch = /^\\begin\{([^}]+)\}/.exec(text.slice(pos, Math.min(bodyEnd, pos + 100)));
        if (!envMatch) { pos++; continue; }
        const end = findEnvEnd(text, pos + envMatch[0].length, envMatch[1], bodyEnd);
        if (end < 0) { pos++; continue; }
        const latex = text.slice(pos, end);
        const statement = parseStatementEnv(latex, envMatch[1]);
        const kind = BLOCK_ENVS[envMatch[1]] || (statement ? 'statement' : 'raw');
        let block: Omit<VisualBlock, 'id'> = { file, start: pos, end, kind, latex };
        if (kind === 'statement' && statement) {
          block = { ...block, statement };
        } else if (kind === 'table') {
          const parsed = parseTableEnv(latex);
          if (parsed) { block = { ...block, kind: 'table', table: parsed.model, latex }; }
          else block = { ...block, kind: 'raw', latex };
        } else if (kind === 'figure') {
          const parsed = parseFigureEnv(latex);
          if (parsed) block = { ...block, figure: parsed.figure };
          else {
            const preview = parseFigurePreview(latex, text, pos);
            block = preview ? { ...block, kind: 'figure-preview', preview } : { ...block, kind: 'raw' };
          }
        } else if (kind === 'list') {
          block = { ...block, listKind: envMatch[1] === 'enumerate' ? 'enumerate' : 'itemize' };
        }
        addBlock(block);
        pos = end; continue;
      }
      if (text.startsWith('\\[', pos)) {
        const end = text.indexOf('\\]', pos + 2);
        if (end >= 0 && end < bodyEnd) { addBlock({ file, start: pos, end: end + 2, kind: 'math', latex: text.slice(pos, end + 2) }); pos = end + 2; continue; }
      }
      if (text.startsWith('$$', pos)) {
        const end = text.indexOf('$$', pos + 2);
        if (end >= 0 && end < bodyEnd) { addBlock({ file, start: pos, end: end + 2, kind: 'math', latex: text.slice(pos, end + 2) }); pos = end + 2; continue; }
      }
      const include = includeAt(text, pos, bodyEnd);
      if (include) {
        const target = resolveInclude(file, include.name, sources);
        if (target && !parsing.has(target)) {
          // Keep the inclusion itself in the parent's block sequence. If it
          // lives in a whitespace gap, inserting a paragraph can erase it.
          addBlock({ file, start: pos, end: include.end, kind: 'raw', latex: text.slice(pos, include.end) });
          if (!files[target]) parseFile(target);
          pos = include.end;
          continue;
        }
      }
      const heading = headingAt(text, pos, bodyEnd);
      if (heading) {
        const title = heading.title;
        addBlock({ file, start: pos, end: heading.end, kind: 'heading', latex: title, command: heading.command, trailing: heading.trailing });
        pos = heading.end; continue;
      }
      const end = parseParagraphEnd(text, pos, bodyEnd);
      if (end <= pos) { pos++; continue; }
      const paragraph = text.slice(pos, end);
      const group = tableRegion(paragraph);
      const standalone = group && (group.layout?.prefixStart === 0 || paragraph.startsWith('\\resizebox')) &&
        /^\s*\}$/.test(paragraph.slice(group.end)) ? parseTableEnv(paragraph) : null;
      if (standalone) addBlock({ file, start: pos, end, kind: 'table', table: standalone.model, latex: paragraph });
      else if (!paragraph.replace(/(^|[^\\])%.*$/gm, '$1').trim()) addBlock({ file, start: pos, end, kind: 'comment', latex: paragraph });
      else {
        const graphic = /^(?:\\(?:includegraphics|makebox|raisebox|hspace)\b)/.test(paragraph) && findIncludegraphics(paragraph).length;
        addBlock({ file, start: pos, end, kind: graphic || isStructuralParagraph(paragraph) ? 'raw' : 'paragraph', latex: paragraph });
      }
      pos = end;
    }
    if (!files[file]) {
      const fileBlocks = (perFile.get(file) || []).filter(block => block.file === file).sort((a, b) => a.start - b.start);
      if (!fileBlocks.length) {
        if (file === main) {
          const endIndex = text.lastIndexOf('\\end{document}');
          const at = endIndex >= 0 ? endIndex : text.length;
          files[file] = { text, revision: source.revision, filesBlocks: [], prefix: text.slice(0, at), gaps: [], suffix: text.slice(at) };
        } else {
          files[file] = { text, revision: source.revision, filesBlocks: [], prefix: text, gaps: [], suffix: '' };
        }
      } else {
        const gaps: string[] = [];
        for (let i = 0; i + 1 < fileBlocks.length; i++) gaps.push(text.slice(fileBlocks[i].end, fileBlocks[i + 1].start));
        files[file] = {
          text, revision: source.revision, filesBlocks: fileBlocks.map(block => ({ id: block.id, start: block.start, end: block.end })),
          prefix: text.slice(0, fileBlocks[0].start), gaps, suffix: text.slice(fileBlocks[fileBlocks.length - 1].end),
        };
      }
    }
    parsing.delete(file);
  };
  parseFile(main);
  const mainSource = sources[main]?.text || '';
  const twoColumn = /\\documentclass\s*(?:\[[^\]]*\b)?twocolumn\b/.test(mainSource) || /\\twocolumn\b/.test(mainSource);
  return { main, files, blocks: allBlocks, twoColumn };
}

export function embeddedGraphics(block: VisualBlock) {
  if (block.kind !== 'raw' || !block.latex.includes('\\includegraphics') ||
      /^\\begin\{(?:verbatim\*?|lstlisting|minted)\}/.test(block.latex)) return [];
  return findIncludegraphics(block.latex).map((image, index) => ({ image, index, id: `${block.id}-image-${index}` }));
}

export function renderVisualDocument(parsed: ParsedVisualDocument, blocks: VisualBlock[], projectId: string) {
  return blocks.map(block => {
    const html = renderBlockHtml(block, projectId, parsed.main);
    // Keep the whole source of a composite intact. These hit areas are
    // siblings so a clipped/transparent raw block cannot eat their gestures.
    const overlays = embeddedGraphics(block).map(({ id, image, index }) => {
      const align = buildFigureModel(block.latex, image.start, '')?.align;
      const figure = renderFigureHtml({ env: 'figure', path: image.path, align }, id, projectId, parsed.main);
      return figure.replace('<figure ', `<figure data-owner="${attr(block.id)}" data-image-index="${index}" `);
    });
    return [html, ...overlays].join('\n');
  }).join('\n');
}

export function rebuildFileWithRanges(file: string, state: VisualFileState, blocks: VisualBlock[]) {
  const own = blocks.filter(block => block.file === file);
  const ranges: Record<string, { start: number; end: number }> = {};
  if (!state.filesBlocks.length) {
    if (!own.length) return { text: state.prefix + state.suffix, ranges };
    const content = own.map(block => block.latex.trim()).filter(Boolean).join('\n\n');
    if (!content) return { text: state.prefix + state.suffix, ranges };
    const prefix = state.prefix;
    const separator = prefix && !prefix.endsWith('\n') ? '\n\n' : prefix.endsWith('\n\n') ? '' : prefix ? '\n' : '';
    let out = prefix + separator, first = true;
    for (const block of own) {
      const latex = block.latex.trim();
      if (!latex) continue;
      if (!first) out += '\n\n';
      const start = out.length;
      out += latex;
      ranges[block.id] = { start, end: out.length };
      first = false;
    }
    return { text: out + (state.suffix ? '\n' : '') + state.suffix, ranges };
  }
  const original = new Map(state.filesBlocks.map((block, index) => [block.id, index]));
  let out = state.prefix;
  for (let i = 0; i < own.length; i++) {
    const block = own[i], index = original.get(block.id);
    if (i > 0) {
      const prev = original.get(own[i - 1].id);
      if (prev !== undefined && index !== undefined && prev + 1 === index) out += state.gaps[prev] ?? '\n\n';
      else out += '\n\n';
    }
    const start = out.length;
    out += block.latex.trim();
    ranges[block.id] = { start, end: out.length };
  }
  out += state.suffix;
  return { text: out, ranges };
}
export function rebuildFile(file: string, state: VisualFileState, blocks: VisualBlock[]) {
  return rebuildFileWithRanges(file, state, blocks).text;
}

// Preview and Save use one source snapshot. Recompute offsets after package
// insertion and block moves, keeping the same IDs as the live editing DOM.
export function visualDraft(parsed: ParsedVisualDocument, nextBlocks: VisualBlock[], twoColumn: boolean) {
  const textNeeds = (...patterns: RegExp[]) => nextBlocks.some(block => patterns.some(pattern => pattern.test(block.latex)));
  const needsPackages: string[] = [];
  for (const env of ['longtable', 'supertabular']) {
    if (nextBlocks.some(block => block.latex.startsWith('\\begingroup% Papilot ' + env))) needsPackages.push(env);
  }
  if (textNeeds(/\\includegraphics\b|\\resizebox\b/)) needsPackages.push('graphicx');
  if (textNeeds(/\\toprule\b|\\midrule\b|\\bottomrule\b/)) needsPackages.push('booktabs');
  if (textNeeds(/\\multirow\b/)) needsPackages.push('multirow');
  if (textNeeds(/\\papilotulhl\b|\\textcolor\b|\\colorbox\b|\\cellcolor\b|\\arrayrulecolor\b|\\sethlcolor\b/)) needsPackages.push('xcolor');
  if (textNeeds(/\\sethlcolor\b|\\hl\b/)) needsPackages.push('soul');
  if (textNeeds(/\\cellcolor\b|\\arrayrulecolor\b/)) needsPackages.push('colortbl');
  if (textNeeds(/\\arraybackslash\b|\\dimexpr[^{}]*\\arrayrulewidth\b/)) needsPackages.push('array');
  const editedUses = (pattern: RegExp) => nextBlocks.some(block => pattern.test(block.latex) &&
    (block.start < 0 || block.latex !== parsed.files[block.file]?.text.slice(block.start, block.end)));
  const hasNewUnderline = editedUses(/\\(?:uline|papilotulhl)\s*\{/);
  const hasNewItalic = editedUses(/\\papilotit\s*\{/);
  const allSource = nextBlocks.map(block => block.latex).join('\n');
  const files: ParsedVisualDocument['files'] = {};
  const blocks = nextBlocks.map(block => ({ ...block }));
  for (const [file, state] of Object.entries(parsed.files)) {
    let prefix = state.prefix;
    if (file === parsed.main) {
      if (needsPackages.length) prefix = ensurePackages(prefix, needsPackages);
      prefix = ensureHighlightSupport(prefix, allSource);
      if (hasNewUnderline) prefix = ensureUnderlineSupport(prefix, textNeeds(/\\papilotulhl\s*\{/));
      if (hasNewItalic) prefix = ensureItalicSupport(prefix);
      if (allSource.includes('\\papilotbreak')) prefix = ensureCellBreakSupport(prefix);
      if (twoColumn !== parsed.twoColumn) {
        prefix = prefix.replace(/^(\\documentclass\s*)(?:\[([^\]]*)\])?/m, (_, command, options = '') => {
          const keep = options.split(',').map((s: string) => s.trim()).filter((s: string) => s && !/^(?:one|two)column$/.test(s));
          return command + '[' + [...keep, twoColumn ? 'twocolumn' : 'onecolumn'].join(',') + ']';
        });
      }
    }
    const { text, ranges } = rebuildFileWithRanges(file, { ...state, prefix }, blocks);
    files[file] = { ...state, text, prefix };
    for (const block of blocks) {
      if (block.file !== file) continue;
      const range = ranges[block.id];
      block.start = range?.start ?? -1;
      block.end = range?.end ?? -1;
      if (block.preview && range) block.preview = parseFigurePreview(block.latex, text, range.start) ?? block.preview;
    }
  }
  return { main: parsed.main, files, blocks, twoColumn };
}

export function ensurePackages(text: string, packages: string[]) {
  const wanted = packages.filter(name => !new RegExp(`\\\\usepackage(?:\\[[^\\]]*\\])?\\{[^}]*\\b${name}\\b`).test(text));
  if (!wanted.length) return text;
  const insert = wanted.map(name => `\\usepackage{${name}}`).join('\n') + '\n';
  const docLine = /\\documentclass(?:\[[^\]]*\])?\{[^}]+\}\s*/.exec(text);
  if (docLine) return text.slice(0, docLine.index + docLine[0].length) + insert + text.slice(docLine.index + docLine[0].length);
  const begin = text.indexOf('\\begin{document}');
  if (begin >= 0) return text.slice(0, begin) + insert + text.slice(begin);
  return insert + text;
}
// Earlier builds saved soul highlights inside section titles and captions,
// where soul's moving-argument handling breaks hyperref's TOC and bookmarks.
// Convert those occurrences to \colorbox, which is safe in those arguments.
export function migrateMovingHighlights(text: string) {
  const moving = /\\(?:part|chapter|section|subsection|subsubsection|paragraph)\*?\s*(?=\{)|\\caption\*?\s*(?:\[[^\]]*\])?\s*(?=\{)/g;
  const convert = (content: string) => {
    let out = '', at = 0;
    const pattern = /\{\\sethlcolor\{papilotbg([0-9A-Fa-f]{6})\}\\hl\s*/g;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(content))) {
      const arg = readBraced(content, match.index + match[0].length);
      if (!arg || content[arg.end] !== '}') continue;
      out += content.slice(at, match.index) + `\\colorbox[HTML]{${match[1].toUpperCase()}}{${arg.content}}`;
      at = arg.end + 1;
      pattern.lastIndex = at;
    }
    return at ? out + content.slice(at) : content;
  };
  let out = '', last = 0, match: RegExpExecArray | null;
  while ((match = moving.exec(text))) {
    const open = match.index + match[0].length;
    const arg = readBraced(text, open);
    if (!arg) continue;
    moving.lastIndex = arg.end;
    const converted = convert(arg.content);
    if (converted === arg.content) continue;
    out += text.slice(last, open) + '{' + converted + '}';
    last = arg.end;
  }
  return last ? out + text.slice(last) : text;
}
// Chinese templates often map italics to upright Kai and lack a bold italic
// face. Slant only the selected CJK glyphs, keeping Latin italics native.
function ensureItalicSupport(prefix: string) {
  if (/\\(?:DeclareRobustCommand|newcommand|providecommand)\s*\{\\papilotit\}/.test(prefix)) return prefix;
  const italic = String.raw`\DeclareRobustCommand{\papilotit}[1]{{\ifdefined\addCJKfontfeatures\addCJKfontfeatures{ItalicFont=*,ItalicFeatures={FakeSlant=0.2},BoldItalicFont=*,BoldItalicFeatures={FakeSlant=0.2,FakeBold=2}}\fi\textit{#1}}}
\IfPackageLoadedT{hyperref}{\pdfstringdefDisableCommands{\def\papilotit#1{#1}}}`;
  return prefix.replace('\\begin{document}', () => italic + '\n\\begin{document}');
}
// Allow a plain word in a narrow fixed-width cell to break between characters
// instead of sticking out of the table.
function ensureCellBreakSupport(prefix: string) {
  if (/\\DeclareRobustCommand\s*\{\\papilotbreak\}/.test(prefix)) return prefix;
  const macro = String.raw`\makeatletter\DeclareRobustCommand{\papilotbreak}[1]{\@tfor\papilot@char:=#1\do{\papilot@char\allowbreak}}\makeatother`;
  const begin = prefix.indexOf('\\begin{document}');
  return begin < 0 ? prefix : prefix.slice(0, begin) + macro + '\n' + prefix.slice(begin);
}
// Resolve the typesetting engine after the document class and user packages
// have loaded. xeCJKfntef supplies character breaks for unspaced CJK runs.
function ensureUnderlineSupport(prefix: string, shaded: boolean) {
  const setup = String.raw`\IfPackageLoadedTF{xeCJK}{\usepackage{xeCJKfntef}}{\IfPackageLoadedF{ulem}{\usepackage[normalem]{ulem}}}`;
  const bookmarks = String.raw`\IfPackageLoadedT{hyperref}{\pdfstringdefDisableCommands{\def\uline#1{#1}\def\papilotulhl#1#2{#2}}}`;
  const combined = String.raw`\DeclareRobustCommand{\papilotulhl}[2]{\bgroup\markoverwith{\rlap{\color[HTML]{#1}\rule[-.27em]{.16em}{1.12em}}\rule[-.2em]{.16em}{.04em}}\ULon{#2}}`;
  const lines: string[] = [];
  if (!prefix.includes(setup) && !/\\usepackage(?:\[[^\]]*\])?\{[^}]*\bxeCJKfntef\b/.test(prefix)) lines.push(setup);
  if (shaded && !prefix.includes(combined)) lines.push(combined);
  if (!prefix.includes(bookmarks)) lines.push(bookmarks);
  if (!lines.length) return prefix;
  const begin = prefix.indexOf('\\begin{document}');
  if (begin < 0) return prefix;
  return prefix.slice(0, begin) + lines.join('\n') + '\n' + prefix.slice(begin);
}
export function ensureHighlightSupport(text: string, source = text) {
  const colors = [...new Set([...source.matchAll(/\\sethlcolor\{papilotbg([0-9A-Fa-f]{6})\}/g)].map(match => match[1].toUpperCase()))];
  if (!colors.length) return text;
  const setup = colors
    .filter(hex => !new RegExp(`\\\\definecolor\\{${highlightColorName(hex)}\\}`).test(text))
    .map(hex => `\\definecolor{${highlightColorName(hex)}}{HTML}{${hex}}`);
  if (!/\\soulregister\s*\{\\underline\}/.test(text)) setup.push('\\soulregister{\\underline}{1}');
  // soul's \hl breaks hyperref's PDF-string processing of section titles and
  // captions. Tell hyperref to strip the highlight commands from bookmarks.
  if (!/\\pdfstringdefDisableCommands\s*\{\s*\\def\\hl\b/.test(text)) {
    setup.push('\\makeatletter\\@ifpackageloaded{hyperref}{\\pdfstringdefDisableCommands{\\def\\hl#1{#1}\\let\\sethlcolor\\@gobble}}{}\\makeatother');
  }
  if (!setup.length) return text;
  const insert = setup.join('\n') + '\n';
  const begin = text.indexOf('\\begin{document}');
  return begin >= 0 ? text.slice(0, begin) + insert + text.slice(begin) : insert + text;
}

// ---- DOM serialization of table / figure / list blocks ----
// A percent entered in a cell is data. A TeX comment here would swallow the
// remaining columns and the row terminator on serialization. A newline from
// Shift+Enter becomes a visual line break, saved as \shortstack by cellText.
export function cellInputHtml(value: string) {
  return value.split(/\r?\n/)
    .map(line => inlineToHtml(line.replace(/(\\*)%/g, (_, slashes: string) => slashes + (slashes.length % 2 ? '%' : '\\%'))))
    .join('<br>');
}
// The editable text of a cell for the Shift+Enter-capable input.
export function cellInputValue(latex: string) {
  const trimmed = latex.trim();
  const stack = /^\\shortstack\s*(?:\[[^\]]*\])?\s*\{/.exec(trimmed);
  const body = stack && trimmed.endsWith('}') ? trimmed.slice(stack[0].length, -1) : trimmed;
  return body.replace(/\s*\\\\\s*/g, '\n');
}

export function cellText(cell: HTMLTableCellElement, includeStyle = true) {
  if (!cell.textContent?.trim() && !cell.querySelector('[data-latex]')) return '';
  const hasBreak = Boolean(cell.querySelector('br'));
  const underline = cell.dataset.underline === 'true' || cell.style.textDecoration.includes('underline');
  const raw = domToLatex(cell, { underline: includeStyle && underline }).replace(/\s+/g, ' ').trim();
  if (!raw) return '';
  if (!hasBreak) return raw;
  return /^\\shortstack\s*(?:\[[^\]]*\])?\s*\{[\s\S]*\}$/.test(raw) ? raw : `\\shortstack{${raw}}`;
}
function readTableCell(cell: HTMLTableCellElement): VisualTableCell {
  const alignments: ('left' | 'center' | 'right')[] = ['left', 'center', 'right'];
  const bg = cell.dataset.bg || (cell.style.backgroundColor ? colorToHex(cell.style.backgroundColor) : undefined);
  const color = cell.dataset.color || (cell.style.color ? '#' + colorToHex(cell.style.color) : undefined);
  const cellBorders: NonNullable<VisualTableCell['borders']> = {};
  for (const side of ['top', 'bottom', 'left', 'right'] as const) {
    const raw = cell.dataset[`border${side[0].toUpperCase()}${side.slice(1)}`];
    if (raw === '1') cellBorders[side] = true;
    else if (raw === '0') cellBorders[side] = false;
  }
  return {
    latex: currentMerge(cell) ?? cellText(cell), colspan: cell.colSpan, rowspan: cell.rowSpan,
    align: cell.dataset.align as VisualTableCell['align'] || (cell.style.textAlign && alignments.includes(cell.style.textAlign as any) ? cell.style.textAlign as VisualTableCell['align'] : undefined),
    valign: cell.dataset.valign as VisualTableCell['valign'] || (cell.style.verticalAlign && ['top', 'middle', 'bottom'].includes(cell.style.verticalAlign) ? cell.style.verticalAlign as VisualTableCell['valign'] : undefined),
    bg: bg ? (bg.startsWith('#') ? bg : '#' + bg) : undefined,
    color, sourceColor: cell.dataset.sourceColor,
    font: cell.dataset.font || undefined, size: cell.dataset.size || undefined,
    bold: cell.dataset.bold === 'true' || cell.style.fontWeight === '700' || cell.style.fontWeight === 'bold' || undefined,
    italic: cell.dataset.italic === 'true' || cell.style.fontStyle === 'italic' || undefined,
    ...(Object.keys(cellBorders).length ? { borders: cellBorders } : {}),
  };
}
export function serializeTableDom(blockEl: HTMLElement, base?: VisualTable): VisualTable {
  const tableEl = blockEl.querySelector<HTMLTableElement>('table');
  const captionEl = blockEl.querySelector<HTMLElement>('.ve-table-caption');
  const label = blockEl.dataset.label || '';
  const caption = captionEl ? editableLatex(captionEl, { movingArg: true }) : '';
  const env = (blockEl.dataset.env || 'table') as string;
  const tableEnv = env === 'table*' ? 'tabular' : base?.env || 'tabular';
  const booktabs = blockEl.dataset.booktabs === 'true';
  const fit = (blockEl.dataset.fit || '') as VisualTable['fit'];
  const scale = blockEl.dataset.scale || undefined;
  const equal = blockEl.dataset.equal === 'true';
  const span = blockEl.dataset.span === 'true';
  const borders = {
    top: tableEl?.dataset.borderTop === '1', bottom: tableEl?.dataset.borderBottom === '1',
    left: tableEl?.dataset.borderLeft === '1', right: tableEl?.dataset.borderRight === '1',
    innerH: tableEl?.dataset.borderInnerH === '1', innerV: tableEl?.dataset.borderInnerV === '1',
    style: blockEl.dataset.borderStyle || 'solid', width: blockEl.dataset.borderWidth || '1px', color: blockEl.dataset.borderColor ?? '#444444',
  };
  const rows: VisualTableRow[] = [];
  let gridCols = 0;
  if (tableEl) {
    const domRows = Array.from(tableEl.rows);
    const occupied: boolean[][] = domRows.map(() => []);
    const coveredMerges = new Map<number, Map<number, VisualTableCell>>();
    for (let r = 0; r < domRows.length; r++) {
      let col = 0;
      const row: VisualTableRow = { cells: [] };
      rows.push(row);
      // HTML omits cells covered by a previous row. TeX needs placeholders
      // for those columns, but a multicolumn already consumes its full span.
      const skipRowSpans = () => {
        while (occupied[r][col]) {
          // One placeholder across the full width keeps the preamble's
          // vertical rules from reappearing inside a merged rectangle.
          const merge = coveredMerges.get(r)?.get(col);
          if (merge) {
            row.cells.push({ latex: '', colspan: merge.colspan, rowspan: 1,
              borders: { left: merge.borders?.left, right: merge.borders?.right } });
            col += merge.colspan;
            continue;
          }
          // A covered TeX slot can still specify a colour, partial rule
          // or a multicolumn spanning the same area as the row above.
          const original = base?.rows[r]?.cells[row.cells.length];
          const placeholder = original && coveredPlaceholder(occupied[r], col, original)
            ? original : { latex: '', colspan: 1, rowspan: 1 };
          row.cells.push(placeholder);
          col += placeholder.colspan;
        }
      };
      for (const cell of Array.from(domRows[r].cells)) {
        skipRowSpans();
        const colspan = Math.max(1, cell.colSpan || 1), rowspan = Math.max(1, cell.rowSpan || 1);
        for (let rr = 0; rr < rowspan; rr++) for (let cc = 0; cc < colspan; cc++) {
          if (!occupied[r + rr]) occupied[r + rr] = [];
          occupied[r + rr][col + cc] = true;
        }
        const parsed = readTableCell(cell);
        if (cell.dataset.merge && !parsed.latex.startsWith(mergePrefix) && (rowspan > 1 || colspan > 1)) {
          // The text was replaced. Keep the new value in the first slot
          // and retain the span for rule clipping, never the old values.
          const slots = Array.from({ length: rowspan * colspan }, (_, i) =>
            ({ latex: i === 0 ? parsed.latex : '', colspan: 1, rowspan: 1 }));
          parsed.latex = mergeTableCells(slots, rowspan, colspan);
        }
        if (parsed.latex.startsWith(mergePrefix)) {
          for (let rr = r + 1; rr < r + rowspan; rr++) {
            if (!coveredMerges.has(rr)) coveredMerges.set(rr, new Map());
            coveredMerges.get(rr)!.set(col, parsed);
          }
        }
        row.cells.push(parsed);
        gridCols = Math.max(gridCols, col + colspan);
        col += colspan;
      }
      skipRowSpans();
      // In a one-column table the entire covered row would be an empty
      // string and disappear on reparse. Give it an explicit TeX slot.
      if (row.cells.length === 1 && coveredMerges.get(r)?.has(0) && row.cells[0].colspan === 1) {
        row.cells[0].align = 'center';
      }
      const domRow = domRows[r];
      const spacing = domRow.dataset.spacing || undefined;
      const height = domRow.dataset.height || (!spacing && domRow.style.height ? cssLengthToLatex(domRow.style.height) : '');
      if (height) row.height = height;
      if (spacing) row.spacing = spacing;
    }
  }
  const columns: VisualTable['columns'] = [];
  const colEls = tableEl ? Array.from(tableEl.querySelectorAll<HTMLTableColElement>('colgroup col')) : [];
  for (let c = 0; c < gridCols; c++) {
    const colEl = colEls[c];
    const alignChar = colEl?.dataset.align as 'l' | 'c' | 'r' | undefined;
    columns.push({ align: alignChar || (base?.columns?.[c]?.align ?? 'c'), width: colEl?.dataset.width || undefined });
  }
  const borderSpec = buildColSpec(columns, borders, base?.colSpec || '');
  const storedOuter = (blockEl.dataset.outer as VisualTable['outer']) || base?.outer || 'table';
  // Unchecking "Span both columns" must also turn an original table* float
  // back into a single-column table.
  const outer = !span && storedOuter === 'table*' ? 'table' : storedOuter;
  return {
    env: env === 'tabular*' || env === 'tabularx' || env === 'longtable' ? env : tableEnv,
    width: blockEl.dataset.width || undefined,
    height: blockEl.dataset.tableHeight !== undefined ? (blockEl.dataset.tableHeight || undefined) : base?.height,
    outer, placement: base?.placement, layout: blockEl.dataset.layoutPrefix || base?.layout,
    fontSize: blockEl.dataset.fontSize || base?.fontSize || undefined,
    colSpec: borderSpec,
    columns, rows, caption, label: label || undefined,
    centering: blockEl.dataset.centering !== 'false', booktabs, span, fit, scale, equal, borders,
  };
}
function buildColSpec(columns: VisualTable['columns'], borders: NonNullable<VisualTable['borders']>, original: string) {
  if (!columns.length) return original;
  let spec = '';
  const barsV = !borders.innerV ? '' : '|';
  const outerL = borders.left ? '|' : '';
  const outerR = borders.right ? '|' : '';
  const originalChars = original.replace(/[^lcrpmbX]/g, '');
  // Keep edge spacing modifiers such as @{} on both ends of the column spec.
  const prefix = /^(?:\s*(?:@\{[^}]*\}|!\{[^}]*\}))+/.exec(original)?.[0].trim() || '';
  const suffix = /(?:\s*(?:@\{[^}]*\}|!\{[^}]*\}))+\s*$/.exec(original)?.[0].trim() || '';
  return prefix + outerL + columns.map((col, index) => {
    const char = col.width
      ? (() => {
          const width = cssLengthToLatex(col.width);
          if (col.align === 'c') return `>{\\centering\\arraybackslash}p{${width}}`;
          if (col.align === 'r') return `>{\\raggedleft\\arraybackslash}p{${width}}`;
          return `p{${width}}`;
        })()
      : (col.align || originalChars[index] || 'c');
    return (index > 0 ? barsV : '') + char;
  }).join('') + outerR + suffix;
}
function cssLengthToLatex(css: string) {
  const value = css.trim();
  if (value.endsWith('%')) {
    const factor = Number(value.slice(0, -1)) / 100;
    return `${Math.round(factor * 1000) / 1000}\\linewidth`;
  }
  if (/^[\d.]+px$/.test(value)) {
    const pt = Number(value.slice(0, -2)) * 0.75;
    return `${Math.round(pt * 100) / 100}pt`;
  }
  return value;
}
function wrapCellFormatting(cell: VisualTableCell, content: string) {
  let out = cell.underline ? underlineText(content) : content;
  if (cell.bold) out = `\\textbf{${out}}`;
  if (cell.italic) out = italicText(out);
  if (cell.font) out = `${fontCommand(cell.font)}{${out}}`;
  if (cell.size) out = fontSizeWrap(cell.size, out);
  if (cell.color) out = textColor(out, cell.color, cell.sourceColor);
  if (cell.bg) out = `\\cellcolor[HTML]{${colorToHex(cell.bg)}} ${out}`;
  return out;
}
export function serializeTableLatex(table: VisualTable) {
  const env = table.env;
  const borders = table.borders || {};
  const alignChar = (value?: string) => value === 'left' ? 'l' : value === 'right' ? 'r' : 'c';
  const rowEntries = table.rows.map(row => {
    let col = 0;
    return row.cells.map(cell => {
      const span = Math.max(1, cell.colspan);
      const entry = { cell, start: col, end: col + span - 1 };
      col += span;
      return entry;
    });
  });
  const gridCols = Math.max(1, table.columns.length, ...rowEntries.map(entries => entries.reduce((max, entry) => Math.max(max, entry.end + 1), 0)));
  const cellsAt = (rowIndex: number, col: number) => rowEntries[rowIndex]?.find(entry => entry.start <= col && col <= entry.end);
  const cellAt = (rowIndex: number, col: number) => cellsAt(rowIndex, col);
  const defaultLeft = (entry: { start: number }) => entry.start === 0 ? Boolean(borders.left) : Boolean(borders.innerV);
  const defaultRight = (entry: { end: number }) => entry.end === gridCols - 1 ? Boolean(borders.right) : Boolean(borders.innerV);
  const effectiveLeft = (entry: { cell: VisualTableCell; start: number }) => entry.cell.borders?.left ?? defaultLeft(entry);
  const effectiveRight = (entry: { cell: VisualTableCell; end: number }) => entry.cell.borders?.right ?? defaultRight(entry);
  let anyVertical = false;
  for (const entries of rowEntries) {
    for (const entry of entries) {
      if (entry.cell.borders?.left !== undefined && entry.cell.borders.left !== defaultLeft(entry)) anyVertical = true;
      if (entry.cell.borders?.right !== undefined && entry.cell.borders.right !== defaultRight(entry)) anyVertical = true;
    }
  }
  const topDefault = table.booktabs ? borders.top !== false : Boolean(borders.top);
  const bottomDefault = table.booktabs ? borders.bottom !== false : Boolean(borders.bottom);
  const internalDefault = (afterRow: number) => table.booktabs ? afterRow === 0 && borders.innerH !== false : Boolean(borders.innerH);
  const boundaryDefault = (b: number) => b === 0 ? topDefault : b === table.rows.length ? bottomDefault : internalDefault(b - 1);
  const defaultBoundaryRule = (b: number) => {
    if (table.booktabs) {
      if (b === 0) return topDefault ? '\\toprule' : '';
      if (b === table.rows.length) return bottomDefault ? '\\bottomrule' : '';
      return b === 1 && internalDefault(0) ? '\\midrule' : '';
    }
    return '\\hline';
  };
  // Clip only new merges. Preserve explicitly authored rules in other tables.
  const crossed = new Map<number, { start: number; end: number }[]>();
  rowEntries.forEach((entries, r) => {
    for (const entry of entries) {
      if (!entry.cell.latex.startsWith(mergePrefix)) continue;
      for (let b = r + 1; b < Math.min(table.rows.length, r + entry.cell.rowspan); b++) {
        if (!crossed.has(b)) crossed.set(b, []);
        crossed.get(b)!.push(entry);
      }
    }
  });
  const boundaryRule = (b: number) => {
    const defaultOn = boundaryDefault(b), desired = new Array<boolean>(gridCols).fill(defaultOn);
    if (b === 0) {
      for (const entry of rowEntries[0] || []) {
        const value = entry.cell.borders?.top;
        if (value !== undefined) for (let c = entry.start; c <= entry.end; c++) desired[c] = value;
      }
    } else if (b === table.rows.length) {
      for (const entry of rowEntries[table.rows.length - 1] || []) {
        const value = entry.cell.borders?.bottom;
        if (value !== undefined) for (let c = entry.start; c <= entry.end; c++) desired[c] = value;
      }
    } else {
      for (let c = 0; c < gridCols; c++) {
        const above = cellAt(b - 1, c), below = cellAt(b, c);
        const value = below?.cell.borders?.top !== undefined ? below.cell.borders.top : above?.cell.borders?.bottom;
        if (value !== undefined) desired[c] = value;
      }
    }
    for (const span of crossed.get(b) ?? []) desired.fill(false, span.start, span.end + 1);
    const on = desired.filter(Boolean).length;
    if (!on) return '';
    if (on === gridCols) {
      const standard = defaultOn ? defaultBoundaryRule(b) : '';
      if (standard) return standard;
      return table.booktabs ? `\\cline{1-${gridCols}}` : '\\hline';
    }
    const runs: string[] = [];
    for (let c = 0; c < gridCols;) {
      if (!desired[c]) { c++; continue; }
      let end = c;
      while (end + 1 < gridCols && desired[end + 1]) end++;
      runs.push(`\\cline{${c + 1}-${end + 1}}`);
      c = end + 1;
    }
    return runs.join('\n');
  };
  const boundaries = Array.from({ length: table.rows.length + 1 }, (_, index) => boundaryRule(index));
  const baseColSpec = table.colSpec || 'c'.repeat(Math.max(1, table.columns.length));
  const noBarSpec = (table.columns.length ? buildColSpec(table.columns, { ...borders, left: false, right: false, innerV: false }, baseColSpec) : baseColSpec.replace(/\|/g, ''));
  const colSpec = anyVertical ? noBarSpec : baseColSpec;
  // Serialize the DOM grid directly; rowspan cover cells are emitted empty.
  const bodyRows: string[] = [];
  for (let r = 0; r < table.rows.length; r++) {
    const row = table.rows[r];
    const entries = rowEntries[r];
    const lineAfter: boolean[] = [];
    if (anyVertical) {
      for (let c = 0; c < gridCols; c++) {
        if (c === gridCols - 1) {
          const entry = cellsAt(r, c);
          lineAfter[c] = entry ? effectiveRight(entry) : Boolean(borders.right);
          continue;
        }
        const left = cellsAt(r, c), right = cellsAt(r, c + 1);
        if (!left || !right) lineAfter[c] = Boolean(borders.innerV);
        else if (left === right) lineAfter[c] = false;
        else lineAfter[c] = effectiveRight(left) || effectiveLeft(right);
      }
    }
    const columnChar = (index: number) => {
      const col = table.columns[index];
      if (col?.width) return `p{${cssLengthToLatex(col.width)}}`;
      return col?.align || 'c';
    };
    let rowOut = '';
    const breakable = (latex: string, start: number) => {
      const column = table.columns[start];
      const text = latex.trim();
      // Fixed-width columns have a real wrapping paragraph. Let a plain
      // unbreakable word (e.g. a narrow "Better?" column) break inside itself.
      if (!column?.width || text.length < 4 || !/^[A-Za-z0-9][A-Za-z0-9?.,:;!()'+\-/]*$/.test(text)) return latex;
      return `\\papilotbreak{${text}}`;
    };
    for (let c = 0; c < row.cells.length; c++) {
      const cell = row.cells[c];
      const entry = entries[c];
      const body = breakable(cell.latex, entry.start);
      const cellLatex = c === 0 && table.rows[r].height ? `\\rule{0pt}{${table.rows[r].height}}${body}` : body;
      let content = wrapCellFormatting(cell, cellLatex);
      if (cell.rowspan > 1) {
        content = `\\multirow{${cell.rowspan}}{*}{${content}}`;
        // multirow reserves no depth. Allow a stack taller than the spanned
        // rows to push the next baseline down, without changing row settings.
        if (cell.latex.startsWith(mergePrefix)) {
          const lines = 1 + (cell.latex.match(/\\\\/g)?.length || 0);
          if (lines > cell.rowspan) content += `\\rule[-${lines - cell.rowspan + 0.5}\\normalbaselineskip]{0pt}{0pt}`;
        }
      }
      if (anyVertical) {
        const opening = entry.start === 0 && effectiveLeft(entry) ? '|' : '';
        const closing = lineAfter[entry.end] ? '|' : '';
        const align = cell.align ? alignChar(cell.align) : cell.colspan > 1 ? 'c' : columnChar(entry.start);
        content = `\\multicolumn{${Math.max(1, cell.colspan)}}{${opening}${align}${closing}}{${content}}`;
      } else if (cell.colspan > 1 || cell.align) {
        // A spanning cell replaces the column preamble, including its rules.
        const left = cell.colspan > 1 && entry.start === 0 && effectiveLeft(entry) ? '|' : '';
        const right = cell.colspan > 1 && effectiveRight(entry) ? '|' : '';
        content = `\\multicolumn{${cell.colspan}}{${left}${alignChar(cell.align)}${right}}{${content}}`;
      }
      if (c) rowOut += ' & ';
      rowOut += content;
    }
    const extra = table.rows[r].spacing ? `[${table.rows[r].spacing}]` : '';
    let line = (boundaries[r] ? boundaries[r] + '\n' : '') + rowOut + ' \\\\' + extra + (table.equal || table.fit === 'linewidth' ? '' : '');
    bodyRows.push(line);
  }
  if (boundaries[table.rows.length]) bodyRows[bodyRows.length - 1] += '\n' + boundaries[table.rows.length];
  let inner = '';
  if (env === 'tabular*' || env === 'tabularx') inner = `\\begin{${env}}{${table.width || '\\linewidth'}}{${colSpec}}\n${bodyRows.join('\n')}\n\\end{${env}}`;
  else inner = `\\begin{${env}}{${colSpec}}\n${bodyRows.join('\n')}\n\\end{${env}}`;
  if (table.layout && env === 'tabular') inner = table.layout + inner + '}';
  const needsResize = table.fit === 'linewidth' || table.fit === 'column' || table.scale || table.height;
  if (needsResize) {
    const width = table.scale || (table.fit === 'column' ? '\\columnwidth' : table.fit === 'linewidth' ? '\\linewidth' : '!');
    const height = table.height || '!';
    inner = `\\resizebox{${width}}{${height}}{%\n${inner}%\n}`;
  }
  const outerEnv = table.outer === 'center' ? 'center' : table.span || table.outer === 'table*' ? 'table*' : 'table';
  let latex: string;
  if (env === 'longtable') {
    const caption = table.caption !== undefined && table.caption.trim() ? `\n\\caption{${table.caption.trim()}}\\\\` : '';
    const label = table.label ? `\n\\label{${table.label}}` : '';
    latex = `\\begin{longtable}{${colSpec}}${caption}${label}\n${bodyRows.join('\n')}\n\\end{longtable}`;
  } else if (table.outer === 'bare') {
    latex = inner;
  } else if (outerEnv === 'center') {
    const parts = ['\\begin{center}'];
    if (table.fontSize) parts.push(`\\${table.fontSize}`);
    if (table.caption !== undefined && table.caption.trim()) parts.push(`\\caption{${table.caption.trim()}}`);
    if (table.label) parts.push(`\\label{${table.label}}`);
    parts.push(inner);
    parts.push('\\end{center}');
    latex = parts.join('\n');
  } else {
    const parts = [`\\begin{${outerEnv}}${table.placement || ''}`, table.centering === false ? '\\raggedright' : '\\centering'];
    if (table.caption !== undefined && table.caption.trim()) parts.push(`\\caption{${table.caption.trim()}}`);
    if (table.label) parts.push(`\\label{${table.label}}`);
    if (table.fontSize) parts.push(`\\${table.fontSize}`);
    parts.push(inner);
    parts.push(`\\end{${outerEnv}}`);
    latex = parts.join('\n');
  }
  if (table.borders && ((table.borders.color && colorToHex(table.borders.color) !== '444444') || (table.borders.width && table.borders.width !== '1px'))) {
    const setup: string[] = [];
    if (table.borders.color && colorToHex(table.borders.color) !== '444444') setup.push(`\\arrayrulecolor[HTML]{${colorToHex(table.borders.color)}}`);
    if (table.borders.width && table.borders.width !== '1px') {
      const pt = table.borders.width.endsWith('px') ? `${Math.round(Number(table.borders.width.slice(0, -2)) * 0.75 * 100) / 100}pt` : table.borders.width;
      setup.push(`\\setlength{\\arrayrulewidth}{${pt}}`);
    }
    if (setup.length) latex = latex.replace(inner, `${setup.join('\n')}\n${inner}`);
  }
  if (table.booktabs) {
    // The outer table environment needs booktabs for the rules in the body.
    latex = latex.replace(`\\begin{${outerEnv}}\n`, `\\begin{${outerEnv}}\n`);
  }
  return latex;
}

export function serializeFigureDom(blockEl: HTMLElement, base?: VisualFigure): VisualFigure {
  const captionEl = blockEl.querySelector<HTMLElement>('.ve-figure-caption');
  const width = blockEl.dataset.width || '';
  const height = blockEl.dataset.height || '';
  const caption = captionEl ? editableLatex(captionEl, { movingArg: true }) : '';
  const lock = blockEl.dataset.lock !== 'false';
  const align = (blockEl.dataset.align || 'center') as VisualFigure['align'];
  const span = blockEl.dataset.span === 'true';
  const path = blockEl.dataset.path || '';
  const label = blockEl.dataset.label || '';
  const marginTop = blockEl.dataset.marginTop || '';
  const marginBottom = blockEl.dataset.marginBottom || '';
  return {
    env: span ? 'figure*' : 'figure', path, width: width || undefined, height: height || undefined,
    lock, align, caption, label: label || undefined, marginTop: marginTop || undefined, marginBottom: marginBottom || undefined, span,
    extraOptions: base?.extraOptions,
  };
}
export function serializeFigureLatex(figure: VisualFigure) {
  const options: string[] = [...(figure.extraOptions || [])];
  if (figure.width) options.push(`width=${figure.width}`);
  if (figure.height) options.push(`height=${figure.height}`);
  if (figure.lock && figure.width && figure.height) options.push('keepaspectratio');
  const align = figure.align === 'left' ? '\\raggedright' : figure.align === 'right' ? '\\raggedleft' : '\\centering';
  const parts: string[] = [`\\begin{${figure.span ? 'figure*' : 'figure'}}`, align];
  if (figure.marginTop) parts.push(`\\vspace{${figure.marginTop}}`);
  parts.push(`\\includegraphics${options.length ? `[${options.join(',')}]` : ''}{${figure.path}}`);
  if (figure.caption !== undefined && figure.caption.trim()) parts.push(`\\caption{${figure.caption.trim()}}`);
  if (figure.label) parts.push(`\\label{${figure.label}}`);
  if (figure.marginBottom) parts.push(`\\vspace{${figure.marginBottom}}`);
  parts.push(`\\end{${figure.span ? 'figure*' : 'figure'}}`);
  return parts.join('\n');
}
export function serializeParagraphDom(el: HTMLElement) { return editableLatex(el); }
export function serializeHeadingDom(el: HTMLElement, command: string, trailing: string) {
  return `${command}{${editableLatex(el, { movingArg: true })}}${trailing || ''}`;
}
export function serializeListDom(el: HTMLElement, kind: 'itemize' | 'enumerate') {
  const items = Array.from(el.querySelectorAll<HTMLElement>(':scope > li')).map(item => editableLatex(item));
  if (!items.length) return '';
  return `\\begin{${kind}}\n${items.map(item => `\\item ${item}`).join('\n')}\n\\end{${kind}}`;
}
export function serializeBlockElement(el: HTMLElement, base: VisualBlock | undefined, previousFile: string, main: string): VisualBlock {
  const kind = (el.dataset.kind || 'paragraph') as VisualBlockKind;
  const id = el.dataset.blockId || `new-${Math.random().toString(36).slice(2, 10)}`;
  if (!el.dataset.blockId) el.dataset.blockId = id;
  const file = base?.file || previousFile || main;
  const start = base?.start ?? -1, end = base?.end ?? -1;
  if (kind === 'heading') return { id, file, start, end, kind, command: el.dataset.command || '\\section', trailing: el.dataset.trailing || '', latex: serializeHeadingDom(el, el.dataset.command || '\\section', el.dataset.trailing || '') };
  if (kind === 'math') return { id, file, start, end, kind, latex: el.dataset.latex || '' };
  if (kind === 'table') {
    const table = serializeTableDom(el, base?.table);
    // Change only the float delimiters after the original-source comparison.
    if (base?.table && el.dataset.floatSpan !== undefined) {
      table.span = base.table.span;
      table.outer = base.table.outer;
    }
    let latex = serializeTableLatex(table);
    // A cell edit should not move a caption, erase a short title, or
    // normalize comments and placement commands outside the tabular.
    const original = base?.table;
    if (original && original.span === table.span && (original.caption || '') === (table.caption || '') &&
        (original.borders?.width || '1px') === table.borders?.width && (original.borders?.color || '#444444') === table.borders?.color &&
        !original.scale && !original.fit) {
      const originalText = original.paged ? shortTable(base.latex) || base.latex : base.latex;
      const before = tableRegion(originalText), after = tableRegion(latex);
      if (before && after) {
        const inner = latex.slice(after.start, after.end);
        const prefix = table.layout || '';
        latex = originalText.slice(0, before.layout?.prefixStart ?? before.start) + prefix + inner +
          (prefix && !before.layout ? '}' : '') + originalText.slice(before.end);
      }
    }
    return { id, file, start, end, kind, table, latex };
  }
  if (kind === 'figure') {
    const figure = serializeFigureDom(el, base?.figure);
    const original = el.dataset.graphic || base?.latex;
    const previous = el.dataset.graphic ? parseFigureEnv(el.dataset.graphic)?.figure : base?.figure;
    const latex = original && previous ? figureProperties(original, previous, figure) : serializeFigureLatex(figure);
    return { id, file, start, end, kind, figure, latex };
  }
  if (kind === 'figure-preview') {
    const width = el.dataset.width || '';
    const height = el.dataset.height || '';
    const lock = el.dataset.lock !== 'false';
    const align = (el.dataset.align as VisualFigurePreview['align']) || base?.preview?.align || 'center';
    const preview = base?.preview ? {
      ...base.preview, width: width || undefined, height: height || undefined, lock, align,
      marginTop: el.dataset.marginTop || undefined, marginBottom: el.dataset.marginBottom || undefined,
    } : undefined;
    return {
      id, file, start, end, kind, preview,
      latex: figurePreviewLatex(el.dataset.latex || base?.latex || '', width || undefined, height || undefined, {
        align, span: el.dataset.span === 'true',
      }),
    };
  }
  if (kind === 'list') {
    const listKind = (el.dataset.listKind || 'itemize') as 'itemize' | 'enumerate';
    return { id, file, start, end, kind, listKind, latex: serializeListDom(el, listKind) };
  }
  if (kind === 'statement') {
    const original = base?.statement;
    const env = original?.env || el.dataset.env || 'definition';
    const open = original?.open ?? `\\begin{${env}}`;
    const close = original?.close ?? `\\end{${env}}`;
    const body = editableLatex(el);
    const statement = original ? { ...original, body } : undefined;
    return { id, file, start, end, kind, statement, latex: `${open}${body}${close}` };
  }
  if (kind === 'raw') return { id, file, start, end, kind, latex: el.dataset.latex || '' };
  if (kind === 'comment') return { id, file, start, end, kind: 'comment', latex: el.dataset.latex || '' };
  return { id, file, start, end, kind: 'paragraph', latex: serializeParagraphDom(el) };
}

// Helpers used by the editor toolbar and its interactions.
export function normalizeCssLength(input: string, defaultUnit = 'cm') {
  const value = input.trim();
  if (/^-?[\d.]+\s*(%|cm|mm|pt|in|em|ex|px|\\linewidth)$/.test(value)) return value.replace(/\s+/g, '');
  if (/^-?[\d.]+$/.test(value)) return `${value}${defaultUnit}`;
  return value;
}
export function cssToLatexLength(input: string) {
  return cssLengthToLatex(normalizeCssLength(input));
}
export function latexToCssLength(input: string) {
  return tableCssLength(input);
}
export function htmlToLatex(html: string) {
  const holder = document.createElement('div');
  holder.innerHTML = html;
  return domToLatex(holder).trim();
}
export function mathHtmlFor(latex: string, display = false) { return mathHtml(latex, display); }
export function mathLatexBody(latex: string) { return mathBody(latex); }
export function fontCssFor(kind: string) { return fontCss(kind); }
export { unescapeHtml };
