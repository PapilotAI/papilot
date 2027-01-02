import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chromium, expect } from './playwright.mjs';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-knowledge-'));
process.env.PAPILOT_DATA = path.join(temp, 'data');
delete process.env.PAPILOT_DESKTOP;
const chromeEnv={...process.env};process.env.USERPROFILE=temp; process.env.HOME=temp; process.env.PAPILOT_MEMORY=path.join(temp,'memory.md');
const [{ App, createServer }, { Store }, { Workspace }, { Manuscripts }, { buildApp, gitQueue }, { Updates }, { AGENT_IDS }] = await Promise.all([
  import('../engine/src/server.ts'), import('../src/server/store.ts'), import('../src/server/workspace.ts'), import('../src/server/manuscript.ts'),
  import('../src/server/app.ts'), import('../src/server/updates.ts'), import('../src/shared.ts'),
]);
class InertAgent extends EventEmitter { ready = false; close() {} }
const root = path.join(temp, 'paper');
const git = (...args) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const write = (file, text) => { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), text); };
const mainSource=String.raw`\documentclass[twocolumn]{article}
\usepackage{graphicx}
\begin{document}
\section{Introduction}
The quick brown fox jumps over the lazy dog. A rolling bearing with $x^2$.
\begin{tabular}{cc}
Heat & Loss\\
1 & 2
\end{tabular}
\includegraphics[width=1cm]{figures/plot}
\clearpage
\section{Conclusion}
Stable operation.
\end{document}`;
write('main.tex', mainSource.replace('brown', 'green'));
fs.mkdirSync(path.join(root, 'figures'), { recursive: true });
fs.copyFileSync(path.resolve('src/web/example-paper.jpg'), path.join(root, 'figures', 'plot.png'));
git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@localhost');
git('add', '.'); git('commit', '-qm', 'Paper');
write('main.tex', mainSource);

