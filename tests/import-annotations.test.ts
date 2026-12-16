import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PDFDict, PDFDocument, PDFHexString, PDFName, PDFRef, PDFString } from 'pdf-lib';
import { PdfDocument } from '../engine/src/render/pdf.ts';
import { notesInstructions } from '../src/notes.ts';
import { AGENT_IDS, type PdfAnnotationImportResult, type SystemRequirements } from '../src/shared.ts';
import { annotatePdf, decodePdfText } from '../src/server/annotated-pdf.ts';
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
    listener,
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
        url: `/api/projects/paper/manuscript/annotations/import${query}`,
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
    assert.equal(body1.updated.length, 0);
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
    assert.equal(body2.updated.length, 0);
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
    assert.equal(body3.updated.length, 0);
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
        url: `/api/projects/paper/manuscript/annotations/import${query}`,
        headers: { ...f.as, 'content-type': form.contentType },
        payload: form.payload,
      });
    };

    const rangeRes = await post(multiAnnotated);
    assert.equal(rangeRes.statusCode, 200);
    const rangeBody = rangeRes.json() as PdfAnnotationImportResult;
    assert.equal(rangeBody.totalFound, 3);
    assert.equal(rangeBody.imported.length, 1);
    assert.equal(rangeBody.updated.length, 0);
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

