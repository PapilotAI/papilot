import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { PDFDocument } from 'pdf-lib';
import { buildApp, gitQueue } from '../src/server/app.ts';
import { realPath } from '../src/server/real-path.ts';
import { Library, type Fetch } from '../src/server/library.ts';
import { MAX_IMPORT_PDF_BYTES } from '../src/server/library-additions.ts';
import { LibraryIndex } from '../src/server/library-index.ts';
import { changedBibliographies, engine } from '../src/server/references.ts';
import { ReviewSnapshots } from '../src/server/review-snapshot.ts';
import { Manuscripts } from '../src/server/manuscript.ts';
import { Store } from '../src/server/store.ts';
import { Workspace } from '../src/server/workspace.ts';
import { writerTools, type ToolHost } from '../src/server/writer/tools.ts';
import type { LibraryCandidate, LibraryPdfAdded, LibraryWork, LibraryWorkIdentified, LibraryWorkTarget } from '../src/shared.ts';

const additions = '/api/library/additions', works = '/api/library/works';
const title = 'Waves in elastic media';
const entry = '@article{original,title={Waves in {Elastic} Media},author={Stone, May},year=2022,doi={10.1000/waves},pages={1--5}}';
const online = { online: '1' };
async function pdf(text: string, subject = '', second = '') {
  const doc = await PDFDocument.create();
  doc.setSubject(subject);
  doc.addPage().drawText(text, { x: 40, y: 700, size: 14 });
  if (second) doc.addPage().drawText(second, { x: 40, y: 700, size: 14 });
  return Buffer.from(await doc.save());
}

