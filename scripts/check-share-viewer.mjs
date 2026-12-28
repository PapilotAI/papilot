// Drives the built reviewer viewer (dist-share) in a browser against an in-memory mock of the Share Worker guest
// API that follows docs/share-links.md, served with the Worker's headers and CSP. A check that depends on the order
// of two answers holds one of them at a gate. Screenshots go to test-results/share-viewer/.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';
import { dragPdfText } from './pdf-selection-fixture.mjs';
import { SHARE_HEADER_LINK, SHARE_HEADER_PARTICIPANT, SHARE_LIMITS } from '../src/share-contract.ts';

const DIST_SHARE = path.resolve('dist-share');
const SCREENSHOT_DIR = path.resolve('test-results/share-viewer');
fs.rmSync(SCREENSHOT_DIR, { recursive: true, force: true });
fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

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
function buildCjkPdf() {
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

const paperPdf = fs.readFileSync(path.resolve('examples/papilot-paper/preview/main.pdf'));
const PAPER_PAGES = 26;

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const isRect = rect => Array.isArray(rect) && rect.length === 4 && rect.every(Number.isFinite)
  && rect[0] >= 0 && rect[0] <= rect[2] && rect[2] <= 1 && rect[1] >= 0 && rect[1] <= rect[3] && rect[3] <= 1;
const chars = text => [...text].length;
const refuse = (reply, status, code) => { reply.code(status).send({ error: code, code }); };
const guestComment = ({ participantId: _participant, deletedAt: _deleted, ...comment }) => comment;

// The guest API's state: shares by link token, each with its reviewers and their comments.
function createMock() {
  const shares = new Map();
  let clock = Date.UTC(2026, 11, 20);
  let ids = 0;
  const now = () => new Date(clock += 1000).toISOString();
  return {
    shares,
    now,
    addShare(token, shareId, title, options = {}) {
      const share = {
        shareId, title, authorName: 'Cui Chen', status: 'active', pdf: paperPdf, pageCount: PAPER_PAGES, expiresAt: '2027-01-26T00:00:00.000Z',
        ...options,
        participants: new Map(), // participant token -> { participantId, participantToken, displayName }
        comments: new Map(), // clientId -> the comment, with its participantId and deletedAt, oldest first
        joins: 0, // POST /participants requests that arrived
        writes: [], // PUT and DELETE requests that arrived
        views: 0, // GET /share requests answered
        failWrites: 0, failLists: 0, // how many of the next ones answer 503
        gates: {}, held: {},
      };
      shares.set(token, share);
      return share;
    },
    addReviewer(share, displayName) {
      const reviewer = { participantId: `prt_${++ids}`, participantToken: `ptok_${randomUUID()}`, displayName };
      share.participants.set(reviewer.participantToken, reviewer);
      return reviewer;
    },
    addComment(share, reviewer, body, mark = {}) {
      const at = now();
      const comment = {
        commentId: `cmt_${String(++ids).padStart(6, '0')}`, clientId: randomUUID(), participantId: reviewer.participantId,
        kind: 'point', page: 0, rect: [0.4, 0.3, 0.4, 0.3], rects: [], quote: '', ...mark, body, createdAt: at, updatedAt: at, deletedAt: null,
      };
      share.comments.set(comment.clientId, comment);
      return comment;
    },
  };
}

// Holds a share's requests of one kind ('view', 'join', 'write') at the server until released, so a check can act
// while one is in flight. `share.held[kind]` counts the requests waiting there.
function hold(share, kind) {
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
  // The share's reviewer a request names with its participant token.
  function reviewerOf(request, reply) {
    const share = linked(request, reply);
    if (!share) return {};
    const reviewer = share.participants.get(request.headers[SHARE_HEADER_PARTICIPANT.toLowerCase()]);
    if (!reviewer) refuse(reply, 404, 'not_found');
    return { share, reviewer };
  }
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
      pdf: share.pdf ? { byteSize: share.pdf.length, pageCount: share.pageCount } : null,
    };
  });

  app.get('/api/s/pdf', async (request, reply) => {
    const share = linked(request, reply);
    if (!share) return;
    if (!share.pdf) return refuse(reply, 404, 'not_found');
    return reply
      .header('Content-Type', 'application/pdf')
      .header('Content-Disposition', 'attachment; filename="paper.pdf"')
      .header('Content-Security-Policy', "sandbox; default-src 'none'")
      .send(share.pdf);
  });

  app.post('/api/s/participants', async (request, reply) => {
    const share = linked(request, reply);
    if (!share) return;
    share.joins += 1;
    await pass(share, 'join');
    const displayName = displayNameOf(request);
    if (!displayName) return refuse(reply, 400, 'invalid_request');
    if (share.participants.size >= SHARE_LIMITS.participantsPerShare) return refuse(reply, 429, 'quota_exceeded');
    return reply.code(201).send(mock.addReviewer(share, displayName));
  });

  app.patch('/api/s/participants/me', async (request, reply) => {
    const { reviewer } = reviewerOf(request, reply);
    if (!reviewer) return;
    const displayName = displayNameOf(request);
    if (!displayName) return refuse(reply, 400, 'invalid_request');
    reviewer.displayName = displayName;
    return { participantId: reviewer.participantId, displayName };
  });

  app.get('/api/s/comments', async (request, reply) => {
    const { share, reviewer } = reviewerOf(request, reply);
    if (!reviewer || unavailable(share, reply, 'failLists')) return;
    const limit = Number(request.query.limit ?? SHARE_LIMITS.pageSize);
    if (!Number.isInteger(limit) || limit < 1 || limit > SHARE_LIMITS.pageSize) return refuse(reply, 400, 'invalid_request');
    const own = [...share.comments.values()].filter(comment => comment.participantId === reviewer.participantId && !comment.deletedAt);
    const start = request.query.after ? own.findIndex(comment => comment.commentId === request.query.after) + 1 : 0;
    const listed = own.slice(start, start + limit);
    return {
      participant: { participantId: reviewer.participantId, displayName: reviewer.displayName },
      comments: listed.map(guestComment),
      next: start + limit < own.length ? listed.at(-1).commentId : null,
    };
  });

  app.put('/api/s/comments/:clientId', async (request, reply) => {
    const { share, reviewer } = reviewerOf(request, reply);
    if (!reviewer) return;
    const { clientId } = request.params;
    const { kind, page, rect, rects, quote, body } = request.body ?? {};
    share.writes.push({ method: 'PUT', clientId, body });
    await pass(share, 'write');
    if (unavailable(share, reply, 'failWrites')) return;
    if (typeof body !== 'string') return refuse(reply, 400, 'invalid_request');
    if (chars(body) > SHARE_LIMITS.bodyChars) return refuse(reply, 413, 'too_large');
    const existing = share.comments.get(clientId);
    if (existing && existing.participantId !== reviewer.participantId) return refuse(reply, 404, 'not_found');
    if (existing?.deletedAt) return refuse(reply, 409, 'deleted');
    if (existing) {
      // Only the text is replaced, and a request with the stored text changes nothing.
      if (existing.body !== body) Object.assign(existing, { body, updatedAt: mock.now() });
      return guestComment(existing);
    }
    const valid = UUID.test(clientId) && [null, 'delete', 'point'].includes(kind)
      && Number.isInteger(page) && page >= 0 && page < share.pageCount
      && isRect(rect) && Array.isArray(rects) && rects.length <= SHARE_LIMITS.rectsPerComment && rects.every(isRect)
      && typeof quote === 'string' && chars(quote) <= SHARE_LIMITS.quoteChars;
    if (!valid) return refuse(reply, 400, 'invalid_request');
    return reply.code(201).send(guestComment(mock.addComment(share, reviewer, body, { clientId, kind, page, rect, rects, quote })));
  });

  app.delete('/api/s/comments/:clientId', async (request, reply) => {
    const { share, reviewer } = reviewerOf(request, reply);
    if (!reviewer) return;
    const { clientId } = request.params;
    share.writes.push({ method: 'DELETE', clientId });
    await pass(share, 'write');
    if (unavailable(share, reply, 'failWrites')) return;
    const existing = share.comments.get(clientId);
    if (!existing || existing.participantId !== reviewer.participantId) return refuse(reply, 404, 'not_found');
    existing.deletedAt ??= mock.now();
    return reply.code(204).send();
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

const mock = createMock();
const { app, urls, origin } = await startServer(mock);
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });

// CSP violations and uncaught errors of every page, with the page they came from.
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
const shot = (page, name) => page.screenshot({ path: path.join(SCREENSHOT_DIR, `${name}.png`), animations: 'disabled' });
const items = page => page.locator('.note-list > li');
const card = (page, comment) => page.locator(`.note-list > li[data-note="${comment.clientId}"]`);
const editButton = item => item.getByRole('button', { name: /^Edit note \d+$/ });
const deleteButton = item => item.getByRole('button', { name: /^Delete note \d+$/ });
// The note open on the paper. The list shows each comment on the same card, inline.
const popover = page => page.locator('.pdf-note-card:not(.pdf-note-inline)');
const reviewerName = page => page.locator('.share-name-chip > span:last-child');
const nameDialog = page => page.locator('dialog.share-dialog[open]');
const composer = page => page.locator('.pdf-note-compose .pdf-note-input');
const live = share => [...share.comments.values()].filter(comment => !comment.deletedAt);

