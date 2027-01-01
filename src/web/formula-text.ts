import type { ClipboardEvent as ReactClipboardEvent } from 'react';

// KaTeX draws a formula as positioned glyphs, so its rendered text is not
// something to paste or quote. The LaTeX it was written as sits beside the
// glyphs in an annotation; copying and quoting use that instead, whole even
// when only part of the formula was selected.

/** The formula a node is part of: the whole display for display math. */
export function formulaOf(node: Node | null): HTMLElement | null {
  const element = node?.nodeType === 1 ? (node as Element) : node?.parentElement;
  const inline = element?.closest<HTMLElement>('.katex');
  return inline?.closest<HTMLElement>('.katex-display') ?? inline ?? element?.closest<HTMLElement>('.katex-display') ?? null;
}

/** A formula as LaTeX with its delimiters, or null when KaTeX kept no source. */
export function formulaSource(formula: Element): string | null {
  let tex = formula.querySelector('annotation[encoding="application/x-tex"]')?.textContent;
  if (!tex?.trim()) return null;
  // KaTeX may trim the newline ending a comment. Skip escaped characters
  // in pairs so that \% is literal but \\% starts a comment.
  for (let i = Math.max(tex.lastIndexOf('\n'), tex.lastIndexOf('\r')) + 1; i < tex.length; i++) {
    if (tex[i] === '\\') i++;
    else if (tex[i] === '%') { tex += '\n'; break; }
  }
  return formula.classList.contains('katex-display') ? `\\[${tex}\\]` : `$${tex}$`;
}

/** Consecutive rendered text of a message: `start`–`end` count rendered
 *  characters, and `source` is what an agent or a clipboard gets for them. */
export interface TextPiece { start: number; end: number; source: string; formula: boolean }

export function textPieces(nodes: readonly Text[]): TextPiece[] {
  const pieces: TextPiece[] = [];
  let at = 0, open: HTMLElement | null = null;
  for (const node of nodes) {
    const start = at, formula = formulaOf(node);
    at += node.data.length;
    if (formula && formula === open) { pieces[pieces.length - 1].end = at; continue; }
    const source: string | null = formula && formulaSource(formula);
    open = source ? formula : null;
    pieces.push({ start, end: at, source: source || node.data, formula: Boolean(source) });
  }
  return pieces;
}

/** The rendered range `start`–`end` as source text. */
export function sourceBetween(pieces: readonly TextPiece[], start: number, end: number): string {
  return pieces.map(piece => {
    const from = Math.max(start, piece.start), to = Math.min(end, piece.end);
    if (to <= from) return '';
    return piece.formula ? piece.source : piece.source.slice(from - piece.start, to - piece.start);
  }).join('');
}

/** Maps a range of the whole source text back to rendered characters. */
export function renderedRange(pieces: readonly TextPiece[], start: number, end: number): { start: number; end: number } | null {
  let at = 0, from = -1, to = -1;
  for (const piece of pieces) {
    const next = at + piece.source.length;
    if (from < 0 && start < next) from = piece.formula ? piece.start : piece.start + start - at;
    if (end <= next) { to = piece.formula ? piece.end : piece.start + end - at; break; }
    at = next;
  }
  return from >= 0 && to > from ? { start: from, end: to } : null;
}

// Controls and hidden copies inside the thread that are not part of its text.
const NOT_TEXT = '.message-actions, .markdown-code-actions, .markdown-table-actions, .markdown-mermaid-canvas, .user-message-collapse-footer, .visit-watermark-divider, .sr-only, .spinner, input, img, svg, script, style, noscript, [hidden]';
const KEPT_ATTRIBUTES = new Set(['colspan', 'rowspan', 'start']);

// KaTeX inserts zero-width spaces into vertical layout struts.
const hasGlyph = (text: string) => /[^\s\u200b]/u.test(text);

/** Exclude formulas touched only at an edge. Copy needs the full DOM subtree
 *  for its source, while quotes keep the exact selected offsets for highlights. */
export function withWholeFormulas(selected: Range, mode: 'copy' | 'quote' = 'copy'): Range {
  const first = formulaOf(selected.startContainer), last = formulaOf(selected.endContainer);
  if (!first && !last) return selected;
  const range = selected.cloneRange(), doc = selected.startContainer.ownerDocument!;
  if (first && first === last && !hasGlyph(selected.toString())) {
    range.collapse(true);
    return range;
  }
  if (first) {
    const inside = doc.createRange();
    inside.selectNodeContents(first.querySelector('.katex-html') ?? first);
    inside.setStart(range.startContainer, range.startOffset);
    if (!hasGlyph(inside.toString())) range.setStartAfter(first);
    else if (mode === 'copy') range.setStartBefore(first);
  }
  if (last) {
    const inside = doc.createRange();
    // The hidden MathML precedes even the first visible glyph.
    inside.selectNodeContents(last.querySelector('.katex-html') ?? last);
    inside.setEnd(selected.endContainer, selected.endOffset);
    if (!hasGlyph(inside.toString())) range.setEndBefore(last);
    else if (mode === 'copy') range.setEndAfter(last);
  }
  return range;
}