async function fixture(t: TestContext, fetcher?: Fetch) {
  const root = realPath(fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-additions-')));
  const dir = path.join(root, 'library'), staging = path.join(dir, 'staging');
  fs.mkdirSync(staging, { recursive: true });
  fs.writeFileSync(path.join(staging, '701cca52-a36a-4270-a6eb-13ac17d6c387.pdf'), 'abandoned');
  const store = new Store(path.join(root, 'state.sqlite'));
  class Agent extends EventEmitter {
    ready = false; async request() { return {}; } start = async () => {}; respond() {} reject() {} close() {}
  }
  const review = { url: 'http://unused', token: '', get: async () => ({ cursor: 0, feedback: [] }) as any, post: async () => ({ worktree: root }) as any };
  const workspace = new Workspace(store, new Agent() as any, async () => review, { claude: new Agent() as any, antigravity: new Agent() as any });
  const snapshots = new ReviewSnapshots(), calls: string[] = [];
  let now = 100;
  const library = new Library(dir, {
    snapshots, findZotero: () => null, now: () => now, sleep: async () => {},
    fetch: async (url, init) => { calls.push(url); return fetcher ? fetcher(url, init) : new Response('', { status: 404 }); },
    lookup: async () => [{ address: '8.8.8.8' }],
  });
  const app = await buildApp({
    listener: { kind: 'local', port: 7274, publicOrigin: '', owner: '' }, store, workspace, manuscripts: new Manuscripts(), csrf: 'csrf',
    serialGit: gitQueue(), dist: null, version: 'test', connectReview: async () => review, library,
    referenceChecker: { lookup: () => ({ checks: {}, pending: 0 }) },
  });
  t.after(async () => {
    await app.close();
    workspace.close();
    store.close();
    await library.idle();
    library.stop();
    await snapshots.stop();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const headers = { host: '127.0.0.1:7274', origin: 'http://127.0.0.1:7274', 'x-papilot-token': 'csrf' };
  const send = (url: string, payload?: object, method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE' = payload ? 'POST' : 'GET', more = {}) =>
    app.inject({ method, url, payload, headers: { ...headers, ...(Buffer.isBuffer(payload) && {
      'content-type': 'application/octet-stream', 'x-papilot-filename': encodeURIComponent('papers/Wrong Title.pdf'),
    }), ...more } });
  const preview = async (text: string, online = false) => {
    const response = await send(additions + (online ? '?online=1' : ''), { text });
    assert.equal(response.statusCode, 200, response.body);
    return response.json<{ candidates: LibraryCandidate[] }>().candidates;
  };
  const save = async (candidateId: string, extra = {}) => {
    const response = await send(works, { candidateId, ...extra });
    assert.equal(response.statusCode, 200, response.body);
    return response.json<{ work: LibraryWork; created: boolean }>();
  };
  const add = async (text = entry) => (await save((await preview(text))[0].id)).work;
  const paper = (id: string, files: Record<string, string | Buffer>) => {
    const dir = path.join(root, id);
    fs.mkdirSync(dir);
    execFileSync('git', ['init', '-q'], { cwd: dir });
    for (const [name, data] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), data);
    }
    store.saveProject({ id, path: dir, name: id, createdAt: 1, ...('main.md' in files && { origin: path.join(dir, 'main.md') }) });
    return dir;
  };
  const upload = async (data: Buffer, query: Record<string, string> = {}, name = 'papers/Wrong Title.pdf') => {
    const result = await send(works + '/pdf?' + new URLSearchParams(query), data, 'POST', { 'x-papilot-filename': encodeURIComponent(name) });
    assert.equal(result.statusCode, 200, result.body);
    assert.deepEqual(fs.readdirSync(staging), []);
    return result.json<LibraryPdfAdded>();
  };
  const identify = async (id: string, online = true) => {
    const result = await send(works + '/' + id + '/identify' + (online ? '?online=1' : ''), undefined, 'POST');
    assert.equal(result.statusCode, 200, result.body);
    return result.json<LibraryWorkIdentified>();
  };
  return { root, dir, staging, send, calls, library, store, preview, save, add, paper, upload, identify, expire: () => { now += 3600_001; } };
}

test('re-adding a trashed work restores it only when saved and retains its filing, tags and edits', async t => {
  const h = await fixture(t), { id } = await h.add();
  const folder = h.library.works.collections.create({ name: 'Math', workIds: [id] });
  h.library.works.edit(id, { title: 'Local title', tags: ['Read'] });
  const [stale] = await h.preview('10.1000/waves');
  assert.deepEqual((await h.send(works + '/trash', { workIds: [id] })).json().updated, [id]);
  assert.equal((await h.send(works, { candidateId: stale.id })).statusCode, 409);
  const [preview] = await h.preview('10.1000/waves');
  assert.equal(preview.existing?.workId, id);
  assert.equal((await h.send(works)).json().total, 0);
  const { work, created } = await h.save(preview.id);
  assert.equal(created, false);
  assert.equal(work.id, id);
  assert.deepEqual(work.collections, [folder.id]);
  assert.deepEqual(work.tags, ['Read']);
  assert.equal(work.title, 'Local title');
  assert.equal(work.trashedAt, null);
});

test('a PDF that two works share goes to the live one, and brings the last one back from the trash', async t => {
  const h = await fixture(t), { works: catalog } = h.library;
  const bytes = await pdf('Shared appendix');
  const entries = ['a', 'b'].map(key => ({ id: key, key, type: 'article', fields: { doi: '10.1000/' + key } }));
  const ids = catalog.ingest(entries);
  for (const item of entries) await h.library.add(bytes, entries, item.id);
  const first = (await h.upload(bytes)).work.id;
  const live = ids.find(id => id !== first)!;
  assert.deepEqual((await h.send(works + '/trash', { workIds: [first] })).json().updated, [first]);
  assert.equal((await h.upload(bytes)).work.id, live);
  assert.equal(catalog.live(first), undefined);
  await h.send(works + '/trash', { workIds: [live] });
  const { work, created } = await h.upload(bytes);
  assert.ok(ids.includes(work.id));
  assert.equal(work.trashedAt, null);
  assert.equal(created, false);
});

test('mixed pasted items retain order and independent failures, resolving macros and parents locally', async t => {
  const h = await fixture(t, async url => {
    if (url.includes('missing')) return new Response('', { status: 404 });
    if (url.includes('broken')) throw new Error('offline');
    if (url.includes('arxiv.org')) return new Response('@misc{x,title={A preprint}}');
    return new Response(entry);
  });
  const [child, parent] = await h.preview('% Exported from https://doi.org/10.1000/ignored\n@string{press = "Test Press"}\n@inproceedings{child, title={{GPU} waves}, crossref={parent}}\n@proceedings{parent,title={Meeting},publisher=press,year=2024}', true);
  assert.equal(child.metadata?.fields.title, '{GPU} waves');
  assert.equal(child.metadata?.fields.publisher, 'Test Press');
  assert.equal(child.metadata?.fields.booktitle, 'Meeting');
  assert.equal(child.metadata?.year, 2024);
  assert.equal(parent.metadata?.title, 'Meeting');
  assert.deepEqual(h.calls, []);
  const results = await h.preview(' DOI: 10.1000/waves, https://arxiv.org/pdf/2403.00001v3.pdf?download=1;\nno such identifier\n' +
    '@book{b,title={Local},doi={10.1000/local}}  https://doi.org/10.1000/missing\n10.1000/broken\narXiv:hep-th/9901001\n@article{bad,title=}', true);
  assert.deepEqual(results.map(c => c.problem?.kind ?? c.metadata?.title), [
    'Waves in Elastic Media', 'A preprint', 'invalid', 'Local', 'missing', 'unreachable', 'A preprint', 'invalid',
  ]);
  assert.equal(results[1].metadata?.arxiv, '2403.00001');
  assert.equal(results[6].metadata?.arxiv, 'hep-th/9901001');
  assert.equal(h.calls.length, 5);
  assert.deepEqual((await h.send(works)).json().works, []);
  assert.equal((await h.send(works, { candidateId: results[2].id })).statusCode, 400);
  assert.equal((await h.send(additions, { text: 'a'.repeat(4 * 1024 * 1024) })).statusCode, 413);
  const expansion = '@string{big="abcdefgh"}' + '@string{big=big#big}'.repeat(24) + '@book{k,title=big}';
  assert.equal((await h.send(additions, { text: expansion })).statusCode, 413);
});

test('offline identifiers, concurrent additions, duplicate tags, collection, retries and stale previews', async t => {
  const h = await fixture(t);
  const [off] = await h.preview('https://doi.org/10.1000/waves');
  assert.equal(off.status, 'unidentified');
  assert.equal((await h.send(works, { candidateId: off.id })).statusCode, 400);
  const [first] = await h.preview(entry), [same] = await h.preview(entry);
  assert.equal((await h.send(works, { candidateId: first.id, tags: [3] })).statusCode, 400);
  assert.equal((await h.send(works, { candidateId: first.id, projectId: 'missing' })).statusCode, 404);
  const saved = await Promise.all([h.save(first.id), h.save(first.id)]);
  assert.equal(saved.filter(r => r.created).length, 1);
  const work = saved[0].work;
  const conflict = await h.send(works, { candidateId: same.id });
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.json().candidate.existing.workId, work.id);
  assert.equal((await h.save(conflict.json().candidate.id)).work.id, work.id);
  assert.equal(saved[1].work.id, work.id);
  const paper = h.paper('p', { 'main.tex': '\\documentclass{article}\n\\begin{document}\\bibliography{refs}\\end{document}', 'refs.bib': '' });
  const [existing] = await h.preview('@book{different,title={Wrong},doi={10.1000/waves},volume={101}}');
  assert.equal(existing.status, 'existing');
  await h.send(works + '/' + work.id + '?updatedAt=' + work.updatedAt, { title: 'Author edit', tags: ['old'] }, 'PATCH');
  const result = await h.save(existing.id, { tags: ['new', 'old'], projectId: 'p' });
  assert.equal(result.created, false);
  assert.deepEqual(result.work.tags.sort(), ['new', 'old']);
  assert.equal(result.work.title, 'Author edit');
  assert.equal(result.work.fields.volume, undefined);
  assert.deepEqual(result.work.collectedFor, [{ id: 'p', name: 'p' }]);
  assert.equal(fs.readFileSync(path.join(paper, 'refs.bib'), 'utf8'), '');
  const [stale] = await h.preview('10.1000/waves');
  assert.equal(stale.existing?.workId, work.id);
  assert.equal((await h.send(works + '/' + work.id + '?updatedAt=' + result.work.updatedAt, undefined, 'DELETE')).statusCode, 200);
  const deleted = await h.send(works, { candidateId: stale.id });
  assert.equal(deleted.statusCode, 409);
  assert.equal(deleted.json().candidate.status, 'unidentified');
  assert.equal((await h.send(works)).json().works.length, 0);
  assert.deepEqual(h.calls, []);
});

for (const initial of ['% nothing\n', null]) {
  test('DELETE protects a work and its note when a bibliography is ' + (initial ? 'edited' : 'created') + ' during parsing', async t => {
    const h = await fixture(t), work = await h.add(), url = works + '/' + work.id;
    const saved = (await h.send(url + '/pdf', await pdf(title), 'PUT')).json<LibraryWork>();
    const note = await h.library.notes.add(work.id, randomUUID(), {
      pdfHash: saved.pdf!.hash, kind: 'note', page: 0, rect: [0.1, 0.1, 0.2, 0.2], quote: title, comment: 'Keep this',
    });
    const { updatedAt } = (await h.send(url, undefined, 'GET')).json<LibraryWork>();
    const root = h.paper('p', { 'main.tex': '\\documentclass{article}\\begin{document}\\bibliography{refs}\\end{document}' });
    const file = path.join(root, 'refs.bib');
    if (initial) fs.writeFileSync(file, initial);
    // Run the worker's parser in this thread so we can edit the file
    // immediately after the first read, before the report checks for absence.
    t.mock.method(LibraryIndex.prototype as any, 'read', changedBibliographies);
    const core = await engine(), report = core.bibliographyReport;
    let edited = false;
    t.mock.method(core, 'bibliographyReport', (doc: Parameters<typeof report>[0]) => report({
      ...doc, read(name) {
        const text = doc.read(name);
        if (name === 'refs.bib' && !edited) {
          fs.appendFileSync(file, entry);
          edited = true;
        }
        return text;
      },
    }));
    const result = await h.send(url + '?force=1&updatedAt=' + updatedAt, undefined, 'DELETE');
    assert.ok(edited);
    assert.equal(result.statusCode, 409, result.body);
    assert.equal(result.json().code, 'WORK_CITED');
    assert.deepEqual((await h.library.notes.list(work.id)).notes, [note]);
  });
}

test('an offline first lookup recognizes a work in a newly added paper', async t => {
  const h = await fixture(t);
  h.paper('paper', { 'main.typ': '#bibliography("refs.bib")', 'refs.bib': entry });
  const [candidate] = await h.preview('10.1000/waves');
  assert.equal(candidate.status, 'existing');
  assert.equal(candidate.existing?.title, 'Waves in Elastic Media');
  assert.deepEqual(h.calls, []);
});

test('preview and save follow the publication DOI through conflicting arXiv matches and identifier corrections', async t => {
  const h = await fixture(t);
  const a = await h.add('@article{a,title={An earlier article},doi={10.1000/a},eprint={2401.12345}}');
  const b = await h.add('@article{b,title={Other publication},doi={10.1000/b}}');
  const [known, fresh] = await h.preview('@article{known,title={Conflicting IDs},doi={10.1000/b},eprint={2401.12345}}\n' +
    '@article{fresh,title={New publication},doi={10.1000/c},eprint={2401.12345}}');
  assert.equal(known.existing?.workId, b.id);
  assert.equal((await h.save(known.id)).work.id, b.id);
  assert.equal(fresh.status, 'new');
  const saved = await h.save(fresh.id);
  assert.equal(saved.created, true);
  assert.equal(saved.work.doi, '10.1000/c');
  assert.equal(saved.work.arxiv, null);
  assert.equal((await h.preview('2401.12345'))[0].existing?.workId, a.id);
  const corrected = await h.send(works + '/' + b.id + '?updatedAt=' + b.updatedAt, { doi: '10.1000/corrected' }, 'PATCH');
  assert.equal(corrected.statusCode, 200, corrected.body);
  const [released, current] = await h.preview('10.1000/b\n10.1000/corrected');
  assert.equal(released.status, 'unidentified');
  assert.equal(current.existing?.workId, b.id);
  assert.deepEqual(h.calls, []);
});

test('a PDF is saved as it arrives, with its record when the first page confirms it and under its file name when not', async t => {
  const h = await fixture(t, async () => new Response(entry));
  assert.deepEqual(fs.readdirSync(h.staging), []);
  const bytes = await pdf('', 'doi:10.1000/waves');
  const off = await h.upload(bytes);
  assert.equal(off.created, true);
  assert.equal(off.attached, true);
  assert.equal(off.identified, false);
  assert.equal(off.work.title, 'Wrong Title');
  assert.equal(off.work.doi, null);
  assert.deepEqual(h.calls, []);
  assert.deepEqual(fs.readFileSync(h.library.file(off.work.pdf!.hash)!), bytes);
  const wrong = await h.upload(await pdf('An unrelated title. See doi:10.1000/waves', '', title), online);
  assert.equal(wrong.identified, false);
  assert.equal(wrong.work.doi, null);
  const match = await h.upload(await pdf(title, 'https://doi.org/10.1000/waves'), online);
  assert.equal(match.created, true);
  assert.equal(match.identified, true);
  assert.equal(match.work.doi, '10.1000/waves');
  assert.equal(match.work.title, 'Waves in Elastic Media');
  assert.deepEqual(match.work.authors, ['May Stone']);
  assert.equal(match.work.fields.pages, '1--5');
  assert.equal(match.work.source.kind, 'pdf');
  assert.equal((await h.send(works)).json().total, 3);
});

test('files with one name are separate works, and one file arriving twice at once is a single work', async t => {
  const h = await fixture(t);
  const first = await h.upload(await pdf(''), {}, 'C:\\papers\\paper.PDF');
  const second = await h.upload(await pdf('', 'Another file'), {}, 'paper.pdf');
  assert.deepEqual([first, second].map(r => [r.work.title, r.created]), [['paper', true], ['paper (2)', true]]);
  assert.equal((await h.upload(await pdf('', 'Odd'), {}, '{a}\\b{.pdf')).work.title, 'b');
  const bytes = await pdf('', 'Twice'), both = await Promise.all([1, 2].map(async () => (await h.send(works + '/pdf', bytes)).json<LibraryPdfAdded>()));
  assert.equal(both[0].work.id, both[1].work.id);
  assert.deepEqual(both.map(r => r.created).sort(), [false, true]);
  assert.ok(both.every(r => r.attached));
  assert.equal((await h.send(works)).json().total, 4);
});

test('an unconfirmed heading cannot attach a PDF to a namesake, even on retry', async t => {
  const h = await fixture(t, async url => url.includes('crossref.org') ? Response.json({ message: { items: [{
    title: [title], DOI: '10.1000/waves', type: 'journal-article', author: [{ given: 'May', family: 'Stone' }],
  }] } }) : new Response('', { status: 404 }));
  const old = await h.add('@article{a,title={' + title + '},author={May Stone}}');
  await h.send(works + '/trash', { workIds: [old.id] });
  const bytes = await pdf(title + '\nAnn Fox');
  const first = await h.upload(bytes);
  assert.equal(first.created, true);
  assert.equal(first.identified, false);
  assert.notEqual(first.work.id, old.id);
  assert.equal((await h.upload(bytes)).work.id, first.work.id);
  const next = await h.upload(await pdf(title + '\nBen Doe'));
  assert.notEqual(next.work.id, first.work.id);
  assert.equal((await h.identify(first.work.id)).identified, false);
  const untouched = (await h.send(works + '/' + old.id)).json<LibraryWork>();
  assert.ok(untouched.trashedAt);
  assert.equal(untouched.pdf, null);
});

test('retry never searches for a scan by its filename, but can use a corrected title', async t => {
  const h = await fixture(t, async url => url.includes('crossref.org') ? Response.json({ message: { items: [{
    title: [title], DOI: '10.1000/waves', type: 'journal-article', author: [{ given: 'May', family: 'Stone' }],
  }] } }) : new Response('', { status: 404 }));
  const { work } = await h.upload(await pdf(''), online, 'confidential draft.pdf');
  assert.equal((await h.identify(work.id)).identified, false);
  assert.deepEqual(h.calls, []);
  h.library.works.edit(work.id, { title });
  assert.equal((await h.identify(work.id)).work.doi, '10.1000/waves');
  for (const url of h.calls) assert.doesNotMatch(url, /confidential/i);
});

test('a new publication DOI takes precedence over a local title and year match', async t => {
  const h = await fixture(t, async url => {
    if (url.includes('export.arxiv.org')) return new Response('<feed><entry><id>https://arxiv.org/abs/2201.00001v1</id>' +
      '<title>' + title + '</title><author><name>May Stone</name></author><published>2022-01-01</published></entry></feed>');
    if (url.startsWith('https://doi.org/')) return new Response('@inproceedings{x,title={' + title +
      '},author={May Stone},year=2022,booktitle={Coastal Science},doi={' + url.slice('https://doi.org/'.length) + '}}');
    return new Response('', { status: 404 });
  });
  const preprint = await h.upload(await pdf(title + '\nMay Stone\narXiv:2201.00001v1'), online);
  assert.equal(preprint.work.arxiv, '2201.00001');
  const published = (doi: string) => pdf(title + '\nMay Stone\nProceedings of Coastal Science 2022\ndoi:' + doi);
  const final = await h.upload(await published('10.1000/waves'), online);
  assert.equal(final.work.id, preprint.work.id);
  assert.equal(final.work.doi, '10.1000/waves');
  assert.equal(final.work.arxiv, '2201.00001');
  assert.equal(final.work.type, 'inproceedings');
  assert.equal(final.work.venue, 'Coastal Science');
  assert.equal(final.attached, false);
  assert.equal(final.work.pdf!.hash, preprint.work.pdf!.hash);
  const other = await h.upload(await published('10.1000/other'), online);
  assert.equal(other.created, true);
  assert.equal(other.work.doi, '10.1000/other');
});

test('pasting an arXiv ID preserves the year returned by the citation service', async t => {
  const h = await fixture(t, async () => new Response('@misc{x,title={A revised paper},year=2025,eprint={2201.00001}}'));
  const [candidate] = await h.preview('arXiv:2201.00001', true);
  assert.equal(candidate.metadata?.year, 2025);
});

for (const year of [2022, 2025]) for (const first of ['preprint', 'conference']) test(`an arXiv revision and its ${year} publication share a work, ${first} first`, async t => {
  const h = await fixture(t, async url => {
    if (url.startsWith('https://arxiv.org/bibtex/')) return new Response('@misc{x,title={' + title +
      '},author={May Stone},year=2025,eprint={2201.00001},archivePrefix={arXiv}}');
    if (url.includes('crossref.org')) return Response.json({ message: { items: [{
      title: [title], type: 'proceedings-article', author: [{ given: 'May', family: 'Stone' }],
      issued: { 'date-parts': [[year]] }, 'container-title': ['Coastal Science'],
    }] } });
    return new Response('', { status: 503 });
  });
  const preprint = await pdf(title + '\nMay Stone\narXiv:2201.00001v4');
  const proceedings = await pdf(title + '\nMay Stone\nProceedings of Coastal Science ' + year);
  const [a, b] = first === 'preprint' ? [preprint, proceedings] : [proceedings, preprint];
  const added = await h.upload(a, online), other = await h.upload(b, online);
  assert.ok(added.identified && other.identified);
  assert.equal(other.work.id, added.work.id);
  assert.equal(other.work.year, year);
  assert.equal(other.work.arxiv, '2201.00001');
  assert.equal(other.work.venue, 'Coastal Science');
  assert.equal(other.work.pdf!.hash, added.work.pdf!.hash);
});

test('a PDF of a known work fills its gaps and never takes the place of another PDF', async t => {
  const h = await fixture(t, async () => new Response(entry));
  const { id } = await h.add('@article{short,title={Waves in elastic media},doi={10.1000/waves}}');
  h.library.works.edit(id, { title: 'My waves', tags: ['Read'] });
  const { work, ...first } = await h.upload(await pdf('My waves doi:10.1000/waves'), online);
  assert.deepEqual(first, { created: false, attached: true, identified: true });
  assert.equal(work.id, id);
  assert.equal(work.title, 'My waves');
  assert.deepEqual(work.tags, ['Read']);
  const again = await h.upload(await pdf('My waves doi:10.1000/waves', 'A second scan'), online);
  assert.equal(again.attached, false);
  assert.equal(again.work.id, id);
  assert.equal(again.work.pdf!.hash, work.pdf!.hash);
  assert.equal(fs.readdirSync(path.join(h.dir, 'files')).filter(name => name.endsWith('.pdf')).length, 1);
});

for (const attached of [false, true]) test(`dropping a PDF ${attached ? 'already attached to' : 'for'} a known work fills only a missing abstract`, async t => {
  const h = await fixture(t);
  const { id } = await h.add();
  const lines = ['We measured waves at nine stations on the coast.', 'The measurements cover ten years and all seasons.',
    'Deeper water produced longer waves even in winter.', 'A new model explains the observations and predicts',
    'the length of the waves at three additional stations.'];
  const text = [title, 'May Stone', 'Abstract', ...lines, 'Introduction', 'This is the body.'].join('\n');
  const bytes = await pdf(text, 'doi:10.1000/waves');
  if (attached) {
    // A different paper attached manually is not a source for this work.
    const foreign = await pdf(text.replace(title, 'A different study'), 'doi:10.1000/other');
    assert.equal((await h.send(works + '/' + id + '/pdf', foreign, 'PUT')).statusCode, 200);
    assert.equal((await h.upload(foreign, online)).work.fields.abstract, undefined);
    const response = await h.send(works + '/' + id + '/pdf', bytes, 'PUT');
    assert.equal(response.statusCode, 200);
    assert.equal(response.json<LibraryWork>().fields.abstract, undefined);
  }
  const first = await h.upload(bytes, attached ? online : {});
  assert.equal(first.created, false);
  assert.equal(first.work.id, id);
  assert.equal(first.work.fields.abstract, lines.join(' '));
  h.library.works.edit(id, { fields: { abstract: 'My own summary.' } });
  const copy = attached ? bytes : await pdf(text, 'Copy. doi:10.1000/waves');
  const another = await h.upload(copy);
  assert.equal(another.work.fields.abstract, 'My own summary.');
  h.library.works.edit(id, { fields: { abstract: null } });
  assert.equal((await h.upload(copy)).work.fields.abstract, undefined);
  assert.deepEqual(h.calls, []);
});

test('a PDF goes where it was dropped: a collection, a tag, a paper that does not cite it yet', async t => {
  const h = await fixture(t, async () => new Response(entry));
  h.paper('p', { 'main.typ': '#bibliography("refs.bib")', 'refs.bib': '' });
  h.paper('citing', { 'main.typ': '#bibliography("refs.bib")', 'refs.bib': entry });
  const folder = h.library.works.collections.create({ name: 'Math' });
  const filed = await h.upload(await pdf('', 'Filed'), { collectionId: folder.id, tag: 'To read' });
  assert.deepEqual(filed.work.collections, [folder.id]);
  assert.deepEqual(filed.work.tags, ['To read']);
  const collected = await h.upload(await pdf('', 'Collected'), { projectId: 'p' });
  assert.deepEqual(collected.work.collectedFor, [{ id: 'p', name: 'p' }]);
  const cited = await h.upload(await pdf(title, 'doi:10.1000/waves'), { projectId: 'citing', online: '1' });
  assert.equal(cited.created, false);
  assert.deepEqual(cited.work.collectedFor, []);
  assert.deepEqual(cited.work.citedBy.map(p => p.id), ['citing']);
  // A file already here is filed again, and nothing is saved in a place that is gone.
  assert.deepEqual((await h.upload(await pdf('', 'Collected'), { collectionId: folder.id })).work.collections, [folder.id]);
  const total = (await h.send(works)).json().total;
  for (const place of ['collectionId=gone', 'projectId=gone']) {
    assert.equal((await h.send(works + '/pdf?' + place, await pdf('', place), 'POST')).statusCode, 404);
  }
  assert.equal((await h.send(works)).json().total, total);
  assert.deepEqual(fs.readdirSync(h.staging), []);
});

test('the details of a saved work are found by its identifier or its PDF, and another work with them is named', async t => {
  let answer = () => new Response(entry);
  const h = await fixture(t, async () => answer());
  const { work } = await h.upload(await pdf(title, 'doi:10.1000/waves'));
  assert.equal((await h.identify(work.id, false)).identified, false);
  assert.deepEqual(h.calls, []);
  h.library.works.edit(work.id, { tags: ['Read'] });
  const found = await h.identify(work.id);
  assert.equal(found.identified, true);
  assert.equal(found.work.id, work.id);
  assert.equal(found.work.title, 'Waves in Elastic Media');
  assert.deepEqual(found.work.authors, ['May Stone']);
  assert.equal(found.work.type, 'article');
  assert.equal(found.work.fields.pages, '1--5');
  assert.deepEqual(found.work.tags, ['Read']);
  assert.equal(found.work.pdf!.hash, work.pdf!.hash);
  const twin = await h.add('@misc{twin,title={A draft I was sent}}');
  await h.send(works + '/' + twin.id + '/pdf', await pdf(title, 'A scan, doi:10.1000/waves'), 'PUT');
  assert.equal((await h.identify(twin.id)).same, work.id);
  assert.equal((await h.send(works + '/' + twin.id)).json().title, twin.title);
  // The author adds a DOI to a bare work, which then says what it is.
  answer = () => new Response('@inproceedings{x,title={Deep Rivers},author={Brook, Ana},booktitle={Proceedings of Rivers},publisher={Test Press},year=2021,doi={10.1000/rivers}}');
  const bare = await h.upload(await pdf('', 'Bare'));
  h.library.works.edit(bare.work.id, { doi: '10.1000/rivers' });
  const named = (await h.identify(bare.work.id)).work;
  assert.equal(named.title, 'Deep Rivers');
  assert.equal(named.venue, 'Proceedings of Rivers');
  assert.equal(named.fields.publisher, 'Test Press');
  answer = () => new Response('', { status: 404 });
  const missing = await h.upload(await pdf('', 'Missing'));
  h.library.works.edit(missing.work.id, { doi: '10.1000/none' });
  assert.equal((await h.identify(missing.work.id)).problem?.kind, 'missing');
  assert.equal((await h.send(works + '/none/identify?online=1', undefined, 'POST')).statusCode, 404);
});

test('a PDF no source knows keeps its printed title, and details found later fill in that same work', async t => {
  const items: object[] = [];
  const h = await fixture(t, async url => url.includes('crossref.org') ? Response.json({ message: { items } }) : new Response('', { status: 404 }));
  const { work, identified, problem } = await h.upload(await pdf(title + '\nMay Stone'), online);
  assert.equal(identified, false);
  assert.equal(problem?.kind, 'unreachable');
  assert.equal(work.title, title);
  assert.deepEqual(work.authors, []);
  items.push({ title: ['Waves in Elastic Media'], DOI: '10.1000/waves', type: 'journal-article', 'container-title': ['Coastal Science'],
    author: [{ given: 'May', family: 'Stone' }], issued: { 'date-parts': [[2022]] }, abstract: '<jats:p>On waves.</jats:p>' });
  // A work whose own details already match the PDF is not its own answer.
  h.library.works.edit(work.id, { authors: ['May Stone'], year: 2022 });
  const found = await h.identify(work.id);
  assert.equal(found.identified, true);
  assert.equal(found.same, undefined);
  assert.equal(found.work.id, work.id);
  assert.equal(found.work.doi, '10.1000/waves');
  assert.equal(found.work.venue, 'Coastal Science');
  assert.equal(found.work.fields.abstract, 'On waves.');
});

test('an edit made while details are looked up is not written over', async t => {
  let release = () => {};
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const h = await fixture(t, async () => { await waiting; return new Response(entry); });
  const { work } = await h.upload(await pdf(title, 'doi:10.1000/waves'));
  const lookup = h.send(works + '/' + work.id + '/identify?online=1', undefined, 'POST');
  while (!h.calls.length) await new Promise(resolve => setTimeout(resolve, 5));
  h.library.works.edit(work.id, { title: 'My own title' });
  release();
  assert.equal((await lookup).statusCode, 409);
  assert.equal((await h.send(works + '/' + work.id)).json().title, 'My own title');
});

test('attach to existing works, exact PDF duplicates, shared files and replacement', async t => {
  const h = await fixture(t), work = await h.add(), data = await pdf('An unidentified upload');
  const put = async (id: string, bytes: Buffer) => {
    const r = await h.send(works + '/' + id + '/pdf', bytes, 'PUT');
    assert.equal(r.statusCode, 200, r.body);
    return r.json<LibraryWork>();
  };
  const first = (await put(work.id, data)).pdf!;
  const { work: again, ...rest } = await h.upload(data);
  assert.equal(again.id, work.id);
  assert.deepEqual(rest, { created: false, attached: true, identified: true });
  const second = (await h.upload(await pdf('Different'), {}, 'X.pdf')).work;
  assert.ok(second.pdf);
  assert.equal((await put(second.id, data)).pdf?.hash, first.hash);
  assert.notEqual((await put(work.id, await pdf('New file'))).pdf?.hash, first.hash);
  assert.deepEqual((await h.send(works + '/' + second.id + '/pdfs/' + first.hash)).rawPayload, data);
  assert.equal((await h.send(works + '/' + work.id + '/pdfs/' + first.hash)).statusCode, 404);
  assert.deepEqual(h.calls, []);
});

test('a stale attachment upload cannot replace the PDF on a merge survivor or a trashed work', async t => {
  const h = await fixture(t), { id: keep } = await h.add();
  const { id: retired } = await h.add('@article{x,title={Other work},doi={10.1000/other}}');
  const put = async (id: string, text: string) => h.send(works + '/' + id + '/pdf', await pdf(text), 'PUT');
  const chosen = (await put(keep, 'Chosen')).json<LibraryWork>().pdf!;
  assert.equal((await h.send(works + '/merge', { keep, workIds: [retired] })).statusCode, 200);
  assert.equal((await put(retired, 'Stale')).statusCode, 409);
  assert.equal(h.library.works.pdf(keep)?.hash, chosen.hash);
  await h.send(works + '/trash', { workIds: [keep] });
  assert.equal((await put(keep, 'Also stale')).statusCode, 404);
  assert.equal(h.library.works.pdf(keep)?.hash, chosen.hash);
  assert.deepEqual(fs.readdirSync(h.staging), []);
});

test('reject malformed and oversized PDFs and guard every mutation with the token', async t => {
  const h = await fixture(t);
  for (const content of ['%PDF-not a file', 'not a pdf', '']) {
    assert.equal((await h.send(works + '/pdf', Buffer.from(content), 'POST')).statusCode, 400);
  }
  const oversize = await h.send(works + '/pdf', Buffer.from('%PDF-'), 'POST', { 'content-length': String(MAX_IMPORT_PDF_BYTES + 1) });
  assert.equal(oversize.statusCode, 413, oversize.body);
  assert.deepEqual(fs.readdirSync(h.staging), []);
  for (const [method, url] of [
    ['POST', additions], ['DELETE', additions + '/id'],
    ['POST', works], ['POST', works + '/pdf'], ['POST', works + '/id/identify'], ['PUT', works + '/id/pdf'], ['POST', works + '/id/pdf/find'], ['POST', works + '/id/bibliography'],
  ] as const) assert.equal((await h.send(url, undefined, method, { 'x-papilot-token': 'wrong' })).statusCode, 403, url);
  assert.deepEqual(h.calls, []);
});

test('finding a PDF is explicit, works without a paper, and retries a previous miss', async t => {
  let available = false;
  const data = await pdf(title);
  const h = await fixture(t, async url => {
    if (!available) return new Response('', { status: 404 });
    if (url.includes('openalex.org')) return Response.json({ locations: [{ pdf_url: 'https://example.org/file.pdf' }] });
    return new Response(new Uint8Array(data));
  });
  const work = await h.add(), find = works + '/' + work.id + '/pdf/find';
  await h.send(works);
  await h.send(find + '?online=1');
  for (const query of ['', '?online=0', '?online=true']) assert.equal((await h.send(find + query, {})).json().find, 'off');
  assert.deepEqual(h.calls, []);
  const started = await h.send(find + '?online=1', {});
  assert.equal(started.json().workId, work.id);
  await h.library.idle();
  const requests = h.calls.length;
  assert.ok(requests);
  assert.equal((await h.send(find + '?online=1')).json().find, 'paywalled');
  assert.equal(h.calls.length, requests);
  available = true;
  await h.send(find + '?online=1', {});
  await h.library.idle();
  const result = (await h.send(find + '?online=1')).json();
  assert.equal(result.pdf?.source, 'open-access');
  assert.equal((await h.send(works + '/' + work.id)).json().pdf.hash, result.pdf.hash);
});

test('bibliography preview keeps TeX and edits, detects external conflicts and appends to just one file once', async t => {
  const h = await fixture(t);
  const work = await h.add(entry.replace('pages=', 'file={secret.pdf},pages='));
  const main = '\\documentclass{article}\n\\begin{document}\n\\bibliography{bib/a,bib/b}\n\\end{document}\n';
  const before = '\uFEFF% Keep me!\r\n@book{Smith:2021,title={First example},year=2021}\r\n@book{Roe:2022,title={Second example},year=2022}';
  const dir = h.paper('p', { 'main.tex': main, 'bib/a.bib': before, 'bib/b.bib': '' });
  const endpoint = works + '/' + work.id, cite = endpoint + '/bibliography';
  const preview = async () => {
    const r = await h.send(cite + '?projectId=p');
    assert.equal(r.statusCode, 200, r.body);
    return r.json<LibraryWorkTarget>();
  };
  await h.send(endpoint + '?updatedAt=' + work.updatedAt, { year: 2024, fields: { pages: null, volume: '5' } }, 'PATCH');
  const target = await preview();
  assert.deepEqual(target.files, ['bib/a.bib', 'bib/b.bib']);
  assert.equal(target.key, 'Stone:2024');
  assert.match(target.bibtex, /title = \{Waves in \{Elastic\} Media\}/);
  assert.match(target.bibtex, /volume = \{5\}/);
  assert.match(target.bibtex, /year = \{2024\}/);
  assert.doesNotMatch(target.bibtex, /pages|secret|original/);
  const a = path.join(dir, 'bib/a.bib'), b = path.join(dir, 'bib/b.bib');
  const external = '@misc{Stone:2024,title={Another work}}\n';
  fs.writeFileSync(b, external);
  const body = { projectId: 'p', file: 'bib/a.bib', key: target.key };
  const conflict = await h.send(cite, body);
  assert.equal(conflict.statusCode, 409, conflict.body);
  assert.equal(conflict.json().code, 'CITATION_KEY_TAKEN');
  assert.notEqual(conflict.json().key, body.key);
  for (const change of [{ key: '' }, { key: 'bad,key' }, { key: 'abc\n}' }, { file: '../other.bib' }, { file: 'main.tex' }, { file: 'hidden.bib' }]) {
    assert.equal((await h.send(cite, { ...body, ...change })).statusCode, 400);
  }
  assert.equal(fs.readFileSync(a, 'utf8'), before);
  const key = conflict.json().key;
  const written = await h.send(cite, { ...body, key });
  assert.equal(written.statusCode, 200, written.body);
  assert.equal(written.json().added, true);
  const refreshed = (await h.send(endpoint)).json();
  assert.deepEqual(refreshed.citedBy, [{ id: 'p', name: 'p', keys: [key] }]);
  const retry = await h.send(cite, { ...body, key: 'another', file: 'bib/b.bib' });
  assert.deepEqual(retry.json(), { workId: work.id, projectId: 'p', key, file: 'bib/a.bib', added: false });
  assert.equal(fs.readFileSync(a, 'utf8'), before + '\r\n\r\n' + target.bibtex.replace(target.key, key).trimEnd().replaceAll('\n', '\r\n'));
  assert.equal(fs.readFileSync(b, 'utf8'), external);
  assert.equal(fs.readFileSync(path.join(dir, 'main.tex'), 'utf8'), main);
  fs.appendFileSync(b, '@article{second,doi={10.1000/waves}}\n');
  assert.deepEqual((await preview()).existing, [{ key, file: 'bib/a.bib' }, { key: 'second', file: 'bib/b.bib' }]);
  fs.writeFileSync(path.join(dir, 'main.tex'), main.replace('bib/a,bib/b', 'bib/b'));
  assert.equal((await h.send(cite, body)).statusCode, 400);
  h.store.removeProject('p');
  assert.equal((await h.send(cite, body)).statusCode, 404);
});

test('Typst includes Hayagriva keys in proposals and Writer checks, and concurrent cross-file appends serialize', async t => {
  const h = await fixture(t), work = await h.add();
  const root = h.paper('p', {
    'main.typ': '#bibliography(("refs.bib", "other.bib", "sources.yml"))',
    'refs.bib': '', 'other.bib': '', 'sources.yml': 'stone2022waves:\n  type: book\n  title: Other Work\n',
  });
  const cite = works + '/' + work.id + '/bibliography';
  const target = (await h.send(cite + '?projectId=p')).json<LibraryWorkTarget>();
  assert.deepEqual(target.files, ['refs.bib', 'other.bib']);
  assert.equal(target.key, 'stone2022wavesa');
  const body = { projectId: 'p', file: 'refs.bib', key: 'stone2022waves' };
  assert.equal((await h.send(cite, body)).statusCode, 409);
  const host: ToolHost = {
    cwd: root, mode: () => 'full', fetch: async () => new Response(entry), approve: async () => true, ask: async () => [],
    papilot: async () => ({ success: false, text: 'unused' }), lastBuild: () => null, recordBuild: () => {},
    chore: () => null, enterChore: async () => false, exitChore: () => {},
  };
  const tool = writerTools(host).find(tool => tool.name === 'add_reference')!;
  const write = (key: string) => tool.execute('call', { bib_file: 'other.bib', key, doi: '10.1000/waves' } as never, undefined, undefined, undefined as never);
  await assert.rejects(write(body.key), /sources.yml already has an entry/);
  const commits = await Promise.all(target.files.map(file => h.send(cite, { ...body, key: target.key, file })));
  assert.deepEqual(commits.map(c => c.json().added).sort(), [false, true]);
  const [winner, loser] = commits[0].json().file === 'refs.bib' ? target.files : [...target.files].reverse();
  assert.equal(fs.readFileSync(path.join(root, winner), 'utf8'), target.bibtex);
  assert.equal(fs.readFileSync(path.join(root, loser), 'utf8'), '');
  await assert.rejects(write(target.key), /already has an entry/);
});

test('no writable destination for Markdown, absent bibliography or Hayagriva only', async t => {
  const h = await fixture(t);
  const work = await h.add(), cite = works + '/' + work.id + '/bibliography';
  h.paper('md', { 'main.md': 'Hello', 'refs.bib': '' });
  h.paper('none', { 'main.tex': '\\documentclass{article}\\begin{document}\\end{document}', 'refs.bib': '' });
  h.paper('yaml', { 'main.typ': '#bibliography("refs.yml")', 'refs.yml': 'a:\n  type: article\n  title: Book\n' });
  for (const projectId of ['md', 'none', 'yaml']) {
    const proposal = await h.send(cite + '?projectId=' + projectId);
    assert.deepEqual(proposal.json().files, [], proposal.body);
    const denied = await h.send(cite, { projectId, file: 'refs.bib', key: 'test' });
    assert.equal(denied.statusCode, 400);
    assert.match(denied.json().error, /no writable .bib/);
  }
});

test('a changed path through a junction and a failed publish leave bibliographies untouched', async t => {
  const h = await fixture(t), work = await h.add(), cite = works + '/' + work.id + '/bibliography';
  const paper = h.paper('p', { 'main.tex': '\\documentclass{article}\\begin{document}\\bibliography{bib/refs}\\end{document}', 'bib/refs.bib': '% keep\n' });
  const file = path.join(paper, 'bib', 'refs.bib');
  const body = { file: 'bib/refs.bib', key: 'test', projectId: 'p' };
  assert.equal((await h.send(cite + '?projectId=p')).statusCode, 200);
  const write = fs.writeSync;
  const stub = t.mock.method(fs, 'writeSync', (fd: number, data: Buffer, ...args: unknown[]) => {
    if (Buffer.isBuffer(data) && data.includes('@article{test,')) throw new Error('disk full');
    return Reflect.apply(write, fs, [fd, data, ...args]);
  });
  const failed = await h.send(cite, body);
  stub.mock.restore();
  assert.equal(failed.statusCode, 400, failed.body);
  assert.equal(fs.readFileSync(file, 'utf8'), '% keep\n');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['refs.bib']);
  fs.renameSync(path.dirname(file), path.join(h.root, 'outside'));
  fs.symlinkSync(path.join(h.root, 'outside'), path.dirname(file), 'junction');
  assert.deepEqual((await h.send(cite + '?projectId=p')).json().files, []);
  assert.equal((await h.send(cite, body)).statusCode, 400);
  assert.equal(fs.readFileSync(file, 'utf8'), '% keep\n');
});