// The paper is on screen with its text, ready to be marked.
const paperShown = page => expect(page.locator('.pdf-container .textLayer span').first()).toBeVisible({ timeout: 20_000 });
async function openPaper(page, token) {
  await page.goto(`${origin}/#${token}`, { waitUntil: 'networkidle' });
  await paperShown(page);
}

// Starts a sticky note at a place on the first page (fractions of its width and height, within the part of the
// page on screen) and writes its text.
async function writeNote(page, text, [x, y] = [0.45, 0.25]) {
  // An earlier note's card may have scrolled the paper to show itself.
  await page.locator('.pdf-container').evaluate(element => { element.scrollTop = 0; });
  await page.locator('.pdf-rail button[aria-label="Sticky note"]').click();
  const box = await page.locator('.pdf-container .page[data-page-number="1"]').boundingBox();
  await page.mouse.click(box.x + box.width * x, box.y + box.height * y);
  await composer(page).fill(text);
}
async function addNote(page, text, place) {
  await writeNote(page, text, place);
  await composer(page).press('Enter');
}

async function join(page, name) {
  await nameDialog(page).getByLabel('Name').fill(name);
  await nameDialog(page).getByRole('button', { name: 'Continue' }).click();
}

async function editCard(item, text) {
  await editButton(item).click();
  await item.locator('textarea').fill(text);
  await item.locator('textarea').press('Enter');
}

// What the viewer's beforeunload listener answers now: whether leaving the page would ask first.
const leaveAsks = page => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));

// The tab is looked at again. Playwright keeps every page focused and visible, so the event is sent by hand.
const refocus = page => page.evaluate(() => { window.dispatchEvent(new Event('focus')); });

// A browser that already is a reviewer of the share: its storage holds them before any page loads.
const remember = (context, share, reviewer) => context.addInitScript(([key, value]) => {
  if (!localStorage.getItem(key)) localStorage.setItem(key, value);
}, [`papilot-share:${share.shareId}`, JSON.stringify(reviewer)]);

// Lets this tab's next save reach the server and loses the answer on its way back.
const loseNextAnswer = page => page.route(/\/api\/s\/comments\/[^/?]+$/, async route => {
  await route.fetch();
  await route.abort('failed');
}, { times: 1 });