const engine = new App(root), reviewServer = createServer(engine);
await reviewServer.listen({ host: '127.0.0.1', port: 0 });
engine.url = `http://127.0.0.1:${reviewServer.server.address().port}`;
const call = async (route, body) => {
  const response = await fetch(engine.url + route, { method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', 'X-Review-Token': engine.csrf }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || response.statusText);
  return result;
};
const review = { url: engine.url, token: engine.csrf, get: route => call(route), post: (route, body = {}) => call(route, body) };
fs.mkdirSync(process.env.PAPILOT_DATA, { recursive: true });
const store = new Store(path.join(process.env.PAPILOT_DATA, 'state.sqlite3')), manuscripts = new Manuscripts();
const workspace = new Workspace(store, new InertAgent(), async () => review, Object.fromEntries(AGENT_IDS.filter(id => id !== 'codex').map(id => [id, new InertAgent()])));
store.saveProject({ id: 'paper', name: 'Sample paper', path: root, createdAt: Date.now() });
const listener = { kind: 'local', port: 0, publicOrigin: '', owner: '' };
const updates = new Updates({ root: process.cwd(), data: process.env.PAPILOT_DATA, version: '0.9.2', port: 0, supported: false, busy: () => false, shutdown() {}, latest: async () => '0.9.2' });
const server = await buildApp({ store, workspace, manuscripts, listener, csrf: 'knowledge-test', serialGit: gitQueue(), dist: path.resolve(process.env.PAPILOT_TEST_DIST || 'dist'), version: '0.9.2', connectReview: async () => review, updates });
await server.listen({ host: '127.0.0.1', port: 0 }); listener.port = server.server.address().port;
const origin = `http://127.0.0.1:${listener.port}`;
const browser = await chromium.launch({ env: chromeEnv, channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1600, height: 900 } });
page.setDefaultTimeout(20000);
const errors = [];
page.on('pageerror', error => errors.push(error.message));
page.on('response', response => { if (response.status() >= 500) errors.push(`${response.status()} ${response.url()}`); });
fs.mkdirSync('test-results', { recursive: true });
const shot = name => page.screenshot({ animations: 'disabled', path: `test-results/${name}.png` });
const settle = async () => {
  let result;
  await expect.poll(async () => { result = await manuscripts.state('paper', root); return result.build.status; }, { timeout: 90000 }).not.toBe('building');
  assert.equal(result.build.status, 'ready', result.build.error);
  return result.build;
};
try {
  await settle();
  await page.addInitScript(app => {
    if (location.origin !== app) return;
    localStorage.setItem('papilot:project', 'paper');
    localStorage.setItem('papilot:language', 'en');
  }, origin);
  await page.goto(origin);
  await expect(page.locator('.pdf-view .textLayer span', { hasText: 'quick' }).first()).toBeVisible({ timeout: 60000 });
  const nav=page.locator('.sidebar-actions');
  await expect(page.locator('.library-link')).toBeVisible();
  const group=nav.locator('details.knowledge-nav');
  await expect(group).toHaveCount(1);
  const domain=group.locator('button').nth(1);
  const style=group.locator('button').first();
  await expect(style).toBeHidden();
  await expect(page.locator('.composer-options [aria-label="Writing libraries"]')).toHaveCount(0);
  await group.locator('summary').press('Enter');
  await expect(style).toBeVisible();
  await expect(domain).toHaveAccessibleName('Domain knowledge');
  await expect(style).toHaveAccessibleName('Writing style');
  await nav.screenshot({path:'test-results/knowledge-sidebar.png'});
  await style.press('Enter');
  const d=page.locator('dialog.knowledge');
  await expect(d.getByRole('button',{name:/Writing style/})).toHaveAttribute('aria-pressed','true');
  await page.keyboard.press('Escape');
  await expect(d).toHaveCount(0);
  await domain.click();
  await expect(d.getByRole('button',{name:/Domain knowledge/})).toHaveAttribute('aria-pressed','true');
  await expect(d.getByRole('textbox',{name:/Token budget/})).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(d).toHaveCount(0);
  await page.getByRole('button',{name:'Settings',exact:true}).click();
  let settings=page.getByRole('dialog');
  await settings.getByRole('button',{name:'Token budget settings',exact:true}).click();
  let budget=settings.getByRole('textbox',{name:'Token budget',exact:true});
  let translateBudget=settings.getByRole('textbox',{name:'Polish / translation budget',exact:true});
  let otherBudget=settings.getByRole('textbox',{name:'Other tasks budget',exact:true});
  let domainBudget=settings.getByRole('textbox',{name:'Domain knowledge budget',exact:true});
  let styleBudget=settings.getByRole('textbox',{name:'Writing style budget',exact:true});
  await expect(budget).toHaveValue('900');
  await expect(translateBudget).toHaveValue('500');
  await expect(otherBudget).toHaveValue('1.5k');
  await expect(domainBudget).toHaveValue('1.6w');
  await expect(styleBudget).toHaveValue('1.6w');
  await budget.fill('1250');
  await budget.blur();
  await expect(budget).toHaveValue('1.25k');
  await translateBudget.fill('420');
  await translateBudget.blur();
  await otherBudget.fill('1300');
  await otherBudget.blur();
  await domainBudget.fill('700');
  await domainBudget.blur();
  await styleBudget.fill('1M');
  await styleBudget.blur();
  await page.keyboard.press('Escape');
  await expect(settings).toHaveCount(0);
  await page.getByRole('button',{name:'Settings',exact:true}).click();
  settings=page.getByRole('dialog');
  await settings.getByRole('button',{name:'Token budget settings',exact:true}).click();
  budget=settings.getByRole('textbox',{name:'Token budget',exact:true});
  translateBudget=settings.getByRole('textbox',{name:'Polish / translation budget',exact:true});
  otherBudget=settings.getByRole('textbox',{name:'Other tasks budget',exact:true});
  domainBudget=settings.getByRole('textbox',{name:'Domain knowledge budget',exact:true});
  styleBudget=settings.getByRole('textbox',{name:'Writing style budget',exact:true});
  await expect(budget).toHaveValue('1.25k');
  await expect(translateBudget).toHaveValue('420');
  await expect(otherBudget).toHaveValue('1.3k');
  await expect(domainBudget).toHaveValue('700');
  await expect(styleBudget).toHaveValue('1M');
  await page.keyboard.press('Escape');
  await expect(settings).toHaveCount(0);
  await domain.click();
  await expect(d.getByRole('button',{name:/Domain knowledge/})).toHaveAttribute('aria-pressed','true');
  await expect(d.getByRole('textbox',{name:/Token budget/})).toHaveCount(0);
  const pdf=manuscripts.pdf('paper',(await settle()).key);
  await d.locator('input[accept*=".pdf"]').setInputFiles([{name:'main.pdf',mimeType:'application/pdf',buffer:fs.readFileSync(pdf)}]);
  await d.locator('.kn-link').first().click({timeout:15000});
  await expect(d.locator('pre').last()).toContainText('Stable operation');
  const sources=path.join(process.env.PAPILOT_DATA,'knowledge','sources');
  const markdown=fs.readdirSync(sources).map(h=>path.join(sources,h,'source.md'));
  assert.equal(markdown.length,1);
  assert.match(fs.readFileSync(markdown[0],'utf8'),/Stable operation/);
  await d.locator('textarea').last().fill('rolling bearing K91');
  await d.getByRole('button',{name:'Save',exact:true}).last().click();
  await expect(d.getByText(/Local.*Edited/)).toBeVisible();
  await d.getByText('Edit prompts').click();
  await d.getByLabel('domain-learn',{exact:true}).fill('Show definitions.');
  await d.getByRole('button',{name:'Save',exact:true}).first().click();
  await expect(d.getByText('Show definitions.',{exact:true}).last()).toBeAttached();
  await expect(d.locator('fieldset')).toBeEnabled();
  await d.getByText('Edit prompts', { exact: true }).click();
  await d.getByText('source.md', { exact: true }).click();
  await expect(d.locator('pre').last()).toBeVisible();
  await d.evaluate(el => { el.scrollTop = 0; });
  await d.screenshot({ animations: 'disabled', path: 'test-results/writing-libraries.png' });
  await shot('knowledge-desktop');
  await page.setViewportSize({width:390,height:844});
  await page.emulateMedia({colorScheme:'dark'});
  await shot('knowledge-narrow');
  assert(await d.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await page.keyboard.press('Escape');
  await expect(d).toHaveCount(0);
  await page.setViewportSize({width:1600,height:900});
  // Exercise the connected-folder controls with a disposable vault.
  const vault = path.join(temp, 'paper-vault'), note = path.join(vault, 'terminology.md');
  fs.mkdirSync(vault);
  fs.writeFileSync(note, 'A [[bearing|rolling bearing]] from the vault.');
  await domain.click();
  const add = d.locator('details').filter({ has: page.locator('summary').filter({ hasText: /^Add sources$/ }) });
  if (!await add.evaluate(el => el.open)) await add.locator('summary').first().click();
  await expect(d.getByRole('button', { name: 'Zotero', exact: true })).toBeVisible();
  await d.getByText('Obsidian vault folder', { exact: true }).click();
  await d.getByRole('textbox', { name: 'Vault folder', exact: true }).fill(vault);
  await d.getByRole('button', { name: 'Use', exact: true }).click();
  await expect(d.getByText(fs.realpathSync(vault), { exact: true })).toBeVisible();
  const check = d.getByRole('button', { name: 'Check updates', exact: true });
  const updates = d.locator('.kn-sync');
  await check.click();
  await updates.getByRole('checkbox', { name: /Added.*terminology\.md/ }).check();
  await updates.getByRole('button', { name: 'Apply selected changes (1)' }).click();
  await expect(updates).toHaveCount(0);
  const edited = 'A rolling bearing after a local edit.';
  fs.writeFileSync(note, edited);
  await check.click();
  await expect(updates.getByRole('checkbox', { name: /Modified.*terminology\.md/ })).toBeChecked();
  await updates.getByRole('button', { name: 'Apply selected changes (1)' }).click();
  await expect(updates).toHaveCount(0);
  assert.equal(fs.readFileSync(note, 'utf8'), edited);
  assert.ok(fs.readdirSync(sources).some(h => fs.readFileSync(path.join(sources, h, 'source.md'), 'utf8').includes(edited)));
  // Same vault name and note path, different folder. The second note
  // must be offered as an unchecked addition, never a preselected update.
  const second = path.join(temp, 'other', 'paper-vault');
  fs.mkdirSync(second, { recursive: true });
  const privateNote = path.join(second, 'terminology.md');
  fs.writeFileSync(privateNote, 'A private definition.');
  const connect = async folder => {
    await d.getByRole('textbox', { name: 'Vault folder', exact: true }).fill(folder);
    await d.getByRole('button', { name: 'Use', exact: true }).click();
    await expect(d.getByText(fs.realpathSync(folder), { exact: true })).toBeVisible();
    await check.click();
  };
  await connect(second);
  const newNote = updates.getByRole('checkbox', { name: /Added.*terminology\.md/ });
  await expect(newNote).toBeVisible();
  await expect(newNote).not.toBeChecked();
  await newNote.check();
  await updates.getByRole('button', { name: 'Apply selected changes (1)' }).click();
  await expect(updates).toHaveCount(0);
  await connect(vault);
  await expect(updates.getByText('No source changes.', { exact: true })).toBeVisible();
  assert.equal(fs.readFileSync(privateNote, 'utf8'), 'A private definition.');
  assert.equal(fs.readFileSync(note, 'utf8'), edited);
  assert.equal(fs.readFileSync(path.join(root,'main.tex'),'utf8'),mainSource);
  assert.deepEqual(errors,[]);
  console.log('Knowledge panel, PDF import, budgets, prompt, notes, selective Obsidian refresh and vault switching passed.');
} catch(error) {
  await shot('knowledge-failure').catch(()=>{});
  throw error;
} finally {
  await browser.close(); await server.close(); await reviewServer.close(); await engine.close();
  await manuscripts.stop(); updates.close(); workspace.close(); store.close(); fs.rmSync(temp,{recursive:true,force:true,maxRetries:5,retryDelay:100});
}