test('a short edited title keeps its identity through a UTF-16 bibliography and invalid field contents cannot add entries', async t => {
  const h = await fixture(t), work = await h.add('@misc{x,title={X}}');
  const before = '\uFEFF% café\r\n';
  const root = h.paper('p', { 'main.typ': '#bibliography("refs.bib")', 'refs.bib': Buffer.from(before, 'utf16le') });
  const file = path.join(root, 'refs.bib'), endpoint = works + '/' + work.id;
  const body = { projectId: 'p', key: 'short', file: 'refs.bib' };
  const invalid = await h.send(endpoint + '?updatedAt=' + work.updatedAt, { title: 'X}} @misc{another, title={Y' }, 'PATCH');
  assert.equal((await h.send(endpoint + '/bibliography', body)).statusCode, 400);
  assert.equal(fs.readFileSync(file, 'utf16le'), before);
  await h.send(endpoint + '?updatedAt=' + invalid.json().updatedAt, { title: 'Y' }, 'PATCH');
  const response = await h.send(endpoint + '/bibliography', body);
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(fs.readFileSync(file, 'utf16le'), before + '\r\n@misc{short,\r\n  title = {Y}\r\n}\r\n');
  assert.deepEqual((await h.send(endpoint)).json().citedBy, [{ id: 'p', name: 'p', keys: ['short'] }]);
});