// The clipboard loses the card's CSS. Preserve its visible rows in both
// formats, without copying keyboard hints (even on a touch screen).
export function copyLayout(element: HTMLElement) {
  const { classList, style } = element;
  if (classList.contains('answer-key') || classList.contains('visually-hidden') || style.display === 'none' || style.visibility === 'hidden') return 'omit';
  // cloneContents omits the shared .answer-text wrapper for a single option.
  if (classList.contains('answer-option') || classList.contains('answer-label') || classList.contains('answer-description')) return 'block';
  return 'keep';
}

function clean(root: HTMLElement) {
  root.querySelectorAll<HTMLElement>('.message.user .message-body').forEach(body => { body.dataset.keepLines = ''; });
  root.querySelectorAll(NOT_TEXT).forEach(element => element.remove());
  root.querySelectorAll<HTMLElement>('*').forEach(element => {
    const layout = copyLayout(element);
    if (layout === 'omit') element.remove();
    if (layout === 'block') {
      const row = root.ownerDocument.createElement('div');
      row.append(...element.childNodes);
      element.replaceWith(row);
    }
  });
  // What a folded row holds was not on screen to select.
  root.querySelectorAll('details').forEach(details => {
    const row = details.ownerDocument.createElement('div');
    row.append(...Array.from(details.childNodes).filter(child => details.open || child.nodeName === 'SUMMARY'));
    details.replaceWith(row);
  });
  // A host path is a button in the chat; elsewhere it is only its text.
  root.querySelectorAll('button').forEach(button => button.replaceWith(...button.childNodes));
  root.querySelectorAll<HTMLElement>('*').forEach(element => {
    const keepLines = 'keepLines' in element.dataset;
    for (const { name, value } of Array.from(element.attributes)) {
      if (!KEPT_ATTRIBUTES.has(name) && !(name === 'href' && /^(?:https?:|mailto:)/i.test(value))) element.removeAttribute(name);
    }
    if (keepLines) element.style.whiteSpace = 'pre-wrap';
  });
}

/** The selection with formulas and question rows restored, or null to copy natively. */
export function selectionWithFormulas(selection: Selection): { text: string; html: string } | null {
  if (selection.isCollapsed || !selection.rangeCount) return null;
  const doc = selection.getRangeAt(0).startContainer.ownerDocument!, holder = doc.createElement('div');
  let found = false;
  for (let index = 0; index < selection.rangeCount; index++) {
    const part = doc.createElement('div'), selected = selection.getRangeAt(index);
    const range = withWholeFormulas(selected);
    // Even when the only formula was excluded, native copy would include its MathML.
    if (range !== selected) found = true;
    part.append(range.cloneContents());
    for (const formula of part.querySelectorAll('.katex-display, .katex')) {
      if (!part.contains(formula)) continue;
      const source = formulaSource(formula);
      if (!source) continue;
      found = true;
      const written = doc.createElement(formula.classList.contains('katex-display') ? 'div' : 'span');
      // A collapsed newline after a TeX comment would hide the rest of the formula.
      if (/[\r\n\t]|  /.test(source)) written.dataset.keepLines = '';
      written.textContent = source;
      formula.replaceWith(written);
    }
    holder.append(part);
  }
  // A partial question selection can cross rows and shortcuts without
  // touching the math in the prompt or the other options.
  if (!found && !holder.querySelector('.answer-option, .answer-label, .answer-description, .answer-key')) return null;
  clean(holder);
  const html = holder.innerHTML;
  // Only a rendered element knows its line breaks, table cells and code.
  holder.style.cssText = 'position:fixed;inset-block-start:0;inset-inline-start:-10000px;inline-size:760px;opacity:0;pointer-events:none';
  doc.body.append(holder);
  const text = holder.innerText.replace(/^\n+|\s+$/g, '');
  holder.remove();
  return { text, html };
}

/** Copy formulas as LaTeX and question rows without keyboard hints. */
export function copyWithFormulas(event: ReactClipboardEvent<HTMLElement>) {
  if (event.defaultPrevented || (event.target as Element).closest?.('input, textarea')) return;
  const selection = event.currentTarget.ownerDocument.getSelection();
  const copied = selection && selectionWithFormulas(selection);
  if (!copied) return;
  event.preventDefault();
  event.clipboardData.setData('text/plain', copied.text);
  event.clipboardData.setData('text/html', copied.html);
}
