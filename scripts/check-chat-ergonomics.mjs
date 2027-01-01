import { readyRequirements } from './required-tools-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';

// Reading and answering in the chat: formulas copied and quoted as LaTeX,
// scrolling that follows the author's intent, the reading position across
// widths, messages held for an upload, finished turns folded to their answer,
// and questions docked above the composer.
const screenshotDir = process.env.PAPILOT_CHAT_SCREENSHOTS || '';
if (screenshotDir) fs.mkdirSync(screenshotDir, { recursive: true });
const snap = async (page, name) => { if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, `ergonomics-${name}.png`) }); };

const server = Fastify();
await server.register(staticFiles, { root: path.resolve('dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const origin = `http://127.0.0.1:${server.server.address().port}`;
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const alt = process.platform === 'darwin' ? '⌥' : 'Alt+';
const errors = [];

const T = 'chat-ergonomics-1', OTHER = 'chat-ergonomics-2', git = { remote: true, branch: 'main', upstream: 'origin/main', ahead: 0, behind: 0, head: null, files: [] };
const at = (id, type, text, createdAt, extra = {}) => ({ id, taskId: T, type, text, status: 'completed', createdAt, ...extra });
const FORMULA = 'The step size satisfies $\\alpha \\le \\frac{1}{L}$ throughout.\n\n$$\n\\sum_{k=0}^{K} \\|\\nabla f(x_k)\\|^2 \\le C\n$$\n\nSo the bound is tight.';
const turn = () => [
  at('u1', 'user', 'Tighten the convergence proof.', 1_000),
  at(`${T}:one:a`, 'assistant', 'I will read the proof first.', 2_000),
  at(`${T}:one:b`, 'command', 'latexmk -pdf main.tex', 5_000, { detail: 'needle-in-output' }),
  at(`${T}:one:c`, 'files', '/tmp/work/proofs.tex', 40_000, { changes: [{ path: 'proofs.tex', added: 1, removed: 1, diff: '@@ -1 +1 @@\n-old\n+new' }] }),
  at(`${T}:one:d`, 'command', 'chktex main.tex', 41_000, { status: 'failed', detail: 'exit 1' }),
  at(`${T}:one:e`, 'assistant', 'The narration in the middle.', 60_000),
  at(`${T}:one:f`, 'command', 'latexmk -pdf main.tex', 61_000),
  at(`${T}:one:g`, 'assistant', FORMULA, 74_000),
];
const long = Array.from({ length: 40 }, (_, i) => at(`long-${i}`, i ? 'assistant' : 'user', `Paragraph ${i} starts here. ${'The argument continues with another sentence about the bound. '.repeat(6)}`, 100_000 + i));
const scope = { id: 'scope', header: 'Scope', question: 'Which bound on $\\alpha$ should I keep?', options: [{ label: 'The $1/L$ bound', description: 'Tighter, needs $L$-smoothness.' }, { label: '1. The original' }, { label: 'Neither' }] };
const parts = { id: 'parts', question: 'Which sections may I edit?', multiSelect: true, options: [{ label: 'Introduction' }, { label: 'Model' }, { label: 'Proofs' }] };
const tone = { id: 'tone', question: 'What tone?', options: [{ label: 'Plain' }, { label: 'Formal' }] };
const ask = (id, ...questions) => ({ id, taskId: T, method: 'item/tool/requestUserInput', params: { questions }, createdAt: 1 });

async function open({ theme = 'light', viewport = { width: 1440, height: 900 }, items = [], requests = [], status = 'idle', mobile = false, skills = [] } = {}) {
  const context = await browser.newContext({ locale: 'en-US', viewport, colorScheme: theme, ...(mobile ? { hasTouch: true, isMobile: true } : {}) });
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  const task = { id: T, projectId: 'paper', name: 'p-ergonomics', title: 'Tighten the proof', instructions: '', worktree: '/tmp/work', threadId: 't', turnId: null, model: null, status, deferred: true, createdAt: 1, updatedAt: 1, feedbackCursor: 0, error: null, review: null };
  const other = { ...task, id: OTHER, name: 'p-other', title: 'Check the references', threadId: 't2', status: 'idle' };
  const app = { page, context, task, items, messages: [], sentTo: [], delayed: null, answers: [], uploads: [], snapshot: { version: 'test', csrf: 'fixture', projects: [{ id: 'paper', name: 'Paper', path: '/tmp/paper', createdAt: 1 }], tasks: [other, task], requests, runtime: { connected: true, authenticated: true, account: null, error: null, models: [] }, inputHistory: [] } };
  await page.route('**/api/**', async route => {
    const request = route.request(), url = new URL(request.url()), json = data => route.fulfill({ json: data }), end = name => url.pathname.endsWith(name);
    if (url.pathname === '/api/updates') return json({ currentVersion: 'test', latestVersion: null, phase: 'idle', checkedAt: 1, error: null, canUpdate: true });
    if (url.pathname === '/api/runtime/requirements') return json(readyRequirements);
    if (url.pathname === '/api/state') return json(app.snapshot);
    if (url.pathname === '/api/note-alternatives') return json({ noteAlternatives: true, noteAlternativeRange: 'few' });
    if (url.pathname === '/api/indirect-changes') return json({ indirectChanges: false });
    if (url.pathname === '/api/quick-notes') return json({ quickNotes: null });
    if (url.pathname === '/api/quick-model') return json({ choice: null });
    if (url.pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
    if (url.pathname.startsWith('/api/requests/')) {
      app.answers.push(request.postDataJSON());
      app.snapshot.requests = app.snapshot.requests.filter(entry => entry.id !== url.pathname.split('/').pop());
      return json({ ok: true });
    }
    if (end('/attachments') && request.method() === 'POST') {
      const name = decodeURIComponent(request.headers()['x-papilot-filename']);
      return new Promise(resolve => app.uploads.push(ok => resolve(ok ? json({ id: `file-${app.uploads.length}`, projectId: 'paper', name, size: 4, mime: 'text/csv' }) : route.fulfill({ status: 503, json: { error: 'Upload interrupted. Please retry.' } }))));
    }
    if (end('/discard')) return json({ ok: true });
    if (end('/files')) return json({ document: null, files: [] });
    if (end('/skills')) return json({ skills });
    if (end('/items')) return json({ items: url.pathname.includes(OTHER) ? [] : app.items });
    if (end('/note-results')) return json({ notes: [] });
    if (end('/git')) return json(git);
    if (end('/manuscript')) return json({ git, build: { status: 'ready', key: 'fixture', pages: [[612, 792]], builtAt: 1 }, annotations: [] });
    if (end('/manuscript.pdf')) return route.fulfill({ contentType: 'application/pdf', body: fs.readFileSync('tests/fixtures/outline.pdf') });
    if (end('/manuscript/words')) return json(JSON.parse(fs.readFileSync('tests/fixtures/outline-words.json', 'utf8'))[Number(url.searchParams.get('page'))]);
    if (end('/messages')) { app.messages.push(request.postDataJSON()); app.sentTo.push(url.pathname.split('/').at(-2)); await app.delayed; return json({ ok: true }); }
    throw new Error(`Unexpected app request ${url.pathname}`);
  });
  await page.addInitScript(theme => localStorage.setItem('papilot:theme', theme), theme);
  await page.goto(`${origin}/#task=${T}`);
  app.panel = page.locator('.activity-panel').first();
  app.composer = page.getByRole('textbox', { name: 'Instructions for Codex' });
  app.show = async id => { const { title } = id === T ? task : other; await page.getByRole('navigation', { name: 'Task list' }).getByRole('button', { name: new RegExp(`^${title}`) }).click(); await expect(page.getByRole('heading', { name: title, level: 1 })).toBeVisible(); };
  app.refresh = () => page.evaluate(() => window.dispatchEvent(new Event('online')));
  if (mobile) await page.getByRole('button', { name: /^Chat/ }).first().click();
  await expect(app.composer).toBeVisible();
  return app;
}

/** Selects from the first match of one string to the end of another, and copies as Cmd/Ctrl+C would. */
const select = (page, from, to) => page.evaluate(([from, to]) => {
  const walker = document.createTreeWalker(document.querySelector('.thread'), NodeFilter.SHOW_TEXT), range = document.createRange();
  let started = false;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.parentElement.closest('.katex-mathml')) continue;
    if (!started && node.data.includes(from)) { range.setStart(node, node.data.indexOf(from)); started = true; }
    if (started && node.data.includes(to)) { range.setEnd(node, node.data.indexOf(to) + to.length); break; }
  }
  const selection = document.getSelection(); selection.removeAllRanges(); selection.addRange(range);
}, [from, to]);
const copy = page => page.evaluate(() => {
  const data = new DataTransfer(), node = document.getSelection().getRangeAt(0).startContainer;
  const native = (node.nodeType === 1 ? node : node.parentElement).dispatchEvent(new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true }));
  return { native, text: data.getData('text/plain'), html: data.getData('text/html') };
});

