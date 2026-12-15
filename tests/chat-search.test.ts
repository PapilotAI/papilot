import test from 'node:test';
import assert from 'node:assert/strict';
import { findTextMatches, mapMatchesToSegments, resolveTextOffset } from '../src/web/chat-search.ts';
import { ReviewDraft, reviewNoteSummary, reviewSubmission, type ReviewMark } from '../src/web/review-draft.ts';
import { readNotesInstructions, reviewNotesInstructions } from '../src/notes.ts';

const storage = () => {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) || null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  };
};

test('findTextMatches finds non-overlapping case-insensitive matches across ASCII and Unicode', () => {
  assert.deepEqual(findTextMatches('Alpha beta ALPHA alpha', 'alpha'), [
    { start: 0, end: 5 },
    { start: 11, end: 16 },
    { start: 17, end: 22 },
  ]);
  assert.deepEqual(findTextMatches('aaaa', 'aa'), [
    { start: 0, end: 2 },
    { start: 2, end: 4 },
  ]);
  assert.deepEqual(findTextMatches('收敛速度与收敛分析', '收敛'), [
    { start: 0, end: 2 },
    { start: 5, end: 7 },
  ]);
  assert.deepEqual(findTextMatches('Hello world', '   '), []);
  assert.deepEqual(findTextMatches('', 'hello'), []);
});

test('mapMatchesToSegments maps matches across inline markdown text nodes', () => {
  // Simulates: "Use <code>Theorem 2</code> in <strong>Section 3</strong>."
  const parts = ['Use ', 'Theorem 2', ' in ', 'Section 3', '.'];
  const full = parts.join('');
  const segments = parts.map(text => ({ length: text.length }));

  const crossInline = findTextMatches(full, 'use theorem 2 in section');
  assert.deepEqual(mapMatchesToSegments(segments, crossInline), [
    { startNodeIndex: 0, startOffset: 0, endNodeIndex: 3, endOffset: 7 },
  ]);

  const multi = findTextMatches('foo bar foo', 'foo');
  assert.deepEqual(mapMatchesToSegments([{ length: 5 }, { length: 6 }], multi), [
    { startNodeIndex: 0, startOffset: 0, endNodeIndex: 0, endOffset: 3 },
    { startNodeIndex: 1, startOffset: 3, endNodeIndex: 1, endOffset: 6 },
  ]);

  assert.deepEqual(mapMatchesToSegments([], [{ start: 0, end: 2 }]), []);
  assert.deepEqual(mapMatchesToSegments([{ length: 3 }], [{ start: 0, end: 5 }]), []);
});

test('resolveTextOffset prefers exact recorded offsets and falls back cleanly on drift', () => {
  const text = 'The bound is tight, and the bound holds for all n >= 1.';
  const secondStart = text.lastIndexOf('bound');
  // Disambiguates the second occurrence of "bound".
  assert.deepEqual(resolveTextOffset(text, 'bound', secondStart, secondStart + 5), {
    start: secondStart,
    end: secondStart + 5,
  });

  // Stale offsets fall back to exact substring match.
  assert.deepEqual(resolveTextOffset(text, 'tight', 0, 5), {
    start: text.indexOf('tight'),
    end: text.indexOf('tight') + 5,
  });

  // Collapsed whitespace fallback matches formatted markdown text.
  const spaced = 'Line one\n   line   two\nline three';
  const match = resolveTextOffset(spaced, 'one line two');
  assert.ok(match);
  assert.equal(spaced.slice(match.start, match.end), 'one\n   line   two');

  assert.equal(resolveTextOffset(text, 'missing phrase'), null);
  assert.equal(resolveTextOffset(text, '   '), null);
});

