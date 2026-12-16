import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { degrees, PDFDocument, PDFName, PDFNumber, PDFString } from 'pdf-lib';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { citationEnd, pdfPeekRegion, resolvePdfDestination } from '../src/web/pdf-destination.ts';
import { cropDocument, fullPageViewport } from '../src/web/pdf-crop.ts';

test('peek resolves real named/explicit PDF destinations and rejects unavailable pages', async () => {
  const source = await PDFDocument.load(fs.readFileSync('tests/fixtures/outline.pdf'));
  source.catalog.set(PDFName.of('Names'), source.context.obj({ Dests: { Names: [PDFString.of('equation'), [source.getPage(1).ref, 'XYZ', 70, 400, null]] } }));
  const bytes = await source.save();
  const task = getDocument({ data: bytes, useSystemFonts: true });
  try {
    const document = await task.promise;
    const destinations = await document.getDestinations();
    assert.ok(destinations.size);
    for (const [name, explicit] of destinations.entries()) {
      assert.deepEqual(await resolvePdfDestination(document, name), await resolvePdfDestination(document, explicit));
      assert.ok((await resolvePdfDestination(document, name))!.pageNumber > 0);
    }
    assert.equal(await resolvePdfDestination(document, 'missing-reference'), null);
    for (const page of [-1, document.numPages, 1.5, null, '1']) assert.equal(await resolvePdfDestination(document, [page, { name: 'Fit' }]), null);
    assert.equal((await resolvePdfDestination(document, [0, { name: 'Fit' }]))?.pageNumber, 1);
  } finally { await task.destroy(); }
});

test('citation anchors on the baseline keep the first line visible without ink from the next entry', async () => {
  const source = await PDFDocument.create(), sheet = source.addPage();
  sheet.drawText('First author', { x: 70, y: 180, size: 11 });
  sheet.drawText('Second author', { x: 70, y: 164, size: 11 });
  const names = [
    PDFString.of('cite.first'), [sheet.ref, 'XYZ', 70, 180, null],
    PDFString.of('cite.second'), [sheet.ref, 'XYZ', 70, 164, null],
  ];
  source.catalog.set(PDFName.of('Names'), source.context.obj({ Dests: { Names: names } }));
  const task = getDocument({ data: await source.save(), useSystemFonts: true });
  try {
    const pdf = await task.promise, page = await pdf.getPage(1);
    const destination = (await pdf.getDestination('cite.first'))!;
    const end = await citationEnd(pdf, page, 'cite.first', destination);
    assert.equal(end, 164);
    const region = pdfPeekRegion(page, destination, 558, 330, await page.getTextContent(), end);
    const row = (y: number) => region.viewport.convertToViewportPoint(70, y)[1];
    assert.ok(region.top <= row(191), 'the full height above the first baseline fits');
    assert.ok(region.top + region.height >= row(177), 'the descenders fit');
    assert.ok(region.top + region.height <= row(175), 'the next entry starts outside the preview');
  } finally { await task.destroy(); }
});

test('a final citation fits its lines without the preceding entry or page footer', async () => {
  const source = await PDFDocument.create();
  const first = source.addPage(), second = source.addPage();
  first.drawText('Earlier entry', { x: 70, y: 144, size: 11 });
  first.drawText('Author, Year. Title of the cited paper.', { x: 70, y: 116, size: 11 });
  first.drawText('Second line', { x: 82, y: 100, size: 11 });
  first.drawText('19', { x: 280, y: 36, size: 11 });
  const names = [
    PDFString.of('cite.last'), [first.ref, 'XYZ', 70, 132, null],
    PDFString.of('cite.left'), [second.ref, 'XYZ', 70, 132, null],
    PDFString.of('cite.right'), [second.ref, 'XYZ', 310, 132, null],
  ];
  source.catalog.set(PDFName.of('Names'), source.context.obj({ Dests: { Names: names } }));
  const task = getDocument({ data: await source.save(), useSystemFonts: true });
  try {
    const pdf = await task.promise, page = await pdf.getPage(1);
    const destination = (await pdf.getDestination('cite.last'))!;
    const end = await citationEnd(pdf, page, 'cite.last', destination);
    assert.equal(end, 0);
    const region = pdfPeekRegion(page, destination, 210, 330, await page.getTextContent(), end);
    const inside = (baseline: number) => {
      const [, y] = region.viewport.convertToViewportPoint(70, baseline);
      return region.top <= y && y < region.top + region.height;
    };
    assert.deepEqual([144, 116, 100, 36].map(inside), [false, true, true, false]);
    assert.equal(await citationEnd(pdf, page, 'figure.1', destination), undefined);
    assert.equal(await citationEnd(pdf, await pdf.getPage(2), 'cite.left', (await pdf.getDestination('cite.left'))!), undefined);
  } finally { await task.destroy(); }
});

