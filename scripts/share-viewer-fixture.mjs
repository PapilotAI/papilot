// What the reviewer viewer's browser checks share: an in-memory mock of the Share Worker's guest and account API that
// follows docs/share-links.md, served with the Worker's headers and CSP beside the built viewer (dist-share), a
// stand-in account provider, and the helpers the checks drive the viewer with. A check that depends on the order of
// two answers holds one of them at a gate.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { PDFDocument } from 'pdf-lib';
import { chromium, expect } from './playwright.mjs';
import { SHARE_HEADER_ACCOUNT, SHARE_HEADER_LINK, SHARE_HEADER_PARTICIPANT, SHARE_LIMITS, SHARE_SIGN_IN_SCOPE } from '../src/share-contract.ts';

const DIST_SHARE = path.resolve('dist-share');
const PROVIDER_CLIENT = 'papilot-share-check';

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

function applyShareHeaders(reply) {
  reply.header('Referrer-Policy', 'no-referrer');
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('Cross-Origin-Opener-Policy', 'same-origin');
  reply.header('Cross-Origin-Resource-Policy', 'same-origin');
}

// A one-page PDF with a standard font (Helvetica) and a CID font that uses a predefined CMap, so PDF.js loads its
// standard font data and a .bcmap file from the viewer's own origin.
export function buildCjkPdf() {
  const text = ['BT', '/F1 18 Tf', '72 720 Td', '(Standard Font Heading) Tj', '0 -36 Td', '/F2 18 Tf', '<8BBA65875BA196056D4B8BD5> Tj', 'ET'].join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R /F2 7 0 R >> >> /Contents 8 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 2 >> /DW 1000 /FontDescriptor 6 0 R >>',
    '<< /Type /FontDescriptor /FontName /STSong-Light /Flags 4 /FontBBox [-250 -250 1000 900] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 750 /StemV 80 >>',
    '<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light-UniGB-UTF16-H /Encoding /UniGB-UTF16-H /DescendantFonts [5 0 R] >>',
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((body, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

export const paperPdf = fs.readFileSync(path.resolve('examples/papilot-paper/preview/main.pdf'));
export const PAPER_PAGES = 26;

// An earlier draft of the paper: the same PDF without its second page, so two versions tell apart by their page count.
export const DRAFT_PAGES = PAPER_PAGES - 1;
export async function buildDraftPdf() {
  const draft = await PDFDocument.load(paperPdf);
  draft.removePage(1);
  return Buffer.from(await draft.save());
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const isRect = rect => Array.isArray(rect) && rect.length === 4 && rect.every(Number.isFinite)
  && rect[0] >= 0 && rect[0] <= rect[2] && rect[2] <= 1 && rect[1] >= 0 && rect[1] <= rect[3] && rect[3] <= 1;
const chars = text => [...text].length;
const refuse = (reply, status, code) => { reply.code(status).send({ error: code, code }); };
// What the author has of a comment is what was last sent: `sentBody` (null: never sent) and `sentDeleted`. A comment is
// pending while that differs from what the reviewer has.
const pendingOf = comment => (comment.deletedAt ? comment.sentBody !== null && !comment.sentDeleted : comment.sentBody !== comment.body);
const guestComment = comment => ({
  commentId: comment.commentId, clientId: comment.clientId, version: comment.version,
  kind: comment.kind, page: comment.page, rect: comment.rect, rects: comment.rects, quote: comment.quote, body: comment.body,
  createdAt: comment.createdAt, updatedAt: comment.updatedAt,
  sentAt: comment.sentAt, pending: pendingOf(comment), placements: comment.placements,
});

// The service's state: shares by link token, each with its reviewers and their comments, and the accounts' sessions.
function createMock() {
  const shares = new Map();
  const sessions = new Map();
  let clock = Date.UTC(2026, 11, 20);
  let ids = 0;
  const now = () => new Date(clock += 1000).toISOString();
  return {
    shares,
    now,
    signIn: false, // whether the service offers sign-in
    sessions, // session token -> the account's user: { userId, name, email }
    exchanges: 0, // POST /api/account/session requests that arrived
    // The stand-in account provider.
    provider: {
      user: null, // who signs in there
      answer: 'code', // 'code' sends the browser back signed in, 'deny' back with an error, 'page' shows the provider's page
      codes: new Map(), // code -> { challenge, user }, until it is exchanged
      requests: [], // the query of each authorization request
    },
    // `pdf` is the share's first version; null leaves it without one, as while the author's first upload runs.
    addShare(token, shareId, title, { pdf = paperPdf, pageCount = PAPER_PAGES, ...options } = {}) {
      const share = {
        shareId, title, authorName: 'Cui Chen', status: 'active', expiresAt: '2027-01-26T00:00:00.000Z',
        ...options,
        versions: [], // oldest first: { version, createdAt, pdf, pageCount }; every one is kept while the share lives
        participants: new Map(), // participant token -> { participantId, participantToken, displayName }
        members: new Map(), // account user id -> { participantId, displayName }, the account's participant
        claims: 0, // POST /participants/claim requests answered
        comments: new Map(), // clientId -> the comment, with its participantId, deletedAt and what was sent, oldest first
        joins: 0, // POST /participants requests that arrived
        writes: [], // PUT and DELETE requests that arrived
        sends: [], // POST /send requests answered: how many changes each delivered
        downloads: [], // the version of each PDF download
        views: 0, // GET /share requests answered
        failWrites: 0, failLists: 0, failSends: 0, // how many of the next ones answer 503
        gates: {}, held: {},
      };
      shares.set(token, share);
      if (pdf) this.addVersion(share, pdf, pageCount);
      return share;
    },
    // The author uploads a PDF as the share's next version.
    addVersion(share, pdf = paperPdf, pageCount = PAPER_PAGES) {
      const version = { version: share.versions.length + 1, createdAt: now(), pdf, pageCount };
      share.versions.push(version);
      return version;
    },
    // Where the author's Papilot found a comment's passage in another version: by default where its own mark is.
    // Placements are listed in version order, as the service lists them.
    place(comment, version, place = {}) {
      comment.placements = [
        ...comment.placements.filter(placement => placement.version !== version),
        { version, page: comment.page, rect: comment.rect, rects: comment.rects, ...place },
      ].sort((a, b) => a.version - b.version);
    },
    addReviewer(share, displayName) {
      const reviewer = { participantId: `prt_${++ids}`, participantToken: `ptok_${randomUUID()}`, displayName };
      share.participants.set(reviewer.participantToken, reviewer);
      return reviewer;
    },
    addMember(share, user, displayName = user.name) {
      const member = { participantId: `prt_${++ids}`, displayName };
      share.members.set(user.userId, member);
      return member;
    },
    addSession(user) {
      // Shaped like the service's, which reads no other shape as a session.
      const token = randomBytes(32).toString('base64url');
      sessions.set(token, user);
      return token;
    },
    // A comment on the latest version, which the author has unless `sent` is false.
    addComment(share, reviewer, body, { sent = true, ...mark } = {}, key = undefined) {
      const at = now();
      const comment = {
        commentId: `cmt_${String(++ids).padStart(6, '0')}`, clientId: randomUUID(), participantId: reviewer.participantId,
        version: share.versions.at(-1).version, kind: 'point', page: 0, rect: [0.4, 0.3, 0.4, 0.3], rects: [], quote: '', ...mark,
        body, createdAt: at, updatedAt: at, deletedAt: null, placements: [],
        sentBody: sent ? body : null, sentDeleted: false, sentAt: sent ? at : null,
      };
      share.comments.set(key ?? comment.clientId, comment);
      return comment;
    },
  };
}

// Holds a share's requests of one kind ('view', 'pdf', 'join', 'write', 'send') at the server until released, so a
// check can act while one is in flight. `share.held[kind]` counts the requests waiting there.
export function hold(share, kind) {
  let release;
  share.gates[kind] = new Promise(resolve => { release = resolve; });
  share.held[kind] = 0;
  return () => {
    delete share.gates[kind];
    release();
  };
}
async function pass(share, kind) {
  if (!share.gates[kind]) return;
  share.held[kind] += 1;
  await share.gates[kind];
  share.held[kind] -= 1;
}

async function startServer(mock) {
  const app = Fastify();
  const urls = [];
  app.addHook('onRequest', async (request, reply) => {
    urls.push(request.url);
    applyShareHeaders(reply);
    if (request.url.startsWith('/api/')) reply.header('Cache-Control', 'private, no-store');
  });

  // The share a guest request names. An ended share answers 410 to every guest request.
  function linked(request, reply) {
    const share = mock.shares.get(request.headers[SHARE_HEADER_LINK.toLowerCase()]);
    if (!share) refuse(reply, 404, 'not_found');
    else if (share.status !== 'active') refuse(reply, 410, share.status);
    else return share;
    return null;
  }
  // The account whose session a request carries: null without one, and undefined, after a 401, for one the service
  // does not know. A header that is not shaped like a session is ignored, as a malformed participant token is.
  function sessionOf(request, reply) {
    const token = request.headers[SHARE_HEADER_ACCOUNT.toLowerCase()];
    if (token === undefined || !/^[\w-]{43}$/.test(token)) return null;
    const user = mock.sessions.get(token);
    if (!user) refuse(reply, 401, 'signed_out');
    return user;
  }
  const guestOf = (share, request) => share.participants.get(request.headers[SHARE_HEADER_PARTICIPANT.toLowerCase()]);
  // A clientId is a reviewer's own: one that another reviewer uses names nothing of this one's, and a comment saved
  // under it is a new comment. Such a comment is kept under a key of its own.
  const ownKey = (reviewer, clientId) => `${reviewer.participantId}:${clientId}`;
  const ownComment = (share, reviewer, clientId) => {
    const named = share.comments.get(clientId);
    return named?.participantId === reviewer.participantId ? named : share.comments.get(ownKey(reviewer, clientId));
  };
  // The share's reviewer a request names: with its participant token, or as the account its session belongs to.
  function reviewerOf(request, reply) {
    const share = linked(request, reply);
    if (!share) return {};
    const user = sessionOf(request, reply);
    if (user === undefined) return {};
    const reviewer = user ? share.members.get(user.userId) : guestOf(share, request);
    if (!reviewer) refuse(reply, 404, 'not_found');
    return { share, reviewer };
  }
  const participantRef = reviewer => ({ participantId: reviewer.participantId, displayName: reviewer.displayName });
  const displayNameOf = request => {
    const name = typeof request.body?.displayName === 'string' ? request.body.displayName.trim() : '';
    return name && chars(name) <= SHARE_LIMITS.displayNameChars ? name : null;
  };
  // Whether the next write fails, as the service does when it is unavailable: nothing is applied.
  const unavailable = (share, reply, kind) => {
    if (share[kind] === 0) return false;
    share[kind] -= 1;
    reply.code(503).send({ error: 'Service unavailable' });
    return true;
  };

  app.get('/api/s/share', async (request, reply) => {
    const share = linked(request, reply);
    if (!share) return;
    await pass(share, 'view');
    share.views += 1;
    return {
      shareId: share.shareId, title: share.title, authorName: share.authorName, expiresAt: share.expiresAt,
      versions: share.versions.map(({ version, createdAt, pdf, pageCount }) => ({ version, createdAt, pdf: { byteSize: pdf.length, pageCount } })),
    };
  });

  // One version's PDF: the latest unless the request names one.
  app.get('/api/s/pdf', async (request, reply) => {
    const share = linked(request, reply);
    if (!share) return;
    const named = request.query.version;
    if (named !== undefined && !/^[1-9]\d*$/.test(named)) return refuse(reply, 400, 'invalid_request');
    const version = named === undefined ? share.versions.at(-1) : share.versions.find(item => item.version === Number(named));
    if (!version) return refuse(reply, 404, 'not_found');
    share.downloads.push(version.version);
    await pass(share, 'pdf');
    return reply
      .header('Content-Type', 'application/pdf')
      .header('Content-Disposition', 'attachment; filename="paper.pdf"')
      .header('Content-Security-Policy', "sandbox; default-src 'none'")
      .send(version.pdf);
  });

  app.post('/api/s/participants', async (request, reply) => {
    const share = linked(request, reply);
    if (!share) return;
    const user = sessionOf(request, reply);
    if (user === undefined) return;
    share.joins += 1;
    await pass(share, 'join');
    const displayName = displayNameOf(request);
    if (!displayName) return refuse(reply, 400, 'invalid_request');
    // An account has one participant per share: joining again answers with it.
    const member = user && share.members.get(user.userId);
    if (member) return participantRef(member);
    if (share.participants.size + share.members.size >= SHARE_LIMITS.participantsPerShare) return refuse(reply, 429, 'quota_exceeded');
    return reply.code(201).send(user ? participantRef(mock.addMember(share, user, displayName)) : mock.addReviewer(share, displayName));
  });

  // Hands this browser's guest to the account: the guest becomes its participant, or its comments join the one it has.
  app.post('/api/s/participants/claim', async (request, reply) => {
    const share = linked(request, reply);
    if (!share) return;
    const user = sessionOf(request, reply);
    if (user === undefined) return;
    if (!user) return refuse(reply, 404, 'not_found');
    await pass(share, 'claim');
    const guest = guestOf(share, request);
    let member = share.members.get(user.userId);
    if (guest) {
      share.participants.delete(guest.participantToken);
      // As on the service, keep the identity the author knows when the account only has private drafts.
      const comments = [...share.comments.values()];
      const sent = reviewer => comments.some(comment => comment.participantId === reviewer.participantId && comment.sentAt);
      const keepGuest = !member || (sent(guest) && !sent(member));
      const from = keepGuest ? member : guest;
      if (keepGuest) {
        member = participantRef(guest);
        share.members.set(user.userId, member);
      }
      for (const comment of comments) {
        if (comment.participantId === from?.participantId) comment.participantId = member.participantId;
      }
    }
    share.claims += 1;
    return { participant: member ? participantRef(member) : null };
  });

  app.patch('/api/s/participants/me', async (request, reply) => {
    const { reviewer } = reviewerOf(request, reply);
    if (!reviewer) return;
    const displayName = displayNameOf(request);
    if (!displayName) return refuse(reply, 400, 'invalid_request');
    reviewer.displayName = displayName;
    return participantRef(reviewer);
  });

  app.get('/api/s/comments', async (request, reply) => {
    const share = linked(request, reply);
    if (!share) return;
    const user = sessionOf(request, reply);
    if (user === undefined) return;
    const reviewer = user ? share.members.get(user.userId) : guestOf(share, request);
    // An account that has not commented here has nothing listed; a participant token names a reviewer or nothing.
    if (!reviewer && user) return { participant: null, comments: [], unsentDeletions: 0, next: null };
    if (!reviewer) return refuse(reply, 404, 'not_found');
    if (user) await pass(share, 'accountList');
    if (unavailable(share, reply, 'failLists')) return;
    const limit = Number(request.query.limit ?? SHARE_LIMITS.pageSize);
    if (!Number.isInteger(limit) || limit < 1 || limit > SHARE_LIMITS.pageSize) return refuse(reply, 400, 'invalid_request');
    const all = [...share.comments.values()].filter(comment => comment.participantId === reviewer.participantId);
    const own = all.filter(comment => !comment.deletedAt);
    const start = request.query.after ? own.findIndex(comment => comment.commentId === request.query.after) + 1 : 0;
    const listed = own.slice(start, start + limit);
    return {
      participant: participantRef(reviewer),
      comments: listed.map(guestComment),
      // Comments the author has and the reviewer deleted since: no longer listed, and delivered by the next send.
      unsentDeletions: all.filter(comment => comment.deletedAt && pendingOf(comment)).length,
      next: start + limit < own.length ? listed.at(-1).commentId : null,
    };
  });

  app.put('/api/s/comments/:clientId', async (request, reply) => {
    const { share, reviewer } = reviewerOf(request, reply);
    if (!reviewer) return;
    const { clientId } = request.params;
    const { version, kind, page, rect, rects, quote, body } = request.body ?? {};
    share.writes.push({ method: 'PUT', clientId, body, version });
    await pass(share, 'write');
    if (unavailable(share, reply, 'failWrites')) return;
    if (typeof body !== 'string') return refuse(reply, 400, 'invalid_request');
    if (chars(body) > SHARE_LIMITS.bodyChars) return refuse(reply, 413, 'too_large');
    const existing = ownComment(share, reviewer, clientId);
    if (existing?.deletedAt) {
      // A deletion the author does not have yet is taken back: the comment returns as it was, with the request's
      // text. One the author never had, and one whose deletion was sent, stay deleted.
      if (existing.sentBody === null || existing.sentDeleted) return refuse(reply, 409, 'deleted');
      existing.deletedAt = null;
    }
    if (existing) {
      // Only the text is replaced, and a request with the stored text changes nothing.
      if (existing.body !== body) Object.assign(existing, { body, updatedAt: mock.now() });
      return guestComment(existing);
    }
    // The mark is on a version of the share, whichever is the latest, and on one of its pages.
    const marked = share.versions.find(item => item.version === version);
    const valid = UUID.test(clientId) && [null, 'delete', 'point'].includes(kind)
      && marked !== undefined && Number.isInteger(page) && page >= 0 && page < marked.pageCount
      && isRect(rect) && Array.isArray(rects) && rects.length <= SHARE_LIMITS.rectsPerComment && rects.every(isRect)
      && typeof quote === 'string' && chars(quote) <= SHARE_LIMITS.quoteChars;
    if (!valid) return refuse(reply, 400, 'invalid_request');
    // The author has nothing of a new comment until the reviewer sends.
    const created = mock.addComment(share, reviewer, body, { clientId, version, kind, page, rect, rects, quote, sent: false }, share.comments.has(clientId) ? ownKey(reviewer, clientId) : clientId);
    return reply.code(201).send(guestComment(created));
  });

  app.delete('/api/s/comments/:clientId', async (request, reply) => {
    const { share, reviewer } = reviewerOf(request, reply);
    if (!reviewer) return;
    const { clientId } = request.params;
    share.writes.push({ method: 'DELETE', clientId });
    await pass(share, 'write');
    if (unavailable(share, reply, 'failWrites')) return;
    const existing = ownComment(share, reviewer, clientId);
    if (!existing) return refuse(reply, 404, 'not_found');
    existing.deletedAt ??= mock.now();
    return reply.code(204).send();
  });

  // Delivers everything the reviewer has that the author has not: new comments, changed text, deletions.
  app.post('/api/s/send', async (request, reply) => {
    const { share, reviewer } = reviewerOf(request, reply);
    if (!reviewer) return;
    await pass(share, 'send');
    if (unavailable(share, reply, 'failSends')) return;
    const pending = [...share.comments.values()].filter(comment => comment.participantId === reviewer.participantId && pendingOf(comment));
    const sentAt = pending.length ? mock.now() : null;
    for (const comment of pending) Object.assign(comment, { sentBody: comment.body, sentDeleted: comment.deletedAt !== null, sentAt });
    share.sends.push(pending.length);
    return { sentAt, changes: pending.length };
  });

  const accountOf = user => ({ name: user.name, email: user.email });
  const originOf = request => `http://${request.headers.host}`;
  app.get('/api/account', async request => {
    // A session outlives the offer: one from before sign-in was turned off still names its account.
    const user = mock.sessions.get(request.headers[SHARE_HEADER_ACCOUNT.toLowerCase()]);
    return {
      signIn: mock.signIn ? { authorizeUrl: `${originOf(request)}/provider/authorize`, clientId: PROVIDER_CLIENT, scope: SHARE_SIGN_IN_SCOPE } : null,
      account: user ? accountOf(user) : null,
    };
  });

  // Turns the provider's code into a session, once, and only with the verifier its challenge was made from.
  app.post('/api/account/session', async (request, reply) => {
    mock.exchanges += 1;
    if (!mock.signIn) return refuse(reply, 404, 'not_found');
    const { code, verifier } = request.body ?? {};
    const grant = mock.provider.codes.get(code);
    mock.provider.codes.delete(code);
    const challenge = typeof verifier === 'string' ? createHash('sha256').update(verifier).digest('base64url') : '';
    if (!grant || grant.challenge !== challenge) return refuse(reply, 400, 'sign_in_failed');
    return reply.code(201).send({ sessionToken: mock.addSession(grant.user), account: accountOf(grant.user) });
  });

  app.delete('/api/account/session', async (request, reply) => {
    mock.sessions.delete(request.headers[SHARE_HEADER_ACCOUNT.toLowerCase()]);
    return reply.code(204).send();
  });

  // The account provider's authorization page. In production it is another site; the viewer only needs its address.
  app.get('/provider/authorize', async (request, reply) => {
    const { query } = request;
    mock.provider.requests.push(query);
    const back = `${originOf(request)}/`;
    const valid = query.response_type === 'code' && query.client_id === PROVIDER_CLIENT && query.redirect_uri === back
      && query.scope === SHARE_SIGN_IN_SCOPE && query.code_challenge_method === 'S256' && /^[\w-]{43}$/.test(query.code_challenge ?? '') && query.state;
    if (!valid) return reply.code(400).type('text/plain').send('Invalid authorization request');
    if (mock.provider.answer === 'page') return reply.type('text/html; charset=utf-8').send('<!doctype html><title>Sign in</title><h1>Sign in to Papilot</h1>');
    const answer = new URL(back);
    if (mock.provider.answer === 'deny' || !mock.provider.user) {
      answer.searchParams.set('error', 'access_denied');
    } else {
      const code = `code_${randomUUID()}`;
      mock.provider.codes.set(code, { challenge: query.code_challenge, user: mock.provider.user });
      answer.searchParams.set('code', code);
    }
    answer.searchParams.set('state', query.state);
    return reply.redirect(answer.href);
  });

  // The built viewer at the root, with the CSP on its HTML. Any other path is a file or not found.
  const indexHtml = fs.readFileSync(path.join(DIST_SHARE, 'index.html'));
  await app.register(staticFiles, { root: DIST_SHARE, index: false });
  const serveViewer = async (_request, reply) => reply
    .header('Content-Security-Policy', SHARE_CSP)
    .header('Cache-Control', 'no-cache')
    .type('text/html; charset=utf-8')
    .send(indexHtml);
  app.get('/', serveViewer);
  app.setNotFoundHandler((_request, reply) => refuse(reply, 404, 'not_found'));

  await app.listen({ host: '127.0.0.1', port: 0 });
  return { app, urls, origin: `http://127.0.0.1:${app.server.address().port}` };
}

/**
 * Starts the mock service and a browser. Screenshots go to test-results/<name>/. `problems` collects the CSP
 * violations and uncaught errors of every page opened with `openTab`, and `urls` every request's path and query.
 */
export async function startHarness(name) {
  const screenshots = path.resolve('test-results', name);
  fs.rmSync(screenshots, { recursive: true, force: true });
  fs.mkdirSync(screenshots, { recursive: true });
  const mock = createMock();
  const { app, urls, origin } = await startServer(mock);
  const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });

  const problems = [];
  async function openTab(context, label) {
    const page = await context.newPage();
    await page.addInitScript(() => document.addEventListener('securitypolicyviolation', event => {
      console.error(`CSP violation: ${event.effectiveDirective} ${event.blockedURI}`);
    }));
    page.on('pageerror', error => problems.push(`${label}: ${error.message}`));
    page.on('console', message => {
      if (message.type() === 'error' && /Content Security Policy|Refused to|CSP violation/i.test(message.text())) problems.push(`${label}: ${message.text()}`);
    });
    return page;
  }
  const desktop = (scheme = 'light') => browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: scheme, locale: 'en-US' });
  const shot = (page, file) => page.screenshot({ path: path.join(screenshots, `${file}.png`), animations: 'disabled' });
  async function openPaper(page, token) {
    await page.goto(`${origin}/#${token}`, { waitUntil: 'networkidle' });
    await paperShown(page);
  }
  return { mock, app, urls, origin, browser, problems, screenshots, openTab, desktop, shot, openPaper };
}