test('ReviewDraft supports multiple chat annotations mixed with PDF notes across reload and undo', () => {
  const saved = storage();
  const draft = new ReviewDraft('chat-task', saved);

  const chatMark1: ReviewMark = {
    strip: 'chat:a1',
    round: 0,
    where: 'Chat · Codex',
    quote: 'We tightened Theorem 2.',
    rects: [],
    region: false,
    chat: { itemId: 'a1', speaker: 'Codex', createdAt: 100, startOffset: 0, endOffset: 23 },
  };
  const chatMark2: ReviewMark = {
    strip: 'chat:a1',
    round: 0,
    where: 'Chat · Codex',
    quote: 'Assumption 1 is now explicit.',
    rects: [],
    region: false,
    chat: { itemId: 'a1', speaker: 'Codex', createdAt: 100, startOffset: 24, endOffset: 53 },
  };
  const pdfMark: ReviewMark = {
    strip: '1:after.svg',
    round: 1,
    stop: 0,
    where: 'Round 1 · PDF page 2 · After · main.tex:12–15',
    quote: 'Theorem 2',
    rects: [[0.1, 0.2, 0.4, 0.25]],
    region: false,
  };

  const id1 = draft.add(chatMark1, true)!;
  const id2 = draft.add(chatMark2, true)!;
  const id3 = draft.add(pdfMark, false)!;
  assert.notEqual(id1, id2);
  draft.edit(id1, 'Keep the original constant C.');
  draft.edit(id2, 'Move this to the appendix.');
  draft.edit(id3, 'Bold the heading.');

  // Persists cleanly across reload.
  const reopened = new ReviewDraft('chat-task', saved);
  assert.equal(reopened.getSnapshot().notes.length, 3);
  const summaries = reviewSubmission(reopened.getSnapshot()).notes.map(reviewNoteSummary);
  assert.equal(summaries.length, 3);
  assert.equal(summaries[0].where, 'Chat · Codex');
  assert.deepEqual(summaries[0].chat, chatMark1.chat);
  assert.equal(summaries[1].where, 'Chat · Codex');
  assert.deepEqual(summaries[1].chat, chatMark2.chat);
  assert.equal(summaries[2].chat, undefined);

  // Undo/redo removes and restores chat notes cleanly.
  reopened.remove(id2);
  assert.equal(reopened.getSnapshot().notes.length, 2);
  assert.equal(reopened.undo(), true);
  assert.equal(reopened.getSnapshot().notes.length, 3);
  assert.equal(reopened.getSnapshot().notes[1].comment, 'Move this to the appendix.');
});

test('reviewNotesInstructions serializes chat-only and mixed notes and round-trips through readNotesInstructions', () => {
  const chatOnly = [
    {
      where: 'Chat · Codex',
      quote: 'We dropped Lemma 3.',
      comment: 'Please restore Lemma 3 in the appendix.',
      chat: { itemId: 'a1', speaker: 'Codex', createdAt: 10, startOffset: 0, endOffset: 19 },
    },
    {
      where: 'Chat · You',
      quote: 'Check the convergence rate',
      comment: 'Specifically for the non-convex case.',
      chat: { itemId: 'u1', speaker: 'You', createdAt: 5, startOffset: 0, endOffset: 26 },
    },
  ];
  const chatPrompt = reviewNotesInstructions(chatOnly, 'Address both points.');
  assert.match(chatPrompt, /^Respond to these annotated excerpts from the conversation\./);
  assert.match(chatPrompt, /   Chat excerpt: "We dropped Lemma 3\."/);
  assert.doesNotMatch(chatPrompt, /PDF text:/);
  const parsedChat = readNotesInstructions(chatPrompt);
  assert.deepEqual(parsedChat, [
    { where: 'Chat · Codex', quote: 'We dropped Lemma 3.', comment: 'Please restore Lemma 3 in the appendix.' },
    { where: 'Chat · You', quote: 'Check the convergence rate', comment: 'Specifically for the non-convex case.' },
  ]);

  const mixed = [
    {
      where: 'Round 1 · PDF page 1 · After · main.tex:4',
      quote: 'fast algorithm',
      comment: 'State the complexity.',
    },
    chatOnly[0],
  ];
  const mixedPrompt = reviewNotesInstructions(mixed);
  assert.match(mixedPrompt, /quotes an earlier message in this conversation rather than the PDF/);
  assert.match(mixedPrompt, /   PDF text: "fast algorithm"/);
  assert.match(mixedPrompt, /   Chat excerpt: "We dropped Lemma 3\."/);
  const parsedMixed = readNotesInstructions(mixedPrompt);
  assert.deepEqual(parsedMixed, [
    { where: 'Round 1 · PDF page 1 · After · main.tex:4', quote: 'fast algorithm', comment: 'State the complexity.' },
    { where: 'Chat · Codex', quote: 'We dropped Lemma 3.', comment: 'Please restore Lemma 3 in the appendix.' },
  ]);
});
