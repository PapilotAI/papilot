import assert from 'node:assert/strict';
import test from 'node:test';
import { EditorState, type TransactionSpec } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { getSearchQuery, replaceAll, SearchQuery, setSearchQuery } from '@codemirror/search';
import { replaceAllMatches, sourceMatches, sourceSearch, stepMatch } from '../src/web/source-search.ts';

function editor(doc: string, query: SearchQuery) {
  let state = EditorState.create({ doc, extensions: sourceSearch });
  assert.equal(getSearchQuery(state).literal, true);
  state = state.update({ effects: setSearchQuery.of(query) }).state;
  return {
    get state() { return state; },
    dispatch(spec: TransactionSpec) { state = state.update(spec).state; },
  } as EditorView;
}

test('literal source queries and replacements preserve LaTeX backslashes', () => {
  for (const command of ['\\textbf{a}', '\\ref{b}', '\\nu']) {
    const view = editor(command, new SearchQuery({ search: command, replace: command + '!' }));
    const query = getSearchQuery(view.state);
    assert.equal(query.literal, true);
    assert.deepEqual(sourceMatches(view.state, query).ranges, [{ from: 0, to: command.length }]);
    assert.ok(replaceAll(view));
    assert.equal(view.state.doc.toString(), command + '!');
  }
});