async function formulas() {
  const { page, panel, context, messages, composer } = await open({ items: turn() });
  await expect(panel.locator('.katex-display')).toBeVisible();
  await select(page, 'satisfies', 'bound is');
  const whole = await copy(page);
  assert.equal(whole.native, false);
  assert.equal(whole.text, 'satisfies $\\alpha \\le \\frac{1}{L}$ throughout.\n\n\\[\\sum_{k=0}^{K} \\|\\nabla f(x_k)\\|^2 \\le C\\]\n\nSo the bound is');
  assert.doesNotMatch(whole.html, /class=|style=|<math|aria-/);
  assert.match(whole.html, /\$\\alpha \\le \\frac\{1\}\{L\}\$/);
  await select(page, 'α', 'α');
  assert.equal((await copy(page)).text, '$\\alpha \\le \\frac{1}{L}$', 'part of a formula copies all of it');
  await select(page, 'So the', 'tight');
  assert.equal((await copy(page)).native, true, 'text without a formula copies natively');
  // The quote of an annotation is LaTeX, and its highlight still covers the formula.
  await select(page, 'satisfies', 'throughout');
  await page.evaluate(() => document.dispatchEvent(new Event('selectionchange')));
  await panel.getByRole('button', { name: /Annotate/ }).click();
  await expect.poll(() => page.evaluate(() => [...(CSS.highlights.get('chat-annotation') ?? [])].map(range => [range.startOffset, range.toString().includes('α')]))).toEqual([[14, true]]);
  await page.keyboard.type('Say why.');
  await composer.fill('One more thing');
  await page.getByRole('button', { name: 'Send instructions' }).click();
  await expect.poll(() => messages.length).toBe(1);
  assert.equal(messages[0].notes[0].quote, 'satisfies $\\alpha \\le \\frac{1}{L}$ throughout');
  await context.close();
  console.log('PASS: Formulas copy and quote as LaTeX, and their highlights hold');
}

async function adjacentFormulas() {
  const { page, panel, context } = await open({ items: [at('math', 'assistant', 'Before $a + b$ between $c + d$ after.', 1)] });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  const glyph = panel.locator('.katex-html .mathnormal').first();
  await expect(glyph).toHaveText('a');
  for (const offset of [0, 1]) {
    await glyph.evaluate((el, offset) => {
      const range = document.createRange();
      range.setStart(el.closest('p').firstChild, 0);
      range.setEnd(el.firstChild, offset);
      document.getSelection().removeAllRanges();
      document.getSelection().addRange(range);
    }, offset);
    await page.keyboard.press('ControlOrMeta+c');
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    assert.equal(copied.trim(), offset ? 'Before $a + b$' : 'Before');
  }
  await context.close();
  console.log('PASS: Copy expands a selected glyph but excludes a formula at the selection edge');
}

async function structuredFormulas() {
  const results = [], expected = [];
  for (const tex of ['a_1', '\\frac{1}{2}', '\\sqrt{x}']) {
    for (const includeGlyph of [false, true]) {
      const { page, panel, context, messages, composer } = await open({ items: [at('math', 'assistant', 'Before $' + tex + '$ after.', 1)] });
      await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
      await panel.locator('.katex-html').evaluate((html, includeGlyph) => {
        const walker = document.createTreeWalker(html, NodeFilter.SHOW_TEXT);
        let glyph;
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (/[a-z0-9]/.test(node.data)) glyph = node;
        }
        const after = html.closest('p').lastChild;
        document.getSelection().setBaseAndExtent(after, after.length, glyph, includeGlyph ? 0 : glyph.length);
      }, includeGlyph);
      await page.keyboard.press('ControlOrMeta+c');
      const copied = await page.evaluate(() => navigator.clipboard.readText());
      await panel.getByRole('button', { name: /Annotate/ }).click();
      await page.keyboard.type('Check this.');
      await composer.fill('Revise');
      await page.getByRole('button', { name: 'Send instructions' }).click();
      await expect.poll(() => messages.length).toBe(1);
      results.push([tex, copied, messages[0].notes[0].quote]);
      const text = includeGlyph ? '$' + tex + '$ after.' : 'after.';
      expected.push([tex, text, text]);
      await context.close();
    }
  }
  assert.deepEqual(results, expected);
  console.log('PASS: Backward copy and annotation include structured formulas only for selected glyphs');
}

async function multilineFormulas() {
  const inline = 'x = y % inline step\n+z';
  const display = 'a = b % first step\n  + c % last step';
  const cases = '\\begin{cases}\n  x & x > 0 \\\\\n  0 & x \\le 0\n\\end{cases}';
  const text = `Start   with $${inline}$ here.\n\n$$\n${display}\n$$\n\nThen use\n\n$$\n${cases}\n$$\n\nDone.`;
  const { page, panel, context, messages, composer } = await open({ items: [at('math', 'assistant', text, 1)] });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  await expect(panel.locator('.katex')).toHaveCount(3);
  await select(page, 'Start', 'Done.');
  await page.keyboard.press('ControlOrMeta+c');
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  assert.equal(copied.replace(/\r\n/g, '\n'), `Start with $${inline}$ here.\n\n\\[${display}\n\\]\n\nThen use\n\n\\[${cases}\\]\n\nDone.`);
  await panel.getByRole('button', { name: /Annotate/ }).click();
  await page.keyboard.type('Check the steps.');
  await composer.fill('Review');
  await page.getByRole('button', { name: 'Send instructions' }).click();
  await expect.poll(() => messages.length).toBe(1);
  const quote = messages[0].notes[0].quote;
  for (const source of [`$${inline}$`, `\\[${display}\n\\]`, `\\[${cases}\\]`]) assert.ok(quote.includes(source), quote);
  await context.close();
  console.log('PASS: Clipboard and annotation quotes preserve multiline LaTeX comments and indentation');
}

async function folding() {
  const app = await open({ items: turn() }), { page, panel, context } = app;
  const process = panel.locator('.turn-process'), thread = panel.locator('.thread');
  await expect(process.locator('summary').first()).toHaveText('Worked for 1m 12s');
  await expect(thread.getByText('The narration in the middle.')).toBeHidden();
  await expect(thread.locator(':scope > .tool-item.failed')).toBeVisible();
  await expect(thread.getByText('So the bound is tight.')).toBeVisible();
  const changes = thread.locator(':scope > .change-summary');
  await expect(changes).toBeVisible(); await expect(changes).toContainText('proofs.tex');
  assert.ok(await changes.evaluate(changes => changes === changes.parentElement.querySelector(':scope > :last-child')), 'the changes stay last');
  await snap(page, 'folded-light');
  // Search and links open the fold.
  await panel.locator('.message').last().click();
  await page.keyboard.press(`${globalThis.process.platform === 'darwin' ? 'Meta' : 'Control'}+f`);
  await panel.locator('.chat-find input').fill('needle-in-output');
  await expect(thread.getByText('needle-in-output')).toBeVisible();
  await page.keyboard.press('Escape');
  await process.evaluate(element => { element.open = false; });
  await page.evaluate(id => { location.hash = `task=${id}&msg=${encodeURIComponent(`${id}:one:e`)}`; }, T);
  await expect(thread.getByText('The narration in the middle.')).toBeVisible();
  await snap(page, 'unfolded-light');
  // Without times it counts steps; a stopped turn stays open until the next run.
  app.items = turn().map(item => ({ ...item, createdAt: 1 })); await app.refresh();
  await expect(process.locator('summary').first()).toHaveText('5 steps');
  app.task.status = 'interrupted'; app.task.updatedAt = 2; await app.refresh();
  await expect(process).toHaveCount(0);
  await expect(thread.getByText('The narration in the middle.')).toBeVisible();
  app.task.status = 'running'; app.task.turnId = 'two'; app.task.updatedAt = 3; await app.refresh();
  await expect(process).toHaveCount(1);
  // Failures in a row each stay in view, whether the rest of the turn folds or not.
  const bad = (id, text, createdAt) => at(`${T}:one:${id}`, 'command', text, createdAt, { status: 'failed', detail: 'exit 1' });
  const failures = thread.locator(':scope > .tool-item.failed');
  app.task.status = 'idle'; app.task.turnId = null; app.task.updatedAt = 4;
  app.items = [...turn().slice(0, 5), bad('d2', 'lacheck main.tex', 42_000), ...turn().slice(5)]; await app.refresh();
  await expect(process).toHaveCount(1); await expect(failures).toHaveCount(2);
  await expect(failures.filter({ hasText: 'chktex main.tex' })).toBeVisible(); await expect(failures.filter({ hasText: 'lacheck main.tex' })).toBeVisible();
  await snap(page, 'failures-light');
  app.items = [turn()[0], bad('x', 'chktex main.tex', 2_000), bad('y', 'lacheck main.tex', 3_000), turn().at(-1)]; app.task.updatedAt = 5; await app.refresh();
  await expect(process).toHaveCount(0); await expect(failures).toHaveCount(2);
  await expect(failures.first()).toBeVisible(); await expect(failures.last()).toBeVisible();
  await expect(thread.locator('.tool-group')).toHaveCount(0);
  await context.close();
  console.log('PASS: A finished turn folds to its answer; failures stay out, search and links open it');
}

async function openFailures() {
  for (const status of ['failed', 'interrupted']) {
    const { panel, context } = await open({ items: turn(), status });
    await expect(panel.getByText('The narration in the middle.')).toBeVisible();
    await expect(panel.locator('.turn-process')).toHaveCount(0);
    await expect(panel.locator('.thread > .tool-item.failed summary')).toContainText('chktex main.tex');
    await expect(panel.locator('.tool-group .failed')).toHaveCount(0);
    await context.close();
  }
  console.log('PASS: Failed commands stay visible in failed and interrupted turns');
}

async function dispatch() {
  const entries = ['Proofs', 'Figures'].map((laneName, index) => {
    const itemId = `${T}:one:worker${index}`;
    return { clusterId: String(index), notes: [index + 1], file: 'main.tex', laneId: 'edit', laneName, mode: 'assign', itemId,
      workers: [{ itemId, agent: 'codex', model: laneName }] };
  });
  const items = [
    ...turn().slice(0, 2),
    at(`${T}:one:route`, 'tool', 'workflow_route · 2', 3000, { meta: { dispatch: { strategy: 'balanced', router: { agent: 'codex', model: 'Router' }, entries } } }),
    ...entries.map(({ itemId, laneName }, i) => at(itemId, 'tool', 'workflow_delegate · ' + laneName, 4000 + i, { status: i ? 'completed' : 'failed', detail: i ? 'Edited' : 'Worker failed' })),
    ...turn().slice(5),
  ];
  const { page, panel, context } = await open({ items });
  const card = panel.locator('.collab-dispatch-card'), chips = card.locator('.collab-agent-chip');
  await expect(card.locator('.collab-dispatch-status')).toHaveText('1 failed');
  await expect(chips).toHaveCount(2);
  await expect(chips.first()).toHaveAttribute('data-state', 'failed');
  await expect(chips.last()).toHaveAttribute('data-state', 'done');
  await expect(card).not.toContainText('Queued');
  await expect(card.locator('.collab-dispatch-details .tool-item.failed')).toHaveCount(0);
  await expect(card.locator('.collab-dispatch-count')).toHaveText('2');
  const failure = panel.locator('.thread > .tool-item.failed');
  await expect(failure.locator('summary')).toBeVisible();
  await expect(failure).toContainText('Worker failed');
  await snap(page, 'dispatch');
  await context.close();
  console.log('PASS: Dispatch retains both worker states and shows failed steps outside Details');
}

