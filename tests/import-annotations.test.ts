import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PDFDocument, PDFHexString, PDFString } from 'pdf-lib';
import { PdfDocument } from '../engine/src/render/pdf.ts';
import { AGENT_IDS, type PdfAnnotationImportResult, type SystemRequirements } from '../src/shared.ts';
import { annotatePdf } from '../src/server/annotated-pdf.ts';
import { buildApp, gitQueue } from '../src/server/app.ts';
import type { Codex } from '../src/server/codex.ts';
import { Diagnostics } from '../src/server/diagnostics.ts';
import { Manuscripts } from '../src/server/manuscript.ts';
import type { ReviewClient } from '../src/server/review.ts';
import { Store } from '../src/server/store.ts';
import { Updates } from '../src/server/updates.ts';
import { Workspace } from '../src/server/workspace.ts';

const LOCAL = { host: '127.0.0.1:7274' };
const PUBLIC = 'https://mini.example.ts.net:8443';
class FakeAgent extends EventEmitter { ready = false; async request() { return {}; } respond() {} reject() {} close() {} }

async function fixture() {
  const store = new Store(':memory:');
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-import-annots-'));
  fs.writeFileSync(path.join(dist, 'index.html'), '<html>app</html>');
  const review: ReviewClient = { url: 'http://127.0.0.1:9', token: 'review-token', get: async () => ({}) as any, post: async () => ({}) as any };
  const agents = Object.fromEntries(AGENT_IDS.filter(id => id !== 'codex').map(id => [id, new FakeAgent() as unknown as Codex]));
  const workspace = new Workspace(store, new FakeAgent() as unknown as Codex, async () => review, agents);
  store.saveProject({ id: 'paper', name: 'Paper', path: dist, createdAt: 1 });
  const updates = new Updates({ root: process.cwd(), data: dist, version: '9.9.9', port: 7274, supported: true, busy: () => true, shutdown() {}, latest: async () => '10.0.0', install: async () => '/fixture-update' });
  const diagnostics = new Diagnostics(async () => ({ version: '9.9.9', ok: true, checks: [] }));
  const systemRequirements = async (): Promise<SystemRequirements> => ({ platform: 'linux', checks: [{ id: 'git', ok: true }, { id: 'latexmk', ok: true }, { id: 'synctex', ok: true }, { id: 'tex-engine', ok: true }] });
  const manuscripts = new Manuscripts();
  const listener = { kind: 'local' as const, port: 7274, publicOrigin: PUBLIC, owner: 'owner@example' };
  const local = await buildApp({
    store,
    workspace,
    updates,
    diagnostics,
    systemRequirements,
    latexInstallation: async () => null,
    phitexVersion: async () => null,
    manuscripts,
    csrf: 'local-csrf',
    serialGit: gitQueue(),
    dist,
    version: '9.9.9',
    connectReview: async () => review,
    listener,
  });
  const state = (await local.inject({ url: '/api/state', headers: LOCAL })).json();
  const as = { ...LOCAL, origin: 'http://127.0.0.1:7274', 'x-papilot-token': state.csrf };
  return {
    store,
    manuscripts,
    local,
    as,
    dist,
    async close() {
      updates.close();
      await manuscripts.stop();
      await local.close();
      workspace.close();
      store.close();
      fs.rmSync(dist, { recursive: true, force: true });
    },
  };
}