export const items = page => page.locator('.note-list > li');
export const card = (page, comment) => page.locator(`.note-list > li[data-note="${comment.clientId}"]`);
export const editButton = item => item.getByRole('button', { name: /^Edit note \d+$/ });
export const deleteButton = item => item.getByRole('button', { name: /^Delete note \d+$/ });
// The note open on the paper. The list shows each comment on the same card, inline.
export const popover = page => page.locator('.pdf-note-card:not(.pdf-note-inline)');
export const reviewerName = page => page.locator('.share-name-chip > span:last-child');
export const nameDialog = page => page.locator('dialog.share-dialog[open]');
export const composer = page => page.locator('.pdf-note-compose .pdf-note-input');
export const live = share => [...share.comments.values()].filter(comment => !comment.deletedAt);
// The text of each comment as the author has it: what was last sent and not taken back.
export const delivered = share => [...share.comments.values()].filter(comment => comment.sentBody !== null && !comment.sentDeleted).map(comment => comment.sentBody);
// Everything the author has of a share's comments: what a pull would bring, and when each last changed for the author.
export const authorHas = share => [...share.comments.values()].filter(comment => comment.sentBody !== null)
  .map(comment => ({ commentId: comment.commentId, body: comment.sentBody, deleted: comment.sentDeleted, sentAt: comment.sentAt }));
