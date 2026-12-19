// Share for review in the real workspace: a real LaTeX build, the app's own
// share routes and the fake share service in development mode. Drives the
// dialog through the desktop's Connect sign-in, creating a link whose first
// upload fails and is retried, reviewers commenting, another document's link,
// reviewer edits to notes the author changed (applied, stale and sent), a
// newer PDF, a sync error and stopping, at desktop and phone sizes in light
// and dark themes.
//   node --import tsx scripts/check-share-dialog.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, expect } from './playwright.mjs';
import { readyRequirements } from './required-tools-fixture.mjs';
import { buildApp, gitQueue } from '../src/server/app.ts';
import { createRuntime } from '../src/server/runtime.ts';
import { FakeReviewer, FakeShareServer } from '../tests/fixtures/share-server.ts';

const out = path.resolve('test-results/share-dialog');
fs.mkdirSync(out, { recursive: true });

async function startPaper() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-share-ui-'));
  const root = path.join(base, 'repo'), data = path.join(base, 'data');
  fs.mkdirSync(path.join(root, 'paper/sections'), { recursive: true });
  fs.mkdirSync(data);
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', ...args], { encoding: 'utf8' });
  git('init', '-q');
  fs.mkdirSync(path.join(root, '.git/papilot'), { recursive: true });
  fs.writeFileSync(path.join(root, '.git/papilot/settings.json'), JSON.stringify({ main: 'paper/main.tex', engine: 'pdflatex' }));
  fs.writeFileSync(path.join(root, 'paper/main.tex'), '\\documentclass{article}\n\\begin{document}\n\\section{Introduction}\n\\input{sections/intro}\n\\end{document}\n');
  fs.writeFileSync(path.join(root, 'paper/sections/intro.tex'), 'Reviewers mark the zebra sentence and the author reads their notes.\n\nA final paragraph closes the introduction.\n');
  git('add', '-A'); git('commit', '-qm', 'Paper');
  const shares = await new FakeShareServer().start();
  const runtime = await createRuntime(data);
  runtime.store.saveProject({ id: 'paper', name: 'Methods for careful review', path: root, createdAt: 1 });
  const build = await runtime.manuscripts.runBuild('paper', root, { wait: true });
  assert.equal(build?.status, 'ready', build?.error);
  const listener = { kind: 'local', port: 0, publicOrigin: '', owner: '' };
  const app = await buildApp({ ...runtime, listener, csrf: 'share-ui-csrf', serialGit: gitQueue(), dist: path.resolve('dist'), version: 'test',
    systemRequirements: async () => readyRequirements, shares: { development: shares.origin } });
  await app.listen({ host: '127.0.0.1', port: 0 });
  listener.port = app.server.address().port;
  return {
    origin: `http://127.0.0.1:${listener.port}`, root, shares, runtime,
    async rebuild() {
      const next = await runtime.manuscripts.runBuild('paper', root, { wait: true });
      assert.equal(next?.status, 'ready', next?.error);
      return next.key;
    },
    async close() {
      await app.close();
      runtime.workspace.close();
      runtime.store.close();
      await shares.close();
      fs.rmSync(base, { recursive: true, force: true });
    },
  };
}

// A desktop install: Connect configured with a production key on a loopback origin.
const CONNECT = {
  enabled: true, environmentId: 'env_share_check', label: 'Share check', clerkPublishableKey: 'pk_live_Y2xlcmsucGFwaWxvdC5haSQ', clerkJwtTemplate: 'papilot-relay',
  relayUrl: 'https://relay.papilot.ai', hostedAppUrl: '', linked: false, linkRevoked: false, cloudUserId: null, linkedAt: null, tunnelUrl: null, tunnelHostname: null,
  activeSessions: 0, tunnel: { state: 'stopped', pid: null, protocol: null, readyConnections: 0, tunnelId: null, tunnelName: null, error: null, cloudflared: { available: false, executablePath: null, source: null, version: null } },
};
const USER = { id: 'user_share', name: 'Ada Author', email: 'author@example.edu', imageUrl: '' };

const profiles = [
  { name: 'desktop-light', theme: 'light', viewport: { width: 1280, height: 860 }, mobile: false },
  { name: 'desktop-dark', theme: 'dark', viewport: { width: 1280, height: 860 }, mobile: false },
  { name: 'phone-light', theme: 'light', viewport: { width: 390, height: 844 }, mobile: true },
  { name: 'phone-dark', theme: 'dark', viewport: { width: 390, height: 844 }, mobile: true },
];

