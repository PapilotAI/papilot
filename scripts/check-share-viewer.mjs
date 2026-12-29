// Drives the built reviewer viewer (dist-share) in a browser against the mock share service of
// share-viewer-fixture.mjs, as guests use it: comments, the paper's versions, and sending. Reviewer accounts are
// checked by check-share-accounts.mjs.
// Screenshots go to test-results/share-viewer/.
import assert from 'node:assert/strict';
import path from 'node:path';
import { expect } from './playwright.mjs';
import { dragPdfText } from './pdf-selection-fixture.mjs';
import { SHARE_LIMITS } from '../src/share-contract.ts';
import {
  DRAFT_PAGES, PAPER_PAGES, addNote, authorHas, buildCjkPdf, buildDraftPdf, card, composer, deleteButton, delivered, editButton, editCard, foot, hold, holdNextAnswer, holdNextList,
  items, join, leaveAsks, leavesFreely, live, loseNextAnswer, nameDialog, otherVersions, paperShown, popover, refocus, remember, reviewerName, sendAll, sendButton,
  sendElsewhere, sentLine, slowClick, startHarness, unsentMark, versionMenu, writeNote,
} from './share-viewer-fixture.mjs';

const { mock, app, urls, origin, browser, problems, screenshots, openTab, desktop, shot, openPaper } = await startHarness('share-viewer');

// Dates are read from the page, so these contexts fix the time zone.
const dated = () => browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light', locale: 'en-US', timezoneId: 'UTC' });
// A screenshot of the page as it is, in the dark theme: the page follows the system's scheme, and is left in light.
const inDark = async (page, file) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await shot(page, file);
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
};

