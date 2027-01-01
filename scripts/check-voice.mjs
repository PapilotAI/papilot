import { readyRequirements } from './required-tools-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';
import { dragPdfText } from './pdf-selection-fixture.mjs';

// Exercise actual Chromium audio capture + AudioWorklet with a synthetic device.
// The endpoint is deterministic and never starts an agent or downloads a model.
const server = Fastify();
await server.register(staticFiles, { root: path.resolve('dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const origin = 'http://127.0.0.1:' + server.server.address().port;
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1400, height: 900 } });
const page = await context.newPage();
const errors = [], sent = [], created = [];
page.on('pageerror', e => errors.push(e.message));
const task = { id: 'proof', projectId: 'paper', agent: 'codex', name: 'Proof', title: 'Clarify Theorem 1', instructions: 'Review', status: 'idle', deferred: true, createdAt: 1, updatedAt: 1, feedbackCursor: 0 };
const runtime = { connected: true, authenticated: true, models: [{ id: 'gpt-5.4', name: 'GPT-5.4', isDefault: true, efforts: ['low'] }] };
const snapshot = { version: 'test', csrf: 'fixture', projects: [{ id: 'paper', name: 'Paper', path: '/tmp/paper' }], tasks: [task], requests: [], runtime, runtimes: { codex: runtime } };
const git = { branch: 'main', files: [] };
const annotations = [{ id: 'n1', projectId: 'paper', key: 'pdf', page: 0, rect: [.15,.1,.25,.2], rects: [[.15,.1,.25,.2]], quote: 'Proof', comment: 'Revise the proof.', source: null, createdAt: 1 }];
const words = JSON.parse(fs.readFileSync('tests/fixtures/outline-words.json', 'utf8'));
let fail = false, delay, recognized = 0, interrupt = false, replay = false;
let local = true, downloading = 0, cpuRetry = 0;
const operations = [], cleanups = [];
const model = { id: 'handy-computer/whisper-small-gguf', name: 'Whisper Small', size: 269751136, license: 'apache-2.0', languages: ['en','zh'], installed: false, supportsLanguageDetection: true, supportsTranslation: true };
await page.route('**/api/**', async route => {
  const req = route.request(), url = new URL(req.url()).pathname, json = value => route.fulfill({ json: value });
  if (url === '/api/voice') {
    if (downloading && --downloading === 0) model.installed = true;
    return json({ supported: true, tier: 'cpu', local, configured: [], models: [model],
      download: downloading ? { id: model.id, total: model.size, bytes: 1024 } : undefined });
  }
  if (url === '/api/voice/manage') {
    const { action } = req.postDataJSON();
    operations.push(action);
    if (action === 'download') downloading = 3;
    if (action === 'cancel') downloading = 0;
    return json({});
  }
  if (url === '/api/voice/cleanup') {
    cleanups.push(req.postDataJSON());
    return json({ text: 'clarify the proof' });
  }
  if (url === '/api/voice/recognize') {
    recognized++;
    assert.equal(req.headers()['x-papilot-token'], 'fixture');
    const body = req.postDataBuffer();
    assert.ok(body.includes('input.pcm'));
    const final = body.includes('"final":true');
    if (cpuRetry && final) {
      if (cpuRetry++ === 1) return json({ failure: 'transcription', retryCpu: true });
      assert.ok(body.includes('"part":0') && body.includes('"acceleration":"cpu"'));
      cpuRetry = 0;
    }
    if (interrupt && !final) {
      interrupt = false;
      return route.abort('failed');
    }
    if (replay && final) {
      assert.ok(body.includes('"part":0'), 'an interrupted stream must send the whole recording');
      replay = false;
    }
    if (delay && final) await delay;
    return json(fail ? { failure: 'transcription' } : { text: final ? 'clarify the proof' : 'clarify' });
  }
  if (url === '/api/updates') return json({ currentVersion: 'test', phase: 'idle', canUpdate: true });
  if (url === '/api/runtime/requirements') return json(readyRequirements);
  if (url === '/api/state') return json(snapshot);
  if (url === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
  if (url.endsWith('/files')) return json({ document: null, files: [] });
  if (url.endsWith('/skills')) return json({ skills: [] });
  if (url.endsWith('/items')) return json({ items: [] });
  if (url.endsWith('/git')) return json(git);
  if (url.endsWith('/manuscript')) return json({ git, build: { status: 'ready', key: 'pdf', pages: [[612,792],[612,792]] }, annotations });
  if (url.endsWith('/manuscript/completions')) return json({ labels: [{ label: 'fig:results', file: 'main.tex', line: 5 }], bibliography: [] });
  if (url.endsWith('/manuscript.pdf')) return route.fulfill({ contentType: 'application/pdf', body: fs.readFileSync('tests/fixtures/outline.pdf') });
  if (url.endsWith('/manuscript/words')) return json(words[Number(new URL(req.url()).searchParams.get('page'))]);
  if (url.endsWith('/annotations')) { created.push(req.postDataJSON()); return json({ id: 'note', ...created.at(-1) }); }
  if (url.endsWith('/note-results')) return json({ notes: [] });
  if (url.endsWith('/messages') || url === '/api/tasks') { sent.push(req.postDataJSON()); return json({ ok: true }); }
  return json({});
});
await page.addInitScript(() => {
  localStorage.setItem('papilot:language', 'en');
  localStorage.setItem('papilot:setup-seen', '1');
  window.tracks = [];
  const get = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async constraints => {
    const stream = await get(constraints);
    window.tracks.push(...stream.getTracks());
    return stream;
  };
});
fs.mkdirSync('test-results', { recursive: true });
const shot = name => page.screenshot({ animations: 'disabled', path: 'test-results/voice-' + name + '.png' });
const finished = () => expect.poll(() => page.evaluate(() => window.tracks.every(track => track.readyState === 'ended'))).toBe(true);
const button = (root, name) => root.getByRole('button', { name, exact: true });
async function start(root) {
  await button(root, 'Start dictation').click();
  await expect(button(root, 'Stop dictation')).toBeVisible();
  await expect.poll(() => root.locator('.voice-wave i').evaluateAll(bars => bars.some(bar => Number(bar.style.getPropertyValue('--level')) > 0))).toBe(true);
}
try {
  await page.goto(origin);
  await page.locator('.manuscript-link').click();
  if (!await page.getByRole('complementary', { name: 'PDF note library' }).isVisible()) await page.getByRole('button', { name: /^My notes(?: · .+)?$/ }).click();
  const inline = page.locator('.notes-panel [data-note="n1"]');
  await inline.locator('.pdf-note-text').click();
  await button(inline, 'Start dictation').click();
  assert.equal(operations.length, 0);
  await button(inline, 'Download model').click();
  await expect(inline.locator('.voice-preview')).toContainText('Whisper Small');
  await expect(inline.locator('textarea')).toHaveValue('Revise the proof.');
  await button(inline, 'Cancel dictation').click();
  await expect.poll(() => operations).toEqual(['download', 'cancel']);

  await page.locator('[data-task="proof"] .task-link').click();
  const form = page.locator('#conversation-panel form.composer'), field = form.locator('> textarea');
  await button(form, 'Start dictation').click();
  await expect(form.getByLabel('Model', { exact: true })).toContainText('Whisper Small · 258 MiB');
  await shot('setup');
  await button(form, 'Download model').click();
  await expect(form.getByText('Model ready. Press the microphone to record.')).toBeVisible();
  assert.equal(recognized, 0);
  await button(form, 'Voice input').click();
  const settings = page.locator('.voice-settings');
  const enabled = settings.getByRole('switch', { name: 'Voice input', exact: true });
  const fillers = settings.getByRole('switch', { name: 'Remove filler words' });
  await expect(settings).toBeVisible();
  await expect(fillers).toBeChecked();
  await expect(settings.getByRole('switch', { name: 'Clean up transcripts' })).not.toBeChecked();
  await expect(settings.getByText('Advanced', { exact: true })).toHaveCount(0);
  await expect(button(settings, 'Dictation shortcut')).toBeVisible();
  await expect(button(settings, 'Test microphone')).toBeVisible();
  await expect(settings.getByLabel('Hardware')).toBeVisible();
  await expect(settings.getByLabel('Unload when idle')).toBeVisible();
  assert.equal(await page.evaluate(() => window.tracks.length), 0);
  await shot('settings');
  await settings.getByLabel('Hardware').scrollIntoViewIfNeeded();
  await shot('settings-local');
  await button(settings, 'Compare models').click();
  await settings.getByLabel('Filter by language').selectOption('zh');
  await expect(settings.locator('.voice-models button')).toHaveCount(1);
  await shot('models');
  await button(settings, 'Compare models').click();
  await button(settings, 'Dictation shortcut').click();
  await page.keyboard.press('Control+Shift+y');
  await button(settings, 'Reset').click();
  await settings.getByRole('switch', { name: 'Clean up transcripts' }).check();
  await settings.getByLabel('Correction cue').fill('scratch that');
  await button(settings, 'Test model').click();
  await expect(button(settings, 'Stop')).toBeVisible();
  await enabled.uncheck();
  await finished();
  await expect(button(settings, 'Test microphone')).toHaveCount(0);
  await enabled.check();
  await button(settings, 'Test microphone').click();
  await expect(button(settings, 'Stop')).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  await finished();
  await expect(button(settings, 'Test microphone')).toBeVisible();
  const mics = settings.locator('.voice-devices li');
  await expect(mics.nth(1)).toBeVisible();
  await button(mics.nth(1), 'Move up').click();
  await expect(mics.nth(1)).toContainText('System default');
  await page.keyboard.press('Escape');
  await field.fill('Please now.');
  await field.evaluate(el => el.setSelectionRange(7, 7));
  await start(form);
  await expect(form.locator('.voice-preview')).toHaveText('clarify');
  await shot('recording');
  await button(form, 'Stop dictation').click();
  await expect(field).toHaveValue('Please clarify the proof now.');
  assert.ok(operations.includes('prewarm'));
  assert.equal(cleanups.length, 1);
  assert.equal(cleanups[0].cue, 'scratch that');
  assert.deepEqual(cleanups[0].draft, { text: 'Please now.', selection: { start: 7, end: 7 } });
  await finished();
  assert.equal(sent.length, 0);
  await field.press('Control+Shift+d');
  await expect(button(form, 'Stop dictation')).toBeVisible();
  await page.keyboard.press('Escape');
  await finished();
  await expect(field).toHaveValue('Please clarify the proof now.');
  await field.fill('See ');
  await start(form);
  await field.pressSequentially('@fig');
  await expect(form.getByRole('option').first()).toBeVisible();
  await field.press('Enter');
  await expect(field).toHaveValue('See @fig:results ');
  await expect(button(form, 'Stop dictation')).toBeVisible();
  assert.equal(sent.length, 0);
  await page.keyboard.press('Escape');
  await finished();
  await field.fill('');
  const other = await page.context().newPage();
  await other.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<title>Preferences</title>' }));
  await other.goto(origin);
  await page.bringToFront();
  await start(form);
  const previousCleanups = cleanups.length;
  await other.evaluate(() => {
    const key = Object.keys(localStorage).find(name => name.startsWith('papilot:voice:') && !name.includes(':project:'));
    const prefs = JSON.parse(localStorage.getItem(key));
    localStorage.setItem(key, JSON.stringify({ ...prefs, cleanup: false, grant: 'revoked' }));
    localStorage.setItem(key, JSON.stringify({ ...prefs, grant: 'renewed' }));
  });
  await finished();
  await expect(button(form, 'Start dictation')).toBeVisible();
  await expect(field).toHaveValue('');
  assert.equal(cleanups.length, previousCleanups);
  await other.close();
  cpuRetry = 1;
  await start(form);
  await button(form, 'Stop dictation').click();
  await expect(field).toHaveValue('clarify the proof');
  assert.equal(cpuRetry, 0);
  await field.fill('');
  interrupt = replay = true;
  await start(form);
  await expect.poll(() => interrupt).toBe(false);
  await button(form, 'Stop dictation').click();
  await expect(field).toHaveValue('clarify the proof');
  assert.equal(replay, false);
  await field.fill('请');
  await start(form);
  await field.dispatchEvent('compositionstart');
  const response = page.waitForResponse(res => res.url().endsWith('/voice/recognize') && res.request().postDataBuffer().includes('"final":true'));
  await button(form, 'Transcribe and send').click();
  await (await response).finished();
  await expect(form.getByText('Cleaning up…')).toBeVisible();
  await field.fill('请修改');
  await field.dispatchEvent('compositionend');
  await expect(field).toHaveValue('请修改clarify the proof');
  assert.equal(sent.length, 0);
  await field.fill('Keep this.');
  fail = true;
  await start(form);
  await button(form, 'Stop dictation').click();
  await expect(button(form, 'Retry')).toBeVisible();
  await shot('retry');
  fail = false;
  await button(form, 'Retry').click();
  await expect(field).toHaveValue('Keep this. clarify the proof');
  let release;
  delay = new Promise(resolve => { release = resolve; });
  await start(form);
  await button(form, 'Transcribe and send').click();
  await expect(form.getByText('Transcribing…')).toBeVisible();
  await field.fill('Changed');
  release();
  await expect(field).toHaveValue('Changed clarify the proof');
  assert.equal(sent.length, 0);
  await field.fill('');
  delay = new Promise(resolve => { release = resolve; });
  await start(form);
  await button(form, 'Transcribe and send').click();
  await expect(form.getByText('Transcribing…')).toBeVisible();
  await field.evaluate(el => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', 'private long paste\n'.repeat(40));
    el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }));
  });
  await expect(form.locator('[data-pasted-chip]')).toBeVisible();
  release();
  await expect(field).toHaveValue('clarify the proof');
  assert.equal(sent.length, 0);
  await form.locator('[data-pasted-remove]').click();
  await field.fill('');
  await start(form);
  await button(form, 'Transcribe and send').click();
  await expect.poll(() => sent.length).toBe(1);
  assert.equal(sent[0].text, 'clarify the proof');
  Object.assign(task, { status: 'running', threadId: 'thread', turnId: 'turn' });
  await page.reload();
  await page.locator('[data-task="proof"] .task-link').click();
  await start(form);
  await field.press('ControlOrMeta+Enter');
  await expect.poll(() => sent.length).toBe(2);
  assert.equal(sent[1].dispatch, 'steer');
  await page.locator('.manuscript-link').click();
  await page.getByRole('tab', { name: 'New task', exact: true }).click();
  const fresh = page.locator('.new-task-panel form.composer');
  await start(fresh);
  await button(fresh, 'Stop dictation').click();
  await expect(fresh.locator('> textarea')).toHaveValue('clarify the proof');
  local = false;
  await page.evaluate(() => {
    for (const key of Object.keys(localStorage)) if (key.startsWith('papilot:voice:')) localStorage.removeItem(key);
  });
  await page.reload();
  await page.locator('.manuscript-link').click();
  const text = page.locator('.page[data-page-number="1"] .textLayer span').filter({ hasText: /\S/ }).first();
  await text.waitFor();
  await page.getByRole('toolbar', { name: 'Marking tools' }).getByRole('button', { name: 'Note', exact: true }).click();
  await dragPdfText(page, text);
  const card = page.getByRole('dialog', { name: /^PDF note/ });
  const downloads = operations.filter(action => action === 'download').length;
  await button(card, 'Start dictation').click();
  await expect(page.locator('.voice-settings')).toBeVisible();
  assert.equal(operations.filter(action => action === 'download').length, downloads);
  await button(page, 'Use for dictation').click();
  await page.keyboard.press('Escape');
  await expect(card.getByRole('textbox')).toBeVisible();
  assert.equal(created.length, 0);
  await start(card);
  await shot('pdf');
  await page.keyboard.press('Escape');
  await finished();
  await expect(card.getByRole('textbox')).toBeVisible();
  await start(card);
  await button(card, 'Stop dictation').click();
  await expect(card.getByRole('textbox')).toHaveValue('clarify the proof');
  assert.equal(created.length, 0);
  await page.keyboard.press('Escape');
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'New task', exact: true }).click();
  await start(fresh);
  await shot('mobile-dark');
  await page.getByRole('button', { name: 'PDF', exact: true }).click();
  const indicator = page.locator('.voice-global');
  await expect(indicator).toContainText('New task');
  await shot('global');
  await button(indicator, 'Stop dictation').click();
  await finished();
  await expect(indicator).toHaveCount(0);
  await page.getByRole('button', { name: 'New task', exact: true }).click();
  await expect(fresh.locator('> textarea')).toHaveValue('clarify the proof clarify the proof');
  assert.equal(sent.length, 2);
  await fresh.locator('> textarea').fill('');
  await page.keyboard.down('Control');
  await page.keyboard.down('Shift');
  await page.keyboard.down('d');
  await expect(button(fresh, 'Stop dictation')).toBeVisible();
  await expect.poll(() => fresh.locator('.voice-wave i').evaluateAll(bars => bars.some(bar => Number(bar.style.getPropertyValue('--level')) > 0))).toBe(true);
  await page.getByRole('button', { name: 'PDF', exact: true }).click();
  await page.keyboard.up('d');
  await page.keyboard.up('Shift');
  await page.keyboard.up('Control');
  await finished();
  await expect(indicator).toHaveCount(0);
  await page.getByRole('button', { name: 'New task', exact: true }).click();
  await expect(fresh.locator('> textarea')).toHaveValue('clarify the proof');
  const before = recognized;
  await page.evaluate(() => {
    for (const key of Object.keys(localStorage)) if (key.startsWith('papilot:voice:')) localStorage.removeItem(key);
  });
  await page.addInitScript(() => {
    class DeviceSpeech {
      static async available({ processLocally }) {
        if (window.holdPack) await new Promise(resolve => { window.finishPack = resolve; });
        return processLocally ? 'available' : 'unavailable';
      }
      static async install() { return false; }
      get processLocally() { return true; }
      set processLocally(value) { if (!value) throw new Error('audio must stay on the device'); }
      start(track) { if (track.kind !== 'audio') throw new Error('missing microphone'); }
      stop() { this.onresult({ results: [[{ transcript: 'Um, Local speech' }]] }); this.onend(); }
      abort() { this.onend(); }
    }
    window.SpeechRecognition = DeviceSpeech;
  });
  await page.reload();
  await page.getByRole('button', { name: 'New task', exact: true }).click();
  await button(fresh, 'Start dictation').click();
  await settings.getByLabel('Transcribe with').selectOption('device');
  await page.evaluate(() => { window.holdPack = true; });
  await button(settings, 'Use for dictation').click();
  await page.waitForFunction(() => !!window.finishPack);
  const peer = await context.newPage();
  await peer.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<title>Preferences</title>' }));
  await peer.goto(origin);
  await peer.evaluate(() => {
    const key = Object.keys(localStorage).find(k => k.startsWith('papilot:voice:') && !k.includes(':project:'));
    const prefs = JSON.parse(localStorage.getItem(key));
    localStorage.setItem(key, JSON.stringify({ ...prefs, provider: 'openai', configured: false, grant: 'another' }));
  });
  await peer.close();
  await expect(settings.getByLabel('Transcribe with')).toHaveValue('openai');
  await page.evaluate(() => { window.holdPack = false; window.finishPack(); });
  await expect(settings.getByLabel('Transcribe with')).toBeEnabled();
  assert.equal(await page.evaluate(() => {
    const key = Object.keys(localStorage).find(k => k.startsWith('papilot:voice:') && !k.includes(':project:'));
    return JSON.parse(localStorage.getItem(key)).configured;
  }), false);
  await settings.getByLabel('Transcribe with').selectOption('device');
  await button(settings, 'Use for dictation').click();
  await expect(button(settings, 'Use for dictation')).toHaveCount(0);
  await shot('device');
  await page.keyboard.press('Escape');
  await fresh.locator('> textarea').fill('');
  await start(fresh);
  await button(fresh, 'Stop dictation').click();
  await expect(fresh.locator('> textarea')).toHaveValue('Local speech');
  await finished();
  assert.equal(recognized, before);

  // A task that disappears on a workspace refresh must not be recreated by a floating recorder.
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.locator('[data-task="proof"] .task-link').click();
  await field.fill('discard with task');
  await start(form);
  await page.locator('.manuscript-link').click();
  await expect(indicator).toBeVisible();
  snapshot.tasks = [];
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(page.locator('[data-task="proof"]')).toHaveCount(0);
  await finished();
  await expect(indicator).toHaveCount(0);
  assert.equal(await page.evaluate(() => localStorage.getItem('papilot:draft:proof')), null);

  await page.evaluate(() => {
    for (const key of Object.keys(localStorage)) if (key.startsWith('papilot:voice:')) localStorage.removeItem(key);
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.getByRole('button', { name: 'New task', exact: true }).click();
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'userAgent', { value: 'Android', configurable: true });
    window.installs = 0;
    window.SpeechRecognition.available = async () => 'downloadable';
    window.SpeechRecognition.install = async () => { window.installs++; return true; };
  });
  await button(fresh, 'Start dictation').click();
  await expect(settings.getByLabel('Transcribe with')).toHaveValue('device');
  await expect(settings.getByLabel('Hardware')).toHaveCount(0);
  await expect(button(settings, 'Dictation shortcut')).toBeVisible();
  await expect(button(settings, 'Test microphone')).toBeVisible();
  await shot('settings-mobile-dark');
  assert.equal(await page.evaluate(() => window.installs), 0);
  await button(settings, 'Use for dictation').click();
  await expect.poll(() => page.evaluate(() => window.installs)).toBe(1);

  // The desktop bridge returns raw text. Test both the default and a persisted opt-out.
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.reload();
  await page.locator('.settings-link').click();
  await page.evaluate(() => {
    window.papilotDesktop = { platform: 'darwin', appleSpeech: async action =>
      action === 'available' ? 'zh-CN' : action === 'prepare' ? 'ready' : '嗯，请读摘要。' };
  });
  const voicePage = page.locator('[data-settings-page="voice"]');
  await voicePage.click();
  await settings.getByLabel('Transcribe with').selectOption('apple');
  await button(settings, 'Use for dictation').click();
  await expect(fillers).toBeChecked();
  await shot('settings-apple');
  async function testAppleSpeech(expected) {
    await button(settings, 'Test model').click();
    await expect.poll(() => settings.locator('meter').evaluate(meter => meter.value)).toBeGreaterThan(0);
    await button(settings, 'Stop').click();
    await expect(settings.locator('.voice-output')).toHaveText(expected);
    await finished();
  }
  await testAppleSpeech('请读摘要。');
  await fillers.uncheck();
  await page.keyboard.press('Escape');
  await page.locator('.settings-link').click();
  await voicePage.click();
  await expect(fillers).not.toBeChecked();
  await testAppleSpeech('嗯，请读摘要。');
  assert.equal(recognized, before);
  assert.deepEqual(errors, []);
  assert.ok(recognized > 5);
  console.log('Voice capture, drafts, retry, shortcuts, task submission and PDF notes passed.');
} catch (error) {
  await shot('failure');
  console.error(errors);
  throw error;
} finally { await browser.close(); await server.close(); }
