import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentQuestion, TimelineItem } from '../src/shared.ts';
import { resolveQuoteOffset } from '../src/web/chat-search.ts';
import { copyLayout, formulaSource, renderedRange, selectionWithFormulas, sourceBetween, withWholeFormulas, type TextPiece } from '../src/web/formula-text.ts';
import { AnsweredQuestions } from '../src/web/question-card.tsx';
import { answerPayload, answersTo, chooseOption, digitOf, isAnswered, nextOpenQuestion, questionFocusTarget, takesOwnAnswer, typingPauseLeft, writeAnswer } from '../src/web/question-draft.ts';
import { canScrollInDirection, ScrollFollow, verticalDelta } from '../src/web/scroll-follow.ts';
import { ComposerDraft, InactiveTaskError } from '../src/web/composer.ts';
import { answersReplaceTool, apartFromFailures, dispatchRows, openTurns, toolState, turnProcesses } from '../src/web/turn-process.ts';

// "The bound α≤1 holds for x2." as KaTeX renders it, with its LaTeX beside it.
const pieces: TextPiece[] = [
  { start: 0, end: 10, source: 'The bound ', formula: false },
  { start: 10, end: 13, source: '$\\alpha \\le 1$', formula: true },
  { start: 13, end: 24, source: ' holds for ', formula: false },
  { start: 24, end: 26, source: '\\[x^2\\]', formula: true },
  { start: 26, end: 27, source: '.', formula: false },
];
const rendered = 'The bound α≤1 holds for x2.';

test('question clipboard rows keep option text and descriptions separate and omit shortcuts', () => {
  const element = (tagName: string, name: string, parentElement?: HTMLElement, display = '') => ({
    tagName, classList: { contains: (value: string) => value === name }, parentElement, style: { display },
  } as unknown as HTMLElement);
  for (const tag of ['BUTTON', 'LABEL']) {
    const option = element(tag, 'answer-option'), text = element('SPAN', 'answer-text', option);
    assert.equal(copyLayout(option), 'block');
    assert.equal(copyLayout(text), 'keep');
    // A drag confined to one option clones its children without .answer-text.
    for (const parent of [text, undefined]) {
      assert.equal(copyLayout(element('SPAN', 'answer-label', parent)), 'block');
      assert.equal(copyLayout(element('SMALL', 'answer-description', parent)), 'block');
    }
    assert.equal(copyLayout(element('KBD', 'answer-key', option)), 'omit');
    assert.equal(copyLayout(element('SPAN', '', text, 'none')), 'omit');
    assert.equal(copyLayout(element('SMALL', '', element('P', ''))), 'keep');
  }
});

test('plain question selections clean shortcut badges even without a formula', () => {
  // Model the rows in a cloned range. Only a block replacement starts a new line.
  const pieces = ['1. The original', '2', 'Neither'];
  const rows = ['answer-label', 'answer-key', 'answer-label'].map((name, index) => ({
    name, classList: { contains: (key: string) => key === name }, style: {}, dataset: {}, attributes: [],
    childNodes: [pieces[index]],
    remove() { pieces[index] = ''; },
    replaceWith() { pieces[index] += '\n'; },
  }));
  const doc = {
    body: { append() {} },
    createElement: () => ({
      ownerDocument: doc, style: {}, append() {}, remove() {},
      querySelector: (selector: string) => rows.find(row => selector.split(/,\s*/).includes('.' + row.name)),
      querySelectorAll: (selector: string) => selector === '*' ? rows : [],
      get innerText() { return pieces.join(''); },
    }),
  };
  const range = { startContainer: { ownerDocument: doc }, endContainer: {}, cloneContents() {} };
  const selection = { rangeCount: 1, getRangeAt: () => range } as unknown as Selection;
  assert.equal(selectionWithFormulas(selection)?.text, '1. The original\nNeither');
});

test('a quote holds the LaTeX of every formula it touches, whole', () => {
  assert.equal(sourceBetween(pieces, 0, 27), 'The bound $\\alpha \\le 1$ holds for \\[x^2\\].');
  assert.equal(sourceBetween(pieces, 4, 11), 'bound $\\alpha \\le 1$');
  assert.equal(sourceBetween(pieces, 14, 19), 'holds');
  assert.deepEqual(renderedRange(pieces, 4, 24), { start: 4, end: 13 });
  assert.deepEqual(renderedRange(pieces, 12, 14), { start: 10, end: 13 }, 'part of a formula covers all of it');
});

