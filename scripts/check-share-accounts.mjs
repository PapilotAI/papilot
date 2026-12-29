// Drives the built reviewer viewer (dist-share) in a browser through optional sign-in, against the mock share
// service and stand-in account provider of share-viewer-fixture.mjs: signing in from the first comment, on a second
// device and as a guest who already commented, signing out, and every way of coming back without an account.
// Screenshots go to test-results/share-accounts/.
import assert from 'node:assert/strict';
import path from 'node:path';
import { expect } from './playwright.mjs';
import {
  card, composer, editCard, items, join, leaveAsks, live, nameDialog, paperShown, popover, refocus, reviewerName, startHarness, writeNote,
} from './share-viewer-fixture.mjs';

const { mock, app, urls, origin, browser, problems, screenshots, openTab, desktop, shot, openPaper } = await startHarness('share-accounts');
mock.signIn = true;

const OFFER = 'Sign in or create a Papilot account to edit your comments on any device. The author sees your email address with them.';
// The one way from the name dialog to the provider, whether the reviewer has an account yet or makes one there.
const withAccount = page => nameDialog(page).getByRole('button', { name: 'Continue with an account' });
const signInEntry = page => page.locator('.pdf-reading-notes-head').getByRole('button', { name: 'Sign in', exact: true });
const identity = page => page.getByRole('button', { name: 'Your name and account' });
const hint = page => page.locator('.share-sign-in-hint');
const banner = (page, text) => page.locator('.share-banner', { hasText: text });
const resumed = page => page.locator('.share-resumed');
const stored = (page, key) => page.evaluate(name => localStorage.getItem(name), key);
const address = page => page.evaluate(() => `${location.pathname}${location.search}${location.hash}`);

// A browser that already is a guest of the share. Stored once, so that what the viewer removes stays removed.
async function rememberGuest(page, share, reviewer) {
  await page.goto(`${origin}/`, { waitUntil: 'networkidle' });
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [`papilot-share:${share.shareId}`, JSON.stringify(reviewer)]);
}

// Presses a control that sends the browser to the provider, and waits until the viewer has exchanged its answer.
async function signInWith(page, control) {
  const exchanged = page.waitForResponse(response => new URL(response.url()).pathname === '/api/account/session' && response.request().method() === 'POST');
  await control.click();
  await exchanged;
  await paperShown(page);
}

