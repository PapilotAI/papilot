import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';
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

// Outbox entries the viewer keeps in localStorage for a share, one key per comment.
const storedOutbox = (page, shareId) => page.evaluate(prefix => Object.keys(localStorage)
  .filter(key => key.startsWith(prefix))
  .map(key => localStorage.getItem(key)), `papilot-share:outbox:${shareId}:`);

function holdWrites(share) {
  let release;
  share.writeGate = new Promise(resolve => { release = resolve; });
  return () => {
    share.writeGate = null;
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

// Seeds a stored outbox entry, as if an earlier visit left a comment unsaved.
async function rememberOutboxEntry(context, share, participant, entry) {
  await context.addInitScript(([key, value]) => {
    if (!localStorage.getItem(key)) localStorage.setItem(key, value);
  }, [`papilot-share:outbox:${share.shareId}:${participant.participantId}:${entry.clientId}`, JSON.stringify(entry)]);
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

const outboxKey = (share, participant, clientId) => `papilot-share:outbox:${share.shareId}:${participant.participantId}:${clientId}`;

const STORAGE_FULL = "This browser can't save your comments right now. Free up storage and reload to keep commenting.";
const EDITING_ELSEWHERE = 'Your comments are open in another tab.';
const editingElsewhere = page => page.locator('.share-banner', { hasText: EDITING_ELSEWHERE });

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

// Lets a test hold when this tab learns that its editor lock was stolen: `__holdLockLoss` holds the rejection, as a
// suspended tab learns of it only when it runs again.
async function allowHoldingLocks(page) {
  await page.addInitScript(() => {
    const request = LockManager.prototype.request;
    let gate = null;
    window.__holdLockLoss = () => {
      let release;
      gate = new Promise(resolve => { release = resolve; });
      window.__releaseLockLoss = () => {
        gate = null;
        release();
      };
    };
    LockManager.prototype.request = function (name, options, callback) {
      return request.call(this, name, options, callback).catch(async error => {
        if (gate) await gate;
        throw error;
      });
    };
  });
}

// Lets a test hold the messages this tab receives from the share's other tabs, as an unresponsive tab never answers.
async function allowHoldingEditorMessages(page) {
  await page.addInitScript(() => {
    const queue = [];
    let holding = false;
    window.__holdEditorMessages = () => { holding = true; };
    window.__releaseEditorMessages = () => {
      holding = false;
      for (const run of queue.splice(0)) run();
    };
    const descriptor = Object.getOwnPropertyDescriptor(BroadcastChannel.prototype, 'onmessage');
    Object.defineProperty(BroadcastChannel.prototype, 'onmessage', {
      configurable: true,
      get() { return descriptor.get.call(this); },
      set(listener) {
        descriptor.set.call(this, listener && (event => (holding ? queue.push(() => listener.call(this, event)) : listener.call(this, event))));
      },
    });
  });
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

async function openShare(page, token) {
  await page.goto(`${origin}/s/#${token}`, { waitUntil: 'networkidle' });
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

  // 6. Only one tab per share edits. A second tab shows the review read-only with a notice and follows the
  //    editor's saves; "Use here" moves editing there, and the old tab stops sending at once.
  {
    const share = addPaper('tok_tabs_paper_12345678', 'shr_tabs01', 'Two Tabs Paper');
    const reviewer = seedParticipant(share, 'Tab Reviewer');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    await rememberParticipant(context, share, reviewer);
    const tabA = await context.newPage();
    const tabB = await context.newPage();
    const monitorA = await attachMonitors(tabA);
    const monitorB = await attachMonitors(tabB);
    const sentA = countWrites(tabA);
    await openShare(tabA, 'tok_tabs_paper_12345678');
    await openShare(tabB, 'tok_tabs_paper_12345678');
    await expect(editingElsewhere(tabB)).toBeVisible();
    await expect(editingElsewhere(tabA)).toHaveCount(0);
    await expect(tabB.locator('.pdf-rail')).toHaveCount(0);
    await expect(tabB.getByRole('button', { name: 'Change your name' })).toBeDisabled();
    await expect(tabB.locator('.share-sync-pill')).toHaveCount(0);

    // 6a. The waiting tab follows the editor's new comments and edits.
    await addPointComment(tabA, 'Written in tab A', 0.2);
    await expect(tabB.locator('.share-comment-item')).toContainText(['Written in tab A']);
    await expect(tabB.locator('.share-comment-item').getByRole('button', { name: 'Edit comment' })).toHaveCount(0);
    await editCard(tabA.locator('.share-comment-item').first(), 'Edited in tab A');
    await expect.poll(() => liveComments(share, reviewer)[0]?.body).toBe('Edited in tab A');
    await expect(tabB.locator('.share-comment-item').first()).toContainText('Edited in tab A');
    await expect(tabB.locator('.share-comment-sync')).toHaveCount(0);
    await tabB.screenshot({ path: path.join(SCREENSHOT_DIR, '33-editing-elsewhere-desktop-light.png'), animations: 'disabled' });
    await tabB.getByRole('button', { name: 'Switch to dark theme' }).click();
    await tabB.screenshot({ path: path.join(SCREENSHOT_DIR, '33-editing-elsewhere-desktop-dark.png'), animations: 'disabled' });
    await tabB.setViewportSize({ width: 390, height: 844 });
    await expect(editingElsewhere(tabB)).toBeVisible();
    await expect(tabB.locator('.note-tag')).toBeVisible();
    await tabB.screenshot({ path: path.join(SCREENSHOT_DIR, '34-editing-elsewhere-phone-dark.png'), animations: 'disabled' });
    await tabB.getByRole('button', { name: 'Switch to light theme' }).click();
    await tabB.screenshot({ path: path.join(SCREENSHOT_DIR, '34-editing-elsewhere-phone-light.png'), animations: 'disabled' });
    await tabB.setViewportSize({ width: 1280, height: 860 });

    // 6b. A save tab A could not send yet moves with editing: tab B sends it, and tab A sends nothing more.
    share.failNextWrite = true;
    await addPointComment(tabA, 'Queued in tab A', 0.4);
    await expect(tabA.locator('.share-sync-pill')).toContainText('Save failed');
    share.failNextWrite = false;
    await tabB.getByRole('button', { name: 'Use here' }).click();
    await expect(editingElsewhere(tabA)).toBeVisible();
    await expect(editingElsewhere(tabB)).toHaveCount(0);
    await expect(tabA.locator('.pdf-rail')).toHaveCount(0);
    await expect(tabA.locator('.share-sync-pill')).toHaveCount(0);
    await expect(tabB.locator('.pdf-rail')).toHaveCount(1);
    await settleRequests(tabA);
    const sentByA = sentA.writes;
    await expect.poll(() => liveComments(share, reviewer).map(comment => comment.body).join(' | ')).toBe('Edited in tab A | Queued in tab A');
    await expect(tabB.locator('.share-sync-pill')).toHaveCount(0);
    await tabA.evaluate(() => window.dispatchEvent(new Event('online')));
    await settleRequests(tabA);
    assert.equal(sentA.writes, sentByA, 'tab A sends nothing once tab B edits');

    // 6c. Tab A now follows tab B, and can take editing back.
    await editCard(tabB.locator('.share-comment-item').first(), 'Edited in tab B');
    await expect(tabA.locator('.share-comment-item').first()).toContainText('Edited in tab B');
    await tabA.getByRole('button', { name: 'Use here' }).click();
    await expect(editingElsewhere(tabB)).toBeVisible();
    await editCard(tabA.locator('.share-comment-item').first(), 'Edited in tab A again');
    await expect.poll(() => liveComments(share, reviewer)[0]?.body).toBe('Edited in tab A again');
    await expect(tabB.locator('.share-comment-item').first()).toContainText('Edited in tab A again');
    await monitorA.assertClean('two-tabs-a');
    await monitorB.assertClean('two-tabs-b');
    await context.close();
  }

  // 7. Closing the editor makes the waiting tab the editor, and it resends the save that was in flight.
  //    After the author replaces the link, a tab on the new link takes over and the old tab learns of it.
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
    await expect(editingElsewhere(tabB)).toBeVisible();

    const release = holdWrites(share);
    await addPointComment(tabA, 'Saved after its tab closed', 0.2);
    await expect.poll(() => share.heldWrites).toBe(1);
    await expect(tabB.locator('.share-comment-item')).toHaveCount(1);
    await tabA.close();
    await expect(editingElsewhere(tabB)).toHaveCount(0);
    await expect(tabB.locator('.pdf-rail')).toHaveCount(1);
    await expect.poll(() => share.writes.length, { message: 'tab B resends the identical create' }).toBe(2);
    release();
    await expect.poll(() => liveComments(share, reviewer).map(comment => comment.body).join(' | ')).toBe('Saved after its tab closed');
    await expect(tabB.locator('.share-sync-pill')).toHaveCount(0);
    await expect(tabB.locator('.share-comment-item')).toHaveCount(1);

    // 7b. The old link keeps the reviewer's identity and unsaved comments for the new one.
    const releaseWrites = holdWrites(share);
    await addPointComment(tabB, 'Unsaved when the link changed', 0.6);
    await expect.poll(() => share.heldWrites).toBe(1);
    rotateLink('tok_handoff_paper_1234', 'tok_handoff_new_123456');
    const tabD = await context.newPage();
    const monitorD = await attachMonitors(tabD);
    await openShare(tabD, 'tok_handoff_new_123456');
    await expect(tabD.locator('.share-comment-item')).toHaveCount(2);
    await expect(editingElsewhere(tabD)).toBeVisible();
    await tabD.getByRole('button', { name: 'Use here' }).click();
    await expect.poll(() => share.heldWrites, { message: 'tab D resends the create on the new link' }).toBe(2);
    // Tab B follows what tab D stores, and finds that its link was replaced.
    await addPointComment(tabD, 'Written from the new link', 0.3);
    await expect(tabB.getByRole('heading', { name: 'Link not found' })).toBeVisible();
    await expect(tabB.locator('.share-state-copy')).toHaveText('This share link is invalid or was replaced by the author.');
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
    await rememberOutboxEntry(context, share, reviewer, {
      clientId,
      revision: 0,
      create: { snapshotId: share.latestSnapshotId, kind: 'point', page: 0, rect: [0.2, 0.3, 0.2, 0.3], rects: [], quote: '', body: 'Left unsaved' },
      intent: { op: 'save', body: 'Left unsaved' },
      createdAt: '2026-12-18T02:00:00.000Z',
      updatedAt: '2026-12-18T02:00:00.000Z',
    });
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
      [outboxKey(share, reviewer, missingId), { clientId: missingId, revision: 1, intent: { op: 'save', body: 'Edit of a removed comment' }, createdAt: at, updatedAt: at }],
      [outboxKey(share, reviewer, queuedId), {
        clientId: queuedId,
        revision: 0,
        create: { snapshotId: share.latestSnapshotId, kind: 'point', page: 0, rect: [0.3, 0.3, 0.3, 0.3], rects: [], quote: '', body: 'Queued next to it' },
        intent: { op: 'save', body: 'Queued next to it' },
        createdAt: at,
        updatedAt: at,
      }],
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

  // 12. When storage refuses the editor's write, that tab keeps the text in its editor and turns read-only with
  //     the storage notice, not the other-tab one, and the waiting tab becomes the editor.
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
    await expect(editingElsewhere(tabB)).toBeVisible();
    const cardA = tabA.locator('.share-comment-item').first();
    await refuseStorageWrites(tabA, 'Refused text');
    await editCard(cardA, 'Refused text from tab A');
    await expect(cardA.locator('textarea')).toHaveValue('Refused text from tab A');
    await expect(cardA.getByRole('alert')).toHaveText('Could not save');
    await expect(cardA.getByRole('button', { name: 'Save comment' })).toBeDisabled();
    await expect(tabA.locator('.share-banner', { hasText: STORAGE_FULL })).toBeVisible();
    await expect(editingElsewhere(tabA)).toHaveCount(0);
    await expect(tabA.getByRole('button', { name: 'Use here' })).toHaveCount(0);
    await expect(editingElsewhere(tabB)).toHaveCount(0);
    await editCard(tabB.locator('.share-comment-item').first(), 'Saved by tab B');
    await expect.poll(() => liveComments(share, reviewer)[0]?.body).toBe('Saved by tab B');
    await cardA.getByRole('button', { name: 'Cancel' }).click();
    await expect(cardA).toContainText('Saved by tab B');
    await expect(cardA.getByRole('button', { name: 'Edit comment' })).toHaveCount(0);
    await settleRequests(tabA);
    assert.equal(sentA.writes, 0, 'only tab B sends');
    await monitorA.assertClean('refused-edit-a');
    await monitorB.assertClean('refused-edit-b');
    await context.close();
  }

  // 13. When storage refuses the "create sent" marker, the editor turns read-only without sending and the waiting
  //     tab becomes the editor, so deleting the comment there while the create is in flight deletes it on the server.
  {
    const share = addPaper('tok_marker_paper_123456', 'shr_marker01', 'Create Marker Paper');
    const reviewer = seedParticipant(share, 'Marker Reviewer');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    await rememberParticipant(context, share, reviewer);
    const tabA = await context.newPage();
    const tabB = await context.newPage();
    const monitorB = await attachMonitors(tabB);
    await openShare(tabA, 'tok_marker_paper_123456');
    await openShare(tabB, 'tok_marker_paper_123456');
    await expect(editingElsewhere(tabB)).toBeVisible();
    const release = holdWrites(share);
    await refuseStorageWrites(tabA, '"createSent":true');
    await addPointComment(tabA, 'Deleted from the other tab', 0.3);
    await expect.poll(() => share.heldWrites, { message: 'tab B sends the create' }).toBe(1);
    await expect(tabA.locator('.share-banner', { hasText: STORAGE_FULL })).toBeVisible();
    await expect(editingElsewhere(tabB)).toHaveCount(0);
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
    await monitorB.assertClean('create-marker-refused');
    await context.close();
  }

  // 14. A lock request the browser rejects leaves this tab editing, as the only tab.
  {
    const share = addPaper('tok_nolock_paper_123456', 'shr_nolock01', 'Rejected Lock Paper');
    const reviewer = seedParticipant(share, 'Lock Reviewer');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    await rememberParticipant(context, share, reviewer);
    await context.addInitScript(() => {
      LockManager.prototype.request = () => Promise.reject(new DOMException('Locks are blocked', 'SecurityError'));
    });
    const page = await context.newPage();
    const monitor = await attachMonitors(page);
    await openShare(page, 'tok_nolock_paper_123456');
    await expect(editingElsewhere(page)).toHaveCount(0);
    await addPointComment(page, 'Saved without a lock', 0.3);
    await expect.poll(() => liveComments(share, reviewer).map(comment => comment.body).join(' | ')).toBe('Saved without a lock');
    await expect(page.locator('.share-sync-pill')).toHaveCount(0);
    await monitor.assertClean('rejected-lock');
    await context.close();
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
      [outboxKey(share, reviewer, unsavedId), {
        clientId: unsavedId,
        revision: 0,
        create: { snapshotId: share.latestSnapshotId, kind: 'point', page: 0, rect: [0.3, 0.5, 0.3, 0.5], rects: [], quote: '', body: 'Unsaved before storage filled' },
        intent: { op: 'save', body: 'Unsaved before storage filled' },
        createdAt: at,
        updatedAt: at,
      }],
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
      [outboxKey(share, reviewer, missingId), { clientId: missingId, revision: 1, intent: { op: 'save', body: 'Edit kept after the end' }, createdAt: at, updatedAt: at }],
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

  // 19. A request a tab sent before another tab took over may still land. The new editor resends it from storage,
  //     and the rules converge: an identical create is answered with the comment, an edit the server already
  //     has ends at its 409, and a delete meets the tombstone. Nothing is lost or duplicated.
  {
    const share = addPaper('tok_takeover_paper_1234', 'shr_takeover01', 'Takeover Paper');
    const reviewer = seedParticipant(share, 'Takeover Reviewer');
    const seededId = '99999999-9999-4999-8999-999999999999';
    seedComment(share, reviewer, seededId, 'Seeded body');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    await rememberParticipant(context, share, reviewer);
    const tabA = await context.newPage();
    const tabB = await context.newPage();
    const monitorA = await attachMonitors(tabA);
    const monitorB = await attachMonitors(tabB);
    await openShare(tabA, 'tok_takeover_paper_1234');
    await openShare(tabB, 'tok_takeover_paper_1234');
    const seeded = tab => tab.locator(`.share-comment-item[data-comment="${seededId}"]`);
    const bodies = () => liveComments(share, reviewer).map(comment => comment.body).sort().join(' | ');
    const settled = async tab => {
      await expect.poll(() => storedOutbox(tab, share.shareId)).toEqual([]);
      await expect(tab.locator('.share-comment-item [role="alert"]')).toHaveCount(0);
      await expect(tab.locator('.share-sync-pill')).toHaveCount(0);
    };

    // 19a. A create in flight.
    let release = holdWrites(share);
    await addPointComment(tabA, 'Created before the takeover', 0.3);
    await expect.poll(() => share.heldWrites).toBe(1);
    await tabB.getByRole('button', { name: 'Use here' }).click();
    await expect.poll(() => share.heldWrites, { message: 'tab B resends the create' }).toBe(2);
    release();
    await expect.poll(bodies).toBe('Created before the takeover | Seeded body');
    await settled(tabB);
    assert.equal(liveComments(share, reviewer).length, 2, 'one comment, not two');

    // 19b. An edit in flight.
    release = holdWrites(share);
    await editCard(seeded(tabB), 'Edited before the takeover');
    await expect.poll(() => share.heldWrites).toBe(1);
    await tabA.getByRole('button', { name: 'Use here' }).click();
    await expect.poll(() => share.heldWrites, { message: 'tab A resends the edit' }).toBe(2);
    const conflictsBefore = share.revisionConflicts;
    release();
    await expect.poll(() => share.comments.get(seededId).body).toBe('Edited before the takeover');
    await settled(tabA);
    assert.equal(share.comments.get(seededId).revision, 2, 'saved once');
    assert.equal(share.revisionConflicts, conflictsBefore + 1, 'the second copy ended at its 409');
    await expect(seeded(tabA)).toContainText('Edited before the takeover');

    // 19c. A delete in flight.
    release = holdWrites(share);
    await seeded(tabA).getByRole('button', { name: 'Delete comment' }).click();
    await expect.poll(() => share.heldWrites).toBe(1);
    await tabB.getByRole('button', { name: 'Use here' }).click();
    await expect.poll(() => share.heldWrites, { message: 'tab B resends the delete' }).toBe(2);
    release();
    await expect.poll(bodies).toBe('Created before the takeover');
    await settled(tabB);
    await expect(tabB.locator('.share-comment-item')).toContainText(['Created before the takeover']);
    await expect(tabA.locator('.share-comment-item')).toHaveCount(1);
    await monitorA.assertClean('takeover-a');
    await monitorB.assertClean('takeover-b');
    await context.close();
  }

  // 20. A comment that leaves this tab's list and comes back keeps the text its editor kept after storage refused
  //     it: storage refuses tab A's edit, the waiting tab B becomes the editor and confirms the comment, and
  //     tab A's next list is held, so the comment is briefly gone from tab A.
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
    await expect.poll(() => share.heldWrites, { message: 'tab B resends the create' }).toBe(2);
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

  // 24. "Use here" with an editor that answers. Tab A stops editing as soon as it is asked: its tools go and it
  //     sends nothing more. It lets its rename in flight settle and stores the name, and only then hands the lock
  //     over, so tab B loads everything A stored: a create in flight, a queued edit and delete, and the new name.
  //     B resends from storage and the rules converge: nothing is lost or duplicated.
  {
    const share = addPaper('tok_coop_paper_123456789', 'shr_coop01', 'Cooperative Takeover Paper');
    const reviewer = seedParticipant(share, 'Name Before');
    const editedId = '55555555-5555-4555-8555-555555555555';
    const deletedId = '66666666-6666-4666-8666-666666666666';
    seedComment(share, reviewer, editedId, 'Seeded to edit');
    seedComment(share, reviewer, deletedId, 'Seeded to delete');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    await rememberParticipant(context, share, reviewer);
    const tabA = await context.newPage();
    const tabB = await context.newPage();
    const monitorA = await attachMonitors(tabA);
    const monitorB = await attachMonitors(tabB);
    const sentA = countWrites(tabA);
    await openShare(tabA, 'tok_coop_paper_123456789');
    await openShare(tabB, 'tok_coop_paper_123456789');
    await expect(editingElsewhere(tabB)).toBeVisible();
    const card = (tab, id) => tab.locator(`.share-comment-item[data-comment="${id}"]`);

    const release = holdWrites(share);
    await addPointComment(tabA, 'Created before the takeover', 0.5);
    await expect.poll(() => share.heldWrites).toBe(1);
    await editCard(card(tabA, editedId), 'Edited before the takeover');
    await card(tabA, deletedId).getByRole('button', { name: 'Delete comment' }).click();
    await expect.poll(async () => (await storedOutbox(tabA, share.shareId)).length).toBe(3);
    const dialog = tabA.locator('dialog.share-dialog[open]');
    await tabA.getByRole('button', { name: 'Change your name' }).click();
    await dialog.getByLabel('Name').fill('Renamed During Takeover');
    await dialog.getByRole('button', { name: 'Save name' }).click();
    await expect.poll(() => share.heldWrites).toBe(2);
    await settleRequests(tabA);
    const sentBefore = sentA.writes;

    await tabB.getByRole('button', { name: 'Use here' }).click();
    await expect(editingElsewhere(tabA), 'tab A stops editing at once').toBeVisible();
    await expect(tabA.locator('.pdf-rail')).toHaveCount(0);
    await expect(dialog).toHaveCount(0);
    await expect(card(tabA, editedId).getByRole('button', { name: 'Edit comment' })).toHaveCount(0);
    // The rename is still held, so tab A keeps the lock until it settles.
    await tabB.waitForTimeout(300);
    await expect(editingElsewhere(tabB), 'tab B waits while the rename settles').toBeVisible();
    assert.equal(share.heldWrites, 2, 'tab B sends nothing yet');
    release();
    await expect(editingElsewhere(tabB)).toHaveCount(0);
    await expect(tabB.locator('.share-name-chip')).toContainText('Renamed During Takeover');
    await expect(tabA.locator('.share-name-chip')).toContainText('Renamed During Takeover');
    assert.equal(await tabA.evaluate(key => JSON.parse(localStorage.getItem(key)).displayName, `papilot-share:${share.shareId}`), 'Renamed During Takeover');
    assert.equal([...share.participants.values()][0].displayName, 'Renamed During Takeover');
    await expect.poll(() => liveComments(share, reviewer).map(comment => comment.body).sort().join(' | '))
      .toBe('Created before the takeover | Edited before the takeover');
    await expect.poll(() => storedOutbox(tabB, share.shareId)).toEqual([]);
    await expect(tabB.locator('.share-sync-pill')).toHaveCount(0);
    await expect(tabB.locator('.share-comment-item [role="alert"]')).toHaveCount(0);
    assert.ok(share.comments.get(deletedId).deletedAt, 'the delete reached the server');
    assert.equal(share.comments.get(editedId).revision, 2, 'the edit was saved once');
    await expect(card(tabA, editedId)).toContainText('Edited before the takeover');
    await expect(tabA.locator('.share-comment-item')).toHaveCount(2);
    await expect(tabB.locator('.share-comment-item')).toHaveCount(2);
    await settleRequests(tabA);
    assert.equal(sentA.writes, sentBefore, 'tab A sends nothing once it was asked');
    await monitorA.assertClean('cooperative-a');
    await monitorB.assertClean('cooperative-b');
    await context.close();
  }

  // 25. "Use here" with an editor that does not answer. Tab A's messages are held, so the request never reaches it,
  //     as with a frozen tab, and its lock rejection is held too, as a suspended tab learns of it only when it runs
  //     again. Tab B takes the lock after a few seconds. The only thing A does late is settle the create it had in
  //     flight, which converges with B's resend. Without BroadcastChannel, "Use here" takes the lock at once.
  {
    const share = addPaper('tok_frozen_paper_1234567', 'shr_frozen01', 'Unresponsive Editor Paper');
    const reviewer = seedParticipant(share, 'Unresponsive Reviewer');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    await rememberParticipant(context, share, reviewer);
    const tabA = await context.newPage();
    const tabB = await context.newPage();
    await allowHoldingEditorMessages(tabA);
    await allowHoldingLocks(tabA);
    const monitorA = await attachMonitors(tabA);
    const monitorB = await attachMonitors(tabB);
    await openShare(tabA, 'tok_frozen_paper_1234567');
    await openShare(tabB, 'tok_frozen_paper_1234567');
    await expect(editingElsewhere(tabB)).toBeVisible();
    const bodies = () => liveComments(share, reviewer).map(comment => comment.body);

    const release = holdWrites(share);
    await addPointComment(tabA, 'Created before going quiet', 0.3);
    await expect.poll(() => share.heldWrites).toBe(1);
    await tabA.evaluate(() => {
      window.__holdEditorMessages();
      window.__holdLockLoss();
    });
    const asked = Date.now();
    await tabB.getByRole('button', { name: 'Use here' }).click();
    await expect(editingElsewhere(tabB)).toHaveCount(0, { timeout: 15_000 });
    assert.ok(Date.now() - asked >= 4000, 'tab B waited for an answer before taking the lock');
    await expect.poll(() => share.heldWrites, { message: 'tab B resends the create' }).toBe(2);
    await expect(editingElsewhere(tabA), 'tab A has not learned it lost editing').toHaveCount(0);
    // Both creates land; tab A settles its own late answer in storage, and B settles its copy.
    const lateAnswer = tabA.waitForResponse(response => response.url().includes('/api/s/comments/'));
    release();
    await lateAnswer;
    await expect.poll(bodies).toEqual(['Created before going quiet']);
    await expect.poll(() => storedOutbox(tabB, share.shareId)).toEqual([]);
    await tabA.evaluate(() => {
      window.__releaseLockLoss();
      window.__releaseEditorMessages();
    });
    await expect(editingElsewhere(tabA)).toBeVisible();
    await expect(editingElsewhere(tabB)).toHaveCount(0);
    await settleRequests(tabA);
    await settleRequests(tabB);
    assert.deepEqual(bodies(), ['Created before going quiet']);
    assert.deepEqual(await storedOutbox(tabB, share.shareId), []);
    await expect(tabA.locator('.share-comment-item')).toContainText(['Created before going quiet']);
    await expect(tabB.locator('.share-comment-item')).toContainText(['Created before going quiet']);
    await expect(tabB.locator('.share-sync-pill')).toHaveCount(0);

    // 25a. Without BroadcastChannel there is no one to ask, so "Use here" takes the lock at once.
    const tabC = await context.newPage();
    await tabC.addInitScript(() => { delete window.BroadcastChannel; });
    const monitorC = await attachMonitors(tabC);
    await openShare(tabC, 'tok_frozen_paper_1234567');
    await expect(editingElsewhere(tabC)).toBeVisible();
    await tabC.getByRole('button', { name: 'Use here' }).click();
    await expect(editingElsewhere(tabC)).toHaveCount(0, { timeout: 2000 });
    await expect(editingElsewhere(tabB)).toBeVisible();
    await monitorA.assertClean('unresponsive-a');
    await monitorB.assertClean('unresponsive-b');
    await monitorC.assertClean('unresponsive-c');
    await context.close();
  }

  // 26. An editor the reviewer opened but did not change never saves. Its draft follows the comment when another tab
  //     saves it; when editing comes back the tab starts afresh, so the note card shows the newer text again and
  //     the comments panel's editor, a kept edit, is closed. Nothing is sent.
  {
    const share = addPaper('tok_untouched_paper_1234', 'shr_untouched01', 'Untouched Editor Paper');
    const reviewer = seedParticipant(share, 'Untouched Reviewer');
    const seededId = '77777777-7777-4777-8777-777777777777';
    seedComment(share, reviewer, seededId, 'Original body');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    await rememberParticipant(context, share, reviewer);
    const tabA = await context.newPage();
    const monitorA = await attachMonitors(tabA);
    await openShare(tabA, 'tok_untouched_paper_1234');
    const seeded = tab => tab.locator(`.share-comment-item[data-comment="${seededId}"]`);
    const stored = () => share.comments.get(seededId);
    const takeOver = async () => {
      const tab = await context.newPage();
      await openShare(tab, 'tok_untouched_paper_1234');
      await tab.getByRole('button', { name: 'Use here' }).click();
      await expect(editingElsewhere(tabA)).toBeVisible();
      await expect(editingElsewhere(tab)).toHaveCount(0);
      return tab;
    };

    // 26a. The comment's note card on the PDF.
    await tabA.locator(`.note-tag[data-note="${seededId}"]`).click();
    const noteCard = tabA.locator('.pdf-note-card');
    await noteCard.locator('.pdf-note-text').click();
    const noteInput = noteCard.locator('.pdf-note-input');
    await expect(noteInput).toHaveValue('Original body');
    let tabB = await takeOver();
    await editCard(seeded(tabB), 'Saved in tab B');
    await expect.poll(() => stored().body).toBe('Saved in tab B');
    await expect.poll(() => storedOutbox(tabB, share.shareId)).toEqual([]);
    await expect(noteInput, 'the untouched draft follows the saved text').toHaveValue('Saved in tab B');
    await tabB.close();
    await expect(editingElsewhere(tabA)).toHaveCount(0);
    await expect(noteInput).toHaveValue('Saved in tab B');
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
    tabB = await takeOver();
    await expect(seeded(tabA).getByRole('button', { name: 'Save comment' })).toBeDisabled();
    await editCard(seeded(tabB), 'Saved in tab C');
    await expect.poll(() => stored().body).toBe('Saved in tab C');
    await expect.poll(() => storedOutbox(tabB, share.shareId)).toEqual([]);
    await expect(panelInput, 'the untouched draft follows the saved text').toHaveValue('Saved in tab C');
    writes = share.writes.length;
    await tabB.close();
    await expect(editingElsewhere(tabA)).toHaveCount(0);
    await expect(panelInput, 'a fresh start clears kept edits').toHaveCount(0);
    await expect(seeded(tabA)).toContainText('Saved in tab C');
    await expect(seeded(tabA).getByRole('button', { name: 'Edit comment' })).toBeVisible();
    await settleRequests(tabA);
    assert.equal(share.writes.length, writes, 'nothing is sent');
    assert.equal(stored().body, 'Saved in tab C');
    assert.equal(stored().revision, 3);
    await monitorA.assertClean('untouched-editors');
    await context.close();
  }

  // 27. A tab that becomes the editor confirms the reviewer it finds before sending, even one it never saw arrive.
  //     Tab B's storage events are held, so it learns that tab A joined only when A closes and B becomes the
  //     editor, and the events that reach it afterwards are ignored by an editor.
  {
    const share = addPaper('tok_promote_paper_1234567', 'shr_promote01', 'Promotion Paper');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    const tabA = await context.newPage();
    const tabB = await context.newPage();
    await allowHoldingStorageEvents(tabB);
    const monitorA = await attachMonitors(tabA);
    const monitorB = await attachMonitors(tabB);
    await openShare(tabA, 'tok_promote_paper_1234567');
    await openShare(tabB, 'tok_promote_paper_1234567');
    await expect(editingElsewhere(tabB)).toBeVisible();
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
    await monitorA.assertClean('promotion-a');
    await tabA.close();

    await expect(editingElsewhere(tabB)).toHaveCount(0);
    await tabB.evaluate(() => window.__releaseStorageEvents());
    await expect.poll(() => liveComments(share, joined).map(comment => comment.body), { message: 'tab B sends the comment' }).toEqual(['Written right after joining']);
    await expect.poll(() => storedOutbox(tabB, share.shareId)).toEqual([]);
    await expect(tabB.locator('.share-sync-pill')).toHaveCount(0);
    await expect(tabB.locator('.share-name-chip')).toContainText('Joined in tab A');
    assert.equal(share.writes.length, 1, 'sent once, by tab B');
    await monitorB.assertClean('promotion-b');
    await context.close();
  }

  // 28. A tab that becomes the editor never edits the comment list it showed while it waited. Tab B's storage
  //     events are held, so it does not see tab A's save; when A closes, B loads the list again and shows and
  //     edits the latest revision, without a conflict.
  {
    const share = addPaper('tok_stale_list_paper_123', 'shr_stalelist01', 'Stale List Paper');
    const reviewer = seedParticipant(share, 'Stale List Reviewer');
    const seededId = '44444444-4444-4444-8444-444444444444';
    seedComment(share, reviewer, seededId, 'Original body');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    await rememberParticipant(context, share, reviewer);
    const tabA = await context.newPage();
    const tabB = await context.newPage();
    await allowHoldingStorageEvents(tabB);
    const monitorA = await attachMonitors(tabA);
    const monitorB = await attachMonitors(tabB);
    await openShare(tabA, 'tok_stale_list_paper_123');
    await openShare(tabB, 'tok_stale_list_paper_123');
    await expect(editingElsewhere(tabB)).toBeVisible();
    const seeded = tab => tab.locator(`.share-comment-item[data-comment="${seededId}"]`);
    await tabB.evaluate(() => window.__holdStorageEvents());
    await editCard(seeded(tabA), 'Saved in tab A');
    await expect.poll(() => share.comments.get(seededId).revision).toBe(2);
    await expect.poll(() => storedOutbox(tabA, share.shareId)).toEqual([]);
    await expect(seeded(tabB), 'tab B has not seen the save').toContainText('Original body');
    await monitorA.assertClean('stale-list-a');
    await tabA.close();

    await expect(editingElsewhere(tabB)).toHaveCount(0);
    await expect(seeded(tabB), 'the new editor shows the latest revision').toContainText('Saved in tab A');
    const conflicts = share.revisionConflicts;
    await editCard(seeded(tabB), 'Edited in tab B');
    await expect.poll(() => share.comments.get(seededId).body).toBe('Edited in tab B');
    assert.equal(share.comments.get(seededId).revision, 3);
    assert.equal(share.revisionConflicts, conflicts, 'sent on the latest revision');
    await tabB.evaluate(() => window.__releaseStorageEvents());
    await expect(seeded(tabB)).toContainText('Edited in tab B');
    await expect(tabB.locator('.share-sync-pill')).toHaveCount(0);
    await monitorB.assertClean('stale-list-b');
    await context.close();
  }

  // 29. When the stored reviewer changes, a waiting tab starts afresh: it never shows one reviewer's name with
  //     another's comments, even while the new reviewer's list is still loading, and once it edits it offers only
  //     the new reviewer's comments.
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
    await expect(editingElsewhere(tabB)).toBeVisible();
    await expect(tabB.locator('.share-comment-item')).toContainText(['Comment by the first reviewer']);

    // Another reviewer is stored in this browser (as after clearing site data in tab A and joining again).
    const lists = await holdLists(tabB);
    await tabA.evaluate(([key, value]) => localStorage.setItem(key, value), [`papilot-share:${share.shareId}`, JSON.stringify(second)]);
    await expect(tabB.locator('.share-name-chip')).toContainText('Second Reviewer');
    await expect(tabB.locator('.share-comment-item'), 'the first reviewer\'s comments are gone at once').toHaveCount(0);
    await expect.poll(() => lists.held.arrived).toBeGreaterThan(0);
    await tabB.getByRole('button', { name: 'Use here' }).click();
    await expect(editingElsewhere(tabB)).toHaveCount(0);
    await expect(tabB.locator('.share-comment-item')).toHaveCount(0);
    lists.release();
    await expect(tabB.locator('.share-comment-item')).toContainText(['Comment by the second reviewer']);
    await expect(tabB.locator('.share-comment-item')).toHaveCount(1);
    await editCard(tabB.locator(`.share-comment-item[data-comment="${secondId}"]`), 'Edited by the second reviewer');
    await expect.poll(() => share.comments.get(secondId).body).toBe('Edited by the second reviewer');
    assert.equal(share.comments.get(firstId).body, 'Comment by the first reviewer');
    await expect(tabA.locator('.share-name-chip')).toContainText('Second Reviewer');
    await expect(tabA.locator('.share-comment-item')).toContainText(['Edited by the second reviewer']);
    await monitorA.assertClean('identity-a');
    await monitorB.assertClean('identity-b');
    await context.close();
  }

  // 30. A slow first comment list is fetched once: the tab loads it when it takes its editor role, not again.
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

  // 31. An editor that leaves and comes back still tells an untouched draft from a changed one, so it never saves
  //     the text it began from over a newer save.
  {
    const share = addPaper('tok_note_remount_1234567', 'shr_noteremount01', 'Note Remount Paper');
    const reviewer = seedParticipant(share, 'Note Remount Reviewer');
    const seededId = '12121212-1212-4121-8121-121212121212';
    seedComment(share, reviewer, seededId, 'Original body');
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light', locale: 'en-US' });
    await rememberParticipant(context, share, reviewer);
    const tabA = await context.newPage();
    await allowHoldingStorageEvents(tabA);
    const monitorA = await attachMonitors(tabA);
    await openShare(tabA, 'tok_note_remount_1234567');
    const seeded = tab => tab.locator(`.share-comment-item[data-comment="${seededId}"]`);
    const stored = () => share.comments.get(seededId);
    const noteCard = tabA.locator('.pdf-note-card');
    const noteInput = noteCard.locator('.pdf-note-input');

    // 31a. The note card on the PDF. Tab A's storage events are held, so its card does not follow tab B's save
    //      while it is shown; when B closes, A starts afresh and the comment leaves A and comes back with B's text.
    await tabA.locator(`.note-tag[data-note="${seededId}"]`).click();
    await noteCard.locator('.pdf-note-text').click();
    await expect(noteInput).toHaveValue('Original body');
    await tabA.evaluate(() => window.__holdStorageEvents());
    const tabB = await context.newPage();
    await openShare(tabB, 'tok_note_remount_1234567');
    await tabB.getByRole('button', { name: 'Use here' }).click();
    await expect(editingElsewhere(tabA)).toBeVisible();
    await editCard(seeded(tabB), 'Saved in tab B');
    await expect.poll(() => stored().body).toBe('Saved in tab B');
    await expect.poll(() => storedOutbox(tabB, share.shareId)).toEqual([]);
    await expect(noteInput, 'tab A has not seen the save').toHaveValue('Original body');
    const lists = await holdLists(tabA);
    await tabB.close();
    await expect(editingElsewhere(tabA)).toHaveCount(0);
    await expect(noteInput, 'the comment leaves tab A until its list loads').toHaveCount(0);
    await expect.poll(() => lists.held.arrived).toBe(1);
    lists.release();
    await expect(noteInput, 'the untouched draft follows the newer text').toHaveValue('Saved in tab B');
    let writes = share.writes.length;
    await tabA.locator('.share-header h1').click();
    await expect(noteInput).toHaveCount(0);
    await settleRequests(tabA);
    assert.equal(share.writes.length, writes, 'closing the untouched note card sends nothing');
    assert.equal(stored().body, 'Saved in tab B');
    await tabA.evaluate(() => window.__releaseStorageEvents());

    // 31b. The editor in the comments panel: it is left open while the panel is closed, and the comment is
    //      changed on the PDF meanwhile.
    await seeded(tabA).getByRole('button', { name: 'Edit comment' }).click();
    await expect(seeded(tabA).locator('textarea')).toHaveValue('Saved in tab B');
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

  // Assert no link token EVER appeared in any query string.
  for (const qs of seenQueryStrings) {
    assert.ok(!qs.includes('tok_'), `Link token must never appear in query string: ${qs}`);
    assert.ok(!qs.includes('ptok_'), `Participant token must never appear in query string: ${qs}`);
  }

  console.log('PASS: Share reviewer viewer verified across desktop/mobile, light/dark, CJK/embedded fonts, offline retry, 409 rebase (latest save wins), one editor tab per share with cooperative takeover and promotion, earlier version, all states, and zero CSP violations');
} finally {
  await browser.close();
  await app.close();
}
