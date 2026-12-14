import { createHash } from 'node:crypto';
import type { DeclaredNoteLink, DeclaredNoteLinkEdit, PreparedNoteOptions } from '../shared.ts';
import type { Op } from '../../engine/src/types.ts';
import { isHayagrivaText, parseBibliography, type BibEntry } from '../../engine/src/core/bib-parse.ts';
import { opcodes } from '../../engine/src/core/diff.ts';
import { textEdits } from '../../engine/src/core/text-edits.ts';
import { noteOptionsSummary } from './prepared-note-options.ts';

const isHayagrivaYaml = (file: string, ...texts: string[]) =>
  /\.ya?ml$/i.test(file) && texts.some(isHayagrivaText);

const language = 'papilot-note-links';

export function noteLinksInstructions() {
  return `After your normal concise summary, append one fenced block whose language is ${language}, mapping each numbered note you edited the manuscript for (1-based) to the edits you made for it, in this JSON shape:
{"links":[{"note":1,"edits":[{"file":"relative/path.tex","text":"distinctive substring of your new or inserted text"}]}]}
For a pure deletion, use {"file":"relative/path.tex","removed":"distinctive substring removed from the original file"} instead of text. Include every edited note, especially edits in a different line, paragraph, or file from the marked passage. Omit notes answered in chat without editing the manuscript. Use repository-relative paths with forward slashes. This block is application metadata hidden from the author.`;
}

const fenceLine = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)/;

function normalizeFilePath(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  if (!normalized || normalized.length > 500 || normalized.includes('\0') || normalized.startsWith('/')) return null;
  if (normalized.split('/').some(part => !part || part === '.' || part === '..')) return null;
  return normalized;
}

function validSnippet(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (!value.trim() || value.length > 20000 || value.includes('\0')) return undefined;
  return value;
}

function validSpan(value: any, maxLen: number): [number, number] | undefined {
  if (!Array.isArray(value) || value.length !== 2) return undefined;
  const [a, b] = value;
  if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b < a || b > maxLen) return undefined;
  return [a, b];
}

function validOldRange(value: any): [number, number] | undefined {
  if (!Array.isArray(value) || value.length !== 2) return undefined;
  const [a, b] = value;
  if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b < a) return undefined;
  return [a, b];
}

function validBaseHash(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) ? value : undefined;
}

function validEdit(edit: any): DeclaredNoteLinkEdit | null {
  const file = normalizeFilePath(edit?.file);
  if (!file) return null;
  const text = validSnippet(edit?.text);
  const removed = validSnippet(edit?.removed);
  if (!text && !removed) return null;
  const textSpan = text && text === text.trim() ? validSpan(edit?.textSpan, text.length) : undefined;
  const removedSpan = removed && removed === removed.trim() ? validSpan(edit?.removedSpan, removed.length) : undefined;
  const baseHash = validBaseHash(edit?.baseHash);
  const oldRange = baseHash ? validOldRange(edit?.oldRange) : undefined;
  return {
    file,
    ...(text ? { text } : {}),
    ...(removed ? { removed } : {}),
    ...(textSpan ? { textSpan } : {}),
    ...(removedSpan ? { removedSpan } : {}),
    ...(oldRange ? { oldRange } : {}),
    ...(baseHash ? { baseHash } : {}),
  };
}

function linksObject(text: string) {
  try {
    const value = JSON.parse(text);
    return Object.keys(value).length === 1 && Array.isArray(value.links) && value.links.length > 0 && value.links.every((entry: any) =>
      Number.isInteger(entry?.note) && entry.note >= 1 && Array.isArray(entry.edits) && entry.edits.length > 0
      && entry.edits.every((edit: any) => typeof edit?.file === 'string' && edit.file.trim().length > 0 && (typeof edit?.text === 'string' || typeof edit?.removed === 'string')));
  } catch { return false; }
}

function objectEnd(text: string, start: number) {
  let depth = 0, quoted = false;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (quoted && char === '\\') i++;
    else if (char === '"') quoted = !quoted;
    else if (!quoted && (char === '{' || char === '[')) depth++;
    else if (!quoted && (char === '}' || char === ']') && --depth === 0) return i + 1;
  }
  return -1;
}