test('copy and quote keep TeX comments, indentation and the final line break inside delimiters', () => {
  const tex = '  a = b % first step\n    + c % last step\n';
  for (const display of [false, true]) {
    const formula = {
      querySelector: () => ({ textContent: tex }),
      classList: { contains: (name: string) => name === 'katex-display' && display },
    } as unknown as Element;
    const source = formulaSource(formula);
    const expected = display ? '\\[' + tex + '\\]' : '$' + tex + '$';
    assert.equal(source, expected);
    const parts = [{ start: 0, end: 5, source, formula: true }];
    assert.equal(sourceBetween(parts, 1, 2), expected);
    assert.deepEqual(resolveQuoteOffset(parts, 'a=b+c', expected), { start: 0, end: 5 });
  }
});

test('only an active comment on the last TeX line needs a newline before the delimiter', () => {
  for (const [tex, comment] of [
    ['a % first\n  + b % last', true], ['a % first\n  + b', false], ['a % last\n', false],
    ['a \\%', false], ['a \\\\%', true], ['a \\\\\\%', false], ['a \\% % last', true],
  ] as const) {
    for (const display of [false, true]) {
      const formula = { querySelector: () => ({ textContent: tex }), classList: { contains: () => display } } as unknown as Element;
      const body = tex + (comment ? '\n' : '');
      assert.equal(formulaSource(formula), display ? '\\[' + body + '\\]' : '$' + body + '$');
    }
  }
});

test('a selection ending at the first rendered glyph excludes hidden MathML until it takes a character', () => {
  const glyphs = { textContent: 'a+b' };
  const formula = { closest: () => null, querySelector: (selector: string) => selector === '.katex-html' ? glyphs : null };
  for (const endOffset of [0, 1]) {
    let end = '', prefix = '';
    const inside = {
      selectNodeContents(node: unknown) { prefix = node === glyphs ? '' : 'hidden MathML'; },
      setEnd(_node: unknown, offset: number) { prefix += glyphs.textContent.slice(0, offset); },
      toString: () => prefix,
    };
    const selected = {
      startContainer: { ownerDocument: { createRange: () => inside } },
      endContainer: { parentElement: { closest: () => formula } }, endOffset,
      cloneRange: () => ({ setEndBefore: () => { end = 'before'; }, setEndAfter: () => { end = 'after'; } }),
    };
    withWholeFormulas(selected as unknown as Range);
    assert.equal(end, endOffset ? 'after' : 'before');
  }
});

test('backward copy and quote ignore KaTeX layout after the last visible glyph', () => {
  for (const [tex, last] of [['a_1', '1'], ['\\frac{1}{2}', '1'], ['\\sqrt{x}', 'x']]) {
    const formula = { closest: () => null, querySelector: () => ({}) };
    for (const mode of ['copy', 'quote'] as const) {
      for (const offset of [0, 1]) {
        const inside = {
          selectNodeContents() {}, setStart() {}, toString: () => last.slice(offset) + '\u200b',
        };
        const startContainer = { ownerDocument: { createRange: () => inside }, parentElement: { closest: () => formula } };
        let start = 'glyph';
        const selected = {
          startContainer, startOffset: offset, endContainer: {},
          cloneRange: () => ({ startContainer, startOffset: offset, setStartBefore: () => { start = 'before'; }, setStartAfter: () => { start = 'after'; } }),
        };
        withWholeFormulas(selected as unknown as Range, mode);
        assert.equal(start, offset ? 'after' : mode === 'copy' ? 'before' : 'glyph', tex);
      }
    }
  }
});

test('a LaTeX quote resolves to the rendered characters it was taken from', () => {
  // The recorded offsets hold, even for part of a formula.
  assert.deepEqual(resolveQuoteOffset(pieces, rendered, 'bound $\\alpha \\le 1$', 4, 11), { start: 4, end: 11 });
  // The message changed: the quote is found by its source.
  assert.deepEqual(resolveQuoteOffset(pieces, rendered, 'bound $\\alpha \\le 1$ holds', 0, 3), { start: 4, end: 19 });
  // Quotes saved with the rendered characters still resolve, by offset or by text.
  assert.deepEqual(resolveQuoteOffset(pieces, rendered, 'α≤1 holds', 10, 19), { start: 10, end: 19 });
  assert.deepEqual(resolveQuoteOffset(pieces, rendered, 'α≤1 holds'), { start: 10, end: 19 });
  assert.equal(resolveQuoteOffset(pieces, rendered, 'not there', 0, 3), null);
});