async function raceFailure() {
  const race = `${T}:one:race`, workers = ['First', 'Second'].map(model => ({ model, agent: 'codex', itemId: race + ':' + model }));
  const entries = [{ clusterId: 'proof', notes: [1], file: 'main.tex', laneId: 'edit', laneName: 'Proofs', mode: 'race', itemId: race, workers }];
  const items = [
    ...turn().slice(0, 2),
    at(`${T}:one:route`, 'tool', 'workflow_route · 1', 3000, { meta: { dispatch: { strategy: 'balanced', router: { agent: 'codex', model: 'Router' }, entries } } }),
    at(race, 'tool', 'workflow_race · Proofs', 4000, { meta: { raceResult: { winnerItemIds: [workers[1].itemId] } } }),
    ...workers.map(({ itemId, model }, i) => at(itemId, 'tool', 'workflow_racer · ' + model, 5000 + i, {
      parent: race, status: i ? 'completed' : 'failed', detail: i ? 'Edited' : 'Candidate timed out',
    })),
    ...turn().slice(5),
  ];
  const { page, panel, context } = await open({ items, theme: 'dark' });
  const card = panel.locator('.collab-dispatch-card'), details = card.locator('.collab-dispatch-details');
  await expect(card.locator('.collab-dispatch-status')).toHaveText('1 failed');
  await expect(card.locator('.collab-agent-chip.is-winner')).toContainText('Second');
  await expect(details).not.toHaveAttribute('open');
  await expect(details.locator('.tool-item.failed')).toHaveCount(0);
  await expect(details.locator('[data-workflow="workflow_racer"]')).toHaveCount(1);
  const failure = panel.locator('.thread > .tool-item.failed[data-workflow="workflow_racer"]');
  await expect(failure.locator('summary')).toBeVisible();
  await failure.locator('summary').click();
  await expect(failure.locator('pre')).toHaveText('Candidate timed out');
  await snap(page, 'race-failure');
  await context.close();
  console.log('PASS: A winning race retains the failed candidate outside Details');
}

async function privateFailure({ Store, Workspace, ClaudeAgent, InertAgent, temp }, flag, terminal) {
  const store = new Store(':memory:');
  const claude = new ClaudeAgent(async () => async function* ({ options }) {
    yield { type: 'assistant', message: { id: 'prompt', content: [{ type: 'tool_use', id: 'parent', name: 'Agent', input: {} }] } };
    const reply = options.canUseTool('AskUserQuestion', { questions: [{ question: 'Key?' }] }, { signal: new AbortController().signal, toolUseID: 'ask' });
    yield { type: 'assistant', parent_tool_use_id: 'inner', message: { id: 'child', content: [
      { type: 'tool_use', id: 'ask', name: 'AskUserQuestion', input: { questions: [{ question: 'Key?', [flag]: true }] } },
    ] } };
    const content = 'Rejected ' + (await reply).updatedInput.answers['Key?'];
    for (const id of ['ask', 'parent']) yield { type: 'user', parent_tool_use_id: id === 'ask' ? 'inner' : null,
      message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content }] } };
    // The outer agent has already failed when the SDK reveals the link.
    yield { type: 'assistant', parent_tool_use_id: 'parent', message: { id: 'nested', content: [
      { type: 'tool_use', id: 'inner', name: 'Agent', input: {} },
    ] } };
    yield { type: 'assistant', error: 'invalid_request', message: { id: 'diagnostic', content: [{ type: 'text', text: content }] } };
    yield terminal === 'errors' ? { type: 'result', subtype: 'error_during_execution', errors: [content] }
      : { type: 'result', subtype: 'success', is_error: true, result: content };
  }, () => null);
  const workspace = new Workspace(store, new InertAgent(), async () => ({ get: async () => ({}) }), { claude });
  try {
    claude.ready = true;
    workspace.runtimes.claude.authenticated = true;
    store.saveProject({ id: 'paper', name: 'Paper', path: temp, createdAt: 1 });
    store.saveTask({ id: T, name: 'p-ergonomics', agent: 'claude', projectId: 'paper', worktree: temp, status: 'idle', feedbackCursor: 0 });
    const finished = new Promise(resolve => claude.on('notification', event => { if (event.method === 'turn/completed') resolve(event.params.turn); }));
    let initial;
    claude.on('request', () => { initial = structuredClone(workspace.snapshot().requests); });
    await workspace.enqueue(T, 'Ask for a key.', 'ask', false);
    await expect.poll(() => workspace.snapshot().requests.length).toBe(1);
    const requests = workspace.snapshot().requests;
    workspace.answer(requests[0].id, { answers: { 0: 'private-fixture' } });
    const result = await finished, task = store.task(T);
    assert.equal(result.status, 'failed');
    assert.equal(task.status, 'failed');
    const app = await open({ status: 'waiting_input', requests: initial, theme: flag === 'secret' ? 'light' : 'dark',
      ...(terminal === 'errors' ? {} : { viewport: { width: 390, height: 844 }, mobile: true }) });
    const field = app.panel.locator('.question-own');
    await expect(field).toHaveAttribute('type', 'text');
    app.snapshot.requests = requests;
    await app.refresh();
    await expect(field).toHaveAttribute('type', 'password');
    app.snapshot.requests = [];
    app.items = store.items(T);
    Object.assign(app.task, { status: task.status, error: task.error, updatedAt: task.updatedAt });
    await app.refresh();
    await expect(app.panel.locator('.task-error p')).toHaveText(task.error);
    await expect(app.panel.locator('.answered-questions dd')).toHaveText('Answered privately');
    assert.equal(app.items.find(item => item.id.endsWith(':parent')).status, 'failed');
    assert.equal(app.items.find(item => item.id.endsWith(':diagnostic:0')).text, task.error);
    assert.doesNotMatch(JSON.stringify([result, task, app.items, await app.panel.innerHTML()]), /private-fixture/);
    await snap(app.page, `private-failure-${flag}-${terminal}`);
    await app.context.close();
  } finally { workspace.close(); store.close(); }
}

async function privateAssistant({ Store, Workspace, ClaudeAgent, InertAgent, temp }, terminal) {
  const store = new Store(path.join(temp, terminal + '.db'));
  const reader = new Store(store.file);
  const app = await open({ status: 'running' });
  const observations = [];
  const split = terminal.startsWith('split');
  const delayed = terminal === 'delayed' || terminal === 'declaration' || terminal === 'redeclaration';
  const inspect = async () => {
    app.items = reader.items(T);
    Object.assign(app.task, reader.task(T));
    await app.refresh();
    await expect(app.panel.locator('.answered-questions dd')).toHaveText('Answered privately');
    if (app.task.status === 'failed') {
      await expect(app.panel.locator('.task-error p')).toHaveText(app.task.error);
      await expect(app.panel.locator('.message.assistant').last()).toContainText(app.task.error);
    }
    observations.push([app.items, await app.panel.innerHTML()]);
  };
  const claude = new ClaudeAgent(async () => async function* ({ options }) {
    const questions = [{ question: 'Key?', isSecret: true }];
    const declaration = { type: 'assistant', message: { id: 'question', content: [
      { type: 'tool_use', id: 'ask', name: 'AskUserQuestion', input: { questions } },
    ] } };
    if (terminal === 'redeclaration') yield declaration;
    const reply = await options.canUseTool('AskUserQuestion', { questions }, { signal: new AbortController().signal, toolUseID: 'ask' });
    const text = 'Rejected ' + reply.updatedInput.answers['Key?'];
    const parts = split ? ['Rejected ', reply.updatedInput.answers['Key?']] : [text];
    const final = { type: 'assistant', uuid: 'final', message: { id: 'm', content: parts.map(text => ({ type: 'text', text })) } };
    yield final;
    if (terminal === 'declaration' || terminal === 'redeclaration') yield declaration;
    // Keep the generator suspended until Chromium has rendered the snapshot
    // from a separate SQLite connection, however long that takes on CI.
    if (delayed) await inspect();
    if (terminal === 'throw' || terminal === 'split-throw') throw new Error(text);
    yield { type: 'result', subtype: 'success', is_error: true, result: text };
    if (terminal === 'replay') yield final;
  }, () => null);
  const workspace = new Workspace(store, new InertAgent(), async () => ({ get: async () => ({}) }), { claude });
  try {
    claude.ready = true;
    workspace.runtimes.claude.authenticated = true;
    store.saveProject({ id: 'paper', name: 'Paper', path: temp, createdAt: 1 });
    store.saveTask({ id: T, name: 'p-ergonomics', agent: 'claude', projectId: 'paper', worktree: temp, status: 'idle', feedbackCursor: 0 });
    const finished = new Promise(resolve => claude.on('notification', event => { if (event.method === 'turn/completed') resolve(event.params.turn); }));
    claude.on('request', () => workspace.answer(workspace.snapshot().requests[0].id, { answers: { 0: 'private-fixture' } }));
    await workspace.enqueue(T, 'Ask for a key.', 'ask', false);
    assert.equal((await finished).status, 'failed');
    await inspect();
    assert.equal(observations.length, delayed ? 2 : 1);
    assert.doesNotMatch(JSON.stringify(observations), /private-fixture/);
    assert.deepEqual(app.items.filter(row => row.type === 'assistant').map(row => row.text), Array(split ? 2 : 1).fill(app.task.error));
  } finally {
    await app.context.close();
    workspace.close(); reader.close(); store.close();
  }
}