// The panel's foot, the button that sends, and the toolbar's version menu.
export const foot = page => page.locator('.pdf-reading-notes-foot');
export const sendButton = page => foot(page).getByRole('button', { name: 'Send', exact: true });
export const versionMenu = page => page.locator('.share-version select');
// The comments that have no place on the version shown, under their heading.
export const otherVersions = page => page.locator('.share-other-versions .note-list > li');
// What a card says of its comment's standing with the author: nothing once the author has it as it is.
export const unsentMark = item => item.locator('.share-comment-unsent');
// The line that says a send went through.
export const sentLine = page => foot(page).locator('.share-sent');

// Sends what the reviewer has that the author has not, and waits for the foot to say it went through.
// A send from another tab or device of the reviewer: the request reaches the service without the page.
export async function sendElsewhere(origin, token, reviewer) {
  const response = await fetch(`${origin}/api/s/send`, { method: 'POST', headers: { [SHARE_HEADER_LINK]: token, [SHARE_HEADER_PARTICIPANT]: reviewer.participantToken } });
  expect(response.status).toBe(200);
  return response.json();
}

export async function sendAll(page) {
  await sendButton(page).click();
  await expect(sentLine(page)).toHaveText('Sent to the author.');
}

// The paper is on screen with its text, ready to be marked.
export const paperShown = page => expect(page.locator('.pdf-container .textLayer span').first()).toBeVisible({ timeout: 20_000 });