test('a nested scroller consumes each direction only until its corresponding edge', () => {
  const output = { scrollHeight: 640, clientHeight: 240, scrollTop: 160 };
  assert.equal(canScrollInDirection(output, -80), true);
  assert.equal(canScrollInDirection(output, 80), true);
  output.scrollTop = 400;
  assert.equal(canScrollInDirection(output, -1), true);
  assert.equal(canScrollInDirection(output, 1), false);
  output.scrollTop = 0;
  assert.equal(canScrollInDirection(output, -1), false);
  assert.equal(canScrollInDirection(output, 1), true);
  output.clientHeight = output.scrollHeight;
  assert.equal(canScrollInDirection(output, 1), false);
});

test('any scroll up stops following; only coming back to the end resumes', () => {
  const box = { scrollTop: 600, scrollHeight: 1000, clientHeight: 400 }, follow = new ScrollFollow(true);
  follow.moved(box);
  box.scrollTop = 590; follow.scrolled(box);
  assert.equal(follow.following, false, 'ten pixels are enough');
  box.scrollHeight = 1300; follow.scrolled(box);
  assert.equal(follow.following, false, 'new text does not resume');
  box.scrollTop = 850; follow.scrolled(box);
  assert.equal(follow.following, false, '50 px from the end is still reading');
  box.scrollTop = 862; follow.scrolled(box);
  assert.equal(follow.following, true);
});

test('touch and wheel gestures ignore vertical drift during horizontal scrolling', () => {
  assert.equal(verticalDelta(145, -10), 0);
  assert.equal(verticalDelta(-145, 10), 0);
  assert.equal(verticalDelta(10, -145), -145);
  assert.equal(verticalDelta(-10, 145), 145);
});

test('elastic overscroll at either edge creates no scroll direction', () => {
  for (const bottom of [true, false]) {
    const box = { scrollTop: bottom ? 600 : 0, scrollHeight: bottom ? 1000 : 420, clientHeight: 400 };
    const follow = new ScrollFollow(bottom);
    follow.moved(box);
    if (bottom) follow.down(box);
    for (const top of bottom ? [615, 610, 600] : [-15, -5, 0]) {
      box.scrollTop = top;
      follow.scrolled(box);
      assert.equal(follow.following, bottom, `at ${top}`);
    }
    follow.settled();
    assert.equal(follow.following, bottom);
  }
});

test('rebound before scrollend stays paused, while a downward gesture or scrollbar resumes', () => {
  const box = { scrollTop: 600, scrollHeight: 1000, clientHeight: 400 };
  for (const gesture of ['down', 'scrollbar']) {
    const follow = new ScrollFollow(true);
    follow.moved(box);
    follow.up(box);
    for (const distance of [30, 27, 22]) {
      box.scrollTop = 600 - distance;
      follow.scrolled(box);
      assert.equal(follow.following, false);
    }
    if (gesture === 'down') follow.down(box);
    else { follow.settled(); box.scrollTop += 1; follow.scrolled(box); }
    assert.equal(follow.following, true);
    box.scrollTop = 600;
  }
});

test('content that shrinks or grows is not the author scrolling', () => {
  const box = { scrollTop: 600, scrollHeight: 1000, clientHeight: 400 }, follow = new ScrollFollow(true);
  follow.moved(box);
  box.scrollHeight = 900; box.scrollTop = 500; follow.scrolled(box);
  assert.equal(follow.following, true, 'the view stayed at the end');
  box.scrollHeight = 1200; follow.scrolled(box);
  assert.equal(follow.following, true);
});

test('one pixel up is the author, unless shorter content moved the view', () => {
  const box = { scrollTop: 600, scrollHeight: 1000, clientHeight: 400 }, follow = new ScrollFollow(true);
  follow.moved(box);
  box.scrollTop = 599; follow.scrolled(box);
  assert.equal(follow.following, false);
  const shrunk = { ...box, scrollTop: 600 }, clamped = new ScrollFollow(true); clamped.moved(shrunk);
  shrunk.scrollHeight = 999; shrunk.scrollTop = 599; clamped.scrolled(shrunk);
  assert.equal(clamped.following, true, 'the end itself moved up by a pixel');
  shrunk.clientHeight = 430; shrunk.scrollTop = 569; clamped.scrolled(shrunk);
  assert.equal(clamped.following, true, 'a taller chat ends higher');
  shrunk.scrollTop = 568.5; clamped.scrolled(shrunk);
  assert.equal(clamped.following, true, 'less than a pixel is rounding');
  shrunk.scrollTop = 567.5; clamped.scrolled(shrunk);
  assert.equal(clamped.following, false);
});