async function answeredFailure() {
  // Feed the renderer the persisted result of an SDK failure, starting
  // with the question the author already answered in the timeline.
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-chat-answer-'));
  const previousData = process.env.PAPILOT_DATA;
  process.env.PAPILOT_DATA = temp;
  await import('tsx'); // Run the server fixture under plain node as well as the UI suite.
  const [{ Store }, { Workspace }, { ClaudeAgent }] = await Promise.all([
    import('../src/server/store.ts'), import('../src/server/workspace.ts'), import('../src/server/agents.ts'),
  ]);
  const store = new Store(':memory:');
  class InertAgent extends EventEmitter { close() {} }
  const claude = new ClaudeAgent(async () => async function* () {
    yield { type: 'assistant', message: { id: 'prompt', content: [{ type: 'tool_use', id: 'ask', name: 'AskUserQuestion', input: {} }] } };
    yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'ask', is_error: true, content: 'Could not deliver answer' }] } };
  }, () => null);
  const workspace = new Workspace(store, new InertAgent(), undefined, { claude });
  let question;
  try {
    const { thread } = await claude.request('thread/start', { cwd: temp });
    const finished = new Promise(resolve => claude.on('notification', event => { if (event.method === 'turn/completed') resolve(); }));
    const { turn: run } = await claude.request('turn/start', { threadId: thread.id });
    store.saveTask({ id: T, agent: 'claude', projectId: 'paper', threadId: thread.id, turnId: run.id, status: 'running' });
    const id = `${T}:${run.id}:ask`;
    store.saveItem(at(id, 'tool', 'AskUserQuestion', 55000, {
      status: 'inProgress', meta: { answered: [{ question: 'Which section?', answers: ['Introduction'] }] },
    }));
    await finished;
    question = store.item(T, id);
    for (const terminal of ['delayed', 'declaration', 'redeclaration', 'throw', 'replay', 'split-result', 'split-throw']) {
      await privateAssistant({ Store, Workspace, ClaudeAgent, InertAgent, temp }, terminal);
    }
    for (const flag of ['secret', 'isSecret']) for (const terminal of ['errors', 'is_error']) {
      await privateFailure({ Store, Workspace, ClaudeAgent, InertAgent, temp }, flag, terminal);
    }
  } finally {
    workspace.close(); store.close(); fs.rmSync(temp, { recursive: true, force: true });
    if (previousData === undefined) delete process.env.PAPILOT_DATA;
    else process.env.PAPILOT_DATA = previousData;
  }
  const { page, panel, context } = await open({ items: [...turn().slice(0, 4), { ...question, id: `${T}:one:ask` }, ...turn().slice(5)] });
  await expect(panel.locator('.answered-questions dd')).toHaveText('Introduction');
  const failure = panel.locator('.thread > .tool-item.failed');
  await expect(failure.locator('.tool-status')).toHaveText('Failed');
  await failure.locator('summary').click();
  await expect(failure.locator('pre')).toHaveText('Could not deliver answer');
  await snap(page, 'answered-failure');
  await context.close();
  console.log('PASS: Private assistant errors stay hidden before the result, on throws and after replays');
  console.log('PASS: Late declarations mask private input and hide terminal errors for both flags and both Claude result forms');
  console.log('PASS: Answered tools retain failure status and diagnostics');
}

async function shortPanels() {
  for (const mobile of [false, true]) {
    const { page, panel, context, composer } = await open({ mobile, theme: mobile ? 'dark' : 'light',
      viewport: mobile ? { width: 390, height: 420 } : undefined, items: turn(), status: 'waiting_input', requests: [ask('q1', parts, tone)] });
    const card = panel.locator('.request-card'), action = card.getByRole('button', { name: 'Continue' });
    await card.getByRole('checkbox', { name: 'Introduction' }).check();
    await composer.fill('Another instruction');
    const check = async name => {
      await snap(page, name);
      const bounds = await panel.boundingBox();
      for (const control of [card.getByRole('checkbox', { name: 'Proofs' }), action, composer, panel.locator('.send-button[type=submit]')]) {
        // Scroll only the two user-scrollable regions. Scrolling a clipped
        // ancestor can otherwise make a broken panel appear to fit.
        await control.evaluate(element => {
          for (const selector of ['.request-body', '.composer-wrap']) {
            const scroller = element.closest(selector);
            if (!scroller) continue;
            const box = element.getBoundingClientRect(), region = scroller.getBoundingClientRect();
            scroller.scrollTop += box.top - region.top - (region.height - box.height) / 2;
          }
        });
        const box = await control.boundingBox();
        assert.ok(box.y >= bounds.y - 1 && box.y + box.height <= bounds.y + bounds.height + 1,
          `${name}: ${control} outside panel ${JSON.stringify({ box, bounds })}`);
        await expect(control).toBeInViewport({ ratio: 0.99 });
      }
      assert.deepEqual(await panel.boundingBox(), bounds, 'scrolling the controls must not move the panel');
      await snap(page, name + '-composer');
    };
    if (mobile) await check('short-mobile');
    else {
      const position = async name => {
        await page.getByRole('button', { name: /^Panel position/ }).click();
        await page.getByRole('menuitemradio', { name }).click();
      };
      await position('Dock at the bottom');
      const resize = page.getByRole('separator', { name: 'Resize side panels' });
      await expect(resize).toHaveAttribute('aria-orientation', 'horizontal');
      await check('bottom');
      await resize.press('End');
      await expect(resize).toHaveAttribute('aria-valuenow', await resize.getAttribute('aria-valuemin'));
      await check('bottom-min');
      await position('Float over the page');
      await expect(page.locator('.panel-group[data-dock=float]')).toBeVisible();
      await check('float');
    }
    await action.click();
    await expect(card.locator('.question-steps')).toContainText('2/2');
    await context.close();
  }
  console.log('PASS: Short panels keep question options, Continue and composer controls reachable');
}

async function horizontalTouch() {
  const code = at('wide', 'assistant', '~~~\n' + 'wide line '.repeat(60) + '\n~~~', 150_000);
  const { page, panel, context } = await open({ items: [...long, code], mobile: true, viewport: { width: 390, height: 844 } });
  const pre = panel.locator('.markdown-code pre'), box = panel.locator('.messages');
  const fromEnd = () => box.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
  await pre.click({ trial: true });
  await expect.poll(fromEnd).toBeLessThan(2);
  const touch = await context.newCDPSession(page), rect = await pre.boundingBox();
  const x = rect.x + rect.width - 25, y = rect.y + rect.height / 2;
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x - 145, y: y + 10 }] });
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect.poll(() => pre.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
  assert.ok(await fromEnd() < 2);
  await expect(panel.getByRole('button', { name: 'Latest messages' })).toBeHidden();
  await context.close();
  console.log('PASS: A horizontal swipe in wide code leaves chat follow enabled');
}

