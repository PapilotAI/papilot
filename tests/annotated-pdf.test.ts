import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { degrees, PDFArray, PDFDict, PDFDocument, PDFName } from 'pdf-lib';
import { PdfDocument } from '../engine/src/render/pdf.ts';
import { annotatePdf, type ExportNote } from '../src/server/annotated-pdf.ts';

const input = fs.readFileSync('examples/papilot-paper/preview/main.pdf');
type Rect = [number, number, number, number];

// The rectangles of a phrase on a page, as fractions of the page, the way the
// PDF view stores a text note.
function mark(page: number, phrase: string): Rect[] {
  const loaded = original.page(page), [hit] = loaded.search(phrase);
  assert.ok(hit, phrase);
  const [a, b, c, d] = hit;
  return [[a / loaded.width, b / loaded.height, c / loaded.width, d / loaded.height]];
}
const note = (page: number, phrase: string, comment: string, extra: Partial<ExportNote> = {}): ExportNote => {
  const rects = mark(page, phrase);
  return { page, rect: rects[0], rects, comment, ...extra };
};
const original = new PdfDocument(input);
test.after(() => original.close());
const text = (document: PdfDocument, page: number) => document.page(page).text().replace(/\s+/g, ' ');
function links(document: PDFDocument, page: number) {
  return (document.getPage(page).node.Annots()?.asArray() || []).map(ref => document.context.lookup(ref, PDFDict))
    .filter(item => item.get(PDFName.of('Subtype')) === PDFName.of('Link'));
}
function targets(document: PDFDocument, page: number) {
  return links(document, page).flatMap(link => {
    const action = link.lookup(PDFName.of('A'), PDFDict), dest = action.lookup(PDFName.of('D'));
    if (!(dest instanceof PDFArray)) return [];
    assert.equal(action.get(PDFName.of('S')), PDFName.of('GoTo'));
    assert.equal(dest.get(1), PDFName.of('XYZ'));
    const target = document.getPages().findIndex(page => page.ref === dest.get(0));
    assert.ok(target >= 0);
    return [target];
  });
}

test('the notes are drawn beside the paper, which keeps its pages, text, links and bookmarks', async t => {
  const bytes = await annotatePdf(input, [
    note(3, 'Papilot organises the loop around three commitments.', 'Name the sections that implement each commitment.', { group: 'green', author: 'Ada' }),
    note(3, 'Three commitments', '这里可以更具体一点：三个承诺分别对应哪一部分实现？'),
    note(3, 'unreviewed text cannot leak into the paper.', '', { group: 'yellow' }),
    { page: 0, rect: [0.15, 0.36, 0.85, 0.55], comment: 'Trim the abstract. Ω Привет' },
  ]);
  const output = new PdfDocument(bytes);
  t.after(() => output.close());
  assert.equal(output.length, original.length, 'no extra pages when every comment fits');
  const [, , width, height] = original.page(3).bounds;
  for (const page of [0, 3, 10]) {
    const [, , w, h] = output.page(page).bounds;
    assert.equal(h, height);
    assert.equal(w, width + Math.round(width * 0.4), 'every page gets the same margin');
  }
  const page = text(output, 3);
  assert.ok(page.includes(text(original, 3).slice(0, 200)), 'the paper text is unchanged');
  assert.match(page, /Name the sections that implement each commitment\./);
  assert.match(page, /Ada/);
  assert.ok(page.replace(/ /g, '').includes('这里可以更具体一点：三个承诺分别对应哪一部分实现？'), 'CJK text wraps between characters');
  assert.match(text(output, 0), /Trim the abstract\. Ω Привет/);
  // A broken embedded font can still have a working Unicode map.
  for (const phrase of ['这里可以', 'Name the sections', 'Ada']) {
    const [box] = output.page(3).search(phrase);
    assert.ok(box, phrase);
    const { pixels } = output.page(3).raster(box, 3);
    assert.ok(pixels.some(channel => channel < 140), `visible ink for ${phrase}`);
  }
  // Cards follow reading order.
  assert.ok(page.indexOf('这里可以') < page.indexOf('Name the sections'));
  assert.doesNotMatch(page, /unreviewed text cannot leak into the paper\..*unreviewed text/, 'cards do not repeat the marked text');
  const before = links(await PDFDocument.load(input), 3), after = links(await PDFDocument.load(bytes), 3);
  assert.ok(before.length > 0);
  assert.deepEqual(after.map(String), before.map(String));
  assert.deepEqual(output.outline, original.outline);
});