function multipartPdf(bytes: Uint8Array, filename = 'annotated.pdf', fields: Record<string, string> = {}) {
  const boundary = '----PapilotTestBoundary7e4b2c';
  const chunks: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  }
  chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/pdf\r\n\r\n`));
  chunks.push(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    payload: Buffer.concat(chunks),
  };
}

const samplePdfPath = path.resolve('examples/papilot-paper/preview/main.pdf');
const samplePdfBytes = fs.readFileSync(samplePdfPath);

test('imports standard PDF annotations, extracts quotes, deduplicates on re-import and round-trips exports', async () => {
  const f = await fixture();
  try {
    f.manuscripts.pdf = (_id, key) => {
      if (key !== 'current') throw Object.assign(new Error('This manuscript preview is out of date. Refresh it and try again.'), { statusCode: 404 });
      return samplePdfPath;
    };

    // Build an external annotated copy of the paper with a Highlight over real text + a StrikeOut + a sticky note.
    const doc = new PdfDocument(samplePdfBytes);
    const page3 = doc.page(3);
    const [hit] = page3.search('Three commitments');
    assert.ok(hit, 'phrase exists on page 3');
    const normRect: [number, number, number, number] = [hit[0] / page3.width, hit[1] / page3.height, hit[2] / page3.width, hit[3] / page3.height];
    doc.close();

    const externalPdf = await annotatePdf(samplePdfBytes, [
      { page: 3, rect: normRect, rects: [normRect], comment: 'Clarify the three commitments.', group: 'green', author: 'Ada' },
      { page: 3, rect: normRect, rects: [normRect], comment: 'three pillars', kind: 'delete', strike: true },
      { page: 0, rect: [0.494, 0.296, 0.506, 0.304], kind: 'point', comment: 'Add funding note', author: 'Grace' },
    ]);

    const upload = (bytes: Uint8Array, query = '?key=current') => {
      const form = multipartPdf(bytes);
      return f.local.inject({
        method: 'POST',
        url: `/api/projects/paper/manuscript/import-annotations${query}`,
        headers: { ...f.as, 'content-type': form.contentType },
        payload: form.payload,
      });
    };

    // First import: all 3 annotations created with extracted quotes and preserved author/kind.
    const first = await upload(externalPdf);
    assert.equal(first.statusCode, 200);
    const body1 = first.json() as PdfAnnotationImportResult;
    assert.equal(body1.totalFound, 3);
    assert.equal(body1.imported.length, 3);
    assert.equal(body1.skippedDuplicates, 0);
    assert.equal(body1.skippedOutOfRange, 0);

    const hl = body1.imported.find(n => n.comment === 'Clarify the three commitments.');
    assert.ok(hl);
    assert.equal(hl.page, 3);
    assert.equal(hl.author?.name, 'Ada');
    assert.match(hl.quote, /Three commitments/i, 'extracted quote from manuscript PDF');

    const del = body1.imported.find(n => n.kind === 'delete');
    assert.ok(del);
    assert.equal(del.comment, 'three pillars');
    assert.match(del.quote, /Three commitments/i);

    const pt = body1.imported.find(n => n.kind === 'point');
    assert.ok(pt);
    assert.equal(pt.author?.name, 'Grace');
    assert.equal(pt.comment, 'Add funding note');

    // Second import of the same external PDF: deduplicated cleanly.
    const second = await upload(externalPdf);
    assert.equal(second.statusCode, 200);
    const body2 = second.json() as PdfAnnotationImportResult;
    assert.equal(body2.imported.length, 0);
    assert.equal(body2.skippedDuplicates, 3);

    // Export current notes via GET /annotated.pdf, then add 1 new external note to it and re-import.
    const exportedRes = await f.local.inject({ url: '/api/projects/paper/manuscript/annotated.pdf?key=current', headers: f.as });
    assert.equal(exportedRes.statusCode, 200);
    const augmented = await PDFDocument.load(exportedRes.rawPayload);
    const p0 = augmented.getPage(0);
    const newRef = augmented.context.register(augmented.context.obj({
      Type: 'Annot',
      Subtype: 'Square',
      Rect: [50, 500, 200, 600],
      Contents: PDFHexString.fromText('External reviewer comment 新增批注'),
      T: PDFString.of('Reviewer 1'),
    }));
    p0.node.addAnnot(newRef);
    const reimport = await upload(await augmented.save());
    assert.equal(reimport.statusCode, 200);
    const body3 = reimport.json() as PdfAnnotationImportResult;
    assert.equal(body3.totalFound, 4);
    assert.equal(body3.imported.length, 1);
    assert.equal(body3.skippedDuplicates, 3);
    assert.equal(body3.imported[0].comment, 'External reviewer comment 新增批注');
    assert.equal(body3.imported[0].author?.name, 'Reviewer 1');
  } finally {
    await f.close();
  }
});

test('skips out-of-range pages and rejects non-PDF, corrupt PDF, Markdown documents and stale preview keys', async () => {
  const f = await fixture();
  try {
    // 1-page manuscript PDF.
    const onePage = await PDFDocument.create();
    onePage.addPage([400, 600]);
    const onePagePath = path.join(f.dist, 'one-page.pdf');
    fs.writeFileSync(onePagePath, await onePage.save());

    const markdownPath = path.join(f.dist, 'notes.md');
    fs.writeFileSync(markdownPath, '# Hello\n');

    f.manuscripts.pdf = (_id, key) => {
      if (key === 'current') return onePagePath;
      if (key === 'markdown') return markdownPath;
      throw Object.assign(new Error('This manuscript preview is out of date. Refresh it and try again.'), { statusCode: 404 });
    };

    // Upload a 3-page PDF with 1 annotation on page 0 and 2 annotations on pages 1 and 2 (out of range).
    const threePage = await PDFDocument.create();
    for (let i = 0; i < 3; i++) threePage.addPage([400, 600]);
    const multiAnnotated = await annotatePdf(await threePage.save(), [
      { page: 0, rect: [0.1, 0.1, 0.4, 0.2], comment: 'In range' },
      { page: 1, rect: [0.1, 0.1, 0.4, 0.2], comment: 'Out of range 1' },
      { page: 2, rect: [0.1, 0.1, 0.4, 0.2], comment: 'Out of range 2' },
    ]);

    const post = (bytes: Uint8Array, query = '?key=current') => {
      const form = multipartPdf(bytes);
      return f.local.inject({
        method: 'POST',
        url: `/api/projects/paper/manuscript/import-annotations${query}`,
        headers: { ...f.as, 'content-type': form.contentType },
        payload: form.payload,
      });
    };

    const rangeRes = await post(multiAnnotated);
    assert.equal(rangeRes.statusCode, 200);
    const rangeBody = rangeRes.json() as PdfAnnotationImportResult;
    assert.equal(rangeBody.totalFound, 3);
    assert.equal(rangeBody.imported.length, 1);
    assert.equal(rangeBody.skippedOutOfRange, 2);
    assert.equal(rangeBody.imported[0].comment, 'In range');

    // Non-PDF file -> 400
    const nonPdf = await post(Buffer.from('Hello, not a PDF'));
    assert.equal(nonPdf.statusCode, 400);
    assert.equal(nonPdf.json().error, 'This file is not a PDF.');

    // Corrupt PDF (has %PDF- magic header but invalid body) -> 400
    const corrupt = await post(Buffer.from('%PDF-1.7\nnot valid pdf objects at all'));
    assert.equal(corrupt.statusCode, 400);
    assert.equal(corrupt.json().error, 'Could not read annotations from this PDF.');

    // Markdown document -> 400
    const md = await post(multiAnnotated, '?key=markdown');
    assert.equal(md.statusCode, 400);
    assert.equal(md.json().error, 'This file is not a PDF.');

    // Stale preview key -> 404
    const stale = await post(multiAnnotated, '?key=stale');
    assert.equal(stale.statusCode, 404);
  } finally {
    await f.close();
  }
});
