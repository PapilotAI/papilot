// The editable nodes stay intact for selection, the clipboard and IMEs.
// Map their offsets onto the actual words, including TeX ligatures, indents,
// generated section numbers and discretionary hyphens.
export type PrintedWord = [string, number, number, number, number, number, number[]?];
type RunMarker = { left: number; right: number; offset: number };
type Run = { start: number; end: number; x: number; y: number; size: number; width: number; stops?: number[]; hyphenated?: boolean; marker?: RunMarker };
export type TextGap = { start: number; end: number };
const scale = 96 / 72;
export interface FormatState { bold: boolean; italic: boolean; underline: boolean; font: string; size: string; color: string; bg: string }
type ReadFormat = (node: Node) => FormatState;
type Layout = {
  text: string; printed: Run[]; visible: Run[]; pendingText?: string;
  readFormat: ReadFormat; styles: ReturnType<typeof textStyles>; preview?: SVGSVGElement;
};
const layouts = new WeakMap<HTMLElement, Layout>();

export function clearPrintedExtras(block: HTMLElement) {
  const caption = block.querySelector<HTMLElement>('[data-printed-caption]');
  if (caption) {
    layouts.delete(caption);
    delete caption.dataset.printedCaption;
    delete caption.dataset.page;
  }
  if (block.hasAttribute('data-printed-statement')) {
    layouts.delete(block);
    block.contentEditable = 'false';
    block.textContent = block.dataset.latex || '';
    delete block.dataset.printedStatement;
  }
}

export function fontFamily(font: string) {
  return font === 'sf' ? 'var(--ve-sans)' : font === 'tt' ? 'var(--ve-mono)' : font ? 'var(--ve-serif)' : '';
}

// textContent joins adjacent items without a separator. Give the end of one
// item and the beginning of the next distinct offsets without editing the DOM.
function blockText(block: HTMLElement) {
  return block.matches('.ve-list') ? Array.from(block.children, item => item.textContent).join('\n') : block.textContent || '';
}

function* textNodes(block: HTMLElement) {
  let end = 0;
  for (const part of block.matches('.ve-list') ? block.children : [block]) {
    const walker = document.createTreeWalker(part, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const start = end;
      end += node.textContent!.length;
      yield { node, start, end };
    }
    end++;
  }
}

// Nearest explicit contenteditable ancestor decides whether a node is editable.
// A caption or table cell inside a read-only float is editable because its own
// host overrides the outer contenteditable=false.
function lockedAncestor(node: Node, root: HTMLElement): HTMLElement | null {
  let el: HTMLElement | null = node instanceof HTMLElement ? node : node.parentElement;
  while (el && el !== root) {
    const editable = el.getAttribute('contenteditable');
    if (editable === 'true') return null;
    if (editable === 'false') return el;
    el = el.parentElement;
  }
  if (el === root) {
    if (root.getAttribute('contenteditable') === 'true') return null;
    if (root.getAttribute('contenteditable') === 'false') return root;
  }
  return null;
}

// Keep offsets in the editable text, including non-editable math and commands,
// but leave those objects to TeX. No preview nodes go into the editable block.
function textStyles(block: HTMLElement, readFormat: ReadFormat) {
  const styles: { start: number; end: number; format: FormatState; key: string }[] = [];
  for (const { node, start, end } of textNodes(block)) {
    if (start === end || lockedAncestor(node, block)) continue;
    const format = readFormat(node);
    styles.push({ start, end, format, key: JSON.stringify(format) });
  }
  return styles;
}

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function findPrintedValue(plain: string, value: string, from: number) {
  const exact = plain.indexOf(value, from);
  if (exact >= 0) return exact;
  // TeX logos are often extracted in small caps (LATEX) while the editable
  // text keeps the source spelling (LaTeX). Fall back to a case-insensitive
  // match so the word box and the DOM range still meet around the logo.
  if (!value || !/[A-Za-z]/.test(value)) return -1;
  const match = new RegExp(escapeRegex(value), 'i').exec(plain.slice(from));
  return match ? from + match.index : -1;
}

function mergeGaps(gaps: TextGap[]) {
  const sorted = gaps.filter(gap => gap.end > gap.start).sort((a, b) => a.start - b.start);
  const merged: TextGap[] = [];
  for (const gap of sorted) {
    const last = merged.at(-1);
    if (last && gap.start <= last.end) last.end = Math.max(last.end, gap.end);
    else merged.push({ ...gap });
  }
  return merged;
}