test('comments the margin cannot hold are printed in full after the paper and linked both ways', async t => {
  const long = 'A long remark that wraps over many lines in the margin, so that a crowded page has to shorten it and print the rest at the end. '.repeat(3).trim();
  const phrases = ['an algebra of edits', 'compatible edits commute', 'tight bounds', 'an estimate of the conflict rate', 'clustered edits', 'content-addressed build scheme', 'never recompiles', 'per-word runs bound the drift', 'turns a mark on the page', 'matches are unique', 'security model', 'model-based evaluation'];
  const count = original.length;
  const bytes = await annotatePdf(input, phrases.map(phrase => note(3, phrase, `${phrase}: ${long}`)));
  const output = new PdfDocument(bytes);
  t.after(() => output.close());
  assert.ok(output.length > count);
  const extra = Array.from({ length: output.length - count }, (_, index) => text(output, count + index)).join(' ');
  // Every comment can be read in full, in the margin or after the paper.
  for (const phrase of phrases) assert.ok(text(output, 3).includes(`${phrase}: ${long}`) || extra.includes(`${phrase}: ${long}`), phrase);
  assert.ok(text(output, 3).includes('…'), 'the margin shortens some comments');
  const document = await PDFDocument.load(bytes);
  const forward = targets(document, 3).filter(page => page >= count);
  assert.ok(forward.length > 0, 'a shortened card links to its full text');
  const back = targets(document, count);
  assert.ok(back.length > 0 && back.every(page => page === 3), 'the full text links back to the page');
});

test('a deletion is struck through in red, and a replacement is printed on its card', async t => {
  const struck = note(3, 'Three commitments', '', { strike: true });
  const bytes = await annotatePdf(input, [struck, note(3, 'unreviewed text cannot leak into the paper.', '→ cannot reach the paper', { strike: true })]);
  const output = new PdfDocument(bytes);
  t.after(() => output.close());
  assert.match(text(output, 3), /→ cannot reach the paper/);
  const { width: w, height: h } = original.page(3), scale = 2;
  const page = output.page(3), { pixels, stride } = page.raster(page.bounds, scale);
  const [a, b, c, d] = struck.rects![0], y = Math.round((b + (d - b) * 0.54) * h * scale);
  const red = Array.from({ length: 20 }, (_, step) => Math.round((a + (c - a) * (step + 0.5) / 20) * w * scale) * 3 + y * stride)
    .filter(at => pixels[at] > 180 && pixels[at + 1] < 90 && pixels[at + 2] < 90);
  assert.ok(red.length >= 10, 'the line runs across the struck words');
  const above = Math.round((b + (d - b) * 0.15) * h * scale) * stride + Math.round((a + c) / 2 * w * scale) * 3;
  assert.ok(!(pixels[above] > 180 && pixels[above + 1] < 90), 'the words themselves are not highlighted');
});

test('cropped pages grow to the displayed right at every rotation and keep the marks over the paper', async t => {
  const source = await PDFDocument.create();
  const rotations = [0, 90, 180, 270];
  for (const angle of rotations) {
    const page = source.addPage([612, 792]);
    page.setCropBox(30, 40, 520, 680);
    page.setRotation(degrees(angle));
  }
  const rect: Rect = [0.2, 0.3, 0.5, 0.4];
  const bytes = await annotatePdf(await source.save(), rotations.map((angle, page) => ({ page, rect, rects: [rect], comment: `Angle ${angle}` })));
  const output = new PdfDocument(bytes), pdf = await PDFDocument.load(bytes);
  t.after(() => output.close());
  for (const [index, angle] of rotations.entries()) {
    const page = output.page(index), width = angle % 180 ? 680 : 520, height = angle % 180 ? 520 : 680;
    assert.deepEqual(page.bounds, [0, 0, width + 210, height]);
    assert.deepEqual(pdf.getPage(index).getMediaBox(), pdf.getPage(index).getCropBox());
    const { pixels, stride } = page.raster(page.bounds, 1);
    const at = (x: number, y: number) => [...pixels.slice(y * stride + x * 3, y * stride + x * 3 + 3)];
    const [red, green, blue] = at(Math.round(width * 0.3), Math.round(height * 0.35));
    assert.ok(red < green && green < blue && red > 150, `translucent blue highlight at ${angle}°`);
    assert.deepEqual(at(width + 10, 10), [247, 246, 243]);
    const [card] = page.search(`Angle ${angle}`);
    assert.ok(card[0] > width && card[2] < page.width);
  }
});

