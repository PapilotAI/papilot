import test from 'node:test';
import assert from 'node:assert/strict';
import { EditorState, Text } from '@codemirror/state';
import { search, SearchQuery, setSearchQuery } from '@codemirror/search';
import { OverviewSearchRunner, barChanges, changeBars, markCompileBase, problemPositions, searchMarkOffsets, setBase, setProblemLines, type SearchWorkerLike } from '../src/web/source-codemirror.ts';

const text = (value: string) => Text.of(value.split('\n'));

test('untracked files stay unmarked until a comparison base exists', () => {
  const initial = EditorState.create({ doc: 'first', extensions: changeBars(null) });
  const typed = initial.update({ changes: { from: 5, insert: '\nsecond' } }).state;
  assert.deepEqual(barChanges(typed), []);
  const tracked = typed.update({ effects: setBase.of(Text.empty) }).state;
  assert.deepEqual(barChanges(tracked), [{ kind: 'added', from: 0, to: 2 }]);
  const removed = tracked.update({ effects: [setBase.of(text('other')), setBase.of(null)] }).state;
  assert.deepEqual(barChanges(removed), []);
});

test('a committed empty file marks all inserted lines, with or without a final newline', () => {
  for (const doc of ['one\ntwo', 'one\ntwo\n']) {
    const state = EditorState.create({ doc, extensions: changeBars(Text.empty) });
    assert.deepEqual(barChanges(state), [{ kind: 'added', from: 0, to: 2 }]);
  }
});

test('change bars mark the lines that differ from the last commit as the author types', () => {
  const base = 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight';
  let state = EditorState.create({ doc: base.replace('two', 'TWO'), extensions: changeBars(text(base)) });
  assert.deepEqual(barChanges(state), [{ kind: 'modified', from: 1, to: 2 }]);
  state = state.update({ changes: { from: state.doc.length, insert: '\nnine' } }).state;
  const marks = barChanges(state);
  assert.deepEqual(marks[0], { kind: 'modified', from: 1, to: 2 }, 'the earlier change keeps its bar');
  assert.equal(marks.length, 2, 'the new line has a bar of its own');
});

test('a save moves the bars\' base without replacing them, so anything reading them before the save still can', () => {
  const before = EditorState.create({ doc: 'one\nTWO\nthree', extensions: changeBars(text('one\ntwo\nthree')) });
  // Replacing the bars on a save once left a measure, asked for just before,
  // reading a field the new state no longer had.
  const after = before.update({ effects: setBase.of(text('one\nTWO\nthree')) }).state;
  assert.deepEqual(barChanges(after), [], 'nothing differs from the new base');
  const typed = after.update({ changes: { from: 0, insert: 'ONE ' } }).state;
  assert.deepEqual(barChanges(typed), [{ kind: 'modified', from: 0, to: 1 }], 'typing after a save compares with the saved text');
});

test('of several base moves in one update, the last one wins', () => {
  const state = EditorState.create({ doc: 'a\nb', extensions: changeBars(text('a\nb')) });
  const moved = state.update({ effects: [setBase.of(text('x\ny')), setBase.of(text('a\nc'))] }).state;
  assert.deepEqual(barChanges(moved), [{ kind: 'modified', from: 1, to: 2 }]);
});

test('problem positions follow edits before and after diagnostics arrive', () => {
  const doc = 'line 1\nline 2\nline 3\nline 4';
  const saved = EditorState.create({ doc, extensions: changeBars(text(doc)) })
    .update({ effects: markCompileBase.of() }).state;
  const editedDuringBuild = saved.update({ changes: { from: 0, insert: 'in-flight\n' } }).state;
  const marked = editedDuringBuild.update({ effects: setProblemLines.of([3]) }).state;
  assert.deepEqual(marked.field(problemPositions).positions.map(pos => marked.doc.lineAt(pos).number), [4]);
  const inserted = marked.update({ changes: { from: 0, insert: 'top 1\ntop 2\n' } }).state;
  assert.deepEqual(inserted.field(problemPositions).positions.map(pos => inserted.doc.lineAt(pos).number), [6]);
});

