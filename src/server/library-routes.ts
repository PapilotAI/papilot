import fs from 'node:fs';
import type { FastifyInstance } from 'fastify';
import type { LibraryFiling, LibraryMerge, LibraryTagAdd, LibraryTagEdit, LibraryTrashing, LibraryWorkEdit, LibraryWorksQuery } from '../shared.ts';
import { exportBibtex } from './library-bibliography.ts';
import type { Library } from './library.ts';
import type { LibraryPapers } from './library-works.ts';

function workQuery(query: Record<string, string>): LibraryWorksQuery {
  const { tag, ...rest } = query;
  const { q, projectId, relation, hasPdf, sort, order, limit, cursor, collectionId, nested, place, in: mode } = rest;
  const flag = (v?: string) => v === undefined ? undefined : v === '1' || v === 'true';
  if (Object.values(rest).some(value => typeof value !== 'string')
    || (tag !== undefined && ![tag].flat().every(name => typeof name === 'string' && name.trim()))
    || (sort !== undefined && !['createdAt', 'updatedAt', 'title', 'year', 'creator', 'type', 'venue', 'lastRead'].includes(sort))
    || (place !== undefined && !['recent', 'unfiled', 'trash', 'duplicates'].includes(place))
    || (mode !== undefined && mode !== 'fields' && mode !== 'title')
    || (order !== undefined && order !== 'asc' && order !== 'desc')
    || (relation !== undefined && (!projectId?.trim() || (relation !== 'cited' && relation !== 'collected')))
    || [hasPdf, nested].some(v => v !== undefined && !['1', '0', 'true', 'false'].includes(v))
    || (limit !== undefined && (!/^[1-9]\d*$/.test(limit) || !Number.isSafeInteger(Number(limit))))
    || collectionId === '' || cursor === '') throw Object.assign(new Error('Invalid library query.'), { statusCode: 400 });
  return {
    q: q?.trim(), tag: tag && [tag].flat().map(name => name.trim()), projectId, relation, sort: sort as LibraryWorksQuery['sort'], order,
    hasPdf: flag(hasPdf), in: mode, collectionId, nested: flag(nested), place: place as LibraryWorksQuery['place'],
    // Bound a response with complete bibliography fields. Larger requests continue via cursor.
    limit: limit ? Math.min(200, Number(limit)) : undefined, cursor,
  };
}

function revision(value: unknown) {
  if (typeof value !== 'string' || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw Object.assign(new Error('Provide the work’s last updatedAt value.'), { statusCode: 400 });
  }
  return Number(value);
}

export function registerLibraryWorkRoutes(app: FastifyInstance, library: () => Library, current: (verify?: boolean) => Promise<LibraryPapers>) {
  type Params = { workId: string };
  type Query = { updatedAt?: string; force?: string };
  const base = '/api/library/works', work = base + '/:workId';
  const folders = '/api/library/collections', tags = '/api/library/tags';
  type Folder = { Params: { id: string } };
  const checked = async <T>(run: (papers: LibraryPapers) => T) => {
    for (let attempt = 1; ; attempt++) {
      const papers = await current(true);
      try { return run(papers); }
      catch (cause) {
        if (attempt >= 3 || (cause as { code?: string }).code !== 'WORK_REFERENCES_CHANGED') throw cause;
      }
    }
  };
  app.get<{ Querystring: Record<string, string> }>(tags, async request =>
    library().works.tags(await current(), workQuery(request.query)));
  app.route<{ Body: LibraryTagEdit }>({
    method: ['PATCH', 'DELETE'], url: tags,
    handler: async request => {
      await current();
      return library().works.changeTag(request.body, request.method === 'DELETE');
    },
  });
  app.get(folders, async () => library().works.collections.list());
  app.post<{ Body: { name: string; parentId?: string | null; workIds?: string[] } }>(folders, async request =>
    library().works.collections.create(request.body));
  app.patch<Folder & { Body: { name?: string; was?: string; parentId?: string | null } }>(folders + '/:id', async request =>
    library().works.collections.edit(request.params.id, request.body));
  app.delete<Folder & { Querystring: Query & { works?: string } }>(folders + '/:id', async request => {
    const { id } = request.params;
    return request.query.works === '1'
      ? checked(papers => library().works.collections.remove(id, papers, request.query.force === '1'))
      : library().works.collections.remove(id);
  });
  app.post<{ Body: LibraryFiling }>(base + '/collections', async request => library().works.collections.file(request.body));
  app.post<{ Body: LibraryTrashing; Querystring: Query }>(base + '/trash', async request =>
    checked(papers => library().works.trash(request.body, papers, request.query.force === '1')));
  app.delete<{ Body: { workIds?: string[] }; Querystring: Query }>('/api/library/trash', async request =>
    checked(papers => library().works.emptyTrash(request.body, papers, request.query.force === '1')));
  app.post<{ Body: LibraryMerge }>(base + '/merge', async request => {
    await current();
    const works = library().works, id = works.merge(request.body);
    return works.get(id, await current());
  });
  app.post<{ Params: Params }>(work + '/read', async request => {
    const papers = await current(), works = library().works;
    works.read(request.params.workId);
    return works.get(request.params.workId, papers);
  });
  app.post<{ Body: { workIds?: string[]; collectionId?: string; nested?: boolean } }>('/api/library/export', async (request, reply) => {
    const entries = await library().works.exportWorks(request.body, await current());
    return reply.type('text/plain; charset=utf-8').send(exportBibtex(entries));
  });
  app.post<{ Body: LibraryTagAdd }>(base + '/tags', async request => {
    await current();
    return library().works.addTags(request.body);
  });
  app.get<{ Querystring: Record<string, string> }>(base, async request => {
    if (!request.query.cursor) library().followZotero();
    return library().works.list(workQuery(request.query), await current());
  });
  app.get<{ Params: Params }>(work, async request =>
    library().works.get(request.params.workId, await current()));
  app.patch<{ Params: Params; Querystring: Query; Body: LibraryWorkEdit }>(work, async request => {
    const updatedAt = revision(request.query.updatedAt);
    const papers = await current(), works = library().works, before = works.identityRevision;
    const id = works.edit(request.params.workId, request.body, updatedAt);
    return works.get(id, before === works.identityRevision ? papers : await current());
  });
  app.delete<{ Params: Params; Querystring: Query }>(work, async request => {
    const updatedAt = revision(request.query.updatedAt);
    return checked(papers => library().works.delete(request.params.workId, papers, request.query.force === '1', updatedAt));
  });
  app.route<{ Params: Params & { projectId: string } }>({
    method: ['PUT', 'DELETE'], url: work + '/collected/:projectId', config: { resource: { project: 'projectId' } },
    handler: async request => {
      const papers = await current(), works = library().works, { workId, projectId } = request.params;
      works.collect(workId, projectId, request.method === 'PUT', papers);
      return works.get(workId, papers);
    },
  });
  app.get<{ Params: Params & { hash: string } }>(work + '/pdfs/:hash', (request, reply) => {
    const { workId, hash } = request.params, shelf = library();
    const file = shelf.works.pdf(workId)?.hash === hash ? shelf.file(hash) : null;
    if (!file) throw Object.assign(new Error('This PDF is not linked to the work.'), { statusCode: 404 });
    return reply.type('application/pdf').header('Content-Disposition', 'inline').header('Cache-Control', 'private, max-age=31536000, immutable').send(fs.createReadStream(file));
  });
}