function unmarkedLinks(text: string, streaming: boolean) {
  let summary = '', cursor = 0, hidden = false;
  const payloads: string[] = [];
  const objects = /^[ \t]*[[{]/gm;
  for (let match; (match = objects.exec(text));) {
    const start = objects.lastIndex - 1;
    const tail = text.slice(start);
    const prefix = tail.slice(0, 80).replace(/\s/g, '');
    const possible = /^\{\s*"links"\s*:/.test(tail) || (streaming && '{"links":'.startsWith(prefix));
    if (!possible && !/^\{\s*["}]|^\[\s*(?:["{[\]0-9-]|true|false|null)/.test(tail)) continue;
    const end = objectEnd(text, start);
    if (!possible) {
      if (end === -1) continue;
      objects.lastIndex = end;
      continue;
    }
    const candidate = end === -1 ? tail : text.slice(start, end);
    if (end === -1 ? streaming || /^\{\s*"links"\s*:\s*\[\s*\{\s*"note"\s*:\s*\d+[\s\S]*?"edits"\s*:\s*\[/.test(candidate) : linksObject(candidate)) {
      hidden = true;
      summary += text.slice(cursor, match.index);
      cursor = end === -1 ? text.length : end;
      if (end !== -1) payloads.push(candidate);
    }
    if (end === -1) break;
    objects.lastIndex = end;
  }
  return { summary: hidden ? (summary + text.slice(cursor)) : text, payloads, hidden };
}

function scanNoteLinks(text: string, streaming: boolean, allowGeneric = true) {
  if (!/[`~{]/.test(text)) return { summary: text, payloads: [] as string[] };
  let summary = '', hidden = false, plain = '';
  const payloads: string[] = [];
  let fence: { delimiter: string; lang: string; opener: string; body: string } | undefined;
  const flushPlain = (live: boolean) => {
    if (!allowGeneric) { summary += plain; plain = ''; return; }
    const result = unmarkedLinks(plain, live);
    summary += result.summary; payloads.push(...result.payloads); hidden ||= result.hidden; plain = '';
  };
  const close = (closing: string) => {
    if (!fence) return;
    const { lang, opener, body } = fence;
    if (lang === language) { hidden = true; if (closing || !streaming) payloads.push(body); }
    else if (allowGeneric && (lang.toLowerCase() === 'json' || !lang)) {
      const candidate = !closing && streaming ? body.replace(/(?:^|\n) {0,3}[`~]{1,2}$/, '') : body;
      const result = unmarkedLinks(candidate, !closing && streaming);
      if (result.hidden && !result.summary.trim()) { hidden = true; payloads.push(...result.payloads); }
      else if (!closing && streaming && !candidate.trim()) hidden = true;
      else summary += opener + body + closing;
    } else summary += opener + body + closing;
    fence = undefined;
  };
  for (const line of text.match(/[^\n]*\n|[^\n]+$/g) || []) {
    const content = line.replace(/\r?\n$/, ''), opening = content.match(fenceLine);
    if (fence) {
      if (opening && opening[1][0] === fence.delimiter[0] && opening[1].length >= fence.delimiter.length && !opening[2].trim()) close(line);
      else fence.body += line;
      continue;
    }
    const partial = streaming && !line.endsWith('\n') && content.match(/^ {0,3}(?:`+|~+)[ \t]*([a-z-]*)$/i);
    if (partial && (language.startsWith(partial[1]) || (allowGeneric && 'json'.startsWith(partial[1].toLowerCase())))) { hidden = true; continue; }
    if (opening && (opening[1][0] === '~' || !opening[2].includes('`'))) {
      flushPlain(false);
      fence = { delimiter: opening[1], lang: opening[2].trim().split(/[ \t]+/, 1)[0], opener: line, body: '' };
    } else plain += line;
  }
  if (fence) close('');
  else flushPlain(streaming);
  return { summary: hidden ? summary.trimEnd() : summary, payloads };
}

export function noteLinksSummary(text: string, streaming = false, allowGeneric = true) {
  return scanNoteLinks(text, streaming, allowGeneric).summary;
}

/** Hide all Papilot application metadata blocks (note options and note links) from assistant chat text. */
export function assistantSummary(text: string, streaming = false, options?: { noteLinks?: boolean }) {
  return noteLinksSummary(noteOptionsSummary(text, streaming), streaming, options?.noteLinks ?? true);
}

export function mergeDeclaredNoteLinks(...groups: DeclaredNoteLink[][]): DeclaredNoteLink[] {
  const byNote = new Map<number, { edits: DeclaredNoteLinkEdit[]; seen: Set<string> }>();
  for (const group of groups) {
    for (const entry of group) {
      let bucket = byNote.get(entry.note);
      if (!bucket) { bucket = { edits: [], seen: new Set() }; byNote.set(entry.note, bucket); }
      for (const edit of entry.edits) {
        const key = JSON.stringify([edit.file, edit.text ?? '', edit.removed ?? '', edit.textSpan ?? null, edit.removedSpan ?? null, edit.oldRange ?? null, edit.baseHash ?? null]);
        if (bucket.seen.has(key)) continue;
        bucket.seen.add(key);
        bucket.edits.push(edit);
      }
    }
  }
  return [...byNote.entries()].sort((a, b) => a[0] - b[0]).map(([note, { edits }]) => ({ note, edits }));
}

export function readDeclaredNoteLinks(text: string, count: number): DeclaredNoteLink[] {
  if (count <= 0 || text.length > 1024 * 1024) return [];
  const { payloads } = scanNoteLinks(text, false);
  const parsed: DeclaredNoteLink[] = [];
  for (const payload of payloads) {
    let value: any;
    try { value = JSON.parse(payload); } catch { continue; }
    if (!Array.isArray(value?.links)) continue;
    for (const entry of value.links) {
      if (!Number.isInteger(entry?.note) || entry.note < 1 || entry.note > count || !Array.isArray(entry.edits)) continue;
      const edits = entry.edits.map(validEdit).filter((edit: DeclaredNoteLinkEdit | null): edit is DeclaredNoteLinkEdit => edit !== null);
      if (edits.length) parsed.push({ note: entry.note, edits });
    }
  }
  return mergeDeclaredNoteLinks(parsed);
}

function narrowWindow(source: string, at: number, radius = 12): string {
  let lo = Math.max(0, at - radius), hi = Math.min(source.length, at + radius);
  while (lo > 0 && /[\p{L}\p{N}_]/u.test(source[lo - 1])) lo--;
  while (hi < source.length && /[\p{L}\p{N}_]/u.test(source[hi])) hi++;
  return source.slice(lo, hi).trim();
}

/** Extract narrow fallback edit anchors from prepared note options, using only the varied spans of `find` vs `replace` (or a tight local window for pure insertions) so surrounding disambiguation context cannot cross-contaminate neighboring notes. */
export function declaredLinksFromOptions(options: PreparedNoteOptions[] | undefined): DeclaredNoteLink[] {
  if (!options?.length) return [];
  const links: DeclaredNoteLink[] = [];
  for (const entry of options) {
    if (!Number.isInteger(entry?.note) || entry.note < 1) continue;
    const edits: DeclaredNoteLinkEdit[] = [];
    for (const option of entry.options || []) {
      for (const edit of option.edits || []) {
        const snippets: string[] = [];
        if (typeof edit.find === 'string' && typeof edit.replace === 'string') {
          for (const [, a, b] of textEdits(edit.find, edit.replace)) {
            const varied = edit.find.slice(a, b).trim();
            if (varied) snippets.push(varied);
            else {
              const local = narrowWindow(edit.find, a);
              if (local) snippets.push(local);
            }
          }
        }
        if (!snippets.length && typeof edit.find === 'string') snippets.push(edit.find);
        for (const snippet of snippets) {
          const clean = validEdit({ file: edit.file, text: snippet });
          if (clean) edits.push(clean);
        }
      }
    }
    if (edits.length) links.push({ note: entry.note, edits });
  }
  return mergeDeclaredNoteLinks(links);
}

function wordPunctEdits(prev: string, next: string): Op[] {
  const tokenize = (s: string) => s.match(/[\p{L}\p{N}_]+|[^\p{L}\p{N}_]/gu) ?? [];
  const left = tokenize(prev), right = tokenize(next);
  const offsets = (tokens: string[]) => {
    const out = [0];
    for (const tok of tokens) out.push(out.at(-1)! + tok.length);
    return out;
  };
  const l = offsets(left), r = offsets(right);
  let p = 0;
  const minLen = Math.min(left.length, right.length);
  while (p < minLen && left[p] === right[p]) p++;
  let s = 0;
  while (s < minLen - p && left[left.length - 1 - s] === right[right.length - 1 - s]) s++;
  if (p + s < minLen) s = 0;
  const midL = left.slice(p, left.length - s);
  const midR = right.slice(p, right.length - s);
  if (!midL.length && !midR.length) return [];
  return opcodes(midL, midR)
    .filter(([tag]) => tag !== 'equal')
    .map(([tag, i, j, x, y]): Op => [tag, l[p + i], l[p + j], r[p + x], r[p + y]]);
}

type BibChunk = { text: string; start: number; end: number; field?: string };

/** Split a bibliography slice into balanced field-assignment chunks (`name={...}`,
 *  `name="...""`, `name=macro`, or Hayagriva `name: value`) separated from punctuation
 *  and whitespace so LCS never aligns punctuation across different fields. */
function tokenizeBibChunks(text: string): BibChunk[] {
  const out: BibChunk[] = [];
  let i = 0;
  let flowDepth = 0;
  const atFieldBoundary = (pos: number) => {
    if (pos === 0) return true;
    let k = pos - 1;
    while (k >= 0 && (text[k] === ' ' || text[k] === '\t')) k--;
    return k < 0 || text[k] === '\n' || text[k] === '\r' || text[k] === ',' || text[k] === '{' || text[k] === '(';
  };
  const scanBalanced = (pos: number, open: string, close: string): number => {
    let depth = 0;
    for (let k = pos; k < text.length; k++) {
      if (text[k] === open) depth++;
      else if (text[k] === close && --depth === 0) return k + 1;
    }
    return text.length;
  };
  const scanQuoted = (pos: number): number => {
    let depth = 0;
    for (let k = pos + 1; k < text.length; k++) {
      if (text[k] === '{') depth++;
      else if (text[k] === '}' && depth > 0) depth--;
      else if (text[k] === '"' && depth === 0) return k + 1;
    }
    return text.length;
  };
  const scanYamlDoubleQuoted = (pos: number): number => {
    for (let k = pos + 1; k < text.length; k++) {
      if (text[k] === '\\' && k + 1 < text.length) { k++; continue; }
      if (text[k] === '"') return k + 1;
    }
    return text.length;
  };
  const scanSingleQuoted = (pos: number): number => {
    for (let k = pos + 1; k < text.length; k++) {
      if (text[k] === "'") {
        if (text[k + 1] === "'") { k++; continue; }
        return k + 1;
      }
    }
    return text.length;
  };
  const scanYamlFlow = (pos: number, open: string, close: string): number => {
    let depth = 0;
    for (let k = pos; k < text.length; k++) {
      const prevCh = k > pos ? text[k - 1] : '';
      const canStartQuote = k === pos || /[\s{[,:]/.test(prevCh);
      if (canStartQuote && text[k] === '"') { k = scanYamlDoubleQuoted(k) - 1; continue; }
      if (canStartQuote && text[k] === "'") { k = scanSingleQuoted(k) - 1; continue; }
      if (text[k] === '#' && (k === pos || /\s/.test(prevCh))) {
        while (k < text.length && text[k] !== '\n' && text[k] !== '\r') k++;
        continue;
      }
      if (text[k] === open) depth++;
      else if (text[k] === close && --depth === 0) return k + 1;
    }
    return text.length;
  };
  const consumeIndentedLines = (pos: number, baseIndent: number, allowSameIndentSeq = false): number => {
    let cur = pos;
    let lastContentEnd = pos;
    while (cur < text.length) {
      const nl = text[cur] === '\r' && text[cur + 1] === '\n' ? 2 : text[cur] === '\n' || text[cur] === '\r' ? 1 : 0;
      if (!nl) break;
      const nextLine = cur + nl;
      let nextEnd = nextLine;
      while (nextEnd < text.length && text[nextEnd] !== '\n' && text[nextEnd] !== '\r') nextEnd++;
      const lineText = text.slice(nextLine, nextEnd);
      if (/^[ \t]*$/.test(lineText)) {
        cur = nextEnd;
        continue;
      }
      const lineIndent = lineText.match(/^[ \t]*/)![0].length;
      if (lineIndent < baseIndent) break;
      if (lineIndent === baseIndent && !(allowSameIndentSeq && /^-(?:[ \t]|$)/.test(lineText.slice(lineIndent)))) break;
      lastContentEnd = nextEnd;
      cur = nextEnd;
    }
    return lastContentEnd;
  };
  while (i < text.length) {
    if (/\s/.test(text[i])) {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j]) && text[j] !== '\n' && text[i] !== '\n') j++;
      out.push({ text: text.slice(i, j), start: i, end: j });
      i = j;
      continue;
    }
    if (text[i] === '@') {
      const m = /^@[A-Za-z]+\s*[{(]\s*[^,\s})]*/.exec(text.slice(i));
      if (m) {
        out.push({ text: m[0], start: i, end: i + m[0].length });
        i += m[0].length;
        continue;
      }
    }
    if (atFieldBoundary(i)) {
      const bibMatch = /^([A-Za-z][A-Za-z0-9_-]*)(\s*=\s*)/.exec(text.slice(i));
      if (bibMatch) {
        let j = i + bibMatch[0].length;
        while (j < text.length) {
          while (j < text.length && /\s/.test(text[j])) j++;
          if (j >= text.length) break;
          if (text[j] === '{') j = scanBalanced(j, '{', '}');
          else if (text[j] === '"') j = scanQuoted(j);
          else {
            const word = /^[^\s=,{}()"#%]+/.exec(text.slice(j));
            if (!word) break;
            j += word[0].length;
          }
          let k = j;
          while (k < text.length && /\s/.test(text[k])) k++;
          if (text[k] === '#') { j = k + 1; continue; }
          break;
        }
        if (j > i + bibMatch[0].length) {
          out.push({ text: text.slice(i, j), start: i, end: j, field: bibMatch[1].toLowerCase() });
          i = j;
          continue;
        }
      }
      const yamlMatch = /^(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([A-Za-z][A-Za-z0-9_-]*))(:[ \t]*)/.exec(text.slice(i));
      if (yamlMatch) {
        const yamlFieldName = (yamlMatch[1] ?? yamlMatch[2] ?? yamlMatch[3]).toLowerCase();
        const yamlColon = yamlMatch[4];
        const lineStart = text.lastIndexOf('\n', i - 1) + 1;
        const indent = i - lineStart;
        const isLineLeading = /^[ \t]*$/.test(text.slice(lineStart, i));
        let j = i + yamlMatch[0].length;
        const atNewline = j < text.length && (text[j] === '\n' || text[j] === '\r');
        // Skip top-level Hayagriva entry headers (`key:\n`, `key: # comment`, or `key: { ... }` at column 0)
        // so the entry's own nested fields are tokenized individually.
        const isTopLevelEntryHeader = isLineLeading && indent === 0 && (atNewline || text[j] === '{' || text[j] === '#');
        if (!isTopLevelEntryHeader) {
          if (atNewline) {
            // Multiline YAML block value (including indentless sequences `author:\n  - Smith`):
            // consume all following continuation lines belonging to this field.
            const lastContentEnd = consumeIndentedLines(j, indent, true);
            if (lastContentEnd > j) {
              out.push({ text: text.slice(i, lastContentEnd), start: i, end: lastContentEnd, field: yamlFieldName });
              i = lastContentEnd;
              continue;
            }
          } else if (yamlColon.length > 1) {
            if (text[j] === '{') j = scanYamlFlow(j, '{', '}');
            else if (text[j] === '[') j = scanYamlFlow(j, '[', ']');
            else if (text[j] === '"') j = scanYamlDoubleQuoted(j);
            else if (text[j] === "'") j = scanSingleQuoted(j);
            else if (isLineLeading && flowDepth === 0) {
              // In block-style YAML (`  author: Smith, Alice`), commas are part of the scalar value;
              // inside flow mappings (`a: {type: article,\n  date: 2021, author: Alice}`), commas separate fields.
              while (j < text.length && text[j] !== '\n' && text[j] !== '\r') j++;
              while (j > i + yamlMatch[0].length && (text[j - 1] === ' ' || text[j - 1] === '\t')) j--;
            } else {
              while (j < text.length && text[j] !== ',' && text[j] !== '}' && text[j] !== '\n' && text[j] !== '\r') j++;
              while (j > i + yamlMatch[0].length && (text[j - 1] === ' ' || text[j - 1] === '\t')) j--;
            }
            if (isLineLeading && flowDepth === 0) {
              // Include trailing inline `# comment` and any more-indented continuation lines
              // (e.g. plain multiline scalars `title: New\n    Model`, `>-`/`|-` block scalars).
              const trail = /^[ \t]*#[^\r\n]*/.exec(text.slice(j));
              if (trail) j += trail[0].length;
              let lineEnd = j;
              while (lineEnd < text.length && (text[lineEnd] === ' ' || text[lineEnd] === '\t')) lineEnd++;
              const continued = consumeIndentedLines(lineEnd, indent, false);
              if (continued > lineEnd) j = continued;
              while (j > i + yamlMatch[0].length && (text[j - 1] === ' ' || text[j - 1] === '\t')) j--;
            }
            if (j > i + yamlMatch[0].length) {
              out.push({ text: text.slice(i, j), start: i, end: j, field: yamlFieldName });
              i = j;
              continue;
            }
          }
        }
      }
    }
    const tok = /^[\p{L}\p{N}_]+|^[^\p{L}\p{N}_\s]/u.exec(text.slice(i));
    const len = tok ? tok[0].length : 1;
    const tokText = text.slice(i, i + len);
    if (tokText === '{') flowDepth++;
    else if (tokText === '}' && flowDepth > 0) flowDepth--;
    out.push({ text: tokText, start: i, end: i + len });
    i += len;
  }
  return out;
}

/** Locate exact BibTeX entry character spans inside a line range when multiple entries
 *  share a physical line (e.g. `@book{alpha,...} @book{Alpha,...}`). */
export function sameLineBibEntryRanges(text: string, rangeStart: number, rangeEnd: number): { key: string; start: number; end: number }[] {
  const slice = text.slice(rangeStart, rangeEnd);
  const starts: { key: string; start: number }[] = [];
  for (const match of slice.matchAll(/@([A-Za-z]+)\s*[{(]\s*([^,\s})]+)/g)) {
    if (/^(?:comment|preamble|string)$/i.test(match[1])) continue;
    starts.push({ key: match[2], start: rangeStart + match.index! });
  }
  return starts.map((item, i) => ({
    key: item.key,
    start: item.start,
    end: i + 1 < starts.length ? starts[i + 1].start : rangeEnd,
  }));
}

/** Field-aware token diff for bibliography text: pairs shared fields by name FIRST
 *  (including order-independent matching when fields are reordered) and refines each
 *  matched field value independently. */
export function bibTokenEdits(prev: string, next: string): Op[] {
  if (prev === next) return [];
  const left = tokenizeBibChunks(prev), right = tokenizeBibChunks(next);
  const lFields = left.filter(c => c.field), rFields = right.filter(c => c.field);
  if (!lFields.length || !rFields.length) return wordPunctEdits(prev, next);
  const orderedPairs: [BibChunk, BibChunk][] = [];
  for (const [ftag, fi1, fi2, fj1] of opcodes(lFields.map(c => c.field!), rFields.map(c => c.field!))) {
    if (ftag !== 'equal') continue;
    for (let k = 0; k < fi2 - fi1; k++) orderedPairs.push([lFields[fi1 + k], rFields[fj1 + k]]);
  }
  const rBuckets = new Map<string, BibChunk[]>();
  for (const rf of rFields) {
    const list = rBuckets.get(rf.field!) ?? [];
    list.push(rf);
    rBuckets.set(rf.field!, list);
  }
  const matchedLeft = new Map<BibChunk, BibChunk>();
  const matchedRight = new Set<BibChunk>();
  for (const lf of lFields) {
    const bucket = rBuckets.get(lf.field!);
    if (bucket?.length) {
      const rf = bucket.shift()!;
      matchedLeft.set(lf, rf);
      matchedRight.add(rf);
    }
  }
  if (!matchedLeft.size) return wordPunctEdits(prev, next);
  const out: Op[] = [];
  // When fields were reordered (more name-matched pairs exist than order-preserving LCS
  // can align) AND every non-punctuation residual between/after fields is pure comment lines
  // (`# ...` or `% ...`), diff shared fields by name and standalone comment gaps separately
  // so unchanged moved fields and comments emit no spurious edits while unparsed syntax is
  // never silently dropped.
  const commentGapsOf = (text: string, fields: BibChunk[]): { text: string; start: number; end: number }[] | null => {
    const gaps: { text: string; start: number; end: number }[] = [];
    const inspect = (start: number, end: number): boolean => {
      const slice = text.slice(start, end);
      if (!/[^\s,})]/u.test(slice)) return true;
      const lines = slice.match(/[^\n]*\n|[^\n]+$/g) ?? [];
      let off = start;
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed && !/^[,\s})]+$/.test(trimmed)) {
          if (!trimmed.startsWith('#') && !trimmed.startsWith('%')) return false;
          gaps.push({ text: trimmed, start: off, end: off + line.length });
        }
        off += line.length;
      }
      return true;
    };
    let pos = fields[0].start;
    for (const f of fields) {
      if (!inspect(pos, f.start)) return null;
      pos = f.end;
    }
    if (!inspect(pos, text.length)) return null;
    return gaps;
  };
  const splitHeadComments = (head: string): { core: string; gaps: { text: string; start: number; end: number }[] } => {
    const gaps: { text: string; start: number; end: number }[] = [];
    const lines = head.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    let off = 0;
    const coreLines: string[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('#') || trimmed.startsWith('%')) {
        gaps.push({ text: trimmed, start: off, end: off + line.length });
      } else {
        coreLines.push(line);
      }
      off += line.length;
    }
    return { core: coreLines.join('').trimEnd(), gaps };
  };
  const lHeadInfo = matchedLeft.size > orderedPairs.length ? splitHeadComments(prev.slice(0, lFields[0].start)) : null;
  const rHeadInfo = lHeadInfo ? splitHeadComments(next.slice(0, rFields[0].start)) : null;
  const lCommentGaps = lHeadInfo ? commentGapsOf(prev, lFields) : null;
  const rCommentGaps = lCommentGaps !== null && rHeadInfo ? commentGapsOf(next, rFields) : null;
  if (matchedLeft.size > orderedPairs.length && lHeadInfo && rHeadInfo && lCommentGaps !== null && rCommentGaps !== null) {
    if (lHeadInfo.core !== rHeadInfo.core) {
      for (const [t, sa, sb, sx, sy] of wordPunctEdits(lHeadInfo.core, rHeadInfo.core)) {
        out.push([t, sa, sb, sx, sy]);
      }
    }
    const allLComments = [...lHeadInfo.gaps, ...lCommentGaps];
    const allRComments = [...rHeadInfo.gaps, ...rCommentGaps];
    for (let idx = 0; idx < lFields.length; idx++) {
      const lf = lFields[idx];
      const rf = matchedLeft.get(lf);
      if (rf) {
        if (lf.text !== rf.text) {
          for (const [t, sa, sb, sx, sy] of wordPunctEdits(lf.text, rf.text)) {
            out.push([t, lf.start + sa, lf.start + sb, rf.start + sx, rf.start + sy]);
          }
        }
      } else {
        const prevMatched = lFields.slice(0, idx).reverse().find(f => matchedLeft.has(f));
        const nextMatched = lFields.slice(idx + 1).find(f => matchedLeft.has(f));
        const nx = prevMatched ? matchedLeft.get(prevMatched)!.end : nextMatched ? matchedLeft.get(nextMatched)!.start : rFields[0].start;
        out.push(['delete', lf.start, lf.end, nx, nx]);
      }
    }
    for (let idx = 0; idx < rFields.length; idx++) {
      const rf = rFields[idx];
      if (matchedRight.has(rf)) continue;
      const lByRight = (target: BibChunk) => lFields.find(f => matchedLeft.get(f) === target);
      const prevMatched = rFields.slice(0, idx).reverse().find(f => matchedRight.has(f));
      const nextMatched = rFields.slice(idx + 1).find(f => matchedRight.has(f));
      const la = prevMatched ? lByRight(prevMatched)!.end : nextMatched ? lByRight(nextMatched)!.start : lFields[0].start;
      out.push(['insert', la, la, rf.start, rf.end]);
    }
    for (const [gtag, gi1, gi2, gj1, gj2] of opcodes(allLComments.map(g => g.text), allRComments.map(g => g.text))) {
      if (gtag === 'equal') continue;
      const pairs = Math.min(gi2 - gi1, gj2 - gj1);
      for (let k = 0; k < pairs; k++) {
        out.push(['replace', allLComments[gi1 + k].start, allLComments[gi1 + k].end, allRComments[gj1 + k].start, allRComments[gj1 + k].end]);
      }
      for (let k = gi1 + pairs; k < gi2; k++) {
        const na = gj2 < allRComments.length ? allRComments[gj2].start : next.length;
        out.push(['delete', allLComments[k].start, allLComments[k].end, na, na]);
      }
      for (let k = gj1 + pairs; k < gj2; k++) {
        const oa = gi2 < allLComments.length ? allLComments[gi2].start : prev.length;
        out.push(['insert', oa, oa, allRComments[k].start, allRComments[k].end]);
      }
    }
    out.sort((a, b) => a[1] - b[1] || a[3] - b[3]);
    return out;
  }
  const emitSegment = (la: number, lb: number, ra: number, rb: number, insideField: boolean) => {
    const oSeg = prev.slice(la, lb), nSeg = next.slice(ra, rb);
    if (oSeg === nSeg) return;
    if (!oSeg) { out.push(['insert', la, lb, ra, rb]); return; }
    if (!nSeg) { out.push(['delete', la, lb, ra, rb]); return; }
    if (insideField) {
      for (const [t, sa, sb, sx, sy] of wordPunctEdits(oSeg, nSeg)) {
        out.push([t, la + sa, la + sb, ra + sx, ra + sy]);
      }
      return;
    }
    const lHasField = lFields.some(f => f.start >= la && f.end <= lb);
    const rHasField = rFields.some(f => f.start >= ra && f.end <= rb);
    if (lHasField && rHasField) {
      // Disjoint unmatched fields on both sides (e.g. title replaced by volume):
      // trim only non-word leading/trailing punctuation so unrelated fields never cross-align.
      let p = 0;
      const maxP = Math.min(oSeg.length, nSeg.length);
      while (p < maxP && oSeg[p] === nSeg[p] && !/[\p{L}\p{N}_]/u.test(oSeg[p])) p++;
      let s = 0;
      const maxS = Math.min(oSeg.length - p, nSeg.length - p);
      while (s < maxS && oSeg[oSeg.length - 1 - s] === nSeg[nSeg.length - 1 - s] && !/[\p{L}\p{N}_]/u.test(oSeg[oSeg.length - 1 - s])) s++;
      if (la + p < lb - s || ra + p < rb - s) {
        out.push(['replace', la + p, lb - s, ra + p, rb - s]);
      }
      return;
    }
    for (const [t, sa, sb, sx, sy] of wordPunctEdits(oSeg, nSeg)) {
      out.push([t, la + sa, la + sb, ra + sx, ra + sy]);
    }
  };
  let lp = 0, rp = 0;
  for (const [lf, rf] of orderedPairs) {
    emitSegment(lp, lf.start, rp, rf.start, false);
    emitSegment(lf.start, lf.end, rf.start, rf.end, true);
    lp = lf.end;
    rp = rf.end;
  }
  emitSegment(lp, prev.length, rp, next.length, false);
  return out;
}