async function scrolling() {
  const failed = at('check', 'command', 'chktex main.tex', 150_000, { status: 'failed', detail: 'Warning on the next line.\n'.repeat(100) });
  const app = await open({ items: [...long, failed] }), { page, panel, context } = app;
  const box = panel.locator('.messages'), latest = panel.getByRole('button', { name: 'Latest messages' });
  const fromEnd = () => box.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
  await expect(panel.getByText('Paragraph 39 starts here.')).toBeVisible();
  await expect.poll(fromEnd).toBeLessThan(2);
  const grow = async text => { app.items = [...app.items, at(`more-${app.items.length}`, 'assistant', text, 200_000 + app.items.length)]; await app.refresh(); await expect(panel.getByText(text)).toBeAttached(); };

  // Chromium clamps scrollTop itself. Replay Safari's elastic bottom edge
  // on the real chat scroller, including its downward gesture and scrollend.
  await box.evaluate(el => {
    const end = el.scrollHeight - el.clientHeight;
    el.dispatchEvent(new WheelEvent('wheel', { deltaY: 30, bubbles: true }));
    try {
      for (const offset of [15, 10, 0]) {
        Object.defineProperty(el, 'scrollTop', { configurable: true, value: end + offset });
        el.dispatchEvent(new Event('scroll'));
      }
      el.dispatchEvent(new Event('scrollend'));
    } finally { delete el.scrollTop; }
  });
  await expect(latest).toBeHidden();
  await grow('Followed after overscroll.');
  await expect.poll(fromEnd).toBeLessThan(2);
  await expect(latest).toBeHidden();

  // Reading inside command output leaves the chat following new messages.
  const command = panel.locator('.tool-item.failed'), output = command.locator('pre');
  const outputTop = () => output.evaluate(el => el.scrollTop);
  await command.locator('summary').click();
  await expect(output).toBeVisible();
  await expect.poll(fromEnd).toBeLessThan(2);
  await output.hover();
  await page.mouse.wheel(0, 240);
  await expect.poll(outputTop).toBe(240);
  await page.mouse.wheel(0, -80);
  await expect.poll(outputTop).toBeLessThan(240);
  await expect(latest).toBeHidden();
  await expect.poll(fromEnd).toBeLessThan(2);
  await grow('Followed to the end.');
  await expect.poll(fromEnd).toBeLessThan(2);
  await expect(latest).toBeHidden();
  await snap(page, 'command-output');

  // Pause within the resume threshold, then scroll down only in the command.
  await panel.getByText('Followed to the end.').hover();
  await page.mouse.wheel(0, -30);
  await expect.poll(fromEnd).toBe(30);
  await expect(latest).toBeVisible();
  const paused = await box.evaluate(el => el.scrollTop);
  await output.hover();
  await page.mouse.wheel(0, 80);
  await expect.poll(outputTop).toBe(240);
  assert.equal(await box.evaluate(el => el.scrollTop), paused);
  await expect(latest).toBeVisible();
  await output.evaluate(el => {
    for (const [type, clientY] of [['touchstart', 120], ['touchmove', 40]]) {
      const touch = new Touch({ identifier: 1, target: el, clientY });
      el.dispatchEvent(new TouchEvent(type, { touches: [touch], bubbles: true }));
    }
    el.dispatchEvent(new TouchEvent('touchend', { bubbles: true }));
  });
  await expect(latest).toBeVisible();
  await output.press('End');
  await expect.poll(() => output.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(2);
  await expect(latest).toBeVisible();
  await grow('Arrived while reading output.');
  assert.equal(await box.evaluate(el => el.scrollTop), paused);
  await expect(latest).toBeVisible();

  // The same gesture at the end of the output chains to the chat.
  await output.hover();
  await expect.poll(async () => {
    await page.mouse.wheel(0, 240);
    return fromEnd();
  }).toBeLessThan(2);
  await expect(latest).toBeHidden();
  await command.locator('summary').click();
  await expect(output).toBeHidden();

  // A small scroll up is enough, well inside the old 140 px.
  await box.hover();
  // Wait through the macOS rebound before adding text. A brief pause at
  // the start of the wheel gesture alone is not enough.
  await box.evaluate(el => {
    el.addEventListener('scrollend', () => { el.dataset.settled = 'yes'; }, { once: true });
  });
  await page.mouse.wheel(0, -30);
  await expect(box).toHaveAttribute('data-settled', 'yes');
  await expect(latest).toBeVisible();
  const top = await box.evaluate(el => el.scrollTop);
  await grow('Arrived while reading.');
  assert.ok(Math.abs(await box.evaluate(el => el.scrollTop) - top) <= 30, 'new text does not move the view');
  await latest.click();
  await expect.poll(fromEnd).toBeLessThan(2);
  await box.hover(); await page.mouse.wheel(0, -30);
  await expect(latest).toBeVisible();
  await page.mouse.wheel(0, 5000);
  await expect(latest).toBeHidden();
  await grow('Followed again.');
  await expect.poll(fromEnd).toBeLessThan(2);

  // The line being read stays put while the panel is dragged narrower and back.
  await box.evaluate(el => { el.scrollTop = el.scrollHeight * .5; });
  await expect(latest).toBeVisible();
  const line = () => page.evaluate(() => {
    const box = document.querySelector('.messages').getBoundingClientRect(), mark = window.anchorRange ??= (() => {
      for (let y = box.top + 4; y < box.bottom; y += 8) {
        // The first whole line in view.
        const caret = document.caretPositionFromPoint(document.querySelector('.thread').getBoundingClientRect().left + 6, y);
        if (caret?.offsetNode.nodeType !== 3 || !caret.offsetNode.parentElement.closest('.message.assistant')) continue;
        const range = document.createRange(); range.setStart(caret.offsetNode, caret.offset); range.setEnd(caret.offsetNode, caret.offset + 1);
        if (range.getClientRects()[0].top >= box.top) return range;
      }
      throw new Error('No line of a reply is in view');
    })();
    return mark.getClientRects()[0].top - box.top;
  });
  const frames = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve)))));
  await frames();
  const before = await line();
  const width = await box.evaluate(el => el.clientWidth);
  for (const size of [1300, 1180, 1060, 1240, 1440]) {
    await page.setViewportSize({ width: size, height: 900 }); await frames();
    const now = await line();
    assert.ok(Math.abs(now - before) <= 2, `the line moved ${now - before}px at ${size}`);
  }
  assert.equal(await box.evaluate(el => el.clientWidth), width);
  await panel.evaluate(el => { el.style.width = '290px'; }); await frames();
  assert.ok(await box.evaluate(el => el.clientWidth) < width - 40, 'the panel became narrower');
  assert.ok(Math.abs(await line() - before) <= 2, 'the line stays in a narrow panel');
  await context.close();
  console.log('PASS: Scrolling up stops following at once, and the line being read stays put across widths');
}

async function hoverMagicPen({ page, composer }) {
  const pen = page.getByRole('button', { name: 'Magic pen', exact: true });
  await pen.hover();
  await expect(pen.locator('.rail-tip:popover-open')).toBeVisible();
  await expect(composer).toBeFocused();
}

async function showTooltip(page) {
  await page.evaluate(() => {
    const tip = document.createElement('span');
    tip.role = 'tooltip'; tip.popover = 'manual'; tip.textContent = 'Hint';
    document.body.append(tip);
    tip.showPopover();
  });
  await expect(page.locator('[role="tooltip"]:popover-open')).toBeVisible();
}

async function holdUpload({ draft = 'Use this table.', searchOpen = false, ...options } = {}) {
  const app = await open({ items: turn(), ...options }), { panel, messages, uploads, composer } = app;
  const notice = panel.locator('.composer-notice'), add = name => panel.getByLabel('Choose attachments').setInputFiles({ name, mimeType: 'text/csv', buffer: Buffer.from('a,b\n') });
  if (searchOpen) {
    await composer.press('ControlOrMeta+f');
    await expect(panel.locator('.chat-find input')).toBeFocused();
  }
  await composer.fill(draft);
  await add('one.csv'); await expect.poll(() => uploads.length).toBe(1);
  if (options.mobile) await panel.getByRole('button', { name: 'Send instructions' }).click();
  else await composer.press('Enter');
  await expect(notice).toContainText('Sending once the attachment is ready…');
  assert.equal(messages.length, 0);
  return { ...app, notice, add };
}

async function heldDispatch() {
  const { page, panel, context, uploads, messages } = await holdUpload({ status: 'running' });
  const button = panel.locator('[data-dispatch-mode]');
  await expect(button).toHaveAttribute('data-dispatch-mode', 'queue');
  const settings = await context.newPage();
  await settings.goto(origin + '/favicon.png');
  await settings.evaluate(() => localStorage.setItem('papilot:follow-up-behavior', 'steer'));
  await expect(button).toHaveAttribute('data-dispatch-mode', 'steer');
  await snap(page, 'held-dispatch');
  uploads[0](true);
  await expect.poll(() => messages.length).toBe(1);
  assert.equal(messages[0].dispatch, 'queue');
  await context.close();
  console.log('PASS: An upload keeps the original Queue action when another tab switches to Steer');
}

async function heldEscape(mobile) {
  const app = await holdUpload(mobile ? { mobile, theme: 'dark', viewport: { width: 390, height: 844 } } : {});
  const { page, panel, context, notice, uploads, messages } = app;
  if (mobile) {
    await page.getByRole('button', { name: /^Review/ }).first().click();
    await expect(panel).toBeHidden();
    await page.locator('.pdfViewer .page').first().click();
    await page.keyboard.press('Escape');
    // A PDF interaction can also leave focus on the body instead of the viewer.
    await page.evaluate(() => document.activeElement?.blur());
    assert.equal(await page.evaluate(() => document.activeElement === document.body), true);
    await page.keyboard.press('Escape');
    await snap(page, 'held-review-mobile');
  } else {
    await page.keyboard.press('ControlOrMeta+f');
    const search = panel.locator('.chat-find input');
    await expect(search).toBeFocused();
    await search.fill('convergence');
    await page.keyboard.press('Escape');
    await expect(search).toBeHidden();
    await expect(notice).toBeVisible();
    await snap(page, 'held-after-search');
  }
  assert.equal(messages.length, 0);
  uploads[0](true);
  await expect.poll(() => messages.length).toBe(1);
  assert.deepEqual([messages[0].text, messages[0].attachments], ['Use this table.', ['file-1']]);
  await context.close();
  console.log(`PASS: Escape in ${mobile ? 'mobile Review' : 'Chat Search'} leaves a held message queued`);
}

async function cancelHeldUpload({ page, panel, notice, uploads, messages, context }, draft) {
  await page.keyboard.press('Escape');
  await expect(notice).toHaveCount(0);
  uploads[0](true);
  await expect(panel.locator('.composer-attachments .attachment-info small')).toHaveText('1 KB');
  await expect(panel.locator('form.composer textarea')).toHaveValue(draft);
  assert.equal(messages.length, 0);
  await context.close();
}

async function heldBackgroundSearch() {
  const app = await holdUpload({ searchOpen: true });
  await expect(app.panel.locator('.chat-find input')).toBeVisible();
  await expect(app.composer).toBeFocused();
  await snap(app.page, 'held-background-search');
  await cancelHeldUpload(app, 'Use this table.');
  console.log('PASS: Escape in the composer cancels a held send with Chat Search open');
}

async function heldCollapsed() {
  const draft = 'Use this table.\nCheck\neach\ncolumn\nfirst.';
  const app = await holdUpload({ draft, items: long, theme: 'dark' });
  const cancel = app.notice.getByRole('button', { name: 'Cancel' });
  await app.composer.blur();
  await app.panel.locator('.messages').evaluate(el => { el.scrollTop = 0; });
  await expect(app.panel.getByRole('button', { name: 'Expand composer' })).toBeVisible();
  await cancel.focus();
  await expect(cancel).toBeFocused();
  await expect(app.composer).toBeHidden();
  await snap(app.page, 'held-collapsed');
  await cancelHeldUpload(app, draft);
  console.log('PASS: Escape on Cancel keeps a collapsed draft unsent after upload');
}

