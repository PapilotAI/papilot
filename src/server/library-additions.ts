import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { defaultMacros, parseBib, type BibEntry } from '../../engine/src/core/bib-parse.ts';
import { entryInputs } from '../../engine/src/core/verify.ts';
import type { LibraryCandidate, LibraryCandidates, LibraryEntry, LibraryLookup, LibraryPdfAdded, LibraryWorkAdd, LibraryWorkAdded, LibraryWorkIdentified } from '../shared.ts';
import type { Library, LibraryInput } from './library.ts';
import { emptyPapers, error, fieldsOf, identifiers, identifyPdf, inputOf, invalid, lookup, lookupTitle, pdfMetadata, PREVIEW_BYTES, PreviewMacros, record, tooLarge, type Identifier, type Result } from './library-identify.ts';
import { detailsOf, previewMetadata, type LibraryPapers } from './library-works.ts';

export const MAX_IMPORT_PDF_BYTES = 50 * 1024 * 1024;
const HOUR = 3600_000;
type Item = Identifier | BibEntry | null;

// Only text between entries can initiate network requests. Keep one macro
// table across the paste, and resolve a crossref even if its parent comes last.
function pasted(text: string) {
  if (typeof text !== 'string' || !text.trim()) throw error(400, 'Enter a DOI, arXiv ID or BibTeX entry.');
  const items: Item[] = [], macros = new PreviewMacros(defaultMacros());
  const add = (item: Item) => {
    // Bound even the shortest invalid rows by the space their previews need.
    if (items.length * 512 > PREVIEW_BYTES) throw tooLarge();
    items.push(item);
  };
  const start = /@\s*[a-z]+\s*([({])/ig;
  let at = 0, m: RegExpExecArray | null;
  while ((m = start.exec(text))) {
    for (const id of identifiers(text.slice(at, m.index), true)) add(id);
    let braces = 0, quoted = false;
    at = start.lastIndex;
    for (; at < text.length; at++) {
      const c = text[at];
      if (c === '@' && text[at - 1] === '\n' && /^@\w+\s*[{(]/.test(text.slice(at, at + 64))) break;
      if (braces === 0 && c === '"') quoted = !quoted;
      if (!quoted && !braces && c === (m[1] === '(' ? ')' : '}')) { at++; break; }
      if (c === '{') braces++;
      if (c === '}') braces--;
    }
    start.lastIndex = at;
    const raw = text.slice(m.index, at);
    const entries = parseBib(raw, '', macros);
    macros.checkSize();
    for (const e of entries) add(e);
  }
  for (const id of identifiers(text.slice(at), true)) add(id);
  if (!items.length) add(null);
  return items;
}

async function lookupText(library: Library, text: string, online: boolean) {
  const items = pasted(text);
  // Bound the entire request, not just each fetch in a long paste.
  const deadline = AbortSignal.timeout(20_000);
  const looked = new Map<string, Promise<Result>>();
  const entries = new Map<string, Record<string, string>>();
  for (const item of items) if (item && 'key' in item && !item.error) {
    entries.set(item.key, entryInputs([{ ...item, id: item.key }])[0].fields);
  }
  const resolve = async (item: Item) => {
    if (!item) return invalid('Enter a DOI, arXiv ID or BibTeX entry.');
    if (!('key' in item)) {
      const key = JSON.stringify(item).toLowerCase();
      if (!looked.has(key)) looked.set(key, lookup(library, item, online, deadline));
      return looked.get(key)!;
    }
    if (item.error || !item.key) return invalid(item.error || 'The entry needs a key.');
    const [{ type, fields }] = entryInputs([{ ...item, id: item.key }]);
    const parent = entries.get(fields.crossref);
    if (parent) {
      const { title, author, doi, url, crossref, ...shared } = parent;
      Object.assign(fields, { ...shared, ...(title && { booktitle: title }), ...fields });
    }
    delete fields.crossref;
    return record(type, fields, 'bibtex');
  };
  const results: Result[] = [];
  let size = 0;
  for (let i = 0; i < items.length; i += 4) {
    for (const result of await Promise.all(items.slice(i, i + 4).map(resolve))) {
      size += Buffer.byteLength(JSON.stringify(result));
      if (size > PREVIEW_BYTES) throw tooLarge();
      results.push(result);
    }
    if (i && i % 100 === 0) await setImmediate();
  }
  return results;
}

interface Staged {
  candidate: LibraryCandidate; result: Result; trashedAt?: number | null; expires: number; bytes: number; saved?: string;
}

function filename(request: FastifyRequest) {
  const header = request.headers['x-papilot-filename'];
  if (typeof header !== 'string') return '';
  try { return path.win32.basename(decodeURIComponent(header)); }
  catch { throw error(400, 'Choose a file with a valid name.'); }
}

// Neither a filename nor an unconfirmed heading is evidence of a match.
// Keep namesakes separate, including when the byline ruled one out.
function untitled({ works }: Library, { printed, abstract }: { printed?: string; abstract?: string } = {}, file: string): LibraryInput {
  const plain = (text: string) => text.replace(/[{}\\\s]+/g, ' ').trim();
  const titled = (title: string) => ({ id: '', key: '', type: 'misc', fields: { title: plain(title), ...(abstract && { abstract: plain(abstract) }) } });
  const name = printed && previewMetadata(titled(printed)).title.trim() ? printed : plain(file.replace(/\.pdf$/i, '')) || 'PDF';
  for (let n = 1; ; n++) {
    const input = titled(n > 1 ? name + ' (' + n + ')' : name);
    if (!works.match(input)) return input;
  }
}

export function registerLibraryAdditions(app: FastifyInstance, library: () => Library, current: () => Promise<LibraryPapers>, libraryDir: string) {
  const directory = path.join(libraryDir, 'staging');
  const staged = new Map<string, Staged>();
  let memory = 0;
  const remove = (id: string) => {
    const item = staged.get(id);
    if (!item) return;
    memory -= item.bytes;
    staged.delete(id);
  };
  const expire = () => {
    if (!staged.size) return;
    const now = library().now;
    for (const [id, item] of staged) if (item.expires <= now) remove(id);
  };
  // An upload that a crash cut short leaves its file behind.
  const clean = () => {
    if (!fs.existsSync(directory)) return;
    if (fs.lstatSync(directory).isSymbolicLink()) throw error(400, 'The PDF staging folder cannot be a symbolic link.');
    for (const name of fs.readdirSync(directory)) if (/^[\da-f-]{36}\.pdf$/.test(name)) fs.rmSync(path.join(directory, name), { force: true });
  };
  clean();
  const timer = setInterval(expire, 60_000).unref();
  app.addHook('onClose', async () => { clearInterval(timer); });
  const get = (id: string) => {
    const item = staged.get(id);
    if (item && item.expires > library().now) return item;
    remove(id);
    throw error(404, 'This preview has expired. Add the work again.');
  };

  const prepare = (result: Result, papers: LibraryPapers): Staged => {
    const { identifier, ...details } = result;
    const candidate: LibraryCandidate = { ...details, id: randomUUID() };
    const { works } = library();
    // A local identifier lookup borrowed the previous owner's metadata.
    // Rematch the actual identifier, never that owner's other fields.
    const borrowed = result.status === 'existing' && identifier;
    const input = borrowed ? { id: '', key: '', type: 'misc', fields: fieldsOf(borrowed) }
      : result.metadata && inputOf(result.metadata);
    const existing = input && works.match(input);
    let trashedAt: number | null | undefined;
    if (existing) {
      const work = works.get(existing, papers);
      trashedAt = work.trashedAt;
      candidate.status = 'existing';
      candidate.existing = { workId: work.id, title: work.title, hasPdf: !!work.pdf };
      candidate.metadata = previewMetadata(inputOf(work));
      delete candidate.problem;
    } else if (borrowed) {
      candidate.status = 'unidentified';
      candidate.metadata = null;
    }
    const bytes = Buffer.byteLength(JSON.stringify({ candidate, identifier })) + 256
      + (result.metadata !== candidate.metadata ? Buffer.byteLength(JSON.stringify(result.metadata)) : 0);
    return { candidate, result, trashedAt, expires: library().now + HOUR, bytes };
  };
  const keep = (items: Staged[], replace?: Staged) => {
    const delta = items.reduce((total, item) => total + item.bytes, 0) - (replace?.bytes ?? 0);
    if (memory + delta > PREVIEW_BYTES) throw error(413, 'Finish or dismiss the current previews before adding more.');
    memory += delta;
    if (replace) staged.delete(replace.candidate.id);
    for (const item of items) staged.set(item.candidate.id, item);
    return items.map(item => item.candidate);
  };

  const additions = '/api/library/additions', works = '/api/library/works';
  type Query = { online?: string };
  type Params = { workId: string };
  app.post<{ Querystring: Query; Body: LibraryLookup }>(additions, async request => {
    expire();
    const papers = await current();
    const results = await lookupText(library(), request.body?.text, request.query.online === '1');
    return { candidates: keep(results.map(result => prepare(result, papers))) } satisfies LibraryCandidates;
  });
  app.delete<{ Params: { id: string } }>(additions + '/:id', async request => {
    remove(request.params.id);
    return { id: request.params.id };
  });

  app.post<{ Body: LibraryWorkAdd }>(works, { config: { resource: { project: 'projectId', from: 'body' } } }, async (request, reply) => {
    const { candidateId, projectId, tags } = request.body ?? {};
    if (typeof candidateId !== 'string' || (tags !== undefined && (!Array.isArray(tags) || !tags.every(tag => typeof tag === 'string' && tag.trim())))) {
      throw error(400, 'Choose a preview and valid tags.');
    }
    const papers = await current(), shelf = library(), { works } = shelf;
    // Recheck after all awaits. Two commits for the same identity cannot
    // interleave between this read and ingestion.
    const item = get(candidateId);
    if (item.saved) return { work: works.get(item.saved, papers), created: false } satisfies LibraryWorkAdded;
    if (projectId !== undefined && !papers.papers.has(projectId)) throw error(404, 'This paper is not in the workspace.');
    const { metadata, source, existing } = item.candidate;
    if (!metadata) throw error(400, 'Add details before saving this work.');
    const fresh = prepare(item.result, papers);
    const known = fresh.candidate.existing?.workId;
    if (existing?.workId !== known || (fresh.trashedAt != null && item.trashedAt !== fresh.trashedAt)) {
      // A duplicate request using the old token cannot confirm a change the
      // author has not seen.
      const [candidate] = keep([fresh], item);
      return reply.code(409).send({ code: 'CANDIDATE_CHANGED', candidate, error: 'The match changed. Review this work before saving.' });
    }
    const id = shelf.commitAddition(undefined, () => {
      const id = known ?? works.ingest([inputOf(metadata)], { kind: source })[0];
      if (known) works.restore(id);
      if (tags?.length) {
        const { failed } = works.addTags({ workIds: [id], tags });
        if (failed.length) throw error(400, failed[0].error);
      }
      if (projectId && !papers.cited.get(id)?.some(p => p.id === projectId)) works.collect(id, projectId, true, papers);
      return id;
    });
    item.saved = id;
    return { work: works.get(id, papers), created: !known } satisfies LibraryWorkAdded;
  });

  app.register(async uploads => {
    uploads.addContentTypeParser(['application/octet-stream', 'application/pdf'], (_request, payload, done) => done(null, payload));
    async function upload<T>(request: FastifyRequest, use: (pdf: { file: string; hash: string }, metadata: string) => Promise<T>) {
      const body = request.body as NodeJS.ReadableStream;
      if (!body || typeof body.pipe !== 'function') throw error(400, 'Upload the PDF as binary data.');
      if (Number(request.headers['content-length']) > MAX_IMPORT_PDF_BYTES) throw error(413, 'This PDF file is too large to import.');
      fs.mkdirSync(directory, { recursive: true });
      if (fs.lstatSync(directory).isSymbolicLink()) throw error(400, 'The PDF staging folder cannot be a symbolic link.');
      const file = path.join(directory, randomUUID() + '.pdf');
      try {
        const hash = await library().streamPdf(body, file, MAX_IMPORT_PDF_BYTES);
        return await use({ file, hash }, await pdfMetadata(file));
      } finally { fs.rmSync(file, { force: true }); }
    }
    type Place = { projectId?: string; collectionId?: string; tag?: string };
    uploads.post<{ Querystring: Query & Place }>(works + '/pdf', { config: { resource: { project: 'projectId', from: 'query' } } }, async request => {
      const { projectId, collectionId, tag, online } = request.query, name = filename(request);
      return upload(request, async (pdf, metadata) => {
        const shelf = library(), { works } = shelf;
        // The same file never needs an online lookup. Read it locally if it
        // can supply an abstract that was missing on the first import.
        const linked = works.matchPdf(pdf.hash);
        const result = linked && works.get(linked, emptyPapers).fields.abstract ? undefined
          : await identifyPdf(shelf, pdf.file, metadata, !linked && online === '1');
        const papers = await current();
        // Nothing below waits, so the same file or work arriving twice at
        // once is one work.
        const input = result?.metadata ? inputOf(result.metadata) : untitled(shelf, result, name);
        const same = works.matchPdf(pdf.hash), match = works.match(input, 'pdf'), known = same ?? match;
        const attached = !known || (works.pdf(known)?.hash ?? pdf.hash) === pdf.hash;
        const id = shelf.commitAddition(attached && !same ? pdf : undefined, () => {
          const id = same ?? works.ingest([input], { kind: 'pdf' })[0];
          // An attachment alone need not be the paper (it may be a supplement).
          if (match === id && result?.abstract && !input.fields.abstract) works.fillAbstract(id, result.abstract);
          works.restore(id);
          if (tag) works.addTags({ workIds: [id], tags: [tag] });
          if (collectionId) works.collections.file({ workIds: [id], add: [collectionId] });
          if (projectId && !papers.cited.get(id)?.some(p => p.id === projectId)) works.collect(id, projectId, true, papers);
          return id;
        });
        return { work: works.get(id, papers), created: !known, attached, identified: !!(known || result?.metadata), problem: result?.metadata ? undefined : result?.problem } satisfies LibraryPdfAdded;
      });
    });
    uploads.put<{ Params: Params }>(works + '/:workId/pdf', async request => {
      const { workId } = request.params;
      return upload(request, async pdf => {
        const papers = await current(), shelf = library();
        shelf.attachWorkPdf(workId, pdf.file, pdf.hash);
        return shelf.works.get(workId, papers);
      });
    });
  });

  app.post<{ Params: Params; Querystring: Query }>(works + '/:workId/identify', async request => {
    const shelf = library(), { works } = shelf, online = request.query.online === '1';
    const work = works.get(request.params.workId, await current());
    const find = async (): Promise<Result> => {
      const deadline = AbortSignal.timeout(20_000);
      const known: Identifier[] = [...(work.doi ? [{ doi: work.doi }] : []), ...(work.arxiv ? [{ arxiv: work.arxiv }] : [])];
      let last: Result | undefined;
      for (const id of known) {
        last = await lookup(shelf, id, online, deadline, work.id);
        if (last.metadata) return last;
      }
      // The identifier says which work this is. A title could only guess.
      if (last) return last;
      const file = work.pdf && shelf.file(work.pdf.hash), title = works.retitled(work.id);
      // A PDF's provisional label can be its filename. Never send it to a
      // title search or bypass a conflicting byline on a second attempt.
      const provisional = work.source.kind === 'pdf' && !title;
      if (file) {
        const found = await identifyPdf(shelf, file, await pdfMetadata(file).catch(() => ''), online, { title, self: work.id });
        if (found.metadata || provisional) return found;
      }
      return online && !provisional ? lookupTitle(shelf, work, work.id) : { status: 'unidentified', source: 'pdf', metadata: null };
    };
    const { metadata, problem } = await find();
    if (!metadata) return { work, identified: false, problem } satisfies LibraryWorkIdentified;
    const other = works.match(inputOf(metadata));
    if (other && other !== work.id) return { work, identified: true, same: other } satisfies LibraryWorkIdentified;
    // Editing the work while it was looked up answers WORK_CHANGED.
    works.edit(work.id, detailsOf(metadata), work.updatedAt);
    return { work: works.get(work.id, await current()), identified: true } satisfies LibraryWorkIdentified;
  });

  app.route<{ Params: Params; Querystring: Query }>({
    method: ['POST', 'GET'], url: works + '/:workId/pdf/find',
    handler: async request => {
      const shelf = library(), work = shelf.works.get(request.params.workId, await current());
      const poll = request.method === 'GET', online = request.query.online === '1';
      const status = shelf.status([inputOf(work, work.id)], {
        workId: work.id, online, zotero: shelf.useZotero(), start: !poll && online, retry: !poll, poll,
      });
      return { workId: work.id, ...status.entries[work.id] } satisfies LibraryEntry;
    },
  });
}