/** Refine a bibliography line-replace op to token-level changed spans. Aligns entries by
 *  key first (handling same-line, partially overlapping, and partial-entry prefixes) so
 *  shared entries are refined independently without ever aligning fields across entries.
 *  Returns `null` if entry boundaries cannot be cleanly partitioned; returns `[]` when
 *  refinement succeeded with no semantic field changes (e.g. pure field reordering). */
export function refineBibReplaceOp(file: string, oldSlice: string, newSlice: string, oldBase: number, newBase: number): Op[] | null {
  const split = (s: string) => s.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const lineOffsets = (s: string) => {
    const out = [0];
    for (const line of split(s)) out.push(out.at(-1)! + line.length);
    return out;
  };
  const sameSemanticEntry = (a: BibEntry | undefined, b: BibEntry | undefined): boolean => {
    if (!a || !b || a.error || b.error || a.key !== b.key || a.type !== b.type) return false;
    const mapOf = (entry: BibEntry) => {
      const m = new Map<string, string[]>();
      for (const f of entry.fields) {
        const k = f.name.toLowerCase();
        const list = m.get(k) ?? [];
        list.push(`${f.value}\0${f.resolved}`);
        m.set(k, list);
      }
      return m;
    };
    const ma = mapOf(a), mb = mapOf(b);
    if (ma.size !== mb.size) return false;
    for (const [k, vals] of ma) {
      const other = mb.get(k);
      if (!other || vals.length !== other.length || vals.some((v, i) => v !== other[i])) return false;
    }
    return true;
  };
  const standaloneCommentsOf = (slice: string, sliceBase: number) => {
    const outList: { text: string; start: number; end: number }[] = [];
    const lines = slice.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    let off = sliceBase;
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('#') || trimmed.startsWith('%')) {
        outList.push({ text: trimmed, start: off, end: off + line.length });
      }
      off += line.length;
    }
    return outList;
  };
  // Use physical entry line ranges only (excluding `@string` macro dependency lines)
  // so macro-dependent entries partition cleanly in document order.
  const physicalEntries = (text: string) => {
    if (!/\.(?:bib|ya?ml)$/i.test(file)) return [];
    const lineCount = split(text).length;
    return parseBibliography(text, file).map(entry => ({
      key: entry.key,
      entry,
      start: Math.max(0, Math.min(entry.lines[0] - 1, lineCount)),
      end: Math.max(0, Math.min(entry.lines[1], lineCount)),
    }));
  };
  const oldEntries = physicalEntries(oldSlice);
  const newEntries = physicalEntries(newSlice);
  const oldKeys = oldEntries.map(e => e.key);
  const newKeys = newEntries.map(e => e.key);
  // Only bypass entry partitioning when neither slice contains an entry header (pure
  // partial-entry or non-entry slice), so leading partial-entry text before a single
  // entry header (e.g. tail of `a` followed by `@article{b,...}`) is always partitioned.
  if (!oldKeys.length && !newKeys.length) {
    const sub = bibTokenEdits(oldSlice, newSlice);
    return sub.map(([t, a, b, x, y]): Op => [t, oldBase + a, oldBase + b, newBase + x, newBase + y]);
  }
  const oldOff = lineOffsets(oldSlice), newOff = lineOffsets(newSlice);
  const spansOf = (entries: { key: string; entry: BibEntry; start: number; end: number }[], offsets: number[], text: string) => {
    const outSpans: { key: string; entry: BibEntry; start: number; end: number }[] = [];
    for (let i = 0; i < entries.length; ) {
      const e = entries[i];
      if (!e.key || e.start < 0 || e.end < e.start || e.end >= offsets.length) return null;
      let groupEnd = e.end;
      let j = i + 1;
      while (j < entries.length && entries[j].start < groupEnd) {
        if (!entries[j].key || entries[j].start < 0 || entries[j].end < entries[j].start || entries[j].end >= offsets.length) return null;
        if (entries[j].end > groupEnd) groupEnd = entries[j].end;
        j++;
      }
      if (j - i > 1 && /\.bib$/i.test(file)) {
        const ranges = sameLineBibEntryRanges(text, offsets[e.start], offsets[groupEnd]);
        if (ranges.length !== j - i) return null;
        for (let k = 0; k < ranges.length; k++) {
          if (ranges[k].key !== entries[i + k].key) return null;
          if (outSpans.length && ranges[k].start < outSpans.at(-1)!.end) return null;
          outSpans.push({ ...ranges[k], entry: entries[i + k].entry });
        }
      } else {
        let start = offsets[e.start];
        const end = offsets[e.end];
        if (/\.bib$/i.test(file)) {
          const lineRanges = sameLineBibEntryRanges(text, start, end);
          const exact = lineRanges.find(item => item.key === e.key);
          if (exact) start = exact.start;
        }
        if (outSpans.length && start < outSpans.at(-1)!.end) return null;
        outSpans.push({ key: e.key, entry: e.entry, start, end });
      }
      i = j;
    }
    return outSpans;
  };
  const oldSpans = spansOf(oldEntries, oldOff, oldSlice);
  const newSpans = spansOf(newEntries, newOff, newSlice);
  if (!oldSpans || !newSpans) return null;
  const out: Op[] = [];
  const emitSegment = (oa: number, ob: number, na: number, nb: number, refine: boolean) => {
    const oSeg = oldSlice.slice(oa, ob), nSeg = newSlice.slice(na, nb);
    if (oSeg === nSeg) return;
    if (!oSeg) { out.push(['insert', oldBase + oa, oldBase + ob, newBase + na, newBase + nb]); return; }
    if (!nSeg) { out.push(['delete', oldBase + oa, oldBase + ob, newBase + na, newBase + nb]); return; }
    if (refine) {
      for (const [t, sa, sb, sx, sy] of bibTokenEdits(oSeg, nSeg)) {
        out.push([t, oldBase + oa + sa, oldBase + oa + sb, newBase + na + sx, newBase + na + sy]);
      }
    } else {
      out.push(['replace', oldBase + oa, oldBase + ob, newBase + na, newBase + nb]);
    }
  };
  const emitEntrySegment = (oa: number, ob: number, na: number, nb: number, oldEntry?: BibEntry, newEntry?: BibEntry) => {
    if (oldSlice.slice(oa, ob) === newSlice.slice(na, nb)) return;
    if (sameSemanticEntry(oldEntry, newEntry)) {
      // Semantically identical entry (same key, type, and field multiset): only diff
      // standalone comment lines so pure field reorderings under any valid BibTeX/YAML
      // syntax never emit spurious field edits.
      const oComments = standaloneCommentsOf(oldSlice.slice(oa, ob), oa);
      const nComments = standaloneCommentsOf(newSlice.slice(na, nb), na);
      for (const [gtag, gi1, gi2, gj1, gj2] of opcodes(oComments.map(c => c.text), nComments.map(c => c.text))) {
        if (gtag === 'equal') continue;
        const pairs = Math.min(gi2 - gi1, gj2 - gj1);
        for (let k = 0; k < pairs; k++) {
          emitSegment(oComments[gi1 + k].start, oComments[gi1 + k].end, nComments[gj1 + k].start, nComments[gj1 + k].end, false);
        }
        for (let k = gi1 + pairs; k < gi2; k++) {
          const nAt = gj2 < nComments.length ? nComments[gj2].start : nb;
          emitSegment(oComments[k].start, oComments[k].end, nAt, nAt, false);
        }
        for (let k = gj1 + pairs; k < gj2; k++) {
          const oAt = gi2 < oComments.length ? oComments[gi2].start : ob;
          emitSegment(oAt, oAt, nComments[k].start, nComments[k].end, false);
        }
      }
      return;
    }
    emitSegment(oa, ob, na, nb, true);
  };
  if (!oldSpans.length && newSpans.length) {
    emitSegment(0, oldSlice.length, 0, newSpans[0].start, true);
    emitSegment(oldSlice.length, oldSlice.length, newSpans[0].start, newSlice.length, false);
    return out;
  }
  if (oldSpans.length && !newSpans.length) {
    emitSegment(0, oldSpans[0].start, 0, newSlice.length, true);
    emitSegment(oldSpans[0].start, oldSlice.length, newSlice.length, newSlice.length, false);
    return out;
  }
  // Refine any leading partial-entry prefix before the first entry header on either side
  // so unchanged fields in entry `a`'s tail are never absorbed into an adjacent entry insert.
  let oPos = oldSpans[0].start, nPos = newSpans[0].start;
  if (oPos > 0 || nPos > 0) emitSegment(0, oPos, 0, nPos, true);
  // Check whether complete entries were reordered (e.g. `[a, b]` -> `[b, a]`): if more
  // entries pair by key order-independently than order-preserving LCS aligns, and no
  // non-whitespace gap text exists between/after entries, diff each entry by key so
  // unchanged moved entries emit zero ops.
  const keyOps = opcodes(oldKeys, newKeys);
  const orderedEntryMatches = keyOps.reduce((sum, [tag, i1, i2]) => sum + (tag === 'equal' ? i2 - i1 : 0), 0);
  const newEntryBuckets = new Map<string, typeof newSpans>();
  for (const ne of newSpans) {
    const list = newEntryBuckets.get(ne.key) ?? [];
    list.push(ne);
    newEntryBuckets.set(ne.key, list);
  }
  const matchedOldEntry = new Map<typeof oldSpans[number], typeof newSpans[number]>();
  const matchedNewEntries = new Set<typeof newSpans[number]>();
  for (const oe of oldSpans) {
    const bucket = newEntryBuckets.get(oe.key);
    if (bucket?.length) {
      const ne = bucket.shift()!;
      matchedOldEntry.set(oe, ne);
      matchedNewEntries.add(ne);
    }
  }
  const nonEmptyGaps = (text: string, spans: typeof oldSpans) => {
    const gaps: { text: string; start: number; end: number }[] = [];
    let pos = spans[0].start;
    for (const sp of spans) {
      const slice = text.slice(pos, sp.start);
      if (/\S/.test(slice)) gaps.push({ text: slice.trim(), start: pos, end: sp.start });
      pos = sp.end;
    }
    const tail = text.slice(pos);
    if (/\S/.test(tail)) gaps.push({ text: tail.trim(), start: pos, end: text.length });
    return gaps;
  };
  if (matchedOldEntry.size > orderedEntryMatches) {
    for (let idx = 0; idx < oldSpans.length; idx++) {
      const oe = oldSpans[idx];
      const ne = matchedOldEntry.get(oe);
      if (ne) {
        if (oldSlice.slice(oe.start, oe.end).trimEnd() !== newSlice.slice(ne.start, ne.end).trimEnd()) {
          emitEntrySegment(oe.start, oe.end, ne.start, ne.end, oe.entry, ne.entry);
        }
      } else {
        const prevM = oldSpans.slice(0, idx).reverse().find(e => matchedOldEntry.has(e));
        const nextM = oldSpans.slice(idx + 1).find(e => matchedOldEntry.has(e));
        const nx = prevM ? matchedOldEntry.get(prevM)!.end : nextM ? matchedOldEntry.get(nextM)!.start : newSpans[0].start;
        out.push(['delete', oldBase + oe.start, oldBase + oe.end, newBase + nx, newBase + nx]);
      }
    }
    for (let idx = 0; idx < newSpans.length; idx++) {
      const ne = newSpans[idx];
      if (matchedNewEntries.has(ne)) continue;
      const oldByNew = (target: typeof newSpans[number]) => oldSpans.find(e => matchedOldEntry.get(e) === target);
      const prevM = newSpans.slice(0, idx).reverse().find(e => matchedNewEntries.has(e));
      const nextM = newSpans.slice(idx + 1).find(e => matchedNewEntries.has(e));
      const oa = prevM ? oldByNew(prevM)!.end : nextM ? oldByNew(nextM)!.start : oldSpans[0].start;
      out.push(['insert', oldBase + oa, oldBase + oa, newBase + ne.start, newBase + ne.end]);
    }
    // Diff non-whitespace gaps (e.g. `% section`, `@comment{...}`, `@string{...}`) separately,
    // emitting one operation per disjoint gap so intervening matched entries are never absorbed.
    const oldGaps = nonEmptyGaps(oldSlice, oldSpans);
    const newGaps = nonEmptyGaps(newSlice, newSpans);
    for (const [gtag, gi1, gi2, gj1, gj2] of opcodes(oldGaps.map(g => g.text), newGaps.map(g => g.text))) {
      if (gtag === 'equal') continue;
      const pairs = Math.min(gi2 - gi1, gj2 - gj1);
      for (let k = 0; k < pairs; k++) {
        emitSegment(oldGaps[gi1 + k].start, oldGaps[gi1 + k].end, newGaps[gj1 + k].start, newGaps[gj1 + k].end, false);
      }
      for (let k = gi1 + pairs; k < gi2; k++) {
        const na = gj2 < newGaps.length ? newGaps[gj2].start : newSlice.length;
        emitSegment(oldGaps[k].start, oldGaps[k].end, na, na, false);
      }
      for (let k = gj1 + pairs; k < gj2; k++) {
        const oa = gi2 < oldGaps.length ? oldGaps[gi2].start : oldSlice.length;
        emitSegment(oa, oa, newGaps[k].start, newGaps[k].end, false);
      }
    }
    out.sort((a, b) => a[1] - b[1] || a[3] - b[3]);
    return out;
  }
  for (const [tag, i1, i2, j1, j2] of keyOps) {
    if (tag === 'equal') {
      for (let k = 0; k < i2 - i1; k++) {
        const oe = oldSpans[i1 + k], ne = newSpans[j1 + k];
        emitSegment(oPos, oe.start, nPos, ne.start, false);
        emitEntrySegment(oe.start, oe.end, ne.start, ne.end, oe.entry, ne.entry);
        oPos = oe.end;
        nPos = ne.end;
      }
    } else {
      const oEnd = i2 > i1 ? oldSpans[i2 - 1].end : oPos;
      const nEnd = j2 > j1 ? newSpans[j2 - 1].end : nPos;
      emitSegment(oPos, oEnd, nPos, nEnd, false);
      oPos = oEnd;
      nPos = nEnd;
    }
  }
  emitSegment(oPos, oldSlice.length, nPos, newSlice.length, false);
  return out;
}

