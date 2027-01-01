import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { BibEntry } from '../../engine/src/core/bib.ts';
import { bibAuthors, entryInputs } from '../../engine/src/core/verify.ts';
import type { LibraryCitable, LibraryCitables, LibraryWork, LibraryWorkCite, LibraryWorkCited, LibraryWorkMetadata, LibraryWorkTarget, Project } from '../shared.ts';
import { normalizePdf } from './evidence-marks.ts';
import type { Library } from './library.ts';
import type { LibraryPapers, Works } from './library-works.ts';
import { appendReference, declaredBibliographies, readBibliographies, withBibFileLock, type Bibliographies } from './writer/bibliography.ts';

const error = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
const word = (text: string) => text.normalize('NFKD').replace(/\p{M}/gu, '').match(/[\p{L}\p{N}]+/u)?.[0].toLowerCase() ?? '';
const capitalize = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);

// Node's filesystem diagnostics include the full path, sometimes both
// paths in a copy. Only show the author a file name relative to this paper.
export function libraryFileError(request: FastifyRequest, cause: unknown, projects: () => Project[]) {
  const route = request.routeOptions.url ?? '';
  if (!route.startsWith('/api/library/') && !route.startsWith('/api/projects/:id/library')) return;
  const io = cause as NodeJS.ErrnoException;
  if (!io.syscall && !io.path && !/^E[A-Z]+: /.test(io.message)) return;
  console.error('Cannot access a library file', cause);
  const body = request.body as { projectId?: string; file?: string } | undefined;
  const id = body?.projectId ?? (request.query as { projectId?: string }).projectId ?? (request.params as { id?: string }).id;
  const root = id && projects().find(p => p.id === id)?.path;
  if (!root) return 'Could not access the library file. Check its permissions.';
  const file = typeof io.path === 'string' ? path.relative(root, io.path) : body?.file;
  if (typeof file === 'string' && !path.win32.isAbsolute(file) && !file.split(/[/\\]/).includes('..') && /\.(bib|ya?ml|typ|tex)$/i.test(file)) {
    return 'Could not access ' + file.replaceAll('\\', '/') + '. Check the file and its permissions.';
  }
  return 'Could not access this paper’s files. Check the paper folder.';
}

export function keyProposal(keys: Map<string, string>) {
  // Use a majority, so a paper with a mix of imported keys keeps the default.
  const styles = new Map<string, number>();
  for (const key of keys.keys()) {
    const parts = /^([a-z]+)([-_:./]?)(\d{4}|\d{2})(?:([-_:./]?)([a-z]+))?$/i.exec(key);
    if (!parts) continue;
    const [, name, sep, year, between, title] = parts;
    const style = (name[0] === name[0].toUpperCase() ? 'A' : 'a') + sep + (year.length === 4 ? 'yyyy' : 'yy')
      + (title ? between + (title[0] === title[0].toUpperCase() ? 'T' : 't') : '');
    styles.set(style, (styles.get(style) ?? 0) + 1);
  }
  const style = [...styles].find(([, n]) => n >= 2 && n > keys.size / 2)?.[0] ?? 'ayyyyt';
  return (work: LibraryWorkMetadata) => propose(work, keys, style);
}
function propose(work: LibraryWorkMetadata, keys: Map<string, string>, style: string) {
  const author = word(bibAuthors(work.fields.author || work.fields.editor || '').families[0] ?? '');
  const title = word(work.title), year = String(work.year ?? '');
  const base = author && year ? style.replace(/yyyy|yy|[aAtT]/g, part =>
    part === 'A' ? capitalize(author) : part === 'a' ? author : part === 'T' ? capitalize(title) : part === 't' ? title : year.slice(-part.length))
    : (author || title || 'ref') + year + (author ? title : '');
  let key = base;
  for (let n = 0; keys.has(key); n++) key = base + (n < 26 ? String.fromCharCode(97 + n) : String(n + 1));
  return key;
}