test('replacement keeps the author file and records its previous work, even without notes', async t => {
  const h = await fixture(t), work = await h.add(), url = works + '/' + work.id + '/pdf';
  const first = await pdf('My scan');
  const hash = (await h.send(url, first, 'PUT')).json().pdf.hash;
  assert.equal((await h.send(url, await pdf('Replacement scan'), 'PUT')).statusCode, 200);
  assert.ok(h.library.file(hash));
  assert.deepEqual(fs.readFileSync(h.library.file(hash)!), first);
  const db = new DatabaseSync(path.join(h.dir, 'library.sqlite'), { readOnly: true });
  try {
    assert.ok(db.prepare('SELECT 1 FROM previous_pdfs WHERE hash=? AND workId=?').get(hash, work.id));
  } finally { db.close(); }
});

for (const unlink of [false, true]) test((unlink ? 'unlink and replacement' : 'replacement') + ' keeps a downloaded PDF referenced by a note', async t => {
  const data = await pdf(title);
  const h = await fixture(t, async url => url.includes('openalex.org')
    ? Response.json({ locations: [{ pdf_url: 'https://example.org/file.pdf' }] }) : new Response(new Uint8Array(data)));
  const work = await h.add(), url = works + '/' + work.id + '/pdf';
  await h.send(url + '/find?online=1', {});
  await h.library.idle();
  const original = h.library.works.pdf(work.id)!;
  assert.equal(original.source, 'open-access');
  await h.library.notes.add(work.id, randomUUID(), {
    pdfHash: original.hash, kind: 'note', page: 0, rect: [0.1, 0.1, 0.2, 0.2], comment: 'Read again', quote: title,
  });
  if (unlink) {
    h.library.remove({ id: 'refs.bib#a', key: 'a', type: work.type, fields: work.fields });
    assert.equal(h.library.works.pdf(work.id), null);
  }
  assert.equal((await h.send(url, await pdf('Updated'), 'PUT')).statusCode, 200);
  assert.ok(h.library.file(original.hash));
  assert.deepEqual(fs.readFileSync(h.library.file(original.hash)!), data);
});

