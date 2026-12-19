import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { afterRender, chromium, expect } from './playwright.mjs';
import { dragPdfText } from './pdf-selection-fixture.mjs';
import { SHARE_HEADER_LINK, SHARE_HEADER_PARTICIPANT } from '../src/share-contract.ts';

const DIST_SHARE = path.resolve('dist-share');
const SCREENSHOT_DIR = path.resolve('test-results/share-viewer');
fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

// Exact CSP and security headers from docs/share-links.md.
const SHARE_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

function applyShareHeaders(reply, isHtml = false) {
  reply.header('Referrer-Policy', 'no-referrer');
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('Cross-Origin-Opener-Policy', 'same-origin');
  reply.header('Cross-Origin-Resource-Policy', 'same-origin');
  if (isHtml) {
    reply.header('Content-Security-Policy', SHARE_CSP);
    reply.header('Cache-Control', 'no-cache');
  }
}

// Build a deterministic 1-page PDF containing:
// 1. Standard Helvetica font (exercises standardFontDataUrl from same-origin assets)
// 2. Type0 / CIDFontType0 with Adobe predefined UniGB-UTF16-H CMap (exercises CMap .bcmap loading
//    from same-origin assets and CJK text extraction in PDF.js without needing OS fonts).
function buildCjkAndStandardFontPdf() {
  const objects = [];
  const addObj = body => {
    objects.push(body);
    return objects.length;
  };
  const catalogId = addObj(''); // 1
  const pagesId = addObj(''); // 2
  const pageId = addObj(''); // 3
  const helvId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'); // 4
  const cidFontId = addObj(
    '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light ' +
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 2 >> ' +
    '/DW 1000 /FontDescriptor 6 0 R >>',
  ); // 5
  const fdId = addObj(
    '<< /Type /FontDescriptor /FontName /STSong-Light /Flags 4 ' +
    '/FontBBox [-250 -250 1000 900] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 750 /StemV 80 >>',
  ); // 6
  const type0Id = addObj(
    `<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light-UniGB-UTF16-H /Encoding /UniGB-UTF16-H /DescendantFonts [${cidFontId} 0 R] >>`,
  ); // 7
  // UTF-16BE hex for "论文审阅测试": 8BBA 6587 5BA1 9605 6D4B 8BD5
  const stream = [
    'BT',
    '/F1 18 Tf',
    '72 720 Td',
    '(Standard Font Heading) Tj',
    '0 -36 Td',
    '/F2 18 Tf',
    '<8BBA65875BA196056D4B8BD5> Tj',
    'ET',
  ].join('\n');
  const contentId = addObj(`<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}\nendstream`); // 8

  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageId} 0 R] /Count 1 >>`;
  objects[pageId - 1] = `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${helvId} 0 R /F2 ${type0Id} 0 R >> >> /Contents ${contentId} 0 R >>`;

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf8');
}

const mainPdf = fs.readFileSync(path.resolve('examples/papilot-paper/preview/main.pdf'));
const earlierPdf = fs.readFileSync(path.resolve('examples/playground-paper/preview/main.pdf'));
const cjkPdf = buildCjkAndStandardFontPdf();

// Faithful in-memory mock of the Share Worker guest API matching docs/share-links.md.
function createMockShareState() {
  const shares = new Map();
  let commentSeq = 1;
  let participantSeq = 1;

  const addShare = (token, config) => {
    shares.set(token, {
      shareId: config.shareId,
      title: config.title,
      authorName: config.authorName ?? 'Cui Chen',
      status: config.status ?? 'active',
      acceptingComments: config.acceptingComments ?? true,
      expiresAt: '2027-01-15T00:00:00.000Z',
      snapshots: config.snapshots,
      latestSnapshotId: config.latestSnapshotId,
      participants: new Map(),
      comments: new Map(), // clientId -> record
      failNextWrite: false,
      forceConflictClientId: null,
      // revision_conflict answers sent; the viewer rebases and resends each one without asking.
      revisionConflicts: 0,
      failCommentsList: false,
      failView: false,
      failPdf: false,
      pdfGate: null,
      // Holds guest writes until released, so a test can act while a save is in flight.
      writeGate: null,
      heldWrites: 0,
      writes: [],
      // Holds new participants until released, so a test can act while a join is in flight.
      joinGate: null,
      heldJoins: 0,
      joins: 0,
    });
  };

  addShare('tok_active_paper_123456', {
    shareId: 'shr_active01',
    title: 'Papilot: Structured Review Loops for LaTeX Papers',
    authorName: 'Cui Chen',
    latestSnapshotId: 'snp_v2',
    snapshots: {
      snp_v1: { snapshotId: 'snp_v1', version: 1, byteSize: earlierPdf.length, pageCount: 2, createdAt: '2026-12-10T00:00:00.000Z', bytes: earlierPdf },
      snp_v2: { snapshotId: 'snp_v2', version: 2, byteSize: mainPdf.length, pageCount: 4, createdAt: '2026-12-18T00:00:00.000Z', bytes: mainPdf },
    },
  });

  addShare('tok_cjk_paper_123456789', {
    shareId: 'shr_cjk01',
    title: '中文论文审阅测试',
    authorName: '张伟',
    latestSnapshotId: 'snp_cjk1',
    snapshots: {
      snp_cjk1: { snapshotId: 'snp_cjk1', version: 1, byteSize: cjkPdf.length, pageCount: 1, createdAt: '2026-12-18T00:00:00.000Z', bytes: cjkPdf },
    },
  });

  addShare('tok_closed_paper_123456', {
    shareId: 'shr_closed01',
    title: 'Closed Review Draft',
    authorName: 'Ada Lovelace',
    acceptingComments: false,
    latestSnapshotId: 'snp_closed1',
    snapshots: {
      snp_closed1: { snapshotId: 'snp_closed1', version: 1, byteSize: mainPdf.length, pageCount: 4, createdAt: '2026-12-18T00:00:00.000Z', bytes: mainPdf },
    },
  });

  addShare('tok_notready_paper_1234', {
    shareId: 'shr_pending01',
    title: 'Uploading Manuscript',
    authorName: 'Grace Hopper',
    latestSnapshotId: null,
    snapshots: {},
  });

  addShare('tok_revoked_paper_12345', {
    shareId: 'shr_revoked01',
    title: 'Revoked Paper',
    status: 'revoked',
    latestSnapshotId: null,
    snapshots: {},
  });

  addShare('tok_expired_paper_12345', {
    shareId: 'shr_expired01',
    title: 'Expired Paper',
    status: 'expired',
    latestSnapshotId: null,
    snapshots: {},
  });

  return {
    shares,
    addShare,
    // GET /share requests held per link token, so a test can answer a link check late.
    viewGates: new Map(),
    heldViews: 0,
    // `METHOD path` of every guest API answer the server has finished sending.
    answered: [],
    nextCommentId: () => `cmt_${String(commentSeq++).padStart(6, '0')}`,
    nextParticipantId: () => `prt_${String(participantSeq++).padStart(6, '0')}`,
    nextParticipantToken: () => `ptok_${participantSeq}_${Math.random().toString(36).slice(2)}`,
  };
}

async function startMockShareServer(state) {
  const app = Fastify();
  const seenQueryStrings = [];
  const fetchedBcmaps = [];

  app.addHook('onRequest', async (request, reply) => {
    if (request.url.includes('?')) seenQueryStrings.push(request.url);
    if (request.url.endsWith('.bcmap')) fetchedBcmaps.push(request.url);
    applyShareHeaders(reply, false);
  });
  app.addHook('onResponse', async request => {
    if (request.url.startsWith('/api/')) state.answered.push(`${request.method} ${request.url.split('?')[0]}`);
  });

  function authenticateLink(request, reply) {
    const token = request.headers[SHARE_HEADER_LINK.toLowerCase()];
    if (typeof token !== 'string' || !token) {
      reply.code(404).send({ error: 'Share not found', code: 'not_found' });
      return null;
    }
    const share = state.shares.get(token);
    if (!share) {
      reply.code(404).send({ error: 'Share not found', code: 'not_found' });
      return null;
    }
    if (share.status === 'revoked') {
      reply.code(410).send({ error: 'This share has been revoked', code: 'revoked' });
      return null;
    }
    if (share.status === 'expired') {
      reply.code(410).send({ error: 'This share has expired', code: 'expired' });
      return null;
    }
    return share;
  }

  function authenticateParticipant(request, reply, share) {
    const token = request.headers[SHARE_HEADER_PARTICIPANT.toLowerCase()];
    if (typeof token !== 'string' || !token) {
      reply.code(404).send({ error: 'Participant not found', code: 'not_found' });
      return null;
    }
    const participant = share.participants.get(token);
    if (!participant) {
      reply.code(404).send({ error: 'Participant not found', code: 'not_found' });
      return null;
    }
    return participant;
  }

  function revisionConflict(share, reply, existing) {
    share.revisionConflicts += 1;
    const { participantId: _p, deletedAt: _d, ...current } = existing;
    return reply.code(409).send({ error: 'Revision conflict', code: 'revision_conflict', current });
  }

  async function passWriteGate(share, request) {
    share.writes.push({ method: request.method, clientId: request.params.clientId, body: request.body, query: request.query });
    if (!share.writeGate) return;
    share.heldWrites += 1;
    await share.writeGate;
    share.heldWrites -= 1;
  }

  app.get('/api/s/share', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const viewGate = state.viewGates.get(request.headers[SHARE_HEADER_LINK.toLowerCase()]);
    if (viewGate) {
      state.heldViews += 1;
      await viewGate;
      state.heldViews -= 1;
    }
    const share = authenticateLink(request, reply);
    if (!share) return;
    if (share.failView) return reply.code(500).send({ error: 'Internal boom', code: 'invalid_request' });
    share.onView?.();
    const snap = share.latestSnapshotId ? share.snapshots[share.latestSnapshotId] : null;
    return {
      shareId: share.shareId,
      title: share.title,
      authorName: share.authorName,
      status: share.status,
      acceptingComments: share.acceptingComments,
      expiresAt: share.expiresAt,
      snapshot: snap ? {
        snapshotId: snap.snapshotId,
        version: snap.version,
        byteSize: snap.byteSize,
        pageCount: snap.pageCount,
        createdAt: snap.createdAt,
      } : null,
    };
  });

  app.get('/api/s/snapshots/:snapshotId/pdf', async (request, reply) => {
    const share = authenticateLink(request, reply);
    if (!share) return;
    if (share.pdfGate) await share.pdfGate;
    if (share.failPdf) return reply.code(503).send({ error: 'Temporary outage', code: 'rate_limited' });
    const snap = share.snapshots[request.params.snapshotId];
    if (!snap) return reply.code(404).send({ error: 'Snapshot not found', code: 'not_found' });
    reply
      .header('Content-Type', 'application/pdf')
      .header('Content-Disposition', 'attachment; filename="paper.pdf"')
      .header('Content-Security-Policy', "sandbox; default-src 'none'")
      .header('Cache-Control', 'private, no-store')
      .send(snap.bytes);
  });

  app.post('/api/s/participants', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const share = authenticateLink(request, reply);
    if (!share) return;
    if (!share.acceptingComments) return reply.code(403).send({ error: 'Comments are closed', code: 'closed' });
    share.joins += 1;
    if (share.joinGate) {
      share.heldJoins += 1;
      await share.joinGate;
      share.heldJoins -= 1;
    }
    const displayName = String(request.body?.displayName || '').trim();
    if (!displayName) return reply.code(400).send({ error: 'Display name required', code: 'invalid_request' });
    const participantId = state.nextParticipantId();
    const participantToken = state.nextParticipantToken();
    share.participants.set(participantToken, { participantId, participantToken, displayName });
    return reply.code(201).send({ participantId, participantToken, displayName });
  });

  app.patch('/api/s/participants/me', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const share = authenticateLink(request, reply);
    if (!share) return;
    const participant = authenticateParticipant(request, reply, share);
    if (!participant) return;
    if (!share.acceptingComments) return reply.code(403).send({ error: 'Comments are closed', code: 'closed' });
    await passWriteGate(share, request);
    const displayName = String(request.body?.displayName || '').trim();
    if (!displayName) return reply.code(400).send({ error: 'Display name required', code: 'invalid_request' });
    participant.displayName = displayName;
    return { participantId: participant.participantId, displayName };
  });

  app.get('/api/s/comments', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const share = authenticateLink(request, reply);
    if (!share) return;
    const participant = authenticateParticipant(request, reply, share);
    if (!participant) return;
    if (share.failCommentsList) return reply.code(500).send({ error: 'Internal boom' });
    const comments = [...share.comments.values()]
      .filter(c => c.participantId === participant.participantId && !c.deletedAt)
      .map(({ participantId: _p, deletedAt: _d, ...rest }) => rest);
    return { comments, next: null };
  });

  app.put('/api/s/comments/:clientId', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const share = authenticateLink(request, reply);
    if (!share) return;
    const participant = authenticateParticipant(request, reply, share);
    if (!participant) return;
    if (!share.acceptingComments) return reply.code(403).send({ error: 'Comments are closed', code: 'closed' });
    await passWriteGate(share, request);
    if (share.failNextWrite) {
      return reply.code(503).send({ error: 'Temporary outage', code: 'rate_limited' });
    }

    const clientId = request.params.clientId;
    const body = request.body || {};
    const existing = share.comments.get(clientId);

    if (existing?.deletedAt) {
      return reply.code(409).send({ error: 'Comment was deleted', code: 'deleted' });
    }

    if ('baseRevision' in body) {
      if (!existing || existing.participantId !== participant.participantId) {
        return reply.code(404).send({ error: 'Comment not found', code: 'not_found' });
      }
      if (share.forceConflictClientId === clientId) {
        share.forceConflictClientId = null;
        existing.body = 'Server updated version from another tab';
        existing.revision += 1;
        existing.updatedAt = new Date().toISOString();
      }
      if (existing.revision !== body.baseRevision) {
        return revisionConflict(share, reply, existing);
      }
      existing.body = String(body.body ?? '');
      existing.revision += 1;
      existing.updatedAt = new Date().toISOString();
      const { participantId: _p, deletedAt: _d, ...result } = existing;
      return result;
    }

    // Create
    if (existing) {
      const same = existing.snapshotId === body.snapshotId && existing.body === body.body && existing.page === body.page;
      const { participantId: _p, deletedAt: _d, ...current } = existing;
      if (same) return current;
      return revisionConflict(share, reply, existing);
    }

    if (body.snapshotId !== share.latestSnapshotId) {
      return reply.code(409).send({ error: 'Stale snapshot', code: 'stale_snapshot' });
    }

    const now = new Date().toISOString();
    const record = {
      commentId: state.nextCommentId(),
      clientId,
      participantId: participant.participantId,
      snapshotId: body.snapshotId,
      kind: body.kind ?? null,
      page: body.page,
      rect: body.rect,
      rects: body.rects ?? [],
      quote: String(body.quote ?? ''),
      body: String(body.body ?? ''),
      revision: 1,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };
    share.comments.set(clientId, record);
    const { participantId: _p, deletedAt: _d, ...result } = record;
    return reply.code(201).send(result);
  });

  app.delete('/api/s/comments/:clientId', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const share = authenticateLink(request, reply);
    if (!share) return;
    const participant = authenticateParticipant(request, reply, share);
    if (!participant) return;
    if (!share.acceptingComments) return reply.code(403).send({ error: 'Comments are closed', code: 'closed' });
    await passWriteGate(share, request);
    const clientId = request.params.clientId;
    const existing = share.comments.get(clientId);
    if (existing?.deletedAt) return reply.code(204).send();
    if (!existing) return reply.code(404).send({ error: 'Comment not found', code: 'not_found' });
    const rev = Number(request.query?.revision);
    if (existing.revision !== rev) return revisionConflict(share, reply, existing);
    existing.revision += 1;
    existing.deletedAt = new Date().toISOString();
    return reply.code(204).send();
  });

  // Serve built static assets at /s/ with SPA fallback ONLY for /s/* and strict CSP on HTML.
  const indexHtml = fs.readFileSync(path.join(DIST_SHARE, 'index.html'));
  await app.register(staticFiles, {
    root: DIST_SHARE,
    prefix: '/s/',
    index: false,
  });

  const serveSpa = async (_request, reply) => {
    applyShareHeaders(reply, true);
    return reply.type('text/html; charset=utf-8').send(indexHtml);
  };
  app.get('/s', serveSpa);
  app.get('/s/', serveSpa);
  app.setNotFoundHandler((request, reply) => {
    if (request.url.startsWith('/s/')) return serveSpa(request, reply);
    applyShareHeaders(reply, false);
    return reply.code(404).send({ error: 'Not found', code: 'not_found' });
  });

  await app.listen({ host: '127.0.0.1', port: 0 });
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  return { app, origin, seenQueryStrings, fetchedBcmaps };
}

async function attachMonitors(page) {
  const cspViolations = [];
  const pageErrors = [];
  await page.addInitScript(() => {
    window.__cspViolations = [];
    document.addEventListener('securitypolicyviolation', event => {
      window.__cspViolations.push({
        blockedURI: event.blockedURI,
        violatedDirective: event.violatedDirective,
        effectiveDirective: event.effectiveDirective,
        sourceFile: event.sourceFile,
        lineNumber: event.lineNumber,
      });
    });
  });
  page.on('pageerror', error => {
    console.error('[pageerror]', error.message);
    pageErrors.push(error.message);
  });
  page.on('console', message => {
    if (message.type() === 'error') {
      console.error('[console.error]', message.text());
    }
    if (message.type() === 'error' && /Content Security Policy|Refused to/i.test(message.text())) {
      cspViolations.push(message.text());
    }
  });
  return {
    async assertClean(label) {
      const domViolations = await page.evaluate(() => window.__cspViolations || []);
      assert.deepEqual(domViolations, [], `${label}: zero DOM securitypolicyviolation events`);
      assert.deepEqual(cspViolations, [], `${label}: zero console CSP errors`);
      assert.deepEqual(pageErrors, [], `${label}: zero uncaught page errors`);
    },
  };
}

// Queued entries the viewer keeps in localStorage for a share, in every tab's queue.
const storedOutbox = (page, shareId) => page.evaluate(prefix => Object.keys(localStorage)
  .filter(key => key.startsWith(prefix))
  .map(key => localStorage.getItem(key)), `papilot-share:queue:${shareId}:`);

// Waits until every queue of the share in storage has its Web Lock held, and every lock request still waiting is
// for a held queue lock. A tab adopting a queue holds that queue's lock while it moves the entries, so this does not
// show that an adoption finished; `queueAdopted` waits for one queue's adoption.
const queuesSettled = (page, shareId) => expect.poll(() => page.evaluate(async id => {
  const prefix = `papilot-share:queue:${id}:`;
  const { held = [], pending = [] } = await navigator.locks.query();
  const heldQueues = new Set(held.map(lock => lock.name).filter(name => name.startsWith(prefix)));
  const storedQueues = Object.keys(localStorage).filter(key => key.startsWith(prefix)).map(key => key.slice(0, key.lastIndexOf(':')));
  return storedQueues.every(name => heldQueues.has(name)) && pending.every(lock => !lock.name.startsWith(prefix) || heldQueues.has(lock.name));
}, shareId), { message: 'every queue of the share belongs to an open tab' }).toBe(true);

// The name of the one queue of the share with entries in storage now, before the tab that wrote them leaves.
async function queueWithEntries(page, shareId) {
  const names = await page.evaluate(prefix => [...new Set(Object.keys(localStorage)
    .filter(key => key.startsWith(prefix))
    .map(key => key.slice(0, key.lastIndexOf(':'))))], `papilot-share:queue:${shareId}:`);
  assert.equal(names.length, 1, `one queue has entries: ${names.join(', ')}`);
  return names[0];
}

// Waits until a queue a tab left is adopted for good: its keys are gone, and no tab holds or waits for its lock, so
// the tab granted it has finished moving its entries, and every other tab that waited for it has been granted it
// and let it go without sending anything.
const queueAdopted = (page, name) => expect.poll(() => page.evaluate(async queue => {
  const { held = [], pending = [] } = await navigator.locks.query();
  return !Object.keys(localStorage).some(key => key.startsWith(`${queue}:`)) && ![...held, ...pending].some(lock => lock.name === queue);
}, name), { message: `${name} is adopted` }).toBe(true);

// The share's queue locks held now, one per tab that writes its queue.
const heldQueueLocks = (page, shareId) => page.evaluate(async prefix => (await navigator.locks.query()).held
  .map(lock => lock.name).filter(name => name.startsWith(prefix)).sort(), `papilot-share:queue:${shareId}:`);

function holdWrites(share) {
  let release;
  share.writeGate = new Promise(resolve => { release = resolve; });
  return () => {
    share.writeGate = null;
    release();
  };
}

function holdJoins(share) {
  let release;
  share.joinGate = new Promise(resolve => { release = resolve; });
  return () => {
    share.joinGate = null;
    release();
  };
}

function holdPdf(share) {
  let release;
  share.pdfGate = new Promise(resolve => { release = resolve; });
  return () => {
    share.pdfGate = null;
    release();
  };
}

function holdView(token) {
  let release;
  state.viewGates.set(token, new Promise(resolve => { release = resolve; }));
  return () => {
    state.viewGates.delete(token);
    release();
  };
}

// The author replaces the link: the old token stops working at once.
function rotateLink(oldToken, newToken) {
  const share = state.shares.get(oldToken);
  state.shares.delete(oldToken);
  state.shares.set(newToken, share);
  return share;
}

// A queue entry left by a tab that has closed.
const closedQueueKey = (share, clientId, queueId = 'closed-tab') => `papilot-share:queue:${share.shareId}:${queueId}:${clientId}`;
function queuedCreate(share, participant, clientId, body, at = '2026-12-18T02:00:00.000Z') {
  return {
    clientId,
    participantId: participant.participantId,
    revision: 0,
    create: { snapshotId: share.latestSnapshotId, kind: 'point', page: 0, rect: [0.2, 0.3, 0.2, 0.3], rects: [], quote: '', body },
    intent: { op: 'save', body },
    createdAt: at,
    updatedAt: at,
  };
}

// Seeds a queue entry, as if a tab of an earlier visit closed with a comment unsaved.
async function rememberQueuedEntry(context, share, entry) {
  await context.addInitScript(([key, value]) => {
    if (!localStorage.getItem(key)) localStorage.setItem(key, value);
  }, [closedQueueKey(share, entry.clientId), JSON.stringify(entry)]);
}

function seedParticipant(share, displayName) {
  const participantId = `prt_seed_${share.participants.size + 1}_${share.shareId}`;
  const participant = { participantId, participantToken: `ptok_seed_${participantId}`, displayName };
  share.participants.set(participant.participantToken, participant);
  return participant;
}

// Stores entries once, from a page without a link, so later tabs do not re-seed them.
async function seedStorage(page, entries) {
  await page.goto(`${origin}/s/`, { waitUntil: 'networkidle' });
  await page.evaluate(pairs => {
    for (const [key, value] of pairs) localStorage.setItem(key, value);
  }, entries.map(([key, value]) => [key, JSON.stringify(value)]));
}

const STORAGE_FULL = "This browser can't save your comments right now. Free up storage and reload to keep commenting.";
const NO_LOCKS = "This browser can't save comments here. You can still read the paper and your comments.";

// Holds this tab's comment list requests until released. With `answer`, each held list is answered with
// `answer(list)` as the server would have answered it on arrival, standing in for a list that lags a save.
async function holdLists(page, answer) {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const held = { arrived: 0 };
  let holding = true;
  await page.route(url => url.pathname === '/api/s/comments', async route => {
    if (!holding) return route.continue();
    held.arrived += 1;
    const response = answer ? await route.fetch() : null;
    await gate;
    if (response) await route.fulfill({ response, json: answer(await response.json()) });
    else await route.continue();
  });
  return {
    held,
    release: () => {
      holding = false;
      release();
    },
  };
}

// Holds this tab's comment writes in the browser until released, so the tab sends nothing more meanwhile.
async function holdTabWrites(page) {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const held = { arrived: 0 };
  await page.route(url => url.pathname.startsWith('/api/s/comments/'), async route => {
    held.arrived += 1;
    await gate;
    await route.continue();
  });
  return { held, release };
}

// Holds the answers to this tab's comment writes in the browser until released. The server applies each write at
// once; only its answer reaches the tab late.
async function holdTabAnswers(page) {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const held = { answered: 0 };
  await page.route(url => url.pathname.startsWith('/api/s/comments/'), async route => {
    const response = await route.fetch();
    held.answered += 1;
    await gate;
    await route.fulfill({ response });
  });
  return { held, release };
}

// Lets a test hold the storage events this tab's viewer receives, as a busy tab receives them late.
async function allowHoldingStorageEvents(page) {
  await page.addInitScript(() => {
    const add = window.addEventListener;
    const remove = window.removeEventListener;
    const wrappers = new WeakMap();
    const queue = [];
    let holding = false;
    window.__holdStorageEvents = () => { holding = true; };
    window.__releaseStorageEvents = () => {
      holding = false;
      for (const run of queue.splice(0)) run();
    };
    const wrap = listener => {
      if (!wrappers.has(listener)) wrappers.set(listener, event => (holding ? queue.push(() => listener(event)) : listener(event)));
      return wrappers.get(listener);
    };
    window.addEventListener = function (type, listener, options) {
      return add.call(this, type, type === 'storage' ? wrap(listener) : listener, options);
    };
    window.removeEventListener = function (type, listener, options) {
      return remove.call(this, type, type === 'storage' ? wrap(listener) : listener, options);
    };
  });
}

// Counts the comment writes a tab sends.
function countWrites(page) {
  const counter = { writes: 0 };
  page.on('request', request => {
    if (request.url().includes('/api/s/comments/') && request.method() !== 'GET') counter.writes += 1;
  });
  return counter;
}

// Waits until every request the tab started before this call has been reported.
const settleRequests = page => page.evaluate(() => fetch('/s/settle').then(response => response.text()));

// Makes this tab's storage refuse writes whose value contains `text`, as a full storage does.
const refuseStorageWrites = (page, text) => page.evaluate(refused => {
  const setItem = Storage.prototype.setItem;
  Storage.prototype.setItem = function (key, value) {
    if (String(value).includes(refused)) throw new DOMException('Storage is full', 'QuotaExceededError');
    return setItem.call(this, key, value);
  };
}, text);

async function editCard(card, text) {
  await card.getByRole('button', { name: 'Edit comment' }).click();
  await card.locator('textarea').fill(text);
  await card.getByRole('button', { name: 'Save comment' }).click();
}

async function rememberParticipant(context, share, participant) {
  await context.addInitScript(([key, value]) => {
    if (!localStorage.getItem(key)) localStorage.setItem(key, value);
  }, [`papilot-share:${share.shareId}`, JSON.stringify(participant)]);
}

function seedComment(share, participant, clientId, body, revision = 1) {
  share.comments.set(clientId, {
    commentId: `cmt_${clientId.slice(0, 8)}`,
    clientId,
    participantId: participant.participantId,
    snapshotId: share.latestSnapshotId,
    kind: null,
    page: 0,
    rect: [0.2, 0.3, 0.6, 0.34],
    rects: [[0.2, 0.3, 0.6, 0.34]],
    quote: 'Seeded passage',
    body,
    revision,
    createdAt: '2026-12-18T01:00:00.000Z',
    updatedAt: '2026-12-18T01:00:00.000Z',
    deletedAt: null,
  });
}

const liveComments = (share, participant) => [...share.comments.values()]
  .filter(comment => comment.participantId === participant.participantId && !comment.deletedAt);

// `waitUntil: 'load'` when a held write keeps the network busy.
async function openShare(page, token, waitUntil = 'networkidle') {
  await page.goto(`${origin}/s/#${token}`, { waitUntil });
  await expect(page.locator('.pdf-container .textLayer span').first()).toBeVisible({ timeout: 20_000 });
}