test('notes stay on their own page when pages share a Contents array and Resources dictionary', async t => {
  const source = await PDFDocument.create(), ctx = source.context;
  const page0 = source.addPage([400, 400]), page1 = source.addPage([400, 400]);
  const sharedResources = ctx.register(ctx.obj({ Font: { F1: { Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica' } } }));
  const sharedContents = ctx.register(ctx.obj([ctx.register(ctx.stream('BT /F1 12 Tf 40 300 Td (Shared body) Tj ET'))]));
  for (const page of [page0, page1]) {
    page.node.set(PDFName.of('Resources'), sharedResources);
    page.node.set(PDFName.of('Contents'), sharedContents);
  }
  const bytes = await annotatePdf(await source.save(), [{ page: 0, rect: [0.1, 0.2, 0.4, 0.3], comment: 'Only on first page' }]);
  const output = new PdfDocument(bytes);
  t.after(() => output.close());
  assert.match(text(output, 0), /Only on first page/);
  assert.doesNotMatch(text(output, 1), /Only on first page/);
  assert.match(text(output, 1), /Shared body/);
});

test('overflow links stay on their own page when pages share an indirect Annots array', async t => {
  const source = await PDFDocument.create(), ctx = source.context;
  const page0 = source.addPage([400, 300]), page1 = source.addPage([400, 300]);
  const sharedAnnots = ctx.register(ctx.obj([]));
  page0.node.set(PDFName.of('Annots'), sharedAnnots);
  page1.node.set(PDFName.of('Annots'), sharedAnnots);
  const long = 'Long overflowing remark that exceeds a short margin card. '.repeat(20).trim();
  const bytes = await annotatePdf(await source.save(), [{ page: 0, rect: [0.1, 0.2, 0.4, 0.3], comment: long }]);
  const document = await PDFDocument.load(bytes);
  assert.equal(document.getPageCount(), 3);
  assert.equal(targets(document, 0).length, 1);
  assert.equal(targets(document, 1).length, 0);
  assert.equal(targets(document, 2).length, 1);
  const output = new PdfDocument(bytes);
  t.after(() => output.close());
  assert.equal(output.length, 3);
});

test('exported highlights align with displayed text when CropBox extends beyond MediaBox', async t => {
  const source = await PDFDocument.create();
  const page = source.addPage([300, 300]);
  page.setCropBox(50, 50, 300, 300);
  page.drawText('MARK', { x: 80, y: 150, size: 16 });
  const raw = await source.save();
  const base = new PdfDocument(raw);
  t.after(() => base.close());
  const p = base.page(0);
  assert.deepEqual(p.bounds, [0, 0, 250, 250]);
  const [hit] = p.search('MARK');
  const rect: Rect = [hit[0] / p.width, hit[1] / p.height, hit[2] / p.width, hit[3] / p.height];
  const exported = await annotatePdf(raw, [{ page: 0, rect, rects: [rect], comment: 'Check alignment' }]);
  const out = new PdfDocument(exported);
  t.after(() => out.close());
  const op = out.page(0), [outHit] = op.search('MARK');
  const { pixels, stride } = op.raster(op.bounds, 1);
  const cx = Math.round((outHit[0] + outHit[2]) / 2), cy = Math.round((outHit[1] + outHit[3]) / 2);
  let blueTint = 0;
  for (let y = Math.floor(outHit[1]); y <= Math.ceil(outHit[3]); y++) {
    const at = y * stride + cx * 3;
    if (pixels[at + 2] > pixels[at] + 20) blueTint++;
  }
  assert.ok(blueTint > 0, `expected highlight over MARK around (${cx},${cy})`);
});

test('a PDF without notes is returned as it is', async () => {
  assert.equal(await annotatePdf(input, []), input);
  assert.equal(await annotatePdf(input, [{ page: 999, rect: [0, 0, 1, 1], comment: 'gone' }]), input);
});