async function heldSend() {
  const app = await holdUpload(), { page, panel, context, messages, uploads, composer, notice, add } = app;
  await snap(page, 'held-light');
  await hoverMagicPen(app);
  await page.keyboard.press('Escape'); await expect(notice).toHaveCount(0);
  await composer.hover();
  await composer.press('Enter'); await expect(notice).toBeVisible();
  await showTooltip(page);
  await page.keyboard.press('Escape'); await expect(notice).toHaveCount(0);
  await composer.press('Enter'); await expect(notice).toBeVisible();
  await notice.getByRole('button', { name: 'Cancel' }).press('Escape');
  await expect(notice).toHaveCount(0);
  await composer.press('Enter'); await expect(notice).toBeVisible();
  await composer.pressSequentially('!'); await expect(notice).toHaveCount(0);
  await page.getByRole('button', { name: 'Send instructions' }).click(); await expect(notice).toBeVisible();
  await notice.getByRole('button', { name: 'Cancel' }).click(); await expect(notice).toHaveCount(0);
  await composer.press('Enter'); await expect(notice).toBeVisible();
  uploads[0](true);
  await expect.poll(() => messages.length).toBe(1);
  assert.deepEqual([messages[0].text, messages[0].attachments], ['Use this table.!', ['file-1']]);
  await expect(notice).toHaveCount(0); await expect(composer).toHaveValue('');
  // A failed upload releases the message and says what to do.
  await composer.fill('And this one.');
  await add('two.csv'); await expect.poll(() => uploads.length).toBe(2);
  await composer.press('Enter'); await expect(notice).toBeVisible();
  uploads[1](false);
  await expect(notice).toHaveCount(0);
  await expect(panel.getByText('Retry or remove the failed attachment to send.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send instructions' })).toBeDisabled();
  await composer.press('Enter');
  assert.equal(messages.length, 1);
  await expect(composer).toHaveValue('And this one.');
  await context.close();
  console.log('PASS: A message sent during an upload waits for it, and can be called back');
}

/** Another task opened during the upload: the message is still sent, once. */
async function heldSwitch() {
  const skill = { id: 'proofread', name: 'Proofread', description: 'Read closely.', hint: '', source: 'builtin' };
  const hold = async (skills = []) => {
    const app = await open({ items: turn(), skills }), { page, panel, composer, uploads } = app;
    if (skills.length) {
      await composer.pressSequentially('/proof'); await page.getByRole('option', { name: /Proofread/ }).click();
      await expect(panel.locator('.composer-shell .skill-chip')).toBeVisible();
    }
    await composer.fill('Use this table.');
    await panel.getByLabel('Choose attachments').setInputFiles({ name: 'one.csv', mimeType: 'text/csv', buffer: Buffer.from('a,b\n') });
    await expect.poll(() => uploads.length).toBe(1);
    await composer.press('Enter'); await expect(panel.locator('.composer-notice')).toBeVisible();
    return { ...app, notice: panel.locator('.composer-notice') };
  };
  const once = async (app, extra = {}) => {
    await expect.poll(() => app.messages.length).toBe(1);
    await expect(app.composer).toHaveValue(''); await expect(app.notice).toHaveCount(0);
    await app.page.waitForTimeout(300);
    assert.deepEqual(app.sentTo, [T]);
    assert.deepEqual([app.messages[0].text, app.messages[0].attachments, app.messages[0].skill], ['Use this table.', ['file-1'], extra.skill]);
  };
  await Promise.all([
    // The upload ends while the other task is open.
    (async () => {
      const app = await hold([skill]);
      await app.show(OTHER); await expect(app.notice).toHaveCount(0);
      app.uploads[0](true); await expect.poll(() => app.messages.length).toBe(1);
      await app.show(T); await once(app, { skill: 'proofread' });
      await expect(app.panel.locator('.composer-shell .skill-chip')).toHaveCount(0);
      await app.context.close();
    })(),
    // It ends after the author is back, and the message still waits, with its skill.
    (async () => {
      const app = await hold([skill]);
      await app.show(OTHER); await app.show(T); await expect(app.notice).toBeVisible();
      assert.equal(app.messages.length, 0);
      app.uploads[0](true); await once(app, { skill: 'proofread' });
      await app.context.close();
    })(),
    // Called back after the return, or failed while away, it stays a draft.
    (async () => {
      const app = await hold();
      await app.show(OTHER); await app.show(T); await expect(app.notice).toBeVisible();
      await app.composer.focus();
      await showTooltip(app.page);
      await app.page.keyboard.press('Escape'); await expect(app.notice).toHaveCount(0);
      await app.show(OTHER); app.uploads[0](true); await app.page.waitForTimeout(300); await app.show(T);
      await expect(app.composer).toHaveValue('Use this table.');
      assert.equal(app.messages.length, 0);
      await app.context.close();
    })(),
    (async () => {
      const app = await hold();
      await app.show(OTHER); app.uploads[0](false); await app.page.waitForTimeout(300); await app.show(T);
      await expect(app.panel.getByText('Retry or remove the failed attachment to send.')).toBeVisible();
      await expect(app.notice).toHaveCount(0); await expect(app.composer).toHaveValue('Use this table.');
      assert.equal(app.messages.length, 0);
      await app.context.close();
    })(),
  ]);
  console.log('PASS: A held message is sent once when another task is opened during the upload');
}

/** Keys pressed for something else never answer a question. */
async function strayKeys() {
  const app = await open({ items: turn(), status: 'waiting_input', requests: [ask('q1', tone)] }), { page, panel, context, answers } = app;
  const card = panel.locator('.request-card'), chosen = card.locator('[aria-pressed="true"]'), reply = card.getByRole('button', { name: 'Reply to Codex' });
  const press = async () => { for (const key of ['Alt+Digit1', 'Alt+Enter', 'Digit2']) await page.keyboard.press(key); await page.waitForTimeout(100); };
  await expect(card).toBeVisible();
  // Opening Context leaves focus on its trigger outside the popover.
  app.task.context = { tokens: 1000, window: 8000, breakdown: [
    { id: 'cached', tokens: 600 }, { id: 'input', tokens: 300 }, { id: 'output', tokens: 100 }, { id: 'free', tokens: 7000 },
  ] };
  await app.refresh();
  const meter = panel.locator('.context-meter'), popover = panel.getByRole('dialog', { name: 'Context' });
  await meter.click();
  await expect(popover).toBeVisible();
  await expect(meter).toBeFocused();
  await snap(page, 'question-context');
  await page.keyboard.press('Digit2');
  await page.keyboard.press('Alt+Enter');
  await expect(chosen).toHaveCount(0);
  await expect(reply).toBeDisabled();
  assert.equal(answers.length, 0);
  await page.keyboard.press('Escape');
  await expect(popover).toBeHidden();
  // Searching the chat.
  const search = async () => { await panel.locator('.message').last().click(); await page.keyboard.press(`${process.platform === 'darwin' ? 'Meta' : 'Control'}+f`); await expect(panel.locator('.chat-find input')).toBeFocused(); };
  await search();
  await press(); await expect(chosen).toHaveCount(0);
  await page.keyboard.press('Escape');
  // An answer already chosen is not sent from another field either.
  await card.getByRole('button', { name: 'Plain' }).click();
  await page.keyboard.press('Numpad2'); // ArrowDown with NumLock off.
  await expect(chosen).toHaveText(/Plain/);
  await meter.click();
  await expect(popover).toBeVisible();
  await page.keyboard.press('Alt+Digit2');
  await expect(chosen).toHaveText(/Plain/);
  await page.keyboard.press('Alt+Enter');
  await expect(reply).toBeEnabled();
  await page.keyboard.press('Escape');
  await expect(popover).toBeHidden();
  await search();
  await press(); await expect(card.getByRole('button', { name: 'Plain' })).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  // Fields outside the chat, and a dialog over it.
  await page.evaluate(() => { const input = document.createElement('input'); input.id = 'elsewhere'; document.body.append(input); input.focus(); });
  await press();
  await page.evaluate(() => { document.querySelector('#elsewhere').remove(); const dialog = document.createElement('dialog'); dialog.id = 'over'; document.body.append(dialog); dialog.showModal(); dialog.focus(); });
  await press();
  await page.evaluate(() => document.querySelector('#over').remove());
  // A chat that is not shown, or is inert, with nothing focused.
  for (const attribute of ['hidden', 'inert']) {
    // The layout effect owns the host's hidden attribute. Keep this
    // boundary on the chat itself through an actual workspace refresh.
    await panel.evaluate((panel, attribute) => {
      document.activeElement?.blur();
      if (attribute === 'hidden') panel.style.visibility = 'hidden';
      else panel.inert = true;
    }, attribute);
    app.task.title = `Refresh while ${attribute}`;
    await app.refresh();
    await expect(page.getByRole('heading', { name: app.task.title, level: 1 })).toBeVisible();
    if (attribute === 'hidden') await expect(panel).toBeHidden();
    else await expect(panel).toHaveJSProperty('inert', true);
    assert.equal(await page.evaluate(() => document.activeElement === document.body), true);
    await press();
    assert.deepEqual(answers, []);
    await panel.evaluate(panel => { panel.style.removeProperty('visibility'); panel.inert = false; });
  }
  await expect(card.getByRole('button', { name: 'Plain' })).toHaveAttribute('aria-pressed', 'true');
  assert.equal(answers.length, 0);
  // A passive PDF hint leaves the composer's shortcuts available.
  await app.composer.focus();
  await hoverMagicPen(app);
  await page.keyboard.press('Alt+Digit2');
  await expect(chosen).toHaveText(/Formal/);
  await app.composer.hover();
  await showTooltip(page);
  await page.keyboard.press('Alt+Digit1');
  await expect(chosen).toHaveText(/Plain/);
  // Shown again, the same keys answer.
  await page.evaluate(() => document.activeElement?.blur());
  await page.keyboard.press('Digit2'); await expect(card.getByRole('button', { name: 'Formal' })).toHaveAttribute('aria-pressed', 'true');
  await expect(reply).toBeEnabled(); await page.keyboard.press('Alt+Enter');
  await expect.poll(() => answers.length).toBe(1);
  assert.deepEqual(answers[0].answers, { tone: 'Formal' });
  await context.close();
  console.log('PASS: Keys meant for a search, another field, a dialog or a hidden chat never answer a question');
}