test('a wheel or finger stops at once, unless there is nowhere to go', () => {
  const fits = new ScrollFollow(true); fits.up({ scrollTop: 0, scrollHeight: 300, clientHeight: 400 });
  assert.equal(fits.following, true);
  const box = { scrollTop: 600, scrollHeight: 1000, clientHeight: 400 }, follow = new ScrollFollow(true);
  follow.up(box); assert.equal(follow.following, false);
  follow.down({ ...box, scrollTop: 500 }); assert.equal(follow.following, false);
  follow.down(box); assert.equal(follow.following, true);
});

const item = (id: string, type: string, extra: Partial<TimelineItem> = {}) => ({ id, taskId: 't', type, text: id, status: 'completed', createdAt: 1, ...extra }) as TimelineItem;
const user = (id: string) => item(id, 'user');
const idle = { status: 'idle', turnId: null } as const;
const folded = (entries: TimelineItem[][], task: Parameters<typeof openTurns>[1] = idle) =>
  [...new Set(turnProcesses(entries, openTurns(entries, task)).values())].map(process => process.items.map(entry => entry.id));

test('recorded answers include selectable separators between independently formatted choices', () => {
  const answered = [
    { question: 'Sections?', answers: ['Introduction', 'Proofs'] },
    { question: 'Bounds?', answers: ['$a < b$', '$c < d$'] },
  ];
  const html = renderToStaticMarkup(createElement(AnsweredQuestions, { item: item('ask', 'answer', { meta: { answered } }) }));
  assert.ok(html.includes('<dd>Introduction, Proofs</dd>'));
  assert.ok(html.includes('<dd>$a &lt; b$, $c &lt; d$</dd>'));
});

test('a finished turn folds its steps and narration, and keeps its answer', () => {
  const entries = [[user('u')], [item('t:1:a', 'assistant')], [item('t:1:b', 'command'), item('t:1:c', 'files')], [item('t:1:d', 'assistant')], [item('t:1:e', 'command')], [item('t:1:f', 'assistant')], [item('t:1:g', 'assistant')]];
  assert.deepEqual(folded(entries), [['t:1:a', 't:1:b', 't:1:c', 't:1:d', 't:1:e']], 'an answer in two messages stays whole');
  assert.deepEqual(folded(entries.slice(0, 4)), [['t:1:a', 't:1:b', 't:1:c']]);
  assert.deepEqual(folded([[user('u')], [item('t:1:b', 'command'), item('t:1:c', 'files')], [item('t:1:d', 'assistant')]]), [], 'a single line has nothing to save');
  assert.deepEqual(folded([[user('u')], [item('a', 'assistant')], [item('b', 'command')], [item('c', 'assistant')]]), [], 'items without a turn stay');
});

test('failures, answered questions and dispatch cards stay out of the fold', () => {
  const entries = [[user('u')], [item('t:1:a', 'assistant')], [item('t:1:b', 'command'), item('t:1:bad', 'command', { status: 'failed' })],
    [item('t:1:ask', 'tool', { meta: { answered: [{ question: 'Which?', answers: ['This'] }] } })], [item('t:1:route', 'tool', { text: 'workflow_route · 2' })],
    [item('t:1:c', 'command')], [item('t:1:d', 'assistant')]];
  assert.deepEqual(folded(entries), [['t:1:a', 't:1:b', 't:1:c']]);
  const process = turnProcesses(entries, new Set()).get(5)!;
  assert.equal(process.at, 1); assert.deepEqual([...process.folded.keys()], [1, 2, 5]);
});

test('every failure of a group gets a line of its own, in order', () => {
  const ok = (id: string) => item(id, 'command'), bad = (id: string) => item(id, 'command', { status: 'failed' });
  const ids = (entry: TimelineItem[]) => apartFromFailures(entry).map(part => part.map(step => step.id));
  assert.deepEqual(ids([bad('a'), bad('b')]), [['a'], ['b']]);
  assert.deepEqual(ids([ok('a'), ok('b'), bad('c'), ok('d'), bad('e')]), [['a', 'b'], ['c'], ['d'], ['e']]);
  const steps = [ok('a'), ok('b')];
  assert.equal(apartFromFailures(steps)[0], steps, 'a group without failures stays as it is');
});

