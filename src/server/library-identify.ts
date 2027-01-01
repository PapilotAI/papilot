import fs from 'node:fs';
import { defaultMacros, parseBib, type Macros } from '../../engine/src/core/bib-parse.ts';
import { arxivOf, bibAuthors, compact, doiOf, entryInputs, titleScore } from '../../engine/src/core/verify.ts';
import { workKind } from '../library-text.ts';
import type { LibraryCandidate, LibraryWorkMetadata } from '../shared.ts';
import type { Library, LibraryInput } from './library.ts';
import { derivative, frontMatter } from './library-pdf-title.ts';
import { arxivRecord, balanced, searchTitles, type Hit, type Search } from './library-records.ts';
import { previewMetadata, type LibraryPapers } from './library-works.ts';
import { fetchBibtex } from './writer/references.ts';

// What a DOI, an arXiv ID or a PDF is: its record online, or the work the
// library already has.

export const PREVIEW_BYTES = 32 * 1024 * 1024;
export const error = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
export const tooLarge = () => error(413, 'Paste a smaller batch of references.');
export const inputOf = ({ type, fields }: LibraryWorkMetadata, id = ''): LibraryInput => ({ type, fields, key: '', id });
export type Identifier = { doi: string } | { arxiv: string };
export type Result = Pick<LibraryCandidate, 'source' | 'metadata' | 'status' | 'problem'> & { identifier?: Identifier };
export const emptyPapers: LibraryPapers = { papers: new Map(), cited: new Map(), unavailable: [] };

// A short chain of @string definitions can expand far beyond the JSON
// request limit. Charge references before the parser joins their values.
export class PreviewMacros extends Map<string, NonNullable<ReturnType<Macros['get']>>> {
  private remaining = PREVIEW_BYTES;
  checkSize() { if (this.remaining < 0) throw tooLarge(); }
  override get(name: string) {
    const macro = super.get(name);
    if (macro) {
      this.remaining -= macro.resolved.length + macro.dependencies.length * 8;
      this.checkSize();
    }
    return macro;
  }
}