export function wordRuns(text: string, words: PrintedWord[], gaps: TextGap[] = []) {
  let plain = '';
  const offsets: number[] = [], ends: number[] = [];
  const holes = new Map<number, number>();
  const sorted = mergeGaps(gaps);
  let gapIndex = 0, index = 0;
  while (index < text.length) {
    while (gapIndex < sorted.length && index >= sorted[gapIndex].end) {
      holes.set(plain.length, Math.max(holes.get(plain.length) ?? 0, sorted[gapIndex].end));
      gapIndex++;
    }
    const char = String.fromCodePoint(text.codePointAt(index)!);
    const step = char.length;
    if (gapIndex < sorted.length && index >= sorted[gapIndex].start && index < sorted[gapIndex].end) {
      index += step; continue;
    }
    if (!/\s/.test(char)) {
      const normalized = char.normalize('NFKC').replace(/’/g, "'");
      plain += normalized;
      for (let i = 0; i < normalized.length; i++) { offsets.push(index); ends.push(index + step); }
    }
    index += step;
  }
  while (gapIndex < sorted.length) {
    holes.set(plain.length, Math.max(holes.get(plain.length) ?? 0, sorted[gapIndex].end));
    gapIndex++;
  }
  const result: Run[] = [];
  const markerText = /^[\d*†‡§]+$/u;
  let from = 0;
  for (const [printed, x, y, size, width, eol, stops] of words) {
    let word = printed.normalize('NFKC').replace(/’/g, "'");
    if (word === 'TEX' && plain.startsWith('TeX', from)) word = 'TeX';
    const hyphenated = Boolean(eol && word.endsWith('-') && !plain.startsWith(word, from));
    const value = hyphenated ? word.slice(0, -1) : word;
    if (!value) continue;
    let start = findPrintedValue(plain, value, from);
    let matchValue = value;
    let markerOffset: number | undefined;
    if (start < 0) {
      if (markerText.test(value) && holes.has(from)) {
        const previous = result.at(-1);
        if (previous && !previous.marker) previous.marker = { left: x, right: x + width, offset: holes.get(from)! };
        continue;
      }
      if (from < plain.length) {
        const max = Math.min(value.length, plain.length - from);
        let count = 0;
        while (count < max && plain[from + count].toLowerCase() === value[count].toLowerCase()) count++;
        if (count > 0 && count < value.length && markerText.test(value.slice(count)) &&
            holes.has(from + count)) {
          start = from;
          matchValue = value.slice(0, count);
          markerOffset = holes.get(from + count);
        }
      }
    }
    // Don't match generated numbering to a digit later in a heading.
    if (start < 0) continue;
    if (start > from && !result.length && /^\d[\d.]*$/.test(value)) continue;
    from = start + matchValue.length;
    const startOffset = offsets[start], endOffset = ends[from - 1];
    // Normalization can expand a ligature or combine several source units.
    // Only index stops directly when their offsets match the editable text.
    const allEdges = stops && stops.length > value.length ? stops : undefined;
    const edges = allEdges && endOffset - startOffset === matchValue.length
      ? allEdges.slice(0, matchValue.length + 1) : undefined;
    const split = markerOffset !== undefined
      ? allEdges?.[matchValue.length] ?? width * matchValue.length / Math.max(1, value.length)
      : undefined;
    const runWidth = edges?.at(-1) ?? split ?? width;
    result.push({ start: startOffset, end: endOffset, x, y, size, width: runWidth, stops: edges,
      ...(hyphenated ? { hyphenated: true } : {}),
      ...(markerOffset !== undefined ? { marker: { left: x + runWidth, right: x + width, offset: markerOffset } } : {}) });
  }
  return result;
}

// SyncTeX may omit a final line without interword glue or the rest of a
// paragraph after a column break. Require complete consecutive PDF lines
// spelling exactly the remaining editable text, including punctuation.
export function missingPrintedTail(text: string, words: PrintedWord[], page: PrintedWord[], after: number) {
  const last = words.at(-1);
  if (!last?.[5] || !after || !page[after]) return 0;
  const previous = page[after - 1];
  if (page[after][2] - previous[2] > previous[3] * 2) return 0;
  const runs = wordRuns(text, words), run = runs.at(-1);
  if (!run || run.y !== last[2] || run.x !== last[1] || text.slice(0, runs[0].start).trim()) return 0;
  const tail = text.slice(run.end).normalize('NFKC').replace(/\s/g, '');
  let offset = 0;
  for (let i = after; i < page.length && offset < tail.length; i++) {
    const [raw, , , , width, eol] = page[i];
    let word = raw.normalize('NFKC');
    if (eol && word.endsWith('-') && !tail.startsWith(word, offset)) word = word.slice(0, -1);
    if (!word || width <= 0 || !tail.startsWith(word, offset)) break;
    offset += word.length;
    if (offset === tail.length && eol) return i - after + 1;
  }
  return 0;
}