test('problem positions survive whole-document draft restoration across file switches', () => {
  const savedDoc = 'line 1\nline 2\nline 3\nline 4\nline 5';
  const draftDoc = 'added\n' + savedDoc;
  // Draft restored before diagnostics arrive (as when switching back to a file).
  const loaded = EditorState.create({ doc: savedDoc, extensions: changeBars(text(savedDoc)) });
  const restored = loaded.update({
    changes: { from: 0, to: savedDoc.length, insert: draftDoc },
    userEvent: 'input.replace',
  }).state;
  const marked = restored.update({ effects: setProblemLines.of([3]) }).state;
  assert.deepEqual(marked.field(problemPositions).positions.map(pos => marked.doc.lineAt(pos).number), [4]);

  // Existing diagnostics also survive a whole-document replacement.
  const markedFirst = loaded.update({ effects: setProblemLines.of([3]) }).state;
  const replacedAfter = markedFirst.update({
    changes: { from: 0, to: savedDoc.length, insert: draftDoc },
    userEvent: 'input.replace',
  }).state;
  assert.deepEqual(replacedAfter.field(problemPositions).positions.map(pos => replacedAfter.doc.lineAt(pos).number), [4]);

  // Truncated/empty drafts clamp positions within doc.length so subsequent edits never throw.
  for (const shrunk of ['alpha', '']) {
    const base = EditorState.create({ doc: 'alpha\nbeta\ngamma', extensions: changeBars(text('alpha\nbeta\ngamma')) })
      .update({ effects: setProblemLines.of([3]) }).state;
    const afterTruncate = base.update({
      changes: { from: 0, to: base.doc.length, insert: shrunk },
      userEvent: 'input.replace',
    }).state;
    for (const pos of afterTruncate.field(problemPositions).positions) {
      assert.ok(pos >= 0 && pos <= afterTruncate.doc.length);
    }
    const edited = afterTruncate.update({ changes: { from: 0, insert: 'x' } }).state;
    assert.equal(edited.doc.toString(), 'x' + shrunk);
  }

  // Inserting immediately before or lengthening the line above a diagnostic keeps it on its line.
  const boundary = EditorState.create({ doc: 'alpha\nbeta\ngamma', extensions: changeBars(text('alpha\nbeta\ngamma')) })
    .update({ effects: setProblemLines.of([2]) }).state;
  const insertedBefore = boundary.update({
    changes: { from: 0, to: boundary.doc.length, insert: 'alpha\nnew\nbeta\ngamma' },
    userEvent: 'input.replace',
  }).state;
  assert.deepEqual(insertedBefore.field(problemPositions).positions.map(pos => insertedBefore.doc.lineAt(pos).number), [3]);
  const lengthenedAbove = boundary.update({
    changes: { from: 0, to: boundary.doc.length, insert: 'alpha-longer\nbeta\ngamma' },
    userEvent: 'input.replace',
  }).state;
  assert.deepEqual(lengthenedAbove.field(problemPositions).positions.map(pos => lengthenedAbove.doc.lineAt(pos).number), [2]);

  // Unchanged interior lines survive nearby edits merged into the same diff hunk.
  const interior = EditorState.create({ doc: 'alpha\nx\ngamma', extensions: changeBars(text('alpha\nx\ngamma')) })
    .update({ effects: setProblemLines.of([2]) }).state;
  const restoredInterior = interior.update({
    changes: { from: 0, to: interior.doc.length, insert: 'alpha\nnew\nx\nGAMMA' },
    userEvent: 'input.replace',
  }).state;
  assert.deepEqual(restoredInterior.field(problemPositions).positions.map(pos => restoredInterior.doc.lineAt(pos).number), [3]);

  // Shared line prefixes (e.g. LaTeX \item) do not steal diagnostics from unchanged lines.
  const itemDoc = 'alpha\n\\item bad\ngamma';
  const itemDraft = 'alpha\n\\item new\n\\item bad\ngamma';
  const itemBefore = EditorState.create({ doc: itemDoc, extensions: changeBars(text(itemDoc)) })
    .update({ effects: setProblemLines.of([2]) }).state;
  const itemAfterRestore = itemBefore.update({
    changes: { from: 0, to: itemDoc.length, insert: itemDraft },
    userEvent: 'input.replace',
  }).state;
  assert.deepEqual(itemAfterRestore.field(problemPositions).positions.map(pos => itemAfterRestore.doc.lineAt(pos).number), [3]);

  const itemRestoredFirst = EditorState.create({ doc: itemDoc, extensions: changeBars(text(itemDoc)) })
    .update({ changes: { from: 0, to: itemDoc.length, insert: itemDraft }, userEvent: 'input.replace' }).state;
  const itemMarkedAfter = itemRestoredFirst.update({ effects: setProblemLines.of([2]) }).state;
  assert.deepEqual(itemMarkedAfter.field(problemPositions).positions.map(pos => itemMarkedAfter.doc.lineAt(pos).number), [3]);

  // Large edits exceeding Myers' edit-distance cap still preserve unchanged line anchors.
  const hugeBase = 'A\nbad\nZ';
  const hugeDraft = 'A\n' + 'new\n'.repeat(511) + 'bad\nchanged';
  const hugeBefore = EditorState.create({ doc: hugeBase, extensions: changeBars(text(hugeBase)) })
    .update({ effects: setProblemLines.of([2]) }).state;
  const hugeRestored = hugeBefore.update({
    changes: { from: 0, to: hugeBase.length, insert: hugeDraft },
    userEvent: 'input.replace',
  }).state;
  assert.deepEqual(hugeRestored.field(problemPositions).positions.map(pos => hugeRestored.doc.lineAt(pos).number), [513]);

  const hugeRestoredFirst = EditorState.create({ doc: hugeBase, extensions: changeBars(text(hugeBase)) })
    .update({ changes: { from: 0, to: hugeBase.length, insert: hugeDraft }, userEvent: 'input.replace' }).state;
  const hugeMarkedAfter = hugeRestoredFirst.update({ effects: setProblemLines.of([2]) }).state;
  assert.deepEqual(hugeMarkedAfter.field(problemPositions).positions.map(pos => hugeMarkedAfter.doc.lineAt(pos).number), [513]);

  // Repeated unchanged lines beyond Myers' edit-distance cap also stay aligned.
  const repeatBase = 'A\nbad\nbad\nZ';
  const repeatDraft = 'A\n' + 'new\n'.repeat(511) + 'bad\nbad\nchanged';
  const repeatBefore = EditorState.create({ doc: repeatBase, extensions: changeBars(text(repeatBase)) })
    .update({ effects: setProblemLines.of([2, 3]) }).state;
  const repeatRestored = repeatBefore.update({
    changes: { from: 0, to: repeatBase.length, insert: repeatDraft },
    userEvent: 'input.replace',
  }).state;
  assert.deepEqual(repeatRestored.field(problemPositions).positions.map(pos => repeatRestored.doc.lineAt(pos).number), [513, 514]);

  // Frequent blank lines and high-frequency repeated unchanged lines stay aligned after large insertions.
  const blankBase = 'A\n\nbad\n\nbad\nZ';
  const blankDraft = 'A\n' + 'new\n\n'.repeat(256) + 'new\n\nbad\n\nbad\nchanged';
  const blankRestored = EditorState.create({ doc: blankBase, extensions: changeBars(text(blankBase)) })
    .update({ effects: setProblemLines.of([3, 5]) }).state
    .update({ changes: { from: 0, to: blankBase.length, insert: blankDraft }, userEvent: 'input.replace' }).state;
  assert.deepEqual(blankRestored.field(problemPositions).positions.map(pos => blankRestored.doc.lineAt(pos).number), [516, 518]);

  const manyRepeatBase = 'A\n' + 'bad\n'.repeat(65) + 'Z';
  const manyRepeatDraft = 'A\n' + 'new\n'.repeat(511) + 'bad\n'.repeat(65) + 'changed';
  const manyRepeatRestored = EditorState.create({ doc: manyRepeatBase, extensions: changeBars(text(manyRepeatBase)) })
    .update({ effects: setProblemLines.of([2, 66]) }).state
    .update({ changes: { from: 0, to: manyRepeatBase.length, insert: manyRepeatDraft }, userEvent: 'input.replace' }).state;
  assert.deepEqual(manyRepeatRestored.field(problemPositions).positions.map(pos => manyRepeatRestored.doc.lineAt(pos).number), [513, 577]);

  // Even beyond the 8,192-edit Myers cap, unique and repeated unchanged anchors stay aligned.
  const beyondBase = 'A\nbad\nZ';
  const beyondDraft = 'A\n' + 'new\n'.repeat(8191) + 'bad\nchanged';
  const beyondRestored = EditorState.create({ doc: beyondBase, extensions: changeBars(text(beyondBase)) })
    .update({ effects: setProblemLines.of([2]) }).state
    .update({ changes: { from: 0, to: beyondBase.length, insert: beyondDraft }, userEvent: 'input.replace' }).state;
  assert.deepEqual(beyondRestored.field(problemPositions).positions.map(pos => beyondRestored.doc.lineAt(pos).number), [8193]);

  const beyondRepeatBase = 'A\n\nbad\n\nbad\nZ';
  const beyondRepeatDraft = 'A\n' + 'new\n\n'.repeat(4100) + 'new\n\nbad\n\nbad\nchanged';
  const beyondRepeatRestored = EditorState.create({ doc: beyondRepeatBase, extensions: changeBars(text(beyondRepeatBase)) })
    .update({ effects: setProblemLines.of([3, 5]) }).state
    .update({ changes: { from: 0, to: beyondRepeatBase.length, insert: beyondRepeatDraft }, userEvent: 'input.replace' }).state;
  assert.deepEqual(beyondRepeatRestored.field(problemPositions).positions.map(pos => beyondRepeatRestored.doc.lineAt(pos).number), [8204, 8206]);

  const denseRepeatDraft = 'A\n' + 'new\n\nbad\n'.repeat(2998) + 'new\n\nbad\n\nbad\nchanged';
  const denseRepeatRestored = EditorState.create({ doc: beyondRepeatBase, extensions: changeBars(text(beyondRepeatBase)) })
    .update({ effects: setProblemLines.of([3, 5]) }).state
    .update({ changes: { from: 0, to: beyondRepeatBase.length, insert: denseRepeatDraft }, userEvent: 'input.replace' }).state;
  assert.deepEqual(denseRepeatRestored.field(problemPositions).positions.map(pos => denseRepeatRestored.doc.lineAt(pos).number), [8998, 9000]);

  const interiorRepeatBase = 'A\n\nbad\n\nbad\n' + 'old\n'.repeat(300) + 'Z';
  const interiorRepeatDraft = 'A\n' + 'new\n\nbad\n'.repeat(460) + 'new\n\nbad\n\nbad\n' + 'new\n\nbad\n'.repeat(2538) + 'changed';
  const interiorRepeatRestored = EditorState.create({ doc: interiorRepeatBase, extensions: changeBars(text(interiorRepeatBase)) })
    .update({ effects: setProblemLines.of([3, 5]) }).state
    .update({ changes: { from: 0, to: interiorRepeatBase.length, insert: interiorRepeatDraft }, userEvent: 'input.replace' }).state;
  assert.deepEqual(interiorRepeatRestored.field(problemPositions).positions.map(pos => interiorRepeatRestored.doc.lineAt(pos).number), [1384, 1386]);

  // Rolling-hash collisions still verify every colliding candidate bucket accurately.
  const collideX = [10, 20, 34, 11, 16, 36, 29, 5, 11, 31, 17, 2];
  const collideY = Array(12).fill(25);
  const collideBase = [...Array.from({ length: 36 }, (_, i) => i + 1), ...collideX, 37, ...collideY, 38].join('\n');
  const collideDraft = [...Array(9000).fill('new'), ...collideY.slice(1), 'new', ...collideY, 'new'].join('\n');
  const collideRestored = EditorState.create({ doc: collideBase, extensions: changeBars(text(collideBase)) })
    .update({ effects: setProblemLines.of([50, 61]) }).state
    .update({ changes: { from: 0, to: collideBase.length, insert: collideDraft }, userEvent: 'input.replace' }).state;
  assert.deepEqual(collideRestored.field(problemPositions).positions.map(pos => collideRestored.doc.lineAt(pos).number), [9013, 9024]);

  // Large all-repeated documents stay linear instead of turning quadratic.
  const repN = 40_000;
  const repBase = Array(repN).fill('a').join('\n');
  const repDraft = [...Array(repN / 4).fill('b'), ...Array(repN / 2).fill('a'), ...Array(repN / 4).fill('b')].join('\n');
  const repInitial = EditorState.create({ doc: repBase, extensions: [problemPositions] })
    .update({ effects: setProblemLines.of([1, repN / 2]) }).state;
  const repStarted = performance.now();
  const repRestored = repInitial.update({
    changes: { from: 0, to: repBase.length, insert: repDraft },
    userEvent: 'input.replace',
  }).state;
  const repElapsed = performance.now() - repStarted;
  assert.ok(repElapsed < 500, `40k repeated-line restore stayed linear (took ${repElapsed.toFixed(1)}ms)`);
  assert.deepEqual(repRestored.field(problemPositions).positions.map(pos => repRestored.doc.lineAt(pos).number), [10_001, 30_000]);

  // A single relocated unique line does not displace a larger unchanged repeated block.
  const headingBase = ['heading', ...Array(20).fill('bad'), 'old'].join('\n');
  const headingDraft = [...Array(1025).fill('new'), ...Array(20).fill('bad'), 'heading', 'changed'].join('\n');
  const headingRestored = EditorState.create({ doc: headingBase, extensions: [problemPositions] })
    .update({ effects: setProblemLines.of([2, 21]) }).state
    .update({ changes: { from: 0, to: headingBase.length, insert: headingDraft }, userEvent: 'input.replace' }).state;
  assert.deepEqual(headingRestored.field(problemPositions).positions.map(pos => headingRestored.doc.lineAt(pos).number), [1026, 1045]);

  // An inserted duplicate repeated block before the original lines does not steal unique anchors.
  const dupBad = Array(20).fill('bad');
  const dupBase = ['heading', 'intro', ...dupBad, 'old'].join('\n');
  const dupDraft = [...Array(1025).fill('new'), ...dupBad, 'heading', 'intro', 'inserted', ...dupBad, 'extra', 'old'].join('\n');
  const dupRestored = EditorState.create({ doc: dupBase, extensions: [problemPositions] })
    .update({ effects: setProblemLines.of([1, 2, 3, 22]) }).state
    .update({ changes: { from: 0, to: dupBase.length, insert: dupDraft }, userEvent: 'input.replace' }).state;
  assert.deepEqual(dupRestored.field(problemPositions).positions.map(pos => dupRestored.doc.lineAt(pos).number), [1046, 1047, 1049, 1068]);

  // Competing unique anchors and longest run are compared even when run.len <= anchors.length.
  const prefixUnique = Array.from({ length: 19 }, (_, i) => 'p' + i);
  const competingBase = [...prefixUnique, 'heading', ...dupBad, 'old'].join('\n');
  const competingDraft = [...Array(1025).fill('new'), ...prefixUnique, ...dupBad, 'heading', 'changed'].join('\n');
  const competingRestored = EditorState.create({ doc: competingBase, extensions: [problemPositions] })
    .update({ effects: setProblemLines.of([21, 40]) }).state
    .update({ changes: { from: 0, to: competingBase.length, insert: competingDraft }, userEvent: 'input.replace' }).state;
  assert.deepEqual(competingRestored.field(problemPositions).positions.map(pos => competingRestored.doc.lineAt(pos).number), [1045, 1064]);

  // Merging >130k line blocks never exceeds JS argument limits.
  const manyIds = Array.from({ length: 130_000 }, (_, i) => String(i));
  const manyBase = [...manyIds, 'old'].join('\n');
  const manyDraft = [...manyIds.flatMap(x => ['+', x]), 'changed'].join('\n');
  const manyRestored = EditorState.create({ doc: manyBase, extensions: [problemPositions] })
    .update({ effects: setProblemLines.of([1, 130_000]) }).state
    .update({ changes: { from: 0, to: manyBase.length, insert: manyDraft }, userEvent: 'input.replace' }).state;
  assert.deepEqual(manyRestored.field(problemPositions).positions.map(pos => manyRestored.doc.lineAt(pos).number), [2, 260_000]);
});