async function addPointComment(page, text, yFraction) {
  await page.locator('.pdf-rail button[aria-label="Sticky note"]').click();
  const box = await page.locator('.pdf-container .page[data-page-number="1"]').boundingBox();
  await page.mouse.click(box.x + box.width * 0.45, box.y + box.height * yFraction);
  const input = page.locator('.pdf-note-compose .pdf-note-input');
  await expect(input).toBeVisible();
  await input.fill(text);
  await input.press('Enter');
}

function addPaper(token, shareId, title) {
  state.addShare(token, {
    shareId,
    title,
    latestSnapshotId: `snp_${shareId}`,
    snapshots: {
      [`snp_${shareId}`]: { snapshotId: `snp_${shareId}`, version: 1, byteSize: mainPdf.length, pageCount: 4, createdAt: '2026-12-18T00:00:00.000Z', bytes: mainPdf },
    },
  });
  return state.shares.get(token);
}

const state = createMockShareState();
const { app, origin, seenQueryStrings, fetchedBcmaps } = await startMockShareServer(state);
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });

try {
  // 1. Desktop light-mode core flow: missing token -> paste link -> PDF render -> name prompt ->
  //    text comment -> point comment -> delete mark -> edit -> delete -> reload persistence ->
  //    offline retry -> 409 rebased silently (latest save wins) -> earlier version.
  const desktopContext = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    colorScheme: 'light',
    locale: 'en-US',
  });
  const page = await desktopContext.newPage();
  const monitor = await attachMonitors(page);

  // 1a. Missing token screen + invalid paste + valid pasted link parsed locally.
  await page.goto(`${origin}/s/`, { waitUntil: 'networkidle' });
  await expect(page.getByRole('heading', { name: 'Open a shared paper' })).toBeVisible();
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, '01-missing-token-desktop-light.png'), animations: 'disabled' });

  await page.getByLabel('Share link').fill('https://papilot.ai/s/');
  await page.getByRole('button', { name: 'Open paper' }).click();
  await expect(page.getByText('Paste a valid share link containing a token after #.')).toBeVisible();

  await page.getByLabel('Share link').fill('https://papilot.ai/s/#tok_active_paper_123456');
  await page.getByRole('button', { name: 'Open paper' }).click();

  // Wait for PDF text layer to render cleanly.
  await expect(page.locator('.share-header h1')).toHaveText('Papilot: Structured Review Loops for LaTeX Papers');
  await expect(page.locator('.pdf-container .textLayer span').first()).toBeVisible({ timeout: 20_000 });
  assert.equal(await page.evaluate(() => window.location.hash), '#tok_active_paper_123456');
  // Verify no resting "Saved" pill and brand link is present.
  await expect(page.locator('.share-sync-pill')).toHaveCount(0);
  await expect(page.locator('.share-brand-link')).toHaveAttribute('href', 'https://papilot.ai');
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, '02-viewer-empty-desktop-light.png'), animations: 'disabled' });

  // 1b. Create first comment via Point (Sticky note) tool -> triggers NameDialog!
  await page.locator('.pdf-rail button[aria-label="Sticky note"]').click();
  const firstPage = page.locator('.pdf-container .page[data-page-number="1"]');
  const pageBox = await firstPage.boundingBox();
  assert.ok(pageBox && pageBox.width > 100);
  await page.mouse.click(pageBox.x + pageBox.width * 0.45, pageBox.y + pageBox.height * 0.25);

  const composeInput = page.locator('.pdf-note-compose .pdf-note-input');
  await expect(composeInput).toBeVisible();
  await composeInput.fill('Tighten the introduction framing here.');
  await composeInput.press('Enter');

  // NameDialog must appear with the browser-edit notice.
  const nameDialog = page.locator('dialog.share-dialog[open]');
  await expect(nameDialog).toBeVisible();
  await expect(nameDialog).toContainText('Your comments can be edited later from this browser.');
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, '03-name-dialog-desktop-light.png'), animations: 'disabled' });

  await nameDialog.getByLabel('Name').fill('Dr. Ada Lovelace');
  await nameDialog.getByRole('button', { name: 'Continue' }).click();
  await expect(nameDialog).toBeHidden();

  // Comment saved immediately to mock server & appears in sidebar + on PDF.
  await expect(page.locator('.share-comment-item')).toHaveCount(1);
  await expect(page.locator('.share-comment-item').first()).toContainText('Tighten the introduction framing here.');
  await expect(page.locator('.note-point')).toHaveCount(1);
  await expect(page.locator('.share-sync-pill')).toHaveCount(0);

  // 1c. Create a Region comment (no name dialog this time).
  await page.locator('.pdf-rail button[aria-label="Region"]').click();
  await page.mouse.move(pageBox.x + pageBox.width * 0.2, pageBox.y + pageBox.height * 0.35);
  await page.mouse.down();
  await page.mouse.move(pageBox.x + pageBox.width * 0.6, pageBox.y + pageBox.height * 0.48, { steps: 6 });
  await page.mouse.up();
  await expect(composeInput).toBeVisible();
  await composeInput.fill('Consider moving this figure closer to Section 2.');
  await composeInput.press('Enter');
  await expect(page.locator('.share-comment-item')).toHaveCount(2);
  await expect(page.locator('.note-box')).toHaveCount(1);

  // 1d. Create a Delete mark on real PDF text (empty body allowed for kind: 'delete').
  await page.locator('.pdf-rail button[aria-label="Delete"]').click();
  const targetSpan = page.locator('.pdf-container .page[data-page-number="1"] .textLayer span').filter({ hasText: /[A-Za-z]{6,}/ }).nth(3);
  await dragPdfText(page, targetSpan);
  await expect(page.locator('.share-comment-item')).toHaveCount(3);
  await expect(page.locator('.share-comment-item').nth(2)).toContainText('Delete this text');

  // Switch back to Select tool for clean inspection screenshot.
  await page.locator('.pdf-rail button[aria-label="Select"]').click();
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, '04-viewer-with-comments-desktop-light.png'), animations: 'disabled' });

  // 1e. Edit the first comment from the sidebar.
  const firstCard = page.locator('.share-comment-item').first();
  await firstCard.getByRole('button', { name: 'Edit comment' }).click();
  const editArea = firstCard.locator('textarea.share-comment-textarea');
  await expect(editArea).toBeVisible();
  await editArea.fill('Tighten the introduction framing and cite prior work.');
  await firstCard.getByRole('button', { name: 'Save comment' }).click();
  await expect(firstCard).toContainText('Tighten the introduction framing and cite prior work.');

  // 1f. Delete the third comment.
  await page.locator('.share-comment-item').nth(2).getByRole('button', { name: 'Delete comment' }).click();
  await expect(page.locator('.share-comment-item')).toHaveCount(2);

  // 1g. Reload persistence: reload page, verify participant & comments persist without name prompt.
  await page.reload({ waitUntil: 'networkidle' });
  await expect(page.locator('.share-comment-item')).toHaveCount(2);
  await expect(page.locator('.share-comment-item').first()).toContainText('Tighten the introduction framing and cite prior work.');
  await expect(page.locator('.share-name-chip')).toContainText('Dr. Ada Lovelace');

  // 1h. Offline retry: fail writes, edit comment, verify queued in localStorage + retry pill, then recover.
  const activeShare = state.shares.get('tok_active_paper_123456');
  activeShare.failNextWrite = true;
  await page.locator('.share-comment-item').nth(1).getByRole('button', { name: 'Edit comment' }).click();
  await page.locator('.share-comment-item').nth(1).locator('textarea.share-comment-textarea').fill('Offline edited figure note');
  await page.locator('.share-comment-item').nth(1).getByRole('button', { name: 'Save comment' }).click();

  await expect(page.locator('.share-sync-pill')).toBeVisible();
  await expect(page.locator('.share-sync-pill').getByRole('button', { name: 'Retry now' })).toBeVisible();
  const queuedRaw = await storedOutbox(page, 'shr_active01');
  assert.ok(queuedRaw.some(entry => entry.includes('Offline edited figure note')), 'Queued edit persisted in localStorage');
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, '05-offline-retry-desktop-light.png'), animations: 'disabled' });

  activeShare.failNextWrite = false;
  await page.locator('.share-sync-pill').getByRole('button', { name: 'Retry now' }).click();
  await expect(page.locator('.share-sync-pill')).toHaveCount(0);
  assert.deepEqual(await storedOutbox(page, 'shr_active01'), []);

  // 1i. 409 revision_conflict: a newer revision can only be the reviewer's own save from another tab, so the
  //     viewer rebases the edit onto it and sends it again without asking. The latest save wins.
  const firstClientId = await page.locator('.share-comment-item').first().getAttribute('data-comment');
  activeShare.forceConflictClientId = firstClientId;
  await editCard(page.locator('.share-comment-item').first(), 'My latest edit');
  await expect.poll(() => activeShare.comments.get(firstClientId)?.body).toBe('My latest edit');
  assert.equal(activeShare.revisionConflicts, 1, 'the edit met a 409 and was resent on the newer revision');
  await expect(page.locator('.share-sync-pill')).toHaveCount(0);
  await expect(page.locator('.share-comment-item').first()).toContainText('My latest edit');
  await expect(page.locator('.share-comment-item [role="alert"]')).toHaveCount(0);
  assert.deepEqual(await storedOutbox(page, 'shr_active01'), []);
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, '06-latest-save-after-409-desktop-light.png'), animations: 'disabled' });

  // 1j. Earlier version: seed a comment on snp_v1, reload, verify "On an earlier version" & read-only switch!
  const participantEntry = [...activeShare.participants.values()][0];
  activeShare.comments.set('cli_earlier_v1', {
    commentId: 'cmt_earlier1',
    clientId: 'cli_earlier_v1',
    participantId: participantEntry.participantId,
    snapshotId: 'snp_v1',
    kind: null,
    page: 0,
    rect: [0.15, 0.2, 0.65, 0.24],
    rects: [[0.15, 0.2, 0.65, 0.24]],
    quote: 'Earlier draft abstract sentence',
    body: 'This paragraph was clearer in version 1.',
    revision: 1,
    createdAt: '2026-12-10T01:00:00.000Z',
    updatedAt: '2026-12-10T01:00:00.000Z',
    deletedAt: null,
  });
  await page.reload({ waitUntil: 'networkidle' });
  await expect(page.getByRole('heading', { name: 'On an earlier version' })).toBeVisible();
  const earlierItem = page.locator('.share-earlier-section .share-comment-item').first();
  await expect(earlierItem).toContainText('Earlier draft abstract sentence');
  await earlierItem.locator('.share-comment-jump').click();

  await expect(page.getByText('Viewing an earlier version (read-only).')).toBeVisible();
  await expect(page.locator('.pdf-pages')).toHaveText('/ 2');
  await expect(page.locator('.pdf-container .textLayer').first()).toContainText('A guided product tour', { timeout: 20_000 });
  // Tool rail is hidden when read-only.
  await expect(page.locator('.pdf-rail')).toHaveCount(0);
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, '07-earlier-version-desktop-light.png'), animations: 'disabled' });

  await page.getByRole('button', { name: 'Return to latest version' }).click();
  await expect(page.getByText('Viewing an earlier version (read-only).')).toHaveCount(0);
  await expect(page.locator('.pdf-pages')).toHaveText('/ 26');
  await expect(page.locator('.pdf-rail')).toHaveCount(1);

  // 1k. Toggle to dark theme on desktop and inspect screenshot.
  await page.getByRole('button', { name: 'Switch to dark theme' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, '08-viewer-desktop-dark.png'), animations: 'disabled' });

  await monitor.assertClean('desktop-core-flow');
  await desktopContext.close();

  // 2. CJK + Standard Font PDF + Browser language (zh-CN) under strict CSP!
  const cjkContext = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    colorScheme: 'light',
    locale: 'zh-CN',
  });
  const cjkPage = await cjkContext.newPage();
  const cjkMonitor = await attachMonitors(cjkPage);
  await cjkPage.goto(`${origin}/s/#tok_cjk_paper_123456789`, { waitUntil: 'networkidle' });
  await expect(cjkPage.locator('.share-header h1')).toHaveText('中文论文审阅测试');
  await expect(cjkPage.locator('.share-comments-head h2')).toHaveText('你的批注');
  await expect(cjkPage.locator('.pdf-container .textLayer')).toContainText('Standard Font Heading', { timeout: 20_000 });
  await expect(cjkPage.locator('.pdf-container .textLayer')).toContainText('论文审阅测试', { timeout: 20_000 });
  assert.ok(fetchedBcmaps.some(u => u.includes('UniGB-UTF16-H') || u.includes('Adobe-GB1-UCS2')), 'Fetched same-origin CJK .bcmap assets');
  await cjkPage.screenshot({ path: path.join(SCREENSHOT_DIR, '09-cjk-zh-CN-desktop-light.png'), animations: 'disabled' });
  await cjkMonitor.assertClean('cjk-zh-CN');
  await cjkContext.close();

  // 3. Closed, Not Ready, Revoked, Expired, Invalid states (desktop light + dark samples).
  const stateContext = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    colorScheme: 'light',
    locale: 'en-US',
  });
  const statePage = await stateContext.newPage();
  const stateMonitor = await attachMonitors(statePage);

  await statePage.goto(`${origin}/s/#tok_closed_paper_123456`, { waitUntil: 'networkidle' });
  await expect(statePage.getByText('Comments are closed. You can still read the paper and your comments.')).toBeVisible();
  await expect(statePage.locator('.pdf-rail')).toHaveCount(0);
  await statePage.screenshot({ path: path.join(SCREENSHOT_DIR, '10-closed-desktop-light.png'), animations: 'disabled' });

  await statePage.goto(`${origin}/s/#tok_notready_paper_1234`, { waitUntil: 'networkidle' });
  await expect(statePage.getByRole('heading', { name: 'PDF not ready yet' })).toBeVisible();
  await statePage.screenshot({ path: path.join(SCREENSHOT_DIR, '11-not-ready-desktop-light.png'), animations: 'disabled' });

  await statePage.goto(`${origin}/s/#tok_revoked_paper_12345`, { waitUntil: 'networkidle' });
  await expect(statePage.getByRole('heading', { name: 'This share has ended' })).toBeVisible();
  await statePage.screenshot({ path: path.join(SCREENSHOT_DIR, '12-revoked-desktop-light.png'), animations: 'disabled' });

  await statePage.goto(`${origin}/s/#tok_expired_paper_12345`, { waitUntil: 'networkidle' });
  await expect(statePage.getByRole('heading', { name: 'This share link has expired' })).toBeVisible();
  await statePage.getByRole('button', { name: 'Switch to dark theme' }).click();
  await statePage.screenshot({ path: path.join(SCREENSHOT_DIR, '13-expired-desktop-dark.png'), animations: 'disabled' });

  await statePage.goto(`${origin}/s/#tok_does_not_exist_9999`, { waitUntil: 'networkidle' });
  await expect(statePage.getByRole('heading', { name: 'Link not found' })).toBeVisible();
  await statePage.screenshot({ path: path.join(SCREENSHOT_DIR, '14-invalid-desktop-dark.png'), animations: 'disabled' });

  await stateMonitor.assertClean('state-screens');
  await stateContext.close();

  // 4. Mobile phone viewport (390x844, touch) in light and dark, including comments drawer!
  for (const scheme of ['light', 'dark']) {
    const mobileContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      colorScheme: scheme,
      locale: 'en-US',
    });
    if (scheme === 'light') {
      // Behave like Safari, which lacks <dialog closedby>, so only the fallback can light-dismiss.
      await mobileContext.addInitScript(() => {
        delete HTMLDialogElement.prototype.closedBy;
        new MutationObserver(() => {
          for (const dialog of document.querySelectorAll('dialog[closedby]')) dialog.removeAttribute('closedby');
        }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['closedby'] });
      });
    }
    const mobilePage = await mobileContext.newPage();
    const mobileMonitor = await attachMonitors(mobilePage);

    // Seed participant so mobile shows existing comments in the drawer.
    await mobilePage.goto(`${origin}/s/`, { waitUntil: 'networkidle' });
    await mobilePage.evaluate(participant => {
      localStorage.setItem('papilot-share:shr_active01', JSON.stringify(participant));
    }, participantEntry);

    await mobilePage.goto(`${origin}/s/#tok_active_paper_123456`, { waitUntil: 'networkidle' });
    await expect(mobilePage.locator('.pdf-container .textLayer span').first()).toBeVisible({ timeout: 20_000 });
    await mobilePage.screenshot({ path: path.join(SCREENSHOT_DIR, `15-mobile-viewer-${scheme}.png`), animations: 'disabled' });

    // Open mobile comments drawer (<dialog>).
    await mobilePage.locator('.share-comments-toggle').click();
    const drawer = mobilePage.locator('dialog.share-comments-drawer[open]');
    await expect(drawer).toBeVisible();
    await expect(drawer.locator('.share-comment-item')).toHaveCount(3);
    await mobilePage.screenshot({ path: path.join(SCREENSHOT_DIR, `16-mobile-drawer-${scheme}.png`), animations: 'disabled' });

    await drawer.getByRole('button', { name: 'Close comments' }).click();
    await expect(drawer).toBeHidden();

    // Tapping the backdrop closes the drawer, natively or through the fallback.
    await mobilePage.locator('.share-comments-toggle').click();
    await expect(drawer).toBeVisible();
    await mobilePage.mouse.click(15, 420);
    await expect(drawer).toBeHidden();

    // A 409 in the drawer is rebased and resent: the phone edit wins without a prompt.
    activeShare.forceConflictClientId = firstClientId;
    const conflictsBefore = activeShare.revisionConflicts;
    await mobilePage.locator('.share-comments-toggle').click();
    const mobileCard = drawer.locator('.share-comment-item').first();
    await editCard(mobileCard, `Phone edit in ${scheme}`);
    await expect.poll(() => activeShare.comments.get(firstClientId)?.body).toBe(`Phone edit in ${scheme}`);
    assert.equal(activeShare.revisionConflicts, conflictsBefore + 1);
    await expect(mobileCard).toContainText(`Phone edit in ${scheme}`);
    await expect(mobileCard.locator('[role="alert"]')).toHaveCount(0);
    await expect(mobilePage.locator('.share-sync-pill')).toHaveCount(0);
    await mobilePage.screenshot({ path: path.join(SCREENSHOT_DIR, `21-mobile-latest-save-${scheme}.png`), animations: 'disabled' });
    await drawer.getByRole('button', { name: 'Close comments' }).click();

    // A failed comment load shows a retry in the drawer.
    activeShare.failCommentsList = true;
    await mobilePage.reload({ waitUntil: 'networkidle' });
    await expect(mobilePage.locator('.pdf-container .textLayer span').first()).toBeVisible({ timeout: 20_000 });
    await mobilePage.locator('.share-comments-toggle').click();
    await expect(drawer.locator('.share-comments-error')).toBeVisible();
    await mobilePage.screenshot({ path: path.join(SCREENSHOT_DIR, `22-mobile-comments-load-error-${scheme}.png`), animations: 'disabled' });
    activeShare.failCommentsList = false;
    await drawer.locator('.share-comments-error').getByRole('button', { name: 'Try again' }).click();
    await expect(drawer.locator('.share-comment-item')).toHaveCount(3);
    await drawer.getByRole('button', { name: 'Close comments' }).click();

    // Missing token on mobile dark.
    if (scheme === 'dark') {
      await mobilePage.goto(`${origin}/s/`, { waitUntil: 'networkidle' });
      await expect(mobilePage.getByRole('heading', { name: 'Open a shared paper' })).toBeVisible();
      await mobilePage.screenshot({ path: path.join(SCREENSHOT_DIR, '17-mobile-missing-token-dark.png'), animations: 'disabled' });
    }

    await mobileMonitor.assertClean(`mobile-${scheme}`);
    await mobileContext.close();
  }

  // 5. Outbox: each comment's latest intent wins over requests already in flight.
  {
    const share = addPaper('tok_outbox_paper_123456', 'shr_outbox01', 'Outbox Paper');
    const reviewer = seedParticipant(share, 'Outbox Reviewer');
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light', locale: 'en-US' });
    await rememberParticipant(context, share, reviewer);
    const outboxPage = await context.newPage();
    const outboxMonitor = await attachMonitors(outboxPage);
    await openShare(outboxPage, 'tok_outbox_paper_123456');
    const items = outboxPage.locator('.share-comment-item');

    // 5a. The new-comment card saves a comment rather than quoting it in a chat.
    await outboxPage.locator('.pdf-rail button[aria-label="Sticky note"]').click();
    const box = await outboxPage.locator('.pdf-container .page[data-page-number="1"]').boundingBox();
    await outboxPage.mouse.click(box.x + box.width * 0.3, box.y + box.height * 0.12);
    await expect(outboxPage.locator('.pdf-note-compose .note-send')).toHaveAttribute('aria-label', 'Save comment');

    // 5b. A draft over the limit stays in the composer with a message instead of being shortened.
    const tooLong = 'x'.repeat(10_003);
    const composeInput = outboxPage.locator('.pdf-note-compose .pdf-note-input');
    await composeInput.fill(tooLong);
    await composeInput.press('Enter');
    await expect(outboxPage.locator('.pdf-note-compose')).toContainText('Shorten this comment to 10,000 characters or fewer.');
    assert.equal((await composeInput.inputValue()).length, 10_003, 'the draft is kept whole');
    assert.equal(share.writes.length, 0, 'nothing was sent');
    await outboxPage.screenshot({ path: path.join(SCREENSHOT_DIR, '23-composer-too-long-desktop-light.png'), animations: 'disabled' });
    await composeInput.press('Escape');

    // 5c. Deleting a comment while its create is in flight deletes it once the create lands.
    let release = holdWrites(share);
    await addPointComment(outboxPage, 'Delete me while saving', 0.2);
    await expect(items).toHaveCount(1);
    await expect.poll(() => share.heldWrites).toBe(1);
    await items.first().getByRole('button', { name: 'Delete comment' }).click();
    await expect(items).toHaveCount(0);
    release();
    await expect.poll(() => share.writes.map(write => write.method).join(' ')).toBe('PUT DELETE');
    assert.equal(share.writes[1].query.revision, '1', 'the delete uses the confirmed revision');
    await expect(outboxPage.locator('.share-sync-pill')).toHaveCount(0);
    await expect(items).toHaveCount(0);
    assert.deepEqual(liveComments(share, reviewer), []);

    // 5d. Editing while an edit is in flight sends the newer text afterwards.
    seedComment(share, reviewer, '11111111-1111-4111-8111-111111111111', 'Seeded body');
    await outboxPage.reload({ waitUntil: 'networkidle' });
    await expect(items).toHaveCount(1);
    share.writes.length = 0;
    release = holdWrites(share);
    const editCard = items.first();
    await editCard.getByRole('button', { name: 'Edit comment' }).click();
    await editCard.locator('textarea').fill('Edit one');
    await editCard.getByRole('button', { name: 'Save comment' }).click();
    await expect.poll(() => share.heldWrites).toBe(1);
    await editCard.getByRole('button', { name: 'Edit comment' }).click();
    await editCard.locator('textarea').fill('Edit two');
    await editCard.getByRole('button', { name: 'Save comment' }).click();
    release();
    await expect.poll(() => liveComments(share, reviewer)[0]?.body).toBe('Edit two');
    await expect(outboxPage.locator('.share-sync-pill')).toHaveCount(0);
    await expect(editCard).toContainText('Edit two');

    // The sidebar editor also keeps an over-long draft with a message.
    await editCard.getByRole('button', { name: 'Edit comment' }).click();
    await editCard.locator('textarea').fill(tooLong);
    await editCard.getByRole('button', { name: 'Save comment' }).click();
    await expect(editCard.getByRole('alert')).toHaveText('Shorten this comment to 10,000 characters or fewer.');
    await expect(editCard.locator('textarea')).toHaveAttribute('aria-invalid', 'true');
    assert.equal((await editCard.locator('textarea').inputValue()).length, 10_003);
    await editCard.getByRole('button', { name: 'Cancel' }).click();
    assert.equal(liveComments(share, reviewer)[0].body, 'Edit two');

    // 5e. A 409 for an older edit rebases the newest edit and sends it; nothing asks the reviewer.
    share.forceConflictClientId = '11111111-1111-4111-8111-111111111111';
    const conflictsBefore = share.revisionConflicts;
    release = holdWrites(share);
    await editCard.getByRole('button', { name: 'Edit comment' }).click();
    await editCard.locator('textarea').fill('Older draft');
    await editCard.getByRole('button', { name: 'Save comment' }).click();
    await expect.poll(() => share.heldWrites).toBe(1);
    // The reviewer changes it again before the 409 for the first draft comes back.
    await editCard.getByRole('button', { name: 'Edit comment' }).click();
    await editCard.locator('textarea').fill('Newest draft');
    await editCard.getByRole('button', { name: 'Save comment' }).click();
    release();
    await expect.poll(() => liveComments(share, reviewer)[0]?.body).toBe('Newest draft');
    await expect.poll(() => storedOutbox(outboxPage, share.shareId)).toEqual([]);
    assert.equal(share.revisionConflicts, conflictsBefore + 1, 'the older draft met a 409');
    assert.equal(share.writes.filter(write => write.body?.body === 'Older draft').length, 1, 'the older draft is not resent');
    await expect(outboxPage.locator('.share-sync-pill')).toHaveCount(0);
    await expect(editCard).toContainText('Newest draft');
    await expect(editCard.locator('[role="alert"]')).toHaveCount(0);
    await outboxPage.screenshot({ path: path.join(SCREENSHOT_DIR, '18-latest-edit-after-409-desktop-light.png'), animations: 'disabled' });
    await outboxPage.reload({ waitUntil: 'networkidle' });
    await expect(editCard).toContainText('Newest draft');
    await outboxPage.getByRole('button', { name: 'Switch to dark theme' }).click();
    await outboxPage.screenshot({ path: path.join(SCREENSHOT_DIR, '19-latest-edit-after-reload-desktop-dark.png'), animations: 'disabled' });
    await outboxPage.getByRole('button', { name: 'Switch to light theme' }).click();

    // 5f. A failed comment load is an error with a retry, not an empty review, and reconnecting reloads it.
    share.failCommentsList = true;
    await outboxPage.reload({ waitUntil: 'networkidle' });
    const loadError = outboxPage.locator('.share-comments-error');
    await expect(loadError).toContainText('Could not load your comments.');
    await expect(outboxPage.locator('.share-comments-empty')).toHaveCount(0);
    await outboxPage.screenshot({ path: path.join(SCREENSHOT_DIR, '20-comments-load-error-desktop-light.png'), animations: 'disabled' });
    await outboxPage.getByRole('button', { name: 'Switch to dark theme' }).click();
    await outboxPage.screenshot({ path: path.join(SCREENSHOT_DIR, '20-comments-load-error-desktop-dark.png'), animations: 'disabled' });
    await outboxPage.getByRole('button', { name: 'Switch to light theme' }).click();
    await loadError.getByRole('button', { name: 'Try again' }).click();
    await expect(loadError).toBeVisible();
    share.failCommentsList = false;
    await context.setOffline(true);
    await context.setOffline(false);
    await expect(loadError).toHaveCount(0);
    await expect(items).toHaveCount(1);

    // 5g. Switching links resets the viewer and ignores late answers from the previous paper.
    const other = addPaper('tok_other_paper_1234567', 'shr_other01', 'Other Paper');
    release = holdWrites(share);
    await addPointComment(outboxPage, 'Late answer from paper A', 0.5);
    await expect.poll(() => share.heldWrites).toBe(1);
    await outboxPage.evaluate(() => { window.location.hash = '#tok_other_paper_1234567'; });
    await expect(outboxPage.locator('.share-header h1')).toHaveText('Other Paper');
    const lateAnswer = outboxPage.waitForResponse(response => response.url().includes('/api/s/comments/'));
    release();
    await lateAnswer;
    await expect.poll(() => liveComments(share, reviewer).length).toBe(2);
    await settleRequests(outboxPage);
    await expect(outboxPage.locator('.share-comment-item')).toHaveCount(0);
    await expect(outboxPage.locator('.note-point')).toHaveCount(0);
    assert.equal(other.writes.length, 0);
    await outboxPage.evaluate(() => { window.location.hash = '#tok_outbox_paper_123456'; });
    await expect(outboxPage.locator('.share-header h1')).toHaveText('Outbox Paper');
    await expect(items).toHaveCount(2);
    await outboxPage.evaluate(() => { window.location.hash = '#tok_revoked_paper_12345'; });
    await expect(outboxPage.getByRole('heading', { name: 'This share has ended' })).toBeVisible();
    await expect(outboxPage.locator('.share-app')).toHaveCount(0);

    // 5h. A server error while opening a paper is shown in the viewer's language, not the raw message.
    const broken = addPaper('tok_broken_paper_123456', 'shr_broken01', 'Broken Paper');
    broken.failView = true;
    await outboxPage.goto(`${origin}/s/#tok_broken_paper_123456`, { waitUntil: 'networkidle' });
    await expect(outboxPage.getByRole('heading', { name: 'Could not load this paper' })).toBeVisible();
    await expect(outboxPage.locator('.share-state-copy')).toHaveText('Request failed. Please try again.');

    await outboxMonitor.assertClean('outbox');
    await context.close();
  }

  // 6. Every tab is an independent client: two tabs comment and edit at once, each from its own queue, and every
  //    save lands. Each tab shows the other's comments while they are still saving.
  {
    const share = addPaper('tok_tabs_paper_12345678', 'shr_tabs01', 'Two Tabs Paper');
    const reviewer = seedParticipant(share, 'Tab Reviewer');
    const firstId = '61616161-6161-4161-8161-616161616161';
    const secondId = '62626262-6262-4262-8262-626262626262';
    seedComment(share, reviewer, firstId, 'First seeded');
    seedComment(share, reviewer, secondId, 'Second seeded');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    await rememberParticipant(context, share, reviewer);
    const tabA = await context.newPage();
    const tabB = await context.newPage();
    const monitorA = await attachMonitors(tabA);
    const monitorB = await attachMonitors(tabB);
    await openShare(tabA, 'tok_tabs_paper_12345678');
    await openShare(tabB, 'tok_tabs_paper_12345678');
    for (const tab of [tabA, tabB]) {
      await expect(tab.locator('.pdf-rail')).toHaveCount(1);
      await expect(tab.getByRole('button', { name: 'Change your name' })).toBeEnabled();
      await expect(tab.locator('.share-banner')).toHaveCount(0);
    }
    const card = (tab, id) => tab.locator(`.share-comment-item[data-comment="${id}"]`);

    const release = holdWrites(share);
    await addPointComment(tabA, 'Written in tab A', 0.2);
    await addPointComment(tabB, 'Written in tab B', 0.5);
    await editCard(card(tabA, firstId), 'First edited in tab A');
    await editCard(card(tabB, secondId), 'Second edited in tab B');
    await expect.poll(() => share.heldWrites, { message: 'both tabs send at once' }).toBe(2);
    // Each tab shows the other tab's work while it is still saving.
    await expect(tabA.locator('.share-comment-item')).toContainText(['Written in tab B']);
    await expect(card(tabA, secondId)).toContainText('Second edited in tab B');
    await expect(tabB.locator('.share-comment-item')).toContainText(['Written in tab A']);
    await expect(card(tabB, firstId)).toContainText('First edited in tab A');
    await tabB.screenshot({ path: path.join(SCREENSHOT_DIR, '33-two-tabs-saving-desktop-light.png'), animations: 'disabled' });
    await tabB.getByRole('button', { name: 'Switch to dark theme' }).click();
    await tabB.screenshot({ path: path.join(SCREENSHOT_DIR, '33-two-tabs-saving-desktop-dark.png'), animations: 'disabled' });
    await tabB.setViewportSize({ width: 390, height: 844 });
    // Let the page lay out at the new size before capturing it.
    await tabB.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await tabB.screenshot({ path: path.join(SCREENSHOT_DIR, '34-two-tabs-saving-phone-dark.png'), animations: 'disabled' });
    await tabB.getByRole('button', { name: 'Switch to light theme' }).click();
    await tabB.screenshot({ path: path.join(SCREENSHOT_DIR, '34-two-tabs-saving-phone-light.png'), animations: 'disabled' });
    await tabB.setViewportSize({ width: 1280, height: 860 });
    release();

    const bodies = () => liveComments(share, reviewer).map(comment => comment.body).sort().join(' | ');
    await expect.poll(bodies).toBe('First edited in tab A | Second edited in tab B | Written in tab A | Written in tab B');
    for (const tab of [tabA, tabB]) {
      await expect.poll(() => storedOutbox(tab, share.shareId)).toEqual([]);
      await expect(tab.locator('.share-comment-item')).toHaveCount(4);
      await expect(card(tab, firstId)).toContainText('First edited in tab A');
      await expect(card(tab, secondId)).toContainText('Second edited in tab B');
      await expect(tab.locator('.share-sync-pill')).toHaveCount(0);
      await expect(tab.locator('.share-comment-item [role="alert"]')).toHaveCount(0);
    }
    assert.equal(share.writes.length, 4, 'each save is sent once');
    await monitorA.assertClean('two-tabs-a');
    await monitorB.assertClean('two-tabs-b');
    await context.close();
  }

  // 6b. Two tabs edit the same comment: the later save wins at the server, and neither tab is stuck or shows an error.
  {
    const share = addPaper('tok_same_comment_123456', 'shr_samecomment01', 'Same Comment Paper');
    const reviewer = seedParticipant(share, 'Same Comment Reviewer');
    const seededId = '63636363-6363-4363-8363-636363636363';
    seedComment(share, reviewer, seededId, 'Seeded body');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    await rememberParticipant(context, share, reviewer);
    const tabA = await context.newPage();
    const tabB = await context.newPage();
    const monitorA = await attachMonitors(tabA);
    const monitorB = await attachMonitors(tabB);
    await openShare(tabA, 'tok_same_comment_123456');
    await openShare(tabB, 'tok_same_comment_123456');
    const seeded = tab => tab.locator(`.share-comment-item[data-comment="${seededId}"]`);
    const release = holdWrites(share);
    await editCard(seeded(tabA), 'Saved first in tab A');
    await expect.poll(() => share.heldWrites).toBe(1);
    await editCard(seeded(tabB), 'Saved later in tab B');
    await expect.poll(() => share.heldWrites).toBe(2);
    const conflicts = share.revisionConflicts;
    release();
    await expect.poll(() => share.comments.get(seededId).body).toBe('Saved later in tab B');
    for (const tab of [tabA, tabB]) {
      await expect.poll(() => storedOutbox(tab, share.shareId)).toEqual([]);
      await expect(seeded(tab)).toContainText('Saved later in tab B');
      await expect(tab.locator('.share-sync-pill')).toHaveCount(0);
      await expect(tab.locator('.share-comment-item [role="alert"]')).toHaveCount(0);
      await expect(seeded(tab).getByRole('button', { name: 'Edit comment' })).toBeEnabled();
    }
    assert.equal(share.revisionConflicts, conflicts + 1, 'tab B\'s save met tab A\'s and was rebased onto it');
    assert.equal(share.comments.get(seededId).revision, 3);
    // Both tabs keep editing afterwards.
    await editCard(seeded(tabA), 'Edited again in tab A');
    await expect.poll(() => share.comments.get(seededId).body).toBe('Edited again in tab A');
    await expect(seeded(tabB)).toContainText('Edited again in tab A');
    await monitorA.assertClean('same-comment-a');
    await monitorB.assertClean('same-comment-b');
    await context.close();
  }

  // 7. A tab that closes with a save in flight leaves its queue in storage, and another tab adopts and resends it.
  //    After the author replaces the link, the old tab finds out and leaves its queue to a tab on the new link.
  {
    const share = addPaper('tok_handoff_paper_1234', 'shr_handoff01', 'Handoff Paper');
    const reviewer = seedParticipant(share, 'Handoff Reviewer');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    await rememberParticipant(context, share, reviewer);
    const tabA = await context.newPage();
    const tabB = await context.newPage();
    const monitorB = await attachMonitors(tabB);
    await openShare(tabA, 'tok_handoff_paper_1234');
    await openShare(tabB, 'tok_handoff_paper_1234');

    const release = holdWrites(share);
    await addPointComment(tabA, 'Saved after its tab closed', 0.2);
    await expect.poll(() => share.heldWrites).toBe(1);
    await expect(tabB.locator('.share-comment-item')).toHaveCount(1);
    await tabA.close();
    await expect.poll(() => share.writes.length, { message: 'tab B adopts the queue and resends the identical create' }).toBe(2);
    release();
    await expect.poll(() => liveComments(share, reviewer).map(comment => comment.body).join(' | ')).toBe('Saved after its tab closed');
    await expect(tabB.locator('.share-sync-pill')).toHaveCount(0);
    await expect(tabB.locator('.share-comment-item')).toHaveCount(1);
    await expect.poll(() => storedOutbox(tabB, share.shareId)).toEqual([]);

    // 7b. The old link keeps the reviewer's identity and unsaved comments for the new one.
    const releaseWrites = holdWrites(share);
    await addPointComment(tabB, 'Unsaved when the link changed', 0.6);
    await expect.poll(() => share.heldWrites).toBe(1);
    rotateLink('tok_handoff_paper_1234', 'tok_handoff_new_123456');
    const tabD = await context.newPage();
    const monitorD = await attachMonitors(tabD);
    await openShare(tabD, 'tok_handoff_new_123456');
    await expect(tabD.locator('.share-comment-item')).toHaveCount(2);
    // Tab D's save makes tab B reload its comments, which finds its link replaced; B's queue then moves to tab D.
    await addPointComment(tabD, 'Written from the new link', 0.3);
    await expect(tabB.getByRole('heading', { name: 'Link not found' })).toBeVisible();
    await expect(tabB.locator('.share-state-copy')).toHaveText('This share link is invalid or was replaced by the author.');
    await expect.poll(() => share.heldWrites).toBe(2);
    assert.ok(await tabD.evaluate(key => localStorage.getItem(key), `papilot-share:${share.shareId}`), 'the reviewer is still remembered');
    assert.equal((await storedOutbox(tabD, share.shareId)).length, 2, 'unsaved comments are kept');
    await expect(tabD.locator('.share-name-chip')).toContainText('Handoff Reviewer');
    await tabB.screenshot({ path: path.join(SCREENSHOT_DIR, '24-link-replaced-desktop-light.png'), animations: 'disabled' });
    await tabB.getByRole('button', { name: 'Switch to dark theme' }).click();
    await tabB.screenshot({ path: path.join(SCREENSHOT_DIR, '24-link-replaced-desktop-dark.png'), animations: 'disabled' });
    await tabB.setViewportSize({ width: 390, height: 844 });
    await tabB.screenshot({ path: path.join(SCREENSHOT_DIR, '25-link-replaced-phone-dark.png'), animations: 'disabled' });
    await tabB.getByRole('button', { name: 'Switch to light theme' }).click();
    await tabB.screenshot({ path: path.join(SCREENSHOT_DIR, '25-link-replaced-phone-light.png'), animations: 'disabled' });
    releaseWrites();
    await expect.poll(() => liveComments(share, reviewer).length).toBe(3);
    await expect(tabD.locator('.share-sync-pill')).toHaveCount(0);
    await expect(tabD.locator('.share-comment-item')).toHaveCount(3);
    await expect.poll(() => storedOutbox(tabD, share.shareId)).toEqual([]);

    await monitorB.assertClean('tabs-handoff-b');
    await monitorD.assertClean('tabs-handoff-d');
    await context.close();
  }

  // 8. A paper that fails to open drops the save in flight instead of sending it again and again.
  {
    const share = addPaper('tok_pdf_fail_paper_123', 'shr_pdffail01', 'PDF Failure Paper');
    const reviewer = seedParticipant(share, 'PDF Reviewer');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    await rememberParticipant(context, share, reviewer);
    const clientId = '22222222-2222-4222-8222-222222222222';
    await rememberQueuedEntry(context, share, queuedCreate(share, reviewer, clientId, 'Left unsaved'));
    share.failPdf = true;
    const releasePdf = holdPdf(share);
    const releaseWrites = holdWrites(share);
    const page = await context.newPage();
    const monitor = await attachMonitors(page);
    await page.goto(`${origin}/s/#tok_pdf_fail_paper_123`);
    await expect.poll(() => share.heldWrites).toBe(1);
    releasePdf();
    await expect(page.getByRole('heading', { name: 'Could not load this paper' })).toBeVisible();
    const droppedAnswer = page.waitForResponse(response => response.url().includes('/api/s/comments/'));
    releaseWrites();
    await droppedAnswer;
    await settleRequests(page);
    assert.equal(share.writes.length, 1, 'the save is not sent again while the paper is closed');
    share.failPdf = false;
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.locator('.share-comment-item')).toHaveCount(1);
    await expect(page.locator('.share-sync-pill')).toHaveCount(0);
    assert.deepEqual(liveComments(share, reviewer).map(comment => comment.body), ['Left unsaved']);
    await monitor.assertClean('pdf-failure');
    await context.close();
  }

  // 9. Switching links during a rename leaves the next paper's name dialog usable.
  {
    const first = addPaper('tok_rename_one_1234567', 'shr_rename01', 'Rename Paper One');
    const second = addPaper('tok_rename_two_1234567', 'shr_rename02', 'Rename Paper Two');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    await rememberParticipant(context, first, seedParticipant(first, 'First Name'));
    await rememberParticipant(context, second, seedParticipant(second, 'Second Name'));
    const page = await context.newPage();
    const monitor = await attachMonitors(page);
    await openShare(page, 'tok_rename_one_1234567');
    const release = holdWrites(first);
    const dialog = page.locator('dialog[open]');
    await page.getByRole('button', { name: 'Change your name' }).click();
    await dialog.getByLabel('Name').fill('Renamed while switching');
    await dialog.getByRole('button', { name: 'Save name' }).click();
    await expect(dialog.getByRole('button', { name: 'Saving…' })).toBeDisabled();
    await page.evaluate(() => { window.location.hash = '#tok_rename_two_1234567'; });
    await expect(page.locator('.share-header h1')).toHaveText('Rename Paper Two');
    await page.getByRole('button', { name: 'Change your name' }).click();
    await expect(dialog.getByRole('button', { name: 'Save name' })).toBeEnabled();
    release();
    await dialog.getByLabel('Name').fill('Second Renamed');
    await dialog.getByRole('button', { name: 'Save name' }).click();
    await expect(page.locator('.share-name-chip')).toContainText('Second Renamed');
    await monitor.assertClean('rename-switch');
    await context.close();
  }

  // 9b. A join answered after the link in the tab was replaced by a new link to the same share: the new opening
  //     reads the reviewer from storage, so its next comment is saved without asking for a name again.
  {
    const share = addPaper('tok_join_rotate_12345678', 'shr_joinrotate01', 'Join Across Link Paper');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    const page = await context.newPage();
    const monitor = await attachMonitors(page);
    await openShare(page, 'tok_join_rotate_12345678');
    const release = holdJoins(share);
    await addPointComment(page, 'Waiting across the new link', 0.3);
    const dialog = page.locator('dialog.share-dialog[open]');
    await dialog.getByLabel('Name').fill('Rotating Reviewer');
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await expect.poll(() => share.heldJoins).toBe(1);
    rotateLink('tok_join_rotate_12345678', 'tok_join_rotate_new_12345');
    await page.evaluate(() => { window.location.hash = '#tok_join_rotate_new_12345'; });
    await expect(page.locator('.pdf-container .textLayer span').first()).toBeVisible({ timeout: 20_000 });
    await expect(dialog).toHaveCount(0);
    const joinsAnswered = () => state.answered.filter(answer => answer === 'POST /api/s/participants').length;
    const answered = joinsAnswered();
    release();
    await expect.poll(joinsAnswered).toBe(answered + 1);
    await expect(page.locator('.share-name-chip')).toContainText('Rotating Reviewer');
    await addPointComment(page, 'Saved without asking again', 0.5);
    await expect.poll(() => [...share.comments.values()].map(comment => comment.body)).toEqual(['Saved without asking again']);
    await expect(page.locator('dialog.share-dialog[open]')).toHaveCount(0);
    await expect(page.locator('.share-sync-pill')).toHaveCount(0);
    assert.equal(share.joins, 1, 'joined once');
    assert.equal(share.participants.size, 1);
    await monitor.assertClean('join-across-link');
    await context.close();
  }

  // 10. A new comment that browser storage refuses is not saved: its composer keeps the text with the reason,
  //     and the tab turns read-only.
  {
    const share = addPaper('tok_quota_paper_123456', 'shr_quota01', 'Storage Full Paper');
    const reviewer = seedParticipant(share, 'Quota Reviewer');
    seedComment(share, reviewer, '33333333-3333-4333-8333-333333333333', 'Seeded body');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    await rememberParticipant(context, share, reviewer);
    const page = await context.newPage();
    const monitor = await attachMonitors(page);
    await openShare(page, 'tok_quota_paper_123456');
    await expect(page.locator('.share-comment-item')).toHaveCount(1);
    // Storage refuses the new comment, as it does when full.
    const typed = 'Typed while browser storage was full';
    await refuseStorageWrites(page, typed);
    await addPointComment(page, typed, 0.5);
    const composer = page.locator('.pdf-note-card.pdf-note-compose');
    await expect(composer.locator('.pdf-note-input')).toHaveValue(typed);
    await expect(composer).toContainText('Could not save');
    const storageBanner = page.locator('.share-banner', { hasText: STORAGE_FULL });
    await expect(storageBanner).toBeVisible();
    await expect(page.locator('.share-comment-item')).toHaveCount(1);
    await expect(page.locator('.share-comment-item').getByRole('button', { name: 'Edit comment' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Change your name' })).toBeDisabled();
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '26-storage-refused-desktop-light.png'), animations: 'disabled' });
    await page.getByRole('button', { name: 'Switch to dark theme' }).click();
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '26-storage-refused-desktop-dark.png'), animations: 'disabled' });
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(storageBanner).toBeVisible();
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '27-storage-refused-phone-dark.png'), animations: 'disabled' });
    await page.getByRole('button', { name: 'Switch to light theme' }).click();
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '27-storage-refused-phone-light.png'), animations: 'disabled' });
    assert.equal(share.writes.length, 0, 'nothing is sent');
    assert.deepEqual(await storedOutbox(page, share.shareId), []);
    await monitor.assertClean('storage-refused');
    await context.close();
  }

  // 11. A missing comment's 404 drops only that comment after one link check. A link replaced right after
  //     that check keeps the reviewer and every other queued comment for the new link.
  {
    const share = addPaper('tok_gone_paper_1234567', 'shr_gone01', 'Missing Comment Paper');
    const reviewer = seedParticipant(share, 'Gone Reviewer');
    const missingId = '44444444-4444-4444-8444-444444444444';
    const queuedId = '55555555-5555-4555-8555-555555555555';
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    const page = await context.newPage();
    const monitor = await attachMonitors(page);
    const at = '2026-12-18T03:00:00.000Z';
    await seedStorage(page, [
      [`papilot-share:${share.shareId}`, reviewer],
      [closedQueueKey(share, missingId), { clientId: missingId, participantId: reviewer.participantId, revision: 1, intent: { op: 'save', body: 'Edit of a removed comment' }, createdAt: at, updatedAt: at }],
      [closedQueueKey(share, queuedId), queuedCreate(share, reviewer, queuedId, 'Queued next to it', at)],
    ]);
    // The second GET /share is the link check after the 404; the author replaces the link right after it.
    let views = 0;
    share.onView = () => {
      if (++views === 2) rotateLink('tok_gone_paper_1234567', 'tok_gone_new_123456789');
    };
    const release = holdWrites(share);
    await openShare(page, 'tok_gone_paper_1234567');
    release();
    const queuedLive = () => liveComments(share, reviewer).some(comment => comment.clientId === queuedId);
    const linkGone = page.getByRole('heading', { name: 'Link not found' });
    await expect.poll(async () => queuedLive() || await linkGone.isVisible()).toBe(true);
    await expect.poll(() => views, { message: 'the 404 was checked against the link' }).toBeGreaterThanOrEqual(2);
    await expect.poll(async () => (await storedOutbox(page, share.shareId)).some(entry => entry.includes(missingId)), { message: 'the missing comment is dropped' }).toBe(false);
    assert.ok(await page.evaluate(key => localStorage.getItem(key), `papilot-share:${share.shareId}`), 'the reviewer is kept');
    const stored = await storedOutbox(page, share.shareId);
    assert.ok(queuedLive() || stored.some(entry => entry.includes(queuedId)), 'the queued comment is saved or kept');
    share.onView = undefined;
    const next = await context.newPage();
    await openShare(next, 'tok_gone_new_123456789');
    await expect.poll(queuedLive).toBe(true);
    await expect.poll(() => storedOutbox(next, share.shareId)).toEqual([]);
    await expect(next.locator('.share-name-chip')).toContainText('Gone Reviewer');
    await monitor.assertClean('missing-comment');
    await context.close();
  }

  // 12. When storage refuses a tab's write, that tab keeps the text in its editor and turns read-only with the
  //     storage notice, sending nothing more, while another tab keeps working.
  {
    const share = addPaper('tok_stale_paper_1234567', 'shr_stale01', 'Refused Edit Paper');
    const reviewer = seedParticipant(share, 'Refused Reviewer');
    seedComment(share, reviewer, '66666666-6666-4666-8666-666666666666', 'Seeded body');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    await rememberParticipant(context, share, reviewer);
    const tabA = await context.newPage();
    const tabB = await context.newPage();
    const monitorA = await attachMonitors(tabA);
    const monitorB = await attachMonitors(tabB);
    const sentA = countWrites(tabA);
    await openShare(tabA, 'tok_stale_paper_1234567');
    await openShare(tabB, 'tok_stale_paper_1234567');
    const cardA = tabA.locator('.share-comment-item').first();
    await refuseStorageWrites(tabA, 'Refused text');
    await editCard(cardA, 'Refused text from tab A');
    await expect(cardA.locator('textarea')).toHaveValue('Refused text from tab A');
    await expect(cardA.getByRole('alert')).toHaveText('Could not save');
    await expect(cardA.getByRole('button', { name: 'Save comment' })).toBeDisabled();
    await expect(tabA.locator('.share-banner', { hasText: STORAGE_FULL })).toBeVisible();
    await expect(tabA.locator('.pdf-rail')).toHaveCount(0);
    await expect(tabB.locator('.share-banner')).toHaveCount(0);
    await expect(tabB.locator('.pdf-rail')).toHaveCount(1);
    await editCard(tabB.locator('.share-comment-item').first(), 'Saved by tab B');
    await expect.poll(() => liveComments(share, reviewer)[0]?.body).toBe('Saved by tab B');
    await addPointComment(tabB, 'Added by tab B', 0.6);
    await expect.poll(() => liveComments(share, reviewer).length).toBe(2);
    await cardA.getByRole('button', { name: 'Cancel' }).click();
    await expect(cardA).toContainText('Saved by tab B');
    await expect(tabA.locator('.share-comment-item')).toContainText(['Saved by tab B', 'Added by tab B']);
    await expect(cardA.getByRole('button', { name: 'Edit comment' })).toHaveCount(0);
    await expect(tabB.locator('.share-sync-pill')).toHaveCount(0);
    await settleRequests(tabA);
    assert.equal(sentA.writes, 0, 'only tab B sends');
    await monitorA.assertClean('refused-edit-a');
    await monitorB.assertClean('refused-edit-b');
    await context.close();
  }

  // 13. When storage refuses the "create sent" marker, the tab turns read-only without sending and lets its queue
  //     go: the other tab adopts it and sends the create, so deleting the comment there while the create is in
  //     flight deletes it on the server.
  {
    const share = addPaper('tok_marker_paper_123456', 'shr_marker01', 'Create Marker Paper');
    const reviewer = seedParticipant(share, 'Marker Reviewer');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    await rememberParticipant(context, share, reviewer);
    const tabA = await context.newPage();
    const tabB = await context.newPage();
    const monitorB = await attachMonitors(tabB);
    const sentA = countWrites(tabA);
    await openShare(tabA, 'tok_marker_paper_123456');
    await openShare(tabB, 'tok_marker_paper_123456');
    const release = holdWrites(share);
    await refuseStorageWrites(tabA, '"createSent":true');
    await addPointComment(tabA, 'Deleted from the other tab', 0.3);
    await expect.poll(() => share.heldWrites, { message: 'tab B adopts the queue and sends the create' }).toBe(1);
    await expect(tabA.locator('.share-banner', { hasText: STORAGE_FULL })).toBeVisible();
    const itemsB = tabB.locator('.share-comment-item');
    await expect(itemsB).toHaveCount(1);
    await itemsB.first().getByRole('button', { name: 'Delete comment' }).click();
    await expect(itemsB).toHaveCount(0);
    release();
    await expect.poll(() => share.writes.map(write => write.method).join(' ')).toBe('PUT DELETE');
    assert.deepEqual(liveComments(share, reviewer), []);
    await expect(tabB.locator('.share-sync-pill')).toHaveCount(0);
    await expect.poll(() => storedOutbox(tabB, share.shareId)).toEqual([]);
    await expect(tabA.locator('.share-comment-item')).toHaveCount(0);
    assert.equal(sentA.writes, 0, 'tab A sent nothing');
    await monitorB.assertClean('create-marker-refused');
    await context.close();
  }

  // 14. Without a Web Lock for its queue (the browser rejects the request, or has no Web Locks) a tab cannot tell
  //     whether it is the only writer, so it saves nothing: it shows the paper and every comment read-only, says
  //     why, and leaves a queue a closed tab left for a tab that can save.
  {
    const share = addPaper('tok_nolock_paper_123456', 'shr_nolock01', 'Rejected Lock Paper');
    const reviewer = seedParticipant(share, 'Lock Reviewer');
    const seededId = '14141414-1414-4141-8141-141414141414';
    const queuedId = '14141414-1414-4141-8141-151515151515';
    seedComment(share, reviewer, seededId, 'Saved before');
    const blockers = {
      rejected: () => { LockManager.prototype.request = () => Promise.reject(new DOMException('Locks are blocked', 'SecurityError')); },
      missing: () => { Object.defineProperty(Navigator.prototype, 'locks', { configurable: true, get: () => undefined }); },
    };
    for (const [variant, block] of Object.entries(blockers)) {
      const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
      await rememberParticipant(context, share, reviewer);
      await rememberQueuedEntry(context, share, queuedCreate(share, reviewer, queuedId, 'Left by a closed tab'));
      await context.addInitScript(block);
      const page = await context.newPage();
      const monitor = await attachMonitors(page);
      await openShare(page, 'tok_nolock_paper_123456');
      await expect(page.locator('.share-banner', { hasText: NO_LOCKS })).toBeVisible();
      await expect(page.locator('.share-comment-item')).toContainText(['Saved before', 'Left by a closed tab']);
      await expect(page.locator('.share-comment-item').getByRole('button', { name: 'Edit comment' })).toHaveCount(0);
      await expect(page.locator('.pdf-rail button[aria-label="Sticky note"]')).toHaveCount(0);
      await expect(page.locator('.share-sync-pill')).toHaveCount(0);
      await settleRequests(page);
      assert.equal(share.writes.length, 0, `${variant}: a tab without a lock sends nothing`);
      assert.equal((await storedOutbox(page, share.shareId)).length, 1, `${variant}: the closed tab's queue is kept`);
      assert.equal(await page.evaluate(prefix => Object.keys(localStorage).filter(key => key.startsWith(prefix)).length, `papilot-share:queue:${share.shareId}:`), 1, `${variant}: no queue of its own`);
      if (variant === 'rejected') {
        await page.screenshot({ path: path.join(SCREENSHOT_DIR, '36-no-locks-desktop-light.png'), animations: 'disabled' });
        await page.getByRole('button', { name: 'Switch to dark theme' }).click();
        await page.screenshot({ path: path.join(SCREENSHOT_DIR, '36-no-locks-desktop-dark.png'), animations: 'disabled' });
        await page.setViewportSize({ width: 390, height: 844 });
        await expect(page.locator('.share-sidebar')).toHaveCount(0);
        await afterRender(page);
        await page.screenshot({ path: path.join(SCREENSHOT_DIR, '37-no-locks-phone-dark.png'), animations: 'disabled' });
        await page.getByRole('button', { name: 'Switch to light theme' }).click();
        await page.screenshot({ path: path.join(SCREENSHOT_DIR, '37-no-locks-phone-light.png'), animations: 'disabled' });
      }
      await monitor.assertClean(`no-locks-${variant}`);
      await context.close();
    }
  }

  // 15. A late link check for a rename leaves the next paper's name dialog alone.
  {
    const first = addPaper('tok_late_one_123456789', 'shr_late01', 'Late Check One');
    const second = addPaper('tok_late_two_123456789', 'shr_late02', 'Late Check Two');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    await rememberParticipant(context, first, seedParticipant(first, 'First Late'));
    await rememberParticipant(context, second, seedParticipant(second, 'Second Late'));
    const page = await context.newPage();
    const monitor = await attachMonitors(page);
    await openShare(page, 'tok_late_one_123456789');
    rotateLink('tok_late_one_123456789', 'tok_late_one_new_12345678');
    const releaseView = holdView('tok_late_one_123456789');
    const dialog = page.locator('dialog[open]');
    await page.getByRole('button', { name: 'Change your name' }).click();
    await dialog.getByLabel('Name').fill('Renamed on a replaced link');
    await dialog.getByRole('button', { name: 'Save name' }).click();
    await expect.poll(() => state.heldViews, { message: 'the link check is held' }).toBe(1);
    await page.evaluate(() => { window.location.hash = '#tok_late_two_123456789'; });
    await expect(page.locator('.share-header h1')).toHaveText('Late Check Two');
    await page.getByRole('button', { name: 'Change your name' }).click();
    const lateCheck = page.waitForResponse(response => response.url().endsWith('/api/s/share'));
    releaseView();
    await lateCheck;
    await settleRequests(page);
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('Name').fill('Second Renamed Later');
    await dialog.getByRole('button', { name: 'Save name' }).click();
    await expect(page.locator('.share-name-chip')).toContainText('Second Renamed Later');
    await monitor.assertClean('late-link-check');
    await context.close();
  }

  // 16. A reviewer the server does not know although the link works: a failed link check is no verdict,
  //     and once the link answers, nothing is forgotten and saving waits until the reviewer is known again.
  {
    const share = addPaper('tok_unknown_paper_12345', 'shr_unknown01', 'Unknown Reviewer Paper');
    const reviewer = seedParticipant(share, 'Unknown Reviewer');
    seedComment(share, reviewer, '77777777-7777-4777-8777-777777777777', 'Seeded body');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    await rememberParticipant(context, share, reviewer);
    const page = await context.newPage();
    const monitor = await attachMonitors(page);
    await openShare(page, 'tok_unknown_paper_12345');
    await expect(page.locator('.share-comment-item')).toHaveCount(1);
    share.participants.delete(reviewer.participantToken);
    // The name dialog does not retry by itself, so a link check that cannot connect asks the reviewer to.
    await page.route('**/api/s/share', route => route.abort());
    const dialog = page.locator('dialog[open]');
    await page.getByRole('button', { name: 'Change your name' }).click();
    await dialog.getByLabel('Name').fill('Renamed while unknown');
    await dialog.getByRole('button', { name: 'Save name' }).click();
    await expect(dialog.getByRole('alert')).toHaveText('Check your connection and try again.');
    await page.unroute('**/api/s/share');
    share.failView = true;
    await dialog.getByRole('button', { name: 'Save name' }).click();
    await expect(dialog.getByRole('alert')).toHaveText('Could not save');
    await expect(page.getByRole('heading', { name: 'Link not found' })).toHaveCount(0);

    share.failView = false;
    await dialog.getByRole('button', { name: 'Save name' }).click();
    await expect(dialog.getByRole('alert')).toHaveText('Could not save');
    await expect(page.locator('.share-comments-error')).toContainText('Could not load your comments.');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await addPointComment(page, 'Waiting for the reviewer', 0.5);
    const pill = page.locator('.share-sync-pill');
    await expect(pill).toContainText('Save failed');
    await settleRequests(page);
    assert.equal(share.writes.filter(write => write.method === 'PUT').length, 0, 'nothing is sent meanwhile');

    // A reload keeps the reviewer and the queued comment, and shows the same recoverable error.
    await page.reload({ waitUntil: 'networkidle' });
    await expect(page.locator('.share-comments-error')).toContainText('Could not load your comments.');
    await expect(page.locator('.share-comment-item')).toContainText(['Waiting for the reviewer']);
    await expect(page.locator('.share-name-chip')).toContainText('Unknown Reviewer');
    await expect(pill).toContainText('Save failed');
    assert.equal((await storedOutbox(page, share.shareId)).length, 1);
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '28-reviewer-unknown-desktop-light.png'), animations: 'disabled' });
    await page.getByRole('button', { name: 'Switch to dark theme' }).click();
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '28-reviewer-unknown-desktop-dark.png'), animations: 'disabled' });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('.share-comments-toggle').click();
    await expect(page.locator('dialog.share-comments-drawer[open] .share-comments-error')).toBeVisible();
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '29-reviewer-unknown-phone-dark.png'), animations: 'disabled' });
    await page.getByRole('button', { name: 'Close comments' }).click();
    await page.getByRole('button', { name: 'Switch to light theme' }).click();
    await page.locator('.share-comments-toggle').click();
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '29-reviewer-unknown-phone-light.png'), animations: 'disabled' });

    share.participants.set(reviewer.participantToken, reviewer);
    await page.locator('dialog.share-comments-drawer[open] .share-comments-error').getByRole('button', { name: 'Try again' }).click();
    await expect.poll(() => liveComments(share, reviewer).map(comment => comment.body).sort().join(' | ')).toBe('Seeded body | Waiting for the reviewer');
    await expect(pill).toHaveCount(0);
    await monitor.assertClean('unknown-reviewer');
    await context.close();
  }

  // 17. With storage full when the paper opens, the stored reviewer and their saved and unsaved comments
  //     still show, read-only, and nothing is sent.
  {
    const share = addPaper('tok_full_paper_12345678', 'shr_full01', 'Full Storage Paper');
    const reviewer = seedParticipant(share, 'Full Reviewer');
    seedComment(share, reviewer, '88888888-8888-4888-8888-888888888888', 'Saved before storage filled');
    const unsavedId = '88888888-8888-4888-8888-999999999999';
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    const page = await context.newPage();
    const monitor = await attachMonitors(page);
    const at = '2026-12-18T04:00:00.000Z';
    await seedStorage(page, [
      [`papilot-share:${share.shareId}`, reviewer],
      [closedQueueKey(share, unsavedId), queuedCreate(share, reviewer, unsavedId, 'Unsaved before storage filled', at)],
    ]);
    await page.addInitScript(() => {
      Storage.prototype.setItem = () => {
        throw new DOMException('Storage is full', 'QuotaExceededError');
      };
    });
    // A full load, so the script runs before the viewer (a hash change alone would keep the current page).
    await page.goto('about:blank');
    await openShare(page, 'tok_full_paper_12345678');
    await expect(page.locator('.share-name-chip')).toContainText('Full Reviewer');
    await expect(page.locator('.share-comment-item')).toContainText(['Saved before storage filled', 'Unsaved before storage filled']);
    await expect(page.locator('.share-banner', { hasText: STORAGE_FULL })).toBeVisible();
    await expect(page.locator('.share-comment-item').getByRole('button', { name: 'Edit comment' })).toHaveCount(0);
    await expect(page.locator('.share-sync-pill')).toHaveCount(0);
    await settleRequests(page);
    assert.equal(share.writes.length, 0, 'a read-only tab sends nothing');
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '30-storage-full-desktop-light.png'), animations: 'disabled' });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: 'Switch to dark theme' }).click();
    await page.locator('.share-comments-toggle').click();
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '30-storage-full-phone-dark.png'), animations: 'disabled' });
    await monitor.assertClean('storage-full-at-start');
    await context.close();
  }

  // 18. Once a link check ends the paper, going back online sends nothing; the unsaved edit is kept.
  {
    const share = addPaper('tok_end_paper_123456789', 'shr_end01', 'Ended Paper');
    const reviewer = seedParticipant(share, 'Ended Reviewer');
    const missingId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    const page = await context.newPage();
    const monitor = await attachMonitors(page);
    const at = '2026-12-18T05:00:00.000Z';
    await seedStorage(page, [
      [`papilot-share:${share.shareId}`, reviewer],
      [closedQueueKey(share, missingId), { clientId: missingId, participantId: reviewer.participantId, revision: 1, intent: { op: 'save', body: 'Edit kept after the end' }, createdAt: at, updatedAt: at }],
    ]);
    let commentWrites = 0;
    page.on('request', request => {
      if (request.url().includes('/api/s/comments/') && request.method() !== 'GET') commentWrites += 1;
    });
    const release = holdWrites(share);
    await openShare(page, 'tok_end_paper_123456789');
    await expect.poll(() => share.heldWrites).toBe(1);
    rotateLink('tok_end_paper_123456789', 'tok_end_new_12345678901');
    release();
    await expect(page.getByRole('heading', { name: 'Link not found' })).toBeVisible();
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await settleRequests(page);
    assert.equal(commentWrites, 1, 'nothing is sent after the paper ended');
    assert.equal((await storedOutbox(page, share.shareId)).length, 1, 'the unsaved edit is kept');
    await monitor.assertClean('ended-online');
    await context.close();
  }

  // 19. A tab that closes offline leaves its queue in storage: another tab adopts it and sends every entry once.
  {
    const share = addPaper('tok_offline_close_12345', 'shr_offclose01', 'Offline Close Paper');
    const reviewer = seedParticipant(share, 'Offline Close Reviewer');
    const seededId = '19191919-1919-4191-8191-191919191919';
    seedComment(share, reviewer, seededId, 'Seeded body');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    await rememberParticipant(context, share, reviewer);
    const tabA = await context.newPage();
    const tabB = await context.newPage();
    const monitorB = await attachMonitors(tabB);
    await openShare(tabA, 'tok_offline_close_12345');
    await openShare(tabB, 'tok_offline_close_12345');
    // Tab A is offline: its saves never leave the browser.
    await tabA.route(url => url.pathname.startsWith('/api/s/comments/'), route => route.abort('internetdisconnected'));
    await addPointComment(tabA, 'Queued while offline', 0.3);
    await editCard(tabA.locator(`.share-comment-item[data-comment="${seededId}"]`), 'Edited while offline');
    await expect(tabA.locator('.share-sync-pill')).toContainText('Offline');
    await expect.poll(async () => (await storedOutbox(tabA, share.shareId)).length).toBe(2);
    await expect(tabB.locator('.share-comment-item')).toContainText(['Edited while offline', 'Queued while offline']);
    assert.equal(share.writes.length, 0);
    const orphan = await queueWithEntries(tabA, share.shareId);
    await tabA.close();
    await expect.poll(() => liveComments(share, reviewer).map(comment => comment.body).sort().join(' | ')).toBe('Edited while offline | Queued while offline');
    await expect.poll(() => storedOutbox(tabB, share.shareId)).toEqual([]);
    await expect(tabB.locator('.share-sync-pill')).toHaveCount(0);
    await queueAdopted(tabB, orphan);
    assert.equal(share.writes.length, 2, 'tab B sends each entry once');
    await monitorB.assertClean('offline-close');
    await context.close();
  }

  // 19b. Two tabs never both send the same orphaned queue: both wait for its lock, and the one granted it adopts
  //      it. Tab A's save never leaves its browser, so its queue is all that is left when it closes.
  {
    const share = addPaper('tok_orphan_paper_123456', 'shr_orphan01', 'Orphaned Queue Paper');
    const reviewer = seedParticipant(share, 'Orphan Reviewer');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    await rememberParticipant(context, share, reviewer);
    const tabA = await context.newPage();
    const tabB = await context.newPage();
    const tabC = await context.newPage();
    const monitorB = await attachMonitors(tabB);
    const monitorC = await attachMonitors(tabC);
    await openShare(tabA, 'tok_orphan_paper_123456');
    await openShare(tabB, 'tok_orphan_paper_123456');
    await openShare(tabC, 'tok_orphan_paper_123456');
    const tabAWrites = await holdTabWrites(tabA);
    await addPointComment(tabA, 'Left by a closed tab', 0.3);
    await expect.poll(() => tabAWrites.held.arrived).toBe(1);
    await expect(tabB.locator('.share-comment-item')).toHaveCount(1);
    await expect(tabC.locator('.share-comment-item')).toHaveCount(1);
    const release = holdWrites(share);
    const orphan = await queueWithEntries(tabA, share.shareId);
    await tabA.close();
    await expect.poll(() => share.heldWrites, { message: 'one tab adopts and sends it' }).toBe(1);
    await queueAdopted(tabB, orphan);
    assert.equal(share.heldWrites, 1, 'the other tab does not send it too');
    release();
    await expect.poll(() => liveComments(share, reviewer).map(comment => comment.body).join(' | ')).toBe('Left by a closed tab');
    for (const tab of [tabB, tabC]) {
      await expect.poll(() => storedOutbox(tab, share.shareId)).toEqual([]);
      await expect(tab.locator('.share-comment-item')).toHaveCount(1);
      await expect(tab.locator('.share-sync-pill')).toHaveCount(0);
    }
    await queueAdopted(tabB, orphan);
    assert.equal(share.writes.length, 1, 'sent once');

    // A queue left before any tab was open is adopted by one of two tabs opening at once.
    await monitorB.assertClean('orphan-b');
    await monitorC.assertClean('orphan-c');
    await tabB.close();
    await tabC.close();
    const orphanId = '19b19b19-19b1-419b-819b-19b19b19b19b';
    await seedStorage(await context.newPage(), [[closedQueueKey(share, orphanId), queuedCreate(share, reviewer, orphanId, 'Left before the tabs opened')]]);
    const releaseAgain = holdWrites(share);
    share.writes.length = 0;
    const tabD = await context.newPage();
    const tabE = await context.newPage();
    await Promise.all([openShare(tabD, 'tok_orphan_paper_123456', 'load'), openShare(tabE, 'tok_orphan_paper_123456', 'load')]);
    await expect.poll(() => share.heldWrites).toBe(1);
    await queueAdopted(tabD, `papilot-share:queue:${share.shareId}:closed-tab`);
    assert.equal(share.heldWrites, 1, 'only one of them sends it');
    releaseAgain();
    await expect.poll(() => liveComments(share, reviewer).length).toBe(2);
    await expect.poll(() => storedOutbox(tabD, share.shareId)).toEqual([]);
    assert.equal(share.writes.length, 1);
    await context.close();
  }

  // 19c. A delete in one tab and an edit in another: the delete lands first, so the edit meets the tombstone, the
  //      comment is gone in both tabs, and the editing tab says so. Tab B's storage events are held, so it does not
  //      see tab A's delete before it saves.
  {
    const share = addPaper('tok_delete_edit_1234567', 'shr_deleteedit01', 'Delete And Edit Paper');
    const reviewer = seedParticipant(share, 'Delete Edit Reviewer');
    const seededId = '19c19c19-19c1-419c-819c-19c19c19c19c';
    seedComment(share, reviewer, seededId, 'Seeded body');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    await rememberParticipant(context, share, reviewer);
    const tabA = await context.newPage();
    const tabB = await context.newPage();
    await allowHoldingStorageEvents(tabB);
    const monitorA = await attachMonitors(tabA);
    const monitorB = await attachMonitors(tabB);
    await openShare(tabA, 'tok_delete_edit_1234567');
    await openShare(tabB, 'tok_delete_edit_1234567');
    const seeded = tab => tab.locator(`.share-comment-item[data-comment="${seededId}"]`);
    await tabB.evaluate(() => window.__holdStorageEvents());
    const release = holdWrites(share);
    await seeded(tabA).getByRole('button', { name: 'Delete comment' }).click();
    await expect.poll(() => share.heldWrites).toBe(1);
    await editCard(seeded(tabB), 'Edited after the delete');
    await expect.poll(() => share.heldWrites).toBe(2);
    release();
    await expect.poll(() => share.comments.get(seededId).deletedAt).toBeTruthy();
    await expect(tabB.locator('.share-banner', { hasText: 'This comment was already deleted.' })).toBeVisible();
    await expect(seeded(tabB)).toHaveCount(0);
    await tabB.evaluate(() => window.__releaseStorageEvents());
    for (const tab of [tabA, tabB]) {
      await expect.poll(() => storedOutbox(tab, share.shareId)).toEqual([]);
      await expect(tab.locator('.share-comment-item')).toHaveCount(0);
      await expect(tab.locator('.share-sync-pill')).toHaveCount(0);
    }
    await tabB.screenshot({ path: path.join(SCREENSHOT_DIR, '35-deleted-in-other-tab-desktop-light.png'), animations: 'disabled' });
    await monitorA.assertClean('delete-edit-a');
    await monitorB.assertClean('delete-edit-b');
    await context.close();
  }

  // 19d. A late answer never brings back a deleted comment: the server applies tab A's edit, but its answer reaches
  //      tab A only after tab B deleted the comment, which both tabs already show as gone.
  {
    const share = addPaper('tok_late_answer_1234567', 'shr_lateanswer01', 'Late Answer Paper');
    const reviewer = seedParticipant(share, 'Late Answer Reviewer');
    const seededId = '19d19d19-19d1-419d-819d-19d19d19d19d';
    seedComment(share, reviewer, seededId, 'Seeded body');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    await rememberParticipant(context, share, reviewer);
    const tabA = await context.newPage();
    const tabB = await context.newPage();
    const monitorA = await attachMonitors(tabA);
    const monitorB = await attachMonitors(tabB);
    await openShare(tabA, 'tok_late_answer_1234567');
    await openShare(tabB, 'tok_late_answer_1234567');
    const seeded = tab => tab.locator(`.share-comment-item[data-comment="${seededId}"]`);
    const answers = await holdTabAnswers(tabA);
    await editCard(seeded(tabA), 'Edit answered late');
    await expect.poll(() => answers.held.answered).toBe(1);
    assert.equal(share.comments.get(seededId).body, 'Edit answered late', 'the server has the edit');
    await expect(seeded(tabB)).toContainText('Edit answered late');
    await seeded(tabB).getByRole('button', { name: 'Delete comment' }).click();
    await expect.poll(() => share.comments.get(seededId).deletedAt).toBeTruthy();
    for (const tab of [tabA, tabB]) await expect(tab.locator('.share-comment-item')).toHaveCount(0);
    await expect(tabA.locator('.share-sync-pill'), 'tab A still waits for its answer').toHaveCount(1);
    answers.release();
    await expect(tabA.locator('.share-sync-pill')).toHaveCount(0);
    assert.equal(await tabA.locator('.share-comment-item').count(), 0, 'the late answer does not bring the comment back');
    await expect.poll(() => storedOutbox(tabA, share.shareId)).toEqual([]);
    await monitorA.assertClean('late-answer-a');
    await monitorB.assertClean('late-answer-b');
    await context.close();
  }

  // 19e. The same when tab B's delete is older than tab A's edit but reaches the server after it: only the comment's
  //      deletion, not the time of the save confirmed last, tells tab A its answer is stale. Tab B's delete is held
  //      in its browser, and tab A does not see it before it edits.
  {
    const share = addPaper('tok_late_tombstone_12345', 'shr_latetomb01', 'Late Tombstone Paper');
    const reviewer = seedParticipant(share, 'Late Tombstone Reviewer');
    const seededId = '19e19e19-19e1-419e-819e-19e19e19e19e';
    seedComment(share, reviewer, seededId, 'Seeded body');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    await rememberParticipant(context, share, reviewer);
    const tabA = await context.newPage();
    const tabB = await context.newPage();
    await allowHoldingStorageEvents(tabA);
    const monitorA = await attachMonitors(tabA);
    const monitorB = await attachMonitors(tabB);
    await openShare(tabA, 'tok_late_tombstone_12345');
    await openShare(tabB, 'tok_late_tombstone_12345');
    const seeded = tab => tab.locator(`.share-comment-item[data-comment="${seededId}"]`);
    await tabA.evaluate(() => window.__holdStorageEvents());
    const deletes = await holdTabWrites(tabB);
    await seeded(tabB).getByRole('button', { name: 'Delete comment' }).click();
    await expect.poll(() => deletes.held.arrived).toBe(1);
    const answers = await holdTabAnswers(tabA);
    await editCard(seeded(tabA), 'Newer edit answered late');
    await expect.poll(() => answers.held.answered).toBe(1);
    assert.equal(share.comments.get(seededId).body, 'Newer edit answered late');
    deletes.release();
    await expect.poll(() => share.comments.get(seededId).deletedAt).toBeTruthy();
    await tabA.evaluate(() => window.__releaseStorageEvents());
    for (const tab of [tabA, tabB]) await expect(tab.locator('.share-comment-item')).toHaveCount(0);
    await expect(tabA.locator('.share-sync-pill'), 'tab A still waits for its answer').toHaveCount(1);
    answers.release();
    await expect(tabA.locator('.share-sync-pill')).toHaveCount(0);
    assert.equal(await tabA.locator('.share-comment-item').count(), 0, 'the late answer does not bring the comment back');
    await expect.poll(() => storedOutbox(tabA, share.shareId)).toEqual([]);
    await monitorA.assertClean('late-tombstone-a');
    await monitorB.assertClean('late-tombstone-b');
    await context.close();
  }

  // 20. A comment that leaves this tab's list and comes back keeps the text its editor kept after storage refused
  //     it: storage refuses tab A's edit, so tab A lets its queue go, tab B adopts it and confirms the comment,
  //     and tab A's next list is held, so the comment is briefly gone from tab A.
  {
    const share = addPaper('tok_remount_paper_12345', 'shr_remount01', 'Remount Paper');
    const reviewer = seedParticipant(share, 'Remount Reviewer');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    await rememberParticipant(context, share, reviewer);
    const tabA = await context.newPage();
    const tabB = await context.newPage();
    const monitorA = await attachMonitors(tabA);
    const monitorB = await attachMonitors(tabB);
    await openShare(tabA, 'tok_remount_paper_12345');
    await openShare(tabB, 'tok_remount_paper_12345');
    const release = holdWrites(share);
    await addPointComment(tabA, 'Pending from tab A', 0.3);
    await expect.poll(() => share.heldWrites).toBe(1);
    const cardA = tabA.locator('.share-comment-item').first();
    await refuseStorageWrites(tabA, 'Refused in tab A');
    await editCard(cardA, 'Refused in tab A, kept to copy');
    await expect(cardA.getByRole('alert')).toHaveText('Could not save');
    await expect.poll(() => share.heldWrites, { message: 'tab B adopts the queue and resends the create' }).toBe(2);
    const listsA = await holdLists(tabA);
    release();
    await expect.poll(() => liveComments(share, reviewer)[0]?.revision).toBe(1);
    await expect(tabA.locator('.share-comment-item')).toHaveCount(0);
    await expect.poll(() => listsA.held.arrived).toBeGreaterThan(0);
    listsA.release();
    await expect(tabA.locator('.share-comment-item textarea')).toHaveValue('Refused in tab A, kept to copy');
    await expect(tabB.locator('.share-sync-pill')).toHaveCount(0);
    await monitorA.assertClean('remount-a');
    await monitorB.assertClean('remount-b');
    await context.close();
  }

  // 21. The reviewer's own saves never stop a later edit: a second edit begun while the first was still saving
  //     builds on it once it lands. A comment list that lags never swallows a save: an edit back to text the
  //     list still shows is sent, and a delete right after the create is confirmed deletes the comment.
  {
    const share = addPaper('tok_own_edit_paper_1234', 'shr_ownedit01', 'Own Edit Paper');
    const reviewer = seedParticipant(share, 'Own Edit Reviewer');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    await rememberParticipant(context, share, reviewer);
    const page = await context.newPage();
    const monitor = await attachMonitors(page);
    await openShare(page, 'tok_own_edit_paper_1234');
    let release = holdWrites(share);
    await addPointComment(page, 'First text', 0.3);
    await expect.poll(() => share.heldWrites).toBe(1);
    const card = page.locator('.share-comment-item').first();
    await editCard(card, 'Second text');
    await card.getByRole('button', { name: 'Edit comment' }).click();
    await card.locator('textarea').fill('Third text');
    release();
    await expect.poll(() => liveComments(share, reviewer)[0]?.revision).toBe(2);
    await expect.poll(() => liveComments(share, reviewer)[0]?.body).toBe('Second text');
    await card.getByRole('button', { name: 'Save comment' }).click();
    await expect.poll(() => liveComments(share, reviewer)[0]?.body).toBe('Third text');
    await expect(card.locator('[role="alert"]')).toHaveCount(0);
    await expect(page.locator('.share-sync-pill')).toHaveCount(0);

    // 21a. The reviewer edits "Third text" back to "Second text" while a lagging list shows "Second text" again.
    const clientId = await card.getAttribute('data-comment');
    await card.getByRole('button', { name: 'Edit comment' }).click();
    await card.locator('textarea').fill('Second text');
    const lagging = await holdLists(page, list => ({
      ...list,
      comments: list.comments.map(comment => (comment.clientId === clientId ? { ...comment, body: 'Second text', revision: 2 } : comment)),
    }));
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect.poll(() => lagging.held.arrived).toBe(1);
    lagging.release();
    await expect(page.locator(`.note-tag[data-note="${clientId}"]`)).toHaveAttribute('title', 'Second text');
    await card.getByRole('button', { name: 'Save comment' }).click();
    await expect.poll(() => liveComments(share, reviewer)[0]?.body, { message: 'the save is sent' }).toBe('Second text');
    await expect.poll(() => storedOutbox(page, share.shareId)).toEqual([]);
    await expect(card).toContainText('Second text');
    await expect(card.locator('[role="alert"]')).toHaveCount(0);

    // 21b. Deleting a comment right after its create is confirmed deletes it on the server.
    share.writes.length = 0;
    release = holdWrites(share);
    await addPointComment(page, 'Deleted once confirmed', 0.6);
    await expect.poll(() => share.heldWrites).toBe(1);
    release();
    await expect.poll(() => liveComments(share, reviewer).some(comment => comment.body === 'Deleted once confirmed')).toBe(true);
    await expect(page.locator('.share-sync-pill')).toHaveCount(0);
    await page.locator('.share-comment-item', { hasText: 'Deleted once confirmed' }).getByRole('button', { name: 'Delete comment' }).click();
    await expect.poll(() => share.writes.map(write => `${write.method} ${write.query?.revision ?? ''}`.trim()).join(' | ')).toBe('PUT | DELETE 1');
    await expect.poll(() => liveComments(share, reviewer).map(comment => comment.body).join(' | ')).toBe('Second text');
    await expect.poll(() => storedOutbox(page, share.shareId)).toEqual([]);
    await expect(page.locator('.share-comment-item')).toHaveCount(1);
    await monitor.assertClean('own-edit');
    await context.close();
  }

  // 22. Text an editor kept after storage refused it survives closing and reopening the comments panel.
  {
    const share = addPaper('tok_panel_paper_1234567', 'shr_panel01', 'Panel Reopen Paper');
    const reviewer = seedParticipant(share, 'Panel Reviewer');
    seedComment(share, reviewer, '77777777-7777-4777-8777-777777777777', 'Seeded body');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    await rememberParticipant(context, share, reviewer);
    const page = await context.newPage();
    const monitor = await attachMonitors(page);
    await openShare(page, 'tok_panel_paper_1234567');
    await refuseStorageWrites(page, 'Refused before closing');
    const card = page.locator('.share-comment-item').first();
    await editCard(card, 'Refused before closing the panel');
    await expect(card.getByRole('alert')).toHaveText('Could not save');
    await page.getByRole('button', { name: 'Close comments' }).click();
    await expect(page.locator('.share-comment-item')).toHaveCount(0);
    await page.getByRole('button', { name: 'Show comments' }).click();
    await expect(page.locator('.share-comment-item textarea')).toHaveValue('Refused before closing the panel');
    await monitor.assertClean('panel-reopen');
    await context.close();
  }

  // 23. A saved or cancelled edit never comes back in an editor, even when the panel closes in the same task.
  {
    const share = addPaper('tok_saved_edit_paper_12', 'shr_savededit01', 'Saved Edit Paper');
    const reviewer = seedParticipant(share, 'Saved Edit Reviewer');
    const seededId = '88888888-8888-4888-8888-888888888888';
    seedComment(share, reviewer, seededId, 'Seeded body');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    await rememberParticipant(context, share, reviewer);
    const page = await context.newPage();
    const monitor = await attachMonitors(page);
    await openShare(page, 'tok_saved_edit_paper_12');
    const items = page.locator('.share-comment-item');

    const card = items.first();
    const clickThenClose = button => page.evaluate(name => {
      const editor = document.querySelector('.share-comment-item');
      [...editor.querySelectorAll('button')].find(item => item.textContent.trim() === name).click();
      document.querySelector('button[aria-label="Close comments"]').click();
    }, button);
    await card.getByRole('button', { name: 'Edit comment' }).click();
    await card.locator('textarea').fill('Saved as the panel closed');
    await clickThenClose('Save comment');
    await expect(items).toHaveCount(0);
    await expect.poll(() => share.comments.get(seededId)?.body).toBe('Saved as the panel closed');
    await page.getByRole('button', { name: 'Show comments' }).click();
    await expect(card).toContainText('Saved as the panel closed');
    await expect(card.locator('textarea')).toHaveCount(0);
    await card.getByRole('button', { name: 'Edit comment' }).click();
    await card.locator('textarea').fill('Cancelled as the panel closed');
    await clickThenClose('Cancel');
    await page.getByRole('button', { name: 'Show comments' }).click();
    await expect(card).toContainText('Saved as the panel closed');
    await expect(page.locator('.share-comment-item textarea')).toHaveCount(0);
    assert.equal(share.comments.get(seededId).body, 'Saved as the panel closed');
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '32-saved-edits-after-reopen-desktop-light.png'), animations: 'disabled' });
    await monitor.assertClean('saved-edit');
    await context.close();
  }

  // 24. Two tabs join at the same moment: both reviewers exist on the server, each comment is sent with its own
  //     reviewer's token, and both tabs show every comment and follow the reviewer stored last. Each tab's storage
  //     events are held, so neither sees the other join first.
  {
    const share = addPaper('tok_joins_paper_1234567', 'shr_joins01', 'Concurrent Joins Paper');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    const tabA = await context.newPage();
    const tabB = await context.newPage();
    await allowHoldingStorageEvents(tabA);
    await allowHoldingStorageEvents(tabB);
    const monitorA = await attachMonitors(tabA);
    const monitorB = await attachMonitors(tabB);
    await openShare(tabA, 'tok_joins_paper_1234567');
    await openShare(tabB, 'tok_joins_paper_1234567');
    await tabA.evaluate(() => window.__holdStorageEvents());
    await tabB.evaluate(() => window.__holdStorageEvents());
    for (const [tab, name, y] of [[tabA, 'Joined in A', 0.3], [tabB, 'Joined in B', 0.6]]) {
      await addPointComment(tab, `Comment by ${name}`, y);
      const dialog = tab.locator('dialog.share-dialog[open]');
      await dialog.getByLabel('Name').fill(name);
      await dialog.getByRole('button', { name: 'Continue' }).click();
      await expect(dialog).toBeHidden();
    }
    const joined = [...share.participants.values()];
    assert.equal(joined.length, 2, 'both reviewers exist on the server');
    for (const participant of joined) {
      await expect.poll(() => liveComments(share, participant).map(comment => comment.body)).toEqual([`Comment by ${participant.displayName}`]);
    }
    await tabA.evaluate(() => window.__releaseStorageEvents());
    await tabB.evaluate(() => window.__releaseStorageEvents());
    for (const tab of [tabA, tabB]) {
      await expect(tab.locator('.share-comment-item')).toHaveCount(2);
      for (const name of ['Joined in A', 'Joined in B']) await expect(tab.locator('.share-comment-item', { hasText: `Comment by ${name}` })).toHaveCount(1);
      await expect(tab.locator('.share-name-chip')).toContainText('Joined in B');
      await expect(tab.locator('.share-sync-pill')).toHaveCount(0);
    }
    // A comment of the earlier reviewer is still edited with its own token, from either tab.
    const [first] = joined;
    const firstComment = liveComments(share, first)[0];
    await editCard(tabB.locator(`.share-comment-item[data-comment="${firstComment.clientId}"]`), 'Edited from tab B');
    await expect.poll(() => share.comments.get(firstComment.clientId).body).toBe('Edited from tab B');
    assert.equal(share.comments.get(firstComment.clientId).participantId, first.participantId);
    await expect(tabA.locator(`.share-comment-item[data-comment="${firstComment.clientId}"]`)).toContainText('Edited from tab B');
    // Both reviewers are kept in storage for good.
    const known = await tabA.evaluate(prefix => Object.keys(localStorage).filter(key => key.startsWith(prefix)).length, `papilot-share:participant:${share.shareId}:`);
    assert.equal(known, 2);
    await monitorA.assertClean('joins-a');
    await monitorB.assertClean('joins-b');
    await context.close();
  }

  // 25. A tab follows the current reviewer stored by another tab: the name changes at once, and it shows and edits
  //     the comments of every reviewer this browser joined as, each with its own token.
  {
    const share = addPaper('tok_identity_paper_12345', 'shr_identity01', 'Identity Change Paper');
    const first = seedParticipant(share, 'First Reviewer');
    const second = seedParticipant(share, 'Second Reviewer');
    const firstId = '33333333-3333-4333-8333-333333333333';
    const secondId = '22222222-2222-4222-8222-222222222222';
    seedComment(share, first, firstId, 'Comment by the first reviewer');
    seedComment(share, second, secondId, 'Comment by the second reviewer');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    await rememberParticipant(context, share, first);
    const tabA = await context.newPage();
    const tabB = await context.newPage();
    const monitorA = await attachMonitors(tabA);
    const monitorB = await attachMonitors(tabB);
    await openShare(tabA, 'tok_identity_paper_12345');
    await openShare(tabB, 'tok_identity_paper_12345');
    await expect(tabB.locator('.share-comment-item')).toContainText(['Comment by the first reviewer']);

    // Another reviewer is stored in this browser, as a tab that joined does.
    await tabA.evaluate(([knownKey, currentKey, value]) => {
      localStorage.setItem(knownKey, value);
      localStorage.setItem(currentKey, value);
    }, [`papilot-share:participant:${share.shareId}:${second.participantId}`, `papilot-share:${share.shareId}`, JSON.stringify(second)]);
    await expect(tabB.locator('.share-name-chip')).toContainText('Second Reviewer');
    await expect(tabB.locator('.share-comment-item')).toContainText(['Comment by the first reviewer', 'Comment by the second reviewer']);
    await editCard(tabB.locator(`.share-comment-item[data-comment="${secondId}"]`), 'Edited by the second reviewer');
    await editCard(tabB.locator(`.share-comment-item[data-comment="${firstId}"]`), 'Edited by the first reviewer');
    await expect.poll(() => share.comments.get(secondId).body).toBe('Edited by the second reviewer');
    await expect.poll(() => share.comments.get(firstId).body).toBe('Edited by the first reviewer');
    // A new comment belongs to the current reviewer.
    await addPointComment(tabB, 'New comment by the second reviewer', 0.45);
    await expect.poll(() => liveComments(share, second).map(comment => comment.body).sort().join(' | '))
      .toBe('Edited by the second reviewer | New comment by the second reviewer');
    await expect(tabA.locator('.share-comment-item')).toHaveCount(3);
    await monitorA.assertClean('identity-a');
    await monitorB.assertClean('identity-b');
    await context.close();
  }

  // 26. An editor the reviewer opened but did not change never saves. Its draft follows the comment when another tab
  //     saves it, and closing or saving it sends nothing.
  {
    const share = addPaper('tok_untouched_paper_1234', 'shr_untouched01', 'Untouched Editor Paper');
    const reviewer = seedParticipant(share, 'Untouched Reviewer');
    const seededId = '77777777-7777-4777-8777-777777777777';
    seedComment(share, reviewer, seededId, 'Original body');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    await rememberParticipant(context, share, reviewer);
    const tabA = await context.newPage();
    const tabB = await context.newPage();
    await allowHoldingStorageEvents(tabA);
    const monitorA = await attachMonitors(tabA);
    const monitorB = await attachMonitors(tabB);
    await openShare(tabA, 'tok_untouched_paper_1234');
    await openShare(tabB, 'tok_untouched_paper_1234');
    const seeded = tab => tab.locator(`.share-comment-item[data-comment="${seededId}"]`);
    const stored = () => share.comments.get(seededId);

    // 26a. The comment's note card on the PDF.
    await tabA.locator(`.note-tag[data-note="${seededId}"]`).click();
    const noteCard = tabA.locator('.pdf-note-card');
    await noteCard.locator('.pdf-note-text').click();
    const noteInput = noteCard.locator('.pdf-note-input');
    await expect(noteInput).toHaveValue('Original body');
    await editCard(seeded(tabB), 'Saved in tab B');
    await expect.poll(() => stored().body).toBe('Saved in tab B');
    await expect.poll(() => storedOutbox(tabB, share.shareId)).toEqual([]);
    await expect(noteInput, 'the untouched draft follows the saved text').toHaveValue('Saved in tab B');
    let writes = share.writes.length;
    await tabA.locator('.share-header h1').click();
    await expect(noteInput).toHaveCount(0);
    await settleRequests(tabA);
    assert.equal(share.writes.length, writes, 'closing the untouched note card sends nothing');
    assert.equal(stored().body, 'Saved in tab B');
    assert.equal(stored().revision, 2);

    // 26b. The comment's editor in the comments panel.
    await seeded(tabA).getByRole('button', { name: 'Edit comment' }).click();
    const panelInput = seeded(tabA).locator('textarea');
    await expect(panelInput).toHaveValue('Saved in tab B');
    await editCard(seeded(tabB), 'Saved in tab B again');
    await expect.poll(() => stored().body).toBe('Saved in tab B again');
    await expect(panelInput, 'the untouched draft follows the saved text').toHaveValue('Saved in tab B again');
    writes = share.writes.length;
    await seeded(tabA).getByRole('button', { name: 'Save comment' }).click();
    await expect(panelInput).toHaveCount(0);
    await settleRequests(tabA);
    assert.equal(share.writes.length, writes, 'saving the untouched editor sends nothing');
    assert.equal(stored().body, 'Saved in tab B again');
    assert.equal(stored().revision, 3);

    // 26c. An untouched note card in a tab that has not yet seen another tab's save still sends nothing when it
    //      closes: tab A's storage events are held, so its card keeps showing the older text.
    await tabA.locator(`.note-tag[data-note="${seededId}"]`).click();
    await noteCard.locator('.pdf-note-text').click();
    await expect(noteInput).toHaveValue('Saved in tab B again');
    await tabA.evaluate(() => window.__holdStorageEvents());
    await editCard(seeded(tabB), 'Saved while tab A lagged');
    await expect.poll(() => stored().body).toBe('Saved while tab A lagged');
    await expect(noteInput, 'tab A has not seen the save').toHaveValue('Saved in tab B again');
    writes = share.writes.length;
    await tabA.locator('.share-header h1').click();
    await expect(noteInput).toHaveCount(0);
    await settleRequests(tabA);
    assert.equal(share.writes.length, writes, 'closing the untouched note card sends nothing');
    await tabA.evaluate(() => window.__releaseStorageEvents());
    await expect(seeded(tabA)).toContainText('Saved while tab A lagged');
    assert.equal(stored().body, 'Saved while tab A lagged');
    await monitorA.assertClean('untouched-editors-a');
    await monitorB.assertClean('untouched-editors-b');
    await context.close();
  }

  // 27. A tab adopts a queue written for a reviewer it never saw join, and confirms that reviewer with the server
  //     before sending. Tab B's storage events are held, so it learns that tab A joined only after A has closed.
  {
    const share = addPaper('tok_adopt_reviewer_12345', 'shr_adoptreviewer01', 'Adopted Reviewer Paper');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    const tabA = await context.newPage();
    const tabB = await context.newPage();
    await allowHoldingStorageEvents(tabB);
    const monitorA = await attachMonitors(tabA);
    const monitorB = await attachMonitors(tabB);
    await openShare(tabA, 'tok_adopt_reviewer_12345');
    await openShare(tabB, 'tok_adopt_reviewer_12345');
    await tabB.evaluate(() => window.__holdStorageEvents());

    // Tab A's create never leaves the browser: it closes with the comment still unsaved.
    const tabAWrites = await holdTabWrites(tabA);
    await addPointComment(tabA, 'Written right after joining', 0.3);
    const nameDialog = tabA.locator('dialog.share-dialog[open]');
    await nameDialog.getByLabel('Name').fill('Joined in tab A');
    await nameDialog.getByRole('button', { name: 'Continue' }).click();
    await expect.poll(() => tabAWrites.held.arrived).toBe(1);
    const [joined] = share.participants.values();
    await expect(tabB.locator('.share-comment-item'), 'tab B has not seen the comment').toHaveCount(0);
    await monitorA.assertClean('adopted-reviewer-a');
    await tabA.close();

    await tabB.evaluate(() => window.__releaseStorageEvents());
    await expect.poll(() => liveComments(share, joined).map(comment => comment.body), { message: 'tab B sends the comment' }).toEqual(['Written right after joining']);
    await expect.poll(() => storedOutbox(tabB, share.shareId)).toEqual([]);
    await expect(tabB.locator('.share-sync-pill')).toHaveCount(0);
    await expect(tabB.locator('.share-name-chip')).toContainText('Joined in tab A');
    assert.equal(share.writes.length, 1, 'sent once, by tab B');
    await monitorB.assertClean('adopted-reviewer-b');
    await context.close();
  }

  // 29. A slow first comment list is fetched once, and the tab can comment while it loads.
  {
    const share = addPaper('tok_slow_list_paper_1234', 'shr_slowlist01', 'Slow List Paper');
    const reviewer = seedParticipant(share, 'Slow List Reviewer');
    seedComment(share, reviewer, '11111111-1111-4111-8111-111111111111', 'Seeded body');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    await rememberParticipant(context, share, reviewer);
    const page = await context.newPage();
    const monitor = await attachMonitors(page);
    let listRequests = 0;
    page.on('request', request => {
      if (new URL(request.url()).pathname === '/api/s/comments') listRequests += 1;
    });
    const lists = await holdLists(page);
    await page.goto(`${origin}/s/#tok_slow_list_paper_1234`);
    await expect(page.locator('.pdf-container .textLayer span').first()).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('.pdf-rail')).toHaveCount(1);
    await expect.poll(() => lists.held.arrived).toBe(1);
    lists.release();
    await expect(page.locator('.share-comment-item')).toContainText(['Seeded body']);
    await settleRequests(page);
    assert.equal(listRequests, 1, 'one list request');
    await monitor.assertClean('slow-list');
    await context.close();
  }

  // 19f. A comment deleted in another tab never stays editable where the comment list fails to load: the deletion
  //      removes it at once, whatever the list says. An edit or delete begun before the tab hears of the deletion is
  //      not applied and the tab says the comment was already deleted, instead of dropping the change silently.
  //      Tab A's storage events are held for the second part. A list that lags the deletion never brings it back.
  {
    const share = addPaper('tok_deleted_failing_list1', 'shr_delfail01', 'Deleted While Lists Fail Paper');
    const reviewer = seedParticipant(share, 'Failing List Reviewer');
    const ids = ['19f19f19-19f1-419f-819f-19f19f19f101', '19f19f19-19f1-419f-819f-19f19f19f102', '19f19f19-19f1-419f-819f-19f19f19f103', '19f19f19-19f1-419f-819f-19f19f19f104'];
    for (const [index, id] of ids.entries()) seedComment(share, reviewer, id, `Seeded body ${index + 1}`);
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    await rememberParticipant(context, share, reviewer);
    const tabA = await context.newPage();
    const tabB = await context.newPage();
    await allowHoldingStorageEvents(tabA);
    const monitorA = await attachMonitors(tabA);
    const monitorB = await attachMonitors(tabB);
    await openShare(tabA, 'tok_deleted_failing_list1');
    await openShare(tabB, 'tok_deleted_failing_list1');
    const card = (tab, id) => tab.locator(`.share-comment-item[data-comment="${id}"]`);
    const deleted = id => expect.poll(() => share.comments.get(id).deletedAt).toBeTruthy();
    const notice = tabA.locator('.share-banner', { hasText: 'This comment was already deleted.' });
    await expect(tabA.locator('.share-comment-item')).toHaveCount(4);
    share.failCommentsList = true;

    // 19f-a. Tab A hears of the deletion, and its comment list fails.
    await card(tabB, ids[0]).getByRole('button', { name: 'Delete comment' }).click();
    await deleted(ids[0]);
    await expect.poll(() => storedOutbox(tabB, share.shareId)).toEqual([]);
    // Tab B's delete is no longer pending anywhere, so only the deletion keeps the comment out of tab A's list.
    await expect(tabA.locator('.share-sync-pill')).toHaveCount(0);
    await expect(tabA.locator('.share-comments-error')).toContainText('Could not load your comments.');
    await expect(card(tabA, ids[0]), 'the deleted comment leaves the list that failed to load').toHaveCount(0);
    await expect(tabA.locator('.share-comment-item')).toHaveCount(3);

    // 19f-b. Tab A has not heard of the deletion yet when it edits or deletes the comment.
    await tabA.evaluate(() => window.__holdStorageEvents());
    for (const id of ids.slice(1, 3)) {
      await card(tabB, id).getByRole('button', { name: 'Delete comment' }).click();
      await deleted(id);
    }
    await expect.poll(() => storedOutbox(tabB, share.shareId)).toEqual([]);
    const writes = share.writes.length;
    await expect(card(tabA, ids[1])).toContainText('Seeded body 2');
    await editCard(card(tabA, ids[1]), 'Edited after the delete');
    await expect(notice).toBeVisible();
    await expect(card(tabA, ids[1])).toHaveCount(0);
    await tabA.screenshot({ path: path.join(SCREENSHOT_DIR, '38-edit-deleted-comment-desktop-light.png'), animations: 'disabled' });
    await notice.getByRole('button', { name: 'Close' }).click();
    await expect(notice).toHaveCount(0);
    await card(tabA, ids[2]).getByRole('button', { name: 'Delete comment' }).click();
    await expect(notice).toBeVisible();
    await expect(card(tabA, ids[2])).toHaveCount(0);
    await settleRequests(tabA);
    assert.equal(share.writes.length, writes, 'tab A sends nothing for comments already deleted');
    assert.deepEqual(await storedOutbox(tabA, share.shareId), []);
    await tabA.evaluate(() => window.__releaseStorageEvents());
    await settleRequests(tabA);
    await expect(tabA.locator('.share-comments-error')).toBeVisible();
    await expect(tabA.locator('.share-comment-item')).toHaveCount(1);

    // 19f-c. Tab A's lists lag the deletion: each still has the comment, and the first is answered only after the
    //        deletion reached tab A.
    share.failCommentsList = false;
    const stale = (({ participantId: _p, deletedAt: _d, ...rest }) => rest)(share.comments.get(ids[3]));
    let answerList;
    const firstList = new Promise(resolve => { answerList = resolve; });
    const lists = { arrived: 0 };
    await tabA.route(url => url.pathname === '/api/s/comments', async route => {
      lists.arrived += 1;
      const response = await route.fetch();
      await firstList;
      const list = await response.json();
      await route.fulfill({ response, json: { ...list, comments: [...list.comments.filter(comment => comment.clientId !== ids[3]), stale] } });
    });
    await tabA.locator('.share-comments-error').getByRole('button', { name: 'Try again' }).click();
    await expect.poll(() => lists.arrived).toBe(1);
    await card(tabB, ids[3]).getByRole('button', { name: 'Delete comment' }).click();
    await deleted(ids[3]);
    await expect.poll(() => storedOutbox(tabB, share.shareId)).toEqual([]);
    await expect(tabA.locator('.share-sync-pill')).toHaveCount(0);
    await expect(card(tabA, ids[3])).toHaveCount(0);
    answerList();
    await expect(tabA.locator('.share-comments-error')).toHaveCount(0);
    await expect.poll(() => lists.arrived, { message: 'the deletion reloads the list again' }).toBeGreaterThanOrEqual(2);
    await settleRequests(tabA);
    await expect(tabA.locator('.share-comment-item'), 'a lagging list does not bring the deleted comment back').toHaveCount(0);
    await monitorA.assertClean('deleted-failing-list-a');
    await monitorB.assertClean('deleted-failing-list-b');
    await context.close();
  }

  // 30. An editor that leaves and comes back still tells an untouched draft from a changed one, so it never saves
  //     the text it began from over a newer save.
  {
    const share = addPaper('tok_note_remount_1234567', 'shr_noteremount01', 'Note Remount Paper');
    const reviewer = seedParticipant(share, 'Note Remount Reviewer');
    const seededId = '12121212-1212-4121-8121-121212121212';
    seedComment(share, reviewer, seededId, 'Original body');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    await rememberParticipant(context, share, reviewer);
    const tabA = await context.newPage();
    const monitorA = await attachMonitors(tabA);
    await openShare(tabA, 'tok_note_remount_1234567');
    const seeded = tab => tab.locator(`.share-comment-item[data-comment="${seededId}"]`);
    const stored = () => share.comments.get(seededId);
    const noteCard = tabA.locator('.pdf-note-card');
    const noteInput = noteCard.locator('.pdf-note-input');

    // 30a. The note card on the PDF. Tab B's new comment is shown in tab A while it saves, and tab A opens its note
    //      card without changing it. When tab B confirms the comment, its entry leaves storage while tab A's next
    //      list is held, so the comment leaves tab A and comes back with the text tab B saved last.
    const tabB = await context.newPage();
    await openShare(tabB, 'tok_note_remount_1234567');
    const release = holdWrites(share);
    await addPointComment(tabB, 'Created in tab B', 0.6);
    await expect.poll(() => share.heldWrites).toBe(1);
    const createdId = await tabB.locator('.share-comment-item', { hasText: 'Created in tab B' }).getAttribute('data-comment');
    await tabA.locator(`.note-tag[data-note="${createdId}"]`).click();
    await noteCard.locator('.pdf-note-text').click();
    await expect(noteInput).toHaveValue('Created in tab B');
    await editCard(tabB.locator(`.share-comment-item[data-comment="${createdId}"]`), 'Edited in tab B');
    await expect(noteInput, 'the untouched draft follows the newer text').toHaveValue('Edited in tab B');
    const lists = await holdLists(tabA);
    release();
    await expect.poll(() => share.comments.get(createdId)?.body).toBe('Edited in tab B');
    await expect.poll(() => storedOutbox(tabB, share.shareId)).toEqual([]);
    await expect(noteInput, 'the comment leaves tab A until its list loads').toHaveCount(0);
    await expect.poll(() => lists.held.arrived).toBeGreaterThan(0);
    lists.release();
    await expect(noteInput, 'the untouched draft comes back with the newer text').toHaveValue('Edited in tab B');
    let writes = share.writes.length;
    await tabA.locator('.share-header h1').click();
    await expect(noteInput).toHaveCount(0);
    await settleRequests(tabA);
    assert.equal(share.writes.length, writes, 'closing the untouched note card sends nothing');
    assert.equal(share.comments.get(createdId).body, 'Edited in tab B');
    await tabB.close();

    // 30b. The editor in the comments panel: it is left open while the panel is closed, and the comment is
    //      changed on the PDF meanwhile.
    await seeded(tabA).getByRole('button', { name: 'Edit comment' }).click();
    await expect(seeded(tabA).locator('textarea')).toHaveValue('Original body');
    await tabA.getByRole('button', { name: 'Close comments' }).click();
    await expect(seeded(tabA)).toHaveCount(0);
    await tabA.locator(`.note-tag[data-note="${seededId}"]`).click();
    await noteCard.locator('.pdf-note-text').click();
    await noteInput.fill('Changed on the PDF');
    await tabA.locator('.share-header h1').click();
    await expect.poll(() => stored().body).toBe('Changed on the PDF');
    await tabA.getByRole('button', { name: 'Show comments' }).click();
    await expect(seeded(tabA).locator('textarea'), 'the untouched draft follows the newer text').toHaveValue('Changed on the PDF');
    writes = share.writes.length;
    await seeded(tabA).getByRole('button', { name: 'Save comment' }).click();
    await expect(seeded(tabA).locator('textarea')).toHaveCount(0);
    await settleRequests(tabA);
    assert.equal(share.writes.length, writes, 'saving the untouched editor sends nothing');
    assert.equal(stored().body, 'Changed on the PDF');
    await expect(seeded(tabA)).toContainText('Changed on the PDF');
    await monitorA.assertClean('note-remount');
    await context.close();
  }

  // 31. A tab adopts a queue left by a closed tab after a newer edit of the same comment has saved: the older entry
  //     is dropped, never sent over the newer text. Tab A's edit never leaves its browser, and tab A does not see
  //     tab B's save before it closes, so only adoption can drop it.
  {
    const share = addPaper('tok_superseded_paper_1234', 'shr_superseded01', 'Superseded Entry Paper');
    const reviewer = seedParticipant(share, 'Superseded Reviewer');
    const seededId = '31313131-3131-4313-8313-313131313131';
    seedComment(share, reviewer, seededId, 'Seeded body');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    await rememberParticipant(context, share, reviewer);
    const tabA = await context.newPage();
    const tabB = await context.newPage();
    await allowHoldingStorageEvents(tabA);
    const monitorB = await attachMonitors(tabB);
    await openShare(tabA, 'tok_superseded_paper_1234');
    await openShare(tabB, 'tok_superseded_paper_1234');
    const seeded = tab => tab.locator(`.share-comment-item[data-comment="${seededId}"]`);
    const tabAWrites = await holdTabWrites(tabA);
    await editCard(seeded(tabA), 'Older edit from tab A');
    await expect.poll(() => tabAWrites.held.arrived).toBe(1);
    await expect(seeded(tabB)).toContainText('Older edit from tab A');
    await tabA.evaluate(() => window.__holdStorageEvents());

    await editCard(seeded(tabB), 'Final');
    await expect.poll(() => share.comments.get(seededId).body).toBe('Final');
    await expect(seeded(tabB)).toContainText('Final');
    await expect(tabB.locator('.share-sync-pill')).toHaveCount(0);
    assert.equal((await storedOutbox(tabB, share.shareId)).length, 1, 'tab A\'s older entry is still queued');
    const orphan = await queueWithEntries(tabA, share.shareId);
    await tabA.close();

    await queueAdopted(tabB, orphan);
    await expect.poll(() => storedOutbox(tabB, share.shareId)).toEqual([]);
    assert.equal(share.comments.get(seededId).body, 'Final');
    assert.equal(share.comments.get(seededId).revision, 2);
    assert.equal(share.writes.length, 1, 'only tab B\'s save is sent');
    await expect(seeded(tabB)).toContainText('Final');
    await expect(tabB.locator('.share-sync-pill')).toHaveCount(0);
    await monitorB.assertClean('superseded-adoption');
    await context.close();
  }

  // 32. A page the browser keeps in its back/forward cache lets its queue go: another tab adopts and sends it. Back
  //     again, the page starts a new queue under a new lock and keeps saving. Playwright turns the cache off by
  //     default, so this runs in a browser launched with it on, and checks that the page really was cached.
  {
    const cachingBrowser = await chromium.launch({
      channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome',
      headless: true,
      ignoreDefaultArgs: ['--disable-back-forward-cache'],
    });
    try {
      const share = addPaper('tok_bfcache_paper_123456', 'shr_bfcache01', 'Back Forward Cache Paper');
      const reviewer = seedParticipant(share, 'Cached Reviewer');
      const seededId = '32323232-3232-4323-8323-323232323232';
      seedComment(share, reviewer, seededId, 'Seeded body');
      const context = await cachingBrowser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
      await rememberParticipant(context, share, reviewer);
      await context.addInitScript(() => {
        window.__pageTransitions = [];
        for (const type of ['pagehide', 'pageshow']) window.addEventListener(type, event => window.__pageTransitions.push(`${type}:${event.persisted}`));
      });
      const tabA = await context.newPage();
      const tabB = await context.newPage();
      const monitorB = await attachMonitors(tabB);
      await openShare(tabA, 'tok_bfcache_paper_123456');
      await openShare(tabB, 'tok_bfcache_paper_123456');
      const seeded = tab => tab.locator(`.share-comment-item[data-comment="${seededId}"]`);
      await expect.poll(() => heldQueueLocks(tabB, share.shareId).then(names => names.length)).toBe(2);
      const before = await heldQueueLocks(tabB, share.shareId);

      // Tab A's save fails for now and stays in its queue.
      share.failNextWrite = true;
      await editCard(seeded(tabA), 'Edited before leaving');
      await expect(tabA.locator('.share-sync-pill')).toContainText('Save failed');
      await expect(seeded(tabB)).toContainText('Edited before leaving');

      // The mock server runs in this process, so every write counted from here on succeeds.
      const cachedQueue = await queueWithEntries(tabA, share.shareId);
      await tabA.goto(`${origin}/s/elsewhere`);
      const failedWrites = share.writes.length;
      share.failNextWrite = false;
      await expect.poll(() => share.comments.get(seededId).body, { message: 'tab B adopts the cached tab\'s queue and sends it' }).toBe('Edited before leaving');
      await queueAdopted(tabB, cachedQueue);
      await expect.poll(() => storedOutbox(tabB, share.shareId)).toEqual([]);
      assert.equal((await heldQueueLocks(tabB, share.shareId)).length, 1, 'the cached tab holds no lock');
      await expect(tabB.locator('.share-sync-pill')).toHaveCount(0);

      await tabA.goBack({ waitUntil: 'commit' });
      await expect.poll(() => tabA.evaluate(() => window.__pageTransitions.join(' '))).toBe('pageshow:false pagehide:true pageshow:true');
      await expect.poll(() => heldQueueLocks(tabB, share.shareId).then(names => names.length), { message: 'tab A starts a new queue' }).toBe(2);
      const after = await heldQueueLocks(tabB, share.shareId);
      assert.equal(after.filter(name => before.includes(name)).length, 1, 'tab A\'s new queue is not its old one');
      await expect(seeded(tabA)).toContainText('Edited before leaving');
      await editCard(seeded(tabA), 'Edited after coming back');
      await expect.poll(() => share.comments.get(seededId).body).toBe('Edited after coming back');
      await expect(seeded(tabB)).toContainText('Edited after coming back');
      await queuesSettled(tabB, share.shareId);
      assert.equal(share.writes.length - failedWrites, 2, 'each edit is sent once when writes succeed');
      await expect(tabA.locator('.share-sync-pill')).toHaveCount(0);
      await monitorB.assertClean('back-forward-cache');
      await context.close();

      // 32b–32d. A join or rename answered while the page is in the back/forward cache still belongs to the paper:
      //          the page back from the cache, with its new queue, stores the reviewer or name, closes the name
      //          dialog and saves the comment that waited for it. Each request is held on the server until released.
      const cachedContext = async () => {
        const cached = await cachingBrowser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
        await cached.addInitScript(() => {
          window.__pageTransitions = [];
          for (const type of ['pagehide', 'pageshow']) window.addEventListener(type, event => window.__pageTransitions.push(`${type}:${event.persisted}`));
        });
        return cached;
      };
      const cameBackFromCache = page => expect.poll(() => page.evaluate(() => window.__pageTransitions.join(' ')), { message: 'the page came back from the back/forward cache' })
        .toBe('pageshow:false pagehide:true pageshow:true');
      const answers = request => state.answered.filter(answer => answer === request).length;
      const joinsAnswered = () => answers('POST /api/s/participants');
      const startJoin = async (page, name, body) => {
        await addPointComment(page, body, 0.3);
        const dialog = page.locator('dialog.share-dialog[open]');
        await dialog.getByLabel('Name').fill(name);
        await dialog.getByRole('button', { name: 'Continue' }).click();
        await expect(dialog.getByRole('button', { name: 'Saving…' })).toBeDisabled();
        return dialog;
      };

      // 32b. The join is answered while the page is away.
      {
        const paper = addPaper('tok_bfcache_join_early_12', 'shr_bfjoinearly01', 'Join Answered Away Paper');
        const cached = await cachedContext();
        const tab = await cached.newPage();
        const monitor = await attachMonitors(tab);
        await openShare(tab, 'tok_bfcache_join_early_12');
        const release = holdJoins(paper);
        const dialog = await startJoin(tab, 'Away Reviewer', 'Waiting for my name');
        await expect.poll(() => paper.heldJoins).toBe(1);
        const answered = joinsAnswered();
        await tab.goto(`${origin}/s/elsewhere`);
        release();
        await expect.poll(joinsAnswered).toBe(answered + 1);
        await tab.goBack({ waitUntil: 'commit' });
        await cameBackFromCache(tab);
        await expect(dialog).toHaveCount(0);
        await expect.poll(() => [...paper.comments.values()].map(comment => comment.body)).toEqual(['Waiting for my name']);
        await expect(tab.locator('.share-comment-item')).toContainText(['Waiting for my name']);
        await expect(tab.locator('.share-name-chip')).toContainText('Away Reviewer');
        await expect(tab.locator('.share-sync-pill')).toHaveCount(0);
        await expect.poll(() => storedOutbox(tab, paper.shareId)).toEqual([]);
        assert.equal(paper.joins, 1, 'joined once');
        assert.equal(paper.participants.size, 1);
        await monitor.assertClean('bfcache-join-early');
        await cached.close();
      }

      // 32c. The page comes back before the join is answered, and the reviewer presses Continue again.
      {
        const paper = addPaper('tok_bfcache_join_late_123', 'shr_bfjoinlate01', 'Join Answered Back Paper');
        const cached = await cachedContext();
        const tab = await cached.newPage();
        const monitor = await attachMonitors(tab);
        await openShare(tab, 'tok_bfcache_join_late_123');
        const release = holdJoins(paper);
        const dialog = await startJoin(tab, 'Returning Reviewer', 'Saved after coming back');
        await expect.poll(() => paper.heldJoins).toBe(1);
        await tab.goto(`${origin}/s/elsewhere`);
        await tab.goBack({ waitUntil: 'commit' });
        await cameBackFromCache(tab);
        await expect.poll(() => heldQueueLocks(tab, paper.shareId).then(names => names.length), { message: 'the page writes a new queue' }).toBe(1);
        await expect(dialog.getByRole('button', { name: 'Saving…' }), 'the join in flight is still shown').toBeDisabled();
        await dialog.locator('form').evaluate(form => form.requestSubmit());
        release();
        await expect(dialog).toHaveCount(0);
        await expect.poll(() => [...paper.comments.values()].map(comment => comment.body)).toEqual(['Saved after coming back']);
        await expect(tab.locator('.share-name-chip')).toContainText('Returning Reviewer');
        await expect(tab.locator('.share-sync-pill')).toHaveCount(0);
        await addPointComment(tab, 'A second comment', 0.5);
        await expect.poll(() => paper.comments.size).toBe(2);
        await expect(tab.locator('dialog.share-dialog[open]')).toHaveCount(0);
        assert.equal(paper.joins, 1, 'joined once');
        assert.equal(paper.participants.size, 1);
        await monitor.assertClean('bfcache-join-late');
        await cached.close();
      }

      // 32e. The join is answered while the page is away and closes the name dialog once the page is back, but the
      //      browser then refuses the page its new lock: the comment that waited for the name goes back to its
      //      composer with the read-only notice. The lock request waits until the test rejects it.
      {
        const paper = addPaper('tok_bfcache_join_nolock1', 'shr_bfjoinnolock01', 'Join Without Lock Paper');
        const cached = await cachedContext();
        await cached.addInitScript(() => {
          const request = LockManager.prototype.request;
          LockManager.prototype.request = function (...args) {
            if (!window.__refuseLocks) return request.apply(this, args);
            return new Promise((_, reject) => { window.__rejectLock = () => reject(new DOMException('Locks are blocked', 'SecurityError')); });
          };
        });
        const tab = await cached.newPage();
        const monitor = await attachMonitors(tab);
        await openShare(tab, 'tok_bfcache_join_nolock1');
        const release = holdJoins(paper);
        const dialog = await startJoin(tab, 'Lockless Reviewer', 'Waiting without a lock');
        await expect.poll(() => paper.heldJoins).toBe(1);
        await tab.evaluate(() => { window.__refuseLocks = true; });
        const answered = joinsAnswered();
        await tab.goto(`${origin}/s/elsewhere`);
        release();
        await expect.poll(joinsAnswered).toBe(answered + 1);
        await tab.goBack({ waitUntil: 'commit' });
        await cameBackFromCache(tab);
        await expect.poll(() => tab.evaluate(() => typeof window.__rejectLock), { message: 'the page asks for its new lock' }).toBe('function');
        await expect(dialog).toHaveCount(0);
        await tab.evaluate(() => window.__rejectLock());
        const composer = tab.locator('.pdf-note-card.pdf-note-compose');
        await expect(composer.locator('.pdf-note-input')).toHaveValue('Waiting without a lock');
        await expect(composer).toContainText(NO_LOCKS);
        await expect(tab.locator('.share-banner', { hasText: NO_LOCKS })).toBeVisible();
        await settleRequests(tab);
        assert.equal(paper.comments.size, 0, 'nothing is saved');
        assert.deepEqual(await storedOutbox(tab, paper.shareId), []);
        await monitor.assertClean('bfcache-join-no-lock');
        await cached.close();
      }

      // 32d. A rename answered while the page is away shows the new name once the page is back.
      {
        const paper = addPaper('tok_bfcache_rename_12345', 'shr_bfrename01', 'Rename Answered Away Paper');
        const renamer = seedParticipant(paper, 'Old Name');
        const cached = await cachedContext();
        await rememberParticipant(cached, paper, renamer);
        const tab = await cached.newPage();
        const monitor = await attachMonitors(tab);
        await openShare(tab, 'tok_bfcache_rename_12345');
        await expect(tab.locator('.share-name-chip')).toContainText('Old Name');
        const release = holdWrites(paper);
        const dialog = tab.locator('dialog.share-dialog[open]');
        await tab.getByRole('button', { name: 'Change your name' }).click();
        await dialog.getByLabel('Name').fill('New Name');
        await dialog.getByRole('button', { name: 'Save name' }).click();
        await expect.poll(() => paper.heldWrites).toBe(1);
        const renamed = answers('PATCH /api/s/participants/me');
        await tab.goto(`${origin}/s/elsewhere`);
        release();
        await expect.poll(() => answers('PATCH /api/s/participants/me')).toBe(renamed + 1);
        assert.equal(paper.participants.get(renamer.participantToken).displayName, 'New Name');
        await tab.goBack({ waitUntil: 'commit' });
        await cameBackFromCache(tab);
        await expect(dialog).toHaveCount(0);
        await expect(tab.locator('.share-name-chip')).toContainText('New Name');
        const storedName = await tab.evaluate(key => JSON.parse(localStorage.getItem(key)).displayName, `papilot-share:${paper.shareId}`);
        assert.equal(storedName, 'New Name');
        await monitor.assertClean('bfcache-rename');
        await cached.close();
      }
    } finally {
      await cachingBrowser.close();
    }
  }

  // Assert no link token EVER appeared in any query string.
  for (const qs of seenQueryStrings) {
    assert.ok(!qs.includes('tok_'), `Link token must never appear in query string: ${qs}`);
    assert.ok(!qs.includes('ptok_'), `Participant token must never appear in query string: ${qs}`);
  }

  console.log('PASS: Share reviewer viewer verified across desktop/mobile, light/dark, CJK/embedded fonts, offline retry, 409 rebase (latest save wins), independent tabs with per-tab queues, adoption of closed tabs\' queues, concurrent joins, superseded entries, late answers after a delete, back/forward cache (also during a join or rename), no Web Locks, earlier version, all states, and zero CSP violations');
} finally {
  await browser.close();
  await app.close();
}