function lineEdits(file: string, prev: string, next: string): Op[] {
  // Partition bibliography files by entry key first so multiline field reorderings
  // (including trailing-comma lines that line-diff splits into separate delete/insert ops)
  // are compared within each entry without cross-aligning fields across entries.
  if (prev && next) {
    const whole = refineBibReplaceOp(file, prev, next, 0, 0);
    if (whole !== null) return whole;
  }
  const split = (s: string) => s.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const left = split(prev), right = split(next);
  const offsets = (lines: string[]) => {
    const out = [0];
    for (const line of lines) out.push(out.at(-1)! + line.length);
    return out;
  };
  const l = offsets(left), r = offsets(right);
  const out: Op[] = [];
  for (const [tag, i, j, x, y] of opcodes(left, right)) {
    if (tag === 'equal') continue;
    const a = l[i], b = l[j], nx = r[x], ny = r[y];
    if (tag === 'replace' && a < b && nx < ny) {
      const refined = refineBibReplaceOp(file, prev.slice(a, b), next.slice(nx, ny), a, nx);
      if (refined !== null) {
        out.push(...refined);
        continue;
      }
    }
    out.push([tag, a, b, nx, ny]);
  }
  return out;
}

/** Derive declared links directly from a single-note worker's exact file diff (used by Collaboration mode assign/race clusters), recording both exact baseline offsets (with baseHash) and a uniquely-identifying snippet (expanding same-line first, then across lines when needed) so identical replacements in separate paragraphs or bibliography entries never cross-link in Round 1 or later rounds. */
export function declaredLinksFromDiff(note: number, base: Record<string, string>, updated: Record<string, string>): DeclaredNoteLink[] {
  if (!Number.isInteger(note) || note < 1) return [];
  const edits: DeclaredNoteLinkEdit[] = [];
  const isUnique = (source: string, snippet: string) => {
    const first = source.indexOf(snippet);
    return first >= 0 && source.indexOf(snippet, first + 1) < 0;
  };
  const expandWindow = (source: string, start: number, end: number, minBound: number, maxBound: number, radius: number, allowNewlines: boolean, isBib: boolean) => {
    // When expanding across lines, stop at blank-line paragraph/entry boundaries
    // (and next BibTeX @entry boundary in .bib files) so context never bleeds into
    // a neighboring paragraph or bibliography entry.
    let loBound = minBound, hiBound = maxBound;
    let bibEntryStart: number | null = null;
    if (allowNewlines) {
      const before = source.slice(minBound, start);
      const prevBreak = before.search(/\r?\n[ \t]*\r?\n(?!.*?\r?\n[ \t]*\r?\n)/s);
      if (prevBreak >= 0) {
        const match = before.slice(prevBreak).match(/^\r?\n[ \t]*\r?\n/);
        loBound = Math.max(loBound, minBound + prevBreak + (match ? match[0].length : 2));
      }
      const after = source.slice(end, maxBound);
      const nextBreak = after.search(/\r?\n[ \t]*\r?\n/);
      if (nextBreak >= 0) hiBound = Math.min(hiBound, end + nextBreak);
      if (isBib) {
        const beforeSlice = source.slice(loBound, start);
        const prevEntry = beforeSlice.search(/(?:^|\r?\n)[ \t]*@[a-zA-Z]+(?![\s\S]*\r?\n[ \t]*@[a-zA-Z]+)/);
        if (prevEntry >= 0) {
          const nl = beforeSlice.slice(prevEntry).match(/^\r?\n/);
          loBound = Math.max(loBound, loBound + prevEntry + (nl ? nl[0].length : 0));
          bibEntryStart = loBound;
        }
        const nextEntry = source.slice(end, hiBound).search(/\r?\n[ \t]*@[a-zA-Z]+/);
        if (nextEntry >= 0) hiBound = Math.min(hiBound, end + nextEntry);
      }
    }
    let lo = start, hi = end;
    const minLo = isBib && bibEntryStart !== null && start - bibEntryStart <= 2000
      ? bibEntryStart
      : Math.max(loBound, start - radius);
    const maxHi = Math.min(hiBound, end + radius);
    while (lo > minLo && (allowNewlines || source[lo - 1] !== '\n')) lo--;
    while (lo > loBound && (allowNewlines || source[lo - 1] !== '\n') && /[\p{L}\p{N}_]/u.test(source[lo - 1])) lo--;
    while (hi < maxHi && (allowNewlines || source[hi] !== '\n')) hi++;
    while (hi < hiBound && (allowNewlines || source[hi] !== '\n') && /[\p{L}\p{N}_]/u.test(source[hi])) hi++;
    const raw = source.slice(lo, hi);
    const lead = raw.length - raw.trimStart().length;
    const snippet = raw.trim();
    const trimLo = lo + lead;
    const spanStart = Math.max(0, Math.min(snippet.length, start - trimLo));
    const spanEnd = Math.max(spanStart, Math.min(snippet.length, end - trimLo));
    return { snippet, span: [spanStart, spanEnd] as [number, number] };
  };
  const normLen = (s: string) => s.replace(/[^\p{L}\p{N}]+/gu, '').length;
  const pickWindow = (prev: string, a: number, b: number, prevMin: number, prevMax: number, next: string, x: number, y: number, nextMin: number, nextMax: number, isBib: boolean): { radius: number; allowNewlines: boolean } => {
    const prevUnique = (s: string) => Boolean(s) && normLen(s) >= 4 && isUnique(prev, s);
    const nextUnique = (s: string) => Boolean(s) && normLen(s) >= 4 && isUnique(next, s);
    for (const allowNewlines of (isBib ? [true] : [false, true])) {
      for (const radius of [16, 32, 64, 128, 280]) {
        const p = expandWindow(prev, a, b, prevMin, prevMax, radius, allowNewlines, isBib).snippet;
        const n = x < y ? expandWindow(next, x, y, nextMin, nextMax, radius, allowNewlines, isBib).snippet : '';
        if (prevUnique(p) && (x < y ? nextUnique(n) : true)) return { radius, allowNewlines };
      }
    }
    return { radius: 280, allowNewlines: true };
  };
  for (const [file, next] of Object.entries(updated)) {
    const prev = base[file] ?? '';
    if (prev === next) continue;
    const isBib = file.toLowerCase().endsWith('.bib') || isHayagrivaYaml(file, prev, next);
    const baseHash = createHash('sha256').update(prev, 'utf8').digest('hex');
    const ops = isBib ? lineEdits(file, prev, next) : textEdits(prev, next);
    for (let k = 0; k < ops.length; k++) {
      const [, a, b, x, y] = ops[k];
      const prevMin = k > 0 ? ops[k - 1][2] : 0;
      const prevMax = k + 1 < ops.length ? ops[k + 1][1] : prev.length;
      const nextMin = k > 0 ? ops[k - 1][4] : 0;
      const nextMax = k + 1 < ops.length ? ops[k + 1][3] : next.length;
      const { radius, allowNewlines } = pickWindow(prev, a, b, prevMin, prevMax, next, x, y, nextMin, nextMax, isBib);
      const added = x < y ? expandWindow(next, x, y, nextMin, nextMax, radius, allowNewlines, isBib) : null;
      const removed = a < b ? expandWindow(prev, a, b, prevMin, prevMax, radius, allowNewlines, isBib) : null;
      const clean = validEdit({
        file,
        ...(added?.snippet ? { text: added.snippet, textSpan: added.span } : {}),
        ...(removed?.snippet ? { removed: removed.snippet, removedSpan: removed.span } : {}),
        oldRange: [a, b],
        baseHash,
      });
      if (clean) edits.push(clean);
    }
  }
  return edits.length ? mergeDeclaredNoteLinks([{ note, edits }]) : [];
}