// Starts a sticky note at a place on the first page (fractions of its width and height, within the part of the
// page on screen) and writes its text.
export async function writeNote(page, text, [x, y] = [0.45, 0.25]) {
  // An earlier note's card may have scrolled the paper to show itself.
  await page.locator('.pdf-container').evaluate(element => { element.scrollTop = 0; });
  await page.locator('.pdf-rail button[aria-label="Sticky note"]').click();
  const box = await page.locator('.pdf-container .page[data-page-number="1"]').boundingBox();
  await page.mouse.click(box.x + box.width * x, box.y + box.height * y);
  await composer(page).fill(text);
}
export async function addNote(page, text, place) {
  await writeNote(page, text, place);
  await composer(page).press('Enter');
}

export async function join(page, name) {
  await nameDialog(page).getByLabel('Name').fill(name);
  await nameDialog(page).getByRole('button', { name: 'Continue', exact: true }).click();
}

export async function editCard(item, text) {
  await editButton(item).click();
  await item.locator('textarea').fill(text);
  await item.locator('textarea').press('Enter');
}

// What the viewer's beforeunload listener answers now: whether leaving the page would ask first.
export const leaveAsks = page => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
// Nothing is unsaved any more. A save in flight counts as unsaved, so this waits for the page to stop asking: read once,
// right after the saved text appeared, the answer was still yes on a busy machine.
export const leavesFreely = (page, message) => expect.poll(() => leaveAsks(page), { message }).toBe(false);