// Work.fields already reflects explicit edits and keeps TeX that the display
// title/byline strip. Never export a paper-local dependency or attachment.
const localFields = new Set(['crossref', 'xref', 'xdata', 'file', 'files', 'groups', 'timestamp', 'owner', 'ids', 'entryset', 'pdf', 'citationkey']);
function entry(work: LibraryWorkMetadata, key: string) {
  if (!/^[a-z]+$/i.test(work.type) || /^(string|comment|preamble)$/i.test(work.type)) throw error(400, 'Invalid BibTeX entry type.');
  const lines: string[] = [];
  for (const [name, value] of Object.entries(work.fields)) {
    if (!/^[a-z][a-z0-9_-]*$/i.test(name) || localFields.has(name) || /^(papilot|bdsk-|local-)/i.test(name)) continue;
    let depth = 0;
    for (const char of value) {
      if (char === '{') depth++;
      if (char === '}' && --depth < 0) break;
    }
    if (depth !== 0 || value.includes('\0')) throw error(400, 'Check the braces in the ' + name + ' field.');
    lines.push('  ' + name + ' = {' + value + '}');
  }
  return '@' + work.type + '{' + key + ',\n' + lines.join(',\n') + '\n}\n';
}

export function exportBibtex(works: LibraryWorkMetadata[]) {
  const keys = new Map<string, string>(), next = keyProposal(keys);
  return works.map(work => {
    const key = next(work);
    keys.set(key, key);
    return entry(work, key);
  }).join('\n');
}

function matchEntry(works: Works, item: BibEntry) {
  const [input] = entryInputs([{ ...item, id: item.key }]);
  return works.match({ ...input, key: item.key });
}

function writableFiles(bib: Bibliographies) {
  return [...bib.files].flatMap(([file, { abs, bytes }]) => {
    if (!/\.bib$/i.test(file) || !bytes) return [];
    try {
      fs.accessSync(abs, fs.constants.W_OK);
      return fs.statSync(abs).nlink > 1 ? [] : [file];
    } catch { return []; }
  });
}

function target(project: Project, work: LibraryWork, works: Works, bib: Bibliographies): LibraryWorkTarget {
  const files = writableFiles(bib), existing: LibraryWorkTarget['existing'] = [];
  const cited = work.citedBy.find(paper => paper.id === project.id)?.keys;
  for (const [file, entries] of bib.parsed) {
    for (const item of entries) {
      if (item.error) continue;
      const id = matchEntry(works, item);
      if (id === work.id || (!id && cited?.includes(item.key))) existing.push({ key: item.key, file });
    }
  }
  const key = keyProposal(bib.keys)(work);
  return { projectId: project.id, files, existing, key, bibtex: entry(work, key) };
}

export function citable(library: Library, papers: LibraryPapers, project: Project, query: string, limit: number): LibraryCitables {
  const bib = readBibliographies(project.path, project.origin ? [] : declaredBibliographies(project.path));
  const files = writableFiles(bib);
  const propose = keyProposal(bib.keys), q = normalizePdf(query), terms = q.split(' ');
  // Use the compact search column to shortlist rows. Load complete metadata
  // and stat PDFs only for the best candidates, stopping at the response size.
  const ranked = library.search.catalog(project.id).flatMap(row => {
    const cited = papers.cited.get(row.id) ?? [];
    if (cited.some(item => item.id === project.id)) return [];
    if (!q) return [{ id: row.id, score: 0, keys: [] as string[] }];
    const keys = cited.flatMap(item => item.keys.map(normalizePdf));
    const text = row.text + ' ' + keys.join(' ');
    if (!terms.every(term => text.includes(term))) return [];
    const title = row.title;
    const score = keys.includes(q) || title === q ? 5 : keys.some(key => key.startsWith(q)) || title.startsWith(q) ? 4
      : title.includes(q) ? 3 : text.includes(q) ? 2 : 1;
    return [{ id: row.id, score, keys }];
  }).sort((a, b) => b.score - a.score);
  const works: LibraryCitable[] = [];
  for (const { id, keys } of ranked) {
    const work = library.works.get(id, papers), { title, authors, year, venue } = work;
    const text = normalizePdf([title, ...authors, year, ...keys].join(' '));
    if (!terms.every(term => text.includes(term))) continue;
    works.push({ workId: id, key: propose(work), title, authors, year, venue, hasPdf: !!work.pdf });
    if (works.length === limit) break;
  }
  return { works, files };
}