test('overview search marks keep full-document literal, NFKD and regex semantics without boundary artifacts', () => {
  const crossing = EditorState.create({ doc: 'x'.repeat(63_999) + 'AB\nCD', extensions: [search()] });
  assert.deepEqual(searchMarkOffsets(crossing, new SearchQuery({ search: 'AB\nCD', literal: true })), [63_999]);
  assert.deepEqual(searchMarkOffsets(crossing, new SearchQuery({ search: 'AB\\nCD', regexp: true })), [63_999]);

  const noFakeBoundary = EditorState.create({ doc: 'x'.repeat(63_999) + 'AZ', extensions: [search()] });
  assert.deepEqual(searchMarkOffsets(noFakeBoundary, new SearchQuery({ search: 'A$', regexp: true })), []);
  assert.deepEqual(searchMarkOffsets(noFakeBoundary, new SearchQuery({ search: 'A(?!Z)', regexp: true })), []);

  const longRegex = EditorState.create({ doc: 'x'.repeat(63_700) + 'A' + 'x'.repeat(350) + 'Z', extensions: [search()] });
  assert.deepEqual(searchMarkOffsets(longRegex, new SearchQuery({ search: 'Ax+Z', regexp: true })), [63_700]);

  const longNeedle = 'A' + 'x'.repeat(3_100) + 'Z';
  const longLiteral = EditorState.create({ doc: 'x'.repeat(61_000) + longNeedle, extensions: [search()] });
  assert.deepEqual(searchMarkOffsets(longLiteral, new SearchQuery({ search: longNeedle, literal: true })), [61_000]);

  const mixedBoundary = EditorState.create({ doc: 'x'.repeat(63_998) + 'A\nB\nZ', extensions: [search()] });
  assert.deepEqual(searchMarkOffsets(mixedBoundary, new SearchQuery({ search: '$|A\\nB', regexp: true })), [63_998]);

  // NFKD multi-character expansion at offset 63,983 matches identically to CodeMirror's full cursor.
  const nfkdExpanded = '\uFDFA'.normalize('NFKD');
  const nfkdDoc = EditorState.create({ doc: 'x'.repeat(63_983) + '\uFDFA', extensions: [search()] });
  assert.deepEqual(searchMarkOffsets(nfkdDoc, new SearchQuery({ search: nfkdExpanded, literal: true })), [63_983]);

  // Multiline regex matches consuming subsequent lines do not invent marks on consumed lines.
  const multilineConsume = EditorState.create({ doc: 'ab\nc', extensions: [search()] });
  assert.deepEqual(searchMarkOffsets(multilineConsume, new SearchQuery({ search: 'a|b\\nc|c', regexp: true })), [0]);

  // Whole-word regex checks follow CodeMirror's grapheme cluster boundaries (combining marks).
  const combiningWord = EditorState.create({ doc: 'e\u0301foo', extensions: [search()] });
  assert.deepEqual(searchMarkOffsets(combiningWord, new SearchQuery({ search: 'foo', regexp: true, wholeWord: true })), []);

  // Hex/Unicode newline escapes match CodeMirror's cursor parity (line-scoped when not treated as multiline).
  const newlineParity = EditorState.create({ doc: 'a\nb', extensions: [search()] });
  assert.deepEqual(searchMarkOffsets(newlineParity, new SearchQuery({ search: 'a\\x0ab', regexp: true })), []);
  assert.deepEqual(searchMarkOffsets(newlineParity, new SearchQuery({ search: 'a\\u000ab', regexp: true })), []);
});

