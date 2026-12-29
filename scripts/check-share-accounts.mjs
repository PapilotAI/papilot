// Drives the built reviewer viewer (dist-share) in a browser through optional sign-in, against the mock share
// service and stand-in account provider of share-viewer-fixture.mjs: signing in from the first comment, on a second
// device and as a guest who already commented, signing out, and every way of coming back without an account. None
// of it sends a comment to the author.
// Screenshots go to test-results/share-accounts/.
import assert from 'node:assert/strict';
import path from 'node:path';
import { expect } from './playwright.mjs';
import {
  addNote, card, composer, deleteButton, delivered, editCard, items, join, leaveAsks, leavesFreely, live, nameDialog, paperShown, popover, refocus, reviewerName, sendAll,
  sendButton, sentLine, startHarness, unsentMark, writeNote,
} from './share-viewer-fixture.mjs';

const { mock, app, urls, origin, browser, problems, screenshots, openTab, desktop, shot, openPaper } = await startHarness('share-accounts');
mock.signIn = true;

const OFFER = 'Sign in or create a Papilot account to edit your comments on any device. The author sees your email address with them.';
// The one way from the name dialog to the provider, whether the reviewer has an account yet or makes one there.
const withAccount = page => nameDialog(page).getByRole('button', { name: 'Sign in', exact: true });
const signInEntry = page => page.locator('.pdf-reading-notes-head').getByRole('button', { name: 'Sign in', exact: true });
const identity = page => page.getByRole('button', { name: 'Your name and account' });
const hint = page => page.locator('.share-sign-in-hint');
// The foot of the comments panel, and the brand line it holds when there is nothing to send and no hint to show.
const foot = page => page.locator('.pdf-reading-notes-foot');
const brand = page => foot(page).locator('.share-brand-link');
const banner = (page, text) => page.locator('.share-banner', { hasText: text });
const resumed = page => page.locator('.share-resumed');
const stored = (page, key) => page.evaluate(name => localStorage.getItem(name), key);
// The name dialog is one or two groups, each with one action: 'beside' what it acts on, ending the same row, or 'under'
// it with the group's whole width. Every action ends at the dialog's one inner edge, and nothing else is a button
// but the dialog's close.
async function dialogShape(page, actions) {
  const dialog = nameDialog(page);
  // The dialog grows into place as it opens; its parts are measured once it rests.
  await dialog.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
  const frame = await dialog.boundingBox();
  const body = await dialog.locator('.share-dialog-body').evaluate(element => {
    const style = getComputedStyle(element), box = element.getBoundingClientRect();
    return { left: box.left + parseFloat(style.paddingLeft), right: box.right - parseFloat(style.paddingRight) };
  });
  const ends = [];
  for (const [name, place] of actions) {
    const control = dialog.getByRole('button', { name, exact: true });
    const button = await control.boundingBox();
    // What the action acts on: the field or text before it in its row or stack.
    const lead = await control.evaluate(element => {
      const box = element.parentElement.firstElementChild.getBoundingClientRect();
      return { x: box.x, y: box.y, width: box.width, height: box.height };
    });
    if (place === 'beside') {
      assert.ok(button.x >= lead.x + lead.width, `${name} follows what it acts on`);
      assert.ok(button.y < lead.y + lead.height && lead.y < button.y + button.height, `${name} is on the row of what it acts on`);
    } else {
      assert.ok(button.y >= lead.y + lead.height, `${name} is under what it acts on`);
      assert.ok(Math.abs(button.x - body.left) <= 1, `${name} starts at the dialog's inner edge (${button.x} vs ${body.left})`);
    }
    assert.ok(button.height <= 44, `${name} is on one line (${button.height}px)`);
    assert.ok(Math.abs(button.x + button.width - body.right) <= 1, `${name} ends at the dialog's inner edge`);
    ends.push(Math.round(button.x + button.width));
  }
  const edge = frame.x + frame.width;
  assert.ok(edge - ends[0] >= 12 && edge - ends[0] <= 24, 'the actions stand inside the dialog');
  await expect(dialog.getByRole('button')).toHaveCount(actions.length + 1); // and the close button
}