test('a new DOI owner requires a refreshed preview before the work is saved', async t => {
  const h = await fixture(t), original = await h.add();
  const [candidate] = await h.preview('10.1000/waves');
  assert.equal(candidate.existing?.workId, original.id);
  const correction = await h.send(works + '/' + original.id + '?updatedAt=' + original.updatedAt, { doi: '10.1000/corrected' }, 'PATCH');
  assert.equal(correction.statusCode, 200);
  const next = await h.add('@article{next,title={Another publication},doi={10.1000/waves}}');
  const result = await h.send(works, { candidateId: candidate.id, tags: ['later'] });
  assert.equal(result.statusCode, 409, result.body);
  assert.equal(result.json().code, 'CANDIDATE_CHANGED');
  const refreshed = result.json().candidate;
  assert.equal(refreshed.existing.workId, next.id);
  assert.notEqual(refreshed.id, candidate.id);
  assert.equal((await h.send(works, { candidateId: candidate.id })).statusCode, 404);
  assert.deepEqual((await h.send(works + '/' + original.id)).json().tags, []);
  assert.equal((await h.save(refreshed.id)).work.id, next.id);
  h.expire();
  assert.equal((await h.send(works, { candidateId: refreshed.id })).statusCode, 404);
});

for (const fault of ['collected', 'links']) test('a failed insert into ' + fault + ' rolls back work, tags and PDF together, and the file can be dropped again', async t => {
  const h = await fixture(t), bytes = await pdf(title);
  h.paper('p', { 'main.typ': '= Paper' });
  const db = new DatabaseSync(path.join(h.dir, 'library.sqlite')), place = { tag: 'confirmed', projectId: 'p' };
  try {
    db.exec("CREATE TRIGGER fault BEFORE INSERT ON " + fault + " BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    const failure = await h.send(works + '/pdf?' + new URLSearchParams(place), bytes);
    assert.notEqual(failure.statusCode, 200);
    for (const table of ['works', 'work_identities', 'collected', 'links', 'pdfs']) {
      assert.equal(db.prepare('SELECT count(*) AS n FROM ' + table).get()!.n, 0, table);
    }
    assert.deepEqual(fs.readdirSync(h.staging), []);
    assert.deepEqual(fs.readdirSync(path.join(h.dir, 'files')), []);
    db.exec('DROP TRIGGER fault');
    const saved = await h.upload(bytes, place);
    assert.deepEqual(saved.work.tags, ['confirmed']);
    assert.deepEqual(saved.work.collectedFor, [{ id: 'p', name: 'p' }]);
    assert.deepEqual(fs.readFileSync(h.library.file(saved.work.pdf!.hash)!), bytes);
  } finally { db.close(); }
});

test('a completed save retried after a lost response leaves later edits and collection changes alone', async t => {
  const h = await fixture(t);
  h.paper('p', { 'main.typ': '= Paper' });
  const [candidate] = await h.preview(entry);
  const extra = { tags: ['confirmed'], projectId: 'p' };
  const { work } = await h.save(candidate.id, extra);
  const url = works + '/' + work.id;
  assert.equal((await h.send(url + '?updatedAt=' + work.updatedAt, { tags: ['later'] }, 'PATCH')).statusCode, 200);
  assert.equal((await h.send(url + '/collected/p', undefined, 'DELETE')).statusCode, 200);
  const retry = await h.save(candidate.id, extra);
  assert.deepEqual(retry.work.tags, ['later']);
  assert.deepEqual(retry.work.collectedFor, []);
  assert.equal(retry.created, false);
  h.store.removeProject('p');
  assert.equal((await h.save(candidate.id, extra)).work.id, work.id);
});

test('reject a bibliography export that parses as another work', async t => {
  const h = await fixture(t), work = await h.add(), other = await h.add('@misc{other,title={Another one}}');
  const root = h.paper('p', { 'main.typ': '#bibliography("refs.bib")', 'refs.bib': '% Existing\n' });
  const match = h.library.works.match.bind(h.library.works);
  t.mock.method(h.library.works, 'match', (input: Parameters<typeof match>[0]) => input.key === 'proposed' ? other.id : match(input));
  const r = await h.send(works + '/' + work.id + '/bibliography', { projectId: 'p', file: 'refs.bib', key: 'proposed' });
  assert.equal(r.statusCode, 409, r.body);
  assert.match(r.json().error, /match|different work/i);
  assert.equal(fs.readFileSync(path.join(root, 'refs.bib'), 'utf8'), '% Existing\n');
});

test('bibliography errors log filesystem details and expose only paper-relative paths', async t => {
  const h = await fixture(t), work = await h.add(), url = works + '/' + work.id + '/bibliography';
  const root = h.paper('p', { 'main.typ': '#bibliography("sub/refs.bib")', 'sub/refs.bib': '% initially\n' });
  const log = t.mock.method(console, 'error', () => {});
  const file = path.join(root, 'sub', 'refs.bib');
  const deny = () => { throw Object.assign(new Error('EACCES: permission denied, open ' + file), { code: 'EACCES', path: file, syscall: 'open' }); };
  const open = fs.openSync;
  const a = t.mock.method(fs, 'openSync', (path: string, flags: number | string, mode: number) => {
    if (path === file && (typeof flags === 'number' ? flags & fs.constants.O_APPEND : flags.includes('a'))) return deny();
    return open(path, flags, mode);
  });
  const body = { projectId: 'p', file: 'sub/refs.bib', key: 'proposed' };
  const r = await h.send(url, body);
  a.mock.restore();
  assert.equal(r.statusCode, 400, r.body);
  assert.ok(!r.json().error.includes(root), r.body);
  assert.match(r.json().error, /sub\/refs.bib/);
  assert.ok(log.mock.calls.some(c => c.arguments.some(arg => String(arg).includes(file))));
});

test('a missing paper folder never discloses the absolute path', async t => {
  const h = await fixture(t), work = await h.add(), url = works + '/' + work.id + '/bibliography';
  const root = h.paper('p', { 'main.typ': '#bibliography("refs.bib")', 'refs.bib': '' });
  const body = { projectId: 'p', file: 'refs.bib', key: 'proposed' };
  const log = t.mock.method(console, 'error', () => {});
  fs.renameSync(root, path.join(h.root, 'moved'));
  for (const response of [await h.send(url + '?projectId=p'), await h.send(url, body)]) {
    assert.equal(response.statusCode, 400, response.body);
    assert.ok(!response.json().error.includes(root), response.body);
    assert.match(response.json().error, /paper/i);
  }
  assert.ok(log.mock.calls.some(c => c.arguments.some(arg => String(arg).includes(root))));
});