// Generated references (and inline formulas/footnotes around them) need to
// be resolved together: replacing one label leaves the others out of sync
// with the printed page. Match literal text between objects against the PDF
// word stream and read each reference's printed label from its wildcard slot.
function replaceJointReferences(block: HTMLElement, refs: HTMLElement[], words: PrintedWord[]) {
  if (!refs.length || !refs.every(ref => /^\\(?:[cC]ref|Cref|autoref|ref|eqref|pageref|cite[a-zA-Z]*)\b/.test(ref.dataset.latex || ''))) return false;
  let template = '';
  const append = (value: string) => { template += value; };
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) { append(node.textContent || ''); return; }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as HTMLElement;
    if (refs.includes(el)) {
      append('\uE001');
      return;
    }
    if (el.matches('.ve-label-inline, .ve-comment-inline, .ve-command-hidden, .katex-mathml')) return;
    if (el.matches('.ve-footnote-inline, .ve-math-inline')) { append('\uE000'); return; }
    if (el.getAttribute('contenteditable') === 'false') {
      if (el.textContent?.trim()) append('\uE000');
      return;
    }
    for (const child of Array.from(el.childNodes)) walk(child);
  };
  for (const child of Array.from(block.childNodes)) walk(child);
  const literalParts: string[] = [];
  const wildcards: { ref?: number }[] = [];
  let current = '', refIndex = 0;
  for (const char of template) {
    if (char === '\uE000' || char === '\uE001') {
      literalParts.push(current);
      current = '';
      wildcards.push(char === '\uE001' ? { ref: refIndex++ } : {});
    } else current += char;
  }
  literalParts.push(current);
  if (refIndex !== refs.length) return false;
  const wanted = literalParts.map(normalizePrinted);
  if (!wanted.some(Boolean)) return false;
  const normalized = words.map(word => normalizePrinted(word[0]));
  const starts: number[] = [], ends: number[] = [];
  let joined = '';
  for (const word of normalized) {
    starts.push(joined.length);
    joined += word;
    ends.push(joined.length);
  }
  const wordAt = (position: number) => {
    let lo = 0, hi = ends.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ends[mid] <= position) lo = mid + 1; else hi = mid;
    }
    return lo;
  };
  const slicePrinted = (from: number, to: number) => {
    const parts: string[] = [];
    for (let i = 0; i < words.length; i++) {
      const a = Math.max(from, starts[i]), b = Math.min(to, ends[i]);
      if (b <= a) continue;
      const raw = words[i][0], normLength = ends[i] - starts[i];
      if (raw.length === normLength) parts.push(raw.slice(a - starts[i], b - starts[i]));
      else {
        const scale = raw.length / Math.max(1, normLength);
        parts.push(raw.slice(Math.round((a - starts[i]) * scale), Math.round((b - starts[i]) * scale)));
      }
    }
    return parts.join(' ').trim();
  };
  let displays: string[] | undefined;
  for (let startWord = 0; startWord < words.length; startWord++) {
    if (startWord && !words[startWord - 1][5]) continue;
    let position = starts[startWord];
    const ranges: [number, number][] = new Array(wildcards.length);
    let ok = true;
    for (let i = 0; i < wanted.length; i++) {
      const segment = wanted[i];
      if (i === 0) {
        if (segment && !joined.startsWith(segment, position)) { ok = false; break; }
        position += segment.length;
      } else if (segment) {
        const at = joined.indexOf(segment, position);
        if (at < 0) { ok = false; break; }
        ranges[i - 1] = [position, at];
        position = at + segment.length;
      } else {
        // A trailing reference/inline object consumes the rest of its word
        // (and any detached marker words up to the end of that line).
        if (i !== wanted.length - 1) { ok = false; break; }
        let endWord = position > 0 && position === ends[wordAt(position - 1)] ? wordAt(position - 1) : wordAt(position);
        if (endWord >= words.length) { ok = false; break; }
        while (endWord < words.length && !words[endWord][5]) endWord++;
        if (endWord >= words.length) { ok = false; break; }
        ranges[i - 1] = [position, ends[endWord]];
        position = ends[endWord];
      }
    }
    if (!ok || !position) continue;
    const lastWord = wordAt(position - 1);
    if (lastWord >= words.length || position !== ends[lastWord] || !words[lastWord][5]) continue;
    if (displays) return false;
    // Default to the original label for anonymous wildcard slots, and read
    // the printed label for reference slots.
    const found = wildcards.map((wildcard, index) => {
      if (wildcard.ref === undefined) return '';
      const range = ranges[index];
      return range ? slicePrinted(range[0], range[1]) : '';
    });
    if (found.some((value, index) => wildcards[index].ref !== undefined && !value)) return false;
    const byRef: string[] = [];
    found.forEach((value, index) => {
      const ref = wildcards[index].ref;
      if (ref !== undefined) byRef[ref] = value;
    });
    displays = byRef;
  }
  if (!displays) return false;
  refs.forEach((ref, index) => {
    const display = displays![index];
    if (display && display !== ref.textContent) {
      ref.dataset.printedReference = 'true';
      ref.textContent = display;
    }
  });
  return true;
}

/** Bounding box in PDF points of the words mapped to this editable block.
 *  SyncTeX can attach footnote lines to the paragraph source line, making
 *  the raw placement cover most of the page; the mapped runs mark the text
 *  that actually belongs to the paragraph. */
export function printedBounds(block: HTMLElement): [number, number, number, number] | undefined {
  const runs = layouts.get(block)?.printed;
  if (!runs?.length) return;
  const left = Math.min(...runs.map(run => run.x));
  const right = Math.max(...runs.map(run => Math.max(run.x + run.width, run.marker?.right ?? -Infinity)));
  const top = Math.min(...runs.map(run => run.y - run.size));
  const bottom = Math.max(...runs.map(run => run.y + run.size * 0.25));
  return [left, top, right, bottom];
}