// The tab is looked at again. Playwright keeps every page focused and visible, so the event is sent by hand.
export const refocus = page => page.evaluate(() => { window.dispatchEvent(new Event('focus')); });

// A browser that already is a reviewer of the share: its storage holds them before any page loads.
export const remember = (context, share, reviewer) => context.addInitScript(([key, value]) => {
  if (!localStorage.getItem(key)) localStorage.setItem(key, value);
}, [`papilot-share:${share.shareId}`, JSON.stringify(reviewer)]);

// Lets this tab's next save reach the server and loses the answer on its way back.
export const loseNextAnswer = page => page.route(/\/api\/s\/comments\/[^/?]+$/, async route => {
  await route.fetch();
  await route.abort('failed');
}, { times: 1 });

// Holds the answer to this tab's next save or deletion once the server has given it, while later ones go through.
export async function holdNextAnswer(page) {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route(/\/api\/s\/comments\/[^/?]+$/, async route => {
    const response = await route.fetch();
    await gate;
    await route.fulfill({ response });
  }, { times: 1 });
  return release;
}

// Presses on a control as a hand does, holding the button for a moment before letting go.
export async function slowClick(page, target) {
  const box = await target.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(150);
  await page.mouse.up();
}

// Holds this tab's next comment list after the server has answered it, so the tab gets it as old as when it asked.
// `answered` resolves once the server has; `deliver()` hands the answer to the tab and resolves once it has it.
export async function holdNextList(page) {
  let markAnswered;
  let release;
  let markDelivered;
  const answered = new Promise(resolve => { markAnswered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const delivered = new Promise(resolve => { markDelivered = resolve; });
  await page.route(/\/api\/s\/comments\?/, async route => {
    const response = await route.fetch();
    markAnswered();
    await gate;
    await route.fulfill({ response });
    markDelivered();
  }, { times: 1 });
  return { answered, deliver: () => { release(); return delivered; } };
}
