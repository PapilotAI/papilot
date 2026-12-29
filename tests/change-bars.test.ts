import test from 'node:test';
import assert from 'node:assert/strict';
import { EditorState, Text } from '@codemirror/state';
import { search, SearchQuery, setSearchQuery } from '@codemirror/search';
import { barChanges, changeBars, markCompileBase, problemPositions, scanSearchSlice, searchMarkOffsets, setBase, setProblemLines } from '../src/web/source-codemirror.ts';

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
});

test('absent search slices yield within a tight budget on large documents and huge single lines', () => {
  const big = EditorState.create({ doc: ('% prose line for benchmark\n').repeat(40_000), extensions: [search()] });
  const query = new SearchQuery({ search: 'definitely_not_present_xyz' });
  const offsets: number[] = [];
  const started = performance.now();
  const first = scanSearchSlice(big, 0, offsets, query, 8);
  const elapsed = performance.now() - started;
  assert.equal(offsets.length, 0);
  assert.equal(first.done, false, 'large absent search yields before scanning the whole 1MB document');
  assert.ok(elapsed < 100, `single slice stayed bounded (took ${elapsed.toFixed(1)}ms)`);

  // Huge single line must also yield instead of expanding sliceEnd to the whole line.
  const singleLine = EditorState.create({ doc: 'x'.repeat(1_000_000), extensions: [search()] });
  const singleOffsets: number[] = [];
  const singleFirst = scanSearchSlice(singleLine, 0, singleOffsets, query, 8);
  assert.equal(singleOffsets.length, 0);
  assert.equal(singleFirst.done, false, '1MB single-line absent search yields in slices');

  // Regex on a 1MB single line stays fast and finds trailing matches without stalling.
  const singleRegexDoc = EditorState.create({ doc: 'x'.repeat(1_000_000) + 'Z', extensions: [search()] });
  const regexStarted = performance.now();
  const singleRegexMarks = searchMarkOffsets(singleRegexDoc, new SearchQuery({ search: '\\s|Z', regexp: true }));
  const regexElapsed = performance.now() - regexStarted;
  assert.deepEqual(singleRegexMarks, [1_000_000]);
  assert.ok(regexElapsed < 100, `1MB single-line regex stayed fast (took ${regexElapsed.toFixed(1)}ms)`);

  // Matches crossing a 64 KB boundary must be found for both long literals and regexes,
  // and artificial boundaries must not invent false anchor or lookahead matches.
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

  // Zero-budget stepping through mixed zero-width/multiline regexes preserves matches.
  const mixedBoundary = EditorState.create({ doc: 'x'.repeat(63_998) + 'A\nB\nZ', extensions: [search()] });
  const mixedQuery = new SearchQuery({ search: '$|A\\nB', regexp: true });
  const stepped: number[] = [];
  let cursor = 0;
  for (;;) {
    const res = scanSearchSlice(mixedBoundary, cursor, stepped, mixedQuery, 0);
    if (res.done || res.nextFrom <= cursor) break;
    cursor = res.nextFrom;
  }
  assert.deepEqual(stepped, [63_998]);
});

test('dense search marks sample across the full document without dropping the tail', () => {
  const dense = EditorState.create({ doc: Array.from({ length: 1_199 }, () => 'a').join('\n'), extensions: [search()] });
  for (const query of [
    new SearchQuery({ search: 'a', literal: true }),
    new SearchQuery({ search: 'a', regexp: true }),
  ]) {
    const marks = searchMarkOffsets(dense, query);
    assert.ok(marks.length <= 600);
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