export function mapText(block: HTMLElement, words: PrintedWord[], readFormat: ReadFormat) {
  // A reference label is stored in data-latex. Display the printed name,
  // number or bibliography key only when substituting it accounts for the
  // complete printed paragraph.
  const refs = Array.from(block.querySelectorAll<HTMLElement>('.ve-ref-inline'));
  let referencesReplaced = false;
  if (refs.length === 1) {
    const ref = refs[0], label = ref.textContent || '', latex = ref.dataset.latex || '';
    const text = blockText(block);
    if (label && text.indexOf(label) === text.lastIndexOf(label)) {
      if (/^\\(?:[cC]ref|autoref)\{/.test(latex)) {
        for (let i = 1; i < words.length; i++) {
          if (!/^\d+(?:\.\d+)*\.?$/.test(words[i][0]) || !/^\p{L}+$/u.test(words[i - 1][0])) continue;
          const display = words[i - 1][0] + ' ' + words[i][0].replace(/[.:]+$/, '');
          if (label !== display && printedPassage(text.replace(label, display), words)) {
            ref.dataset.printedReference = 'true';
            ref.textContent = display;
            referencesReplaced = true;
            break;
          }
        }
      } else if (/^\\(?:ref|eqref|pageref)\{/.test(latex)) {
        for (const word of words) {
          if (!/^\(?\d+(?:\.\d+)*\)?\.?$/.test(word[0])) continue;
          const display = word[0].replace(/[.:]+$/, '');
          if (label !== display && printedPassage(text.replace(label, display), words)) {
            ref.dataset.printedReference = 'true';
            ref.textContent = display;
            referencesReplaced = true;
            break;
          }
        }
      } else if (/^\\cite/.test(latex)) {
        // Numeric and author-year bibliographies print a label that differs
        // from the citation key. Use the printed label in the editable run.
        for (let i = 0; i < words.length; i++) {
          if (!words[i][0].startsWith('[')) continue;
          let display = '';
          for (let j = i; j < words.length && j < i + 4; j++) {
            display += (j === i ? '' : ' ') + words[j][0];
            if (!display.endsWith(']')) continue;
            if (label !== display && printedPassage(text.replace(label, display), words)) {
              ref.dataset.printedReference = 'true';
              ref.textContent = display;
              referencesReplaced = true;
              i = words.length;
            }
            break;
          }
        }
      }
    }
  }
  if (!referencesReplaced && refs.length) replaceJointReferences(block, refs, words);
  const text = blockText(block);
  // Generated numbers are absent from the editable text. Matching "2." to
  // a later number in the prose would skip the entire intervening item.
  let number = 1;
  const content = block.matches('ol.ve-list') ? words.filter(([word, , y], i) => {
    if (word !== number + '.' || (i && !words[i - 1][5]) || words[i + 1]?.[2] !== y) return true;
    number++;
    return false;
  }) : words;
  const starts = new Map<Node, number>();
  for (const { node, start } of textNodes(block)) starts.set(node, start);
  const footnoteGaps: TextGap[] = [];
  for (const footnote of block.querySelectorAll<HTMLElement>('.ve-footnote-inline')) {
    const walker = document.createTreeWalker(footnote, NodeFilter.SHOW_TEXT);
    let first = -1, last = -1, node: Node | null;
    while ((node = walker.nextNode())) {
      const at = starts.get(node);
      if (at === undefined) continue;
      if (first < 0) first = at;
      last = at + (node.textContent?.length ?? 0);
    }
    if (first >= 0) footnoteGaps.push({ start: first, end: last });
  }
  const printed = wordRuns(text, content, footnoteGaps);
  layouts.set(block, { text, printed, visible: printed, styles: textStyles(block, readFormat), readFormat });
  return printed.length > 0;
}

// SyncTeX can report only a point on the first page of a split paragraph.
// Recover the prefix only when the known continuation is an exact suffix
// and the prefix uniquely identifies complete lines on the anchor page.
const normalizePrinted = (s: string) => s.normalize('NFKC').replace(/\bLaTeX\b/gi, 'LATEX').replace(/\bTeX\b/gi, 'TEX').replace(/\s/g, '').replace(/’/g, "'");
function prefixSegments(text: string, gaps: TextGap[], prefixLength: number) {
  const sorted = mergeGaps(gaps);
  let gapIndex = 0, index = 0, count = 0;
  const segments: string[] = [];
  outer: while (index < text.length) {
    while (gapIndex < sorted.length && index >= sorted[gapIndex].end) gapIndex++;
    const char = String.fromCodePoint(text.codePointAt(index)!);
    const step = char.length;
    const inGap = gapIndex < sorted.length && index >= sorted[gapIndex].start && index < sorted[gapIndex].end;
    if (!/\s/.test(char)) {
      const normalized = char.normalize('NFKC').replace(/’/g, "'");
      for (let i = 0; i < normalized.length; i++) {
        if (count >= prefixLength) break outer;
        count++;
        if (inGap) {
          if (!segments.length || segments.at(-1) !== '') segments.push('');
        } else {
          if (!segments.length) segments.push('');
          segments[segments.length - 1] += normalized[i];
        }
      }
    }
    index += step;
  }
  return segments.map(normalizePrinted).filter(Boolean);
}

function findSegmentPrefix(page: PrintedWord[], segments: string[]) {
  if (!segments.length) return;
  const normalized = page.map(word => normalizePrinted(word[0]));
  const starts: number[] = [], ends: number[] = [];
  let joined = '';
  for (const word of normalized) {
    starts.push(joined.length);
    joined += word;
    ends.push(joined.length);
  }
  const wordAt = (position: number) => {
    let lo = 0, hi = ends.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ends[mid] <= position) lo = mid + 1; else hi = mid;
    }
    return lo;
  };
  let found: number[] | undefined;
  for (let start = 0; start < page.length; start++) {
    if (start && !page[start - 1][5]) continue;
    let position = starts[start];
    if (!joined.startsWith(segments[0], position)) continue;
    position += segments[0].length;
    let ok = true;
    for (let i = 1; i < segments.length; i++) {
      const at = joined.indexOf(segments[i], position);
      if (at < 0) { ok = false; break; }
      position = at + segments[i].length;
    }
    if (!ok) continue;
    const lastWord = wordAt(position - 1);
    if (lastWord >= page.length || position !== ends[lastWord] || !page[lastWord][5]) continue;
    if (found) return;
    found = Array.from({ length: lastWord - start + 1 }, (_, k) => start + k);
  }
  return found;
}

