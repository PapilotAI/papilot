import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { degrees, PDFDict, PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { Library, type Fetch } from '../src/server/library.ts';
import { identifyPdf, lookupTitle, pdfMetadata } from '../src/server/library-identify.ts';
import { ReviewSnapshots } from '../src/server/review-snapshot.ts';

const title = 'Waves in Elastic Media', doi = '10.1000/waves';
const paper = {
  title: [title], DOI: doi, type: 'proceedings-article', 'container-title': ['Coastal Science'],
  author: [{ given: 'May', family: 'Stone' }, { given: 'Laure', family: 'Dumont' }],
  issued: { 'date-parts': [[2022]] }, publisher: 'Press', page: '10-12', issue: '2', volume: '7',
  abstract: '<jats:p>One <jats:italic>result</jats:italic>.</jats:p><jats:p>A &amp; B.</jats:p>',
};
const empty = (url: string) => url.includes('openalex.org') ? Response.json({ results: [] })
  : url.includes('crossref.org') ? Response.json({ message: { items: [] } })
  : url.includes('arxiv.org') ? new Response('<feed/>') : new Response('');
const crossref = (...items: object[]): Fetch => async url =>
  url.includes('crossref.org') ? Response.json({ message: { items } }) : empty(url);

type Row = [string, number, number, number?];
const page: Row[] = [[title, 22, 720], ['May Stone and Laure Dumont', 13, 665], ['Abstract', 15, 600],
  ['Private body text about other papers by Fox.', 12, 560]];

async function pdf(pages: Row[][], subject = '', cjk = '') {
  const doc = await PDFDocument.create();
  doc.setTitle('Microsoft Word - private-draft.doc');
  doc.setSubject(subject);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const rows of pages) {
    const p = doc.addPage([612, 792]);
    for (const [text, size, y, rotation = 0] of rows) p.drawText(text, { font, x: rotation ? 20 : 60, y, size, rotate: degrees(rotation) });
  }
  if (cjk) {
    // A tiny ToUnicode map keeps the text layer independent of system fonts.
    await doc.flush();
    const pairs = Array.from(cjk, (c, i) => '<' + (65 + i).toString(16) + '> <' + c.charCodeAt(0).toString(16) + '>');
    const map = doc.context.stream('begincmap\n1 begincodespacerange\n<00> <ff>\nendcodespacerange\n' +
      pairs.length + ' beginbfchar\n' + pairs.join('\n') + '\nendbfchar\nendcmap');
    doc.context.lookup(font.ref, PDFDict).set(PDFName.of('ToUnicode'), doc.context.register(map));
  }
  return doc.save();
}