test('updates round-tripped Papilot notes with external /IRT replies/edits and separates StrikeOut replies cleanly', async () => {
  const f = await fixture();
  try {
    f.manuscripts.pdf = (_id, key) => {
      if (key !== 'current') throw Object.assign(new Error('Stale'), { statusCode: 404 });
      return samplePdfPath;
    };

    const doc = new PdfDocument(samplePdfBytes);
    const page3 = doc.page(3);
    const [hit] = page3.search('Three commitments');
    assert.ok(hit);
    const normRect: [number, number, number, number] = [hit[0] / page3.width, hit[1] / page3.height, hit[2] / page3.width, hit[3] / page3.height];
    doc.close();

    // Seed an existing highlight note and an existing strikeout note in Papilot.
    const hlNote = f.store.saveAnnotation({
      id: 'hl-orig',
      projectId: 'paper',
      key: 'current',
      page: 3,
      rect: normRect,
      rects: [normRect],
      comment: 'Clarify this sentence.',
      quote: 'Three commitments',
      source: null,
      createdAt: 1,
    });
    const strikeNote = f.store.saveAnnotation({
      id: 'del-orig',
      projectId: 'paper',
      key: 'current',
      page: 3,
      rect: normRect,
      rects: [normRect],
      kind: 'delete',
      comment: '',
      quote: 'Three commitments',
      source: null,
      createdAt: 2,
    });

    // Export annotated PDF from Papilot.
    const exportedRes = await f.local.inject({ url: '/api/projects/paper/manuscript/annotated.pdf?key=current', headers: f.as });
    assert.equal(exportedRes.statusCode, 200);
    const pdf = await PDFDocument.load(exportedRes.rawPayload);
    const p3 = pdf.getPage(3);
    const annots = p3.node.Annots()!;
    let hlRef: PDFRef | undefined;
    let strikeRef: PDFRef | undefined;
    for (let i = 0; i < annots.size(); i++) {
      const ref = annots.get(i);
      if (!(ref instanceof PDFRef)) continue;
      const dict = pdf.context.lookup(ref, PDFDict);
      const nm = decodePdfText(dict.get(PDFName.of('NM')), pdf.context);
      if (nm === `papilot:${hlNote.id}`) hlRef = ref;
      if (nm === `papilot:${strikeNote.id}`) strikeRef = ref;
    }
    assert.ok(hlRef && strikeRef);

    // External viewer adds an /IRT reply to the highlight AND an /IRT reply to the strikeout.
    p3.node.addAnnot(pdf.context.register(pdf.context.obj({
      Type: 'Annot',
      Subtype: 'Text',
      Rect: [50, 500, 72, 522],
      IRT: hlRef,
      T: PDFString.of('Bob'),
      Contents: PDFHexString.fromText('Good point — let us expand section 2.'),
    })));
    p3.node.addAnnot(pdf.context.register(pdf.context.obj({
      Type: 'Annot',
      Subtype: 'Text',
      Rect: [50, 500, 72, 522],
      IRT: strikeRef,
      T: PDFString.of('Sue'),
      Contents: PDFHexString.fromText('Agreed!'),
    })));

    const upload = (bytes: Uint8Array) => {
      const form = multipartPdf(bytes);
      return f.local.inject({
        method: 'POST',
        url: '/api/projects/paper/manuscript/annotations/import?key=current',
        headers: { ...f.as, 'content-type': form.contentType },
        payload: form.payload,
      });
    };

    const withReplies = await pdf.save();
    const res1 = await upload(withReplies);
    assert.equal(res1.statusCode, 200);
    const body1 = res1.json() as PdfAnnotationImportResult;
    // Highlight updated in place; strikeout unchanged (duplicate); strikeout reply imported as separate note!
    assert.equal(body1.updated.length, 1);
    assert.equal(body1.updated[0].id, hlNote.id);
    assert.equal(body1.updated[0].comment, 'Clarify this sentence.\n\nBob: Good point — let us expand section 2.');
    assert.equal(body1.imported.length, 1);
    assert.equal(body1.imported[0].kind, undefined);
    assert.equal(body1.imported[0].comment, 'Sue: Agreed!');
    assert.equal(body1.skippedDuplicates, 1);

    // Verify the strikeout note stayed pure delete (empty comment) and prompt never turns reply into replacement text.
    const savedStrike = f.store.annotation('paper', strikeNote.id);
    assert.equal(savedStrike.kind, 'delete');
    assert.equal(savedStrike.comment, '');
    const prompt = notesInstructions([savedStrike, body1.imported[0]]);
    assert.ok(!prompt.includes('Replace the marked text with: Sue: Agreed!'));
    assert.ok(prompt.includes('Note: Delete the marked text.'));
    assert.ok(prompt.includes('Note: Sue: Agreed!'));

    // Re-importing the exact same PDF must be 100% idempotent (zero updates, zero new imports).
    const res2 = await upload(withReplies);
    assert.equal(res2.statusCode, 200);
    const body2 = res2.json() as PdfAnnotationImportResult;
    assert.equal(body2.imported.length, 0);
    assert.equal(body2.updated.length, 0);
    assert.equal(body2.skippedDuplicates, 3);

    // Adding a second reply in the external viewer updates the existing notes without duplicating earlier replies.
    p3.node.addAnnot(pdf.context.register(pdf.context.obj({
      Type: 'Annot',
      Subtype: 'Text',
      Rect: [50, 500, 72, 522],
      IRT: hlRef,
      T: PDFString.of('Carol'),
      Contents: PDFHexString.fromText('Will do.'),
    })));
    p3.node.addAnnot(pdf.context.register(pdf.context.obj({
      Type: 'Annot',
      Subtype: 'Text',
      Rect: [50, 500, 72, 522],
      IRT: strikeRef,
      T: PDFString.of('Dan'),
      Contents: PDFHexString.fromText('Seconding.'),
    })));
    const res3 = await upload(await pdf.save());
    assert.equal(res3.statusCode, 200);
    const body3 = res3.json() as PdfAnnotationImportResult;
    assert.equal(body3.imported.length, 0);
    assert.equal(body3.updated.length, 2);
    assert.equal(body3.skippedDuplicates, 1);
    assert.equal(
      f.store.annotation('paper', hlNote.id).comment,
      'Clarify this sentence.\n\nBob: Good point — let us expand section 2.\n\nCarol: Will do.',
    );
    assert.equal(
      f.store.annotation('paper', body1.imported[0].id).comment,
      'Sue: Agreed!\n\nDan: Seconding.',
    );
  } finally {
    await f.close();
  }
});