test('overview search worker runner handles cancellation, stale errors and failure degradation', () => {
  const created: Array<SearchWorkerLike & { terminated: boolean; posted: unknown[] }> = [];
  const runner = new OverviewSearchRunner(() => {
    const worker: SearchWorkerLike & { terminated: boolean; posted: unknown[] } = {
      onmessage: null,
      onerror: null,
      terminated: false,
      posted: [],
      postMessage(message) { this.posted.push(message); },
      terminate() { this.terminated = true; },
    };
    created.push(worker);
    return worker;
  });
  const spec = { search: 'foo', caseSensitive: false, literal: false, regexp: false, wholeWord: false };
  const results: number[][] = [];

  // Busy cancellation terminates the in-flight worker, and a late error on that
  // stale worker does not mark the runner broken.
  assert.equal(runner.start('foo', spec, offsets => results.push(offsets)), true);
  assert.equal(created.length, 1);
  runner.cancel();
  assert.equal(created[0].terminated, true);
  created[0].onerror?.(new Event('error'));
  assert.equal(runner.isBroken, false);

  // A subsequent search spawns a fresh worker and delivers results.
  assert.equal(runner.start('foo', spec, offsets => results.push(offsets)), true);
  assert.equal(created.length, 2);
  created[1].onmessage?.({ data: { token: runner.currentToken, offsets: [0] } });
  assert.deepEqual(results, [[0]]);

  // A startup error before any reply marks the runner broken and degrades cleanly.
  const failing: Array<SearchWorkerLike & { terminated: boolean }> = [];
  const brokenRunner = new OverviewSearchRunner(() => {
    const worker: SearchWorkerLike & { terminated: boolean } = {
      onmessage: null,
      onerror: null,
      terminated: false,
      postMessage() {},
      terminate() { this.terminated = true; },
    };
    failing.push(worker);
    return worker;
  });
  assert.equal(brokenRunner.start('foo', spec, () => {}), true);
  failing[0].onerror?.(new Event('error'));
  assert.equal(failing[0].terminated, true);
  assert.equal(brokenRunner.isBroken, true);
  assert.equal(brokenRunner.start('foo', spec, () => {}), false);
  assert.equal(failing.length, 1, 'does not respawn a broken worker or fall back synchronously');
});