function fixture(t: TestContext, fetcher: Fetch = async url => empty(url)) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-identify-'));
  const snapshots = new ReviewSnapshots(), calls: string[] = [], waits: number[] = [];
  const library = new Library(root, { snapshots, findZotero: () => null, now: () => 100_000, sleep: async ms => { waits.push(ms); },
    lookup: async () => [{ address: '8.8.8.8' }],
    fetch: async (url, init) => { calls.push(url); return fetcher(url, init); },
  });
  t.after(async () => {
    library.stop();
    await snapshots.stop();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const file = path.join(root, 'confidential.pdf');
  const identify = async (pages: Row[][], online = true, subject = '', correction?: string, cjk?: string) => {
    fs.writeFileSync(file, await pdf(pages, subject, cjk));
    return identifyPdf(library, file, await pdfMetadata(file), online, { title: correction });
  };
  return { library, identify, calls, waits, file };
}

test('a heading and byline find a full proceedings entry without sending the file, metadata or body', async t => {
  const h = fixture(t, crossref(paper));
  const answer = await h.identify([[['Journal of Maritime Research', 28, 755], ['Waves in Elas-', 22, 690],
    ['tic Media*', 22, 664], ...page.slice(1)]], true, 'Private notes');
  assert.equal(answer.status, 'new');
  assert.equal(answer.printed, title);
  assert.equal(answer.metadata?.type, 'inproceedings');
  assert.deepEqual(answer.metadata?.authors, ['May Stone', 'Laure Dumont']);
  assert.deepEqual(answer.metadata?.fields, {
    title, author: 'Stone, May and Dumont, Laure', year: '2022', doi, url: 'https://doi.org/' + doi, booktitle: 'Coastal Science',
    publisher: 'Press', volume: '7', number: '2', pages: '10-12', abstract: 'One result. A & B.',
  });
  for (const url of h.calls) assert.doesNotMatch(decodeURIComponent(url), /confidential|private|draft|other papers|maritime/i);
});

test('a cited DOI, a namesake and a review do not identify the paper', async t => {
  const h = fixture(t, async (url, init) => {
    if (url.startsWith('https://doi.org/')) return new Response('@article{x,title={Other Work},doi={10.1000/other}}');
    return crossref({ ...paper, author: [{ family: 'Fox' }] }, { ...paper, type: 'book-review' },
      { ...paper, title: ['Review of ' + title] })(url, init);
  });
  const result = await h.identify([[...page, ['Other Work doi:10.1000/other', 10, 60]], [['Other Work', 22, 700]]]);
  assert.equal(result.status, 'unidentified');
  assert.equal(result.printed, title);
  assert.equal(result.problem, undefined);
  for (const name of ['Review of ', 'Erratum: ', 'Supplementary material for ']) {
    assert.equal((await h.identify([[[name + title, 19, 700], ...page.slice(1)]], true, doi)).status, 'unidentified');
  }
});

test('a printed DOI resolves competing editions when the DOI resolver is unavailable', async t => {
  const h = fixture(t, async (url, init) => url.startsWith('https://doi.org/') ? new Response('', { status: 429 })
    : crossref({ ...paper, DOI: '10.1000/reprint' }, paper)(url, init));
  const answer = await h.identify([page], true, doi);
  assert.equal(answer.metadata?.doi, doi);
});

test('a publication notice rules out a later reprint even if it is the only search result', async t => {
  const h = fixture(t, crossref({ ...paper, type: 'journal-article', issued: { 'date-parts': [[2025]] } }));
  const result = await h.identify([[...page, ['To appear in Coastal Science 2022', 11, 55]]]);
  assert.equal(result.printed, title);
  assert.equal(result.status, 'unidentified');
});

test('recognition follows cover sheets and never extracts the rest of the book', async t => {
  const h = fixture(t, crossref(paper));
  const preview = h.library.previewText.bind(h.library);
  const pages: number[] = [];
  t.mock.method(h.library, 'previewText', async (...args: Parameters<typeof preview>) => {
    const snapshot = await preview(...args);
    pages.push(...snapshot.lines.map(l => l.page));
    return snapshot;
  });
  const answer = await h.identify([[['JSTOR', 24, 700]], [['HAL Id: hal-1234', 18, 700]], page, [['Other Work', 23, 705]]]);
  assert.equal(answer.metadata?.doi, doi);
  assert.equal(answer.printed, title);
  assert.deepEqual([...new Set(pages)], [0, 1, 2]);
  assert.equal((await preview(h.file)).lines.at(-1)?.page, 3);
  pages.length = 0;
  await h.identify([page, page], false);
  assert.deepEqual([...new Set(pages)], [0]);
});

test('only a document title present on the page can supply a smaller subtitle', async t => {
  const h = fixture(t);
  const doc = await PDFDocument.load(await pdf([[['Waves in Elastic Media:', 24, 720],
    ['A Coastal Survey', 14, 685], ['May Stone', 13, 635]]]));
  doc.setTitle('A private and unrelated file name');
  const full = title + ': A Coastal Survey';
  const xmp = doc.context.flateStream('<dc:title><rdf:Alt><rdf:li>' + full + '</rdf:li></rdf:Alt></dc:title>');
  doc.catalog.set(PDFName.of('Metadata'), doc.context.register(xmp));
  fs.writeFileSync(h.file, await doc.save());
  const result = await identifyPdf(h.library, h.file, await pdfMetadata(h.file), true);
  assert.equal(result.printed, full);
  for (const url of h.calls) assert.doesNotMatch(decodeURIComponent(url), /private|unrelated/i);
});

test('a smaller subtitle can wrap onto further lines at its own size', async t => {
  const h = fixture(t);
  const result = await h.identify([[['Ocean Motion:', 24, 725], ['Models of Deep Water', 18, 700],
    ['and Shallow Water', 18, 677], ['May Stone', 12, 630]]], false);
  assert.equal(result.printed, 'Ocean Motion: Models of Deep Water and Shallow Water');
});

test('a CJK title and byline work without spaces between words', async t => {
  const chinese = '深度学习方法研究';
  const h = fixture(t, crossref({ ...paper, title: [chinese], author: [{ family: '王', given: '明' }] }));
  const result = await h.identify([[['ABCD', 22, 700], ['EFGH', 22, 675], ['IJ', 14, 610]]],
    true, '', undefined, chinese + '王明');
  assert.equal(result.printed, chinese);
  assert.equal(result.metadata?.title, chinese);
});

test('offline matching requires a printed title and either an identifier or a byline', async t => {
  const h = fixture(t);
  h.library.works.ingest([{ key: 'k', id: 'k', type: 'article', fields: { title, author: 'Stone, May', doi, year: '2022' } }]);
  assert.equal((await h.identify([[page[0]]], false, doi)).status, 'existing');
  assert.equal((await h.identify([page], false)).status, 'existing');
  assert.equal((await h.identify([[[title, 22, 700], ['Ann Fox', 14, 650]]], false)).status, 'unidentified');
  // A longer sentence in smaller type is not the title.
  const short = await h.identify([[['Deep Sets', 22, 735], ['May Stone', 13, 700], ['Sampling reduced uncertainty in winter counts.', 16, 550]]], false);
  assert.equal(short.printed, 'Deep Sets');
  const unknown = await h.identify([[['An Unpublished Paper*', 23, 700]]], false);
  assert.equal(unknown.printed, 'An Unpublished Paper');
  assert.equal(unknown.status, 'unidentified');
  const rubbish = await h.identify([[['Journal of Coastal Science', 24, 745], ['Untitled', 22, 700],
    ['Page 1 of 6', 10, 40], ['arXiv:1501.00123v1', 20, 100, 90]]], false);
  assert.equal(rubbish.printed, undefined);
  assert.deepEqual(h.calls, []);
});

test('DBLP BibTeX supplies protected capitals, pages and publisher without a DOI', async t => {
  const h = fixture(t, async url => {
    if (url.includes('crossref.org')) throw Error('unavailable');
    if (!url.includes('dblp.org')) return empty(url);
    return new Response('@inproceedings{DBLP:conf/example/S22, title={Waves in {Elastic} Media},author={May Stone},doi={10.5555/12.34},url={https://doi.org/10.5555/12.34},' +
      'year={2022},pages={10--20},publisher={Press},booktitle={Proceedings},timestamp={today},biburl={x},bibsource={y}}');
  });
  const answer = await h.identify([page]);
  assert.equal(answer.status, 'new');
  assert.deepEqual(answer.metadata?.fields, { title: 'Waves in {Elastic} Media', author: 'May Stone',
    year: '2022', pages: '10--20', publisher: 'Press', booktitle: 'Proceedings' });
});

test('OpenAlex recovers the abstract and journal fields while another source stalls', async t => {
  let aborted = false;
  const h = fixture(t, async (url, init) => {
    if (url.includes('crossref.org')) return new Promise((_, reject) => {
      init?.signal?.addEventListener('abort', () => { aborted = true; reject(Error('cancelled')); });
    });
    if (!url.includes('openalex.org')) return empty(url);
    return Response.json({ results: [{ title, doi: 'https://doi.org/' + doi, publication_year: 2022, type: 'article',
      authorships: [{ author: { display_name: 'May Stone' } }], primary_location: { source: { display_name: 'Nature' } },
      biblio: { volume: '9', issue: '3', first_page: '17', last_page: '20' }, abstract_inverted_index: { waves: [1, 3], Two: [0], and: [2] } }] });
  });
  const result = await h.identify([page]);
  assert.equal(result.metadata?.venue, 'Nature');
  assert.equal(result.metadata?.fields.abstract, 'Two waves and waves');
  assert.equal(result.metadata?.fields.pages, '17--20');
  assert.equal(result.metadata?.doi, doi);
  assert.ok(aborted);
});

test('arXiv stamp selects the preprint, otherwise prefer the published record', async t => {
  const h = fixture(t, async (url, init) => {
    if (url.includes('export.arxiv.org')) return new Response('<feed><entry><id>https://arxiv.org/abs/2201.00001v3</id>' +
      '<title>' + title + '</title><author><name>May Stone</name></author><published>2022-01-01</published>' +
      '<summary>One &amp; two.</summary></entry></feed>');
    return crossref(paper)(url, init);
  });
  const stamped = await h.identify([[...page, ['arXiv:2201.00001v3 [cs.AI]', 22, 120, 90]]], true, doi);
  assert.equal(stamped.metadata?.arxiv, '2201.00001');
  assert.equal(stamped.metadata?.fields.abstract, 'One & two.');
  assert.equal(stamped.printed, title);
  assert.equal((await h.identify([page])).metadata?.doi, doi);
});

test('a saved work whose year the PDF does not print is found when no source knows it', async t => {
  const h = fixture(t);
  h.library.works.ingest([{ key: 'k', id: 'k', type: 'article', fields: { title, author: 'Stone, May', year: '2022' } }]);
  assert.equal((await h.identify([page])).status, 'existing');
  assert.equal((await h.identify([[[title, 22, 700], ['Ann Fox', 14, 650]]])).status, 'unidentified');
});

test('a record without an abstract takes the one of its preprint, not of a namesake', async t => {
  let author = 'May Stone';
  const h = fixture(t, async url => {
    if (url.startsWith('https://doi.org/')) return new Response('@article{x,title={' + title + '},author={Stone, May},year={2022},doi={' + doi + '}}');
    if (url.includes('export.arxiv.org')) return new Response('<feed><entry><id>https://arxiv.org/abs/2201.00001v3</id><title>' + title + '</title>' +
      '<author><name>' + author + '</name></author><published>2021-01-01</published><summary>One result.</summary></entry></feed>');
    return empty(url);
  });
  const found = await h.identify([page], true, 'doi:' + doi);
  assert.equal(found.metadata?.doi, doi);
  assert.equal(found.metadata?.arxiv, null);
  assert.equal(found.metadata?.fields.abstract, 'One result.');
  author = 'Ann Fox';
  assert.equal((await h.identify([page], true, 'doi:' + doi)).metadata?.fields.abstract, undefined);
});

test('the abstract is read from the page when no record has it, if its start and end are clear', async t => {
  const h = fixture(t, crossref({ ...paper, abstract: undefined }));
  const abstract: Row[] = [['Abstract', 14, 600], ['We measured waves in elastic media at nine long-', 11, 575],
    ['running stations over ten years, {in all seasons. Their', 11, 561], ['length grew with the depth of the water and fell with the stif-', 11, 547],
    ['fness of the shore. A new model explains both. It holds for', 11, 533], ['every station, and for the data that others have published.', 11, 519]];
  const read = 'We measured waves in elastic media at nine longrunning stations over ten years, in all seasons. Their length grew with '
    + 'the depth of the water and fell with the stiffness of the shore. A new model explains both. It holds for every station, and for the data that others have published.';
  const found = await h.identify([[...page.slice(0, 2), ...abstract, ['1 Introduction', 14, 495], ['Waves are everywhere.', 11, 470]]]);
  assert.equal(found.metadata?.doi, doi);
  assert.equal(found.metadata?.fields.abstract, read);
  // The same word in the middle of a line has its hyphen.
  assert.equal((await h.identify([[...page.slice(0, 2), ...abstract, ['1 Introduction', 14, 495], ['The long-running stations.', 11, 470]]])).abstract,
    read.replace('longrunning', 'long-running'));
  // The page does not have the end of it.
  assert.equal((await h.identify([[...page.slice(0, 2), ...abstract.slice(0, 5)]])).abstract, undefined);
});

test('a structured abstract without an Abstract heading needs labelled findings, a conclusion and a clear end', async t => {
  const h = fixture(t, crossref({ ...paper, abstract: undefined }));
  const summary: Row[] = [
    ['Background. Fox studied waves near an elastic shore.', 11, 600],
    ['We compared observations from nine stations', 11, 586],
    ['over ten years. Principal Findings. The waves grew longer', 11, 572],
    ['in deeper water at all stations. Significance. A simple model', 11, 558],
    ['explains these observations throughout the year.', 11, 544],
  ];
  const citation: Row = ['Citation: Stone and Dumont (2022)', 10, 525];
  const first = [...page.slice(0, 2), ...summary];
  const found = await h.identify([[...first, citation, ['Introduction', 14, 485]]]);
  assert.equal(found.metadata?.fields.abstract, summary.map(row => row[0]).join(' '));
  for (const url of h.calls) assert.doesNotMatch(decodeURIComponent(url), /shore|observations|significance/i);
  // An author cited in the abstract is not part of the byline.
  const namesake = fixture(t, crossref({ ...paper, author: [{ family: 'Fox' }] }));
  assert.equal((await namesake.identify([[...first, citation]])).status, 'unidentified');
  const separate: Row[] = [...page.slice(0, 2), ['Background.', 11, 614], ['Fox studied waves near an elastic shore.', 11, 600], ...summary.slice(1), citation];
  const split = await namesake.identify([separate]);
  assert.equal(split.status, 'unidentified');
  assert.equal(split.abstract, found.metadata?.fields.abstract);
  assert.equal((await namesake.identify([first])).status, 'unidentified');
  const noTitle = fixture(t);
  assert.equal((await noTitle.identify([[...summary, citation]])).printed, undefined);
  assert.deepEqual(noTitle.calls, []);
  // A partial block in the same type size as the byline must not produce
  // additional title candidates for online searches.
  const small = fixture(t);
  const body = summary.map(([s, , y]): Row => [s, 12, y]);
  await small.identify([[[title, 14, 720], ['May Stone', 12, 665], ...body]]);
  assert.ok(small.calls.length);
  for (const url of small.calls) assert.doesNotMatch(decodeURIComponent(url), /shore|observations|stations|significance/i);
  const numbered: Row[] = [['1 Introduction and Motivation', 14, 515], ['The rest of the paper.', 11, 495]];
  assert.equal((await h.identify([[...first, ...numbered]], false)).abstract, found.abstract);
  assert.equal((await h.identify([[...page.slice(0, 2), ['Abstract', 14, 622], ...summary, ...numbered]], false)).abstract, found.abstract);
  // A background section, or a partial block at the foot of the page, is not an abstract.
  assert.equal((await h.identify([[...page.slice(0, 2), ['Introduction', 14, 635], ...summary, citation]], false)).abstract, undefined);
  assert.equal((await h.identify([[...first]], false)).abstract, undefined);
  assert.equal((await h.identify([[...first, ['Introduction of a second model, however,', 11, 530]]], false)).abstract, undefined);
  for (const label of ['Significance.', 'Principal Findings.']) {
    const incomplete = first.map(([s, ...rest]): Row => [s.replace(label, ''), ...rest]);
    assert.equal((await h.identify([[...incomplete, citation]], false)).abstract, undefined);
  }
});

test('a title can begin with the name of an abstract section', async t => {
  const h = fixture(t), named = 'Purpose: The Key to Employee Engagement';
  h.library.works.ingest([{ key: 'k', id: 'k', type: 'article', fields: { title: named, author: 'Stone, May', doi } }]);
  const result = await h.identify([[[named, 22, 720], ...page.slice(1)]], false, doi);
  assert.equal(result.printed, named);
  assert.equal(result.status, 'existing');
  const compact = await h.identify([[[named, 20, 720], ['May Stone', 13, 690], ['Abstract', 13, 665],
    ['Background. We recorded the time of each visit.', 11, 645], ['We sampled each site throughout the year.', 11, 631],
    ['Results. We found a strong seasonal effect in all sites.', 11, 617], ['Conclusion. Summer visits provided the best estimate', 11, 603],
    ['of engagement for the year as a whole.', 11, 589], ['Keywords: visits, engagement', 10, 566]]], false, doi);
  assert.equal(compact.status, 'existing');
  assert.ok(compact.abstract?.startsWith('Background.'));
});

test('failed sources leave a retryable miss, empty results leave a plain miss', async t => {
  const down = fixture(t, async () => { throw Error('offline'); });
  const failed = await down.identify([page]);
  assert.equal(failed.problem?.kind, 'unreachable');
  assert.equal(failed.printed, title);
  const empty = fixture(t);
  const missed = await empty.identify([page], true, '', 'Corrected Title');
  assert.equal(missed.status, 'unidentified');
  assert.equal(missed.problem, undefined);
  assert.equal(missed.printed, title);
  assert.equal(new URL(empty.calls.find(url => url.includes('dblp.org'))!).searchParams.get('q'), 'Corrected Title');
});

test('simultaneous searches share the per-host request intervals', async t => {
  const { library, waits } = fixture(t);
  await Promise.all(['One', 'Two', 'Three'].map(word => lookupTitle(library, { title: word + ' Study' })));
  for (const delay of [250, 1000, 3000]) assert.equal(waits.filter(ms => ms === delay).length, 2);
  assert.ok(waits.includes(200) && waits.includes(400));
});

test('manual title searches reject ambiguous, conflicting or weak details and resolve local identifiers', async t => {
  const other = { ...paper, DOI: '10.1000/other', author: [{ family: 'Fox' }] };
  const { library } = fixture(t, crossref(paper, other));
  assert.equal((await lookupTitle(library, { title })).status, 'unidentified');
  assert.equal((await lookupTitle(library, { title, authors: ['May Stone'] })).metadata?.doi, doi);
  assert.equal((await lookupTitle(library, { title, authors: ['May Stone'], year: 2019 })).status, 'unidentified');
  assert.equal((await lookupTitle(library, { title, authors: ['James Brown'] })).status, 'unidentified');
  assert.equal((await lookupTitle(library, { title, authors: ['Mary Stone'] })).status, 'unidentified');
  assert.equal((await lookupTitle(library, { title: 'Waves in Deep Seas', authors: ['May Stone'] })).status, 'unidentified');
  library.works.ingest([{ id: 'k', key: 'k', type: 'article', fields: { title, author: 'May Stone', doi } }]);
  assert.equal((await lookupTitle(library, { title, authors: ['May Stone'], year: 2022 })).status, 'existing');
});