export function printedPrefix(text: string, page: PrintedWord[], continuation: PrintedWord[], gaps: TextGap[] = []) {
  const normalize = normalizePrinted;
  const full = normalize(text), suffix = normalize(continuation.map(w => w[0]).join(' '));
  if (!suffix || full === suffix || !full.endsWith(suffix)) return;
  const prefixLength = full.length - suffix.length;
  if (!prefixLength) return;
  const segments = gaps.length ? prefixSegments(text, gaps, prefixLength) : [];
  if (segments.length) return findSegmentPrefix(page, segments);
  const prefix = full.slice(0, -suffix.length);
  let found: number[] | undefined;
  for (let i = 0; i < page.length; i++) {
    if (i && !page[i - 1][5]) continue;
    let offset = 0;
    for (let j = i; j < page.length && offset < prefix.length; j++) {
      let word = normalize(page[j][0]);
      if (page[j][5] && word.endsWith('-') && !prefix.startsWith(word, offset)) word = word.slice(0, -1);
      if (!prefix.startsWith(word, offset)) break;
      offset += word.length;
      if (offset === prefix.length && page[j][5]) {
        if (found) return;
        found = Array.from({ length: j - i + 1 }, (_, k) => i + k);
      }
    }
  }
  return found;
}
// A page break can attach unrelated SyncTeX fragments to a paragraph.
// Require an exact sequence of whole lines before replacing that placement.
// Generated caption labels are outside the editable caption text.
export function printedPassage(text: string, words: PrintedWord[], caption?: 'figure' | 'table') {
  const wanted = normalizePrinted(text);
  if (!wanted) return;
  let match: { first: number; start: number; end: number } | undefined;
  for (let first = 0; first < words.length; first++) {
    if (first && !words[first - 1][5]) continue;
    let start = first;
    if (caption) {
      const label = caption === 'figure' ? /^(?:figure|fig\.)$/i : /^table$/i;
      if (!label.test(words[first][0]) || words[first][5] ||
          !/^[\dIVXLCDM]+[.:\d]*$/i.test(words[first + 1]?.[0] || '')) continue;
      start += 2;
    }
    let offset = 0;
    for (let i = start; i < words.length && offset < wanted.length; i++) {
      const [raw, , , , , eol] = words[i];
      let word = normalizePrinted(raw);
      if (eol && word.endsWith('-') && !wanted.startsWith(word, offset)) word = word.slice(0, -1);
      if (!wanted.startsWith(word, offset)) break;
      offset += word.length;
      if (offset === wanted.length && eol) {
        if (match) return;
        match = { first, start, end: i + 1 };
      }
    }
  }
  return match;
}

// Keep theorem environments read-only. Their numbers and math glyphs
// exist only in the printed page, not in the literal environment source.
export function printedStatement(latex: string, words: PrintedWord[], box: number[]) {
  const kind = /^\\begin\{(definition|proposition|lemma|theorem|corollary|assumption|proof|remark|example|claim|conjecture|axiom)\*?\}/i.exec(latex)?.[1].toLowerCase();
  if (!kind) return;
  const [left, top, right, bottom] = box;
  let start = -1;
  for (let i = 0; i < words.length; i++) {
    const [label, x, y, size] = words[i];
    if ((i && !words[i - 1][5]) || label.toLowerCase().replace(/\.$/, '') !== kind ||
        x < left - size || x > right || y < top - 2 || y > bottom + 2) continue;
    if (start !== -1) return;
    start = i;
  }
  if (start === -1) return;
  let end = start;
  while (end < words.length) {
    const [, x, y, size] = words[end];
    if (end > start && words[end - 1][5] && (y > bottom + 2 || y <= words[end - 1][2] ||
        y - words[end - 1][2] > size * 1.55 || x < left - size || x >= right)) break;
    end++;
  }
  return { first: start, start, end };
}

// SyncTeX can report the preceding float's box for a short paragraph. Only
// correct it when the whole paragraph identifies one complete printed line.
export function uniquePrintedLine(text: string, words: PrintedWord[]) {
  const normalize = normalizePrinted;
  const wanted = normalize(text);
  if (!wanted) return;
  let match: number[] | undefined;
  let start = 0;
  for (let i = 0; i < words.length; i++) {
    if (!words[i][5] && i < words.length - 1) continue;
    const line = words.slice(start, i + 1);
    if (normalize(line.map(w => w[0]).join('')) === wanted) {
      if (match) return;
      match = line.map((_, j) => start + j);
    }
    start = i + 1;
  }
  return match;
}

function position(word: Run, offset: number) {
  const i = Math.min(word.end, Math.max(word.start, offset)) - word.start;
  return word.x + (word.stops?.[i] ?? word.width * i / (word.end - word.start));
}

export function runAt(words: Run[], offset: number) {
  // Adjacent lines of Chinese text share one offset. At a new line or
  // page, draw the caret before its first character, not after the last.
  return words.find(word => word.start === offset) ??
    words.find(word => word.start < offset && offset <= word.end);
}

function part(word: Run, start: number, end: number, delta: number): Run {
  const x = position(word, start);
  const stops = word.stops?.slice(start - word.start, end - word.start + 1).map(n => n - (x - word.x));
  return { ...word, x, width: position(word, end) - x, start: start + delta, end: end + delta, stops };
}

