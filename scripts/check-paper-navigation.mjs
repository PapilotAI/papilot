// Chat links and mentions with real server builds, inert agents and disposable projects.
import { chooseDocument } from '../engine/src/core/config.ts';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chromium, expect } from './playwright.mjs';
import { externalChapter, windowsReferences } from '../tests/fixtures/windows-references.ts';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-navigation-'));
process.env.PAPILOT_DATA = path.join(temp, 'data');
delete process.env.PAPILOT_DESKTOP;
const [{ Store }, { Workspace }, { Manuscripts }, { buildApp, gitQueue }, { Updates }, { AGENT_IDS }] = await Promise.all([
  import('../src/server/store.ts'), import('../src/server/workspace.ts'), import('../src/server/manuscript.ts'),
  import('../src/server/app.ts'), import('../src/server/updates.ts'), import('../src/shared.ts'),
]);
class InertAgent extends EventEmitter { ready = false; close() {} }
const store = new Store(':memory:'), manuscripts = new Manuscripts();
const noReview = async () => { throw new Error('No review in this fixture'); };
const workspace = new Workspace(store, new InertAgent(), noReview, Object.fromEntries(AGENT_IDS.filter(id => id !== 'codex').map(id => [id, new InertAgent()])));
const now = Date.now();
const punctuated = ['+', '=', '~', '&'].map(mark => '/tmp/other' + mark + 'main.tex:7');
for (const id of ['paper', 'notes']) {
  const root = path.join(temp, id);
  const document = id === 'paper' ? 'main.tex' : 'notes.md';
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'refs.bib'), '@article{demo2026,\n title={Demo Reference},\n author={Author, A.},\n year={2026}\n}\n');
  fs.writeFileSync(path.join(root, 'uncompiled.tex'), 'Not included.\n');
  if (id === 'paper') {
    fs.mkdirSync(path.join(root, '章节'));
    fs.mkdirSync(path.join(root, '附录章节'));
    fs.mkdirSync(path.join(root, 'my dir'));
    fs.mkdirSync(path.join(root, 'chapters'));
    for (const file of ['chapters/_main.tex', 'chapters_main.tex']) fs.writeFileSync(path.join(root, file), '\n'.repeat(6) + file);
    for (const file of ['my paper.tex', 'my dir/my paper.tex']) fs.writeFileSync(path.join(root, file), '\n'.repeat(6) + 'Line seven of ' + file);
    fs.writeFileSync(path.join(root, '附录章节', 'intro.tex'), 'Intro\nAppendix introduction.\n');
    fs.writeFileSync(path.join(root, 'A.tex'), 'A\nUnrelated file.\n');
    fs.writeFileSync(path.join(root, 'B.tex'), 'B\nB content.\n');
    fs.writeFileSync(path.join(root, '附录A.tex'), 'Appendix\nAppendix content.\n');
    fs.writeFileSync(path.join(root, '章节', '引言.tex'), 'Chapter\nChapter content.\n');
  } else {
    fs.mkdirSync(path.join(root, '章节'));
    fs.mkdirSync(path.join(root, 'chapters'));
    fs.mkdirSync(path.join(root, 'my dir'));
    fs.mkdirSync(path.join(root, 'D&E'));
    for (const file of ['main.tex', 'Part.tex', '章节/Intro.tex', 'My Paper.tex', 'chapters/_main.tex', 'chapters_main.tex', 'my dir/_main.tex',
      'D&E/_main.tex', 'D&E_main.tex']) {
      fs.writeFileSync(path.join(root, file), 'First line of ' + file + '\n'.repeat(6) + file);
    }
  }
  fs.writeFileSync(path.join(root, document), id === 'paper' ? String.raw`\documentclass{article}
\begin{document}
\section{Introduction}
Opening paragraph.
\newpage
\section{Results}\label{fig:ablation}
A measured result.
\newpage
\section{Discussion}\label{sec:discussion}
A concluding paragraph. \input{附录章节/intro}
\end{document}` + '\n'.repeat(31) + '% Main line 42.' : '# Introduction\n\n' + 'More text.\n\n'.repeat(65) + '## Discussion\n\nFinal paragraph.');
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@localhost');
  git('add', '.'); git('commit', '-qm', 'Paper');
  chooseDocument(root, document);
  store.saveProject({ id, name: id, path: root, createdAt: now });
  store.saveTask({ id, projectId: id, name: id, title: 'Check the paper', instructions: '', worktree: '', threadId: null, turnId: null,
    model: null, status: 'idle', deferred: true, createdAt: now, updatedAt: now, feedbackCursor: 0, error: null, review: null });
  const url = pathToFileURL(path.join(root, document)).href;
  if (id === 'paper') store.saveItem({ id: id + ':turn:files', taskId: id, type: 'files', text: document, createdAt: now,
    changes: [{ path: document, added: 1, removed: 1, diff: '@@ -6,2 +6,2 @@\n context\n-old\n+A measured result.\n' },
      // Only the ASCII suffix appears in chat changes. Both files exist on disk.
      { path: 'A.tex', added: 2, removed: 0 },
      { path: 'B.tex', added: 2, removed: 0 },
      { path: 'uncompiled.tex', added: 1, removed: 0, places: [{ sections: [{ number: '2', title: 'Appendix' }], lines: '1', page: '2', added: 1, removed: 0 }] }] });
  store.saveItem({ id: id + ':turn:answer', taskId: id, type: 'assistant', createdAt: now + 1,
    text: id === 'paper' ? '[Results](main.tex:7) · [Discussion](' + url + '#L10) · uncompiled.tex:1 · [outside](file:///private/outside.tex:1)' +
      '\n\n附录A.tex:2 · 章节/引言.tex:2 · 见附录A.tex:2 · 见main.tex:42。请阅读附录A.tex:2 · 已修改B.tex:2。' +
      '已修改/other/file.tex:4。已修改/外部/main.tex:42。已修改/outside.tex:42。' + punctuated.join(' · ') +
      '\n\n| main.tex:7 | Citation |\n| --- | --- |\n| [Appendix](/tmp/other.tex:8) | refs.bib:2 |' : '[Discussion](notes.md:133)' });
}
const listener = { kind: 'local', port: 0, publicOrigin: '', owner: '' };
const updates = new Updates({ root: process.cwd(), data: process.env.PAPILOT_DATA, version: '0.9.2', port: 0, supported: false, busy: () => false, shutdown() {}, latest: async () => '0.9.2' });
const server = await buildApp({ store, workspace, manuscripts, listener, csrf: 'paper-navigation-test', serialGit: gitQueue(), dist: path.resolve('dist'), version: '0.9.2', connectReview: noReview, updates });
await server.listen({ host: '127.0.0.1', port: 0 }); listener.port = server.server.address().port;
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const errors = [];
async function open(id, mobile = false, taskId = id, { filesReady, forcedListing, projectRoot } = {}) {
  await expect.poll(async () => (await manuscripts.state(id, path.join(temp, id))).build.status, { timeout: 90000 }).toBe('ready');
  const page = await browser.newPage({ locale: 'en-US', colorScheme: 'light', viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 }, hasTouch: mobile });
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(({ id, taskId }) => {
    localStorage.setItem('papilot:project', id);
    localStorage.setItem('papilot:task', taskId);
    localStorage.setItem('papilot:language', 'en');
  }, { id, taskId });
  // Exercise both path conventions on every host with the same real file listing.
  if (projectRoot) await page.route('**/api/state*', async route => {
    const response = await route.fetch();
    if (response.status() === 304) return route.fulfill({ response });
    const state = await response.json();
    state.projects.find(project => project.id === id).path = projectRoot;
    const task = state.tasks.find(task => task.id === taskId);
    if (task.worktree) task.worktree = projectRoot + '/task';
    await route.fulfill({ response, json: state });
  });
  if (filesReady) await page.route('**/projects/paper/files', async route => {
    await filesReady;
    await route.continue();
  });
  if (forcedListing) await page.route('**/manuscript/completions?mentions=1&taskId=' + taskId,
    route => route.fulfill({ json: forcedListing }));
  await page.goto('http://127.0.0.1:' + listener.port);
  if (mobile) await page.locator('.workspace-view-selector').getByRole('button', { name: /^Chat/ }).click();
  return page;
}
async function closeRoutedPage(page) {
  // Let in-flight state polls finish before closing the page disposes their responses.
  await page.unrouteAll({ behavior: 'wait' });
  await page.close();
}
try {
  // Keep the formatted reference isolated so no plain text can trigger the listing for it.
  store.saveTask({ ...store.task('paper'), id: 'formatted', name: 'formatted', title: 'Formatted references' });
  const tildePath = '/tmp/other~main.tex:7';
  store.saveItem({ id: 'formatted:answer', taskId: 'formatted', type: 'assistant', createdAt: now,
    text: '**附录章节/intro.tex:2**' });
  store.saveItem({ id: 'formatted:paths', taskId: 'formatted', type: 'assistant', createdAt: now + 1,
    text: tildePath + ' and ' + tildePath });
  const formatted = await open('paper', false, 'formatted');
  const answer = formatted.locator('.message.assistant');
  await expect(answer.locator('.file-reference')).toHaveText(['附录章节/intro.tex:2']);
  assert.equal((await formatted.requests()).filter(request => request.url().endsWith('/projects/paper/files')).length, 1);
  await expect(answer.locator('.reference-copy-only')).toHaveText([tildePath, tildePath]);
  await formatted.screenshot({ animations: 'disabled', path: 'test-results/chat-formatted-references.png' });
  await answer.locator('strong .file-reference').click({ modifiers: ['Alt'] });
  await expect(formatted.locator('.source-panel .cm-activeLine')).toContainText('Appendix introduction.');
  await formatted.close();

  const local = 'file:///paper/main.tex:7';
  const marks = [...'。！？；'];
  store.saveTask({ ...store.task('notes'), id: 'punctuation', name: 'punctuation' });
  store.saveItem({ id: 'punctuation:answer', taskId: 'punctuation', type: 'assistant', createdAt: now,
    text: marks.flatMap(mark => ['file:///tmp/资料' + mark + '_备份_,main.tex:7',
      'file:///tmp/资料' + mark + '`/备份`,main.tex:7', 'file:///tmp/资料[' + mark + '备份](https://example.org),main.tex:7',
      'file:///tmp/other' + mark + '**' + local + '**', 'file:///tmp/other' + mark + '见**' + local + '**']).join('\n\n') });
  const punctuation = await open('notes', false, 'punctuation', { projectRoot: '/paper' });
  const paragraphs = punctuation.locator('.message.assistant p');
  await expect(paragraphs).toHaveCount(marks.length * 5);
  for (const [i, mark] of marks.entries()) {
    await expect(paragraphs.nth(i * 5).locator('em')).toHaveText('备份');
    await expect(paragraphs.nth(i * 5 + 1).locator('code')).toHaveText('/备份');
    await expect(paragraphs.nth(i * 5 + 2).locator('a')).toHaveText(mark + '备份');
    for (const offset of [0, 1, 2]) await expect(paragraphs.nth(i * 5 + offset).locator('.file-reference')).toHaveCount(0);
    for (const offset of [3, 4]) {
      const paragraph = paragraphs.nth(i * 5 + offset);
      await expect(paragraph).toContainText('other' + mark);
      await expect(paragraph.locator('strong .file-reference')).toHaveText(local);
    }
  }
  await closeRoutedPage(punctuation);

  for (const projectRoot of ['/paper', 'C:\\paper']) {
    const windows = projectRoot !== '/paper', id = windows ? 'windows' : 'posix';
    const base = windows ? 'file:///C:/paper/' : 'file:///paper/';
    const external = ["file:///tmp/authors'/draft,main.tex:7", "file:///tmp/René's,main.tex:7", 'file:///D:/资料（备份）,main.tex:7',
      ...[...'。！？；'].map(mark => 'file:///tmp/资料' + mark + '备份,main.tex:7')];
    store.saveTask({ ...store.task('notes'), id, name: id, title: id });
    store.saveItem({ id: id + ':answer', taskId: id, type: 'assistant', createdAt: now, text: [
      external[0], 'path=' + external[1], 'path=' + external[2], 'path=' + external[3], ...external.slice(4), "'" + base + "main.tex:7'",
      'file:///tmp/other。见' + base + 'main.tex:7', 'Note:\\_main.tex:7',
      'file:///tmp/资料。/`备 份`,main.tex:7',
      'part.tex:7', '`章节/intro.tex:7`', '[intro](章节/intro.tex:7)', '`my paper.tex:7`', base + '章节/intro.tex:7',
      ...(windows ? ['chapters\\_main.tex:7', '.\\chapters\\_main.tex:7', '[chapter](C:\\paper\\chapters\\_main.tex:7)',
        'chapters\\_main.tex#L7', 'main.tex:7和chapters\\_main.tex:7', '见chapters\\_main.tex:7',
        '[chapter][c]', '[c]: chapters\\_main.tex:7', '[part][p]', '[p]: part.tex:7', '[chapter](<C:\\paper\\my dir\\_main.tex:7>)',
        '[chapter](chapters\\_main.tex)', '[chapter][ch]', '[ch]: chapters\\_main.tex', '[chapter](<my dir\\_MAIN.tex>)',
        '[part](part.tex)', '[part][pt]', '[pt]: part.tex', '[plain](D&E\\_main.tex)', '[named](D&amp;E\\_main.tex)',
        '[decimal](<D&#38;E\\_main.tex:7>)', '[hex][h]', '[h]: D&#x26;E\\_main.tex:7',
        '> [x][a]\n>\n> [a]:\n>   <D&#38;E\\_main.tex:7>', '[x](file:///C:\\paper\\D&amp;E\\_main.tex:7)',
        'C:/paper/chapters\\_main.tex:7', '[x](C:/paper/chapters\\_main.tex)', ...windowsReferences.map(item => item.text)] : []),
    ].join('\n\n') });
    const page = await open('notes', false, id, { projectRoot });
    const reply = page.locator('.message.assistant');
    const copyOnly = reply.locator('.reference-copy-only');
    await expect(copyOnly).toHaveText(windows ? [...external, externalChapter] : external);
    await expect(reply).toContainText('Note:_main.tex:7');
    const links = reply.locator('.file-reference');
    const expected = ['main.tex:7', 'main.tex:7', ...(windows
      ? ['Part.tex:7', '章节/Intro.tex:7', '章节/Intro.tex:7', 'My Paper.tex:7', '章节/Intro.tex:7', ...Array(4).fill('chapters/_main.tex:7'),
        'main.tex:7', ...Array(3).fill('chapters/_main.tex:7'), 'Part.tex:7', 'my dir/_main.tex:7',
        'chapters/_main.tex', 'chapters/_main.tex', 'my dir/_main.tex', 'Part.tex', 'Part.tex',
        'D&E/_main.tex', 'D&E/_main.tex', ...Array(4).fill('D&E/_main.tex:7'), 'chapters/_main.tex:7', 'chapters/_main.tex',
        ...windowsReferences.map(({ file, location = ':7' }) => file + location)]
      : ['part.tex:7', '章节/intro.tex:7', '章节/intro.tex:7', '章节/intro.tex:7'])];
    await expect.poll(() => links.evaluateAll(nodes => nodes.map(node => node.title))).toEqual(expected.map(file => 'Show in document · ' + file));
    await expect(links.first()).toHaveText(base + 'main.tex:7');
    await page.screenshot({ animations: 'disabled', path: 'test-results/chat-' + id + '-references.png' });
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    // Keep pointer targets clear of the floating jump-to-latest button.
    const center = locator => locator.evaluate(node => node.scrollIntoView({ block: 'center', inline: 'nearest' }));
    if (windows) {
      await center(copyOnly.last());
      await copyOnly.last().click();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), externalChapter);
    }
    for (const [i, file] of expected.entries()) {
      await center(links.nth(i));
      await links.nth(i).hover();
      await links.nth(i).locator('..').locator('.reference-copy').click();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), file);
    }
    if (windows) {
      for (const [i, file] of expected.entries()) {
        // Reopening chat reloads the index. Wait for the canonical target
        // before checking the selected file and line.
        await expect(links.nth(i)).toHaveAttribute('title', 'Show in document · ' + file);
        await center(links.nth(i));
        await links.nth(i).click({ modifiers: ['Alt'] });
        const path = file.replace(/:7(?::3|-10)?$/, '');
        await expect(page.locator('.source-panel .cm-activeLine')).toHaveText(path === file ? 'First line of ' + file : path);
        await page.getByRole('tab', { name: id }).click();
      }
    }
    await closeRoutedPage(page);
  }

  // Only the flattened names are listed. Each missing directory must be
  // confirmed before the renderer can recover its on-disk capitalization.
  store.saveTask({ ...store.task('notes'), id: 'omitted-dirs', name: 'omitted-dirs', worktree: path.join(temp, 'notes') });
  store.saveItem({ id: 'omitted-dirs:answer', taskId: 'omitted-dirs', type: 'assistant', createdAt: now,
    text: windowsReferences.map(({ text }) => text.replaceAll('_main', '_MAIN')).join('\n\n') });
  const omittedDirs = await open('notes', false, 'omitted-dirs', { projectRoot: 'C:\\paper',
    forcedListing: { files: ['chapters_main.tex', 'D&E_main.tex'], filesTruncated: true } });
  const confirmations = () => omittedDirs.requests().then(requests => requests
    .filter(request => request.url().endsWith('/tasks/omitted-dirs/reference-files'))
    .flatMap(request => request.postDataJSON().files));
  await expect.poll(confirmations).toEqual(['chapters/_MAIN.tex', 'D&E/_MAIN.tex']);
  if (process.platform === 'win32') {
    await expect.poll(() => omittedDirs.locator('.message.assistant .file-reference').evaluateAll(nodes => nodes.map(node => node.title)))
      .toEqual(windowsReferences.map(({ file, location = ':7' }) => 'Show in document · ' + file + location));
  }
  await closeRoutedPage(omittedDirs);

  // Isolate each spelling so a lookup triggered by another form cannot
  // supply the answer. Keep the confirmation endpoint and filesystem real.
  const caseRoot = path.join(temp, 'case');
  fs.mkdirSync(caseRoot);
  fs.writeFileSync(path.join(caseRoot, 'Part.tex'), '\n'.repeat(6) + 'Part.tex');
  const nativeWindows = process.platform === 'win32';
  const projectRoot = nativeWindows ? 'C:\\paper' : '/paper';
  const partUrl = nativeWindows ? 'file:///C:/paper/part.tex:7' : 'file:///paper/part.tex:7';
  for (const [i, text] of ['part.tex:7', '`part.tex:7`', '[part](part.tex:7)', '[part][p]\n\n[p]: part.tex:7', partUrl,
    '[part](part.tex)', '[part][p]\n\n[p]: part.tex', '[part](<part.tex>)', '|File|\n|---|\n|part.tex:7|', '~~part.tex:7~~'].entries()) {
    const id = 'case-' + i;
    store.saveTask({ ...store.task('notes'), id, name: id, worktree: caseRoot });
    store.saveItem({ id: id + ':answer', taskId: id, type: 'assistant', createdAt: now, text });
    const page = await open('notes', false, id, { projectRoot, forcedListing: { files: ['Main.tex'], filesTruncated: true } });
    const link = page.locator('.message.assistant .file-reference');
    const file = nativeWindows ? 'Part.tex' : 'part.tex';
    await expect(link).toHaveAttribute('title', 'Show in document · ' + file + (text.includes(':7') ? ':7' : ''));
    if (text.startsWith('|')) await expect(page.locator('td .file-reference')).toHaveText('part.tex:7');
    if (text.startsWith('~~')) await expect(page.locator('del .file-reference')).toHaveText('part.tex:7');
    const requests = (await page.requests()).filter(request => request.url().endsWith('/tasks/' + id + '/reference-files'));
    assert.deepEqual(requests.flatMap(request => request.postDataJSON().files), nativeWindows ? ['part.tex'] : []);
    if (nativeWindows) assert.deepEqual(await (await requests[0].response()).json(), ['Part.tex']);
    await closeRoutedPage(page);
  }

  const mainUrl = pathToFileURL(path.join(temp, 'paper', 'main.tex')).href + ':7';
  const nested = path.join(temp, 'paper', 'chapters', '_main.tex');
  const nestedPaths = [nested + ':7', '`' + nested + ':7`', pathToFileURL(nested).href + ':7'];
  const externalUrls = ['file:///D:/资料（备份）,main.tex:7', 'file:///D:/资料（备份）;main.tex:7'];
  store.saveTask({ ...store.task('paper'), id: 'cjk', name: 'cjk', title: 'CJK references' });
  store.saveItem({ id: 'cjk:answer', taskId: 'cjk', type: 'assistant', createdAt: now, text: [
    '见`main.tex:7`。', '请查看`my paper.tex:7`的内容', '请阅读**附录章节/intro.tex:2**。', '请查看`/tmp/my paper.tex:7`。',
    '见`main.tex:7`和`my paper.tex:7`。', '请查看`main.tex:7`以及**附录章节/intro.tex:2**。',
    '请查看`main.tex:7`及`/tmp/my paper.tex:7`。', '**注意**请查看`main.tex:7`。',
    '见`main.tex:7`和附录A.tex:2。', '见main.tex:7和`my paper.tex:7`。',
    '请看[main](main.tex:7)和`my paper.tex:7`。', '**注意**请查看main.tex:7。',
    '**/tmp/other**目录**main.tex:7**', '`/tmp/`目录`main.tex:7`',
    '**/tmp/other**[目录](https://example.org)**main.tex:7**', '`/tmp/my dir`目录`main.tex:7`',
    '**file:///tmp/other**,main.tex:7', '`file:///tmp/my dir`[目录](https://example.org);**main.tex:7**',
    '[/tmp/other](https://example.org)目录**main.tex:7**',
    '**file:///tmp/other**[,](https://example.org)**main.tex:7**',
    '**file:///tmp/other**[;](https://example.org)**main.tex:7**',
    '**file:///tmp/other**[, ](https://example.org)**main.tex:7**',
    '![D:/tmp/other](https://example.org/p.png)目录**main.tex:7**',
    '**file:///D:/other**![,](https://example.org/p.png)**main.tex:7**',
    'path=' + externalUrls[0], 'See:' + externalUrls[1],
    '见' + mainUrl + '和refs.bib:2。', mainUrl + ', refs.bib:2',
    'main.tex:7:3', '`main.tex:7:3`', '[main](main.tex:7:3)', ...nestedPaths,
  ].join('\n\n') });
  const cjk = await open('paper', false, 'cjk');
  await cjk.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const cjkLinks = cjk.locator('.message.assistant .file-reference');
  const main = ['main.tex:7', 'A measured result.'];
  const spacedFile = ['my paper.tex:7', 'Line seven of my paper.tex'];
  const appendix = ['附录章节/intro.tex:2', 'Appendix introduction.'];
  const urlMain = [mainUrl, main[1]], bib = ['refs.bib:2', 'title={Demo Reference}'];
  const destinations = [
    main, spacedFile, appendix, main, spacedFile, main, appendix, main, main,
    main, ['附录A.tex:2', 'Appendix content.'], main, spacedFile, ['main', main[1]], spacedFile, main,
    main, urlMain, bib, urlMain, bib,
    ...['main.tex:7:3', 'main.tex:7:3', 'main'].map(label => [label, main[1], 'main.tex:7:3']),
    ...nestedPaths.map(value => [value.replaceAll('`', ''), 'chapters/_main.tex', 'chapters/_main.tex:7']),
  ];
  const expectedLabels = destinations.map(([label]) => label);
  await expect(cjkLinks).toHaveText(expectedLabels);
  await cjk.locator('.message.assistant').screenshot({ animations: 'disabled', path: 'test-results/chat-cjk-references.png' });
  const copies = cjk.locator('.message.assistant .reference-copy-only');
  const copyPaths = ['/tmp/my paper.tex:7', '/tmp/my paper.tex:7', ...externalUrls];
  await expect(copies).toHaveText(copyPaths);
  for (const [i, [, line, path]] of destinations.entries()) {
    // Returning from Source reloads the listing that resolves spaced paths.
    await expect(cjkLinks).toHaveText(expectedLabels);
    if (path) {
      await cjkLinks.nth(i).hover();
      await cjkLinks.nth(i).locator('..').locator('.reference-copy').click();
      assert.equal(await cjk.evaluate(() => navigator.clipboard.readText()), path);
    }
    await cjkLinks.nth(i).click({ modifiers: ['Alt'] });
    await expect(cjk.locator('.source-panel .cm-activeLine')).toContainText(line);
    await cjk.getByRole('tab', { name: 'CJK references' }).click();
  }
  for (const [i, path] of copyPaths.entries()) {
    await copies.nth(i).click();
    assert.equal(await cjk.evaluate(() => navigator.clipboard.readText()), path);
  }
  await cjk.close();

  const urls = ['file:///tmp/other,main.tex:7', 'file:///tmp/other;main.tex:7'];
  const spaced = ['my paper.tex:7', 'my dir/my paper.tex:7'];
  const paired = ['/tmp/other', '/tmp/其他', 'C:\\other', 'C:\\其他'].flatMap(prefix =>
    ['~~', '**', '*', '$', '`'].flatMap(mark => {
      const value = prefix + mark + 'main.tex:7';
      return [value, value + ' and ' + value];
    }));
  store.saveTask({ ...store.task('paper'), id: 'inline', name: 'inline', title: 'Inline paths' });
  store.saveItem({ id: 'inline:answer', taskId: 'inline', type: 'assistant', createdAt: now, text: [
    ...paired, '~~old~~ **main.tex:7** $x$',
    ...urls, 'path=' + urls[0], 'See:' + urls[1], 'main.tex:7, refs.bib:2', 'main.tex:7;refs.bib:2',
    [...spaced, '/tmp/my paper.tex:7', 'see my paper.tex:7'].map(value => '`' + value + '`').join(' · '),
    '| main.tex:7 | /tmp/private.tex:7 |\n| --- | --- |',
  ].join('\n\n') });
  const inline = await open('paper', false, 'inline');
  await inline.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const reply = inline.locator('.message.assistant');
  await expect(reply.locator('del', { hasText: /^old$/ })).toBeVisible();
  await expect(reply.locator('.katex').last()).toBeVisible();
  await expect(reply.locator('p .file-reference')).toHaveText([
    'main.tex:7', 'main.tex:7', 'refs.bib:2', 'main.tex:7', 'refs.bib:2', ...spaced,
  ]);
  const clipboard = () => inline.evaluate(() => navigator.clipboard.readText());
  for (const url of urls) {
    const buttons = reply.getByRole('button', { name: url, exact: true });
    await expect(buttons).toHaveCount(2);
    for (const button of await buttons.all()) {
      await button.click();
      assert.equal(await clipboard(), url);
    }
  }
  await reply.locator('p .reference-copy-only', { hasText: '/tmp/my paper.tex:7' }).click();
  assert.equal(await clipboard(), '/tmp/my paper.tex:7');
  const headerOnly = reply.locator('.markdown-table-wrap');
  const startCopy = new Date();
  await inline.clock.install({ time: startCopy });
  await inline.clock.pauseAt(new Date(startCopy.getTime() + 1000));
  for (const [index, value] of ['main.tex:7', '/tmp/private.tex:7'].entries()) {
    const actions = headerOnly.locator('th .reference-actions').nth(index);
    await actions.hover();
    await actions.locator(index ? '.reference-copy-only' : '.reference-copy').click();
    const feedback = actions.getByRole('status');
    await expect(feedback).toHaveText('Copied');
    assert.equal(await clipboard(), value);
    await expect(feedback).toBeInViewport({ ratio: 1 });
    const box = await feedback.evaluate(element => {
      const rect = element.getBoundingClientRect(), scroll = element.closest('.markdown-table');
      const viewport = scroll.getBoundingClientRect();
      return { height: rect.height, visible: Math.min(rect.bottom, viewport.top + scroll.clientHeight) - Math.max(rect.top, viewport.top) };
    });
    console.log('Header feedback', value, box);
    assert.ok(box.height > 0 && box.visible === box.height);
  }
  await headerOnly.screenshot({ path: 'test-results/chat-header-only.png' });
  for (const format of ['CSV', 'Markdown', 'LaTeX']) {
    await expect(headerOnly.locator('th [role=status]')).toHaveText(['Copied', 'Copied']);
    await headerOnly.locator('.markdown-table-copy').click();
    await inline.getByRole('menuitem', { name: 'Copy as ' + format }).click();
    const exported = await clipboard();
    assert.match(exported, /main\.tex:7.*\/tmp\/private\.tex:7/);
    assert.doesNotMatch(exported, /Copied/);
  }
  await inline.clock.resume();
  for (const label of spaced) {
    const link = reply.getByRole('button', { name: label, exact: true });
    await link.hover();
    await link.locator('..').locator('.reference-copy').click();
    assert.equal(await clipboard(), label);
    await link.click();
    await expect(inline.locator('.source-panel .cm-activeLine')).toHaveText('Line seven of ' + label.slice(0, -2));
    await inline.getByRole('tab', { name: 'Inline paths' }).click();
  }
  await reply.locator('strong .file-reference').click();
  await expect(inline.locator('.manuscript .page[data-page-number="2"] .problem-flash')).toBeInViewport();
  await inline.close();

  const touch = await open('paper', true, 'inline');
  await touch.emulateMedia({ colorScheme: 'dark' });
  await expect(touch.locator('html')).toHaveAttribute('data-theme', 'dark');
  const mobileHeader = touch.locator('.markdown-table-wrap');
  // Both math and the workspace listing change the height of earlier rows.
  // Start the copy check with the entire table in view, including its footer.
  await expect(touch.locator('.katex').last()).toBeVisible();
  await expect(touch.locator('p .file-reference').last()).toHaveText(spaced.at(-1));
  const mobileStart = new Date();
  await touch.clock.install({ time: mobileStart });
  await touch.clock.pauseAt(new Date(mobileStart.getTime() + 1000));
  await mobileHeader.scrollIntoViewIfNeeded();
  await expect(mobileHeader).toBeInViewport({ ratio: 1 });
  await mobileHeader.locator('.reference-more').tap();
  await mobileHeader.locator('.reference-copy').tap();
  await expect(mobileHeader.locator('th [role=status]').first()).toBeInViewport({ ratio: 1 });
  await mobileHeader.locator('.reference-copy-only').tap();
  await expect(mobileHeader.locator('th [role=status]').last()).toBeInViewport({ ratio: 1 });
  await expect(mobileHeader.locator('th [role=status]')).toHaveText(['Copied', 'Copied']);
  await mobileHeader.screenshot({ path: 'test-results/chat-header-only-mobile.png' });
  await touch.close();

  const listing = Promise.withResolvers();
  const page = await open('paper', false, 'paper', { filesReady: listing.promise });
  const ref = text => page.locator('.file-reference', { hasText: text });
  await expect(ref('Discussion')).toBeVisible();
  const bare = page.locator('.message.assistant p', { hasText: '章节/引言.tex:2' });
  const initial = ['附录A.tex:2', '章节/引言.tex:2', '附录A.tex:2', 'main.tex:42'];
  const external = ['/other/file.tex:4', '/外部/main.tex:42', '/outside.tex:42', ...punctuated];
  await expect(bare.locator('.file-reference')).toHaveText([...initial, '请阅读附录A.tex:2', '已修改B.tex:2']);
  await expect(bare.locator('.reference-copy-only')).toHaveText(external);
  listing.resolve();
  await expect(bare.locator('.file-reference')).toHaveText([...initial, '附录A.tex:2', 'B.tex:2']);
  await expect(bare.locator('.reference-copy-only')).toHaveText(external);
  await expect(page.locator('.pdf-view .textLayer span', { hasText: 'Opening' }).first()).toBeVisible({ timeout: 30000 });
  await expect(ref('outside')).toHaveCount(0);
  const outside = page.locator('.reference-copy-only', { hasText: /^outside$/ });
  await outside.click();
  await expect(outside.locator('..').getByRole('status')).toHaveText('Copied');
  const actions = ref('Results').locator('..');
  await expect(actions.locator('.reference-copy')).toBeHidden();
  await ref('Results').focus();
  await expect(actions.locator('.reference-copy')).toBeVisible();
  const area = page.locator('#conversation-panel .composer textarea');
  const options = page.getByRole('option');
  const list = page.getByRole('listbox');
  let respond;
  const delayed = new Promise(resolve => { respond = resolve; });
  await page.route('**/manuscript/completions?mentions=1', async route => {
    await delayed;
    await route.fulfill({ status: 503, json: { error: 'Unavailable' } });
  }, { times: 1 });
  await area.fill('@');
  await expect(list).toHaveText('Loading…');
  await area.press('Enter');
  await expect(area).toHaveValue('@');
  respond();
  await expect(list).toHaveText('Source unavailable');
  await area.fill('');
  await expect(list).toHaveCount(0);
  await area.fill('@zzzzzzzzz');
  await expect(list).toHaveText('No matches');
  await expect(area).not.toHaveAttribute('aria-activedescendant');
  await area.fill('请修改，@');
  await expect(options.filter({ hasText: 'fig:ablation' })).toBeVisible();
  await area.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await expect(area).toHaveValue('请修改，@');
  await expect(outside.locator('..').getByRole('status')).toHaveText('');
  await page.screenshot({ animations: 'disabled', path: 'test-results/chat-mentions-light.png' });
  await area.press('ArrowDown');
  await expect(area).toHaveAttribute('aria-activedescendant', await options.nth(1).getAttribute('id'));
  await area.press('ArrowUp');
  await area.pressSequentially('fig');
  await area.press('Enter');
  await expect(area).toHaveValue('请修改，@fig:ablation ');
  await area.press('ControlOrMeta+z');
  await expect(area).toHaveValue('请修改，@fig');
  await area.press('Escape');
  await expect(page.getByRole('listbox')).toHaveCount(0);
  for (const [before, after, expected] of [
    ['请修改，@fig', '然后提交', '请修改，@fig:ablation 然后提交'],
    ['@', 'Fix the intro', '@fig:ablation Fix the intro'],
    ['(@fi', 'g:ablation', '(@fig:ablation'],
    ['@f', 'ig:ablation.', '@fig:ablation.'],
    ['@f', 'improve the intro', '@fig:ablation improve the intro'],
    ['…@fig', '。', '…@fig:ablation。'],
  ]) {
    await area.fill(before + after);
    // The same option can already be visible for the full token at the end.
    await area.evaluate((el, at) => new Promise(resolve => {
      el.addEventListener('selectionchange', () => requestAnimationFrame(resolve), { once: true });
      el.setSelectionRange(at, at);
    }), before.length);
    await expect(options.first()).toContainText('fig:ablation');
    await area.press('Enter');
    await expect(area).toHaveValue(expected);
  }
  for (const key of ['Tab', 'Escape']) {
    await area.fill('first @fi then @fi');
    await expect(options.first()).toContainText('fig:ablation');
    await area.press(key);
    await expect(list).toHaveCount(0);
    const second = key === 'Tab' ? '@fig:ablation ' : '@fi';
    await expect(area).toHaveValue('first @fi then ' + second);
    await area.evaluate((el, at) => el.setSelectionRange(at, at), 'first @fi'.length);
    await expect(options.first()).toContainText('fig:ablation');
    await area.press('Enter');
    await expect(area).toHaveValue('first @fig:ablation then ' + second);
    await expect(list).toHaveCount(0);
  }
  for (const withSkill of [false, true]) {
    if (withSkill) {
      await area.fill('/proof');
      await expect(options.first()).toContainText('Proofread');
      await area.press('Tab');
      await expect(page.locator('.composer-skill .skill-chip')).toContainText('Proofread');
    } else await page.setViewportSize({ width: 1024, height: 320 });
    await area.fill('Draft line\n'.repeat(12) + '@');
    await expect(options.first()).toContainText('fig:ablation');
    if (withSkill) {
      for (let i = 0; i < 4; i++) await area.press('ArrowDown');
      const discussion = options.nth(4);
      await expect(discussion).toContainText('@§3');
      await expect(discussion).toHaveAttribute('aria-selected', 'true');
      await page.setViewportSize({ width: 1024, height: 320 });
      await expect(discussion).toHaveAttribute('aria-selected', 'true');
    }
    await area.evaluate(el => el.closest('.composer-wrap').scrollIntoView({ block: 'end', behavior: 'instant' }));
    await expect.poll(() => list.evaluate(node => {
      let clipTop = visualViewport.offsetTop, clipBottom = clipTop + visualViewport.height;
      for (let parent = node.parentElement; parent; parent = parent.parentElement) {
        if (getComputedStyle(parent).overflowY === 'visible') continue;
        const edge = parent.getBoundingClientRect().top + parent.clientTop;
        clipTop = Math.max(clipTop, edge);
        clipBottom = Math.min(clipBottom, edge + parent.clientHeight);
      }
      const rect = node.getBoundingClientRect();
      const option = node.querySelector('[aria-selected=true]').getBoundingClientRect();
      const top = rect.top + node.clientTop;
      return rect.height >= option.height && rect.top >= clipTop && rect.bottom <= clipBottom &&
        rect.left >= visualViewport.offsetLeft && rect.right <= visualViewport.offsetLeft + visualViewport.width &&
        option.top >= top && option.bottom <= top + node.clientHeight;
    })).toBe(true);
    if (withSkill) await page.screenshot({ animations: 'disabled', path: 'test-results/chat-mentions-clipped.png' });
    await area.fill('');
    await page.setViewportSize({ width: 1440, height: 900 });
  }
  await area.press('Backspace');
  await expect(page.locator('.composer-skill')).toHaveCount(0);
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.locator('.pdf-view .textLayer span', { hasText: 'Opening' }).first()).toBeVisible();
  await area.fill('Cite @demo');
  await expect(options.first()).toContainText('Demo Reference');
  await page.screenshot({ animations: 'disabled', path: 'test-results/chat-mentions-dark.png' });
  await options.first().click();
  await expect(area).toHaveValue('Cite @cite:demo2026 ');
  await area.fill('');
  await ref('Discussion').click();
  await expect(page.locator('.manuscript .page[data-page-number="3"] .problem-flash')).toBeInViewport();
  // Disabling animations would fast-forward the highlight through its fade.
  await page.screenshot({ path: 'test-results/chat-manuscript-jump.png' });
  await expect(page.locator('.manuscript .pdf-container')).toBeVisible();
  // New task sits in a scrolling panel. Measure the actual visible list,
  // including when a project has thousands of references.
  await page.setViewportSize({ width: 1440, height: 600 });
  const newTask = page.locator('.new-task-panel .composer textarea');
  await page.route('**/manuscript/completions?mentions=1', route => route.fulfill({ json: {
    labels: [], bibliography: Array.from({ length: 4000 }, (_, i) => ({ key: 'key' + i, title: 'Title ' + i })),
  } }), { times: 1 });
  await newTask.fill('@');
  await expect(options.first()).toHaveAttribute('aria-setsize', '4000');
  assert.ok(await options.count() < 100);
  await expect(options.first()).toBeInViewport({ ratio: 1 });
  await expect(list).toBeInViewport({ ratio: 1 });
  await page.screenshot({ animations: 'disabled', path: 'test-results/chat-mentions-short.png' });
  await newTask.press('ArrowUp');
  const selected = list.locator('[aria-selected=true]');
  await expect(selected).toHaveText('@cite:key3999Title 3999');
  await expect(selected).toBeInViewport({ ratio: 1 });
  await newTask.press('Tab');
  await expect(newTask).toHaveValue('@cite:key3999 ');
  await newTask.fill('@key38');
  await expect(selected).toContainText('key38');
  await expect(selected).toBeInViewport({ ratio: 1 });
  await newTask.fill('');
  await page.setViewportSize({ width: 1440, height: 900 });
  const chat = page.getByRole('tab', { name: 'Check the paper' });
  await chat.click();
  await page.locator('.change-jump', { hasText: 'main.tex:7' }).click();
  await expect(page.locator('.manuscript .page[data-page-number="2"] .problem-flash')).toBeInViewport();
  await chat.click();
  await ref('Results').click();
  await expect(page.locator('.manuscript .page[data-page-number="2"] .problem-flash')).toBeInViewport();
  await chat.click();
  // A printed section page is not a physical PDF destination, even when
  // the lookup fails. The uncompiled file must still open at its source.
  const failedLookup = page.waitForRequest(request => request.url().includes('/manuscript/source/place?file=uncompiled.tex'));
  await page.route('**/manuscript/source/place?*', route => route.fulfill({ status: 503, json: { error: 'Offline' } }), { times: 1 });
  await page.locator('.change-jump', { hasText: 'Appendix' }).click();
  assert.equal(new URL((await failedLookup).url()).searchParams.has('near'), false);
  await expect(page.locator('.source-panel .cm-content')).toContainText('Not included.');
  await chat.click();
  await ref('uncompiled.tex').click();
  await expect(page.locator('.source-panel .cm-content')).toContainText('Not included.');
  await chat.click();
  await ref('refs.bib').click();
  await expect(page.locator('.source-panel .cm-activeLine')).toContainText('Demo Reference');
  await chat.click();
  await ref('Results').click({ modifiers: ['Alt'] });
  await expect(page.locator('.source-panel .cm-activeLine')).toContainText('A measured result.');
  await chat.click();
  await page.evaluate(() => {
    navigator.clipboard.writeText = async text => { window.copiedPath = text; };
  });
  for (const label of external) {
    await bare.getByRole('button', { name: label, exact: true }).click();
    assert.equal(await page.evaluate(() => window.copiedPath), label);
  }
  for (const [index, [label, line]] of [
    ['附录A.tex:2', 'Appendix content.'],
    ['章节/引言.tex:2', 'Chapter content.'],
    ['附录A.tex:2', 'Appendix content.'],
    ['main.tex:42', 'Main line 42.'],
    ['附录A.tex:2', 'Appendix content.'],
    ['B.tex:2', 'B content.'],
  ].entries()) {
    const link = bare.locator('.file-reference').nth(index);
    await expect(link).toHaveText(label);
    await link.hover();
    await link.locator('..').locator('.reference-copy').click();
    assert.equal(await page.evaluate(() => window.copiedPath), label);
    await link.click({ modifiers: ['Alt'] });
    await expect(page.locator('.source-panel .cm-activeLine')).toContainText(line);
    await chat.click();
  }
  const table = page.locator('.markdown-table-wrap');
  const header = table.locator('th .reference-actions');
  const citation = table.locator('td .reference-actions', { hasText: 'refs.bib:2' });
  await header.locator('.file-reference').hover();
  await table.screenshot({ path: 'test-results/chat-table-reference.png' });
  await expect(header.locator('.reference-buttons')).toBeInViewport({ ratio: 1 });
  await page.evaluate(() => {
    window.tableWrites = [];
    navigator.clipboard.writeText = async text => { window.tableWrites.push(text); };
  });
  // Keep the copy confirmations present throughout all three menu actions.
  const start = new Date();
  await page.clock.install({ time: start });
  await page.clock.pauseAt(new Date(start.getTime() + 1000));
  await table.getByRole('button', { name: 'Appendix' }).click();
  await citation.locator('.file-reference').hover();
  await expect(citation.locator('.reference-buttons')).toBeInViewport({ ratio: 1 });
  await citation.locator('.reference-copy').click();
  await expect(table.locator('td [role=status]')).toHaveText(['Copied', 'Copied']);
  for (const format of ['CSV', 'Markdown', 'LaTeX']) {
    await table.locator('.markdown-table-copy').click();
    await page.getByRole('menuitem', { name: 'Copy as ' + format }).click();
  }
  const writes = await page.evaluate(() => window.tableWrites);
  assert.deepEqual(writes.slice(0, 2), ['/tmp/other.tex:8', 'refs.bib:2']);
  assert.equal(writes[2], 'main.tex:7,Citation\nAppendix,refs.bib:2');
  assert.equal(writes[3], '| main.tex:7 | Citation |\n| --- | --- |\n| Appendix | refs.bib:2 |');
  assert.equal(writes[4].split('\n')[4], 'Appendix & refs.bib:2 \\\\');
  await page.clock.resume();
  for (const [reference, line] of [[citation, 'Demo Reference'], [header, 'A measured result.']]) {
    await reference.locator('.file-reference').hover();
    await expect(reference.locator('.reference-buttons')).toBeInViewport({ ratio: 1 });
    await reference.locator('.reference-copy').click();
    await expect(reference.getByRole('status')).toHaveText('Copied');
    await reference.locator('.reference-source').click();
    await expect(page.locator('.source-panel .cm-activeLine')).toContainText(line);
    await chat.click();
  }
  const md = await open('notes');
  await md.locator('.file-reference').click();
  await expect(md.locator('.document-reference')).toContainText('Discussion');
  await expect(md.locator('.document-reference')).toBeInViewport();
  const phone = await open('paper', true);
  const draft = phone.locator('#conversation-panel .composer textarea');
  await draft.fill('Edit @');
  const menu = phone.getByRole('listbox');
  await expect(menu.getByRole('option').first()).toContainText('fig:ablation');
  await expect(menu).toBeInViewport({ ratio: 1 });
  await phone.screenshot({ animations: 'disabled', path: 'test-results/chat-mentions-mobile.png' });
  await menu.getByRole('option').first().tap();
  await expect(draft).toHaveValue('Edit @fig:ablation ');
  const phoneActions = phone.locator('.file-reference', { hasText: 'Results' }).locator('..');
  await expect(phoneActions.locator('.reference-copy')).toBeHidden();
  await phoneActions.locator('.reference-more').tap();
  await expect(phoneActions.locator('.reference-source')).toBeVisible();
  await phoneActions.locator('.reference-copy').tap();
  await expect(phoneActions.getByRole('status')).toHaveText('Copied');
  // Before any review exists, only an identical worktree file may use
  // manuscript coordinates. Exercise the guarded API with the real build.
  const worktree = path.join(temp, 'draft');
  fs.mkdirSync(worktree);
  const file = path.join(worktree, 'main.tex');
  fs.copyFileSync(path.join(temp, 'paper', 'main.tex'), file);
  fs.writeFileSync(path.join(worktree, '草稿A.tex'), 'Draft\nDraft content.\n');
  fs.writeFileSync(path.join(worktree, 'C.ltx'), 'C\nUnrelated file.\n');
  fs.writeFileSync(path.join(worktree, '附录C.ltx'), 'Appendix\nAppendix C.\n');
  store.saveTask({ ...store.task('paper'), id: 'draft', name: 'draft', worktree });
  store.saveItem({ id: 'draft:files', taskId: 'draft', type: 'files', createdAt: now, text: 'C.ltx',
    changes: [{ path: 'C.ltx', added: 2, removed: 0 }] });
  store.saveItem({ id: 'draft:answer', taskId: 'draft', type: 'assistant', createdAt: now + 1,
    text: '请阅读草稿A.tex:2 · 附录C.ltx:2 · 已修改C.ltx:2' });
  async function checkWorktreeCopies(id, labels, copyOnly = [], forcedListing) {
    const taskPage = await open('paper', false, id, { forcedListing });
    if (forcedListing?.filesTruncated) {
      await expect.poll(async () => (await taskPage.requests()).some(request =>
        request.url().endsWith('/tasks/' + id + '/reference-files') && request.postDataJSON().files.includes('附录章节/intro.tex') &&
        request.existingResponse()?.ok())).toBe(true);
    }
    const links = taskPage.locator('.message.assistant .file-reference');
    // The prose prefix on the first link disappears only once the listing has been indexed.
    await expect(links).toHaveText(labels);
    const external = taskPage.locator('.message.assistant .reference-copy-only');
    await expect(external).toHaveText(copyOnly);
    await taskPage.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    for (const [i, label] of labels.entries()) {
      const link = links.nth(i);
      await link.hover();
      await link.locator('..').locator('.reference-copy').click();
      assert.equal(await taskPage.evaluate(() => navigator.clipboard.readText()), label);
    }
    for (const [i, label] of copyOnly.entries()) {
      await external.nth(i).click();
      assert.equal(await taskPage.evaluate(() => navigator.clipboard.readText()), label);
    }
    if (id === 'large') {
      await taskPage.locator('strong .file-reference').click();
      await expect(taskPage.locator('.manuscript .page[data-page-number="3"] .problem-flash')).toBeInViewport();
    }
    await taskPage.close();
  }
  await checkWorktreeCopies('draft', ['草稿A.tex:2', '附录C.ltx:2', 'C.ltx:2']);
  const { build } = await manuscripts.state('paper', path.join(temp, 'paper'));
  const lookup = async () => (await page.request.get(new URL('/api/projects/paper/manuscript/source/place?taskId=draft&file=main.tex&start=6&end=7&key=' + build.key, page.url()).href)).json();
  assert.equal((await lookup()).place.page, 1);
  fs.appendFileSync(file, '\nChanged draft');
  assert.deepEqual(await lookup(), { place: null, stale: true });
  // Exercise the real capped listing, then omit the long paths to isolate the parser.
  const large = path.join(temp, 'large');
  execFileSync('git', ['init', '-q', large]);
  fs.mkdirSync(path.join(large, '章节'));
  for (const name of ['A.tex', '附录A.tex', '章节/引言.tex']) fs.copyFileSync(path.join(temp, 'paper', name), path.join(large, name));
  fs.writeFileSync(path.join(large, '一.tex'), 'One\nFirst chapter.\n');
  const short = ['前言.tex', 'main.tex', 'intro.tex'];
  fs.mkdirSync(path.join(large, '附录章节'));
  const long = ['英文前言.tex', '附录main.tex', '章节/intro.tex', '附录章节/intro.tex'];
  for (const name of [...short, ...long]) fs.writeFileSync(path.join(large, name), 'Source\n' + name);
  fs.copyFileSync(path.join(temp, 'paper', '附录章节/intro.tex'), path.join(large, '附录章节/intro.tex'));
  for (let i = 0; i < 2001; i++) fs.writeFileSync(path.join(large, i + '.txt'), '');
  execFileSync('git', ['-C', large, 'add', '-f', '.']);
  store.saveTask({ ...store.task('paper'), id: 'large', name: 'large', worktree: large });
  const labels = ['一.tex:2', '附录A.tex:2', '章节/引言.tex:2', ...long.map(name => name + ':2')];
  store.saveItem({ id: 'large:answer', taskId: 'large', type: 'assistant', createdAt: now,
    text: '请阅读' + labels.slice(0, -1).join(' · ') + ' · **' + labels.at(-1) + '**。已修改/外部/main.tex:42。已修改/outside.tex:42。' +
      '已修改了/外部/main.tex:42。请查看/outside.tex:42。' });
  const response = await page.request.get(new URL('/api/projects/paper/manuscript/completions?mentions=1&taskId=large', page.url()).href);
  const capped = await response.json();
  assert.equal(capped.filesTruncated, true);
  assert.equal(capped.files.length, 2000);
  for (const name of [...short, ...long]) assert.ok(capped.files.includes(name), name);
  const copyOnly = ['/外部/main.tex:42', '/outside.tex:42', '/外部/main.tex:42', '/outside.tex:42'];
  await checkWorktreeCopies('large', labels, copyOnly, { files: capped.files.filter(name => !name.endsWith('.txt')), filesTruncated: false });
  await checkWorktreeCopies('large', labels, copyOnly);
  await checkWorktreeCopies('large', labels, copyOnly, { files: ['一.tex', 'A.tex', ...short], filesTruncated: true });

  // Exercise the same Git worktree before and after the listing cap.
  const suffixes = path.join(temp, 'suffixes');
  execFileSync('git', ['init', '-q', suffixes]);
  for (const name of ['_main.tex', 'école.tex']) fs.writeFileSync(path.join(suffixes, name), 'Title\n' + name);
  const windows = process.platform === 'win32';
  if (windows) {
    fs.mkdirSync(path.join(suffixes, '章节'));
    for (const name of ['main.tex', '附录Main.tex', '章节/Intro.tex']) fs.writeFileSync(path.join(suffixes, name), '\n'.repeat(6) + name);
  }
  for (const id of ['complete', 'truncated']) {
    if (id === 'truncated') for (let i = 0; i < 2001; i++) fs.writeFileSync(path.join(suffixes, i + '.tex'), '');
    execFileSync('git', ['-C', suffixes, 'add', '-f', '.']);
    store.saveTask({ ...store.task('paper'), id, name: id, worktree: suffixes });
    store.saveItem({ id: id + ':answer', taskId: id, type: 'assistant', createdAt: now,
      text: '请阅读_main.tex:2。请查阅école.tex:2。' + (windows ? '附录main.tex:7。见附录main.tex:7。章节/intro.tex:7' : '') });
    const listing = await page.request.get(new URL('/api/projects/paper/manuscript/completions?mentions=1&taskId=' + id, page.url()).href);
    const { files, filesTruncated } = await listing.json();
    assert.equal(filesTruncated, id === 'truncated');
    if (filesTruncated) {
      assert.equal(files.length, 2000);
      // The selected manuscript is reserved. All ambiguous paths must be
      // absent so that resolving them requires the on-disk confirmation.
      assert.deepEqual(files.filter(name => !/^\d+\.tex$/.test(name)), windows ? ['main.tex'] : []);
    }
    await checkWorktreeCopies(id, ['_main.tex:2', 'école.tex:2', ...(windows ? ['附录Main.tex:7', '附录Main.tex:7', '章节/Intro.tex:7'] : [])]);
  }

  // No other message may supply the missing directory or spaced filename.
  const omitted = path.join(temp, 'omitted');
  execFileSync('git', ['init', '-q', omitted]);
  fs.mkdirSync(path.join(omitted, '附录章节'));
  for (const name of ['附录章节/intro.tex', 'my paper.tex', 'main.tex', 'A.tex']) {
    fs.copyFileSync(path.join(temp, 'paper', name), path.join(omitted, name));
  }
  const mixed = ['附录A/intro.tex', '附录1/intro.tex', '附录A.tex', '引言.tex'];
  const longPath = '文'.repeat(61) + '章节/intro.tex';
  fs.writeFileSync(path.join(omitted, '附录_A.tex'), '\n'.repeat(6) + 'Escaped appendix');
  for (const name of ['附录&A.tex', '&A.tex']) fs.writeFileSync(path.join(omitted, name), '\n'.repeat(6) + name);
  for (const name of [...mixed, '章节/intro.tex', longPath]) {
    fs.mkdirSync(path.dirname(path.join(omitted, name)), { recursive: true });
    fs.writeFileSync(path.join(omitted, name), 'Title\nSource for ' + name + '\n');
  }
  for (let i = 0; i < 2001; i++) fs.writeFileSync(path.join(omitted, i + '.tex'), '');
  execFileSync('git', ['-C', omitted, 'add', '-f', '.']);
  const absolute = path.join(omitted, 'my paper.tex') + ':7';
  for (const [id, text, label, target, line] of [
    ['ascii', '请阅读A.tex:2。', 'A.tex:2', 'A.tex', 'Unrelated file.'],
    ['escaped', '请阅读附录\\_A.tex:7', '附录_A.tex:7', '附录_A.tex', 'Escaped appendix'],
    ...[['\\#L7', '#L7'], ['\\:7', ':7'], ['&#35;L7', '#L7'], ['&#58;7', ':7']].map(([location, decoded], i) =>
      ['escaped' + i, '请阅读附录\\_A.tex' + location, '附录_A.tex' + decoded, '附录_A.tex', 'Escaped appendix']),
    ...['&amp;', '&#38;'].map((entity, i) => ['entity' + i, '请阅读附录' + entity + 'A.tex:7', '附录&A.tex:7', '附录&A.tex', '附录&A.tex']),
    ['manuscript', '请查阅main.tex:7。', 'main.tex:7', 'main.tex', 'A measured result.'],
    ['directory', '请阅读附录章节/intro.tex:2。', '附录章节/intro.tex:2', '附录章节/intro.tex', 'Appendix introduction.'],
    ...mixed.map((name, i) => ['mixed' + i, '请阅读' + name + ':2。', name + ':2', name, 'Source for ' + name]),
    ['long', '请查阅' + longPath + ':2。', longPath + ':2', longPath, 'Source for ' + longPath],
    ['absolute', '`' + absolute + '` · `/tmp/my paper.tex:7`', absolute, 'my paper.tex', 'Line seven of my paper.tex'],
  ]) {
    store.saveTask({ ...store.task('paper'), id, name: id, worktree: omitted });
    store.saveItem({ id: id + ':answer', taskId: id, type: 'assistant', createdAt: now, text });
    const taskPage = await open('paper', false, id, id.startsWith('escaped') ? { projectRoot: '/paper' }
      : id.startsWith('entity') ? { projectRoot: 'C:\\paper' } : {});
    const link = taskPage.locator('.message.assistant .file-reference');
    await expect(link).toHaveText([label]);
    const requests = await taskPage.requests();
    const listing = requests.find(request => request.url().endsWith('mentions=1&taskId=' + id));
    const { files, filesTruncated } = await (await listing.response()).json();
    // The active manuscript has a reserved slot before the numeric files.
    assert.ok(filesTruncated && files.length === 2000);
    assert.equal(files.includes(target), target === 'main.tex');
    assert.deepEqual(files.filter(name => !/^\d+\.tex$/.test(name)), ['&A.tex', 'main.tex']);
    const batches = requests.filter(request => request.url().endsWith('/tasks/' + id + '/reference-files'))
      .map(request => request.postDataJSON().files);
    const paths = batches.flat();
    // Windows retains ordinary filenames for casing, so the reserved
    // manuscript is already indexed. All omitted candidates need checking.
    assert.equal(paths.includes(target), !(windows && files.includes(target)), target);
    await taskPage.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    if (id === 'long') {
      assert.deepEqual(batches.map(batch => batch.length), [64, 2]);
      assert.ok(paths.includes('章节/intro.tex'));
    } else if (id.startsWith('escaped')) {
      assert.ok(!paths.includes('附录/_A.tex'));
    } else if (id.startsWith('entity')) {
      assert.ok(paths.includes('请阅读附录&A.tex'));
    } else if (id !== 'absolute') {
      assert.ok(paths.includes(text.split(':')[0]));
      if (target === '附录A.tex') assert.ok(paths.includes('A.tex'));
    } else {
      assert.deepEqual(paths, [target]);
      await taskPage.locator('.message.assistant .reference-copy-only').click();
      assert.equal(await taskPage.evaluate(() => navigator.clipboard.readText()), '/tmp/my paper.tex:7');
    }
    await link.hover();
    await link.locator('..').locator('.reference-copy').click();
    assert.equal(await taskPage.evaluate(() => navigator.clipboard.readText()), id === 'absolute' ? 'my paper.tex:7' : label.replace('#L7', ':7'));
    // This fixture has no review engine. Serve only the requested source
    // from disk, leaving listing, confirmation and navigation on real routes.
    await taskPage.route('**/tasks/' + id + '/source?file=' + encodeURIComponent(target), route => route.fulfill({
      json: { file: target, text: fs.readFileSync(path.join(omitted, target), 'utf8'), base: null, readOnly: true, passage: [0, 0], focus: [0, 0] },
    }));
    await link.click({ modifiers: ['Alt'] });
    await expect(taskPage.locator('.source-panel .cm-activeLine')).toContainText(line);
    await closeRoutedPage(taskPage);
  }
  store.saveTask({ ...store.task('paper'), id: 'prose', name: 'prose', worktree: omitted });
  store.saveItem({ id: 'prose:answer', taskId: 'prose', type: 'assistant', createdAt: now,
    text: '文'.repeat(4000) + '附录章节/intro.tex:2。已修改了/外部/main.tex:42。请查看/outside.tex:42。' });
  await checkWorktreeCopies('prose', ['附录章节/intro.tex:2'], ['/外部/main.tex:42', '/outside.tex:42']);
  assert.deepEqual(errors, []);
  console.log('PASS: manuscript SyncTeX, Markdown, source fallback, scoped references and paper mentions');
} catch (error) {
  for (const context of browser.contexts()) for (const page of context.pages()) await page.screenshot({ animations: 'disabled', path: 'test-results/chat-navigation-failure.png' }).catch(() => {});
  console.error(errors);
  throw error;
} finally {
  await browser.close();
  await server.close();
  await manuscripts.stop();
  workspace.close(); store.close(); updates.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