test('overview search marks keep all sparse matches and evenly sample dense documents to the tail', () => {
  // Sparse matches in a long file are never dropped when total matches <= 600.
  const sparse = EditorState.create({ doc: 'a\na\n' + 'x\n'.repeat(599), extensions: [search()] });
  for (const query of [
    new SearchQuery({ search: 'a', literal: true }),
    new SearchQuery({ search: 'a', regexp: true }),
  ]) {
    assert.deepEqual(searchMarkOffsets(sparse, query), [0, 2]);
  }

  // Dense matches (> 600 lines) downsample evenly from first matching line to last.
  const dense = EditorState.create({ doc: Array.from({ length: 1_199 }, () => 'a').join('\n'), extensions: [search()] });
  for (const query of [
    new SearchQuery({ search: 'a', literal: true }),
    new SearchQuery({ search: 'a', regexp: true }),
  ]) {
    const marks = searchMarkOffsets(dense, query);
    assert.equal(marks.length, 600);
    assert.equal(dense.doc.lineAt(marks[0]).number, 1);
    assert.equal(dense.doc.lineAt(marks[marks.length - 1]).number, 1_199);
  }
});

test('mixed zero-width regexes still collect real matches on the same line', () => {
  const doc = 'abc\nsecond foo\nthird';
  const stateWith = (query: SearchQuery) =>
    EditorState.create({ doc, extensions: [search()] }).update({ effects: setSearchQuery.of(query) }).state;
  assert.deepEqual(searchMarkOffsets(stateWith(new SearchQuery({ search: '^', regexp: true }))), []);
  const mixed = stateWith(new SearchQuery({ search: '(?=second)|foo', regexp: true }));
  assert.deepEqual(searchMarkOffsets(mixed).map(pos => mixed.doc.lineAt(pos).number), [2]);
});