// What the tab keeps of a trip to sign in.
const trip = page => page.evaluate(() => JSON.parse(sessionStorage.getItem('papilot-share:sign-in') ?? 'null'));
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
    await expect(nameDialog(page).getByRole('heading')).toHaveText('Your display name');
    // The dialog grows into place, except for a reader who asked for less motion.
    const entry = () => nameDialog(page).evaluate(element => getComputedStyle(element).animationName);
    assert.equal(await entry(), 'dialog-in');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    assert.equal(await entry(), 'none');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await dialogShape(page, [['Continue', 'under'], ['Sign in', 'under']]);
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
    // The trip is used once: its secrets are gone, and once the comment is saved it only names its paper.
    await expect.poll(() => trip(page)).toEqual({ linkToken: TOKEN });
    assert.deepEqual(Object.keys(JSON.parse(await stored(page, 'papilot-share:account'))).sort(), ['email', 'name', 'sessionToken']);
    assert.equal(await stored(page, `papilot-share:${share.shareId}`), null, 'an account keeps no participant token');
    await expect(hint(page)).toHaveCount(0);
    // Signing in sent nothing. The comment is saved as the account's, and is the reviewer's alone until they send it.
    await expect(unsentMark(items(page).first())).toHaveText('Not sent');
    assert.deepEqual(share.sends, []);
    assert.deepEqual(delivered(share), []);
    assert.equal(await leaveAsks(page), true, 'the comment is not sent');
    // The comment is open where it was written.
    await expect(popover(page).locator('.pdf-note-text')).toHaveText('Define the review loop before this paragraph.');
    await shot(page, '03-signed-in-first-comment');
    await page.keyboard.press('Escape');
    await sendAll(page);
    assert.deepEqual(delivered(share), ['Define the review loop before this paragraph.']);
    await leavesFreely(page);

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
    // The sign-out reached this tab by itself, before any request of its own was refused: no notice says a request
    // found out, and the account dialog offers sign-in.
    await identity(page).click();
    await expect(nameDialog(page)).toContainText(OFFER);
    await expect(nameDialog(page)).not.toContainText('Signed in as');
    await expect(banner(page, 'You were signed out')).toHaveCount(0);
    await nameDialog(page).getByRole('button', { name: 'Close' }).click();
    await editCard(items(page).first(), 'Edited after the other tab signed out.');
    // Signing in leaves the page, so the refusal says to keep the text rather than that signing in saves it.
    await expect(items(page).first()).toContainText('You were signed out. Copy your text before you sign in again.');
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
    // The panel has one foot: the hint takes the brand line's place, not a second bar above it.
    await expect(foot(page)).toHaveCount(1);
    await expect(brand(page)).toHaveCount(0);
    await shot(page, '09-sign-in-hint');
    // Another tab of the browser has the paper open as the same guest, and is left alone from here on.
    const idle = await openTab(context, 'idle tab');
    await openPaper(idle, TOKEN);
    await expect(items(idle)).toHaveCount(2);

    // The hint's button opens the account alone: in the rename form, Enter would rename the reviewer instead.
    await hint(page).getByRole('button', { name: 'Sign in' }).click();
    await expect(nameDialog(page).getByRole('heading')).toHaveText('Your account');
    await expect(nameDialog(page).getByRole('textbox')).toHaveCount(0);
    await expect(nameDialog(page)).toContainText(OFFER);
    await expect(withAccount(page)).toBeFocused();
    await shot(page, '10-name-dialog-offer');
    await signInWith(page, withAccount(page));
    await expect(items(page)).toHaveCount(2);
    // The guest is the account's participant now: the same reviewer to the author, under the name they chose.
    await expect(reviewerName(page)).toHaveText('Grace Hopper');
    assert.equal(share.participants.size, 0, 'the participant token stopped working');
    assert.equal(share.members.get(user.userId).participantId, grace.participantId);
    assert.equal(await stored(page, `papilot-share:${share.shareId}`), null, 'the browser forgot the guest');
    // The idle tab heard of the account from storage and asked who it is now, with the guest's token that no longer
    // works. Nothing was reloaded or refocused there, and its next save is the account's.
    await expect.poll(() => share.claims).toBe(2);
    await editCard(card(idle, notes[1]), 'Second comment, edited in the idle tab.');
    await expect.poll(() => notes[1].body).toBe('Second comment, edited in the idle tab.');
    await idle.close();
    await expect(hint(page)).toHaveCount(0);
    await editCard(card(page, notes[0]), 'First comment, edited as the account.');
    await expect.poll(() => notes[0].body).toBe('First comment, edited as the account.');

    // Another browser where the same person commented as another guest: its comments join the account's.
    // Its comment there was never sent, so the foot offers to send it, and the hint waits: the name opens the account.
    const laptopGuest = mock.addReviewer(share, 'G. Hopper');
    const extra = mock.addComment(share, laptopGuest, 'Written on the laptop.', { rect: [0.6, 0.45, 0.6, 0.45], sent: false });
    const laptop = await desktop();
    const lap = await openTab(laptop, 'laptop');
    await rememberGuest(lap, share, laptopGuest);
    await openPaper(lap, TOKEN);
    await expect(items(lap)).toHaveCount(1);
    await expect(unsentMark(card(lap, extra))).toHaveText('Not sent');
    await expect(foot(lap).locator('.share-send-count')).toHaveText('1 comment not sent');
    await expect(hint(lap)).toHaveCount(0);
    await shot(lap, '10b-guest-with-unsent-comment');
    await identity(lap).click();
    await signInWith(lap, withAccount(lap));
    await expect(items(lap)).toHaveCount(3);
    await expect(reviewerName(lap)).toHaveText('Grace Hopper');
    assert.equal(share.participants.size, 0, 'the laptop\'s guest is gone');
    assert.deepEqual(live(share).map(comment => comment.participantId), Array(3).fill(grace.participantId));
    // The hand-over sent nothing. What was not sent is still not sent, now as the account's: the comment from the
    // laptop, and the edits made on the first device.
    assert.deepEqual(share.sends, []);
    assert.deepEqual(delivered(share), ['First comment as a guest.', 'Second comment as a guest.']);
    await expect(unsentMark(card(lap, extra))).toHaveText('Not sent');
    await expect(unsentMark(card(lap, notes[0]))).toHaveText('Edited, not sent');
    await expect(unsentMark(card(lap, notes[1]))).toHaveText('Edited, not sent');
    await expect(foot(lap).locator('.share-send-count')).toHaveText('3 comments not sent');
    await leavesFreely(lap, 'this visit changed nothing yet');
    await shot(lap, '10c-signed-in-with-unsent-comments');
    await editCard(card(lap, extra), 'Written on the laptop, edited as the account.');
    await expect.poll(() => extra.body).toBe('Written on the laptop, edited as the account.');
    // The account sends them, from either device.
    await sendAll(lap);
    assert.deepEqual(share.sends, [3]);
    assert.deepEqual(delivered(share), ['First comment, edited as the account.', 'Second comment, edited in the idle tab.', 'Written on the laptop, edited as the account.']);
    await refocus(page);
    await expect(items(page)).toHaveCount(3);
    await expect(page.locator('.share-comment-status')).toHaveCount(0);
    await leavesFreely(page, 'the other device sent this one\'s edit');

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

  // 3. The hint appears once a guest's first comment is sent, and is closed for good.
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
    assert.equal(share.participants.size, 1);
    assert.equal(share.members.size, 0);
    await page.keyboard.press('Escape');
    // The foot holds one thing. While the comment is not sent, that is the offer to send it.
    await expect(sendButton(page)).toBeVisible();
    await expect(hint(page)).toHaveCount(0);
    await expect(foot(page)).toHaveCount(1);
    await sendAll(page);
    await expect(hint(page)).toBeVisible();
    await expect(foot(page)).toHaveCount(1);
    await expect(brand(page)).toHaveCount(0);
    await shot(page, '09a-hint-after-send');
    // Closed from the keyboard: the hint is gone, what the foot said of the send stays, and focus is on the panel, not
    // the page.
    await hint(page).getByRole('button', { name: 'Close' }).press('Enter');
    await expect(hint(page)).toHaveCount(0);
    await expect(foot(page)).toHaveCount(1);
    await expect(sentLine(page)).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Your comments' })).toBeFocused();
    await shot(page, '09b-hint-closed');
    await page.reload({ waitUntil: 'networkidle' });
    await paperShown(page);
    await expect(items(page)).toHaveCount(1);
    await expect(hint(page)).toHaveCount(0);
    // With nothing to send and nothing to say, the foot holds the brand line.
    await expect(brand(page)).toBeVisible();
    // The name still opens the account offer.
    await identity(page).click();
    await expect(nameDialog(page)).toContainText(OFFER);
    await expect(nameDialog(page).getByRole('heading')).toHaveText('Your name and account');
    await dialogShape(page, [['Save name', 'beside'], ['Sign in', 'under']]);
    await shot(page, '09c-guest-name-and-account');
    // Esc is the way out, now that the dialog has no Cancel.
    await page.keyboard.press('Escape');
    await expect(nameDialog(page)).toHaveCount(0);
    await context.close();

    // The same dialogs for a reader in Chinese, whose labels are shorter and whose sentences wrap elsewhere.
    const zh = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light', locale: 'zh-CN' });
    const reader = await openTab(zh, 'zh-CN');
    await rememberGuest(reader, share, [...share.participants.values()][0]);
    await openPaper(reader, TOKEN);
    await expect(items(reader)).toHaveCount(1);
    await reader.locator('.share-name-chip').click();
    await dialogShape(reader, [['保存名称', 'beside'], ['登录', 'under']]);
    await shot(reader, '09d-zh-CN-name-and-account');
    await zh.close();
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
    // The dialog opened by itself, so closing it has no control to return to: focus goes to the comment's own action.
    await expect(resumed(page).getByRole('button', { name: 'Save comment' })).toBeFocused();

    // A second comment is written while the first waits in its banner. Only one travels, so signing in from the
    // second one's dialog asks first, and the reviewer stays.
    await writeNote(page, 'A second comment, written next.', [0.5, 0.3]);
    await composer(page).press('Enter');
    const asked = [];
    page.once('dialog', dialog => { asked.push(dialog.message()); void dialog.dismiss(); });
    await withAccount(page).click();
    await expect.poll(() => asked).toEqual(['Sign in now? Your unsaved text will be lost.']);
    await expect(withAccount(page)).toBeVisible();
    assert.equal(await address(page), `/#${TOKEN}`);
    // It is saved under a name, and the first one, back in its banner, after it under the same.
    await join(page, 'Mary Jackson');
    await expect(items(page)).toHaveCount(1);
    await expect(resumed(page).locator('q')).toHaveText('A comment that travels with the reviewer.');
    assert.equal(await leaveAsks(page), true, 'the comment is still unsaved');
    await shot(page, '12-comment-waiting');
    // At a phone's width its two actions go under the text together, not one of them alone.
    const wrapped = await resumed(page).evaluate(element => {
      element.style.width = '380px';
      const [save, discard] = [...element.querySelectorAll('button')].map(button => button.getBoundingClientRect());
      const text = element.querySelector('span').getBoundingClientRect();
      element.style.width = '';
      return { together: save.top === discard.top, under: save.top >= text.bottom };
    });
    assert.deepEqual(wrapped, { together: true, under: true }, 'the notice\'s two actions wrap together');
    await resumed(page).getByRole('button', { name: 'Save comment' }).click();
    await expect(items(page)).toHaveCount(2);
    await expect(resumed(page)).toHaveCount(0);
    assert.deepEqual(live(share).map(comment => comment.body).sort(), ['A comment that travels with the reviewer.', 'A second comment, written next.']);
    assert.equal(share.members.size, 0);
    assert.equal(await leaveAsks(page), true, 'both are saved, and neither is sent');
    await sendAll(page);
    await leavesFreely(page);
    // The notice goes with its close button: the keyboard is on the comments button, not on the page.
    await banner(page, 'Sign-in did not complete. Please try again.').getByRole('button', { name: 'Close' }).click();
    await expect(banner(page, 'Sign-in did not complete.')).toHaveCount(0);
    await expect(page.locator('.share-comments-toggle')).toBeFocused();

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
    // The banner went with its buttons: focus is on the comments button, not on the page.
    await expect(page.locator('.share-comments-toggle')).toBeFocused();
    await leavesFreely(page);
    assert.equal(live(back).length, 0);
    assert.equal(mock.exchanges, exchanges);
    assert.equal('pending' in (await trip(page)), false, 'a discarded comment no longer travels');

    // Back at the provider's page, then Forward again and signing in there after all: the answer is the one this tab
    // asked for, so it signs the reviewer in, and the comment that waited is saved as theirs.
    {
      const FORWARD = 'tok_forward_paper_123456';
      const forward = mock.addShare(FORWARD, 'shr_forward01', 'Back and Forward');
      const mae = { userId: 'user_mae', name: 'Mae Jemison', email: 'mae.jemison@example.org' };
      const again = await desktop();
      const tab = await openTab(again, 'back and forward');
      await openPaper(tab, FORWARD);
      await writeNote(tab, 'Written before going back and forward.', [0.3, 0.12]);
      await composer(tab).press('Enter');
      await withAccount(tab).click();
      await expect(tab.getByRole('heading', { name: 'Sign in to Papilot' })).toBeVisible();
      await tab.goBack({ waitUntil: 'networkidle' });
      await paperShown(tab);
      await expect(nameDialog(tab)).toBeVisible();
      // Leaving with the comment unsaved asks first; the reviewer goes on.
      tab.once('dialog', dialog => void dialog.accept());
      await tab.goForward();
      await expect(tab.getByRole('heading', { name: 'Sign in to Papilot' })).toBeVisible();
      mock.provider.answer = 'code';
      mock.provider.user = mae;
      const exchanged = tab.waitForResponse(response => new URL(response.url()).pathname === '/api/account/session' && response.request().method() === 'POST');
      await tab.reload();
      assert.equal((await exchanged).status(), 201);
      await paperShown(tab);
      await expect(items(tab)).toHaveCount(1);
      await expect(reviewerName(tab)).toHaveText('Mae Jemison');
      assert.equal(await address(tab), `/#${FORWARD}`);
      assert.deepEqual(live(forward).map(comment => [comment.body, comment.participantId]), [['Written before going back and forward.', forward.members.get(mae.userId).participantId]]);
      // The answer ended the trip, and the saved comment is off it.
      await expect.poll(() => trip(tab)).toEqual({ linkToken: FORWARD });

      // The provider answers once more (Back to its page, which sends the browser on): nothing is exchanged, and the
      // tab shows its paper, not a page without a link.
      const before = mock.exchanges;
      await tab.goto(`${origin}/?code=code_again&state=state_again`, { waitUntil: 'networkidle' });
      await paperShown(tab);
      assert.equal(await address(tab), `/#${FORWARD}`);
      assert.equal(mock.exchanges, before);
      await expect(items(tab)).toHaveCount(1);
      await again.close();
      mock.provider.answer = 'page';
    }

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
    // Each leaving has its own wait. The page comes back early (the browser kept it), and signing in again three
    // seconds into the first wait is not offered again when that wait would have ended.
    await withAccount(stopped).click();
    await expect(nameDialog(stopped).getByRole('button', { name: 'Opening sign-in…' })).toBeVisible();
    await stopped.clock.runFor(3000);
    await stopped.evaluate(() => { window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })); });
    await withAccount(stopped).click();
    await expect(nameDialog(stopped).getByRole('button', { name: 'Opening sign-in…' })).toBeVisible();
    await stopped.clock.runFor(5500);
    await expect(nameDialog(stopped).getByRole('button', { name: 'Opening sign-in…' })).toBeVisible();
    // The dialog is closed while the page is on its way. Closing it does not stop the page, and nothing says when
    // the page stays, so the comment goes on travelling, however long that takes.
    await stopped.keyboard.press('Escape');
    await expect(nameDialog(stopped)).toHaveCount(0);
    assert.equal('pending' in (await trip(stopped)), true, 'a comment whose page may still leave travels with it');
    await stopped.clock.runFor(8000);
    assert.equal('pending' in (await trip(stopped)), true, 'no wait takes it off the trip');
    await expect(composer(stopped)).toHaveValue('Written before a stopped navigation.');
    // What becomes of it here takes it off. Its composer is closed: the reviewer gave it up, and it travels no more.
    await stopped.locator('.pdf-note-compose').getByRole('button', { name: /^Delete note/ }).click();
    await expect(composer(stopped)).toHaveCount(0);
    await expect.poll(async () => 'pending' in (await trip(stopped))).toBe(false);
    // Written again, it leaves to sign in again, stays again, and is saved under a name.
    await writeNote(stopped, 'Written before a stopped navigation.', [0.3, 0.12]);
    await composer(stopped).press('Enter');
    await withAccount(stopped).click();
    await expect(nameDialog(stopped).getByRole('button', { name: 'Opening sign-in…' })).toBeVisible();
    await stopped.clock.runFor(8000);
    await expect(withAccount(stopped)).toBeVisible();
    assert.equal('pending' in (await trip(stopped)), true);
    await join(stopped, 'Dorothy Vaughan');
    await expect(items(stopped)).toHaveCount(1);
    assert.deepEqual(live(back).map(comment => comment.body), ['Written before a stopped navigation.']);
    // Saved here after all, it is off the trip that never left: a reload does not save the text it had then over an
    // edit made since.
    await expect.poll(async () => 'pending' in (await trip(stopped))).toBe(false);
    await stopped.clock.resume();
    await editCard(items(stopped).first(), 'Edited after the stopped navigation.');
    await expect.poll(() => live(back)[0].body).toBe('Edited after the stopped navigation.');
    const writes = back.writes.length;
    await stopped.reload({ waitUntil: 'networkidle' });
    await paperShown(stopped);
    await expect(items(stopped).first()).toContainText('Edited after the stopped navigation.');
    await expect(resumed(stopped)).toHaveCount(0);
    assert.equal(back.writes.length, writes, 'nothing was saved again');
    assert.equal(live(back)[0].body, 'Edited after the stopped navigation.');

    // Back from the provider's page with this page as the browser kept it: sign-in is offered again at once, and
    // the comment is saved under a name from the dialog it was left in. (Chromium keeps no page for Back under
    // automation, so the event that says so is sent by hand.)
    const KEPT = 'tok_kept_paper_123456789';
    const keptShare = mock.addShare(KEPT, 'shr_kept01', 'A Page the Browser Kept');
    const restored = await openTab(context, 'restored');
    await openPaper(restored, KEPT);
    await restored.route('**/provider/authorize**', route => route.abort('aborted'));
    await writeNote(restored, 'Written before the page was kept.', [0.3, 0.12]);
    await composer(restored).press('Enter');
    await withAccount(restored).click();
    await expect(nameDialog(restored).getByRole('button', { name: 'Opening sign-in…' })).toBeVisible();
    await restored.evaluate(() => { window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })); });
    await expect(withAccount(restored)).toBeVisible({ timeout: 2000 });
    assert.equal(typeof (await trip(restored)).state, 'string', 'the trip stays for an answer that may still come');
    await join(restored, 'Christine Darden');
    await expect(items(restored)).toHaveCount(1);
    assert.deepEqual(live(keptShare).map(comment => comment.body), ['Written before the page was kept.']);
    await expect.poll(async () => 'pending' in (await trip(restored))).toBe(false);

    // Two comments and one trip. The first waits in its banner, after a sign-in that was refused. The second leaves
    // to sign in from its own dialog, which asks because of the first, and the page stays. Saved under a name, the
    // second is off the trip although the first still waits: a reload does not save its old text over an edit.
    const TWO = 'tok_two_paper_1234567890';
    const two = mock.addShare(TWO, 'shr_two01', 'Two Comments, One Trip');
    mock.provider.answer = 'deny';
    const pair = await openTab(context, 'two comments');
    await openPaper(pair, TWO);
    await writeNote(pair, 'The first waits in its banner.', [0.3, 0.12]);
    await composer(pair).press('Enter');
    const denied = pair.waitForRequest(request => new URL(request.url()).searchParams.get('error') === 'access_denied');
    await withAccount(pair).click();
    await denied;
    await paperShown(pair);
    await nameDialog(pair).getByRole('button', { name: 'Close' }).click();
    await expect(resumed(pair).locator('q')).toHaveText('The first waits in its banner.');
    await pair.route('**/provider/authorize**', route => route.abort('aborted'));
    await writeNote(pair, 'The second leaves to sign in.', [0.5, 0.3]);
    await composer(pair).press('Enter');
    pair.once('dialog', dialog => void dialog.accept());
    await withAccount(pair).click();
    await expect(nameDialog(pair).getByRole('button', { name: 'Opening sign-in…' })).toBeVisible();
    await pair.evaluate(() => { window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })); });
    await expect(withAccount(pair)).toBeVisible({ timeout: 2000 });
    assert.equal((await trip(pair)).pending?.mark.body, 'The second leaves to sign in.');
    await join(pair, 'Mae Jemison');
    await expect(items(pair)).toHaveCount(1);
    await expect(resumed(pair).locator('q')).toHaveText('The first waits in its banner.');
    await expect.poll(async () => 'pending' in (await trip(pair))).toBe(false);
    await editCard(items(pair).first(), 'The second, edited once it was saved.');
    await expect.poll(() => live(two)[0].body).toBe('The second, edited once it was saved.');
    const saves = two.writes.length;
    pair.once('dialog', dialog => void dialog.accept());
    await pair.reload({ waitUntil: 'networkidle' });
    await paperShown(pair);
    await expect(items(pair).first()).toContainText('The second, edited once it was saved.');
    assert.equal(two.writes.length, saves, 'nothing was saved again');

    // A comment without text (a strike-through) is work like any other. Leaving asks while it waits for a name and
    // while it waits in its banner, and so does signing in from another comment's dialog.
    const STRUCK = 'tok_struck_paper_1234567';
    const struck = mock.addShare(STRUCK, 'shr_struck01', 'A Strike-through That Waits');
    mock.provider.answer = 'deny';
    const marks = await openTab(context, 'strike-through');
    await openPaper(marks, STRUCK);
    await marks.locator('.pdf-rail button[aria-label="Delete"]').click();
    const words = marks.locator('.pdf-container .textLayer span', { hasText: 'The Papilot Authors' }).first();
    const line = await words.boundingBox();
    await marks.mouse.move(line.x + 0.5, line.y + line.height / 2);
    await marks.mouse.down();
    await marks.mouse.move(line.x + line.width - 0.5, line.y + line.height / 2, { steps: 8 });
    await marks.mouse.up();
    await expect(withAccount(marks)).toBeVisible();
    assert.equal(await leaveAsks(marks), true, 'a strike-through waiting for a name is not saved');
    const turnedDown = marks.waitForRequest(request => new URL(request.url()).searchParams.get('error') === 'access_denied');
    await withAccount(marks).click();
    await turnedDown;
    await paperShown(marks);
    await nameDialog(marks).getByRole('button', { name: 'Close' }).click();
    await expect(resumed(marks)).toContainText('Your comment is not saved yet.');
    assert.equal(await leaveAsks(marks), true, 'a strike-through waiting in its banner is not saved');
    await writeNote(marks, 'Written beside a strike-through.', [0.5, 0.3]);
    await composer(marks).press('Enter');
    const questions = [];
    marks.once('dialog', dialog => { questions.push(dialog.message()); void dialog.dismiss(); });
    await withAccount(marks).click();
    await expect.poll(() => questions).toEqual(['Sign in now? Your unsaved text will be lost.']);
    await join(marks, 'Valentina Tereshkova');
    await expect(items(marks)).toHaveCount(1);
    await resumed(marks).getByRole('button', { name: 'Save comment' }).click();
    await expect(items(marks)).toHaveCount(2);
    assert.deepEqual(live(struck).map(comment => comment.kind).sort(), ['delete', 'point']);
    await sendAll(marks);
    await leavesFreely(marks);
    await context.close();
  }

  // 4b. The way back and the hand-over survive a request that fails.
  {
    // The paper fails to load on the way back: the comment waits for Try again, and is saved then.
    const RETRY = 'tok_retry_paper_12345678';
    const retry = mock.addShare(RETRY, 'shr_retry01', 'A Failed Way Back');
    const evelyn = { userId: 'user_evelyn', name: 'Evelyn Boyd Granville', email: 'evelyn.granville@example.org' };
    mock.provider.answer = 'code';
    mock.provider.user = evelyn;
    const context = await desktop();
    const page = await openTab(context, 'failed return');
    await openPaper(page, RETRY);
    await writeNote(page, 'Written before a failed way back.', [0.3, 0.12]);
    await composer(page).press('Enter');
    let asked = 0;
    await page.route('**/api/s/share', route => (asked++ ? route.fallback() : route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"Unavailable","code":"unknown"}' })));
    await withAccount(page).click();
    await expect(page.getByRole('heading', { name: 'Could not load this paper' })).toBeVisible();
    assert.equal(await leaveAsks(page), true, 'the comment still counts as unsaved');
    assert.equal(live(retry).length, 0);
    // The answer ended the trip, and the comment is still with it: a reload of this screen, which a browser may not
    // ask about, brings it back to be saved. Nothing is exchanged again.
    assert.equal('pending' in (await trip(page)), true);
    const exchangedBefore = mock.exchanges;
    asked = 0;
    await page.reload({ waitUntil: 'networkidle' });
    await expect(page.getByRole('heading', { name: 'Could not load this paper' })).toBeVisible();
    assert.equal(mock.exchanges, exchangedBefore);
    assert.equal(await leaveAsks(page), true, 'the comment came back with the page');
    await page.getByRole('button', { name: 'Try again' }).click();
    await paperShown(page);
    await expect(items(page)).toHaveCount(1);
    await expect(resumed(page)).toHaveCount(0);
    assert.deepEqual(live(retry).map(comment => [comment.body, comment.participantId]), [['Written before a failed way back.', retry.members.get(evelyn.userId).participantId]]);
    assert.deepEqual(retry.sends, [], 'saved on the way back, and not sent');
    await sendAll(page);
    await leavesFreely(page);
    // Saved once, and off the trip: another reload saves nothing again.
    await expect.poll(() => trip(page)).toEqual({ linkToken: RETRY });
    const writes = retry.writes.length;
    await page.reload({ waitUntil: 'networkidle' });
    await paperShown(page);
    await expect(items(page)).toHaveCount(1);
    assert.equal(retry.writes.length, writes);
    await context.close();

    // The hand-over of a guest reaches the service and its answer is lost. The guest's token has ended, so the
    // browser cannot go on as the guest it was: it asks again, and is the account.
    const LOST = 'tok_lost_paper_123456789';
    const lost = mock.addShare(LOST, 'shr_lost01', 'A Lost Answer');
    const guest = mock.addReviewer(lost, 'Gladys West');
    const note = mock.addComment(lost, guest, 'Written as a guest.');
    mock.provider.user = { userId: 'user_gladys', name: 'Gladys West', email: 'gladys.west@example.org' };
    const second = await desktop();
    const tab = await openTab(second, 'lost answer');
    await rememberGuest(tab, lost, guest);
    await openPaper(tab, LOST);
    await expect(items(tab)).toHaveCount(1);
    let claims = 0;
    await tab.route('**/api/s/participants/claim', async route => {
      if (claims++) return route.fallback();
      await route.fetch();
      return route.abort('failed');
    });
    await hint(tab).getByRole('button', { name: 'Sign in' }).click();
    await signInWith(tab, withAccount(tab));
    await expect.poll(() => lost.claims).toBe(2);
    await expect(items(tab)).toHaveCount(1);
    await expect(tab.getByText('Could not load your comments.')).toHaveCount(0);
    assert.equal(lost.participants.size, 0);
    assert.equal(await stored(tab, `papilot-share:${lost.shareId}`), null);
    await editCard(card(tab, note), 'Written as a guest, edited as the account.');
    await expect.poll(() => note.body).toBe('Written as a guest, edited as the account.');
    await second.close();

    // A tab whose own hand-over does not get through still holds the guest another tab handed over. The service no
    // longer knows that guest, and the comment is the account's: a deletion that is refused is not shown as done.
    {
      const TAKEN = 'tok_taken_paper_12345678';
      const taken = mock.addShare(TAKEN, 'shr_taken01', 'A Guest the Account Took Over');
      const before = mock.addReviewer(taken, 'Melba Roy');
      mock.addComment(taken, before, 'Written as a guest, kept by the account.');
      mock.provider.user = { userId: 'user_melba', name: 'Melba Roy Mouton', email: 'melba.mouton@example.org' };
      const browserContext = await desktop();
      const idle = await openTab(browserContext, 'idle guest');
      await rememberGuest(idle, taken, before);
      await openPaper(idle, TAKEN);
      await expect(items(idle)).toHaveCount(1);
      const handOvers = { asked: 0, refused: true };
      await idle.route('**/api/s/participants/claim', route => {
        handOvers.asked += 1;
        return handOvers.refused ? route.abort('failed') : route.fallback();
      });
      const active = await openTab(browserContext, 'signs in');
      await openPaper(active, TAKEN);
      await hint(active).getByRole('button', { name: 'Sign in' }).click();
      await signInWith(active, withAccount(active));
      await expect(items(active)).toHaveCount(1);
      assert.equal(taken.participants.size, 0, 'the guest was handed over');
      // The idle tab hears of the account and asks to hand over, then once more when its list is refused. It does
      // not go on asking: the list ends in its error, which a tab that asked without end would never show.
      await expect(idle.getByText('Could not load your comments.')).toBeVisible();
      assert.equal(handOvers.asked, 2);
      await deleteButton(items(idle).first()).click();
      await expect(items(idle).first()).toContainText('Could not delete');
      await expect(idle.getByText('Note deleted.')).toHaveCount(0);
      assert.deepEqual(live(taken).map(comment => comment.body), ['Written as a guest, kept by the account.']);
      // A save that is refused the same way reads the list again, which hands over: the next try saves as the account.
      await expect.poll(() => handOvers.asked).toBe(3);
      handOvers.refused = false;
      // The tab hands over before it reads its list: a list that is answered was read as the account.
      const listed = idle.waitForResponse(response => response.request().method() === 'GET' && new URL(response.url()).pathname === '/api/s/comments' && response.ok());
      await editCard(items(idle).first(), 'Edited once the hand-over got through.');
      await expect(items(idle).first()).toContainText('Could not save');
      await listed;
      assert.equal(taken.claims, 2);
      await expect(idle.getByText('Could not load your comments.')).toHaveCount(0);
      await items(idle).first().locator('textarea').press('Enter');
      await expect.poll(() => live(taken)[0].body).toBe('Edited once the hand-over got through.');
      assert.equal(live(taken)[0].participantId, taken.members.get('user_melba').participantId);
      await browserContext.close();
    }

    // A request sent with a session that another tab has since replaced is refused as signed out. The refusal is the
    // older session's: the account this browser holds now stays, in storage and in both tabs.
    {
      const NEWER = 'tok_newer_paper_12345678';
      const newerShare = mock.addShare(NEWER, 'shr_newer01', 'A Newer Sign-in');
      mock.provider.user = { userId: 'user_annie', name: 'Annie Easley', email: 'annie.easley@example.org' };
      const browserContext = await desktop();
      const first = await openTab(browserContext, 'older session');
      // Listeners on a window run in the order they were added: this one is ahead of the viewer's, so the tab can be
      // made deaf to the other tabs later.
      await first.addInitScript(() => window.addEventListener('storage', event => { if (window.deafToTabs) event.stopImmediatePropagation(); }));
      await openPaper(first, NEWER);
      await signInEntry(first).click();
      await signInWith(first, withAccount(first));
      await addNote(first, 'Written with the older session.', [0.3, 0.12]);
      await expect(items(first)).toHaveCount(1);
      const sessionIn = async page => JSON.parse(await stored(page, 'papilot-share:account'))?.sessionToken;
      const older = await sessionIn(first);
      const other = await openTab(browserContext, 'newer session');
      await openPaper(other, NEWER);
      await expect(items(other)).toHaveCount(1);
      // The first tab's next save waits on its way out, while the other tab signs out and in again.
      let send;
      const waiting = new Promise(resolve => { send = resolve; });
      await first.route(/\/api\/s\/comments\/[^/?]+$/, async route => { await waiting; await route.fallback(); }, { times: 1 });
      await editCard(items(first).first(), 'Edited with the older session.');
      // The news of another tab's sign-in can reach a tab after the refusal does: here it does not reach it at all.
      await first.evaluate(() => { window.deafToTabs = true; });
      await identity(other).click();
      await nameDialog(other).getByRole('button', { name: 'Sign out' }).click();
      await expect.poll(() => mock.sessions.has(older)).toBe(false);
      await signInEntry(other).click();
      await signInWith(other, withAccount(other));
      const newer = await sessionIn(other);
      assert.ok(newer && newer !== older);
      const refusedSave = first.waitForResponse(response => /\/api\/s\/comments\//.test(response.url()) && response.status() === 401);
      send();
      await refusedSave;
      await expect(items(first).first()).toContainText('You were signed out');
      assert.equal(await sessionIn(first), newer, 'the newer account is still stored');
      assert.equal(mock.sessions.has(newer), true);
      await expect(reviewerName(other)).toHaveText('Annie Easley');
      assert.equal(live(newerShare)[0].body, 'Written with the older session.');
      await browserContext.close();
    }

    // The service could not be asked about sign-in when the page loaded: it is asked again when the tab is used.
    const LATE = 'tok_late_paper_123456789';
    mock.addShare(LATE, 'shr_late01', 'A Late Offer');
    const third = await desktop();
    const late = await openTab(third, 'late offer');
    let offers = 0;
    await late.route('**/api/account', route => (offers++ ? route.fallback() : route.abort('failed')));
    await openPaper(late, LATE);
    await expect(signInEntry(late)).toHaveCount(0);
    await refocus(late);
    await expect(signInEntry(late)).toBeVisible();
    await third.close();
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
    // Before this browser has a name, the sheet's head offers signing in, on a button large enough to touch.
    await openPaper(page, TOKEN);
    await page.locator('.share-comments-toggle').tap();
    const entrySize = await signInEntry(page).evaluate(element => [element.offsetWidth, element.offsetHeight]);
    assert.ok(entrySize[0] >= 36 && entrySize[1] >= 36, `the head's Sign in is large enough to touch (${entrySize.join('×')})`);
    const closeSize = async () => nameDialog(page).getByRole('button', { name: 'Close' }).evaluate(element => [element.offsetWidth, element.offsetHeight]);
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
    assert.deepEqual(await closeSize(), [36, 36], 'the dialog\'s close button is large enough to touch');
    await shot(page, `14-phone-name-dialog-${scheme}`);
    await signInWith(page, withAccount(page));
    await page.locator('.share-comments-toggle').tap();
    await expect(items(page)).toHaveCount(1);
    await expect(hint(page)).toHaveCount(0);
    await identity(page).tap();
    await expect(nameDialog(page)).toContainText('Signed in as joan.clarke@example.org');
    // Under 16px, iOS Safari zooms into a field that takes focus.
    assert.ok(await nameDialog(page).getByLabel('Name').evaluate(element => parseFloat(getComputedStyle(element).fontSize)) >= 16, 'the name field is 16px on a phone');
    await shot(page, `15-phone-account-${scheme}`);
    // A notice shown in the sheet goes with its close button. The sheet is modal, so the comments button behind it
    // cannot take the keyboard: the sheet's heading does.
    await nameDialog(page).getByRole('button', { name: 'Close' }).tap();
    mock.sessions.clear();
    await refocus(page);
    await banner(page, 'You were signed out.').getByRole('button', { name: 'Close' }).tap();
    await expect(banner(page, 'You were signed out.')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Your comments' })).toBeFocused();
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