// A pending edit changes DOM offsets immediately. Keep unaffected words
// clickable at their original printed positions until TeX repaginates.
export function editedRuns(words: Run[], from: number, to: number, typed: Run, lineEnd = Infinity) {
  const delta = typed.end - to;
  // Temporarily fit the insertion and the rest of the edited word before
  // the next printed word. Never draw over its unchanged letters.
  const next = words.find(word => word.start > to && word.y === typed.y && word.x > typed.x);
  const right = Math.min(lineEnd, next?.x ?? Infinity);
  const suffix = words.find(word => word.start <= to && word.end > to && word.y === typed.y);
  const width = typed.width + (suffix ? position(suffix, suffix.end) - position(suffix, to) : 0);
  const ratio = width > 0 ? Math.max(0, Math.min(1, (right - typed.x) / width)) : 1;
  if (ratio < 1) typed = { ...typed, width: typed.width * ratio };
  const result: Run[] = [];
  for (const word of words) {
    if (word.end <= from) result.push(word);
    else if (word.start < from) result.push(part(word, word.start, from, 0));
  }
  if (typed.end > from) result.push(typed);
  for (const word of words) {
    if (word.end <= to) continue;
    const rest = word.start >= to ? { ...word, start: word.start + delta, end: word.end + delta } : part(word, to, word.end, delta);
    if (word === suffix) {
      rest.x = typed.x + typed.width;
      rest.width *= ratio;
      if (ratio < 1) rest.stops = rest.stops?.map(stop => stop * ratio);
    }
    result.push(rest);
  }
  return result;
}

export function removePreview(block: HTMLElement) {
  const layout = layouts.get(block);
  layout?.preview?.remove();
  if (layout) layout.preview = undefined;
  if (block.classList.contains('ve-live-ink')) block.classList.remove('ve-live-ink');
}

// Repaint only changed glyphs at the PDF baselines, even across a column or
// page break. The overlay never participates in source, selection or history.
function paintChanges(block: HTMLElement, layout: Layout, from: number, to: number, inserted: number) {
  const page = block.closest('.ve-page')?.querySelector<HTMLElement>('.ve-pdf-page[data-page="' + block.dataset.page + '"]');
  if (!page) return;
  const ns = 'http://www.w3.org/2000/svg';
  const layer = document.createElementNS(ns, 'svg');
  layer.classList.add('ve-format-preview');
  layer.setAttribute('contenteditable', 'false');
  layer.setAttribute('aria-hidden', 'true');
  layer.style.left = page.style.left;
  layer.style.top = page.style.top;
  layer.style.transform = `scale(${scale})`;
  const ink = document.createElementNS(ns, 'g');
  const mask = (word: Run, start: number, end: number, bg: string) => {
    const rect = document.createElementNS(ns, 'rect');
    rect.setAttribute('x', String(position(word, start)));
    rect.setAttribute('y', String(word.y - word.size * .9));
    rect.setAttribute('width', String(position(word, end) - position(word, start)));
    rect.setAttribute('height', String(word.size * 1.18));
    rect.setAttribute('fill', bg);
    layer.append(rect);
  };
  const text = blockText(block);
  const styles = textStyles(block, layout.readFormat);
  const delta = from + inserted - to;
  if (from < to || inserted) {
    const suffix = layout.visible.find(word => word.start === from + inserted);
    for (const word of layout.printed) {
      // A deletion moves the suffix left. Erase the old end of the word
      // too, or its last letters will appear twice until the PDF arrives.
      const moved = suffix && word.y === suffix.y && word.start <= to && word.end > to;
      if (moved || word.start < to && word.end > from) mask(word, from, moved ? word.end : to, '#fff');
    }
  }
  let current = 0, previous = 0;
  for (const word of layout.visible) {
    while (styles[current]?.end <= word.start) current++;
    for (let i = current; i < styles.length && styles[i].start < word.end; i++) {
      const { start, end, format, key } = styles[i];
      const a = Math.max(start, word.start), b = Math.min(end, word.end);
      const shift = a >= from + inserted ? delta : 0;
      while (layout.styles[previous]?.end <= a - shift) previous++;
      const old = layout.styles[previous];
      // The suffix of a word moves with the insertion. All other unchanged
      // text stays in the original PDF, with its exact typeface and spacing.
      if ((b <= from || a >= from + inserted && word.start !== from + inserted) &&
          old?.key === key && old.start <= a - shift && old.end >= b - shift) continue;
      const width = position(word, b) - position(word, a);
      if (width <= 0) continue;
      mask(word, a, b, format.bg);
      const run = document.createElementNS(ns, 'text');
      run.setAttribute('x', String(position(word, a)));
      run.setAttribute('y', String(word.y));
      run.setAttribute('fill', format.color);
      run.setAttribute('font-size', String(word.size));
      run.setAttribute('textLength', String(width));
      run.setAttribute('lengthAdjust', 'spacingAndGlyphs');
      run.style.fontFamily = fontFamily(format.font);
      if (format.size) run.style.fontSize = parseFloat(format.size) + 'px';
      if (format.bold || block.matches('.ve-heading')) run.style.fontWeight = '700';
      if (format.italic) run.style.fontStyle = 'italic';
      if (format.underline) run.style.textDecoration = 'underline';
      run.textContent = text.slice(a, b);
      ink.append(run);
    }
  }
  if (layer.childElementCount) {
    layer.append(ink);
    block.parentElement!.append(layer);
    layout.preview = layer;
    block.classList.add('ve-live-ink');
  }
}

let measurement: CanvasRenderingContext2D | null | undefined;