test('peek clips around destinations through rotation, UserUnit, CropBox and reader crops', async () => {
  for (const rotation of [0, 90, 180, 270]) {
    const source = await PDFDocument.load(fs.readFileSync('tests/fixtures/outline.pdf'));
    source.getPage(0).setCropBox(30, 40, 520, 680);
    source.getPage(0).setRotation(degrees(rotation));
    source.getPage(0).node.set(PDFName.of('UserUnit'), PDFNumber.of(2));
    const bytes = await source.save();
    const task = getDocument({ data: bytes, useSystemFonts: true });
    try {
      const document = await task.promise;
      cropDocument(document, () => [0.2, 0.3, 0.8, 0.9]);
      const page = await document.getPage(1);
      for (const destination of [
        [0, { name: 'XYZ' }, 200, 340, null], [0, { name: 'FitH' }, 340],
        [0, { name: 'FitBH' }, 340], [0, { name: 'FitV' }, 200],
        [0, { name: 'FitR' }, 200, 200, 400, 340], [0, { name: 'Fit' }],
        [0, { name: 'XYZ' }, null, null, null], [0, { name: 'XYZ' }, 99999, -9999, null],
      ]) {
        const region = pdfPeekRegion(page, destination, 558, 330);
        assert.equal(region.width, 558);
        assert.ok(region.height <= 330 && region.height > 0);
        assert.ok(region.top >= 0 && region.top + region.height <= region.viewport.height + 1e-6);
        assert.deepEqual(region.viewport.viewBox, fullPageViewport(page, { scale: 1 }).viewBox);
        if (destination[2] === 200 && destination[3] === 340) {
          const [, targetY] = region.viewport.convertToViewportPoint(200, 340);
          assert.ok(targetY >= region.top && targetY <= region.top + region.height, `target stays inside the preview at ${rotation} degrees`);
        }
      }
    } finally { await task.destroy(); }
  }
});

test('a centered table anchor keeps the whole local table inside a narrow preview', async () => {
  const task = getDocument({ data: new Uint8Array(fs.readFileSync('tests/fixtures/outline.pdf')), useSystemFonts: true });
  try {
    const document = await task.promise, page = await document.getPage(1);
    const text = { items: [
      { str: 'Table 1: Measured results', transform: [10, 0, 0, 10, 240, 400], width: 180, height: 10, dir: 'ltr', fontName: 'fixture', hasEOL: true },
      { str: 'Alpha', transform: [10, 0, 0, 10, 240, 380], width: 30, height: 10, dir: 'ltr', fontName: 'fixture', hasEOL: false },
      { str: '98.4', transform: [10, 0, 0, 10, 380, 380], width: 25, height: 10, dir: 'ltr', fontName: 'fixture', hasEOL: true },
    ], styles: {}, lang: null };
    const region = pdfPeekRegion(page, [0, { name: 'XYZ' }, 330, 410, null], 372, 330, text);
    const [left] = region.viewport.convertToViewportPoint(240, 400), [right] = region.viewport.convertToViewportPoint(420, 400);
    assert.ok(left >= region.left + 8, 'the caption and row labels are inside the left edge');
    assert.ok(right <= region.left + region.width - 8, 'the last column fits too');
  } finally { await task.destroy(); }
});