const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const shots = [];
try {
  for (const profile of profiles) {
    const paper = await startPaper();
    const context = await browser.newContext({ locale: 'en-US', reducedMotion: 'reduce', viewport: profile.viewport, isMobile: profile.mobile, hasTouch: profile.mobile,
      permissions: ['clipboard-read', 'clipboard-write'] });
    const page = await context.newPage();
    await page.addInitScript(theme => {
      localStorage.setItem('papilot:language', 'en');
      localStorage.setItem('papilot:theme', theme);
      localStorage.setItem('papilot:project', 'paper');
      localStorage.setItem('papilot:task', '');
      // The sign-in page opens in the author's browser, not in this check.
      window.open = () => null;
    }, profile.theme);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const dialog = page.getByRole('dialog', { name: 'Share for review' });
    const shot = async state => {
      await page.evaluate(() => document.fonts.ready);
      const file = path.join(out, `${state}-${profile.name}.png`);
      await page.screenshot({ path: file, animations: 'disabled' });
      shots.push(file);
    };
    const open = async () => {
      await page.getByRole('button', { name: 'Share', exact: true }).click();
      await page.getByRole('menuitem', { name: /^Share for review/ }).click();
      await expect(dialog).toBeVisible();
    };
    try {
      // Signed out on the desktop: Connect signs in with Clerk's device flow,
      // whose code the dialog shows itself (the Connect settings seam).
      let signedIn = false, polls = 0;
      await page.route('**/api/state', async route => {
        const response = await route.fetch(), text = await response.text();
        // A long poll that found nothing new answers without a body.
        if (!response.ok() || !text) return route.fulfill({ response });
        await route.fulfill({ response, json: { ...JSON.parse(text), connect: CONNECT } });
      });
      await page.route('https://relay.papilot.ai/**', route => route.fulfill({ json: { environments: [] } }));
      await page.route('**/api/connect/**', route => {
        const pathname = new URL(route.request().url()).pathname;
        if (pathname === '/api/connect/oauth/session') return route.fulfill({ json: { available: true, signedIn, user: signedIn ? USER : null } });
        if (pathname === '/api/connect/oauth/device/start') return route.fulfill({ json: { flowId: 'flow_1', userCode: 'WXYZ-2468', verificationUri: 'https://accounts.papilot.ai/device', verificationUriComplete: 'https://accounts.papilot.ai/device?user_code=WXYZ-2468', expiresAt: new Date(Date.now() + 300_000).toISOString(), intervalSeconds: 2 } });
        if (pathname === '/api/connect/oauth/device/poll') {
          polls += 1;
          // The first poll waits for the author to approve in the browser.
          if (polls === 1) return route.fulfill({ json: { status: 'pending', intervalSeconds: 2 } });
          signedIn = true;
          return route.fulfill({ json: { status: 'authorized', user: USER } });
        }
        if (pathname === '/api/connect/oauth/token') return route.fulfill({ json: { token: 'oat_demo_token' } });
        return route.fulfill({ json: {} });
      });
      await page.route('**/api/projects/paper/shares', route => route.request().method() === 'GET'
        ? route.fulfill({ json: { shares: [], available: true, development: false, deferred: [] } }) : route.fallback());
      await page.goto(paper.origin);
      await open();
      await expect(dialog.getByText('Sign in to Papilot Connect to create a review link.')).toBeVisible();
      await shot('signed-out');
      await dialog.getByRole('button', { name: 'Sign in' }).click();
      await expect(dialog.getByText('WXYZ-2468')).toBeVisible();
      await shot('signing-in');
      // Approved: the dialog moves on to creating the link.
      await expect(dialog.getByLabel('Title reviewers see')).toBeVisible({ timeout: 15_000 });
      assert.ok(polls >= 2, 'the dialog waited for the sign-in to be approved');
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      await page.unrouteAll({ behavior: 'wait' });
      await page.reload();

      // Creating a link: the form, then the request while it is on its way.
      await open();
      const title = dialog.getByLabel('Title reviewers see');
      await expect(title).toHaveValue('Methods for careful review');
      await dialog.getByLabel('Link works for').selectOption('7');
      await shot('create');
      let release;
      const held = new Promise(resolve => { release = resolve; });
      await page.route('**/api/projects/paper/shares', async route => {
        if (route.request().method() === 'POST') await held;
        await route.fallback();
      });
      // The first upload fails: the link exists but has nothing to show yet.
      paper.shares.fault('PUT', /\/pdf$/, 'fail', { status: 503 });
      await dialog.getByRole('button', { name: 'Create link' }).click();
      await expect(dialog.getByRole('button', { name: 'Creating link…' })).toBeDisabled();
      await shot('creating');
      release();
      await page.unroute('**/api/projects/paper/shares');
      await expect(dialog.getByText('Send the link once the PDF is uploaded.')).toBeVisible();
      await expect(dialog.getByRole('button', { name: 'Copy link' })).toHaveCount(0);
      await expect(dialog.getByRole('alert')).toContainText('busy');
      await shot('upload-failed');
      await dialog.getByRole('button', { name: 'Retry upload' }).click();
      const link = dialog.getByLabel('Link', { exact: true });
      await expect(link).toHaveValue(/^https:\/\/papilot\.ai\/s\/#/);
      await expect(dialog.getByRole('alert')).toHaveCount(0);
      const linkUrl = await link.inputValue();
      const [share] = paper.shares.shares.values();
      assert.equal(share.snapshots.filter(snapshot => snapshot.status === 'ready').length, 1, 'creating a link publishes the PDF shown');
      assert.ok(Date.parse(share.expiresAt) - Date.now() < 8 * 86_400_000, 'the chosen expiry reaches the service');
      await dialog.getByRole('button', { name: 'Copy link' }).click();
      await expect(dialog.getByRole('status')).toHaveText('Link copied');
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), linkUrl);
      await expect(dialog.getByText(/^Version 1 shared/)).toBeVisible();

      // Reviewers comment in their browsers; checking brings their comments in as notes.
      const token = FakeShareServer.token(linkUrl);
      const ada = await new FakeReviewer(paper.shares, token).join('Ada Lovelace');
      const grace = await new FakeReviewer(paper.shares, token).join('Grace Hopper');
      const first = await ada.comment({ page: 0, rect: [0.2, 0.2, 0.5, 0.23], body: 'Say which reviewers you mean.' });
      const second = await ada.comment({ page: 0, rect: [0.2, 0.3, 0.5, 0.33], body: 'This paragraph could be shorter.' });
      const graceComment = await grace.comment({ page: 0, rect: [0.2, 0.4, 0.4, 0.42], body: 'Typo here.' });
      await dialog.getByRole('button', { name: 'Check now' }).click();
      const reviewers = dialog.getByRole('list', { name: 'Reviewers' });
      await expect(reviewers.getByRole('listitem')).toHaveCount(2);
      await expect(reviewers.getByRole('listitem').filter({ hasText: 'Ada Lovelace' })).toContainText('2 comments');
      await expect(dialog.getByText(/^Checked for comments/)).toBeVisible();
      const imported = () => paper.runtime.store.annotations('paper').filter(note => note.share);
      assert.equal(imported().length, 3, 'each comment is a note');
      assert.equal(imported().find(note => note.comment === 'Typo here.')?.author?.name, 'Grace Hopper');
      await shot('active-reviewers');
      await dialog.locator('summary').click();
      await expect(dialog.getByLabel('Direct link', { exact: true })).toHaveValue(new RegExp(`^${paper.shares.origin}/s/#`));
      await dialog.locator('summary').click();

      // Another document of the paper has its own link: named, never offered for copying here.
      await page.route('**/api/projects/paper/shares', async route => {
        if (route.request().method() !== 'GET') return route.fallback();
        const response = await route.fetch(), body = await response.json();
        const other = { ...body.shares[0], shareId: 'shr_other', document: 'appendix/main.tex', title: 'Appendix draft', linkUrl: 'https://papilot.ai/s/#other', directLinkUrl: 'https://share.papilot.ai/s/#other' };
        await route.fulfill({ response, json: { ...body, shares: [...body.shares, other] } });
      });
      await page.keyboard.press('Escape');
      await open();
      const others = dialog.getByRole('region', { name: 'Links for other documents' });
      await expect(others).toContainText('Appendix draft');
      await expect(others).toContainText('appendix/main.tex');
      await expect(dialog.getByLabel('Link', { exact: true })).toHaveValue(linkUrl);
      await shot('other-documents');
      await page.unroute('**/api/projects/paper/shares');

      // The author edits a reviewer's note; the reviewer's later edit waits for a decision.
      const sync = () => page.evaluate(() => fetch('/api/projects/paper/shares/sync', { method: 'POST', headers: { 'content-type': 'application/json', 'x-papilot-token': 'share-ui-csrf' }, body: '{}' }).then(response => response.status));
      const note = imported().find(item => item.share.commentId === first.body.commentId);
      paper.runtime.store.saveAnnotation({ ...note, comment: 'Say which reviewers you mean (done).' });
      await ada.edit(first.clientId, 'Say which reviewers, and how many.', first.body.revision);
      await dialog.getByRole('button', { name: 'Check now' }).click();
      const changes = dialog.getByRole('region', { name: 'Reviewer changes to notes you edited' });
      await expect(changes).toContainText('Say which reviewers, and how many.');
      await shot('reviewer-change');
      // Meanwhile the reviewer deletes that comment and a background pull brings the deletion.
      await ada.remove(first.clientId, first.body.revision + 1);
      assert.equal(await sync(), 200);
      await changes.getByRole('button', { name: 'Use their text' }).click();
      await expect(dialog.getByRole('alert').first()).toContainText('changed this note meanwhile');
      await expect(changes).toContainText('The reviewer deleted a comment you changed.');
      assert.equal(paper.runtime.store.findAnnotation('paper', note.id)?.comment, 'Say which reviewers you mean (done).', 'the stale decision changed nothing');
      assert.equal(paper.runtime.store.findAnnotation('paper', note.id)?.deletedAt, undefined);
      await shot('decision-stale');
      await changes.getByRole('button', { name: 'Keep my note' }).click();
      await expect(changes).toBeHidden();

      // A note already sent to a task can only be kept.
      const typo = imported().find(item => item.comment === 'Typo here.');
      paper.runtime.store.saveAnnotation({ ...typo, taskId: 'task-sent' });
      await grace.edit(graceComment.clientId, 'Typo: "teh".', graceComment.body.revision);
      await dialog.getByRole('button', { name: 'Check now' }).click();
      await expect(changes).toContainText('This note was sent to a task, so it stays as it is.');
      const use = changes.getByRole('button', { name: 'Use their text' });
      await expect(use).toHaveAttribute('aria-disabled', 'true');
      // It stays focusable, with its reason as its description, and does nothing.
      await use.focus();
      await expect(use).toHaveAccessibleDescription('This note was sent to a task, so it stays as it is.');
      await page.keyboard.press('Enter');
      assert.equal(paper.runtime.store.findAnnotation('paper', typo.id)?.comment, 'Typo here.');
      await shot('decision-sent');
      await changes.getByRole('button', { name: 'Keep my note' }).click();
      await expect(changes).toBeHidden();

      // Applying a current change takes the reviewer's text.
      const shorter = imported().find(item => item.share.commentId === second.body.commentId);
      paper.runtime.store.saveAnnotation({ ...shorter, comment: 'This paragraph could be shorter. (agreed)' });
      await ada.edit(second.clientId, 'Cut this paragraph by half.', second.body.revision);
      await dialog.getByRole('button', { name: 'Check now' }).click();
      await expect(changes).toContainText('Cut this paragraph by half.');
      await changes.getByRole('button', { name: 'Use their text' }).click();
      await expect(changes).toBeHidden();
      assert.equal(paper.runtime.store.findAnnotation('paper', shorter.id)?.comment, 'Cut this paragraph by half.');
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();

      // A newer PDF: the dialog offers to publish it.
      fs.appendFileSync(path.join(paper.root, 'paper/sections/intro.tex'), '\nA sentence added after sharing.\n');
      const newer = await paper.rebuild();
      await page.reload();
      await open();
      const publish = dialog.getByRole('button', { name: 'Publish current PDF' });
      await expect(publish).toBeVisible();
      await shot('publish-available');
      await publish.click();
      await expect(dialog.getByText(/^Version 2 shared/)).toBeVisible();
      await expect(publish).toBeHidden();
      assert.equal(share.snapshots.at(-1).status, 'ready');
      assert.ok(newer);

      // The service fails while checking: the error stays on the share until a check succeeds.
      paper.shares.fault('GET', /\/changes$/, 'fail', { status: 503, times: 1 });
      await dialog.getByRole('button', { name: 'Check now' }).click();
      await expect(dialog.getByRole('alert').first()).toBeVisible();
      await shot('error');
      await dialog.getByRole('button', { name: 'Check now' }).click();
      await expect(dialog.getByRole('alert')).toHaveCount(0);

      // Closing comments, then stopping sharing after a confirmation.
      await dialog.getByRole('button', { name: 'Stop accepting comments' }).click();
      await expect(dialog.getByRole('button', { name: 'Accept comments again' })).toBeVisible();
      assert.equal(share.acceptingComments, false);
      await dialog.getByRole('button', { name: 'Stop sharing' }).click();
      await expect(dialog.getByText('Stop sharing “Methods for careful review”?')).toBeVisible();
      await shot('confirm-stop');
      await dialog.getByRole('button', { name: 'Stop sharing' }).click();
      const earlier = dialog.getByRole('region', { name: 'Earlier links' });
      await expect(earlier.locator('.share-facts').first()).toHaveText(/^Stopped\s*2 comments$/);
      await expect(dialog.getByRole('button', { name: 'Create link' })).toBeVisible();
      assert.equal(share.status, 'revoked');
      await shot('ended');

      assert.deepEqual(errors, []);
    } finally {
      await context.close();
      await paper.close();
    }
  }
} finally {
  await browser.close();
}
console.log(shots.join('\n'));
console.log('Share dialog check passed');
// Builds keep watchers alive; stopping Manuscripts would stop them for the whole process.
process.exit(0);
