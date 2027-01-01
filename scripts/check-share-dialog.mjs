// Share for review in the real workspace: a real LaTeX build, the app's own
// share routes and the fake share service in development mode. Drives the
// dialog through the desktop's Connect sign-in, creating a link whose upload
// fails and is retried, reviewers sending comments, another document's link, a
// reviewer's edit to a note the author changed, a newer PDF becoming the
// link's next version (uploading, failed, out of storage, retried), a PDF that
// does not compile, a link of its own for the PDF shown, a sync error,
// stopping (with where keyboard focus goes) and a paper that does not compile,
// at desktop and phone sizes in light and dark themes.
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
      await page.route(url => url.pathname === '/api/state', async route => {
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
        ? route.fulfill({ json: { shares: [], available: true, development: false } }) : route.fallback());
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
      // The account's name goes to reviewers, so the form says which name.
      await expect(dialog.getByText('Reviewers see it as shared by Ada Author.')).toBeVisible();
      await shot('signed-in');
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      await page.unrouteAll({ behavior: 'wait' });
      await page.reload();

      // Creating a link: the form, then the request while it is on its way.
      await open();
      const title = dialog.getByLabel('Title reviewers see');
      await expect(title).toHaveValue('Methods for careful review');
      // How long the link works is one of three periods, all in view: a radio group that the arrow keys walk.
      const periods = dialog.getByRole('group', { name: 'Link works for' });
      await expect(periods.getByRole('radio')).toHaveCount(3);
      await expect(periods.getByRole('radio', { name: '30 days' })).toBeChecked();
      await periods.getByRole('radio', { name: '30 days' }).focus();
      await page.keyboard.press('ArrowLeft');
      await expect(periods.getByRole('radio', { name: '7 days' })).toBeChecked();
      await expect(periods.getByRole('radio', { name: '7 days' })).toBeFocused();
      // Each period takes a press anywhere in its part of the row, which is 44px tall on a touch screen.
      const targets = await periods.getByRole('radio').evaluateAll(inputs => inputs.map(input => input.offsetHeight));
      assert.deepEqual(targets, Array(3).fill(profile.mobile ? 44 : 28), 'each period is as tall as its row');
      // Where the PDF and comments are kept is said before the link exists.
      await expect(dialog.getByText(/stored on Papilot’s servers without end-to-end encryption/)).toBeVisible();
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
      const firstLink = dialog.getByRole('group', { name: 'Methods for careful review' });
      await expect(firstLink.getByText('The PDF has not finished uploading.')).toBeVisible();
      // The link works for the period chosen.
      const made = [...paper.shares.shares.values()][0];
      assert.equal(Math.round((Date.parse(made.expiresAt) - Date.parse(made.createdAt)) / 86_400_000), 7, 'the link works for the 7 days chosen');
      await expect(dialog.getByRole('button', { name: 'Copy link' })).toHaveCount(0);
      await expect(dialog.getByRole('alert')).toContainText('busy');
      await shot('upload-failed');
      await firstLink.getByRole('button', { name: 'Retry upload' }).click();
      const link = firstLink.getByLabel('Link', { exact: true });
      await expect(link).toHaveValue(new RegExp(`^${paper.shares.origin}/#`));
      await expect(dialog.getByRole('alert')).toHaveCount(0);
      const linkUrl = await link.inputValue();
      const [share] = paper.shares.shares.values();
      assert.deepEqual(share.versions.map(version => [version.version, version.pdf.pageCount]), [[1, 1]], 'creating a link uploads the PDF shown as its first version');
      assert.ok(Date.parse(share.expiresAt) - Date.now() < 8 * 86_400_000, 'the chosen expiry reaches the service');
      await firstLink.getByRole('button', { name: 'Copy link' }).click();
      await expect(firstLink.getByRole('status')).toHaveText('Link copied');
      // The button is named for what it shows.
      await expect(firstLink.getByRole('button', { name: 'Copied', exact: true })).toBeFocused();
      await expect(firstLink.getByRole('button', { name: 'Copy link' })).toBeVisible();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), linkUrl);
      // The link can also be opened from here, in a tab of its own that cannot reach back into the workspace.
      const openLink = firstLink.getByRole('link', { name: /^Open\b/ });
      await expect(openLink).toHaveAttribute('href', linkUrl);
      await expect(openLink).toHaveAttribute('rel', 'noopener noreferrer');
      const [opened] = await Promise.all([page.waitForEvent('popup'), openLink.click()]);
      assert.equal(opened.url(), linkUrl, 'the new tab is the link reviewers get');
      assert.equal(await opened.evaluate(() => window.opener), null);
      await opened.close();
      await expect(firstLink.getByText(/^Shared /)).toBeVisible();
      // The PDF shown is the one shared: nothing more to share, and a link with one PDF has no version to name.
      await expect(dialog.getByRole('button', { name: 'Update shared PDF' })).toHaveCount(0);
      await expect(dialog.getByRole('button', { name: 'New link for this PDF' })).toHaveCount(0);
      await expect(dialog.getByRole('button', { name: 'Create link' })).toHaveCount(0);
      await expect(firstLink.getByText(/^Version \d/)).toHaveCount(0);

      // Reviewers comment in their browsers. Until one sends, the author sees nothing of them: no name, no count.
      const token = FakeShareServer.token(linkUrl);
      const ada = await new FakeReviewer(paper.shares, token).join('Ada Lovelace');
      const grace = await new FakeReviewer(paper.shares, token).join('Grace Hopper');
      const first = await ada.comment({ page: 0, rect: [0.2, 0.2, 0.5, 0.23], body: 'Say which reviewers you mean.' });
      await ada.comment({ page: 0, rect: [0.2, 0.3, 0.5, 0.33], body: 'This paragraph could be shorter.' });
      await grace.comment({ page: 0, rect: [0.2, 0.4, 0.4, 0.42], body: 'Typo here.' });
      const reviewers = firstLink.getByRole('list', { name: 'Reviewers' });
      await firstLink.getByRole('button', { name: 'Check now' }).click();
      await expect(firstLink.getByText(/^Checked for comments/)).toBeVisible();
      await expect(reviewers).toHaveCount(0);
      assert.equal(paper.runtime.store.annotations('paper').filter(note => note.share).length, 0, 'nothing unsent is a note');
      // They send; checking brings their comments in as notes.
      await ada.send();
      await grace.send();
      // Ada signed in: the author sees the verified address of her account with her name.
      paper.shares.account([...paper.shares.shares.keys()][0], ada.participantId, 'ada.lovelace@example.org');
      await firstLink.getByRole('button', { name: 'Check now' }).click();
      await expect(reviewers.getByRole('listitem')).toHaveCount(2);
      await expect(reviewers.getByRole('listitem').filter({ hasText: 'Ada Lovelace' })).toContainText('2 comments');
      await expect(reviewers.getByRole('listitem').filter({ hasText: 'Ada Lovelace' })).toContainText('ada.lovelace@example.org');
      // The address is behind a mark of its own, which a name cannot make.
      await expect(reviewers.getByRole('img', { name: 'Signed in as ada.lovelace@example.org' })).toBeVisible();
      await expect(reviewers.getByRole('listitem').filter({ hasText: 'Grace Hopper' })).not.toContainText('@');
      await expect(reviewers.getByRole('listitem').filter({ hasText: 'Grace Hopper' }).getByRole('img')).toHaveCount(0);
      // Each reviewer has the initials and color their notes carry on the paper behind the dialog.
      for (const [name, initials] of [['Ada Lovelace', 'AL'], ['Grace Hopper', 'GH']]) {
        const avatar = reviewers.getByRole('listitem').filter({ hasText: name }).locator('.note-author-avatar');
        await expect(avatar).toHaveText(initials);
        const onPaper = page.locator('.note-tag[data-author] .note-author-avatar', { hasText: initials }).first();
        await expect(onPaper).toBeAttached();
        const color = element => getComputedStyle(element).backgroundColor;
        assert.equal(await avatar.evaluate(color), await onPaper.evaluate(color), `${name} has one color in the dialog and on the paper`);
      }
      await expect(firstLink.getByText(/^Checked for comments/)).toBeVisible();
      // The button was disabled while it checked; focus is back on it, not on the heading.
      await expect(firstLink.getByRole('button', { name: 'Check now' })).toBeFocused();
      const imported = () => paper.runtime.store.annotations('paper').filter(note => note.share);
      assert.equal(imported().length, 3, 'each comment is a note');
      assert.equal(imported().find(note => note.comment === 'Typo here.')?.author?.name, 'Grace Hopper');
      assert.equal(imported().find(note => note.comment === 'This paragraph could be shorter.')?.author?.email, 'ada.lovelace@example.org');
      await shot('active-reviewers');

      // Another document of the paper has its own link: named, never offered for copying here.
      await page.route('**/api/projects/paper/shares', async route => {
        if (route.request().method() !== 'GET') return route.fallback();
        const response = await route.fetch(), body = await response.json();
        const other = { ...body.shares[0], shareId: 'shr_other', document: 'appendix/main.tex', title: 'Appendix draft', linkUrl: 'https://share.papilot.ai/#other' };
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

      // The author rewrites a reviewer's note; the reviewer's later edit
      // arrives as a note of its own, and the author's text stays.
      const note = imported().find(item => item.share.commentId === first.body.commentId);
      paper.runtime.store.saveAnnotation({ ...note, comment: 'Say which reviewers you mean (done).' });
      await ada.edit(first.clientId, 'Say which reviewers, and how many.');
      await ada.send();
      await firstLink.getByRole('button', { name: 'Check now' }).click();
      await expect.poll(() => imported().length).toBe(4);
      assert.equal(paper.runtime.store.findAnnotation('paper', note.id)?.comment, 'Say which reviewers you mean (done).');
      assert.ok(imported().some(item => item.comment === 'Say which reviewers, and how many.' && item.author?.name === 'Ada Lovelace'));
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();

      // The author writes on. The link says that the PDF here is not the one it shares, and can take it as its next version.
      const intro = path.join(paper.root, 'paper/sections/intro.tex');
      fs.appendFileSync(intro, '\nA sentence added after sharing.\n');
      await paper.rebuild();
      await page.reload();
      await open();
      await expect(firstLink.getByText('The PDF here differs from the shared one.')).toBeVisible();
      const update = firstLink.getByRole('button', { name: 'Update shared PDF' });
      // What updating does is said beside the button, and is the button's description with the link it is on.
      const promise = 'The link stays the same and reviewers keep their comments. Anyone with the link can still open earlier versions until the link ends.';
      await expect(firstLink.getByText(promise)).toBeVisible();
      await expect(update).toHaveAccessibleDescription(`Methods for careful review The PDF here differs from the shared one. ${promise}`);
      // A link of its own is the quieter way: a plain button after the links.
      const separate = dialog.getByRole('button', { name: 'New link for this PDF' });
      await expect(separate).toBeVisible();
      assert.ok((await separate.boundingBox()).y > (await firstLink.boundingBox()).y + (await firstLink.boundingBox()).height - 1, 'the other way comes after the link');
      assert.equal(await separate.evaluate(element => getComputedStyle(element).backgroundColor), 'rgba(0, 0, 0, 0)', 'and is the quieter of the two');
      await shot('newer-pdf');
      // The upload fails: the link keeps sharing the version before, and the same button, still focused, retries.
      let sent;
      const sending = new Promise(resolve => { sent = resolve; });
      await page.route('**/api/projects/paper/shares/*/versions', async route => { await sending; await route.fallback(); });
      paper.shares.fault('PUT', /\/pdf$/, 'fail', { status: 503 });
      await update.click();
      await expect(firstLink.getByText('Uploading the PDF…')).toBeVisible();
      await expect(update).toBeDisabled();
      await shot('updating');
      sent();
      await page.unroute('**/api/projects/paper/shares/*/versions');
      await expect(firstLink.getByText('The newer PDF has not finished uploading. Reviewers still see version 1.')).toBeVisible();
      await expect(firstLink.getByRole('alert')).toContainText('busy');
      const retry = firstLink.getByRole('button', { name: 'Retry upload' });
      await expect(retry).toBeFocused();
      await expect(update).toHaveCount(0);
      await expect(link).toHaveValue(linkUrl);
      assert.equal(share.versions.length, 1, 'the service has no second version yet');
      await shot('update-failed');
      // The account's storage is full: the link says what to do about it.
      const room = paper.shares.storageLimit;
      paper.shares.storageLimit = 1;
      await retry.click();
      await expect(firstLink.getByRole('alert')).toHaveText('Your shared PDFs have reached the storage limit (1 GB). Stop sharing links you no longer need: their PDFs are deleted 30 days after a link ends.');
      await expect(retry).toBeFocused();
      await shot('update-quota');
      paper.shares.storageLimit = room;
      // Retried, the PDF is the link's second version: the same link, which now names its version.
      await retry.click();
      await expect(firstLink.getByText('Version 2', { exact: true })).toBeVisible();
      await expect(firstLink.getByText('The PDF here differs from the shared one.')).toHaveCount(0);
      await expect(dialog.getByRole('alert')).toHaveCount(0);
      await expect(retry).toHaveCount(0);
      await expect(separate).toHaveCount(0);
      await expect(link).toHaveValue(linkUrl);
      assert.deepEqual(share.versions.map(version => version.version), [1, 2]);
      assert.notEqual(share.versions[1].pdf.sha256, share.versions[0].pdf.sha256, 'the second version is the newer PDF');
      // The button left with its message: focus stays in the dialog, on its heading.
      await expect(dialog.getByRole('heading', { name: 'Share for review' })).toBeFocused();
      // Reviewers keep their comments: the three that were sent are still counted.
      await expect(reviewers.getByRole('listitem').filter({ hasText: 'Ada Lovelace' })).toContainText('2 comments');
      await shot('updated');

      // The author writes on behind the open dialog: once the PDF there is the next draft, the link says so.
      fs.appendFileSync(intro, '\nAnother sentence, for the next draft.\n');
      await paper.rebuild();
      await expect(firstLink.getByText('The PDF here differs from the shared one.')).toBeVisible({ timeout: 20_000 });
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();

      // A PDF that does not compile is no version: the link says what to do first.
      const draft = fs.readFileSync(intro, 'utf8');
      fs.appendFileSync(intro, '\n\\input{no-such-file}\n');
      assert.equal((await paper.runtime.manuscripts.runBuild('paper', paper.root, { wait: true }))?.status, 'failed');
      await page.reload();
      await open();
      await expect(firstLink.getByText('The PDF here differs from the shared one.')).toBeVisible();
      await expect(firstLink.getByText('The paper did not compile. Fix the errors, then share it.')).toBeVisible();
      await expect(update).toBeDisabled();
      await expect(separate).toHaveCount(0);
      await shot('update-build-failed');
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      fs.writeFileSync(intro, draft);
      const newer = await paper.rebuild();
      await page.reload();
      await open();
      await expect(update).toBeEnabled();

      // The PDF shown can also get a link of its own; the earlier link keeps its versions.
      // Closing the form returns focus to the button that opened it.
      await separate.click();
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await expect(separate).toBeFocused();
      await separate.click();
      await expect(separate).toHaveCount(0);
      await dialog.getByLabel('Title reviewers see').fill('Second draft');
      await shot('another-link');
      await dialog.getByRole('button', { name: 'Create link' }).click();
      const secondLink = dialog.getByRole('group', { name: 'Second draft' });
      await expect(secondLink.getByLabel('Link', { exact: true })).toHaveValue(new RegExp(`^${paper.shares.origin}/#`));
      await expect(dialog.getByRole('button', { name: 'Create link' })).toHaveCount(0);
      const remote = [...paper.shares.shares.values()];
      assert.equal(remote.length, 2);
      assert.deepEqual(remote.map(item => item.versions.length), [2, 1]);
      assert.notEqual(remote[1].versions[0].pdf.sha256, remote[0].versions[1].pdf.sha256, 'the new link shares the newer PDF');
      assert.notEqual(await secondLink.getByLabel('Link', { exact: true }).inputValue(), linkUrl);
      assert.ok(newer);
      // The new link shares the PDF shown; the earlier one still offers to take it, and no third link is offered.
      await expect(secondLink.getByRole('button', { name: 'Update shared PDF' })).toHaveCount(0);
      await expect(update).toBeVisible();
      await expect(separate).toHaveCount(0);
      await shot('two-links');

      // The service fails while checking: the error stays on the links until a check succeeds.
      paper.shares.fault('GET', /\/changes$/, 'fail', { status: 503, times: 2 });
      await firstLink.getByRole('button', { name: 'Check now' }).click();
      await expect(firstLink.getByRole('alert')).toBeVisible();
      await expect(firstLink.getByRole('button', { name: 'Check now' })).toBeFocused();
      await shot('error');
      await firstLink.getByRole('button', { name: 'Check now' }).click();
      await expect(dialog.getByRole('alert')).toHaveCount(0);

      // Stopping a link after a confirmation; the other keeps working.
      const stop = await firstLink.getByRole('button', { name: 'Stop sharing' }).boundingBox();
      await firstLink.getByRole('button', { name: 'Stop sharing' }).click();
      const confirm = dialog.getByRole('group', { name: 'Stop sharing “Methods for careful review”?' });
      await expect(confirm).toBeVisible();
      await expect(confirm.getByRole('button', { name: 'Cancel' })).toBeFocused();
      // A second click where "Stop sharing" was must not confirm it: the confirming button is at the other end of its row.
      const confirming = await confirm.getByRole('button', { name: 'Stop sharing' }).boundingBox();
      assert.ok(confirming.x + confirming.width <= stop.x, `${profile.name}: the confirming button can appear under the pointer`);
      await shot('confirm-stop');
      // Esc and Cancel leave the confirmation, not the dialog, and focus returns to the button that opened it.
      await page.keyboard.press('Escape');
      await expect(confirm).toHaveCount(0);
      await expect(dialog).toBeVisible();
      await expect(firstLink.getByRole('button', { name: 'Stop sharing' })).toBeFocused();
      await page.keyboard.press('Enter');
      await confirm.getByRole('button', { name: 'Cancel' }).click();
      await expect(firstLink.getByRole('button', { name: 'Stop sharing' })).toBeFocused();
      // While the other link is being checked, Esc still leaves only the confirmation.
      await firstLink.getByRole('button', { name: 'Stop sharing' }).click();
      let checked;
      const checking = new Promise(resolve => { checked = resolve; });
      await page.route('**/api/projects/paper/shares/sync', async route => { await checking; await route.fallback(); });
      await secondLink.getByRole('button', { name: 'Check now' }).click();
      await expect(secondLink.getByRole('button', { name: 'Checking…' })).toBeDisabled();
      await page.keyboard.press('Escape');
      await expect(confirm).toHaveCount(0);
      await expect(dialog).toBeVisible();
      checked();
      await page.unroute('**/api/projects/paper/shares/sync');
      await expect(secondLink.getByRole('button', { name: 'Check now' })).toBeFocused();
      await firstLink.getByRole('button', { name: 'Stop sharing' }).click();
      await confirm.getByRole('button', { name: 'Stop sharing' }).click();
      const earlier = dialog.getByRole('region', { name: 'Earlier links' });
      await expect(earlier.locator('.share-facts').first()).toHaveText(/^Stopped\s*3 comments$/);
      assert.equal(share.status, 'revoked');
      assert.equal(remote[1].status, 'active');
      await expect(secondLink).toBeVisible();
      // The stopped link left the list: focus stays in the dialog, on its heading.
      await expect(dialog.getByRole('heading', { name: 'Share for review' })).toBeFocused();
      await secondLink.getByRole('button', { name: 'Stop sharing' }).click();
      await dialog.getByRole('group', { name: 'Stop sharing “Second draft”?' }).getByRole('button', { name: 'Stop sharing' }).click();
      await expect(earlier.getByRole('listitem')).toHaveCount(2);
      // With no link left, the form for a new one is back, and focus is in it.
      await expect(dialog.getByRole('button', { name: 'Create link' })).toBeVisible();
      await expect(dialog.getByLabel('Title reviewers see')).toBeFocused();
      await shot('ended');

      // A paper that does not compile has nothing to wait for: the form says what to do.
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      fs.appendFileSync(path.join(paper.root, 'paper/sections/intro.tex'), '\n\\input{no-such-file}\n');
      assert.equal((await paper.runtime.manuscripts.runBuild('paper', paper.root, { wait: true }))?.status, 'failed');
      await page.reload();
      await open();
      await expect(dialog.getByText('The paper did not compile. Fix the errors, then share it.')).toBeVisible();
      await expect(dialog.getByRole('button', { name: 'Create link' })).toBeDisabled();
      await shot('build-failed');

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