/** A slow send that completes while the next message is typed keeps questions waiting. */
async function slowSend() {
  const app = await open({ items: turn() }), { page, panel, context, composer, messages } = app;
  const card = panel.locator('.request-card');
  let complete; app.delayed = new Promise(resolve => { complete = resolve; });
  await composer.fill('First message'); await composer.press('Enter');
  await expect.poll(() => messages.length).toBe(1);
  await composer.fill('');
  await composer.pressSequentially('The next one'); const typed = Date.now();
  // Snapshot the automatic refresh at request time, even if its response is slow.
  await page.route('**/api/state*', async route => {
    const json = structuredClone(app.snapshot);
    await new Promise(resolve => setTimeout(resolve, 150));
    await route.fulfill({ json });
  }, { times: 1 });
  // The last key comes before the send completes, so only that key holds the question back.
  app.snapshot.requests = [ask('q1', tone)]; app.task.status = 'waiting_input'; app.task.updatedAt = 6;
  complete(); await expect(page.getByRole('button', { name: 'Send instructions' })).toBeEnabled();
  await expect(panel.locator('.composer-notice')).toContainText('Codex has a question for you');
  await expect(card).toBeVisible({ timeout: 4000 });
  assert.ok(Date.now() - typed >= 1400, `the question came ${Date.now() - typed}ms after a key`);
  await expect(composer).toHaveValue('The next one');
  await context.close();
  console.log('PASS: A send that completes late does not let a question in mid-sentence');
}

async function permissionOptions() {
  const labels = ['Introduction', '[Skip](model)', 'Skip'];
  const question = { id: 'choice', question: 'Which section?', isOther: false, literalOptions: true, options: labels.map(label => ({ label })) };
  const { page, panel, context, answers } = await open({ status: 'waiting_input', requests: [ask('permission', question)] });
  const card = panel.locator('.request-card');
  await expect(card.locator('.answer-label')).toHaveText(labels);
  await snap(page, 'permission-options');
  await card.getByRole('button', { name: 'Skip', exact: true }).click();
  await card.getByRole('button', { name: 'Reply to Codex' }).click();
  await expect.poll(() => answers.length).toBe(1);
  assert.deepEqual(answers[0].answers, { choice: 'Skip' });
  await context.close();
  console.log('PASS: Permission options display their literal labels and submit the selected choice');
}

async function duplicateOptions() {
  const options = [{ label: 'Model', description: 'First' }, { label: 'Model', description: 'Second' }, { label: 'Proofs' }];
  const requests = [ask('duplicate-options', { ...parts, options }, { ...tone, options })];
  const { page, panel, context, answers } = await open({ status: 'waiting_input', requests });
  const card = panel.locator('.request-card');
  await expect(card.getByRole('checkbox')).toHaveCount(2);
  await card.getByRole('checkbox', { name: 'Model First' }).click();
  await expect(card.locator('input:checked')).toHaveCount(1);
  await snap(page, 'duplicate-options');
  await card.getByRole('button', { name: 'Continue' }).click();
  await page.keyboard.press('2');
  await expect(card.getByRole('button', { name: 'Proofs' })).toBeFocused();
  await expect(card.locator('[aria-pressed="true"] .answer-label')).toHaveText(['Proofs']);
  await card.getByRole('button', { name: 'Reply to Codex' }).click();
  await expect.poll(() => answers.length).toBe(1);
  assert.deepEqual(answers[0].answers, { parts: ['Model'], tone: 'Proofs' });
  await context.close();
  console.log('PASS: Repeated labels have one control, keyboard shortcut and submitted value');
}