export function registerBibliographyRoutes(app: FastifyInstance, library: () => Library, current: () => Promise<LibraryPapers>, projects: () => Project[],
  verifySuggestion: typeof import('./references.ts').verifySuggestion) {
  const url = '/api/library/works/:workId/bibliography';
  type Params = { workId: string };
  const paper = (id: string) => {
    const project = projects().find(p => p.id === id);
    if (!project) throw error(404, 'This paper is no longer in the workspace.');
    return project;
  };
  const read = async (workId: string, projectId: string, suggestion?: LibraryWorkCite['suggestion']) => {
    const papers = await current(), project = paper(projectId), works = library().works;
    if (suggestion !== undefined) await verifySuggestion(project.path, workId, suggestion, library());
    const work = works.get(workId, papers);
    if (work.trashedAt !== null) throw error(409, 'Restore this work before adding it to a bibliography.');
    const bib = readBibliographies(project.path, project.origin ? [] : declaredBibliographies(project.path));
    return { work, works, bib, proposal: target(project, work, works, bib) };
  };
  app.get<{ Params: { id: string }; Querystring: { q?: string; limit?: string } }>('/api/projects/:id/library/citable',
    { config: { resource: { project: 'id' } } }, async request => {
      const { q = '', limit = '20' } = request.query;
      if (typeof q !== 'string' || typeof limit !== 'string' || !/^[1-9]\d*$/.test(limit)) throw error(400, 'Invalid citation query.');
      return citable(library(), await current(), paper(request.params.id), q, Math.min(200, Number(limit)));
    });
  app.get<{ Params: Params; Querystring: { projectId: string } }>(url, async request =>
    (await read(request.params.workId, request.query.projectId)).proposal);
  app.post<{ Params: Params; Body: LibraryWorkCite }>(url, { config: { resource: { project: 'projectId', from: 'body' } } }, async (request, reply) => {
    const { projectId, file, key } = request.body ?? {};
    const root = paper(projectId).path;
    return withBibFileLock(root, async () => {
      const { work, works, bib, proposal } = await read(request.params.workId, projectId, request.body.suggestion);
      if (root !== bib.root) throw error(409, 'The paper moved. Choose its bibliography again.');
      if (!proposal.files.length) throw error(400, 'This paper has no writable .bib bibliography.');
      if (!proposal.files.includes(file)) throw error(400, 'Choose a .bib file declared by this paper.');
      if (typeof key !== 'string' || !/^[\p{L}\p{N}_][\p{L}\p{N}_.:+/-]*$/u.test(key)) throw error(400, 'Enter a valid citation key.');
      const result = { workId: work.id, projectId };
      if (proposal.existing.length) return { ...result, ...proposal.existing[0], added: false } satisfies LibraryWorkCited;
      if (bib.keys.has(key)) return reply.code(409).send({
        error: 'This citation key is already in use.', code: 'CITATION_KEY_TAKEN', key: proposal.key, errorValues: { key: proposal.key },
      });
      appendReference(bib, file, key, entry(work, key), item => {
        if (matchEntry(works, item) !== work.id) {
          throw error(409, 'This entry does not match the selected work. Check its details before adding it.');
        }
      });
      return { ...result, key, file, added: true } satisfies LibraryWorkCited;
    });
  });
}
