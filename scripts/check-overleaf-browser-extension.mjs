// Run with node --import tsx. Only the disposable fixture responds at the Overleaf origin.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { build } from 'vite';
import { changedRange } from '../extensions/overleaf/source.js';
import { chromium, expect } from './playwright.mjs';
import { extractZip } from '../src/server/imports.ts';
import { readFile, saveSource } from '../src/server/manuscript-source.ts';

const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'papilot-overleaf-extension-'));
const folder = path.resolve('extensions/overleaf');
const project = 'https://www.overleaf.com/project/' + 'a'.repeat(24);
let browser;
try {
  for (const [before, after] of [['😀', '😁'], ['😀', '🨀']]) {
    const { from, to, insert } = changedRange(before, after);
    assert.ok(insert.isWellFormed() && before.slice(from, to).isWellFormed());
    assert.equal(before.slice(0, from) + insert + before.slice(to), after);
  }
  const messages = async locale => JSON.parse(await fs.readFile(path.join(folder, '_locales', locale, 'messages.json'), 'utf8'));
  assert.deepEqual(Object.keys(await messages('en')).sort(), Object.keys(await messages('zh_CN')).sort());
  const zipFolder = path.join(scratch, 'upstream');
  await fs.mkdir(zipFolder);
  await fs.writeFile(path.join(zipFolder, 'paper.tex'), 'A shared paragraph.\n');
  await fs.writeFile(path.join(zipFolder, 'refs.bib'), '% A fixture bibliography\n');
  const zip = execFileSync('zip', ['-q', '-', 'paper.tex', 'refs.bib'], { cwd: zipFolder });
  const bundle = await build({
    configFile: false, logLevel: 'error',
    build: { write: false, lib: { entry: path.resolve('scripts/fixtures/overleaf-browser-editor.mjs'), name: 'fixture', formats: ['iife'] } },
  });
  const js = bundle[0].output.find(file => file.type === 'chunk').code;
  browser = await chromium.launchPersistentContext(path.join(scratch, 'profile'), {
    ...(process.env.PAPILOT_EXTENSION_BROWSER ? { executablePath: process.env.PAPILOT_EXTENSION_BROWSER } : { channel: 'chromium' }),
    headless: true, ignoreDefaultArgs: ['--disable-extensions'],
    args: ['--enable-unsafe-extension-debugging', '--disable-extensions-except=' + folder, '--load-extension=' + folder],
  });
  await browser.route(/^https?:/, route => {
    const url = new URL(route.request().url());
    if (url.origin !== 'https://www.overleaf.com') return route.abort();
    if (url.href === project + '/download/zip') {
      return route.fulfill({ contentType: 'application/zip', headers: { 'Content-Disposition': 'attachment; filename="paper.zip"' }, body: zip });
    }
    if (url.pathname === '/fixture.js') return route.fulfill({ contentType: 'text/javascript', body: js });
    if (url.pathname.startsWith('/project/')) return route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><title>Example paper – Overleaf</title><body><main class="ide-redesign-editor-panel"></main><script src="/fixture.js"></script>' });
    return route.fulfill({ status: 404, body: '' });
  });
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  const extensionId = new URL(worker.url()).host;
  const paper = await browser.newPage();
  await paper.goto(project);
  await paper.waitForFunction(() => window.fixture);
  const toolbar = await browser.browser().newBrowserCDPSession();
  const { targetInfos } = await toolbar.send('Target.getTargets', { filter: [{ type: 'tab' }] });
  const target = targetInfos.find(info => info.url === project);
  assert.ok(target, 'the Overleaf fixture is a browser tab');
  const [ui] = await Promise.all([
    browser.waitForEvent('page'),
    toolbar.send('Extensions.triggerAction', { id: extensionId, targetId: target.targetId }),
  ]);
  const status = ui.getByRole('status');
  await expect(ui.locator('#file')).toHaveText('paper.tex');
  await expect(ui.locator('#project')).toHaveText('Example paper – Overleaf · aaaaaaaa');
  const archive = ui.getByRole('link', { name: 'Download project ZIP' });
  await expect(archive).toHaveAttribute('href', project + '/download/zip');
  const [archiveDownload] = await Promise.all([ui.waitForEvent('download'), archive.click()]);
  const archivePath = path.join(scratch, 'paper.zip');
  await archiveDownload.saveAs(archivePath);
  const localPaper = path.join(scratch, 'local-paper');
  await fs.mkdir(localPaper);
  await extractZip(archivePath, localPaper);
  assert.equal(await fs.readFile(path.join(localPaper, 'refs.bib'), 'utf8'), '% A fixture bibliography\n');
  const saving = ui.waitForEvent('download');
  await ui.getByRole('button', { name: 'Download source' }).click();
  const download = await saving;
  assert.equal(download.suggestedFilename(), 'paper.tex');
  const file = path.join(localPaper, 'paper.tex');
  const singleFile = path.join(scratch, 'download.tex');
  await download.saveAs(singleFile);
  assert.equal(await fs.readFile(singleFile, 'utf8'), await fs.readFile(file, 'utf8'));
  assert.equal(await fs.readFile(file, 'utf8'), 'A shared paragraph.\n');

  // Substitute only the OS file dialog. Each getFile reads the actual exported file from disk.
  await ui.exposeFunction('readLocalFixture', () => fs.readFile(file, 'utf8'));
  await ui.evaluate(() => {
    window.showOpenFilePicker = async () => [{ getFile: async () => new File([await window.readLocalFixture()], 'paper.tex') }];
  });
  const pair = ui.getByRole('button', { name: 'Choose matching local file' });
  const review = ui.getByRole('button', { name: 'Review local changes' });
  const apply = ui.getByRole('button', { name: 'Apply to Overleaf' });
  await pair.click();
  await expect(status).toContainText('Paired.');
  const edited = 'A revised paragraph from Papilot.\n';
  const original = await readFile(localPaper, 'paper.tex');
  await saveSource('fixture', localPaper, { id: randomUUID(), file: 'paper.tex', revision: original.revision, text: edited });
  await review.click();
  await expect(apply).toBeVisible();
  assert.equal(await paper.evaluate(() => window.fixture.text()), original.text);
  await fs.mkdir('test-results', { recursive: true });
  await ui.locator('main').screenshot({ path: 'test-results/overleaf-browser-extension.png' });
  await ui.setViewportSize({ width: 360, height: 740 });
  await ui.emulateMedia({ colorScheme: 'dark' });
  await expect(apply).toBeInViewport();
  assert.ok(await ui.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await ui.locator('main').screenshot({ path: 'test-results/overleaf-browser-extension-narrow.png' });
  await apply.click();
  await expect(status).toContainText('Applied to the Overleaf editor');
  assert.equal(await paper.evaluate(() => window.fixture.text()), edited);

  await fs.writeFile(file, 'Local draft.\n');
  await review.click();
  await expect(apply).toBeVisible();
  await fs.writeFile(file, 'New local draft.\n');
  await apply.click();
  await expect(status).toContainText('local file changed');
  await review.click();
  await expect(apply).toBeVisible();
  await paper.evaluate(() => window.fixture.collaborator('A collaborator edited this.\n'));
  await apply.click();
  await expect(status).toContainText('Both copies are intact');
  assert.equal(await fs.readFile(file, 'utf8'), 'New local draft.\n');
  await pair.click();
  await expect(status).toContainText('two copies differ');

  await expect(review).toBeHidden();
  await paper.evaluate(text => window.fixture.collaborator(text), edited);
  await fs.writeFile(file, edited);
  await pair.click();
  await expect(status).toContainText('Paired.');
  await fs.writeFile(file, 'New local draft.\n');
  await review.click();
  await expect(apply).toBeVisible();
  await paper.evaluate(() => window.fixture.doc('different-doc-with-the-same-name'));
  await apply.click();
  await expect(status).toContainText('Both copies are intact');
  await paper.evaluate(() => { window.fixture.doc('source-1'); window.fixture.readOnly(true); });
  await review.click();
  await apply.click();
  await expect(status).toContainText('read-only');
  assert.equal(await paper.evaluate(() => window.fixture.text()), edited);
  await paper.evaluate(() => {
    const cover = document.createElement('div'); cover.className = 'loading-panel';
    document.querySelector('main').append(cover);
  });
  await review.click();
  await expect(status).toContainText('finished loading');
  await paper.evaluate(() => {
    document.querySelector('.loading-panel').remove();
    document.querySelector('.cm-editor').hidden = true;
    document.querySelector('.cm-editor').style.display = 'none';
  });
  await review.click();
  await expect(status).toContainText('finished loading');
  await paper.goto(project.replace(/a{24}$/, 'b'.repeat(24)));
  await review.click();
  await expect(status).toContainText('click the extension in that tab');
  await paper.close();
  await review.click();
  await expect(status).toContainText('click the extension in that tab');
  console.log('PASS: shipped extension permissions, toolbar grant, Overleaf file export, Papilot edit, explicit return, concurrent edits, read-only and project/document changes.');
} finally {
  try { await browser?.close(); } finally { await fs.rm(scratch, { recursive: true, force: true }); }
}