test('a dispatch keeps all worker states, even when the first worker fails', () => {
  const route = item('t:1:route', 'tool', { text: 'workflow_route · 2' });
  const workers = ['failed', 'completed'].map((status, i) => item('t:1:w' + i, 'tool', { text: 'workflow_delegate · ' + i, status }));
  const entry = [route, ...workers];
  assert.deepEqual(apartFromFailures(entry), [entry]);
  assert.deepEqual(apartFromFailures(entry)[0].slice(1).map(toolState), ['failed', '']);
  assert.deepEqual(folded([[item('t:1:a', 'assistant')], entry, [item('t:1:b', 'command')], [item('t:1:c', 'assistant')]]), [['t:1:a', 't:1:b']]);
});

test('open turns still separate failed commands from collapsible tool groups', () => {
  const ok = item('t:1:a', 'command'), failed = item('t:1:b', 'command', { status: 'failed' });
  const entry = [ok, failed, item('t:1:c', 'command')];
  for (const status of ['failed', 'interrupted', 'running'] as const) {
    const entries = [[item('t:1:start', 'assistant')], entry, [item('t:1:end', 'assistant')]];
    assert.deepEqual(folded(entries, { status, turnId: '1' }), []);
    assert.deepEqual(apartFromFailures(entry), [[ok], [failed], [entry[2]]]);
  }
});

test('a completed race exposes its failed worker once and preserves both workers and their steps', () => {
  const route = item('t:1:route', 'tool', { text: 'workflow_route · 1' });
  const race = item('t:1:race', 'tool', { text: 'workflow_race · Proofs' });
  const failed = item('t:1:bad', 'tool', { parent: race.id, text: 'workflow_racer · First', status: 'failed', detail: 'Timed out' });
  const winner = item('t:1:win', 'tool', { parent: race.id, text: 'workflow_racer · Second' });
  const check = item('t:1:check', 'command', { parent: failed.id, status: 'failed' });
  const steps = new Map([[race.id, [failed, winner]], [failed.id, [check]], ['other', [failed]]]);
  const rows = dispatchRows([route, race], steps);
  assert.deepEqual(rows.failures, [failed]);
  assert.deepEqual(rows.details, [route, race]);
  assert.deepEqual(rows.rowSteps.get(race.id), [winner]);
  assert.deepEqual(rows.rowSteps.get(failed.id), [check]);
  assert.deepEqual([...rows.byId.values()], [route, race, failed, winner, check]);
  assert.deepEqual(steps.get(race.id), [failed, winner]);
});

test('an answer replaces a successful AskUserQuestion but keeps terminal diagnostics', () => {
  const ask = item('t:1:ask', 'tool', { text: 'AskUserQuestion', meta: { answered: [{ question: 'Which?', answers: ['This'] }] } });
  assert.equal(answersReplaceTool(ask), true);
  for (const status of ['failed', 'declined', 'interrupted']) {
    const result = { ...ask, status, detail: 'Could not deliver answer' };
    assert.equal(answersReplaceTool(result), false);
    assert.deepEqual(folded([[item('t:1:a', 'command')], [result], [item('t:1:b', 'command')], [user('retry')]]), [['t:1:a', 't:1:b']]);
  }
});

test('only an inactive task rejection can rearm an unchanged held send', async () => {
  const saved = new Map<string, string>();
  const composer = new ComposerDraft('draft', { getItem: key => saved.get(key) ?? null, setItem: (key, value) => { saved.set(key, value); }, removeItem: key => { saved.delete(key); } }, () => 'id');
  const send = { dispatch: 'steer', draft: 'Use this table.' } as const;
  composer.edit(send.draft);
  composer.hold(send);
  assert.equal(await composer.submit('draft', async () => { throw new InactiveTaskError(); }), false);
  assert.equal(composer.held, send);
  await assert.rejects(composer.submit('draft', async () => { throw new Error('Forbidden'); }), /Forbidden/);
  assert.equal(composer.held, null);
  composer.hold(send);
  await composer.submit('draft', async () => { composer.edit('Updated'); throw new InactiveTaskError(); });
  assert.equal(composer.held, null);
  assert.equal(composer.text, 'Updated');
});