test('preserves distinct external annotations (NM, author, color, Square vs Highlight) while staying idempotent', async () => {
  const f = await fixture();
  try {
    const onePage = await PDFDocument.create();
    onePage.addPage([500, 1000]);
    const pdfPath = path.join(f.dist, 'distinct.pdf');
    const baseBytes = await onePage.save();
    fs.writeFileSync(pdfPath, baseBytes);
    f.manuscripts.pdf = () => pdfPath;

    const doc = await PDFDocument.load(baseBytes);
    const ctx = doc.context;
    const page = doc.getPage(0);
    const rect = [50, 800, 250, 820];
    const quads = [50, 820, 250, 820, 50, 800, 250, 800];

    // 1 & 2: Identical coords, author, color, subtype, comment — but distinct /NM values!
    page.node.addAnnot(ctx.register(ctx.obj({
      Type: 'Annot', Subtype: 'Highlight', Rect: rect, QuadPoints: quads,
      C: [1, 0.95, 0.2], T: PDFString.of('Alice'), NM: PDFString.of('ext-1'), Contents: PDFString.of('Same note'),
    })));
    page.node.addAnnot(ctx.register(ctx.obj({
      Type: 'Annot', Subtype: 'Highlight', Rect: rect, QuadPoints: quads,
      C: [1, 0.95, 0.2], T: PDFString.of('Alice'), NM: PDFString.of('ext-2'), Contents: PDFString.of('Same note'),
    })));

    // 3, 4, 5: No /NM, identical coords & comment — differing in author, color group, and subtype (Square vs Highlight).
    page.node.addAnnot(ctx.register(ctx.obj({
      Type: 'Annot', Subtype: 'Highlight', Rect: rect, QuadPoints: quads,
      C: [1, 0.95, 0.2], T: PDFString.of('Alice'), Contents: PDFString.of('Check this'),
    })));
    page.node.addAnnot(ctx.register(ctx.obj({
      Type: 'Annot', Subtype: 'Highlight', Rect: rect, QuadPoints: quads,
      C: [0.1, 0.8, 0.3], T: PDFString.of('Bob'), Contents: PDFString.of('Check this'),
    })));
    page.node.addAnnot(ctx.register(ctx.obj({
      Type: 'Annot', Subtype: 'Square', Rect: rect,
      C: [1, 0.95, 0.2], T: PDFString.of('Alice'), Contents: PDFString.of('Check this'),
    })));

    const payloadBytes = await doc.save();
    const upload = () => {
      const form = multipartPdf(payloadBytes);
      return f.local.inject({
        method: 'POST',
        url: '/api/projects/paper/manuscript/annotations/import?key=current',
        headers: { ...f.as, 'content-type': form.contentType },
        payload: form.payload,
      });
    };

    const first = await upload();
    assert.equal(first.statusCode, 200);
    const body1 = first.json() as PdfAnnotationImportResult;
    assert.equal(body1.totalFound, 5);
    assert.equal(body1.imported.length, 5, 'all 5 distinct external annotations preserved');
    assert.equal(body1.skippedDuplicates, 0);

    const second = await upload();
    assert.equal(second.statusCode, 200);
    const body2 = second.json() as PdfAnnotationImportResult;
    assert.equal(body2.imported.length, 0);
    assert.equal(body2.updated.length, 0);
    assert.equal(body2.skippedDuplicates, 5, 're-import is 100% idempotent');
  } finally {
    await f.close();
  }
});