function changedRange(original: string, current: string) {
  let from = 0, tail = 0;
  while (from < original.length && original[from] === current[from]) from++;
  while (tail < Math.min(original.length, current.length) - from &&
    original[original.length - tail - 1] === current[current.length - tail - 1]) tail++;
  return { from, to: original.length - tail, end: current.length - tail };
}

export function showTyping(block: HTMLElement) {
  const layout = layouts.get(block);
  if (!layout?.printed.length) return;
  const { text: original, printed } = layout;
  const current = blockText(block);
  removePreview(block);
  if (original === current) {
    layout.visible = printed;
    layout.pendingText = undefined;
    block.dataset.typing = '';
    paintChanges(block, layout, current.length, current.length, 0);
    return;
  }
  const total = changedRange(original, current);
  // For successive edits on separate lines use the latest caret map. A
  // single prefix/suffix diff would squeeze both edits onto the first line.
  const previous = layout.pendingText;
  const continued = previous !== undefined && layout.visible.length > 0 && total.to > total.from &&
    runAt(printed, total.from)?.y !== runAt(printed, total.to)?.y;
  const words = continued ? layout.visible : printed;
  const { from, to, end } = continued ? changedRange(previous, current) : total;
  const first = runAt(words, from) ?? words.find(word => word.start > from) ?? words.at(-1)!;
  const page = block.closest('.ve-page')?.querySelector<HTMLElement>('.ve-pdf-page[data-page="' + block.dataset.page + '"]');
  if (!page) return;
  const x = position(first, from);
  const left = page.offsetLeft + x * scale - block.offsetLeft;
  const change = current.slice(from, end);
  block.dataset.typing = change;
  measurement ??= document.createElement('canvas').getContext('2d');
  const style = getComputedStyle(block);
  if (measurement) measurement.font = style.font || style.fontSize + ' ' + style.fontFamily;
  const width = (measurement?.measureText(change).width ?? 0) / scale;
  const lineEnd = x + Math.max(first.size * scale, block.offsetWidth - left) / scale;
  layout.visible = editedRuns(words, from, to, {
    start: from, end: from + change.length, x, y: first.y, size: first.size, width,
  }, lineEnd);
  // Ordinary insertions need native wrapping. A fragmented paragraph must
  // keep the PDF hit boxes on every column/page while the draft compiles.
  const fragmented = block.style.clipPath || block.matches('.ve-list');
  layout.pendingText = fragmented ? current : undefined;
  if (total.from === total.end || fragmented) {
    paintChanges(block, layout, total.from, total.to, total.end - total.from);
  }
}

function lockedBoundary(node: Node, locked: HTMLElement, after: boolean) {
  const parent = locked.parentNode;
  if (!parent) return;
  const index = Array.from(parent.childNodes).indexOf(locked);
  if (index < 0) return;
  return { node: parent, index: index + (after ? 1 : 0) };
}

function textPoint(block: HTMLElement, index: number, forward = false) {
  for (const { node, start, end } of textNodes(block)) {
    if (index < start) return;
    if (forward && index === end) continue;
    if (index <= end) {
      const locked = lockedAncestor(node, block);
      if (!locked || !block.contains(locked) || block.hasAttribute('data-printed-statement'))
        return { node, index: index - start };
      if (locked === block) return;
      if (index === start) return lockedBoundary(node, locked, false);
      if (index === end) return lockedBoundary(node, locked, true);
      return lockedBoundary(node, locked, index - start >= (end - start) / 2);
    }
  }
  // An empty or trailing locked node has no text position after it on its own.
  if (index >= 0) return { node: block, index: block.childNodes.length };
}

// Native caret hit testing uses fallback font widths. Snap clicks and mouse
// drags to words on the PDF without inserting spans in the source DOM.
export function printedPoint(block: HTMLElement, x: number, y: number, wholeWord: boolean, exact = false) {
  if (block.hasAttribute('data-printed-caption') && block.closest('.ve-modified')) return;
  const words = layouts.get(block)?.visible;
  const page = block.closest('.ve-page')?.querySelector<HTMLElement>('.ve-pdf-page[data-page="' + block.dataset.page + '"]');
  if (!words?.length || !page) return;
  const rect = page.getBoundingClientRect();
  const ratio = rect.width / parseFloat(page.style.width) * scale;
  const px = (x - rect.left) / ratio, py = (y - rect.top) / ratio;
  let nearest: Run | undefined, distance = Infinity;
  for (const word of words) {
    const dy = Math.abs(py - word.y + word.size * 0.33);
    const dx = Math.max(0, word.x - px, px - word.x - word.width);
    if (exact && dx > 1) continue;
    if (dy > word.size * 0.8 || dy + dx >= distance) continue;
    nearest = word;
    distance = dy + dx;
  }
  if (!nearest) return;
  const { start, end } = nearest;
  const text = blockText(block);
  let offset = start, hit = start;
  for (const letter of text.slice(start, end)) {
    const next = hit + letter.length;
    if (px >= (position(nearest, hit) + position(nearest, next)) / 2) offset = next;
    if (px <= position(nearest, next) || next === end) break;
    hit = next;
  }
  if (nearest.marker && px >= nearest.marker.left) offset = nearest.marker.offset;
  let from = start, to = end;
  if (wholeWord) {
    let i = words.indexOf(nearest), j = i;
    const joins = (k: number) => {
      const left = words[k], right = words[k + 1];
      return left?.hyphenated && right?.start === left.end && left.y !== right.y &&
        /\p{L}$/u.test(text.slice(left.start, left.end)) && /^\p{L}/u.test(text.slice(right.start, right.end));
    };
    while (joins(i - 1)) from = words[--i].start;
    while (joins(j)) to = words[++j].end;
  }
  if (wholeWord && /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text.slice(start, end))) {
    const segment = typeof Intl.Segmenter === 'function'
      ? new Intl.Segmenter(undefined, { granularity: 'word' }).segment(text).containing(hit) : undefined;
    from = segment?.index ?? hit;
    to = from + (segment?.segment.length ?? (text.codePointAt(hit)! > 0xffff ? 2 : 1));
  }
  const a = textPoint(block, wholeWord ? from : offset, wholeWord || offset === start);
  const b = wholeWord ? textPoint(block, to) : a;
  if (a && b) return { a, b };
}