test('a held message belongs to the task and is taken once', () => {
  const saved = new Map<string, string>();
  const composer = new ComposerDraft('draft', { getItem: key => saved.get(key) ?? null, setItem: (key, value) => { saved.set(key, value); }, removeItem: key => { saved.delete(key); } }, () => 'id');
  let changes = 0; composer.subscribe(() => { changes++; });
  const send = { dispatch: 'steer', draft: 'Use this table.' } as const;
  composer.hold(send);
  assert.equal(composer.getSnapshot().held, send);
  assert.equal(composer.release(), send); assert.equal(composer.release(), null);
  assert.equal(composer.getSnapshot().held, null); assert.equal(changes, 2);
});

test('a turn at work or cut short stays open until the next one starts', () => {
  const entries = [[user('u')], [item('t:1:a', 'assistant')], [item('t:1:b', 'command')], [item('t:1:c', 'assistant')]];
  assert.equal(folded(entries, { status: 'running', turnId: '1' }).length, 0);
  assert.equal(folded(entries, { status: 'waiting_input', turnId: null }).length, 0);
  assert.equal(folded(entries, { status: 'interrupted', turnId: '1' }).length, 0);
  assert.equal(folded(entries, { status: 'failed', turnId: null }).length, 0);
  const stopped = [...entries.slice(0, 3), [item('t:1:d', 'command', { status: 'interrupted' })]];
  assert.equal(folded(stopped).length, 0);
  assert.equal(folded(stopped, { status: 'running', turnId: '2' }).length, 1, 'a retry folds the turn it replaces');
  assert.equal(folded([...stopped, [user('v')]], { status: 'running', turnId: null }).length, 1);
});

const scope: AgentQuestion = { id: 'scope', question: 'Scope?', options: [{ label: 'Intro' }, { label: 'Model' }, { label: 'Proofs' }] };
const many: AgentQuestion = { ...scope, id: 'many', multiSelect: true };

test('one choice replaces the last, several toggle, and typed answers follow the same rule', () => {
  let draft = chooseOption({}, scope, 'Intro'); draft = chooseOption(draft, scope, 'Model');
  assert.deepEqual(answersTo(draft, scope), ['Model']);
  draft = writeAnswer(draft, scope, ' All of it ');
  assert.deepEqual(answersTo(draft, scope), ['All of it']);
  assert.deepEqual(answersTo(chooseOption(draft, scope, 'Intro'), scope), ['Intro']);
  draft = chooseOption(chooseOption(chooseOption(draft, many, 'Proofs'), many, 'Intro'), many, 'Model');
  draft = writeAnswer(chooseOption(draft, many, 'Model'), many, 'Figures');
  assert.deepEqual(answerPayload(draft, [scope, many]), { scope: 'All of it', many: ['Intro', 'Proofs', 'Figures'] }, 'in the order offered');
  assert.equal(isAnswered(writeAnswer({}, scope, '  '), scope), false);
});

test('duplicate option labels represent one answer for single and multiple choice', () => {
  const options = [{ label: 'Model', description: 'First' }, { label: 'Model', description: 'Second' }, { label: 'Proofs' }];
  for (const multiSelect of [true, false]) {
    const question = { ...scope, options, multiSelect };
    const draft = chooseOption({}, question, 'Model');
    assert.deepEqual(answersTo(draft, question), ['Model']);
    assert.deepEqual(answerPayload(draft, [question]), { scope: multiSelect ? ['Model'] : 'Model' });
    assert.deepEqual(answersTo(chooseOption(draft, question, 'Proofs'), question), multiSelect ? ['Model', 'Proofs'] : ['Proofs']);
    assert.deepEqual(answersTo(writeAnswer(draft, question, ' Model '), question), ['Model']);
  }
});

test('a public question cannot read a private draft or submit a duplicate ID in either order', () => {
  const key = { id: 'value', question: 'Key?', isSecret: true };
  const name = { id: 'value', question: 'Name?', isSecret: false };
  const draft = writeAnswer({}, key, 'private-fixture');
  assert.deepEqual(answersTo(draft, name), []);
  assert.deepEqual(answersTo(writeAnswer(draft, name, 'private-fixture'), name), []);
  assert.deepEqual(answerPayload(draft, [key]), { value: 'private-fixture' });
  const choice = { ...scope, secret: true };
  assert.deepEqual(answersTo(chooseOption({}, choice, 'Model'), scope), []);
  for (const questions of [[key, name], [name, key]]) {
    assert.throws(() => answerPayload(draft, questions), /unique question IDs/i);
  }
});