test('point annotations extract nearby-line quote with ‸ caret rather than a single character', async () => {
  const f = await fixture();
  try {
    f.manuscripts.pdf = () => samplePdfPath;
    const doc = new PdfDocument(samplePdfBytes);
    const page3 = doc.page(3);
    const [hit] = page3.search('Three commitments');
    assert.ok(hit);
    const cx = ((hit[0] + hit[2]) / 2) / page3.width;
    const cy = ((hit[1] + hit[3]) / 2) / page3.height;
    doc.close();

    const pointPdf = await annotatePdf(samplePdfBytes, [{
      page: 3,
      rect: [cx - 0.006, cy - 0.004, cx + 0.006, cy + 0.004],
      kind: 'point',
      comment: 'Expand this heading.',
    }]);

    const form = multipartPdf(pointPdf);
    const res = await f.local.inject({
      method: 'POST',
      url: '/api/projects/paper/manuscript/annotations/import?key=current',
      headers: { ...f.as, 'content-type': form.contentType },
      payload: form.payload,
    });
    assert.equal(res.statusCode, 200);
    const body = res.json() as PdfAnnotationImportResult;
    assert.equal(body.imported.length, 1);
    const quote = body.imported[0].quote;
    assert.ok(quote.includes('‸'), `expected caret ‸ in point quote, got ${JSON.stringify(quote)}`);
    assert.match(quote, /Three/i, `expected line containing Three, got ${JSON.stringify(quote)}`);
    assert.match(quote, /commitments/i, `expected line containing commitments, got ${JSON.stringify(quote)}`);
  } finally {
    await f.close();
  }
});

test('oversized raw application/pdf and application/octet-stream uploads return HTTP 413 cleanly over real HTTP', async () => {
  const f = await fixture();
  try {
    const onePage = await PDFDocument.create();
    onePage.addPage([400, 600]);
    const pdfPath = path.join(f.dist, 'one.pdf');
    fs.writeFileSync(pdfPath, await onePage.save());
    f.manuscripts.pdf = () => pdfPath;

    await f.local.listen({ host: '127.0.0.1', port: 0 });
    const port = (f.local.server.address() as { port: number }).port;
    f.listener.port = port;

    const sendRaw = (contentType: string, totalBytes: number, chunked = false) =>
      new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
        const headers: http.OutgoingHttpHeaders = {
          host: `127.0.0.1:${port}`,
          origin: `http://127.0.0.1:${port}`,
          'x-papilot-token': f.as['x-papilot-token'],
          'content-type': contentType,
        };
        if (!chunked) headers['content-length'] = totalBytes;
        let settled = false;
        let gotResponse = false;
        const finish = (err: Error | null, result?: { statusCode: number; body: string }) => {
          if (settled) return;
          settled = true;
          if (err) reject(err);
          else resolve(result!);
        };
        const req = http.request({
          hostname: '127.0.0.1',
          port,
          method: 'POST',
          path: '/api/projects/paper/manuscript/annotations/import?key=current',
          headers,
        }, res => {
          gotResponse = true;
          const chunks: Buffer[] = [];
          res.on('data', chunk => chunks.push(Buffer.from(chunk)));
          res.on('end', () => finish(null, { statusCode: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') }));
          res.on('error', err => finish(err));
        });
        req.on('error', err => finish(err));
        // Stream 1 MiB chunks to exceed 50 MiB without huge memory spikes.
        const chunk = Buffer.alloc(1024 * 1024, 0x20);
        chunk.write('%PDF-1.7\n', 0, 'latin1');
        let sent = 0;
        const pump = () => {
          while (sent < totalBytes && !settled && !gotResponse && !req.destroyed) {
            const slice = sent === 0 ? chunk : chunk.subarray(0, Math.min(chunk.length, totalBytes - sent));
            sent += slice.length;
            if (!req.write(slice)) {
              req.once('drain', pump);
              return;
            }
          }
          if (!settled && !gotResponse && !req.destroyed) req.end();
        };
        pump();
      });

    const oversized = 50 * 1024 * 1024 + 256 * 1024;
    for (const contentType of ['application/pdf', 'application/octet-stream']) {
      const res = await sendRaw(contentType, oversized, false);
      assert.equal(res.statusCode, 413, `${contentType} with Content-Length must return HTTP 413`);
      assert.equal(JSON.parse(res.body).error, 'This PDF file is too large to import.');

      const chunkedRes = await sendRaw(contentType, oversized, true);
      assert.equal(chunkedRes.statusCode, 413, `${contentType} chunked must return HTTP 413`);
      assert.equal(JSON.parse(chunkedRes.body).error, 'This PDF file is too large to import.');
    }
  } finally {
    await f.close();
  }
});