function textOffset(block: HTMLElement, node: Node, index: number) {
  const prefix = document.createRange();
  prefix.selectNodeContents(block);
  prefix.setEnd(node, index);
  const offset = prefix.toString().length;
  if (!block.matches('.ve-list')) return offset;
  if (node === block) return offset + Math.min(index, Math.max(0, block.children.length - 1));
  const item = (node instanceof Element ? node : node.parentElement)?.closest('li');
  return offset + Math.max(0, Array.prototype.indexOf.call(block.children, item));
}

// Arrow keys can reveal the browser's invisible line on a different page.
// Keep native scrolling if the new PDF line would fall outside the old view.
export function printedFocusWasVisible(block: HTMLElement, selection: Selection, canvas: HTMLElement, scrollTop: number) {
  const words = layouts.get(block)?.visible;
  const { focusNode, focusOffset } = selection;
  if (!words || !focusNode || !block.contains(focusNode)) return false;
  const word = runAt(words, textOffset(block, focusNode, focusOffset));
  const page = block.closest('.ve-page')?.querySelector<HTMLElement>('.ve-pdf-page[data-page="' + block.dataset.page + '"]');
  if (!word || !page) return false;
  const rect = page.getBoundingClientRect(), viewport = canvas.getBoundingClientRect();
  const ratio = rect.width / parseFloat(page.style.width) * scale;
  const top = rect.top + canvas.scrollTop - scrollTop + (word.y - word.size * 0.85) * ratio;
  return top >= viewport.top && top + word.size * 1.08 * ratio <= viewport.bottom;
}

export function paintPrintedSelection(host: HTMLElement, press?: { node: Node; index: number } | null) {
  host.querySelector('.ve-selection')?.remove();
  for (const block of host.querySelectorAll('.ve-projected')) block.classList.remove('ve-projected');
  const selection = window.getSelection();
  if (!selection?.rangeCount || !host.contains(document.activeElement)) return;
  const range = selection.getRangeAt(0);
  const node = range.commonAncestorContainer;
  if (!host.contains(node)) return;
  const single = (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>('.ve-block');
  const blocks = single ? [single] : Array.from(host.querySelectorAll<HTMLElement>(':scope > .ve-block')).filter(b => range.intersectsNode(b));
  const layer = document.createElement('div');
  layer.className = 've-selection';
  layer.setAttribute('aria-hidden', 'true');
  for (const owner of blocks) {
    const block = owner.querySelector<HTMLElement>('[data-printed-caption]') ?? owner;
    if (owner !== block && (owner.classList.contains('ve-modified') || !range.intersectsNode(block))) continue;

    const words = layouts.get(block)?.visible;
    const page = host.querySelector<HTMLElement>('.ve-pdf-page[data-page="' + block.dataset.page + '"]');
    if (!words?.length || !page) continue;
    // While the mouse is held, native hit testing treats a paragraph split
    // across pages as one rectangle. Paint the PDF hit without changing the
    // browser's drag selection or waiting for the click to correct it.
    const pressed = range.collapsed && press && (block.style.clipPath || block.matches('.ve-list')) && block.matches(':active') &&
      block.contains(press.node) && press.index <= (press.node.textContent?.length ?? 0);
    const start = pressed ? textOffset(block, press.node, press.index)
      : block.contains(range.startContainer) ? textOffset(block, range.startContainer, range.startOffset) : 0;
    const end = range.collapsed ? start : block.contains(range.endContainer) ? textOffset(block, range.endContainer, range.endOffset) : blockText(block).length;
    const caret = range.collapsed ? runAt(words, start) : undefined;
    const x = parseFloat(page.style.left), y = parseFloat(page.style.top);
    const before = layer.childElementCount;
    for (const word of words) {
      if (range.collapsed ? word !== caret : word.end <= start || word.start >= end) continue;
      const left = position(word, start);
      const mark = document.createElement('span');
      mark.className = range.collapsed ? 've-caret' : 've-highlight';
      mark.style.left = x + left * scale + 'px';
      mark.style.top = y + (word.y - word.size * 0.85) * scale + 'px';
      mark.style.height = word.size * 1.08 * scale + 'px';
      if (!range.collapsed) mark.style.width = (position(word, end) - left) * scale + 'px';
      layer.append(mark);
      if (range.collapsed) break;
    }
    if (layer.childElementCount > before) owner.classList.add('ve-projected');
  }
  if (layer.childElementCount) {
    // A selection can continue beyond the first page's clipping boundary.
    layer.contentEditable = 'false';
    host.append(layer);
  }
}