// Holds the answer to this tab's next save or deletion once the server has given it, while later ones go through.
async function holdNextAnswer(page) {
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
async function slowClick(page, target) {
  const box = await target.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(150);
  await page.mouse.up();
}

// Holds this tab's next comment list after the server has answered it, so the tab gets it as old as when it asked.
// `answered` resolves once the server has; `deliver()` hands the answer to the tab and resolves once it has it.
async function holdNextList(page) {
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

try {
  // 1. One reviewer on a desktop: comment, edit, delete, reload, saves that fail, and the leave-page prompt.
  {
    const TOKEN = 'tok_active_paper_123456';
    const share = mock.addShare(TOKEN, 'shr_active01', 'Papilot: Structured Review Loops for LaTeX Papers');
    const context = await desktop();
    const page = await openTab(context, 'desktop');
    const prompts = [];
    page.on('dialog', dialog => {
      prompts.push(dialog.type());
      void dialog.dismiss();
    });

    // A link without its token asks for the whole link, and reads the token from it without sending it anywhere.
    await page.goto(`${origin}/`, { waitUntil: 'networkidle' });
    await expect(page.getByRole('heading', { name: 'Open a shared paper' })).toBeVisible();
    await shot(page, '01-missing-token');
    await page.getByLabel('Share link').fill('https://share.papilot.ai/');
    await page.getByRole('button', { name: 'Open paper' }).click();
    await expect(page.getByText('Paste a valid share link containing a token after #.')).toBeVisible();
    await page.getByLabel('Share link').fill(`https://share.papilot.ai/#${TOKEN}`);
    await page.getByRole('button', { name: 'Open paper' }).click();
    await expect(page.locator('.share-heading h1')).toHaveText(share.title);
    await paperShown(page);
    assert.equal(await page.evaluate(() => location.hash), `#${TOKEN}`);
    await expect(page.locator('.pdf-pages')).toHaveText(`/ ${PAPER_PAGES}`);
    await expect(page.locator('.share-comments-empty')).toHaveText('Select text or use a marking tool to leave a comment.');
    await expect(page.locator('.share-name-chip')).toHaveCount(0);
    await expect(page.locator('.share-brand-link')).toHaveAttribute('href', 'https://papilot.ai');
    await shot(page, '02-empty');

    // The first comment asks who is commenting. Its text is not saved yet, so leaving the page would ask.
    assert.equal(await leaveAsks(page), false);
    await writeNote(page, 'Tighten the introduction framing here.', [0.3, 0.12]);
    assert.equal(await leaveAsks(page), true, 'the composer holds unsaved text');
    await composer(page).press('Enter');
    await expect(nameDialog(page)).toContainText('Your comments can be edited later from this browser.');
    await shot(page, '03-name-dialog');

    // The save is held at the server. The composer shows it, and sends nothing else for the comment.
    let release = hold(share, 'write');
    await join(page, 'Dr. Ada Lovelace');
    await expect.poll(() => share.held.write).toBe(1);
    await expect(nameDialog(page)).toHaveCount(0);
    await expect(composer(page)).toHaveJSProperty('readOnly', true);
    await composer(page).press('Enter');
    assert.equal(await leaveAsks(page), true, 'a save is in flight');
    await shot(page, '04-composer-saving');
    release();
    await expect(items(page)).toHaveCount(1);
    await expect(items(page).first()).toContainText('Tighten the introduction framing here.');
    await expect(page.locator('.note-point')).toHaveCount(1);
    await expect(reviewerName(page)).toHaveText('Dr. Ada Lovelace');
    assert.equal(share.writes.length, 1);
    assert.equal(await leaveAsks(page), false);

    // The browser keeps who the reviewer is and the name they last used, and nothing of their comments. (The PDF
    // view keeps its zoom under a key of its own.)
    const stored = await page.evaluate(() => ({ ...localStorage }));
    assert.deepEqual(Object.keys(stored).filter(key => key.startsWith('papilot-share:')).sort(), ['papilot-share:name', 'papilot-share:shr_active01']);
    assert.deepEqual(JSON.parse(stored['papilot-share:shr_active01']), [...share.participants.values()][0]);
    assert.ok(!JSON.stringify(stored).includes('introduction'), 'no comment text is stored');

    // A region, text struck out, and a note on selected text, marked as the workspace marks them.
    const firstPage = page.locator('.pdf-container .page[data-page-number="1"]');
    const box = await firstPage.boundingBox();
    await page.locator('.pdf-rail button[aria-label="Region"]').click();
    await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.4);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.52, { steps: 6 });
    await page.mouse.up();
    await composer(page).fill('Consider moving this figure closer to Section 2.');
    await composer(page).press('Enter');
    await expect(items(page)).toHaveCount(2);
    await expect(page.locator('.note-box')).toHaveCount(1);
    const words = firstPage.locator('.textLayer span').filter({ hasText: /[A-Za-z]{6,}/ });
    await page.locator('.pdf-rail button[aria-label="Delete"]').click();
    await dragPdfText(page, words.nth(3));
    await expect(items(page)).toHaveCount(3);
    await expect(items(page).nth(2)).toContainText('Delete this text');
    await page.locator('.pdf-rail button[aria-label="Select"]').click();
    await dragPdfText(page, words.nth(1));
    await page.locator('.add-note').click();
    await composer(page).fill('Define this term on first use.');
    await composer(page).press('Enter');
    await expect(items(page)).toHaveCount(4);
    assert.deepEqual(live(share).map(comment => comment.kind), ['point', null, 'delete', null]);
    assert.ok(live(share)[3].quote.length > 0 && live(share)[3].rects.length > 0, 'a note on text carries its quote and rects');
    // No badge says a comment is saved: the state shows only while a save is pending or failed.
    await expect(page.locator('.share-comment-status, .note-list > li [role="alert"]')).toHaveCount(0);
    await shot(page, '05-comments');

    // Edit from the list. While the save is held, the card shows it and its text cannot change.
    const [first, second, struck] = live(share);
    // The save button takes the Edit button's place, so a second click there does not reach Delete.
    const place = async button => { const { x, y } = await button.boundingBox(); return [Math.round(x), Math.round(y)]; };
    const deletePlace = await place(deleteButton(card(page, first)));
    await editButton(card(page, first)).click();
    assert.deepEqual(await place(deleteButton(card(page, first))), deletePlace);
    await card(page, first).locator('textarea').fill('Tighten the introduction and cite prior work.');
    release = hold(share, 'write');
    await card(page, first).locator('textarea').press('Enter');
    await expect.poll(() => share.held.write).toBe(1);
    await expect(card(page, first).locator('.share-comment-status')).toHaveText('Saving…');
    await expect(card(page, first)).toHaveAttribute('aria-busy', 'true');
    await expect(card(page, first).locator('textarea')).toHaveJSProperty('readOnly', true);
    await card(page, first).locator('textarea').press('Enter');
    assert.equal(await leaveAsks(page), true, 'a save is in flight');
    await shot(page, '06-card-saving');
    let writes = share.writes.length;
    release();
    await expect(card(page, first).locator('.pdf-note-text')).toHaveText('Tighten the introduction and cite prior work.');
    await expect(card(page, first).locator('.share-comment-status')).toHaveCount(0);
    assert.equal(share.writes.length, writes, 'the comment sent one request');
    assert.equal(first.body, 'Tighten the introduction and cite prior work.');

    // A save that fails keeps the text in its editor with the reason, also while the panel is closed.
    share.failWrites = 1;
    await editCard(card(page, second), 'Move this figure next to Section 2.');
    await expect(card(page, second).locator('[role="alert"]')).toHaveText('Could not save');
    await expect(card(page, second).locator('textarea')).toHaveValue('Move this figure next to Section 2.');
    assert.equal(second.body, 'Consider moving this figure closer to Section 2.');
    assert.equal(await leaveAsks(page), true, 'the editor holds unsaved text');
    await shot(page, '07-save-failed');
    // A click elsewhere tries again; here it is the click that closes the panel.
    share.failWrites = Infinity;
    await page.getByRole('button', { name: 'Close comments' }).click();
    await expect(page.locator('.share-banner[role="alert"]')).toContainText('One of your comments is not saved.');
    await shot(page, '07b-unsaved-in-closed-panel');
    share.failWrites = 0;
    await page.locator('.share-banner').getByRole('button', { name: 'Show comments' }).click();
    await expect(page.locator('.share-banner')).toHaveCount(0);
    await expect(page.locator('.share-comments-toggle')).toBeVisible();
    await expect(card(page, second).locator('textarea')).toHaveValue('Move this figure next to Section 2.');

    // Leaving now asks the reviewer, and staying keeps the text. Saving again sends it.
    await page.close({ runBeforeUnload: true });
    await expect.poll(() => prompts).toEqual(['beforeunload']);
    await expect(card(page, second).locator('textarea')).toHaveValue('Move this figure next to Section 2.');
    await card(page, second).getByRole('button', { name: 'Save comment' }).click();
    await expect(card(page, second).locator('.pdf-note-text')).toHaveText('Move this figure next to Section 2.');
    await expect(card(page, second).locator('[role="alert"]')).toHaveCount(0);
    assert.equal(second.body, 'Move this figure next to Section 2.');
    assert.equal(await leaveAsks(page), false);

    // A new comment's answer is lost after the server stored it. The text stays in the composer, and saving it
    // again repeats the request, which the server answers with the comment it has: one comment, not two.
    await loseNextAnswer(page);
    await addNote(page, 'State the sample size.', [0.8, 0.3]);
    await expect(page.locator('.pdf-note-compose [role="alert"]')).toHaveText('Check your connection and try again.');
    await expect(composer(page)).toHaveValue('State the sample size.');
    assert.equal(live(share).length, 5);
    await expect(items(page)).toHaveCount(4);
    await shot(page, '08-create-answer-lost');
    await composer(page).press('Enter');
    await expect(items(page)).toHaveCount(5);
    assert.equal(live(share).length, 5);
    const creates = share.writes.slice(-2);
    assert.deepEqual(creates.map(write => write.body), ['State the sample size.', 'State the sample size.']);
    assert.equal(creates[0].clientId, creates[1].clientId, 'the same request is sent again');

    // The note card on the PDF edits and deletes the same comment. Undoing the deletion writes it as a new comment.
    const sample = live(share)[4];
    await expect(popover(page).locator('.pdf-note-text')).toHaveText('State the sample size.');
    const popoverDelete = await place(popover(page).locator('.pdf-note-delete'));
    await popover(page).locator('.pdf-note-edit-control').click();
    assert.deepEqual(await place(popover(page).locator('.pdf-note-delete')), popoverDelete);
    await popover(page).locator('.pdf-note-input').fill('State the sample size and power.');
    await popover(page).locator('.pdf-note-input').press('Enter');
    await expect(card(page, sample).locator('.pdf-note-text')).toHaveText('State the sample size and power.');
    assert.equal(sample.body, 'State the sample size and power.');
    await page.locator(`.note-tag[data-note="${sample.clientId}"]`).click();
    await popover(page).locator('.pdf-note-delete').click();
    await expect(items(page)).toHaveCount(4);
    assert.ok(sample.deletedAt, 'the comment is deleted on the server');
    await page.locator('.pdf-suggestion-undo').getByRole('button', { name: 'Undo' }).click();
    await expect(items(page)).toHaveCount(5);
    assert.equal(live(share)[4].body, 'State the sample size and power.');
    assert.notEqual(live(share)[4].clientId, sample.clientId);
    // An edit that was open in the note comes back with it.
    await expect(popover(page).locator('.pdf-note-text')).toHaveText('State the sample size and power.');
    await popover(page).locator('.pdf-note-text').click();
    await popover(page).locator('.pdf-note-input').fill('State the sample size, power and effect size.');
    await popover(page).locator('.pdf-note-delete').click();
    await expect(items(page)).toHaveCount(4);
    await page.locator('.pdf-suggestion-undo').getByRole('button', { name: 'Undo' }).click();
    await expect(popover(page).locator('.pdf-note-input')).toHaveValue('State the sample size, power and effect size.');
    assert.equal(live(share)[4].body, 'State the sample size and power.');
    assert.equal(await leaveAsks(page), true, 'the edit is not saved');
    await popover(page).locator('.pdf-note-input').press('Enter');
    await expect(items(page).last().locator('.pdf-note-text')).toHaveText('State the sample size, power and effect size.');

    // Delete from the list. The card shows the request while it is held.
    release = hold(share, 'write');
    await deleteButton(card(page, struck)).click();
    await expect.poll(() => share.held.write).toBe(1);
    await expect(card(page, struck).locator('.share-comment-status')).toHaveText('Deleting…');
    await expect(deleteButton(card(page, struck))).toBeDisabled();
    release();
    await expect(items(page)).toHaveCount(4);
    assert.ok(struck.deletedAt);

    // Reload: the same reviewer, and their comments as the server has them.
    await page.reload({ waitUntil: 'networkidle' });
    await expect(items(page)).toHaveCount(4);
    await expect(items(page).locator('.pdf-note-text')).toHaveText(live(share).map(comment => comment.body));
    await expect(reviewerName(page)).toHaveText('Dr. Ada Lovelace');
    await expect(nameDialog(page)).toHaveCount(0);
    assert.equal(share.participants.size, 1);

    // Dark theme, and a rename.
    await page.getByRole('button', { name: 'Switch to dark theme' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await card(page, first).locator('.note-number').click();
    await expect(popover(page).locator('.pdf-note-text')).toHaveText(first.body);
    await shot(page, '09-comments-dark');
    await page.locator('.share-name-chip').click();
    await expect(nameDialog(page)).toContainText('Change your display name');
    await shot(page, '10-rename-dark');
    await nameDialog(page).getByLabel('Name').fill('Ada Lovelace');
    await nameDialog(page).getByRole('button', { name: 'Save name' }).click();
    await expect(reviewerName(page)).toHaveText('Ada Lovelace');
    assert.equal([...share.participants.values()][0].displayName, 'Ada Lovelace');

    // With nothing unsaved the page closes without asking.
    assert.equal(await leaveAsks(page), false);
    const closed = page.waitForEvent('close');
    await page.close({ runBeforeUnload: true });
    await closed;
    assert.deepEqual(prompts, ['beforeunload']);
    await context.close();
  }

  // 2. Two tabs of one browser.
  {
    const TOKEN = 'tok_tabs_paper_12345678';
    const share = mock.addShare(TOKEN, 'shr_tabs01', 'Two Tabs Paper');
    const context = await desktop();
    const tabA = await openTab(context, 'tab A');
    const tabB = await openTab(context, 'tab B');
    await openPaper(tabA, TOKEN);
    await openPaper(tabB, TOKEN);

    // Both tabs join at once. Tab A's request is held at the server; tab B waits for the join lock, then finds
    // tab A's reviewer in storage and sends nothing: the browser is one reviewer.
    await addNote(tabA, 'From tab A', [0.3, 0.15]);
    await addNote(tabB, 'From tab B', [0.3, 0.45]);
    let release = hold(share, 'join');
    await join(tabA, 'Ada');
    await expect.poll(() => share.held.join).toBe(1);
    await join(tabB, 'Grace');
    await expect.poll(() => tabB.evaluate(async () => (await navigator.locks.query()).pending.map(lock => lock.name))).toEqual(['papilot-share:join:shr_tabs01']);
    release();
    await expect(reviewerName(tabA)).toHaveText('Ada');
    await expect(reviewerName(tabB)).toHaveText('Ada');
    await expect.poll(() => live(share).map(comment => comment.body).sort()).toEqual(['From tab A', 'From tab B']);
    assert.equal(share.joins, 1);
    assert.equal(share.participants.size, 1);
    await expect(nameDialog(tabB)).toHaveCount(0);
    await refocus(tabA);
    await refocus(tabB);
    await expect(items(tabA)).toHaveCount(2);
    await expect(items(tabB)).toHaveCount(2);

    // A rename and a new comment made in tab A show in tab B when it is looked at again.
    await tabA.locator('.share-name-chip').click();
    await nameDialog(tabA).getByLabel('Name').fill('Ada King');
    await nameDialog(tabA).getByRole('button', { name: 'Save name' }).click();
    await expect(reviewerName(tabA)).toHaveText('Ada King');
    await addNote(tabA, 'Added in tab A', [0.8, 0.3]);
    await expect(items(tabA)).toHaveCount(3);
    await refocus(tabB);
    await expect(items(tabB)).toHaveCount(3);
    await expect(reviewerName(tabB)).toHaveText('Ada King');
    // A rename this browser's storage has not seen, as made on another device, shows from the list's answer.
    const [reviewer] = share.participants.values();
    reviewer.displayName = 'A. King';
    await refocus(tabB);
    await expect(reviewerName(tabB)).toHaveText('A. King');
    await expect(reviewerName(tabA)).toHaveText('A. King');

    // Tab B is editing a comment when tab A deletes it and another one. Tab B's next load drops the other one and
    // keeps the one being edited. The deleted one stays deleted: saving the text adds it as a new comment in its place,
    // and says so.
    const saved = body => live(share).find(comment => comment.body === body);
    const bodies = () => live(share).map(comment => comment.body).sort();
    const [fromA, fromB, added] = ['From tab A', 'From tab B', 'Added in tab A'].map(saved);
    await editButton(card(tabB, fromA)).click();
    await card(tabB, fromA).locator('textarea').fill('Edited in tab B after tab A deleted it');
    await deleteButton(card(tabA, fromA)).click();
    await deleteButton(card(tabA, added)).click();
    await expect(items(tabA)).toHaveCount(1);
    await refocus(tabB);
    await expect(card(tabB, added)).toHaveCount(0);
    await expect(card(tabB, fromA).locator('textarea')).toHaveValue('Edited in tab B after tab A deleted it');
    await card(tabB, fromA).locator('textarea').press('Enter');
    await expect(tabB.locator('.share-banner')).toContainText('This comment was deleted in another tab. Your text was added as a new comment.');
    await expect(card(tabB, fromA)).toHaveCount(0);
    await expect(items(tabB)).toHaveCount(2);
    assert.ok(fromA.deletedAt, 'the deleted comment stays deleted');
    const again = saved('Edited in tab B after tab A deleted it');
    await expect(card(tabB, again).locator('.pdf-note-text')).toHaveText('Edited in tab B after tab A deleted it');
    await expect(card(tabB, again).locator('.note-number')).toBeFocused();
    assert.equal(await leaveAsks(tabB), false);
    await shot(tabB, '11-deleted-in-other-tab');
    await tabB.locator('.share-banner').getByRole('button', { name: 'Close' }).click();
    await expect(tabB.locator('.share-banner')).toHaveCount(0);

    // The same from the note on the paper, whose answer is lost after the server stored the new comment. A list load
    // then brings that one beside the edit. Saving again sends the same comment: there is one, in the list too.
    await refocus(tabA);
    await expect(items(tabA)).toHaveCount(2);
    await tabB.locator('.pdf-container').evaluate(element => { element.scrollTop = 0; });
    await tabB.locator(`.note-tag[data-note="${again.clientId}"]`).click();
    await popover(tabB).locator('.pdf-note-text').click();
    await popover(tabB).locator('.pdf-note-input').fill('Edited in the note on the paper');
    await deleteButton(card(tabA, again)).click();
    await expect(items(tabA)).toHaveCount(1);
    let puts = 0;
    await tabB.route(/\/api\/s\/comments\/[^/?]+$/, async route => {
      if (++puts === 1) return route.fallback();
      await route.fetch();
      return route.abort('failed');
    }, { times: 2 });
    await popover(tabB).locator('.pdf-note-input').press('Enter');
    await expect(popover(tabB).locator('[role="alert"]')).toHaveText('Check your connection and try again.');
    assert.deepEqual(bodies(), ['Edited in the note on the paper', 'From tab B']);
    await refocus(tabB);
    await expect(items(tabB)).toHaveCount(3);
    assert.equal(await leaveAsks(tabB), true, 'the note on the paper still holds its text');
    await popover(tabB).locator('.pdf-note-input').press('Enter');
    await expect(items(tabB)).toHaveCount(2);
    assert.deepEqual(bodies(), ['Edited in the note on the paper', 'From tab B']);
    await expect(popover(tabB).locator('.pdf-note-text')).toHaveText('Edited in the note on the paper');
    assert.equal(await leaveAsks(tabB), false);
    await tabB.locator('.share-banner').getByRole('button', { name: 'Close' }).click();

    // A list that was on its way while the text was saved as a new comment does not take that off the screen.
    const third = saved('Edited in the note on the paper');
    await refocus(tabA);
    await editButton(card(tabB, third)).click();
    await card(tabB, third).locator('textarea').fill('Written once more');
    await deleteButton(card(tabA, third)).click();
    await expect(items(tabA)).toHaveCount(1);
    reviewer.displayName = 'Ada L.';
    const stale = await holdNextList(tabB);
    await refocus(tabB);
    await stale.answered;
    await card(tabB, third).locator('textarea').press('Enter');
    await expect(items(tabB).filter({ hasText: 'Written once more' })).toHaveCount(1);
    await stale.deliver();
    await expect(reviewerName(tabB)).toHaveText('Ada L.');
    await expect(items(tabB).locator('.pdf-note-text')).toHaveCount(2);
    await deleteButton(items(tabB).filter({ hasText: 'Written once more' })).click();
    await expect(items(tabB)).toHaveCount(1);
    await expect(card(tabB, fromB)).toBeVisible();
    await tabB.locator('.share-banner').getByRole('button', { name: 'Close' }).click();

    // Tab A deletes a comment tab B has an edit of. Tab B saves the edit, and tab A undoes the deletion: both texts stay.
    await refocus(tabA);
    await expect(items(tabA)).toHaveCount(1);
    await editButton(card(tabB, fromB)).click();
    await card(tabB, fromB).locator('textarea').fill('Rewritten in tab B');
    await tabA.locator(`.note-tag[data-note="${fromB.clientId}"]`).click();
    await popover(tabA).locator('.pdf-note-delete').click();
    await expect(items(tabA)).toHaveCount(0);
    await card(tabB, fromB).locator('textarea').press('Enter');
    await expect.poll(bodies).toEqual(['Rewritten in tab B']);
    await refocus(tabA);
    await expect(items(tabA)).toHaveCount(1);
    await tabA.locator('.pdf-suggestion-undo').getByRole('button', { name: 'Undo' }).click();
    await expect.poll(bodies).toEqual(['From tab B', 'Rewritten in tab B']);
    await expect(items(tabA)).toHaveCount(2);
    await deleteButton(items(tabA).filter({ hasText: 'From tab B' })).click();
    await expect(items(tabA)).toHaveCount(1);
    await refocus(tabB);
    await expect(items(tabB)).toHaveCount(1);
    await tabB.locator('.share-banner').getByRole('button', { name: 'Close' }).click();

    // A list the server answered before a save does not take the saved comment off the screen. The held list
    // carries a new name, so the name chip shows when the tab has it.
    reviewer.displayName = 'Ada K.';
    let list = await holdNextList(tabB);
    await refocus(tabB);
    await list.answered;
    await addNote(tabB, 'Saved while the list was on its way', [0.6, 0.2]);
    await expect(items(tabB)).toHaveCount(2);
    await list.deliver();
    await expect(reviewerName(tabB)).toHaveText('Ada K.');
    await expect(items(tabB)).toHaveCount(2);

    // Opening another link while the first paper's list is on its way shows nothing of the first paper.
    const OTHER = 'tok_other_paper_12345678';
    mock.addShare(OTHER, 'shr_other01', 'Another Paper');
    list = await holdNextList(tabB);
    await refocus(tabB);
    await list.answered;
    await tabB.evaluate(token => { location.hash = `#${token}`; }, OTHER);
    await expect(tabB.locator('.share-heading h1')).toHaveText('Another Paper');
    await expect(tabB.locator('.share-name-chip')).toHaveCount(0);
    await list.deliver();
    await paperShown(tabB);
    // The tab goes on as a new reviewer of the other paper, asked for a name that starts as the one last used.
    await addNote(tabB, 'On another paper', [0.3, 0.15]);
    await expect(nameDialog(tabB).getByLabel('Name')).toHaveValue('Ada K.');
    await join(tabB, 'Ada K.');
    await expect(items(tabB).locator('.pdf-note-text')).toHaveText(['On another paper']);
    await expect(tabB.locator('.notes-count')).toHaveText('1');
    await context.close();
  }

  // 2b. Text that is not saved stays with the reviewer: a failed save stays on its own comment, another link asks
  // first, and a share that ends shows the text where it can be copied. Keyboard focus stays in the comments panel.
  {
    const TOKEN = 'tok_unsaved_paper_123456';
    const OTHER = 'tok_unsaved_other_123456';
    const share = mock.addShare(TOKEN, 'shr_unsaved01', 'Unsaved Text Paper');
    mock.addShare(OTHER, 'shr_unsaved02', 'Another Unsaved Paper');
    const reviewer = mock.addReviewer(share, 'Ada');
    const noteA = mock.addComment(share, reviewer, 'Note A', { rect: [0.3, 0.2, 0.3, 0.2] });
    const noteB = mock.addComment(share, reviewer, 'Note B', { rect: [0.6, 0.35, 0.6, 0.35] });
    const noteC = mock.addComment(share, reviewer, 'Note C', { rect: [0.4, 0.5, 0.4, 0.5] });
    const context = await desktop();
    await remember(context, share, reviewer);
    const page = await openTab(context, 'unsaved text');
    const asked = [];
    let accept = false;
    page.on('dialog', dialog => {
      asked.push(`${dialog.type()}: ${dialog.message()}`);
      void (accept ? dialog.accept() : dialog.dismiss());
    });
    await openPaper(page, TOKEN);
    await expect(items(page)).toHaveCount(3);

    // A note is rewritten in its popover, and the save fails as the reviewer clicks another comment. The note stays
    // open with its text and the reason; the other comment is not selected and shows no failure.
    await page.locator(`.note-tag[data-note="${noteA.clientId}"]`).click();
    await popover(page).locator('.pdf-note-text').click();
    await popover(page).locator('.pdf-note-input').fill('Note A rewritten in the popover');
    share.failWrites = 1;
    await card(page, noteB).locator('.note-number').click();
    await expect(popover(page).locator('[role="alert"]')).toHaveText('Could not save');
    await expect(popover(page).locator('.pdf-note-input')).toHaveValue('Note A rewritten in the popover');
    await expect(card(page, noteA)).toHaveClass(/active/);
    await expect(card(page, noteB)).not.toHaveClass(/active/);
    assert.equal(noteA.body, 'Note A');
    assert.equal(await leaveAsks(page), true, 'the failed edit is still unsaved');
    await shot(page, '12-popover-save-failed');
    // The popover's own button saves it, and then the other comment can be selected.
    await popover(page).getByRole('button', { name: 'Save comment' }).click();
    await expect(card(page, noteA).locator('.pdf-note-text')).toHaveText('Note A rewritten in the popover');
    await card(page, noteB).locator('.note-number').click();
    await expect(card(page, noteB)).toHaveClass(/active/);
    await expect(popover(page).locator('.pdf-note-text')).toHaveText('Note B');
    assert.equal(await leaveAsks(page), false);

    // By keyboard: saving an edit hands focus back to the comment's text; a delete that fails leaves it on Delete;
    // a delete that works moves it to the card now in that place.
    await editButton(card(page, noteB)).focus();
    await page.keyboard.press('Enter');
    await card(page, noteB).locator('textarea').fill('Note B edited by keyboard');
    await page.keyboard.press('Enter');
    await expect(card(page, noteB).locator('.pdf-note-text')).toHaveText('Note B edited by keyboard');
    await expect(card(page, noteB).locator('.pdf-note-text')).toBeFocused();
    share.failWrites = 1;
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await expect(deleteButton(card(page, noteB))).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(card(page, noteB).locator('[role="alert"]')).toHaveText('Could not delete');
    await expect(deleteButton(card(page, noteB))).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(items(page)).toHaveCount(2);
    await expect(card(page, noteC).locator('.note-number')).toBeFocused();
    // One click deleted it, so the panel offers to undo that: the comment is written again as a new one.
    await expect(page.locator('.note-dismissed')).toContainText('Note deleted.');
    await shot(page, '12b-deleted-undo');
    await page.locator('.note-dismissed').getByRole('button', { name: 'Undo' }).click();
    await expect(items(page)).toHaveCount(3);
    await expect(items(page).nth(2).locator('.pdf-note-text')).toHaveText('Note B edited by keyboard');
    await expect(page.locator('.note-dismissed')).toHaveCount(0);
    assert.ok(noteB.deletedAt, 'the deleted comment stays deleted');
    assert.ok(live(share).some(comment => comment.body === 'Note B edited by keyboard' && comment.clientId !== noteB.clientId));
    await expect(items(page).nth(2).locator('.note-number')).toBeFocused();

    // An edit in a card, and later a new note on the paper, neither saved. Another link in this tab asks first, and
    // declining keeps the paper, the link and the texts.
    await editButton(card(page, noteC)).click();
    await card(page, noteC).locator('textarea').fill('Note C, rewritten and not saved');
    await page.evaluate(token => { location.hash = `#${token}`; }, OTHER);
    await expect.poll(() => asked.splice(0)).toEqual(['confirm: Open the other paper? Your unsaved text will be lost.']);
    await expect.poll(() => page.evaluate(() => location.hash)).toBe(`#${TOKEN}`);
    await expect(card(page, noteC).locator('textarea')).toHaveValue('Note C, rewritten and not saved');
    share.failWrites = Infinity;
    await writeNote(page, 'Ten minutes of careful typing', [0.7, 0.3]);
    await expect(card(page, noteC).locator('[role="alert"]')).toHaveText('Could not save');
    share.failWrites = 0;
    await page.evaluate(token => { location.hash = `#${token}`; }, OTHER);
    await expect.poll(() => asked).toEqual(['confirm: Open the other paper? Your unsaved text will be lost.']);
    await expect.poll(() => page.evaluate(() => location.hash)).toBe(`#${TOKEN}`);
    await expect(page.locator('.share-heading h1')).toHaveText('Unsaved Text Paper');
    await expect(composer(page)).toHaveValue('Ten minutes of careful typing');
    await expect(card(page, noteC).locator('textarea')).toHaveValue('Note C, rewritten and not saved');

    // The share expires. Its screen replaces the paper, is announced by focus on its heading, and keeps both texts.
    share.status = 'expired';
    await refocus(page);
    await expect(page.getByRole('heading', { name: 'This share link has expired' })).toBeFocused();
    await expect(page.locator('.pdf-container')).toHaveCount(0);
    await expect(page.locator('.share-state-unsaved')).toContainText('What you wrote was not saved. Copy it to keep it.');
    await expect(page.locator('.share-state-unsaved textarea')).toHaveCount(2);
    assert.deepEqual(await page.locator('.share-state-unsaved textarea').evaluateAll(fields => fields.map(field => field.value)),
      ['Note C, rewritten and not saved', 'Ten minutes of careful typing']);
    assert.equal(await leaveAsks(page), false, 'nothing is left to save');
    assert.equal(noteC.body, 'Note C');
    await shot(page, '13-expired-with-unsaved-text');

    // With nothing unsaved another link opens without asking. Accepting the question opens the other link.
    await page.evaluate(token => { location.hash = `#${token}`; }, OTHER);
    await expect(page.locator('.share-heading h1')).toHaveText('Another Unsaved Paper');
    await paperShown(page);
    assert.equal(asked.length, 1);
    await writeNote(page, 'Typed on the other paper', [0.3, 0.2]);
    accept = true;
    await page.goBack();
    await expect(page.getByRole('heading', { name: 'This share link has expired' })).toBeVisible();
    assert.equal(asked.length, 2);
    await expect(page.locator('.share-state-unsaved')).toHaveCount(0);
    await context.close();
  }

  // 2c. A list that keeps still under the pointer: a press elsewhere saves an edit once it has ended, so it reaches the
  // control it began on. Undo stays in view, brings back the edit a deleted comment held, and outlives an earlier save.
  {
    const TOKEN = 'tok_still_paper_12345678';
    const share = mock.addShare(TOKEN, 'shr_still01', 'Long List Paper');
    const reviewer = mock.addReviewer(share, 'Ada');
    const notes = Array.from({ length: 30 }, (_, index) => mock.addComment(share, reviewer, `Comment ${index + 1}`, { rect: [0.3, 0.02 + index * 0.03, 0.3, 0.02 + index * 0.03] }));
    const context = await desktop();
    await remember(context, share, reviewer);
    const page = await openTab(context, 'long list');
    await openPaper(page, TOKEN);
    await expect(items(page)).toHaveCount(30);
    const top = async item => Math.round((await item.boundingBox()).y);

    // Delete on another card, pressed while an edit is open: that card is the one deleted, and the edit is saved.
    await editButton(card(page, notes[0])).click();
    await card(page, notes[0]).locator('textarea').fill('Comment 1, edited');
    const thirdTop = await top(card(page, notes[2]));
    let release = hold(share, 'write');
    await slowClick(page, deleteButton(card(page, notes[2])));
    await expect.poll(() => share.held.write).toBe(2);
    await expect(card(page, notes[0]).locator('.share-comment-status')).toHaveText('Saving…');
    assert.equal(await top(card(page, notes[2])), thirdTop, 'the cards below keep their place while a save is in flight');
    release();
    await expect(items(page)).toHaveCount(29);
    await expect(card(page, notes[0]).locator('.pdf-note-text')).toHaveText('Comment 1, edited');
    assert.deepEqual(share.writes.map(write => [write.method, write.clientId]), [['PUT', notes[0].clientId], ['DELETE', notes[2].clientId]]);

    // A double-click on Delete deletes one comment, though the next card's Delete is under its second click.
    const twice = await deleteButton(card(page, notes[9])).boundingBox();
    await page.mouse.move(twice.x + twice.width / 2, twice.y + twice.height / 2);
    await page.mouse.down();
    await page.mouse.up();
    await expect(card(page, notes[9])).toHaveCount(0);
    await page.mouse.down({ clickCount: 2 });
    await page.mouse.up({ clickCount: 2 });
    await page.locator('.note-dismissed').getByRole('button', { name: 'Undo' }).click();
    await expect(items(page)).toHaveCount(29);
    share.writes.length = 2;

    // The same with text that is too long, which is refused with a message on its card. It can be given up there.
    await editButton(card(page, notes[0])).click();
    await card(page, notes[0]).locator('textarea').fill('x'.repeat(SHARE_LIMITS.bodyChars + 1));
    await slowClick(page, editButton(card(page, notes[1])));
    await expect(card(page, notes[1]).locator('textarea')).toBeFocused();
    await expect(card(page, notes[0]).locator('[role="alert"]')).toContainText('Shorten this comment');
    await page.locator('.notes-panel').evaluate(element => { element.scrollTop = 0; });
    await shot(page, '13b-too-long');
    await card(page, notes[0]).getByRole('button', { name: 'Discard changes' }).click();
    await expect(card(page, notes[0]).locator('.pdf-note-text')).toHaveText('Comment 1, edited');
    await expect(items(page).locator('textarea')).toHaveCount(0);
    assert.equal(share.writes.length, 2, 'neither sent a request');
    assert.equal(await leaveAsks(page), false);

    // A comment deleted while it is edited comes back with the edit, ready to be written on.
    await editButton(card(page, notes[1])).click();
    await card(page, notes[1]).locator('textarea').fill('Several careful sentences');
    await deleteButton(card(page, notes[1])).click();
    await expect(items(page)).toHaveCount(28);
    const undo = page.locator('.note-dismissed').getByRole('button', { name: 'Undo' });
    await expect(undo).toBeInViewport();
    await shot(page, '13c-undo-long-list');
    await undo.click();
    await expect(items(page)).toHaveCount(29);
    await expect(items(page).locator('textarea')).toHaveValue('Several careful sentences');
    await expect(items(page).locator('textarea')).toBeFocused();
    await expect(items(page).locator('textarea')).toBeInViewport({ ratio: 1 });
    assert.equal(live(share).at(-1).body, 'Comment 2');
    await items(page).locator('textarea').press('Enter');
    await expect(items(page).last().locator('.pdf-note-text')).toHaveText('Several careful sentences');
    assert.equal(live(share).at(-1).body, 'Several careful sentences');

    // A save that began before a deletion, and is answered after it, leaves that deletion's Undo.
    await editButton(card(page, notes[3])).click();
    await card(page, notes[3]).locator('textarea').fill('Comment 4, edited');
    release = await holdNextAnswer(page);
    await deleteButton(card(page, notes[4])).click();
    await expect(items(page)).toHaveCount(28);
    await expect(undo).toBeVisible();
    release();
    await expect(card(page, notes[3]).locator('.pdf-note-text')).toHaveText('Comment 4, edited');
    await expect(undo).toBeVisible();
    // An Undo that fails stays on offer with the reason, also when an edit saved by the click on it succeeds.
    await editButton(card(page, notes[5])).click();
    await card(page, notes[5]).locator('textarea').fill('Comment 6, edited');
    await page.route(/\/api\/s\/comments\/[^/?]+$/, route => (
      route.request().url().includes(notes[5].clientId) ? route.fallback() : route.fulfill({ status: 503, json: { error: 'Service unavailable' } })
    ), { times: 2 });
    await undo.click();
    await expect(page.locator('.share-banner')).toContainText('Could not save');
    await expect(undo).toBeVisible();
    await expect(card(page, notes[5]).locator('.pdf-note-text')).toHaveText('Comment 6, edited');
    await expect(undo).toBeFocused();
    await page.locator('.share-banner').getByRole('button', { name: 'Close' }).click();
    await undo.click();
    await expect(items(page)).toHaveCount(29);
    await expect(undo).toHaveCount(0);

    // Undo's answer is lost after the server stored the comment, and another note is written before Undo is tried
    // again: the comment is there once, and nothing is left to undo.
    await deleteButton(card(page, notes[10])).click();
    await expect(items(page)).toHaveCount(28);
    await loseNextAnswer(page);
    await undo.click();
    await expect(page.locator('.share-banner')).toContainText('Check your connection and try again.');
    await addNote(page, 'Written after a failed Undo', [0.6, 0.2]);
    await expect(items(page)).toHaveCount(29);
    await undo.click();
    await expect(items(page)).toHaveCount(30);
    await expect(undo).toHaveCount(0);
    assert.equal(live(share).filter(comment => comment.body === 'Comment 11').length, 1);
    await expect(page.locator('.share-banner')).toHaveCount(0);

    // An edit that Undo reopens does not take the keyboard from a comment the reviewer went on to.
    await editButton(card(page, notes[11])).click();
    await card(page, notes[11]).locator('textarea').fill('Comment 12, not saved');
    await deleteButton(card(page, notes[11])).click();
    await expect(items(page)).toHaveCount(29);
    release = hold(share, 'write');
    await undo.click();
    await expect.poll(() => share.held.write).toBe(1);
    await editButton(card(page, notes[12])).click();
    await page.keyboard.type(' and');
    release();
    await expect(items(page)).toHaveCount(30);
    await page.keyboard.type(' more');
    await expect(card(page, notes[12]).locator('textarea')).toHaveValue('Comment 13 and more');
    await expect(items(page).last().locator('textarea')).toHaveValue('Comment 12, not saved');
    await page.keyboard.press('Enter');
    await items(page).last().locator('textarea').press('Enter');
    await expect(items(page).locator('textarea')).toHaveCount(0);

    // A region drawn while an edit is open in the panel takes the keyboard for its own text, also when saving that edit
    // fails and it stays open.
    await page.locator('.pdf-container').evaluate(element => { element.scrollTop = 0; });
    await page.locator('.pdf-rail button[aria-label="Region"]').click();
    await editButton(card(page, notes[13])).click();
    await card(page, notes[13]).locator('textarea').fill('Comment 14, being edited');
    share.failWrites = 1;
    const sheet = await page.locator('.pdf-container .page[data-page-number="1"]').boundingBox();
    await page.mouse.move(sheet.x + sheet.width * 0.5, sheet.y + sheet.height * 0.3);
    await page.mouse.down();
    await page.mouse.move(sheet.x + sheet.width * 0.7, sheet.y + sheet.height * 0.4, { steps: 5 });
    await page.mouse.up();
    await expect(composer(page)).toBeFocused();
    await page.keyboard.type('A remark on this region');
    await expect(card(page, notes[13]).locator('[role="alert"]')).toHaveText('Could not save');
    await expect(composer(page)).toHaveValue('A remark on this region');
    await expect(card(page, notes[13]).locator('textarea')).toHaveValue('Comment 14, being edited');
    await composer(page).press('Enter');
    await expect(items(page)).toHaveCount(31);
    await card(page, notes[13]).getByRole('button', { name: 'Save comment' }).click();
    await expect(card(page, notes[13]).locator('.pdf-note-text')).toHaveText('Comment 14, being edited');
    await page.locator('.pdf-container').focus();
    await page.keyboard.press('Escape');
    await expect(page.locator('.pdf-rail button[aria-label="Region"]')).toHaveAttribute('aria-pressed', 'false');

    // A press whose release the page never sees, as when it opens a system menu, saves nothing by the next one.
    await editButton(card(page, notes[5])).click();
    await card(page, notes[5]).locator('textarea').fill('Comment 6, still being written');
    await page.locator('.share-heading').dispatchEvent('pointerdown', { button: 0, bubbles: true });
    let writes = share.writes.length;
    await card(page, notes[5]).locator('textarea').click();
    await page.waitForTimeout(400);
    await expect(card(page, notes[5]).locator('textarea')).toHaveValue('Comment 6, still being written');
    assert.equal(share.writes.length, writes);
    await card(page, notes[5]).locator('textarea').press('Enter');
    await expect(card(page, notes[5]).locator('.pdf-note-text')).toHaveText('Comment 6, still being written');

    // A deletion that fails once the panel is closed is announced above the paper.
    share.failWrites = 1;
    release = hold(share, 'write');
    await deleteButton(card(page, notes[5])).click();
    await page.getByRole('button', { name: 'Close comments' }).click();
    release();
    await expect(page.locator('.share-banner[role="alert"]')).toContainText('Could not delete');
    await page.locator('.share-banner').getByRole('button', { name: 'Show comments' }).click();
    await expect(card(page, notes[5]).locator('[role="alert"]')).toHaveText('Could not delete');

    // An edit still open when the window crosses the panel's width is saved, once.
    writes = share.writes.length;
    await editButton(card(page, notes[6])).click();
    await card(page, notes[6]).locator('textarea').fill('Comment 7, edited');
    await page.setViewportSize({ width: 800, height: 900 });
    await expect(page.locator('.share-sidebar')).toHaveCount(0);
    await expect.poll(() => notes[6].body).toBe('Comment 7, edited');
    // So is one in the drawer when Escape closes it, or a click outside.
    const drawer = page.locator('dialog.share-comments-drawer[open]');
    for (const [note, close] of [[notes[7], () => page.keyboard.press('Escape')], [notes[8], () => page.mouse.click(60, 500)]]) {
      if (await drawer.count() === 0) await page.locator('.share-comments-toggle').click();
      await editButton(card(page, note)).click();
      await card(page, note).locator('textarea').fill(`${note.body}, edited in the drawer`);
      await close();
      await expect.poll(() => note.body).toContain('edited in the drawer');
    }
    await expect(drawer).toHaveCount(0);
    assert.equal(share.writes.length, writes + 3, 'each edit sent one request');
    assert.equal(await leaveAsks(page), false);

    // One that fails as the drawer closes is announced, and the button there opens the drawer on it.
    await page.locator('.share-comments-toggle').click();
    await editButton(card(page, notes[24])).click();
    await card(page, notes[24]).locator('textarea').fill('Comment 25, edited in the drawer');
    share.failWrites = 1;
    await page.keyboard.press('Escape');
    await expect(page.locator('.share-banner')).toContainText('One of your comments is not saved.');
    await expect(drawer).toHaveCount(0);
    await page.locator('.share-banner').getByRole('button', { name: 'Show comments' }).click();
    await expect(card(page, notes[24]).locator('textarea')).toBeInViewport({ ratio: 1 });
    await card(page, notes[24]).getByRole('button', { name: 'Save comment' }).click();
    await expect(card(page, notes[24]).locator('.pdf-note-text')).toHaveText('Comment 25, edited in the drawer');
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 1440, height: 900 });

    // On the paper: undoing the deletion of one note leaves another open whose text cannot be saved. That text counts
    // as unsaved also once a tool has closed its note, and is there when the note is opened again.
    const tag = note => page.locator(`.note-tag[data-note="${note.clientId}"]`);
    const long = 'y'.repeat(SHARE_LIMITS.bodyChars + 1);
    await page.locator('.pdf-container').evaluate(element => { element.scrollTop = 0; });
    await tag(notes[14]).click();
    await popover(page).locator('.pdf-note-delete').click();
    await expect(card(page, notes[14])).toHaveCount(0);
    await tag(notes[7]).click();
    await popover(page).locator('.pdf-note-text').click();
    await popover(page).locator('.pdf-note-input').fill(long);
    const paperUndo = page.locator('.pdf-suggestion-undo').getByRole('button', { name: 'Undo' });
    await paperUndo.click();
    await expect(popover(page).locator('[role="alert"]')).toContainText('Shorten this comment');
    if (await paperUndo.count()) await paperUndo.click();
    await expect(paperUndo).toHaveCount(0);
    await expect(popover(page).locator('.pdf-note-input')).toHaveValue(long);
    await page.locator('.pdf-rail button[aria-label="Region"]').focus();
    await page.keyboard.press('Enter');
    await expect(popover(page)).toHaveCount(0);
    assert.equal(await leaveAsks(page), true, 'the note a tool closed holds unsaved text');
    await page.keyboard.press('Escape');
    await tag(notes[7]).click();
    await expect(popover(page).locator('.pdf-note-input')).toHaveValue(long);
    await popover(page).locator('.pdf-note-input').fill('Comment 8, short again');
    await popover(page).locator('.pdf-note-input').press('Enter');
    await expect(card(page, notes[7]).locator('.pdf-note-text')).toHaveText('Comment 8, short again');
    assert.equal(await leaveAsks(page), false);
    await context.close();
  }

  // 3. Storage that cannot be written: the reviewer lives as long as the tab, and the name dialog says so.
  {
    const TOKEN = 'tok_private_paper_123456';
    const share = mock.addShare(TOKEN, 'shr_private01', 'Private Window Paper');
    const context = await desktop();
    await context.addInitScript(() => {
      Storage.prototype.setItem = () => { throw new DOMException('The quota has been exceeded.', 'QuotaExceededError'); };
    });
    const page = await openTab(context, 'unwritable storage');
    await openPaper(page, TOKEN);
    await addNote(page, 'Written without storage', [0.3, 0.15]);
    await expect(nameDialog(page)).toContainText("This browser is not keeping site data, so your comments can't be edited after you close this tab.");
    await expect(nameDialog(page)).not.toContainText('Your comments can be edited later from this browser.');
    await shot(page, '12-storage-unwritable');
    await join(page, 'Grace Hopper');
    await expect(items(page)).toHaveCount(1);
    await expect(reviewerName(page)).toHaveText('Grace Hopper');
    // The tab stays that reviewer: another comment and an edit ask nothing.
    await addNote(page, 'A second comment', [0.3, 0.45]);
    await expect(items(page)).toHaveCount(2);
    await editCard(items(page).first(), 'Edited without storage');
    await expect(items(page).first().locator('.pdf-note-text')).toHaveText('Edited without storage');
    assert.deepEqual(live(share).map(comment => comment.body), ['Edited without storage', 'A second comment']);
    assert.equal(share.participants.size, 1);
    assert.deepEqual(await page.evaluate(() => Object.keys(localStorage)), []);
    // A reload is a new tab: the comments stay with the author, and the reviewer is asked again.
    await page.reload({ waitUntil: 'networkidle' });
    await paperShown(page);
    await expect(items(page)).toHaveCount(0);
    await expect(page.locator('.share-name-chip')).toHaveCount(0);
    assert.equal(live(share).length, 2);
    await context.close();
  }

  // 4. Links that do not open a paper, and a paper that stops being shared while it is open.
  {
    const context = await desktop();
    const page = await openTab(context, 'states');
    const heading = name => page.getByRole('heading', { name });

    const pending = mock.addShare('tok_notready_paper_1234', 'shr_pending01', 'Uploading Manuscript', { authorName: 'Grace Hopper', pdf: null });
    let release = hold(pending, 'view');
    await page.goto(`${origin}/#tok_notready_paper_1234`);
    await expect(page.getByText('Opening shared paper…')).toBeVisible();
    await shot(page, '13-loading');
    release();
    await expect(heading('PDF not ready yet')).toBeVisible();
    await expect(page.locator('.share-state-meta')).toContainText('Uploading Manuscript');
    await shot(page, '14-not-ready');
    // Once the author's upload has finished, Refresh opens the paper.
    pending.pdf = paperPdf;
    await page.getByRole('button', { name: 'Refresh' }).click();
    await expect(page.locator('.share-heading h1')).toHaveText('Uploading Manuscript');
    await paperShown(page);

    mock.addShare('tok_revoked_paper_12345', 'shr_revoked01', 'Revoked Paper', { status: 'revoked' });
    await page.goto(`${origin}/#tok_revoked_paper_12345`);
    await expect(heading('This share has ended')).toBeVisible();
    await shot(page, '15-revoked');

    mock.addShare('tok_expired_paper_12345', 'shr_expired01', 'Expired Paper', { status: 'expired' });
    await page.goto(`${origin}/#tok_expired_paper_12345`);
    await expect(heading('This share link has expired')).toBeVisible();
    await page.getByRole('button', { name: 'Switch to dark theme' }).click();
    await shot(page, '16-expired-dark');

    await page.goto(`${origin}/#tok_does_not_exist_9999`);
    await expect(heading('Link not found')).toBeVisible();
    await shot(page, '17-not-found-dark');
    await page.getByRole('button', { name: 'Paste a different link' }).click();
    await expect(heading('Open a shared paper')).toBeVisible();
    assert.equal(await page.evaluate(() => location.hash), '');
    await context.close();
  }
  {
    const TOKEN = 'tok_ending_paper_1234567';
    const share = mock.addShare(TOKEN, 'shr_ending01', 'Ending Paper');
    const reviewer = mock.addReviewer(share, 'Alan Turing');
    const kept = mock.addComment(share, reviewer, 'First comment');
    const purged = mock.addComment(share, reviewer, 'Second comment', { rect: [0.4, 0.5, 0.4, 0.5] });
    const context = await desktop();
    await remember(context, share, reviewer);
    const page = await openTab(context, 'ending');

    // The comments do not load: the list says so and offers to try again.
    share.failLists = 1;
    await openPaper(page, TOKEN);
    await expect(page.locator('.share-comments-error')).toContainText('Could not load your comments.');
    await shot(page, '18-comments-load-failed');
    await page.locator('.share-comments-error').getByRole('button', { name: 'Try again' }).click();
    await expect(items(page)).toHaveCount(2);
    await expect(page.locator('.share-comments-error')).toHaveCount(0);

    // not_found for a comment the service no longer has: one request with the link alone finds the link working,
    // so the deletion counts as done.
    share.comments.delete(purged.clientId);
    const views = share.views;
    await deleteButton(card(page, purged)).click();
    await expect(items(page)).toHaveCount(1);
    assert.equal(share.views, views + 1);
    await expect(page.locator('.note-list > li [role="alert"]')).toHaveCount(0);

    // The author stops sharing: the next save shows that instead of a failed save.
    share.status = 'revoked';
    await editCard(card(page, kept), 'Saved after the share ended');
    await expect(page.getByRole('heading', { name: 'This share has ended' })).toBeVisible();
    assert.equal(kept.body, 'First comment');

    // not_found for a link that stopped working shows the link's screen.
    share.status = 'active';
    await page.reload({ waitUntil: 'networkidle' });
    await expect(items(page)).toHaveCount(1);
    mock.shares.delete(TOKEN);
    await refocus(page);
    await expect(page.getByRole('heading', { name: 'Link not found' })).toBeVisible();
    await context.close();
  }

  // 5. A PDF whose fonts need PDF.js's CMaps and standard font data, in a Chinese browser: both load from the
  //    viewer's own origin under the CSP, and the viewer follows the browser language.
  {
    mock.addShare('tok_cjk_paper_123456789', 'shr_cjk01', '中文论文审阅测试', { authorName: '张伟', pdf: buildCjkPdf(), pageCount: 1 });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: 'light', locale: 'zh-CN' });
    const page = await openTab(context, 'zh-CN');
    await openPaper(page, 'tok_cjk_paper_123456789');
    await expect(page.locator('.pdf-reading-notes-head h2')).toHaveText('你的批注');
    await expect(page.locator('.pdf-container .textLayer')).toContainText('Standard Font Heading');
    await expect(page.locator('.pdf-container .textLayer')).toContainText('论文审阅测试');
    assert.ok(urls.some(url => url.endsWith('.bcmap')), 'a CMap was fetched from the viewer origin');
    await shot(page, '19-cjk-zh-CN');
    await context.close();
  }

  // 6. A phone, light and dark: the comments are a drawer over the paper, and everything works by touch.
  for (const scheme of ['light', 'dark']) {
    const TOKEN = `tok_phone_paper_${scheme}_123456`;
    const share = mock.addShare(TOKEN, `shr_phone_${scheme}`, 'Structured Review Loops for LaTeX Papers');
    const reviewer = mock.addReviewer(share, 'Katherine Johnson');
    const first = mock.addComment(share, reviewer, 'Tighten the introduction framing here.', { rect: [0.3, 0.12, 0.3, 0.12] });
    const second = mock.addComment(share, reviewer, 'Use the full name on first mention.', {
      kind: null, rect: [0.2, 0.3, 0.6, 0.32], rects: [[0.2, 0.3, 0.6, 0.32]], quote: 'structured review loops',
    });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: scheme, locale: 'en-US' });
    await remember(context, share, reviewer);
    if (scheme === 'light') {
      // As in Safari, which has no <dialog closedby>: only the viewer's own fallback closes on a tap outside.
      await context.addInitScript(() => {
        delete HTMLDialogElement.prototype.closedBy;
        new MutationObserver(() => {
          for (const dialog of document.querySelectorAll('dialog[closedby]')) dialog.removeAttribute('closedby');
        }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['closedby'] });
      });
    }
    const page = await openTab(context, `phone ${scheme}`);
    await openPaper(page, TOKEN);
    const drawer = page.locator('dialog.share-comments-drawer[open]');
    await expect(page.locator('.notes-count')).toHaveText('2');
    await shot(page, `20-phone-${scheme}`);

    await page.locator('.share-comments-toggle').tap();
    await expect(drawer.locator('.note-list > li')).toHaveCount(2);
    await shot(page, `21-phone-drawer-${scheme}`);

    // A save that fails in the drawer keeps its text there, and saves when sent again.
    share.failWrites = 1;
    const firstCard = drawer.locator(`.note-list > li[data-note="${first.clientId}"]`);
    await editButton(firstCard).tap();
    await firstCard.locator('textarea').fill('Tighten the introduction, edited on a phone.');
    await firstCard.getByRole('button', { name: 'Save comment' }).tap();
    await expect(firstCard.locator('[role="alert"]')).toHaveText('Could not save');
    await shot(page, `22-phone-save-failed-${scheme}`);
    await firstCard.getByRole('button', { name: 'Save comment' }).tap();
    await expect(firstCard.locator('.pdf-note-text')).toHaveText('Tighten the introduction, edited on a phone.');
    assert.equal(first.body, 'Tighten the introduction, edited on a phone.');

    // A tap on another comment while one is edited reaches that comment, and saves the edit.
    await editButton(firstCard).tap();
    await firstCard.locator('textarea').fill('Tighten the introduction, edited again.');
    const text = await drawer.locator(`.note-list > li[data-note="${second.clientId}"] .pdf-note-text`).boundingBox();
    await page.touchscreen.tap(text.x + text.width - 8, text.y + 4);
    await expect(drawer.locator(`.note-list > li[data-note="${second.clientId}"] textarea`)).toBeFocused();
    await expect.poll(() => first.body).toBe('Tighten the introduction, edited again.');
    assert.ok(share.writes.every(write => write.method === 'PUT'), 'nothing was deleted');

    // A comment deleted elsewhere: its text is saved as a new one, and the drawer, which covers the page, says so.
    second.deletedAt = mock.now();
    const secondCard = drawer.locator(`.note-list > li[data-note="${second.clientId}"]`);
    await secondCard.locator('textarea').fill('Edited after it was deleted elsewhere');
    await secondCard.getByRole('button', { name: 'Save comment' }).tap();
    await expect(drawer.locator('.share-banner')).toContainText('Your text was added as a new comment.');
    await shot(page, `23-phone-deleted-elsewhere-${scheme}`);
    await drawer.locator('.share-banner').getByRole('button', { name: 'Close' }).tap();
    await deleteButton(drawer.locator('.note-list > li').filter({ hasText: 'deleted elsewhere' })).tap();
    await expect(drawer.locator('.note-list > li')).toHaveCount(1);

    // A tap outside the drawer closes it.
    await page.touchscreen.tap(15, 420);
    await expect(drawer).toHaveCount(0);

    // A saved note edited in its popover has a save button: on a phone Enter starts a new line.
    await page.locator(`.note-tag[data-note="${first.clientId}"]`).tap();
    await expect(popover(page).getByRole('button', { name: 'Save comment' })).toHaveCount(0);
    await popover(page).locator('.pdf-note-text').tap();
    await popover(page).locator('.pdf-note-input').fill('Edited in the popover on a phone.');
    await shot(page, `23b-phone-popover-edit-${scheme}`);
    await popover(page).getByRole('button', { name: 'Save comment' }).tap();
    await expect(popover(page).locator('.pdf-note-text')).toHaveText('Edited in the popover on a phone.');
    assert.equal(first.body, 'Edited in the popover on a phone.');
    await page.touchscreen.tap(15, 420);

    // A new comment by touch.
    await page.locator('.pdf-rail button[aria-label="Sticky note"]').tap();
    const box = await page.locator('.pdf-container .page[data-page-number="1"]').boundingBox();
    await page.touchscreen.tap(box.x + box.width * 0.5, box.y + box.height * 0.5);
    await composer(page).fill('Written on a phone.');
    await shot(page, `24-phone-composer-${scheme}`);
    await page.locator('.pdf-note-compose .note-send').tap();
    await expect(page.locator('.notes-count')).toHaveText('2');
    assert.deepEqual(live(share).map(comment => comment.body), ['Edited in the popover on a phone.', 'Written on a phone.']);

    if (scheme === 'dark') {
      await page.goto(`${origin}/`, { waitUntil: 'networkidle' });
      await expect(page.getByRole('heading', { name: 'Open a shared paper' })).toBeVisible();
      await shot(page, '25-phone-missing-token-dark');
    }
    await context.close();
  }

  // 7. A reader whose browser is in another language gets the viewer in it, and downloads no other language.
  {
    const TOKEN = 'tok_locale_paper_1234567';
    mock.addShare(TOKEN, 'shr_locale01', 'Localized Paper');
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
    const page = await openTab(context, 'zh-CN');
    const scripts = [];
    page.on('request', request => {
      if (/\/assets\/[^/]+\.js$/.test(request.url())) scripts.push(request.url().split('/').pop());
    });
    await openPaper(page, TOKEN);
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-Hans');
    await expect(page.locator('.pdf-reading-notes-head h2')).toHaveText('你的批注');
    await expect(page.locator('.share-comments-empty')).toHaveText('选中文本或使用标注工具即可添加批注。');
    assert.ok(scripts.some(name => name.startsWith('zh-CN-')), 'the reader\'s language is loaded');
    assert.deepEqual(scripts.filter(name => /^(zh-Hant|ja|ko|de|fr|es|pt|it|sv)-/.test(name)), [], 'and no other language');
    await shot(page, '26-zh-CN');
    await context.close();
  }

  // The link token and the participant token travel in headers only, and nothing broke the CSP.
  assert.deepEqual(urls.filter(url => /tok_/.test(url)), [], 'no request URL carries a token');
  assert.deepEqual(problems, [], 'no CSP violations or uncaught errors');
  console.log(`share viewer checks passed; screenshots in ${path.relative(process.cwd(), SCREENSHOT_DIR)}`);
} catch (error) {
  // What every open page showed when the check failed.
  const pages = browser.contexts().flatMap(context => context.pages());
  await Promise.all(pages.map((page, index) => shot(page, `failure-${index + 1}`).catch(() => {})));
  throw error;
} finally {
  await browser.close();
  await app.close();
}