test('zero-width regex navigation wraps and replacement advances past the insertion', () => {
  for (const search of ['^', '(?=a)']) {
    const view = editor('a\na\na', new SearchQuery({ search, regexp: true, replace: '>' }));
    for (const [action, offset] of [['next', 2], ['previous', 0], ['previous', 4], ['next', 0],
      ['replace', 3], ['replace', 6]] as const) {
      assert.ok(stepMatch(view, action));
      assert.equal(view.state.selection.main.head, offset);
    }
    assert.equal(view.state.doc.toString(), '>a\n>a\na');
  }

  // Backward navigation from mid-line must not synthesize a fake `$` match at the caret.
  const endAnchor = editor('abc\ndef', new SearchQuery({ search: '$', regexp: true }));
  endAnchor.dispatch({ selection: { anchor: 1 } });
  for (const offset of [7, 3, 7]) {
    assert.ok(stepMatch(endAnchor, 'previous'));
    assert.equal(endAnchor.state.selection.main.head, offset);
  }

  // Multiline zero-width lookarounds must replace at the current match and advance.
  const lookahead = editor('one\ntwo\nthree', new SearchQuery({ search: '(?=\\n)', regexp: true, replace: '>' }));
  assert.ok(stepMatch(lookahead, 'next'));
  assert.equal(lookahead.state.selection.main.head, 3);
  assert.ok(stepMatch(lookahead, 'replace'));
  assert.equal(lookahead.state.doc.toString(), 'one>\ntwo\nthree');
  assert.equal(lookahead.state.selection.main.head, 8);
  assert.ok(stepMatch(lookahead, 'replace'));
  assert.equal(lookahead.state.doc.toString(), 'one>\ntwo>\nthree');

  const lookbehind = editor('one\ntwo\nthree', new SearchQuery({ search: '(?<=\\n)', regexp: true, replace: '>' }));
  assert.ok(stepMatch(lookbehind, 'next'));
  assert.equal(lookbehind.state.selection.main.head, 4);
  assert.ok(stepMatch(lookbehind, 'replace'));
  assert.equal(lookbehind.state.doc.toString(), 'one\n>two\nthree');
  assert.equal(lookbehind.state.selection.main.head, 9);
  assert.ok(stepMatch(lookbehind, 'replace'));
  assert.equal(lookbehind.state.doc.toString(), 'one\n>two\n>three');

  // Regex capture replacement preserves literal LaTeX backslashes.
  const capture = editor('alpha beta', new SearchQuery({ search: '(alpha)', regexp: true, replace: '\\textbf{$1}' }));
  assert.ok(stepMatch(capture, 'next'));
  assert.ok(stepMatch(capture, 'replace'));
  assert.equal(capture.state.doc.toString(), '\\textbf{alpha} beta');

  // Multiline negative and positive lookbehinds keep full-document context.
  const negLookbehind = editor('a\nbc', new SearchQuery({ search: '(?<!a\\nb)c', regexp: true, replace: 'X' }));
  negLookbehind.dispatch({ selection: { anchor: 2 } });
  assert.equal(stepMatch(negLookbehind, 'next'), false);
  assert.equal(stepMatch(negLookbehind, 'replace'), false);
  assert.equal(negLookbehind.state.doc.toString(), 'a\nbc');

  const posLookbehind = editor('a\nbc', new SearchQuery({ search: '(?<=a\\nb)c', regexp: true, replace: 'X' }));
  posLookbehind.dispatch({ selection: { anchor: 2 } });
  assert.ok(stepMatch(posLookbehind, 'next'));
  assert.deepEqual([posLookbehind.state.selection.main.from, posLookbehind.state.selection.main.to], [3, 4]);
  assert.ok(stepMatch(posLookbehind, 'replace'));
  assert.equal(posLookbehind.state.doc.toString(), 'a\nbX');

  // Unmatched optional captures expand to empty string in both Replace and Replace All.
  const optionalSingle = editor('b', new SearchQuery({ search: '(a)?b', regexp: true, replace: '<$1>' }));
  assert.ok(stepMatch(optionalSingle, 'next'));
  assert.ok(stepMatch(optionalSingle, 'replace'));
  assert.equal(optionalSingle.state.doc.toString(), '<>');

  const optionalAll = editor('b ab', new SearchQuery({ search: '(a)?b', regexp: true, replace: '<$1>' }));
  assert.ok(replaceAllMatches(optionalAll));
  assert.equal(optionalAll.state.doc.toString(), '<> <a>');

  // Mid-word caret must jump to the next full match, never a partial slice (`bc`).
  const partial = editor('abc def', new SearchQuery({ search: '\\w+', regexp: true, replace: 'X' }));
  partial.dispatch({ selection: { anchor: 1 } });
  assert.ok(stepMatch(partial, 'next'));
  assert.deepEqual([partial.state.selection.main.from, partial.state.selection.main.to], [4, 7]);
  assert.ok(stepMatch(partial, 'replace'));
  assert.equal(partial.state.doc.toString(), 'abc X');

  // Multiline zero-width regexes match initial and consecutive positions consistently.
  for (const [doc, search, expected] of [
    ['a\nb', '(?=a\\nb)', 'Xa\nb'],
    ['a\n\nb', '(?=\\n)', 'aX\nX\nb'],
    ['a\n\nb', '(?<=\\n)', 'a\nX\nXb'],
  ] as const) {
    const view = editor(doc, new SearchQuery({ search, regexp: true, replace: 'X' }));
    assert.ok(replaceAllMatches(view));
    assert.equal(view.state.doc.toString(), expected);
  }

  // Next and Replace reach zero-width matches immediately following a non-empty match (e.g. `.*`).
  const dotStar = editor('abc', new SearchQuery({ search: '.*', regexp: true }));
  assert.ok(stepMatch(dotStar, 'next'));
  assert.deepEqual([dotStar.state.selection.main.from, dotStar.state.selection.main.to], [0, 3]);
  assert.ok(stepMatch(dotStar, 'next'));
  assert.deepEqual([dotStar.state.selection.main.from, dotStar.state.selection.main.to], [3, 3]);
  assert.ok(stepMatch(dotStar, 'next'));
  assert.deepEqual([dotStar.state.selection.main.from, dotStar.state.selection.main.to], [0, 3]);

  const dotStarReplace = editor('abc\ndef', new SearchQuery({ search: '.*', regexp: true, replace: 'X' }));
  assert.ok(stepMatch(dotStarReplace, 'next'));
  assert.ok(stepMatch(dotStarReplace, 'replace'));
  assert.equal(dotStarReplace.state.doc.toString(), 'X\ndef');
  assert.deepEqual([dotStarReplace.state.selection.main.from, dotStarReplace.state.selection.main.to], [1, 1]);
  assert.ok(stepMatch(dotStarReplace, 'replace'));
  assert.equal(dotStarReplace.state.doc.toString(), 'XX\ndef');
  assert.deepEqual([dotStarReplace.state.selection.main.from, dotStarReplace.state.selection.main.to], [3, 6]);

  // Single Replace re-evaluates the post-edit document so invalidated lookbehind matches are not selected.
  const invalidated = editor('ab', new SearchQuery({ search: 'a|(?<=a)b', regexp: true, replace: 'X' }));
  assert.ok(stepMatch(invalidated, 'next'));
  assert.deepEqual([invalidated.state.selection.main.from, invalidated.state.selection.main.to], [0, 1]);
  assert.ok(stepMatch(invalidated, 'replace'));
  assert.equal(invalidated.state.doc.toString(), 'Xb');
  assert.deepEqual([invalidated.state.selection.main.from, invalidated.state.selection.main.to], [1, 1]);
});

test('source counts use CodeMirror word, case and regexp semantics', () => {
  const state = EditorState.create({ doc: 'Cat cat cats' });
  const matches = (options: Partial<SearchQuery>) => sourceMatches(state, new SearchQuery({ search: 'cat', ...options })).ranges;
  assert.equal(matches({}).length, 3);
  assert.equal(matches({ wholeWord: true }).length, 2);
  assert.deepEqual(matches({ wholeWord: true, caseSensitive: true }), [{ from: 4, to: 7 }]);
  assert.equal(matches({ regexp: true, search: 'c.t' }).length, 3);
  assert.deepEqual(matches({ regexp: true, search: '[' }), []);
  assert.deepEqual(matches({ search: '' }), []);
});

test('the source counter stops after the first match beyond the displayed limit', () => {
  let visited = 0;
  const query = new SearchQuery({ search: 'x', test: () => { visited++; return true; } });
  const count = (length: number) => sourceMatches(EditorState.create({ doc: 'x'.repeat(length) }), query);
  assert.equal(count(999).capped, false);
  visited = 0;
  const result = count(1_000_000);
  assert.equal(result.capped, true);
  assert.equal(result.ranges.length, 999);
  assert.equal(visited, 1000);
});