async function questionFocus() {
  const choice = { id: 'choice', question: 'Which version?', options: [{ label: 'Alpha' }, { label: 'Beta' }] };
  const duplicate = ask('invalid', { id: 'value', question: 'Key?', isSecret: true }, { id: 'value', question: 'Name?' });
  const { page, panel, context, answers } = await open({ status: 'waiting_input', requests: [duplicate, ask('q1', choice, tone)] });
  const card = panel.locator('.request-card'), beta = card.getByRole('button', { name: 'Beta' });
  await expect(card.locator('.request-waiting')).toHaveCount(0);
  await beta.click();
  await expect(card.locator('.question-steps')).toContainText('2/2');
  await card.getByRole('button', { name: 'Previous question' }).click();
  await expect(beta).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(card.locator('.question-steps')).toContainText('2/2');
  await expect(card.getByRole('button', { name: 'Plain' })).toBeFocused();
  await page.keyboard.press('2');
  await expect(card.getByRole('button', { name: 'Formal' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(() => answers.length).toBe(1);
  assert.deepEqual(answers[0].answers, { choice: 'Beta', tone: 'Formal' });
  await context.close();

  const options = ['Alpha', 'Beta', 'Delta', 'Epsilon'].map(label => ({
    label, description: 'Compare the proof and the supporting assumptions in this version. '.repeat(5),
  }));
  const custom = await open({ items: long, status: 'waiting_input', requests: [ask('q2', { ...choice, options }, tone)] });
  const form = custom.panel.locator('.request-card'), own = form.locator('.question-own');
  const key = form.locator('.answer-key').first();
  await expect(key).toHaveText('1');
  const keyWidth = (await key.boundingBox()).width;
  await own.fill('Gamma');
  await expect(key).toHaveText(`${alt}1`);
  await own.press('Enter');
  await expect(form.getByRole('button', { name: 'Plain' })).toBeFocused();
  await expect(form.locator('.answer-key')).toHaveText(['1', '2']);
  await expect(form.getByRole('button', { name: 'Plain' })).toHaveAttribute('aria-keyshortcuts', '1');
  await expect(form.getByRole('button', { name: 'Formal' })).toHaveAttribute('aria-keyshortcuts', '2');
  await snap(custom.page, 'question-after-enter');
  await form.getByRole('button', { name: 'Previous question' }).click();
  await expect(own).toBeFocused();
  await form.getByRole('button', { name: 'Continue' }).click();
  await expect(form.getByRole('button', { name: 'Plain' })).toBeFocused();
  await custom.page.keyboard.press('Alt+Digit2');
  await expect(form.getByRole('button', { name: 'Formal' })).toBeFocused();
  // Read halfway up the chat so resizing the card won't follow the latest message.
  await custom.panel.locator('.messages').evaluate(el => { el.scrollTop = (el.scrollHeight - el.clientHeight) / 2; });
  await expect(custom.panel.getByRole('button', { name: 'Latest messages' })).toBeVisible();
  const outerScroll = () => custom.panel.evaluate(panel =>
    [window.scrollY, panel.scrollTop, panel.querySelector('.thread').scrollTop, panel.querySelector('.messages').scrollTop, panel.querySelector('.composer-wrap').scrollTop]);
  const before = await outerScroll();
  await form.getByRole('button', { name: 'Previous question' }).click();
  await expect(own).toBeFocused();
  await expect(own).toHaveValue('Gamma');
  await expect(form.getByRole('button', { name: 'Alpha' })).toHaveAttribute('aria-keyshortcuts', 'Alt+1');
  await expect(key).toHaveText(`${alt}1`);
  const { rect, bounds, overflow } = await own.evaluate(input => {
    const body = input.closest('.request-body');
    return { rect: input.getBoundingClientRect().toJSON(), bounds: body.getBoundingClientRect().toJSON(), overflow: body.scrollHeight - body.clientHeight };
  });
  assert.ok(overflow > 0, 'the long options must overflow the card');
  assert.ok(rect.bottom <= bounds.bottom && rect.top >= bounds.top, JSON.stringify({ rect, bounds }));
  assert.equal((await key.boundingBox()).width, keyWidth, 'the modifier must not widen the shortcut badge');
  assert.deepEqual(await outerScroll(), before, 'restoring focus scrolls only the question body');
  await snap(custom.page, 'question-custom');
  await custom.page.keyboard.press('Enter');
  await expect.poll(() => custom.answers.length).toBe(1);
  assert.deepEqual(custom.answers[0].answers, { choice: 'Gamma', tone: 'Formal' });
  await custom.context.close();
  console.log('PASS: Digits move focus, Enter confirms the selection and Previous reveals the typed answer');
}

async function questions(theme) {
  const app = await open({ theme, items: turn(), status: 'waiting_input', requests: [ask('q1', scope, parts, tone)] }), { page, panel, context, answers, composer } = app;
  const card = panel.locator('.request-card');
  await expect(card.getByRole('heading', { name: 'Codex needs your input' })).toBeVisible();
  assert.equal(await panel.locator('.thread .request-card').count(), 0);
  await expect(card.locator('.question-text .katex')).toBeVisible();
  await expect(card.locator('.answer-options .katex').first()).toBeVisible();
  await expect(card.getByRole('button', { name: '1. The original' })).toBeVisible();
  await expect(card.locator('.answer-key').first()).toHaveText('1');
  await snap(page, `question-${theme}`);
  // In the composer digits are text; with Alt they answer.
  await composer.focus();
  await expect(card.locator('.answer-key').first()).toHaveText(`${alt}1`);
  await page.keyboard.press('2');
  await expect(composer).toHaveValue('2');
  await expect(card.locator('[aria-pressed="true"]')).toHaveCount(0);
  await page.keyboard.press('Alt+Digit1');
  await expect(card.locator('.question-steps')).toContainText('2/3');
  await expect(composer).toBeFocused(); await expect(composer).toHaveValue('2');
  // Several answers toggle and wait for Continue.
  await panel.locator('.message').last().click();
  await page.evaluate(() => document.activeElement?.blur());
  await page.keyboard.press('3'); await page.keyboard.press('1'); await page.keyboard.press('2'); await page.keyboard.press('2');
  await expect(card.getByRole('checkbox', { name: 'Introduction' })).toBeChecked();
  await expect(card.getByRole('checkbox', { name: 'Model' })).not.toBeChecked();
  await expect(card.locator('.question-steps')).toContainText('2/3');
  await snap(page, `question-multi-${theme}`);
  await card.getByRole('button', { name: 'Continue' }).click();
  await expect(card.locator('.question-steps')).toContainText('3/3');
  await expect(card.getByRole('button', { name: 'Plain' })).toBeFocused();
  const reply = card.getByRole('button', { name: 'Reply to Codex' });
  await expect(reply).toBeDisabled();
  await page.keyboard.press('2');
  await page.waitForTimeout(300);
  assert.equal(answers.length, 0, 'the last answer waits for Reply');
  await card.getByRole('button', { name: 'Previous question' }).click();
  await expect(card.getByRole('checkbox', { name: 'Proofs' })).toBeChecked();
  await reply.click();
  await expect.poll(() => answers.length).toBe(1);
  assert.deepEqual(answers[0].answers, { scope: 'The $1/L$ bound', parts: ['Introduction', 'Proofs'], tone: 'Formal' });
  await expect(card).toHaveCount(0);
  await expect(composer).toBeFocused();
  // The answers stay in the conversation, outside the folded steps.
  app.items = [...turn().slice(0, 6), at(`${T}:one:answer`, 'answer', scope.question, 61_000, { meta: { answered: [{ question: scope.question, answers: ['The $1/L$ bound'] }, { question: parts.question, answers: ['Introduction', 'Proofs'] }] } }), ...turn().slice(6)];
  app.task.status = 'idle'; app.task.updatedAt = 5; await app.refresh();
  const record = panel.locator('.answered-questions');
  await expect(record).toBeVisible(); await expect(record.locator('.katex')).toHaveCount(2);
  await expect(record.locator('dd').last()).toHaveText('Introduction, Proofs');
  await snap(page, `answered-${theme}`);
  // A question that arrives mid-sentence waits, and never takes the focus.
  await composer.fill(''); await composer.pressSequentially('Still typing');
  app.snapshot.requests = [ask('q2', tone), ask('q3', scope)]; app.task.status = 'waiting_input'; app.task.updatedAt = 6;
  await app.refresh();
  await expect(panel.locator('.composer-notice')).toContainText('Codex has a question for you');
  await expect(card).toHaveCount(0);
  await snap(page, `typing-${theme}`);
  await expect(card).toBeVisible({ timeout: 4000 });
  await expect(composer).toBeFocused();
  await expect(card.locator('.request-waiting')).toHaveText('1 more waiting');
  await expect(panel.locator('.composer-notice')).toHaveCount(0);
  await context.close();
  console.log(`PASS: Questions dock above the composer and take keys, steps and several answers (${theme})`);
}

async function copyQuestion() {
  const copies = [];
  for (const mobile of [false, true]) {
    const { page, panel, context } = await open({ status: 'waiting_input', requests: [ask('q', { ...scope, multiSelect: mobile })],
      ...(mobile ? { mobile, viewport: { width: 390, height: 844 }, theme: 'dark' } : {}) });
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
    const body = panel.locator('.request-body.question');
    await expect(body.locator('.katex')).toHaveCount(3);
    await expect(body.locator('.answer-key').first()).toBeVisible({ visible: !mobile });
    await body.evaluate(element => document.getSelection().selectAllChildren(element));
    await page.keyboard.press('ControlOrMeta+c');
    copies.push(await page.evaluate(() => navigator.clipboard.readText()));
    await context.close();
  }
  const expected = [scope.question, '', ...scope.options.flatMap(option => [option.label, option.description].filter(Boolean))].join('\n');
  assert.deepEqual(copies, [expected, expected]);
  console.log('PASS: Whole question copies separate prompts, labels and descriptions without shortcut keys on desktop and mobile');
}

async function copyOption(plain = false) {
  const { label, description } = scope.options[0], expected = plain ? '1. The original\nNeither' : [label, description].join('\n');
  for (const multiSelect of [false, true]) for (const mobile of [false, true]) {
    const { page, panel, context } = await open({ status: 'waiting_input', requests: [ask('q', { ...scope, multiSelect }, tone)],
      ...(mobile ? { mobile, viewport: { width: 390, height: 844 }, theme: 'dark' } : {}) });
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
    const options = panel.locator('.answer-option .answer-text');
    await expect(options.first().locator('.katex')).toHaveCount(2);
    await expect(panel.locator('.answer-key').first()).toHaveCSS('user-select', 'none');
    await (plain ? options.last() : options.first()).click({ trial: true }); // Wait for the mobile panel.
    // Drag within one option (cloneContents omits .answer-text), or between
    // the two plain labels, crossing the second shortcut without any math.
    const [start, end] = await options.evaluateAll(async (elements, plain) => {
      await document.fonts.ready;
      const range = document.createRange();
      if (plain) {
        range.setStartBefore(elements[1].firstElementChild);
        range.setEndAfter(elements[2].firstElementChild);
      } else range.selectNodeContents(elements[0]);
      const rects = range.getClientRects(), first = rects[0], last = rects[rects.length - 1];
      return [[first.left + 1, first.top + first.height / 2], [last.right - 0.5, last.top + last.height / 2]];
    }, plain);
    await page.evaluate(() => navigator.clipboard.writeText(''));
    await page.mouse.move(...start);
    await page.mouse.down();
    await page.mouse.move(...end, { steps: 8 });
    await page.mouse.up();
    if (!plain) assert.ok(await options.first().evaluate(element => {
      const selection = document.getSelection();
      return !selection.isCollapsed && selection.getRangeAt(0).commonAncestorContainer === element;
    }), 'drag should select only the label and description');
    await snap(page, `copy-${multiSelect ? 'multi' : 'single'}-${plain ? 'plain-options' : 'option'}-${mobile ? 'mobile' : 'desktop'}`);
    await page.keyboard.press('ControlOrMeta+c');
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), expected);
    await expect(panel.locator('.question-steps')).toContainText('1/2');
    await expect(panel.locator('.answer-option.selected')).toHaveCount(0);
    // A subsequent click on the selected text still answers normally.
    const index = plain ? 1 : 0;
    await options.nth(index).locator('.answer-label').click();
    if (multiSelect) {
      await expect(panel.getByRole('checkbox').nth(index)).toBeChecked();
      await panel.getByRole('button', { name: 'Continue' }).click();
    }
    await expect(panel.locator('.question-steps')).toContainText('2/2');
    const next = panel.getByRole('button', { name: 'Plain', exact: true });
    await next.press(plain ? 'Enter' : 'Space');
    await expect(next).toHaveAttribute('aria-pressed', 'true');
    await context.close();
  }
  console.log(plain ? 'PASS: Dragging across plain options preserves numbered labels and omits shortcuts on desktop and mobile'
    : 'PASS: Dragging across one option copies its label and description on separate lines on desktop and mobile');
}

async function copyAnswers() {
  const answered = [
    { question: parts.question, answers: ['Introduction', 'Proofs'] },
    { question: 'Which inequalities?', answers: ['$a < b$', '$c < d$'] },
  ];
  const { page, panel, context } = await open({ items: [at('answers', 'answer', parts.question, 1, { meta: { answered } })] });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  const rows = panel.locator('.answered-questions dd');
  await expect(rows.locator('.katex')).toHaveCount(2);
  const copied = [];
  for (const row of await rows.all()) {
    await row.evaluate(element => document.getSelection().selectAllChildren(element));
    await page.keyboard.press('ControlOrMeta+c');
    copied.push(await page.evaluate(() => navigator.clipboard.readText()));
  }
  assert.deepEqual(copied, ['Introduction, Proofs', '$a < b$, $c < d$']);
  await context.close();
  console.log('PASS: Copying multiple answers keeps the separators between text and formulas');
}

async function mobile(theme) {
  const app = await open({ theme, viewport: { width: 390, height: 844 }, mobile: true, items: turn(), status: 'waiting_input', requests: [ask('q1', scope, parts)] }), { page, panel, context } = app;
  const card = panel.locator('.request-card');
  await expect(card).toBeVisible();
  await expect(card.locator('.answer-key').first()).toBeHidden();
  for (const target of await card.locator('.answer-option, .button, .question-steps button, .question-own').all()) assert.ok((await target.boundingBox()).height >= 43.5, await target.innerText());
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no sideways scrolling');
  assert.ok((await app.composer.boundingBox()).y + 40 < 844);
  await snap(page, `mobile-question-${theme}`);
  app.snapshot.requests = []; app.task.status = 'idle'; app.task.updatedAt = 9; await app.refresh();
  await expect(card).toHaveCount(0);
  await snap(page, `mobile-folded-${theme}`);
  await context.close();
  console.log(`PASS: The question card fits a phone (${theme})`);
}

try {
  // Each part has a page of its own; name some on the command line to run only those.
  const parts = { formulas, adjacentFormulas, structuredFormulas, multilineFormulas, horizontalTouch, copyQuestion, copyOption, copyPlainOptions: () => copyOption(true), copyAnswers, folding, openFailures, dispatch, raceFailure, answeredFailure, shortPanels, scrolling, heldSend, heldDispatch, heldSearch: () => heldEscape(false), heldReview: () => heldEscape(true), heldBackgroundSearch, heldCollapsed, heldSwitch, strayKeys, questionFocus, permissionOptions, duplicateOptions, slowSend, questions: () => Promise.all([questions('light'), questions('dark')]), mobile: () => Promise.all([mobile('light'), mobile('dark')]) }, named = process.argv.slice(2);
  // Some scenarios already open several workspaces. Starting all of them
  // together can starve the upload and keyboard timers on shared runners.
  for (const name of named.length ? named : Object.keys(parts)) await parts[name]();
  assert.deepEqual(errors, []);
} finally {
  await browser.close(); await server.close();
}