// Which cards in the list have the selection ring: a shadow that only spreads, 3px wide, in both themes.
const ringed = page => items(page).locator('.pdf-note-inline').evaluateAll(cards => cards.map(element => /(^|, )[^,]* 0px 0px 0px 3px($|,)/.test(getComputedStyle(element).boxShadow)));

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
    // A paper with one version has no version menu.
    await expect(page.locator('.share-version')).toHaveCount(0);
    await expect(page.locator('.share-comments-empty')).toHaveText('Select text or use a marking tool to leave a comment.');
    await expect(page.locator('.share-name-chip')).toHaveCount(0);
    await expect(page.locator('.share-brand-link')).toHaveAttribute('href', 'https://papilot.ai');
    await expect(page.locator('.share-comments-empty svg')).toHaveCount(1);
    await shot(page, '02-empty');

    // The first comment asks who is commenting. Its text is not saved yet, so leaving the page would ask.
    await leavesFreely(page);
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
    // It is saved, and the author does not have it: its card says so, the foot offers to send it, and leaving asks.
    await expect(unsentMark(items(page).first())).toHaveText('Not sent');
    await expect(foot(page).locator('.share-send-count')).toHaveText('1 comment not sent');
    assert.deepEqual(delivered(share), []);
    assert.equal(await leaveAsks(page), true, 'the comment is not sent');
    await shot(page, '04b-not-sent');
    await sendAll(page);
    assert.deepEqual(delivered(share), ['Tighten the introduction framing here.']);
    await expect(page.locator('.share-comment-status')).toHaveCount(0);
    await leavesFreely(page);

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
    // No badge says a comment is saved or sent: a card speaks up only for a save that is pending or failed, and for a
    // comment the author does not have.
    await expect(page.locator('.note-list > li [role="alert"]')).toHaveCount(0);
    await expect(page.locator('.share-comment-status')).toHaveText(['Not sent', 'Not sent', 'Not sent']);
    await expect(items(page).first().locator('.share-comment-status')).toHaveCount(0);
    // Each comment is a card. Its tools are dimmed, never hidden, until the card is pointed at or holds focus.
    const strength = control => control.evaluate(element => Number(getComputedStyle(element).opacity));
    const quiet = card(page, live(share)[0]);
    const atRest = 0.68;
    await page.mouse.move(2, 2);
    await expect.poll(() => strength(editButton(quiet)), 'a card\'s tools are dimmed at rest').toBe(atRest);
    await quiet.hover();
    await expect.poll(() => strength(editButton(quiet))).toBe(1);
    await page.mouse.move(2, 2);
    await expect.poll(() => strength(editButton(quiet))).toBe(atRest);
    // The comment open on the page is the one card with a ring around it.
    await expect.poll(() => ringed(page), 'the open comment\'s card has a ring').toEqual([false, false, false, true]);
    // The note open on the paper has its tools beside its text, not on a row of their own under it.
    const openText = await popover(page).locator('.pdf-note-content').boundingBox();
    const openTools = await popover(page).locator('.pdf-note-tools').boundingBox();
    assert.ok(openTools.x >= openText.x + openText.width - 1 && openTools.y < openText.y + openText.height, 'the open note\'s tools are beside its text');
    await shot(page, '05-comments');
    // Focus in a card brings its tools out as the pointer does.
    await editButton(quiet).focus();
    await expect.poll(() => strength(deleteButton(quiet))).toBe(1);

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
    await expect(card(page, first).locator('.share-comment-status')).toHaveText('Edited, not sent');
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
    await sendAll(page);
    await leavesFreely(page);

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

    // The note card on the PDF edits and deletes the same comment. The author never had it, so it is gone for good:
    // undoing the deletion writes it as a new comment, and asks nothing of the old one.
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
    assert.deepEqual(share.writes.slice(-2).map(write => [write.method, write.clientId === sample.clientId]), [['DELETE', true], ['PUT', false]]);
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

    // The author has the deleted comment, so its deletion is one of the changes a send delivers; the comment written
    // and deleted in between never reached the author, and is not.
    await expect(foot(page).locator('.share-send-count')).toHaveText('2 changes not sent');
    assert.equal(struck.sentDeleted, false, 'the author still has the deleted comment');
    await sendAll(page);
    assert.equal(struck.sentDeleted, true);
    assert.deepEqual(share.sends, [1, 4, 2]);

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
    await expect.poll(() => ringed(page), 'the open comment\'s card has a ring in dark').toEqual([true, false, false, false]);
    await shot(page, '09-comments-dark');
    await page.locator('.share-name-chip').click();
    await expect(nameDialog(page)).toContainText('Change your display name');
    await shot(page, '10-rename-dark');
    await nameDialog(page).getByLabel('Name').fill('Ada Lovelace');
    await nameDialog(page).getByRole('button', { name: 'Save name' }).click();
    await expect(reviewerName(page)).toHaveText('Ada Lovelace');
    assert.equal([...share.participants.values()][0].displayName, 'Ada Lovelace');

    // With nothing unsaved the page closes without asking.
    await leavesFreely(page);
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
    await shot(tabB, '11-deleted-in-other-tab');
    await sendAll(tabB);
    await leavesFreely(tabB);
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
    // Tab A sends the deletion. Until then the service would take it back for tab B's save.
    await sendAll(tabA);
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
    await sendAll(tabB);
    await leavesFreely(tabB);
    await tabB.locator('.share-banner').getByRole('button', { name: 'Close' }).click();

    // A list that was on its way while the text was saved as a new comment does not take that off the screen.
    const third = saved('Edited in the note on the paper');
    await refocus(tabA);
    await editButton(card(tabB, third)).click();
    await card(tabB, third).locator('textarea').fill('Written once more');
    await deleteButton(card(tabA, third)).click();
    await expect(items(tabA)).toHaveCount(1);
    await sendAll(tabA);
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

    // Tab A deletes a comment tab B has an edit of, and sends that. Tab B saves the edit, and tab A undoes the deletion,
    // which asks for the comment itself first and is told it stays deleted: both texts stay, as two new comments.
    await refocus(tabA);
    await expect(items(tabA)).toHaveCount(1);
    await editButton(card(tabB, fromB)).click();
    await card(tabB, fromB).locator('textarea').fill('Rewritten in tab B');
    await tabA.locator(`.note-tag[data-note="${fromB.clientId}"]`).click();
    await popover(tabA).locator('.pdf-note-delete').click();
    await expect(items(tabA)).toHaveCount(0);
    await sendAll(tabA);
    await card(tabB, fromB).locator('textarea').press('Enter');
    await expect.poll(bodies).toEqual(['Rewritten in tab B']);
    await refocus(tabA);
    await expect(items(tabA)).toHaveCount(1);
    await tabA.locator('.pdf-suggestion-undo').getByRole('button', { name: 'Undo' }).click();
    await expect.poll(bodies).toEqual(['From tab B', 'Rewritten in tab B']);
    await expect(items(tabA)).toHaveCount(2);
    assert.deepEqual(share.writes.slice(-2).map(write => [write.method, write.clientId === fromB.clientId]), [['PUT', true], ['PUT', false]]);
    assert.ok(fromB.deletedAt, 'the comment whose deletion was sent stays deleted');
    await expect(tabA.locator('.share-banner')).toHaveCount(0);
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
    // The first paper has a comment of this visit that is not sent, so the tab asks first. The reviewer goes on.
    const questions = [];
    tabB.once('dialog', dialog => {
      questions.push(dialog.message());
      void dialog.accept();
    });
    await tabB.evaluate(token => { location.hash = `#${token}`; }, OTHER);
    await expect(tabB.locator('.share-heading h1')).toHaveText('Another Paper');
    assert.deepEqual(questions, ['Open the other paper? Your comments on this one are not sent yet.']);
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
    await sendAll(page);
    await leavesFreely(page);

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
    // One click deleted it, so the panel offers to undo that. The author has the comment and not its deletion, so it
    // comes back as itself, where it was listed, with the edit that was not sent either.
    await expect(page.locator('.note-dismissed')).toContainText('Note deleted.');
    await shot(page, '12b-deleted-undo');
    await page.locator('.note-dismissed').getByRole('button', { name: 'Undo' }).click();
    await expect(items(page)).toHaveCount(3);
    await expect(items(page).nth(1).locator('.pdf-note-text')).toHaveText('Note B edited by keyboard');
    await expect(page.locator('.note-dismissed')).toHaveCount(0);
    assert.equal(noteB.deletedAt, null, 'the deletion is taken back');
    assert.deepEqual(live(share).map(comment => comment.clientId), [noteA, noteB, noteC].map(comment => comment.clientId));
    await expect(unsentMark(card(page, noteB))).toHaveText('Edited, not sent');
    await expect(foot(page).locator('.share-send-count')).toHaveText('1 comment not sent');
    await expect(card(page, noteB).locator('.note-number')).toBeFocused();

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
    // So does the comment that was saved and not sent: the edit that Undo brought back.
    await expect(page.locator('.share-state-unsent p')).toHaveText('1 comment was not sent. Copy it to keep it.');
    await expect(page.locator('.share-state-unsent textarea')).toHaveValue('Page 1\nNote B edited by keyboard');
    await leavesFreely(page, 'nothing is left to save');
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

  // 2b2. A long note opened on the paper scrolls inside its card, with its tools still beside its text.
  {
    const TOKEN = 'tok_long_note_1234567890';
    const share = mock.addShare(TOKEN, 'shr_longnote1', 'Long Note Paper');
    const reviewer = mock.addReviewer(share, 'Ada');
    const note = mock.addComment(share, reviewer, Array.from({ length: 40 }, (_, index) => `Paragraph ${index + 1} of a long comment.`).join('\n\n'), { rect: [0.3, 0.1, 0.3, 0.1] });
    const context = await desktop();
    await remember(context, share, reviewer);
    const page = await openTab(context, 'long note');
    await openPaper(page, TOKEN);
    await card(page, note).locator('.note-number').click();
    await expect(popover(page).locator('.pdf-note-text')).toContainText('Paragraph 40 of a long comment.');
    const fit = await popover(page).evaluate(element => {
      const text = element.querySelector('.pdf-suggestion-body'), tools = element.querySelector('.pdf-note-tools');
      const frame = element.getBoundingClientRect(), body = text.getBoundingClientRect(), beside = tools.getBoundingClientRect();
      return { scrolls: text.scrollHeight > text.clientHeight + 1, inside: body.bottom <= frame.bottom + 1, onScreen: frame.bottom <= innerHeight + 1, toolsBeside: beside.left >= body.right - 1 && beside.top < body.top + 40 };
    });
    assert.deepEqual(fit, { scrolls: true, inside: true, onScreen: true, toolsBeside: true }, 'a long note scrolls inside its card on the paper');
    await shot(page, '13a-long-note-on-paper');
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
    await sendAll(page);
    await leavesFreely(page);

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
    assert.deepEqual([notes[1].body, notes[1].deletedAt], ['Comment 2', null]);
    await items(page).locator('textarea').press('Enter');
    await expect(card(page, notes[1]).locator('.pdf-note-text')).toHaveText('Several careful sentences');
    assert.equal(notes[1].body, 'Several careful sentences');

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
    await expect(card(page, notes[11]).locator('textarea')).toHaveValue('Comment 12, not saved');
    await page.keyboard.press('Enter');
    // The saved card takes the keyboard back for its text, so the next key waits for that.
    await expect(card(page, notes[12]).locator('.pdf-note-text')).toBeFocused();
    await card(page, notes[11]).locator('textarea').press('Enter');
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
    // The drawer has the same foot: what was saved is sent from there.
    await page.locator('.share-comments-toggle').click();
    await sendAll(page);
    await expect(sentLine(page)).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(drawer).toHaveCount(0);
    await leavesFreely(page);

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
    await sendAll(page);
    await leavesFreely(page);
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
    mock.addVersion(pending);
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
    // A touch screen has no pointer to bring a card's tools out: they are at full strength.
    assert.equal(await editButton(items(page).first()).evaluate(element => getComputedStyle(element).opacity), '1');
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

    // A comment deleted elsewhere, and that sent: its text is saved as a new one, and the drawer, which covers the page,
    // says so.
    Object.assign(second, { deletedAt: mock.now(), sentDeleted: true });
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

  // 8. Versions of the paper: the page opens the latest, names the others in a menu, and never changes version by
  //    itself. A comment is made on the version shown, and is shown on another one where the author's Papilot placed it.
  {
    const TOKEN = 'tok_versions_paper_12345';
    const share = mock.addShare(TOKEN, 'shr_versions01', 'Papilot: Structured Review Loops for LaTeX Papers', { pdf: await buildDraftPdf(), pageCount: DRAFT_PAGES });
    share.versions[0].createdAt = '2026-12-12T09:00:00.000Z';
    const reviewer = mock.addReviewer(share, 'Ada Lovelace');
    const carried = mock.addComment(share, reviewer, 'Say what the loop returns.', { kind: null, rect: [0.2, 0.3, 0.6, 0.32], rects: [[0.2, 0.3, 0.6, 0.32]], quote: 'structured review loops' });
    const left = mock.addComment(share, reviewer, 'This paragraph repeats the abstract.', { rect: [0.7, 0.5, 0.7, 0.5] });
    mock.addVersion(share).createdAt = '2026-12-20T08:05:00.000Z';
    mock.place(carried, 2, { rect: [0.2, 0.4, 0.6, 0.42], rects: [[0.2, 0.4, 0.6, 0.42]] });
    const context = await dated();
    await remember(context, share, reviewer);
    const page = await openTab(context, 'versions');
    const pages = page.locator('.pdf-pages');
    const where = item => item.locator('.note-where');
    const tag = comment => page.locator(`.note-tag[data-note="${comment.clientId}"]`);
    const options = versionMenu(page).locator('option');
    const notice = page.locator('.share-version-notice');

    // The latest version opens, and only it is downloaded. The menu says which version this is, when each was shared
    // and which is the latest.
    await openPaper(page, TOKEN);
    await expect(pages).toHaveText(`/ ${PAPER_PAGES}`);
    assert.deepEqual(share.downloads, [2]);
    await expect(versionMenu(page)).toHaveValue('2');
    await expect(versionMenu(page)).toHaveAccessibleName('Version');
    await expect(options).toHaveText(['Version 2 (latest) · Dec 20, 2026', 'Version 1 · Dec 12, 2026']);
    await expect(page.locator('.share-version-name')).toHaveText('Version 2');
    await expect(notice).toHaveCount(0);
    // The comment the author's Papilot placed on this version is at that place, and its card says where it comes from.
    // The one without a place here is listed apart, with no mark on the page.
    await expect(items(page)).toHaveCount(2);
    await expect(where(card(page, carried))).toHaveText('From version 1 · Page 1');
    await expect(tag(carried)).toHaveCount(1);
    const markTop = async () => (await page.locator(`.note-mark[data-note="${carried.clientId}"]`).first().boundingBox()).y - (await page.locator('.pdf-container .page[data-page-number="1"]').boundingBox()).y;
    const placedAt = await markTop();
    await expect(otherVersions(page)).toHaveCount(1);
    await expect(page.locator('.share-other-versions h3')).toHaveText('On other versions');
    await expect(where(otherVersions(page).first())).toHaveText('Version 1 · Page 1 · Sticky note');
    await expect(tag(left)).toHaveCount(0);
    await expect(page.locator('.share-comment-status')).toHaveCount(0);
    await shot(page, '27-versions-latest');
    await inDark(page, '27-versions-latest-dark');

    // A new comment is made on the version shown.
    await addNote(page, 'Made on the second version.', [0.5, 0.2]);
    await expect(items(page)).toHaveCount(3);
    assert.equal(share.writes.at(-1).version, 2);
    assert.equal(live(share).at(-1).version, 2);
    // A carried comment is edited where it is shown, and stays the comment made on version 1.
    await tag(carried).click();
    await popover(page).locator('.pdf-note-text').click();
    await popover(page).locator('.pdf-note-input').fill('Say what the loop returns, in one sentence.');
    await popover(page).locator('.pdf-note-input').press('Enter');
    await expect.poll(() => carried.body).toBe('Say what the loop returns, in one sentence.');
    assert.equal(carried.version, 1);
    await expect(where(card(page, carried))).toHaveText('From version 1 · Page 1');
    await expect(tag(carried)).toHaveCount(1);
    await shot(page, '28-versions-new-comment');

    // Choosing a comment listed under the other versions opens the version it was made on, with its note open.
    await otherVersions(page).first().getByRole('button', { name: 'Open version 1 to show note 3' }).click();
    await expect(pages).toHaveText(`/ ${DRAFT_PAGES}`);
    await expect(versionMenu(page)).toHaveValue('1');
    assert.deepEqual(share.downloads, [2, 1]);
    await expect(card(page, left)).toHaveClass(/active/);
    await expect(popover(page).locator('.pdf-note-text')).toHaveText('This paragraph repeats the abstract.');
    await expect(popover(page)).toBeFocused();
    await expect(tag(left)).toHaveCount(1);
    // On its own version the carried comment is at its own mark, and says nothing about versions.
    await expect(where(card(page, carried))).toHaveText('Page 1');
    assert.ok(Math.abs(await markTop() - placedAt) > 20, 'the placement and the mark are different places');
    await expect(otherVersions(page)).toHaveCount(1);
    await expect(where(otherVersions(page).first())).toHaveText(/^Version 2 · Page 1/);
    await shot(page, '29-versions-first');

    // Back by the menu, which keeps the keyboard.
    await versionMenu(page).selectOption('2');
    await expect(pages).toHaveText(`/ ${PAPER_PAGES}`);
    await expect(versionMenu(page)).toBeFocused();

    // The author shares a newer version while a note is being written. The menu has it at once; the notice waits for
    // the note, so nothing moves under the reviewer's hands, and the note is saved on the version it was written on.
    await writeNote(page, 'Still typing when the author updates', [0.6, 0.6]);
    mock.addVersion(share).createdAt = '2026-12-20T15:30:00.000Z';
    await refocus(page);
    await expect(options).toHaveCount(3);
    await expect(notice).toHaveCount(0);
    await expect(composer(page)).toHaveValue('Still typing when the author updates');
    await expect(composer(page)).toBeFocused();
    await composer(page).press('Enter');
    await expect(items(page)).toHaveCount(4);
    assert.equal(share.writes.at(-1).version, 2);
    // The notice says so and offers the version. The page stays on the one it shows.
    await expect(notice).toContainText('The author shared version 3.');
    await expect(notice).toHaveAttribute('role', 'status');
    await expect(pages).toHaveText(`/ ${PAPER_PAGES}`);
    await expect(versionMenu(page)).toHaveValue('2');
    assert.deepEqual(share.downloads, [2, 1, 2]);
    // Two versions shared on one day are told apart by the time.
    await expect(options).toHaveText(['Version 3 (latest) · Dec 20, 2026, 3:30 PM', 'Version 2 · Dec 20, 2026, 8:05 AM', 'Version 1 · Dec 12, 2026']);
    await shot(page, '30-version-notice');
    await inDark(page, '30-version-notice-dark');
    // An edit open in the panel is not disturbed by a refresh either.
    await editButton(card(page, left)).click();
    await card(page, left).locator('textarea').fill('This paragraph repeats the abstract. Cut it.');
    await refocus(page);
    await expect.poll(() => share.views).toBeGreaterThan(2);
    await expect(card(page, left).locator('textarea')).toHaveValue('This paragraph repeats the abstract. Cut it.');
    await expect(card(page, left).locator('textarea')).toBeFocused();
    await card(page, left).locator('textarea').press('Enter');
    await expect.poll(() => left.body).toBe('This paragraph repeats the abstract. Cut it.');
    assert.equal(left.version, 1);
    // The notice's button opens the version, and the keyboard goes to the menu that names it.
    await notice.getByRole('button', { name: 'Open version 3' }).click();
    await expect(versionMenu(page)).toHaveValue('3');
    await expect(notice).toHaveCount(0);
    await expect(versionMenu(page)).toBeFocused();
    assert.deepEqual(share.downloads, [2, 1, 2, 3]);
    await shot(page, '31-versions-third');

    // A notice that is closed stays closed; the version is in the menu, which lists every version. The page is still on
    // the version it showed, and a comment made there is taken, whichever is the latest.
    mock.addVersion(share).createdAt = '2026-12-22T10:00:00.000Z';
    await refocus(page);
    await expect(notice).toContainText('The author shared version 4.');
    await notice.getByRole('button', { name: 'Close' }).click();
    await expect(notice).toHaveCount(0);
    await expect(versionMenu(page)).toBeFocused();
    await expect(versionMenu(page)).toHaveValue('3');
    const views = share.views;
    await refocus(page);
    await expect.poll(() => share.views).toBeGreaterThan(views);
    await expect(notice).toHaveCount(0);
    const four = ['Version 4 (latest) · Dec 22, 2026', 'Version 3 · Dec 20, 2026, 3:30 PM', 'Version 2 · Dec 20, 2026, 8:05 AM', 'Version 1 · Dec 12, 2026'];
    await expect(options).toHaveText(four);
    await addNote(page, 'Written on version 3 after version 4 was shared', [0.4, 0.45]);
    await expect(items(page)).toHaveCount(5);
    assert.equal(share.writes.at(-1).version, 3);
    const behind = live(share).at(-1);
    assert.equal(behind.version, 3);

    // A download that fails leaves the version on screen, and says why.
    await page.route(/\/api\/s\/pdf\?version=4$/, route => route.abort('failed'), { times: 1 });
    await versionMenu(page).selectOption('4');
    await expect(page.locator('.share-banner[role="alert"]')).toHaveText('Could not open version 4. Check your connection and try again.');
    await expect(versionMenu(page)).toHaveValue('3');
    await expect(tag(behind)).toHaveCount(1);
    await page.locator('.share-banner[role="alert"]').getByRole('button', { name: 'Close' }).click();

    // While a version downloads, the menu names it and shows that it is on its way. The one on screen stays until then.
    const release = hold(share, 'pdf');
    await versionMenu(page).selectOption('4');
    await expect(page.locator('.share-version')).toHaveAttribute('aria-busy', 'true');
    await expect(versionMenu(page)).toHaveValue('4');
    await expect(page.locator('.share-version .spinner')).toHaveCount(1);
    await expect(tag(behind)).toHaveCount(1);
    await shot(page, '32-version-opening');
    release();
    await expect(page.locator('.share-version')).not.toHaveAttribute('aria-busy', 'true');
    await expect(tag(behind)).toHaveCount(0);
    assert.deepEqual(share.downloads, [2, 1, 2, 3, 4]);
    await expect(options).toHaveText(four);
    // The comment made on the version left behind is listed under the other versions, where it is edited without
    // opening anything.
    await expect(otherVersions(page).filter({ hasText: 'Written on version 3 after version 4 was shared' })).toHaveCount(1);
    await expect(where(card(page, behind))).toHaveText(/^Version 3 · Page 1/);
    await card(page, behind).locator('.pdf-note-text').click();
    await card(page, behind).locator('textarea').fill('Edited from the list of other versions');
    await card(page, behind).locator('textarea').press('Enter');
    await expect(card(page, behind).locator('.pdf-note-text')).toHaveText('Edited from the list of other versions');
    assert.equal(behind.body, 'Edited from the list of other versions');
    assert.deepEqual(share.downloads, [2, 1, 2, 3, 4], 'editing it opened nothing');
    await shot(page, '33-versions-fourth');
    await inDark(page, '33-versions-fourth-dark');
    // Its number opens the version it was made on, any version at all, and it is deleted there like any other.
    await card(page, behind).getByRole('button', { name: /^Open version 3 to show note \d+$/ }).click();
    await expect(versionMenu(page)).toHaveValue('3');
    await expect(tag(behind)).toHaveCount(1);
    await expect(card(page, behind)).toHaveClass(/active/);
    assert.deepEqual(share.downloads, [2, 1, 2, 3, 4, 3]);
    await deleteButton(card(page, behind)).click();
    await expect(items(page)).toHaveCount(4);
    assert.ok(behind.deletedAt);

    // A version chosen from the keyboard while a note is being written on the paper: no press elsewhere has saved the
    // note, so choosing does, on the version it was written on, before the pages change.
    await writeNote(page, 'Being written when another version is chosen', [0.5, 0.35]);
    await versionMenu(page).focus();
    await expect(composer(page)).toHaveValue('Being written when another version is chosen');
    await versionMenu(page).selectOption('4');
    await expect.poll(() => live(share).at(-1).body).toBe('Being written when another version is chosen');
    const typed = live(share).at(-1);
    assert.equal(typed.version, 3);
    await expect(where(card(page, typed))).toHaveText(/^Version 3 · Page 1/);
    await expect(versionMenu(page)).toHaveValue('4');
    await expect(page.locator('.share-version')).not.toHaveAttribute('aria-busy', 'true');
    await expect(composer(page)).toHaveCount(0);
    await expect(tag(typed)).toHaveCount(0);
    assert.deepEqual(share.downloads, [2, 1, 2, 3, 4, 3, 4]);

    // The author shares a version while the reviewer works. A send reads the share again, so the notice comes without
    // the tab having been left.
    mock.addVersion(share).createdAt = '2026-12-23T10:00:00.000Z';
    await sendAll(page);
    await expect(notice).toContainText('The author shared version 5.');
    // Opened from the menu, the latest version has been seen: back on an earlier one, its notice does not come again.
    await versionMenu(page).selectOption('5');
    await expect(notice).toHaveCount(0);
    await expect(versionMenu(page)).toHaveValue('5');
    await versionMenu(page).selectOption('3');
    await expect(tag(typed)).toHaveCount(1);
    await expect(versionMenu(page)).toHaveValue('3');
    await expect(notice).toHaveCount(0);
    assert.deepEqual(share.downloads, [2, 1, 2, 3, 4, 3, 4, 5, 3]);
    await context.close();
  }

  // 8b. Undo of a deletion the author does not have yet is nothing at all: the comment returns as itself, and a send has
  //     nothing to deliver. Once the deletion is sent, the comment stays deleted and Undo writes a new one.
  {
    const TOKEN = 'tok_undo_paper_123456789';
    const share = mock.addShare(TOKEN, 'shr_undo01', 'Papilot: Structured Review Loops for LaTeX Papers', { pdf: await buildDraftPdf(), pageCount: DRAFT_PAGES });
    const reviewer = mock.addReviewer(share, 'Ada Lovelace');
    const carried = mock.addComment(share, reviewer, 'Say what the loop returns.', { kind: null, rect: [0.2, 0.3, 0.6, 0.32], rects: [[0.2, 0.3, 0.6, 0.32]], quote: 'structured review loops' });
    const point = mock.addComment(share, reviewer, 'Cite the earlier system here.', { rect: [0.6, 0.2, 0.6, 0.2] });
    mock.addVersion(share);
    mock.place(carried, 2, { rect: [0.2, 0.4, 0.6, 0.42], rects: [[0.2, 0.4, 0.6, 0.42]] });
    mock.place(point, 2);
    const context = await desktop();
    await remember(context, share, reviewer);
    const page = await openTab(context, 'undo');
    const count = foot(page).locator('.share-send-count');
    const brand = foot(page).locator('.share-brand-link');
    const mark = comment => page.locator(`.note-mark[data-note="${comment.clientId}"]`).first();
    const at = async target => Object.values(await target.boundingBox()).map(Math.round);
    const panelUndo = page.locator('.note-dismissed').getByRole('button', { name: 'Undo' });
    // The saves and deletions since the last look, by the comment each names.
    const requests = () => share.writes.splice(0).map(write => `${write.method} ${write.clientId === carried.clientId ? 'carried' : write.clientId === point.clientId ? 'point' : 'new'}`);
    const listRead = () => page.waitForResponse(response => new URL(response.url()).pathname === '/api/s/comments' && response.request().method() === 'GET' && response.ok());
    await openPaper(page, TOKEN);
    await expect(items(page)).toHaveCount(2);
    await expect(versionMenu(page)).toHaveValue('2');
    await expect(brand).toBeVisible();
    const author = authorHas(share);
    const placed = await at(mark(carried));

    // Deleted from its card. The author still has the comment, so the deletion is one change to send, and leaving asks.
    await deleteButton(card(page, carried)).click();
    await expect(items(page)).toHaveCount(1);
    await expect(count).toHaveText('1 change not sent');
    await expect(mark(carried)).toHaveCount(0);
    assert.equal(await leaveAsks(page), true, 'a deletion is not sent');
    await shot(page, '33b-undo-offered');
    // Undone. The comment is back as it was: first in the list, marked at its placement, from version 1, with nothing
    // on its card about sending.
    await panelUndo.click();
    await expect(items(page)).toHaveCount(2);
    await expect(items(page).first()).toHaveAttribute('data-note', carried.clientId);
    await expect(card(page, carried).locator('.note-where')).toHaveText('From version 1 · Page 1');
    await expect(card(page, carried).locator('.note-number')).toBeFocused();
    assert.deepEqual(await at(mark(carried)), placed, 'the mark is at the placement');
    await expect(otherVersions(page)).toHaveCount(0);
    await expect(page.locator('.share-comment-status')).toHaveCount(0);
    // Nothing is left to send and nothing can be: the foot is as it was, and leaving is free.
    await expect(sendButton(page)).toHaveCount(0);
    await expect(brand).toBeVisible();
    await leavesFreely(page, 'a deletion that was undone leaves nothing to send');
    assert.deepEqual(requests(), ['DELETE carried', 'PUT carried'], 'undo saves the comment itself');
    assert.deepEqual(authorHas(share), author, 'the author has what it had');
    assert.deepEqual([carried.deletedAt, carried.placements.length, live(share).length], [null, 1, 2]);
    assert.deepEqual(share.sends, []);
    // The list says the same when it is read again.
    let read = listRead();
    await refocus(page);
    await read;
    await expect(items(page)).toHaveCount(2);
    await expect(sendButton(page)).toHaveCount(0);
    await shot(page, '33c-undone');

    // From the note on the paper, with an edit that was not sent: the foot counts what it counted before the deletion.
    await editCard(card(page, point), 'Cite the earlier system, and say how this differs.');
    await expect(count).toHaveText('1 comment not sent');
    await page.locator(`.note-tag[data-note="${point.clientId}"]`).click();
    await popover(page).locator('.pdf-note-delete').click();
    await expect(items(page)).toHaveCount(1);
    await expect(count).toHaveText('1 change not sent');
    await page.locator('.pdf-suggestion-undo').getByRole('button', { name: 'Undo' }).click();
    await expect(items(page)).toHaveCount(2);
    await expect(unsentMark(card(page, point))).toHaveText('Edited, not sent');
    await expect(count).toHaveText('1 comment not sent');
    assert.deepEqual(requests(), ['PUT point', 'DELETE point', 'PUT point']);
    assert.deepEqual(authorHas(share), author);
    assert.deepEqual(share.sends, []);

    // The deletion is sent before Undo is pressed. The service keeps the comment deleted, so Undo, which asks for the
    // comment itself first, writes it as a new one: the reviewer's alone, and without a place on this version yet.
    await deleteButton(card(page, carried)).click();
    await sendAll(page);
    assert.deepEqual(share.sends, [2]);
    assert.equal(carried.sentDeleted, true);
    requests();
    await panelUndo.click();
    await expect(items(page)).toHaveCount(2);
    assert.deepEqual(requests(), ['PUT carried', 'PUT new']);
    const again = live(share).at(-1);
    assert.deepEqual([again.body, again.version, again.placements.length, again.sentBody], ['Say what the loop returns.', 1, 0, null]);
    assert.ok(carried.deletedAt, 'a comment whose deletion was sent stays deleted');
    await expect(otherVersions(page)).toHaveCount(1);
    await expect(unsentMark(card(page, again))).toHaveText('Not sent');
    await expect(count).toHaveText('1 comment not sent');
    await expect(page.locator('.share-banner')).toHaveCount(0);

    // The same when another tab sent the deletion. This tab hears of it from the answer, and reads again what is left
    // to send: the other tab's send took the rest.
    await deleteButton(card(page, point)).click();
    await expect(count).toHaveText('2 changes not sent');
    assert.deepEqual(await sendElsewhere(origin, TOKEN, reviewer), { sentAt: point.sentAt, changes: 2 });
    requests();
    read = listRead();
    await panelUndo.click();
    await read;
    await expect(items(page)).toHaveCount(2);
    assert.deepEqual(requests(), ['PUT point', 'PUT new']);
    assert.ok(point.deletedAt);
    await expect(unsentMark(card(page, again))).toHaveCount(0);
    await expect(page.locator('.share-comment-unsent')).toHaveText(['Not sent']);
    await expect(count).toHaveText('1 comment not sent');

    // A deletion left unsent is still counted after a reload, and leaving then asks nothing: this visit made none of
    // what waits to be sent.
    await deleteButton(card(page, again)).click();
    await expect(count).toHaveText('2 changes not sent');
    assert.equal(await leaveAsks(page), true, 'this visit deleted a comment the author has');
    await page.reload();
    await paperShown(page);
    await expect(items(page)).toHaveCount(1);
    await expect(count).toHaveText('2 changes not sent');
    await leavesFreely(page, 'a deletion an earlier visit left unsent is not this visit\'s to ask about');
    await context.close();
  }

  // 9. Sending: the author has nothing of a comment, an edit or a deletion until the reviewer sends.
  {
    const TOKEN = 'tok_sending_paper_123456';
    const OTHER = 'tok_sending_other_123456';
    const share = mock.addShare(TOKEN, 'shr_sending01', 'Papilot: Structured Review Loops for LaTeX Papers');
    mock.addShare(OTHER, 'shr_sending02', 'Another Paper');
    const reviewer = mock.addReviewer(share, 'Ada Lovelace');
    const had = mock.addComment(share, reviewer, 'Define the loop before this paragraph.', { rect: [0.3, 0.2, 0.3, 0.2] });
    const kept = mock.addComment(share, reviewer, 'Cite the earlier system here.', { rect: [0.6, 0.3, 0.6, 0.3] });
    const earlier = mock.addComment(share, reviewer, 'Left unsent on an earlier visit.', { rect: [0.4, 0.45, 0.4, 0.45], sent: false });
    const context = await dated();
    await remember(context, share, reviewer);
    const page = await openTab(context, 'sending');
    const asked = [];
    page.on('dialog', dialog => {
      asked.push(`${dialog.type()}: ${dialog.message()}`);
      void dialog.dismiss();
    });
    const count = foot(page).locator('.share-send-count');
    const failure = foot(page).locator('[role="alert"]');
    await openPaper(page, TOKEN);
    await expect(items(page)).toHaveCount(3);
    await expect(page.locator('.share-version')).toHaveCount(0);

    // A comment the author has says nothing. One it does not have says so, and the foot counts what a send would
    // deliver, says until when the link works, and has the button. A visit that only reads is free to leave.
    await expect(unsentMark(card(page, had))).toHaveCount(0);
    await expect(unsentMark(card(page, earlier))).toHaveText('Not sent');
    await expect(foot(page)).toHaveCount(1);
    await expect(count).toHaveText('1 comment not sent');
    // Which day, and when it gives the time of day, is checked with the page's clock set (9b).
    await expect(foot(page)).toContainText('This link works until ');
    await expect(sendButton(page)).toBeVisible();
    await expect(foot(page).locator('.share-brand-link')).toHaveCount(0);
    await leavesFreely(page, 'a visit that wrote nothing does not ask, whatever an earlier one left unsent');
    await shot(page, '34-send-one-unsent');

    // An edit of a comment the author has reads differently from a comment it never had. Leaving now asks.
    await editCard(card(page, kept), 'Cite the earlier system, and say how this differs.');
    await expect(unsentMark(card(page, kept))).toHaveText('Edited, not sent');
    await expect(count).toHaveText('2 comments not sent');
    assert.equal(await leaveAsks(page), true, 'this visit changed a comment and has not sent it');
    // A deletion of a comment the author has is delivered by a send too.
    await deleteButton(card(page, had)).click();
    await expect(items(page)).toHaveCount(2);
    await expect(count).toHaveText('3 changes not sent');
    assert.deepEqual(delivered(share), ['Define the loop before this paragraph.', 'Cite the earlier system here.'], 'the author has nothing of this yet');
    assert.deepEqual(share.sends, []);
    await shot(page, '35-send-changes');
    await inDark(page, '35-send-changes-dark');

    // A send that fails says so in the foot. Nothing is lost, and the button sends again.
    share.failSends = 1;
    await sendButton(page).click();
    await expect(failure).toHaveText('Could not send your comments.');
    await expect(count).toHaveText('3 changes not sent');
    await expect(unsentMark(card(page, kept))).toHaveText('Edited, not sent');
    assert.deepEqual(share.sends, []);
    await page.route('**/api/s/send', route => route.abort('failed'), { times: 1 });
    await sendButton(page).click();
    await expect(failure).toHaveText('Could not send your comments. Check your connection and try again.');
    await expect(sendButton(page)).toBeFocused();
    await shot(page, '36-send-failed');
    assert.equal(await leaveAsks(page), true);

    // While it sends, the button says so, and a second press sends nothing more. A change made meanwhile waits for it.
    const release = hold(share, 'send');
    await sendButton(page).click();
    const sending = foot(page).getByRole('button', { name: 'Sending…' });
    await expect(sending).toHaveAttribute('aria-disabled', 'true');
    await expect(failure).toHaveCount(0);
    await expect.poll(() => share.held.send).toBe(1);
    await sending.click({ force: true });
    await sending.press('Enter');
    await expect(sending).toBeFocused();
    assert.equal(await leaveAsks(page), true, 'a send is in flight');
    const writes = share.writes.length;
    await editCard(card(page, earlier), 'Left unsent, and changed while the others were sent.');
    await expect(card(page, earlier).locator('.share-comment-status')).toHaveText('Saving…');
    await page.waitForTimeout(300);
    assert.equal(share.held.send, 1, 'one send is in flight');
    assert.equal(share.writes.length, writes, 'the change waits for the send');
    await shot(page, '37-sending');
    release();
    // The send delivered what the service had; the change made meanwhile is the reviewer's alone again.
    await expect(card(page, earlier).locator('.pdf-note-text')).toHaveText('Left unsent, and changed while the others were sent.');
    await expect(unsentMark(card(page, earlier))).toHaveText('Edited, not sent');
    await expect(unsentMark(card(page, kept))).toHaveCount(0);
    await expect(count).toHaveText('1 comment not sent');
    assert.deepEqual(share.sends, [3]);
    assert.deepEqual(delivered(share), ['Cite the earlier system, and say how this differs.', 'Left unsent on an earlier visit.']);

    // By keyboard, with an edit still open in the panel: it is saved first, so the send delivers what is on screen.
    // The foot then says the comments were sent, takes the keyboard, and no card says anything.
    await editButton(card(page, kept)).click();
    await card(page, kept).locator('textarea').fill('Cite the earlier system. Typed, then sent without saving first.');
    await sendButton(page).focus();
    await page.keyboard.press('Enter');
    await expect(sentLine(page)).toHaveText('Sent to the author.');
    await expect(sentLine(page)).toHaveAttribute('role', 'status');
    await expect(sentLine(page)).toBeFocused();
    await expect(sendButton(page)).toHaveCount(0);
    await expect(page.locator('.share-comment-status')).toHaveCount(0);
    assert.deepEqual(share.sends, [3, 2]);
    assert.deepEqual(delivered(share), ['Cite the earlier system. Typed, then sent without saving first.', 'Left unsent, and changed while the others were sent.']);
    await leavesFreely(page, 'everything is sent');
    await shot(page, '38-sent');
    await inDark(page, '38-sent-dark');

    // The line stays until something is pending again.
    await editCard(card(page, earlier), 'Changed again.');
    await expect(sentLine(page)).toHaveCount(0);
    await expect(count).toHaveText('1 comment not sent');
    // By keyboard, with a note still being written on the paper: no press elsewhere has saved it, so the send does,
    // and delivers it with the rest.
    await writeNote(page, 'Typed on the paper, then sent by keyboard.', [0.3, 0.6]);
    await sendButton(page).focus();
    await expect(composer(page)).toHaveValue('Typed on the paper, then sent by keyboard.');
    await page.keyboard.press('Enter');
    await expect(sentLine(page)).toHaveText('Sent to the author.');
    assert.deepEqual(share.sends, [3, 2, 2]);
    assert.deepEqual(delivered(share), ['Cite the earlier system. Typed, then sent without saving first.', 'Changed again.', 'Typed on the paper, then sent by keyboard.']);
    await expect(items(page)).toHaveCount(3);
    await expect(composer(page)).toHaveCount(0);
    await expect(page.locator('.share-comment-status')).toHaveCount(0);

    // A send that finds nothing to deliver says nothing: the edit it saved first put back the text the author has.
    // The button goes without a request, and the keyboard is given the panel's heading.
    await editCard(card(page, kept), 'Changed, to be changed back.');
    await expect(count).toHaveText('1 comment not sent');
    await editButton(card(page, kept)).click();
    await card(page, kept).locator('textarea').fill('Cite the earlier system. Typed, then sent without saving first.');
    await sendButton(page).focus();
    await page.keyboard.press('Enter');
    await expect(sendButton(page)).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Your comments' })).toBeFocused();
    await expect(sentLine(page)).toHaveCount(0);
    await expect(page.locator('.share-comment-status')).toHaveCount(0);
    assert.equal(kept.body, 'Cite the earlier system. Typed, then sent without saving first.');
    assert.deepEqual(share.sends, [3, 2, 2], 'nothing was sent');
    await leavesFreely(page, 'the author has everything');

    // An edit that cannot be saved stops the send: the author would get the old text. The foot says so for as long as
    // it is so. Saved again, the line goes, and the count and the button stay.
    await editCard(card(page, earlier), 'Changed once more.');
    await expect(count).toHaveText('1 comment not sent');
    await editButton(card(page, kept)).click();
    await card(page, kept).locator('textarea').fill('This one does not reach the service at first.');
    share.failWrites = 1;
    await sendButton(page).focus();
    await page.keyboard.press('Enter');
    await expect(failure).toHaveText('One of your comments is not saved.');
    await expect(card(page, kept).locator('[role="alert"]')).toHaveText('Could not save');
    assert.deepEqual(share.sends, [3, 2, 2]);
    await shot(page, '38b-send-stopped');
    await card(page, kept).locator('textarea').press('Enter');
    await expect(unsentMark(card(page, kept))).toHaveText('Edited, not sent');
    await expect(failure).toHaveCount(0);
    await expect(count).toHaveText('2 comments not sent');
    await expect(sendButton(page)).toBeVisible();
    // Discarded, the text that could not be saved is gone, and the line with it.
    await editButton(card(page, kept)).click();
    await card(page, kept).locator('textarea').fill('Nor does this one.');
    share.failWrites = 1;
    await sendButton(page).focus();
    await page.keyboard.press('Enter');
    await expect(failure).toHaveText('One of your comments is not saved.');
    await card(page, kept).getByRole('button', { name: 'Discard changes' }).click();
    await expect(failure).toHaveCount(0);
    await expect(count).toHaveText('2 comments not sent');
    assert.deepEqual(share.sends, [3, 2, 2]);

    // Another link in this tab asks first while this visit's comments are not sent.
    await page.evaluate(token => { location.hash = `#${token}`; }, OTHER);
    await expect.poll(() => asked.splice(0)).toEqual(['confirm: Open the other paper? Your comments on this one are not sent yet.']);
    await expect.poll(() => page.evaluate(() => location.hash)).toBe(`#${TOKEN}`);

    // The link ends with comments unsent. Its screen keeps them, to be copied, beside text that was not saved.
    await addNote(page, 'Written just before the link ended.', [0.5, 0.6]);
    await expect(items(page)).toHaveCount(4);
    await editButton(card(page, kept)).click();
    await card(page, kept).locator('textarea').fill('Typed and never saved.');
    share.status = 'expired';
    await refocus(page);
    await expect(page.getByRole('heading', { name: 'This share link has expired' })).toBeFocused();
    await expect(page.locator('.share-state-unsent p')).toHaveText('3 comments were not sent. Copy them to keep them.');
    await expect(page.locator('.share-state-unsent textarea')).toHaveValue(/^Page 1\nThis one does not reach the service at first\.\n\nPage 1\nChanged once more\.\n\nPage 1\n(> .+\n)?Written just before the link ended\.$/);
    await expect(page.locator('.share-state-unsent textarea')).toHaveJSProperty('readOnly', true);
    await expect(page.locator('.share-state-unsaved textarea')).toHaveValue('Typed and never saved.');
    await leavesFreely(page, 'nothing is left to send');
    await shot(page, '39-expired-with-unsent');
    await inDark(page, '39-expired-with-unsent-dark');
    await context.close();
  }

  // 9b. Until when the link works: the foot gives the day, and the time of day too in the link's last two days. The
  //     page's clock is set, so the answer does not depend on the day this runs.
  {
    const TOKEN = 'tok_until_paper_123456789';
    const share = mock.addShare(TOKEN, 'shr_until01', 'Papilot: Structured Review Loops for LaTeX Papers', { expiresAt: '2027-01-26T09:30:00.000Z' });
    const reviewer = mock.addReviewer(share, 'Ada Lovelace');
    mock.addComment(share, reviewer, 'Left unsent on an earlier visit.', { sent: false });
    const context = await dated();
    await remember(context, share, reviewer);
    const page = await openTab(context, 'until');
    // A minute more than two days before the link ends, and then a minute less.
    await page.clock.setFixedTime(new Date('2027-01-24T09:29:00.000Z'));
    await openPaper(page, TOKEN);
    await expect(foot(page)).toContainText('This link works until Jan 26, 2027.');
    await page.clock.setFixedTime(new Date('2027-01-24T09:31:00.000Z'));
    await page.reload();
    await paperShown(page);
    await expect(foot(page)).toContainText('This link works until Jan 26, 2027, 9:30 AM.');
    await shot(page, '39b-send-last-days');
    await context.close();
  }

  // 10. Versions and sending on a 360px phone, light and dark, the dark one with reduced motion.
  for (const scheme of ['light', 'dark']) {
    const TOKEN = `tok_rounds_phone_${scheme}_12345`;
    const share = mock.addShare(TOKEN, `shr_rounds_phone_${scheme}`, 'Structured Review Loops for LaTeX Papers', { pdf: await buildDraftPdf(), pageCount: DRAFT_PAGES });
    share.versions[0].createdAt = '2026-12-12T09:00:00.000Z';
    const reviewer = mock.addReviewer(share, 'Katherine Johnson');
    const carried = mock.addComment(share, reviewer, 'Use the full name on first mention.', { kind: null, rect: [0.2, 0.3, 0.6, 0.32], rects: [[0.2, 0.3, 0.6, 0.32]], quote: 'structured review loops' });
    mock.addComment(share, reviewer, 'This paragraph repeats the abstract.', { rect: [0.7, 0.5, 0.7, 0.5] });
    mock.addVersion(share).createdAt = '2026-12-20T08:05:00.000Z';
    mock.place(carried, 2);
    mock.addComment(share, reviewer, 'Tighten the introduction framing here.', { rect: [0.3, 0.12, 0.3, 0.12], sent: false });
    const context = await browser.newContext({
      viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true, colorScheme: scheme, locale: 'en-US', timezoneId: 'UTC',
      reducedMotion: scheme === 'dark' ? 'reduce' : 'no-preference',
    });
    await remember(context, share, reviewer);
    const page = await openTab(context, `rounds phone ${scheme}`);
    await openPaper(page, TOKEN);
    const drawer = page.locator('dialog.share-comments-drawer[open]');
    const height = async target => Math.round((await target.boundingBox()).height);

    // The toolbar keeps to one line with the version menu in it, and nothing runs off the screen.
    await expect(versionMenu(page)).toHaveValue('2');
    await expect(page.locator('.share-version-short')).toHaveText('v2');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'nothing is wider than the screen');
    assert.ok(await height(page.locator('.pdf-toolbar')) <= 60, 'the toolbar is one line');
    assert.ok(await height(page.locator('.share-version')) >= 36, 'the version menu is a touch target');
    await shot(page, `40-phone-versions-${scheme}`);

    await page.locator('.share-comments-toggle').tap();
    await expect(drawer.locator('.note-list > li')).toHaveCount(3);
    await expect(drawer.locator('.share-other-versions .note-list > li')).toHaveCount(1);
    await expect(drawer.locator('.share-send-count')).toHaveText('1 comment not sent');
    const send = drawer.getByRole('button', { name: 'Send', exact: true });
    assert.ok(await height(send) >= 36, 'Send is a touch target');
    await expect(send).toBeInViewport({ ratio: 1 });
    await shot(page, `41-phone-send-${scheme}`);
    await send.tap();
    await expect(drawer.locator('.share-sent')).toHaveText('Sent to the author.');
    assert.deepEqual(share.sends, [1]);
    await shot(page, `42-phone-sent-${scheme}`);

    // A newer version is announced in the drawer, which covers the page; its button closes the drawer and opens it.
    mock.addVersion(share).createdAt = '2026-12-21T08:05:00.000Z';
    await refocus(page);
    const notice = drawer.locator('.share-version-notice');
    await expect(notice).toContainText('The author shared version 3.');
    const open = notice.getByRole('button', { name: 'Open version 3' });
    assert.ok(await height(open) >= 36 && await height(notice.getByRole('button', { name: 'Close' })) >= 36, 'the notice has touch targets');
    await shot(page, `43-phone-version-notice-${scheme}`);
    await open.tap();
    await expect(drawer).toHaveCount(0);
    await expect(versionMenu(page)).toHaveValue('3');
    // The drawer went with the button, so the keyboard is back on the button that opened the drawer.
    await expect(page.locator('.share-comments-toggle')).toBeFocused();
    await expect(page.locator('.share-version-notice')).toHaveCount(0);
    await shot(page, `44-phone-versions-third-${scheme}`);
    await context.close();
  }

  // The link token and the participant token travel in headers only, and nothing broke the CSP.
  assert.deepEqual(urls.filter(url => /tok_/.test(url)), [], 'no request URL carries a token');
  assert.deepEqual(problems, [], 'no CSP violations or uncaught errors');
  console.log(`share viewer checks passed; screenshots in ${path.relative(process.cwd(), screenshots)}`);
} catch (error) {
  // What every open page showed when the check failed.
  const pages = browser.contexts().flatMap(context => context.pages());
  await Promise.all(pages.map((page, index) => shot(page, `failure-${index + 1}`).catch(() => {})));
  throw error;
} finally {
  await browser.close();
  await app.close();
}