const idPattern = /(?:\bdoi\s*:\s*|(?:https?:\/\/)?(?:dx\.)?doi\.org\/)?\b(10\.\d{4,9}\/[^\s<>"{},;]+)|(?:\barxiv\s*:\s*|(?:https?:\/\/)?(?:www\.)?arxiv\.org\/(?:abs|pdf|html)\/)?\b(\d{4}\.\d{4,5}|[a-z-]{1,32}(?:\.[a-z]{2})?\/\d{7})(?:v\d+)?(?:\.pdf)?\b(?:[?#][^\s,;]*)?/gi;
export function* identifiers(text: string, includeInvalid: boolean, printed = false): Generator<Identifier | null> {
  if (includeInvalid) text = text.replace(/^[ \t]*%[^\n]*/gm, '');
  function* invalid(part: string) {
    if (!includeInvalid) return;
    for (const line of part.split(/[\n;,]+/)) {
      if (/[a-z0-9\p{L}]/iu.test(line) && !/^\s*(?:%|BIBTEX\s*$|\d+[.)]\s*$)/i.test(line)) yield null;
    }
  }
  let at = 0;
  for (const m of text.matchAll(idPattern)) {
    yield* invalid(text.slice(at, m.index));
    at = m.index + m[0].length;
    if (m[1]) {
      let doi = m[1].replace(/[.\]'’”]+$/, '');
      if (doi.endsWith(')') && !doi.includes('(')) doi = doi.slice(0, -1);
      if (/doi\.org\//i.test(m[0])) {
        try { doi = decodeURIComponent(doi.split(/[?#]/)[0]); } catch { /* invalid escape, keep the literal DOI */ }
      }
      if (doiOf({ doi })) yield { doi };
      else if (includeInvalid) yield null;
    } else if (!printed || /arxiv/i.test(m[0]) || /^(?:subject|eprint):\s*$/i.test(text.slice(text.lastIndexOf('\n', m.index) + 1, m.index))) {
      // In running text a bare decimal or a repository path like
      // stable/1234567 is not evidence of an arXiv identifier.
      yield { arxiv: m[2] };
    }
  }
  yield* invalid(text.slice(at));
}

export const invalid = (message: string): Result => ({ source: 'bibtex', status: 'failed', metadata: null, problem: { kind: 'invalid', message } });
export function record(type: string, fields: Record<string, string>, source: Result['source']): Result {
  const metadata = previewMetadata({ id: '', key: '', type, fields });
  if (!metadata.title.trim()) return invalid('Add a title to the entry.');
  return { source, status: 'new', metadata };
}

export const fieldsOf = (id: Identifier) => 'doi' in id ? id : { eprint: id.arxiv, archiveprefix: 'arXiv' };
function readRecord(bibtex: string) {
  const entries = parseBib(bibtex, '', new PreviewMacros(defaultMacros()));
  if (entries.length !== 1 || entries[0].error) throw error(400, 'Unreadable reference.');
  const [input] = entryInputs([{ ...entries[0], id: '' }]);
  delete input.fields.bibsource;
  delete input.fields.biburl;
  return input;
}

/** self is a work looking for its own details, which is not an answer to them. */
export async function lookup(library: Library, id: Identifier, online: boolean, deadline: AbortSignal, self?: string): Promise<Result> {
  const source = 'doi' in id ? 'doi' : 'arxiv';
  const identifierFields = fieldsOf(id);
  const base = { identifier: id, source, metadata: null } as const;
  const known = library.works.match({ id: '', type: 'misc', key: '', fields: identifierFields });
  if (known && known !== self) return { ...base, status: 'existing', metadata: previewMetadata(inputOf(library.works.get(known, emptyPapers))) };
  if (!online) return { ...base, status: 'unidentified' };
  try {
    deadline.throwIfAborted();
    const bibtex = await fetchBibtex(id, undefined, (url, init) => library.fetcher(url, { ...init, signal: deadline }));
    const { type, fields } = readRecord(bibtex);
    const returned = 'doi' in id ? doiOf(fields) : arxivOf(fields);
    if (returned && returned.toLowerCase() !== ('doi' in id ? id.doi : id.arxiv).toLowerCase()) throw error(400, 'Mismatched identifier.');
    const found = record(type, { ...fields, ...identifierFields }, source);
    if (!found.metadata) throw error(400, 'Missing title.');
    return { ...found, identifier: id };
  } catch (cause) {
    const missing = [404, 410].includes((cause as { status?: number })?.status ?? 0);
    const name = source === 'doi' ? 'DOI' : 'arXiv ID';
    return { ...base, status: 'failed', problem: missing
      ? { kind: 'missing', message: 'No work was found for this ' + name + '.' }
      : { kind: 'unreachable', message: 'Could not look up this ' + name + '. Try again or paste a BibTeX entry.' } };
  }
}

export async function pdfMetadata(file: string) {
  const { PDFDict, PDFDocument, PDFHexString, PDFName, PDFRawStream, PDFString, decodePDFRawStream } = await import('pdf-lib');
  const bytes = await fs.promises.readFile(file);
  try {
    const pdf = await PDFDocument.load(bytes, { updateMetadata: false, ignoreEncryption: true });
    if (!pdf.getPageCount()) throw error(400, 'Empty PDF.');
    const info = pdf.context.lookupMaybe(pdf.context.trailerInfo.Info, PDFDict);
    const values: string[] = [];
    for (const [name, raw] of info?.entries() ?? []) {
      const value = pdf.context.lookup(raw);
      if (value instanceof PDFString || value instanceof PDFHexString) values.push(name.decodeText() + ': ' + value.decodeText().replace(/\s+/g, ' '));
    }
    const xmp = pdf.catalog.lookup(PDFName.of('Metadata'));
    if (xmp instanceof PDFRawStream) {
      try { values.push(Buffer.from(decodePDFRawStream(xmp).decode()).toString('utf8')); } catch { /* unreadable optional metadata */ }
    }
    return values.join('\n');
  } catch { throw error(400, 'This file is not a readable PDF.'); }
}

type Known = { title: string; authors?: string[]; year?: number | null };
const miss = (unavailable = false): Result => ({
  status: 'unidentified', source: 'pdf', metadata: null,
  ...(unavailable && { problem: { kind: 'unreachable', message: 'Could not reach a reference source. Try again later.' } }),
});

function existing(library: Library, fields: Record<string, string>, identifier?: Identifier, self?: string): Result | undefined {
  const id = library.works.match({ id: '', key: '', type: 'misc', fields });
  if (id && id !== self) return { status: 'existing', source: 'pdf', metadata: previewMetadata(inputOf(library.works.get(id, emptyPapers))), identifier };
}

function result(library: Library, work: LibraryWorkMetadata, self?: string): Result {
  const ids: Identifier[] = [];
  if (work.doi) ids.push({ doi: work.doi });
  if (work.arxiv) ids.push({ arxiv: work.arxiv });
  for (const id of ids) {
    const saved = existing(library, fieldsOf(id), id, self);
    if (saved) return saved;
  }
  return { source: 'pdf', status: 'new', metadata: work, identifier: ids[0] };
}

const families = (names: string[]) => bibAuthors(names.join(' and ')).families;
function agrees(known: Known, work: LibraryWorkMetadata) {
  if (derivative(work.title) || titleScore(known.title, work.title) < .9 || (known.year && work.year !== known.year)) return false;
  if (!known.authors?.length) return true;
  const authors = bibAuthors(work.authors.join(' and ')), wanted = bibAuthors(known.authors.join(' and '));
  const given = (name: string) => compact(name.split(/\s/)[0]);
  return wanted.families.every((family, i) => authors.families.some((other, j) => {
    if (family !== other) return false;
    const a = given(wanted.names[i]), b = given(authors.names[j]);
    return a === family || b === family || a === b || (Math.min(a.length, b.length) === 1 && a[0] === b[0]);
  }));
}

function different(a: LibraryWorkMetadata, b: LibraryWorkMetadata) {
  if (a.doi && b.doi) return a.doi.toLowerCase() !== b.doi.toLowerCase();
  if (a.arxiv && b.arxiv) return a.arxiv !== b.arxiv;
  return (a.year && b.year && a.year !== b.year) || !families(a.authors).some(name => families(b.authors).includes(name));
}

// DBLP can return full BibTeX directly, including records with no DOI.
async function dblp(library: Library, title: string, signal: AbortSignal, author?: string): Search {
  const query = new URLSearchParams({ q: title, format: 'bib', h: '10' });
  const answer = await library.bibliography.get('https://api.dblp.org/v1/search/publ/api?' + query, 'application/x-bibtex', signal);
  if (answer === 'unavailable' || answer.status !== 200) return 'unavailable';
  const entries = parseBib(answer.body, '', new PreviewMacros(defaultMacros()));
  if (answer.body.trim() && !entries.some(e => e.key.startsWith('DBLP:'))) return 'unavailable';
  const hits = entryInputs(entries.map(e => ({ ...e, id: e.key }))).map(input => {
    delete input.fields.bibsource;
    delete input.fields.biburl;
    // DBLP writes DOIs in capitals. Those with ACM's own prefix lead nowhere.
    if (input.fields.doi) input.fields.doi = input.fields.doi.toLowerCase();
    for (const name of ['doi', 'url']) if (/\b10\.5555\//.test(input.fields[name])) delete input.fields[name];
    const work = previewMetadata({ ...input, key: '' });
    return { work, preprint: !!work.arxiv || /^CoRR$/i.test(work.venue ?? '') };
  });
  // Common titles can fill the first page with unrelated works.
  if (author && entries.length === 10 && !hits.some(h => agrees({ title, authors: [author] }, h.work))) {
    return dblp(library, title + ' ' + author, signal);
  }
  return hits;
}

interface Wanted {
  accepts: (work: LibraryWorkMetadata) => boolean;
  /** Which of the accepted records is the better one. */
  score?: (work: LibraryWorkMetadata) => number;
  /** No other source can have a better record. */
  certain?: (work: LibraryWorkMetadata) => boolean;
  strict?: boolean;
  self?: string;
  /** The abstract the PDF prints. */
  abstract?: string;
}
async function find(library: Library, searches: Search[], signal: AbortSignal,
  { accepts, score = () => 0, certain = () => true, strict, self, abstract: printed }: Wanted): Promise<Result> {
  const found: Hit[] = [];
  let unavailable = false, grace: ReturnType<typeof setTimeout> | undefined;
  let finish: () => void;
  const ready = new Promise<void>(resolve => { finish = resolve; });
  const timedOut = () => { unavailable = true; finish(); };
  signal.addEventListener('abort', timedOut, { once: true });
  const all = Promise.all(searches.map(async search => {
    try {
      const hits = await search;
      if (hits === 'unavailable') { unavailable = true; return; }
      const matches = hits.filter(h => accepts(h.work));
      found.push(...matches);
      if (strict || !matches.length || signal.aborted) return;
      if (matches.some(h => !h.preprint && (printed || h.work.fields.abstract) && certain(h.work))) return finish();
      // Give the published version and its abstract a chance, without letting
      // an unresponsive host hold a confirmed record until the full deadline.
      grace ??= setTimeout(finish, 3000);
    } catch { unavailable = true; }
  }));
  await Promise.race([ready, all]);
  clearTimeout(grace);
  signal.removeEventListener('abort', timedOut);
  const published = found.filter(h => !h.preprint);
  const choices = published.length ? published : found;
  if (!choices.length) return miss(unavailable);
  choices.sort((a, b) => score(b.work) - score(a.work));
  const hit = choices[0];
  if (strict && found.some(h => h.preprint && published.length &&
    !families(h.work.authors).some(name => families(hit.work.authors).includes(name)))) return miss();
  if (choices.some(h => score(hit.work) === score(h.work) && different(hit.work, h.work))) return miss();
  // DOI registries and DBLP leave the abstract out. The page prints it, and the
  // same paper's record elsewhere, or its preprint, can have it.
  const { authors, fields } = hit.work;
  const abstract = fields.abstract || printed || found.find(h => h.work.fields.abstract && families(h.work.authors).some(name => families(authors).includes(name)))?.work.fields.abstract;
  return result(library, { ...hit.work, fields: { ...fields, ...(abstract && { abstract }) } }, self);
}

/** An author's title alone needs agreement across sources. A namesake with
 * different authors or a different publication makes that title ambiguous. */
export async function lookupTitle(library: Library, known: Known, self?: string): Promise<Result> {
  if (!compact(known.title)) return miss();
  const stop = new AbortController(), signal = AbortSignal.any([stop.signal, AbortSignal.timeout(20_000)]);
  try {
    return await find(library, [dblp(library, known.title, signal, known.authors?.[0]), ...searchTitles(library, known.title, signal, known.authors)], signal,
      { accepts: work => agrees(known, work), strict: !known.authors?.length, self });
  } finally { stop.abort(); }
}

function printedIds(text: string) {
  const ids = new Map<string, Identifier>();
  const normalized = text.normalize('NFKC').replace(/∕/g, '/').replace(/(\/issn\d{4})[^\d\s](\d{3}[\dX])\b/gi, '$1-$2');
  for (const id of identifiers(normalized, false, true)) if (id) ids.set(JSON.stringify(id).toLowerCase(), id);
  return [...ids.values()];
}

async function identifierSearch(library: Library, id: Identifier, signal: AbortSignal, self?: string): Search {
  if ('arxiv' in id) {
    const hits = await arxivRecord(library, id.arxiv, signal);
    if (hits !== 'unavailable' && hits.length) return hits;
  }
  const host = 'doi' in id ? 'https://doi.org' : 'https://arxiv.org';
  const found = await library.bibliography.paced(host, signal, () => lookup(library, id, true, signal, self));
  if (found.problem?.kind === 'unreachable') return 'unavailable';
  return found.metadata ? [{ work: found.metadata, preprint: 'arxiv' in id }] : [];
}

/** The printed title is useful even if no source knows this work. A DOI in
 * the introduction or a footnote cannot substitute for a matching heading.
 * self is the saved work this PDF belongs to, and title what its author calls it. */
export async function identifyPdf(library: Library, file: string, info: string, online: boolean, { title, self }: { title?: string; self?: string } = {}): Promise<Result & { printed?: string; abstract?: string }> {
  const stop = new AbortController(), signal = AbortSignal.any([stop.signal, AbortSignal.timeout(20_000)]);
  const snapshot = await library.previewText(file, 3, signal).catch(() => null);
  if (!snapshot) return miss();
  const page = frontMatter(snapshot, info);
  const { printed } = page, abstract = page.abstract && balanced(page.abstract);
  if (page.excluded || signal.aborted) return { ...miss(), printed, abstract };
  const stamp = page.stamp && printedIds(page.stamp).find(id => 'arxiv' in id);
  const ids = stamp ? [stamp] : printedIds(info + '\n' + page.text);
  for (const id of ids) {
    const saved = existing(library, fieldsOf(id), id, self);
    if (saved?.metadata && page.confirms(saved.metadata.title)) return { ...saved, printed, abstract };
  }
  const titles = [...new Set([title?.trim(), ...page.titles].filter((s): s is string => !!s))];
  // A journal reprint can have exactly the same title and authors. Only a
  // publication notice fixes the edition; years in citations just rank hits.
  const edition = /^(?:to appear in |published (?:at|in|as) |proceedings of |\d+(?:st|nd|rd|th) (?:annual )?(?:international )?conference on |copyright\b|©).*?\b((?:19|20)\d{2})\b/im.exec(page.text)?.[1];
  const authorMatch = (work: LibraryWorkMetadata) => (!edition || !work.year || work.year === Number(edition))
    && page.confirms(work.title, work.authors);
  const years = [...new Set(page.text.match(/\b(?:19|20)\d{2}\b/g))];
  // An unfamiliar identifier can name a published version or a different
  // edition. Resolve it before relying on a title already in the library.
  let preprint: Result | undefined;
  if (!ids.length) for (const candidate of titles) {
    for (const year of ['', ...years]) {
      const saved = existing(library, { title: candidate, year, author: page.author ?? '' }, undefined, self);
      if (!saved?.metadata || !authorMatch(saved.metadata)) continue;
      // An unstamped PDF may be the proceedings copy of a saved preprint.
      const { type, venue, arxiv } = saved.metadata;
      if (!online || workKind(type, venue, arxiv) !== 'unpublished') return { ...saved, printed, abstract };
      preprint ??= saved;
    }
  }
  // The title index includes the year, which is often absent on author copies.
  const undated = async (): Promise<Result | undefined> => {
    if (!stamp) for (const candidate of titles) {
      const { works, nextCursor } = await library.works.list({ in: 'title', q: candidate }, emptyPapers);
      const matching = works.filter(work => work.id !== self && compact(work.title) === compact(candidate) && authorMatch(work)
        && !ids.some(id => 'doi' in id ? work.doi && work.doi.toLowerCase() !== id.doi.toLowerCase()
          : work.arxiv && work.arxiv.toLowerCase() !== id.arxiv.toLowerCase()));
      if (!nextCursor && matching.length === 1 && library.works.match(inputOf(matching[0])) === matching[0].id) {
        return { source: 'pdf', status: 'existing', metadata: previewMetadata(inputOf(matching[0])) };
      }
    }
  };
  if (!online) return { ...await undated() ?? miss(), printed, abstract };
  try {
    const identified = (work: LibraryWorkMetadata) => ids.some(id => 'doi' in id ? work.doi?.toLowerCase() === id.doi.toLowerCase()
      : work.arxiv?.toLowerCase() === id.arxiv.toLowerCase());
    const matches = (work: LibraryWorkMetadata) => {
      if (stamp && work.arxiv?.toLowerCase() === stamp.arxiv.toLowerCase()) {
        // A stamped version can abbreviate a word that the arXiv listing
        // spells out. Require the printed byline in that case too.
        return page.confirms(work.title) || page.confirms(work.title, work.authors, .85);
      }
      return identified(work) ? page.confirms(work.title) : authorMatch(work);
    };
    const searches = ids.map(id => identifierSearch(library, id, signal, self));
    if (!stamp) for (const candidate of titles) {
      const author = candidate === printed ? page.author : undefined;
      searches.push(dblp(library, candidate, signal, author), ...searchTitles(library, candidate, signal, author ? [author] : []));
    }
    // A printed DOI distinguishes reprints even when author and year agree.
    const score = (work: LibraryWorkMetadata) => Number(identified(work)) * 4 +
      Number(!!work.year && years.includes(String(work.year))) * 2 + Number(work.title === printed);
    const answer = await find(library, searches, signal, { accepts: matches, score, certain: work => !ids.length || identified(work), self, abstract });
    return { ...(answer.metadata ? answer : preprint ?? await undated() ?? answer), printed, abstract };
  } finally { stop.abort(); }
}
