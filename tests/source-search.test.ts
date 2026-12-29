import assert from 'node:assert/strict';
import test from 'node:test';
import { EditorState, type TransactionSpec } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { getSearchQuery, replaceAll, SearchQuery, setSearchQuery } from '@codemirror/search';
import { sourceMatches, sourceSearch, stepMatch } from '../src/web/source-search.ts';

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