test('questions named like built-in properties are questions like any other', () => {
  const named = ['constructor', 'toString', '__proto__', 'hasOwnProperty'].map(id => ({ ...many, id }));
  assert.deepEqual(named.map(question => answersTo({}, question)), [[], [], [], []]);
  assert.equal(nextOpenQuestion({}, named, 0), 1);
  const draft = named.reduce((draft, question) => chooseOption(draft, question, 'Model'), {});
  assert.deepEqual(named.map(question => answersTo(draft, question)), named.map(() => ['Model']));
  assert.deepEqual(Object.entries(answerPayload(draft, named)), named.map(question => [question.id, ['Model']]));
});

test('the next open question wraps around and ends when all are answered', () => {
  const questions = [scope, many, { ...scope, id: 'last' }];
  assert.equal(nextOpenQuestion({}, questions, 0), 1);
  assert.equal(nextOpenQuestion(chooseOption({}, many, 'Intro'), questions, 2), 0);
  assert.equal(nextOpenQuestion({}, [scope], 0), -1);
  assert.equal(takesOwnAnswer({ ...scope, isOther: false }), false);
  assert.equal(takesOwnAnswer({ id: 'x', question: 'Why?', isOther: false }), true);
});

test('returning to a question puts Enter on the selected option before the first option', () => {
  const question = { id: 'choice', question: 'Which version?', options: [{ label: 'Alpha' }, { label: 'Beta' }] };
  const draft = chooseOption({}, question, 'Beta');
  assert.equal(nextOpenQuestion(draft, [question, scope], 0), 1);
  const options = question.options.map(({ label }) => ({
    label, matches: (selector: string) => selector.includes('[aria-pressed="true"]') && answersTo(draft, question).includes(label),
  }));
  const focused = questionFocusTarget(options)!;
  assert.equal(focused.label, 'Beta');
  assert.deepEqual(answersTo(chooseOption(draft, question, focused.label), question), ['Beta']);
  assert.equal(questionFocusTarget(options.slice(0, 1)), options[0]);
  assert.equal(questionFocusTarget([]), undefined);
});

test('Previous restores a typed answer so Enter submits it instead of the first option', () => {
  const choice = { id: 'choice', question: 'Which version?', options: [{ label: 'Alpha' }, { label: 'Beta' }] };
  const questions = [choice, scope];
  let draft = writeAnswer({}, choice, 'Gamma');
  assert.equal(nextOpenQuestion(draft, questions, 0), 1);
  draft = chooseOption(draft, scope, 'Model');
  const options = choice.options.map(({ label }) => ({ value: label, matches: () => false }));
  const own = { value: draft.choice.custom };
  assert.equal(questionFocusTarget(options, own), own);
  assert.equal(nextOpenQuestion(draft, questions, 0), -1);
  assert.deepEqual(answerPayload(draft, questions), { choice: 'Gamma', scope: 'Model' });
  assert.equal(questionFocusTarget(options, { value: ' ' }), options[0]);
  const blank = { value: '' };
  assert.equal(questionFocusTarget([], blank), blank);
  const selected = { value: 'Beta', matches: () => true };
  assert.equal(questionFocusTarget([...options, selected], own), selected);
});

test('question shortcuts use the number row with Option and ignore keypad navigation', () => {
  const optionTwo = { code: 'Digit2', key: '™', altKey: true };
  assert.equal(digitOf({ code: 'Digit1', key: '¡' }), 0);
  assert.equal(digitOf(optionTwo), 1);
  assert.equal(digitOf({ code: 'Numpad2', key: 'ArrowDown' }), null);
  assert.equal(digitOf({ code: 'Numpad7', key: 'Home' }), null);
  assert.equal(digitOf({ code: 'Numpad3', key: 'PageDown' }), null);
  assert.equal(digitOf({ code: 'Numpad2', key: '2' }), 1);
  assert.equal(digitOf({ code: 'Numpad9', key: '9' }), 8);
  assert.equal(digitOf({ code: 'Digit0', key: '0' }), null);
});

test('a question waits for a pause in typing', () => {
  assert.equal(typingPauseLeft(10_000, 10_400), 1_100);
  assert.equal(typingPauseLeft(10_000, 11_500), 0);
  assert.equal(typingPauseLeft(0, 10_000), 0);
});
