import { createHash } from 'node:crypto';
import type { DeclaredNoteLink, DeclaredNoteLinkEdit, PreparedNoteOptions } from '../shared.ts';
import type { Op } from '../../engine/src/types.ts';
import { isHayagrivaText } from '../../engine/src/core/bib-parse.ts';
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
      const bibMatch = /^([A-Za-z][A-Za-z0-9_-]*)([ \t]*=[ \t]*)/.exec(text.slice(i));
      if (bibMatch) {
        let j = i + bibMatch[0].length;
        while (j < text.length) {
          while (j < text.length && (text[j] === ' ' || text[j] === '\t')) j++;
          if (j >= text.length) break;
          if (text[j] === '{') j = scanBalanced(j, '{', '}');
          else if (text[j] === '"') j = scanQuoted(j);
          else {
            const word = /^[^\s=,{}()"#%]+/.exec(text.slice(j));
            if (!word) break;
            j += word[0].length;
          }
          let k = j;
          while (k < text.length && (text[k] === ' ' || text[k] === '\t')) k++;
          if (text[k] === '#') { j = k + 1; continue; }
          break;
        }
        if (j > i + bibMatch[0].length) {
          out.push({ text: text.slice(i, j), start: i, end: j, field: bibMatch[1].toLowerCase() });
          i = j;
          continue;
        }
      }
      const yamlMatch = /^([A-Za-z][A-Za-z0-9_-]*)(:[ \t]+)/.exec(text.slice(i));
      if (yamlMatch) {
        let j = i + yamlMatch[0].length;
        if (text[j] === '{') j = scanBalanced(j, '{', '}');
        else if (text[j] === '[') j = scanBalanced(j, '[', ']');
        else if (text[j] === '"') j = scanQuoted(j);
        else {
          while (j < text.length && text[j] !== ',' && text[j] !== '}' && text[j] !== '\n' && text[j] !== '\r') j++;
          while (j > i + yamlMatch[0].length && (text[j - 1] === ' ' || text[j - 1] === '\t')) j--;
        }
        if (j > i + yamlMatch[0].length) {
          out.push({ text: text.slice(i, j), start: i, end: j, field: yamlMatch[1].toLowerCase() });
          i = j;
          continue;
        }
      }
    }
    const tok = /^[\p{L}\p{N}_]+|^[^\p{L}\p{N}_\s]/u.exec(text.slice(i));
    const len = tok ? tok[0].length : 1;
    out.push({ text: text.slice(i, i + len), start: i, end: i + len });
    i += len;
  }
  return out;
}

/** Field-aware token diff for bibliography text: pairs shared fields by name FIRST
 *  (before punctuation/whitespace tokens can outvote a field in LCS) and refines each
 *  matched field value independently. */
export function bibTokenEdits(prev: string, next: string): Op[] {
  if (prev === next) return [];
  const left = tokenizeBibChunks(prev), right = tokenizeBibChunks(next);
  const lFields = left.filter(c => c.field), rFields = right.filter(c => c.field);
  if (!lFields.length || !rFields.length) return wordPunctEdits(prev, next);
  const pairs: [BibChunk, BibChunk][] = [];
  for (const [ftag, fi1, fi2, fj1] of opcodes(lFields.map(c => c.field!), rFields.map(c => c.field!))) {
    if (ftag !== 'equal') continue;
    for (let k = 0; k < fi2 - fi1; k++) pairs.push([lFields[fi1 + k], rFields[fj1 + k]]);
  }
  if (!pairs.length) return wordPunctEdits(prev, next);
  const out: Op[] = [];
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
  for (const [lf, rf] of pairs) {
    emitSegment(lp, lf.start, rp, rf.start, false);
    emitSegment(lf.start, lf.end, rf.start, rf.end, true);
    lp = lf.end;
    rp = rf.end;
  }
  emitSegment(lp, prev.length, rp, next.length, false);
  return out;
}

function lineEdits(prev: string, next: string): Op[] {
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
      // Split disjoint intra-line bibliography edits (e.g. restoring title and volume
      // on a single-line entry without touching an intervening year) into separate ops
      // so unchanged intervening fields never fall inside `textSpan` / `removedSpan`.
      const sub = bibTokenEdits(prev.slice(a, b), next.slice(nx, ny));
      if (sub.length) {
        for (const [subTag, sa, sb, sx, sy] of sub) {
          out.push([subTag, a + sa, a + sb, nx + sx, nx + sy]);
        }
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
    const ops = isBib ? lineEdits(prev, next) : textEdits(prev, next);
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