try {
  // 1. The first comment asks who is commenting, and offers signing in instead. The comment is saved on the way back.
  {
    const TOKEN = 'tok_account_paper_123456';
    const share = mock.addShare(TOKEN, 'shr_account01', 'Papilot: Structured Review Loops for LaTeX Papers');
    const ada = { userId: 'user_ada', name: 'Ada Lovelace', email: 'ada.lovelace@example.org' };
    mock.provider.user = ada;
    const context = await desktop();
    const page = await openTab(context, 'first device');
    await openPaper(page, TOKEN);
    await expect(signInEntry(page)).toBeVisible();
    await expect(hint(page)).toHaveCount(0);
    await shot(page, '01-sign-in-offered');

    await writeNote(page, 'Define the review loop before this paragraph.', [0.3, 0.12]);
    await composer(page).press('Enter');
    await expect(nameDialog(page)).toContainText(OFFER);
    await expect(nameDialog(page).getByLabel('Name')).toBeFocused();
    await shot(page, '02-name-dialog-sign-in');
    assert.equal(await leaveAsks(page), true, 'the comment is not saved yet');
    await signInWith(page, withAccount(page));

    await expect(items(page)).toHaveCount(1);
    await expect(items(page).first()).toContainText('Define the review loop before this paragraph.');
    await expect(reviewerName(page)).toHaveText('Ada Lovelace');
    await expect(nameDialog(page)).toHaveCount(0);
    await expect(resumed(page)).toHaveCount(0);
    assert.equal(await address(page), `/#${TOKEN}`, 'the link is back in the address, without the provider\'s answer');
    const member = share.members.get(ada.userId);
    assert.ok(member, 'the account has a participant');
    assert.deepEqual(live(share).map(comment => [comment.participantId, comment.body]), [[member.participantId, 'Define the review loop before this paragraph.']]);
    assert.equal(share.participants.size, 0, 'no guest was made on the way');
    assert.equal(mock.exchanges, 1);
    const asked = mock.provider.requests.at(-1);
    assert.deepEqual([asked.redirect_uri, asked.scope, asked.response_type, asked.code_challenge_method], [`${origin}/`, 'openid profile email', 'code', 'S256']);
    assert.equal(await page.evaluate(() => sessionStorage.getItem('papilot-share:sign-in')), null, 'the trip is used once');
    assert.deepEqual(Object.keys(JSON.parse(await stored(page, 'papilot-share:account'))).sort(), ['email', 'name', 'sessionToken']);
    assert.equal(await stored(page, `papilot-share:${share.shareId}`), null, 'an account keeps no participant token');
    await expect(hint(page)).toHaveCount(0);
    assert.equal(await leaveAsks(page), false);
    // The comment is open where it was written.
    await expect(popover(page).locator('.pdf-note-text')).toHaveText('Define the review loop before this paragraph.');
    await shot(page, '03-signed-in-first-comment');
    await page.keyboard.press('Escape');

    // The name opens the reviewer's name and account. A rename is saved as the account.
    await identity(page).click();
    await expect(nameDialog(page)).toContainText('Signed in as ada.lovelace@example.org');
    await expect(nameDialog(page)).not.toContainText(OFFER);
    await expect(nameDialog(page).getByLabel('Name')).toHaveValue('Ada Lovelace');
    await shot(page, '04-name-and-account');
    await nameDialog(page).getByLabel('Name').fill('Ada L.');
    await nameDialog(page).getByRole('button', { name: 'Save name' }).click();
    await expect(reviewerName(page)).toHaveText('Ada L.');
    assert.equal(member.displayName, 'Ada L.');

    // A second device holds nothing of the reviewer. Signing in there brings their comments, to edit like any other.
    const other = await desktop('dark');
    const second = await openTab(other, 'second device');
    await openPaper(second, TOKEN);
    await expect(items(second)).toHaveCount(0);
    await signInEntry(second).click();
    await expect(nameDialog(second).getByRole('heading')).toHaveText('Your account');
    await expect(nameDialog(second).getByLabel('Name')).toHaveCount(0);
    await expect(withAccount(second)).toBeFocused();
    await shot(second, '05-account-dialog-dark');
    await signInWith(second, withAccount(second));
    await expect(items(second)).toHaveCount(1);
    await expect(reviewerName(second)).toHaveText('Ada L.');
    assert.equal(share.joins, 1, 'the second device joined nothing');
    await editCard(items(second).first(), 'Define the review loop first.');
    await expect.poll(() => live(share)[0].body).toBe('Define the review loop first.');
    await refocus(page);
    await expect(items(page).first()).toContainText('Define the review loop first.');
    await shot(second, '06-second-device-dark');

    // Signing out there leaves the comment with the paper, and the first device signed in.
    await identity(second).click();
    await nameDialog(second).getByRole('button', { name: 'Sign out' }).click();
    await expect(nameDialog(second)).toHaveCount(0);
    await expect(items(second)).toHaveCount(0);
    await expect(signInEntry(second)).toBeVisible();
    await expect.poll(() => mock.sessions.size).toBe(1);
    assert.equal(await stored(second, 'papilot-share:account'), null);
    assert.equal(live(share).length, 1);
    await shot(second, '07-signed-out-dark');
    await other.close();

    // Another tab of the first browser is signed in as soon as it opens, and signing out there signs this one out.
    // What this tab shows stays; saving it asks to sign in again, and keeps the text.
    const tab = await openTab(context, 'second tab');
    await openPaper(tab, TOKEN);
    await expect(items(tab)).toHaveCount(1);
    await expect(reviewerName(tab)).toHaveText('Ada L.');
    await identity(tab).click();
    await nameDialog(tab).getByRole('button', { name: 'Sign out' }).click();
    await expect(items(tab)).toHaveCount(0);
    await expect.poll(() => mock.sessions.size).toBe(0);
    await expect(items(page)).toHaveCount(1);
    await editCard(items(page).first(), 'Edited after the other tab signed out.');
    await expect(items(page).first()).toContainText('Sign in again to save your changes.');
    await expect(items(page).first().locator('textarea')).toHaveValue('Edited after the other tab signed out.');
    assert.equal(live(share)[0].body, 'Define the review loop first.');
    assert.equal(await leaveAsks(page), true);
    await shot(page, '08-signed-out-elsewhere');

    // Signing in again leaves the page, so it asks before the unsaved text is lost.
    const prompts = [];
    page.on('dialog', dialog => {
      prompts.push(dialog.message());
      void dialog.accept();
    });
    await identity(page).click();
    await expect(nameDialog(page)).toContainText(OFFER);
    await signInWith(page, withAccount(page));
    assert.deepEqual(prompts, ['Sign in now? Your unsaved text will be lost.']);
    await expect(items(page)).toHaveCount(1);
    await expect(reviewerName(page)).toHaveText('Ada L.');
    await editCard(items(page).first(), 'Edited after signing in again.');
    await expect.poll(() => live(share)[0].body).toBe('Edited after signing in again.');
    assert.equal(share.members.size, 1, 'the account is the same participant throughout');
    await context.close();
  }

  // 2. A guest who commented is told once what an account changes. Signing in hands their comments to the account.
  {
    const TOKEN = 'tok_claim_paper_12345678';
    const share = mock.addShare(TOKEN, 'shr_claim01', 'A Guest Signs In');
    const grace = mock.addReviewer(share, 'Grace Hopper');
    const notes = [
      mock.addComment(share, grace, 'First comment as a guest.', { rect: [0.3, 0.12, 0.3, 0.12] }),
      mock.addComment(share, grace, 'Second comment as a guest.', { rect: [0.5, 0.3, 0.5, 0.3] }),
    ];
    const user = { userId: 'user_grace', name: 'Grace B. Hopper', email: 'grace.hopper@example.org' };
    mock.provider.user = user;
    const context = await desktop();
    const page = await openTab(context, 'guest');
    await rememberGuest(page, share, grace);
    await openPaper(page, TOKEN);
    await expect(items(page)).toHaveCount(2);
    await expect(hint(page)).toContainText('Your comments can be edited in this browser only.');
    await shot(page, '09-sign-in-hint');

    await hint(page).getByRole('button', { name: 'Sign in' }).click();
    await expect(nameDialog(page).getByRole('heading')).toHaveText('Change your display name');
    await expect(nameDialog(page)).toContainText(OFFER);
    await shot(page, '10-name-dialog-offer');
    await signInWith(page, withAccount(page));
    await expect(items(page)).toHaveCount(2);
    // The guest is the account's participant now: the same reviewer to the author, under the name they chose.
    await expect(reviewerName(page)).toHaveText('Grace Hopper');
    assert.equal(share.participants.size, 0, 'the participant token stopped working');
    assert.equal(share.members.get(user.userId).participantId, grace.participantId);
    assert.equal(share.claims, 1);
    assert.equal(await stored(page, `papilot-share:${share.shareId}`), null, 'the browser forgot the guest');
    await expect(hint(page)).toHaveCount(0);
    await editCard(card(page, notes[0]), 'First comment, edited as the account.');
    await expect.poll(() => notes[0].body).toBe('First comment, edited as the account.');

    // Another browser where the same person commented as another guest: its comments join the account's.
    const laptopGuest = mock.addReviewer(share, 'G. Hopper');
    const extra = mock.addComment(share, laptopGuest, 'Written on the laptop.', { rect: [0.6, 0.45, 0.6, 0.45] });
    const laptop = await desktop();
    const lap = await openTab(laptop, 'laptop');
    await rememberGuest(lap, share, laptopGuest);
    await openPaper(lap, TOKEN);
    await expect(items(lap)).toHaveCount(1);
    await hint(lap).getByRole('button', { name: 'Sign in' }).click();
    await signInWith(lap, withAccount(lap));
    await expect(items(lap)).toHaveCount(3);
    await expect(reviewerName(lap)).toHaveText('Grace Hopper');
    assert.equal(share.participants.size, 0, 'the laptop\'s guest is gone');
    assert.deepEqual(live(share).map(comment => comment.participantId), Array(3).fill(grace.participantId));
    await editCard(card(lap, extra), 'Written on the laptop, edited as the account.');
    await expect.poll(() => extra.body).toBe('Written on the laptop, edited as the account.');
    await refocus(page);
    await expect(items(page)).toHaveCount(3);

    // A session the service ended: the comments stay on screen with the reason, and the browser is signed out.
    mock.sessions.clear();
    await refocus(lap);
    await expect(banner(lap, 'You were signed out. Sign in again to edit your comments.')).toBeVisible();
    await expect(items(lap)).toHaveCount(3);
    assert.equal(await stored(lap, 'papilot-share:account'), null);
    await shot(lap, '11-signed-out-by-service');
    await lap.reload({ waitUntil: 'networkidle' });
    await paperShown(lap);
    await expect(items(lap)).toHaveCount(0);
    await expect(signInEntry(lap)).toBeVisible();
    await laptop.close();
    await context.close();
  }

  // 3. The hint appears with a guest's first comment, and is closed for good.
  {
    const TOKEN = 'tok_hint_paper_123456789';
    const share = mock.addShare(TOKEN, 'shr_hint01', 'A Guest Stays a Guest');
    const context = await desktop();
    const page = await openTab(context, 'hint');
    await openPaper(page, TOKEN);
    await writeNote(page, 'A comment without an account.', [0.3, 0.12]);
    await composer(page).press('Enter');
    await expect(hint(page)).toHaveCount(0);
    await join(page, 'Katherine Johnson');
    await expect(items(page)).toHaveCount(1);
    await expect(hint(page)).toBeVisible();
    assert.equal(share.participants.size, 1);
    assert.equal(share.members.size, 0);
    await page.keyboard.press('Escape');
    await hint(page).getByRole('button', { name: 'Close' }).click();
    await expect(hint(page)).toHaveCount(0);
    await page.reload({ waitUntil: 'networkidle' });
    await paperShown(page);
    await expect(items(page)).toHaveCount(1);
    await expect(hint(page)).toHaveCount(0);
    // The name still opens the account offer.
    await identity(page).click();
    await expect(nameDialog(page)).toContainText(OFFER);
    await context.close();
  }

  // 4. Coming back without an account keeps the comment that was waiting, to be saved under a name or discarded.
  {
    const TOKEN = 'tok_return_paper_1234567';
    const share = mock.addShare(TOKEN, 'shr_return01', 'Sign-in That Does Not Complete');
    const context = await desktop();
    const page = await openTab(context, 'return');
    const exchanges = mock.exchanges;

    // The provider refuses. The name dialog asks again for the comment, and closing it leaves the comment on offer.
    mock.provider.answer = 'deny';
    await openPaper(page, TOKEN);
    await writeNote(page, 'A comment that travels with the reviewer.', [0.3, 0.12]);
    await composer(page).press('Enter');
    const refused = page.waitForRequest(request => new URL(request.url()).searchParams.get('error') === 'access_denied');
    await withAccount(page).click();
    await refused;
    await paperShown(page);
    await expect(banner(page, 'Sign-in did not complete. Please try again.')).toBeVisible();
    await expect(nameDialog(page)).toContainText(OFFER);
    await expect(resumed(page)).toHaveCount(0);
    assert.equal(await address(page), `/#${TOKEN}`);
    assert.equal(mock.exchanges, exchanges, 'nothing was exchanged');
    await nameDialog(page).getByRole('button', { name: 'Close' }).click();
    await expect(resumed(page)).toContainText('Your comment is not saved yet.');
    await expect(resumed(page).locator('q')).toHaveText('A comment that travels with the reviewer.');
    assert.equal(await leaveAsks(page), true, 'the comment is still unsaved');
    await shot(page, '12-comment-waiting');
    await resumed(page).getByRole('button', { name: 'Save comment' }).click();
    await join(page, 'Mary Jackson');
    await expect(items(page)).toHaveCount(1);
    await expect(resumed(page)).toHaveCount(0);
    assert.deepEqual(live(share).map(comment => comment.body), ['A comment that travels with the reviewer.']);
    assert.equal(share.members.size, 0);
    assert.equal(await leaveAsks(page), false);

    // The reviewer turns back at the provider's page: no failure to report, and the comment is theirs to discard.
    mock.provider.answer = 'page';
    const BACK = 'tok_back_paper_123456789';
    const back = mock.addShare(BACK, 'shr_back01', 'Back From the Provider');
    await openPaper(page, BACK);
    await writeNote(page, 'Written before turning back.', [0.3, 0.12]);
    await composer(page).press('Enter');
    await withAccount(page).click();
    await expect(page.getByRole('heading', { name: 'Sign in to Papilot' })).toBeVisible();
    await page.goBack({ waitUntil: 'networkidle' });
    await paperShown(page);
    await expect(nameDialog(page)).toBeVisible();
    await expect(banner(page, 'Sign-in did not complete')).toHaveCount(0);
    await nameDialog(page).getByRole('button', { name: 'Close' }).click();
    await resumed(page).getByRole('button', { name: 'Discard' }).click();
    await expect(resumed(page)).toHaveCount(0);
    assert.equal(await leaveAsks(page), false);
    assert.equal(live(back).length, 0);
    assert.equal(mock.exchanges, exchanges);

    // A navigation that never leaves the page (the reviewer stopped it) offers sign-in again after a moment.
    mock.provider.answer = 'code';
    const stopped = await openTab(context, 'stopped');
    await stopped.clock.install();
    await openPaper(stopped, BACK);
    await stopped.route('**/provider/authorize**', route => route.abort('aborted'));
    await writeNote(stopped, 'Written before a stopped navigation.', [0.3, 0.12]);
    await composer(stopped).press('Enter');
    await withAccount(stopped).click();
    await expect(nameDialog(stopped).getByRole('button', { name: 'Opening sign-in…' })).toBeVisible();
    await stopped.clock.runFor(8000);
    await expect(withAccount(stopped)).toBeVisible();
    // The comment is still in its composer, and can be saved under a name.
    await join(stopped, 'Dorothy Vaughan');
    await expect(items(stopped)).toHaveCount(1);
    assert.deepEqual(live(back).map(comment => comment.body), ['Written before a stopped navigation.']);
    await context.close();
  }

  // 5. An answer the tab did not ask for signs no one in: a link that carries someone else's code is opened as the link.
  {
    const TOKEN = 'tok_stray_paper_12345678';
    const share = mock.addShare(TOKEN, 'shr_stray01', 'A Link With a Stray Code');
    const guest = mock.addReviewer(share, 'Annie Easley');
    mock.addComment(share, guest, 'A guest comment someone wants.');
    const mallory = { userId: 'user_mallory', name: 'Mallory', email: 'mallory@example.org' };
    mock.provider.codes.set('code_from_mallory', { challenge: 'unused', user: mallory });
    const exchanges = mock.exchanges;
    const context = await desktop();
    const page = await openTab(context, 'stray');
    await rememberGuest(page, share, guest);
    await page.goto(`${origin}/?code=code_from_mallory&state=anything#${TOKEN}`, { waitUntil: 'networkidle' });
    await paperShown(page);
    await expect(items(page)).toHaveCount(1);
    await expect(reviewerName(page)).toHaveText('Annie Easley');
    assert.equal(await address(page), `/#${TOKEN}`, 'the stray answer is dropped from the address');
    assert.equal(mock.exchanges, exchanges, 'and never sent to the service');
    assert.equal(await stored(page, 'papilot-share:account'), null);
    assert.equal(share.claims, 0);
    assert.equal(share.participants.size, 1, 'the guest is still the guest');

    // An answer with another state than the tab left with is not exchanged either.
    await page.evaluate(token => sessionStorage.setItem('papilot-share:sign-in', JSON.stringify({ state: 'left-with', verifier: 'v'.repeat(43), linkToken: token })), TOKEN);
    await page.goto(`${origin}/?code=code_from_mallory&state=another`, { waitUntil: 'networkidle' });
    await paperShown(page);
    await expect(banner(page, 'Sign-in did not complete. Please try again.')).toBeVisible();
    await expect(reviewerName(page)).toHaveText('Annie Easley');
    assert.equal(await address(page), `/#${TOKEN}`);
    assert.equal(mock.exchanges, exchanges);
    assert.equal(mock.provider.codes.has('code_from_mallory'), true);
    await context.close();
  }

  // 6. A service without accounts shows nothing about them.
  {
    mock.signIn = false;
    const TOKEN = 'tok_plain_paper_12345678';
    const share = mock.addShare(TOKEN, 'shr_plain01', 'No Accounts Here');
    const guest = mock.addReviewer(share, 'Hedy Lamarr');
    mock.addComment(share, guest, 'A guest comment.');
    const context = await desktop();
    const page = await openTab(context, 'no accounts');
    await rememberGuest(page, share, guest);
    await openPaper(page, TOKEN);
    await expect(items(page)).toHaveCount(1);
    await expect(hint(page)).toHaveCount(0);
    await page.getByRole('button', { name: 'Change your name' }).click();
    await expect(nameDialog(page).locator('.share-account')).toHaveCount(0);
    await context.close();

    // A browser that signed in before sign-in was turned off is still its account: its comments open for editing,
    // and it can sign out. Nothing offers a new sign-in.
    const grace = { userId: 'user_grace_before', name: 'Grace Hopper', email: 'grace.hopper@example.org' };
    const written = mock.addComment(share, mock.addMember(share, grace), 'Written while signed in.');
    const before = await desktop();
    const kept = await openTab(before, 'signed in before');
    await kept.goto(`${origin}/`, { waitUntil: 'networkidle' });
    await kept.evaluate(([key, value]) => localStorage.setItem(key, value), ['papilot-share:account', JSON.stringify({ sessionToken: mock.addSession(grace), name: grace.name, email: grace.email })]);
    // The viewer reads its account when the page loads, so the paper opens in a fresh one.
    await kept.goto('about:blank');
    await openPaper(kept, TOKEN);
    await expect(items(kept)).toHaveCount(1);
    await expect(card(kept, written)).toContainText('Written while signed in.');
    await expect(reviewerName(kept)).toHaveText('Grace Hopper');
    assert.ok(await stored(kept, 'papilot-share:account'), 'the session is kept');
    await identity(kept).click();
    await expect(nameDialog(kept)).toContainText('Signed in as grace.hopper@example.org');
    await expect(withAccount(kept)).toHaveCount(0);
    await nameDialog(kept).getByRole('button', { name: 'Sign out' }).click();
    await expect(items(kept)).toHaveCount(0);
    await expect(signInEntry(kept)).toHaveCount(0);
    assert.equal(await stored(kept, 'papilot-share:account'), null);
    await before.close();
    mock.signIn = true;
  }

  // 7. On a phone, in both themes: the offer in the name dialog, the hint in the drawer, and the account.
  for (const scheme of ['light', 'dark']) {
    const TOKEN = `tok_phone_account_${scheme}_1234`;
    const share = mock.addShare(TOKEN, `shr_phone_${scheme}`, 'Reviewing on a Phone');
    const guest = mock.addReviewer(share, 'Joan Clarke');
    mock.addComment(share, guest, 'A comment from the train.');
    mock.provider.user = { userId: `user_joan_${scheme}`, name: 'Joan Clarke', email: 'joan.clarke@example.org' };
    mock.provider.answer = 'code';
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: scheme, locale: 'en-US' });
    const page = await openTab(context, `phone ${scheme}`);
    await rememberGuest(page, share, guest);
    await openPaper(page, TOKEN);
    await page.locator('.share-comments-toggle').tap();
    await expect(hint(page)).toBeVisible();
    // Sizes as laid out: the emulated phone may scale what it shows.
    for (const control of await hint(page).getByRole('button').all()) {
      const [width, height] = await control.evaluate(element => [element.offsetWidth, element.offsetHeight]);
      assert.ok(width >= 36 && height >= 36, `the hint's controls are large enough to touch (${width}×${height})`);
    }
    await shot(page, `13-phone-hint-${scheme}`);
    await hint(page).getByRole('button', { name: 'Sign in' }).tap();
    await expect(nameDialog(page)).toContainText(OFFER);
    await shot(page, `14-phone-name-dialog-${scheme}`);
    await signInWith(page, withAccount(page));
    await page.locator('.share-comments-toggle').tap();
    await expect(items(page)).toHaveCount(1);
    await expect(hint(page)).toHaveCount(0);
    await identity(page).tap();
    await expect(nameDialog(page)).toContainText('Signed in as joan.clarke@example.org');
    await shot(page, `15-phone-account-${scheme}`);
    await context.close();
  }

  // The link token, the participant token and the session token travel in headers only, and nothing broke the CSP.
  assert.deepEqual(urls.filter(url => /tok_/.test(url)), [], 'no request URL carries a token');
  assert.deepEqual(problems, [], 'no CSP violations or uncaught errors');
  console.log(`share account checks passed; screenshots in ${path.relative(process.cwd(), screenshots)}`);
} catch (error) {
  // What every open page showed when the check failed.
  const pages = browser.contexts().flatMap(context => context.pages());
  await Promise.all(pages.map((page, index) => shot(page, `failure-${index + 1}`).catch(() => {})));
  throw error;
} finally {
  await browser.close();
  await app.close();
}
