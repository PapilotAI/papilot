import { CharCategory, EditorSelection, EditorState, StateEffect, StateField, findClusterBreak } from '@codemirror/state';
import { runScopeHandlers, type EditorView, type Panel } from '@codemirror/view';
import {
  SearchQuery, closeSearchPanel, findNext, findPrevious, getSearchQuery,
  openSearchPanel, replaceAll, replaceNext, search, searchKeymap, setSearchQuery,
} from '@codemirror/search';
import { isImeComposing } from './composer.ts';
import { t } from './i18n.ts';

const limit = 999;

type RegexMatch = { from: number; to: number; match?: RegExpExecArray };

function isWordMatch(state: EditorState, text: string, from: number, to: number) {
  if (from === to) return true;
  const cat = state.charCategorizer(state.selection.main.head);
  const before = (pos: number) => text.slice(findClusterBreak(text, pos, false), pos);
  const after = (pos: number) => text.slice(pos, findClusterBreak(text, pos));
  return (cat(before(from)) !== CharCategory.Word || cat(after(from)) !== CharCategory.Word)
    && (cat(after(to)) !== CharCategory.Word || cat(before(to)) !== CharCategory.Word);
}

// Evaluate regex queries against the full document with native RegExp so
// counting, navigation, single replace and replace-all share identical matches
// (avoiding CodeMirror's truncated slices and skipped multiline zero-width hits).
function* regexMatches(state: EditorState, query: SearchQuery): Generator<RegexMatch> {
  if (!query.valid || !query.regexp) return;
  const re = new RegExp(query.search, query.caseSensitive ? 'gmu' : 'gmui');
  const text = state.doc.toString();
  for (;;) {
    const match = re.exec(text);
    if (!match) break;
    const from = match.index, to = from + match[0].length;
    if ((!query.wholeWord || isWordMatch(state, text, from, to))
      && (!query.test || query.test(match[0], state, from, to))) {
      yield { from, to, match };
    }
    if (from === to) {
      if (re.lastIndex >= text.length) break;
      const code = text.codePointAt(re.lastIndex);
      re.lastIndex += code !== undefined && code > 0xffff ? 2 : 1;
    }
  }
}

// Keep only a bounded index. Moving the selection never scans the document.
export function sourceMatches(state: EditorState, query: SearchQuery) {
  const ranges: { from: number; to: number }[] = [];
  if (query.valid) {
    if (query.regexp) {
      for (const { from, to } of regexMatches(state, query)) {
        if (ranges.length === limit) return { ranges, capped: true };
        ranges.push({ from, to });
      }
    } else {
      const cursor = query.getCursor(state);
      for (let match = cursor.next(); !match.done; match = cursor.next()) {
        if (ranges.length === limit) return { ranges, capped: true };
        const { from, to } = match.value;
        ranges.push({ from, to });
      }
    }
  }
  return { ranges, capped: false };
}

const showReplace = StateEffect.define<boolean>();
const replaceOpen = StateField.define({
  create: () => false,
  update(open, tr) {
    for (const effect of tr.effects) if (effect.is(showReplace)) open = effect.value;
    return open;
  },
});

function openSourceReplace(view: EditorView) {
  if (view.state.readOnly) return false;
  openSearchPanel(view);
  view.dispatch({ effects: showReplace.of(true) });
  return true;
}

function expandRegexReplacement(replace: string, match?: RegExpExecArray) {
  if (!match) return replace;
  return replace.replace(/\$([$&]|\d+)/g, (full, token) => {
    if (token === '&') return match[0];
    if (token === '$') return '$';
    for (let len = token.length; len > 0; len--) {
      const index = Number(token.slice(0, len));
      if (index > 0 && index < match.length) return (match[index] ?? '') + token.slice(len);
    }
    return full;
  });
}

// Handle regex stepping and replace-all directly through `regexMatches` so
// counting, Next, Previous, Replace and Replace All agree on every pattern.
export function stepMatch(view: EditorView, action: 'next' | 'previous' | 'replace') {
  const { state } = view, query = getSearchQuery(state);
  const command = action === 'next' ? findNext : action === 'previous' ? findPrevious : replaceNext;
  if (!query.valid || !query.regexp) return command(view);
  if (action === 'replace' && state.readOnly) return false;
  const { from, to } = state.selection.main;

  if (action === 'previous') {
    let before: RegexMatch | undefined;
    let last: RegexMatch | undefined;
    for (const value of regexMatches(state, query)) {
      if (value.from < from || (value.from === from && value.to < to)) before = value;
      else if (before) break;
      last = value;
    }
    const target = before ?? last;
    if (!target) return false;
    view.dispatch({
      selection: { anchor: target.from, head: target.to },
      scrollIntoView: true, userEvent: 'select.search',
    });
    return true;
  }

  let first: RegexMatch | undefined;
  let current: RegexMatch | undefined;
  let next: RegexMatch | undefined;
  for (const value of regexMatches(state, query)) {
    if (!first) first = value;
    if (value.from === from && value.to === to) current = value;
    else if (value.from > to || (value.from === to && (value.to > to || from < to))) {
      next = value;
      break;
    }
  }
  const target = next ?? first;

  if (action === 'next') {
    if (!target) return false;
    view.dispatch({
      selection: { anchor: target.from, head: target.to },
      scrollIntoView: true, userEvent: 'select.search',
    });
    return true;
  }

  if (current) {
    const insert = state.toText(expandRegexReplacement(query.replace, current.match));
    const changes = state.changes({ from: current.from, to: current.to, insert });
    const after = current.from + insert.length;
    const nextState = state.update({ changes }).state;
    let postFirst: RegexMatch | undefined;
    let postNext: RegexMatch | undefined;
    for (const value of regexMatches(nextState, query)) {
      if (!postFirst) postFirst = value;
      if (value.from > after || (value.from === after && (value.to > after || current.to > current.from))) {
        postNext = value;
        break;
      }
    }
    const postTarget = postNext ?? (postFirst && (postFirst.from !== current.from || postFirst.to !== after) ? postFirst : undefined);
    const selection = postTarget
      ? EditorSelection.single(postTarget.from, postTarget.to)
      : EditorSelection.cursor(after);
    view.dispatch({ changes, selection, scrollIntoView: true, userEvent: 'input.replace' });
    return true;
  }
  if (!target) return false;
  view.dispatch({
    selection: { anchor: target.from, head: target.to },
    scrollIntoView: true, userEvent: 'select.search',
  });
  return true;
}

export function replaceAllMatches(view: EditorView) {
  const { state } = view, query = getSearchQuery(state);
  if (!query.valid || state.readOnly) return false;
  if (!query.regexp) return replaceAll(view);
  const changes: { from: number; to: number; insert: ReturnType<EditorState['toText']> }[] = [];
  for (const value of regexMatches(state, query)) {
    changes.push({ from: value.from, to: value.to, insert: state.toText(expandRegexReplacement(query.replace, value.match)) });
  }
  if (!changes.length) return false;
  view.dispatch({ changes, userEvent: 'input.replace.all' });
  return true;
}

const nextMatch = (view: EditorView) => stepMatch(view, 'next');
const previousMatch = (view: EditorView) => stepMatch(view, 'previous');
export const sourceSearchKeys = [
  { key: 'Mod-h', mac: 'Mod-Alt-f', scope: 'editor search-panel', run: openSourceReplace },
  ...searchKeymap.map(binding => binding.run === findNext
    ? { ...binding, run: nextMatch, shift: previousMatch } : binding),
];

export const sourceSearch = [
  search({ top: true, literal: true, createPanel: sourceSearchPanel }),
  replaceOpen,
  // A single-line input silently strips line breaks. Use the first selected
  // line for both the displayed field and the actual search instead.
  EditorState.transactionExtender.of(tr => {
    for (const effect of tr.effects) if (effect.is(setSearchQuery)) {
      const q = effect.value;
      const first = q.search.split(/\r?\n/, 1)[0];
      if (first !== q.search || (!q.regexp && !q.literal))
        return { effects: setSearchQuery.of(new SearchQuery({ ...q, search: first, literal: true })) };
    }
    return null;
  }),
];

let panelId = 0;

export function sourceSearchPanel(view: EditorView): Panel {
  const doc = view.dom.ownerDocument;
  const dom = doc.createElement('search');
  dom.className = 'cm-search source-find';
  dom.setAttribute('aria-label', t('Find'));
  const row = doc.createElement('div'), replacement = doc.createElement('div');
  replacement.id = `source-replace-${++panelId}`;
  replacement.hidden = true;
  dom.append(row, replacement);

  function input(name: string, label: string) {
    const field = doc.createElement('input');
    field.name = name;
    field.placeholder = label;
    field.setAttribute('aria-label', label);
    field.spellcheck = false;
    field.autocomplete = 'off';
    field.autocapitalize = 'off';
    field.setAttribute('autocorrect', 'off');
    field.oninput = () => commit();
    return field;
  }

  function button(label: string, action: () => void, path?: string) {
    const control = doc.createElement('button');
    control.type = 'button';
    control.title = label;
    control.setAttribute('aria-label', label);
    control.onclick = action;
    if (path) {
      const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('aria-hidden', 'true');
      const stroke = doc.createElementNS(svg.namespaceURI, 'path');
      stroke.setAttribute('d', path);
      svg.append(stroke);
      control.append(svg);
    } else control.textContent = label;
    return control;
  }

  function toggle(label: string, symbol: string, key: 'caseSensitive' | 'wholeWord' | 'regexp') {
    const control = button(label, () => commit({ [key]: !query[key] }));
    control.textContent = symbol;
    control.name = key;
    return control;
  }

  const find = input('search', t('Find')), replace = input('replace', t('Replace'));
  find.setAttribute('main-field', 'true');
  const disclosure = button(t('Toggle replace'), () => {
    view.dispatch({ effects: showReplace.of(!!replacement.hidden) });
  }, 'm9 18 6-6-6-6');
  disclosure.setAttribute('aria-controls', replacement.id);
  disclosure.setAttribute('aria-expanded', 'false');
  const matchCase = toggle(t('Match case'), 'Aa', 'caseSensitive');
  const word = toggle(t('Whole word'), 'ab', 'wholeWord');
  const regex = toggle(t('Regular expression'), '.*', 'regexp');
  const count = doc.createElement('span');
  count.setAttribute('aria-live', 'polite');
  count.setAttribute('aria-atomic', 'true');
  const previous = button(t('Previous match'), () => previousMatch(view), 'M12 19V5m-7 7 7-7 7 7');
  const next = button(t('Next match'), () => nextMatch(view), 'M12 5v14m7-7-7 7-7-7');
  const close = button(t('Close search'), () => closeSearchPanel(view), 'M6 6l12 12M6 18 18 6');
  const single = button(t('Replace'), () => stepMatch(view, 'replace'));
  const all = button(t('Replace all'), () => replaceAllMatches(view));
  row.append(disclosure, find, matchCase, word, regex, count, previous, next, close);
  replacement.append(replace, single, all);

  let query = getSearchQuery(view.state);
  function commit(options: Partial<SearchQuery> = {}) {
    const value = new SearchQuery({ ...query, search: find.value, replace: replace.value, ...options, literal: true });
    if (!query.eq(value)) view.dispatch({ effects: setSearchQuery.of(value) });
  }

  dom.onkeydown = event => {
    if (isImeComposing(event)) return;
    if (runScopeHandlers(view, event, 'search-panel')) {
      if (event.key.toLowerCase() === 'f' && !event.altKey) find.select();
    } else if (event.key === 'Enter' && event.target === find) {
      if (query.valid) (event.shiftKey ? previousMatch : nextMatch)(view);
    } else if (event.key === 'Enter' && event.target === replace) {
      if (query.valid && !view.state.readOnly) {
        if (event.altKey && (event.ctrlKey || event.metaKey)) replaceAllMatches(view);
        else stepMatch(view, 'replace');
      }
    } else return;
    event.preventDefault();
    event.stopPropagation();
  };

  let matches: ReturnType<typeof sourceMatches> | undefined;
  let timer: number | undefined;
  function showCount() {
    let status = '';
    if (query.search && !query.valid) status = t('Invalid regex');
    else if (matches) {
      const { ranges, capped } = matches;
      const { from, to } = view.state.selection.main;
      const current = ranges.findIndex(range => range.from === from && range.to === to) + 1;
      const total = capped ? `${limit}+` : String(ranges.length);
      status = !ranges.length ? t('No matches') : current ? `${current}/${total}` : total;
    }
    if (count.textContent !== status) count.textContent = count.title = status;
  }

  function sync(rescan: boolean) {
    const readOnly = view.state.readOnly;
    const open = !readOnly && view.state.field(replaceOpen);
    if (readOnly && (disclosure === doc.activeElement || replacement.contains(doc.activeElement))) find.focus();
    disclosure.hidden = readOnly;
    replacement.hidden = !open;
    disclosure.setAttribute('aria-expanded', String(open));
    if (find.value !== query.search) find.value = query.search;
    if (replace.value !== query.replace) replace.value = query.replace;
    find.setAttribute('aria-invalid', String(Boolean(query.search && !query.valid)));
    matchCase.setAttribute('aria-pressed', String(query.caseSensitive));
    word.setAttribute('aria-pressed', String(query.wholeWord));
    regex.setAttribute('aria-pressed', String(query.regexp));
    previous.disabled = next.disabled = !query.valid;
    single.disabled = all.disabled = readOnly || !query.valid;
    if (!rescan) return;
    doc.defaultView?.clearTimeout(timer);
    matches = undefined;
    if (query.valid && view.state.doc.length > 100_000) {
      // Coalesce typing in large files, especially sparse or absent matches.
      timer = doc.defaultView?.setTimeout(() => {
        matches = sourceMatches(view.state, query);
        showCount();
      }, 120);
    } else if (query.valid) matches = sourceMatches(view.state, query);
    showCount();
  }

  sync(true);
  return {
    dom, top: true,
    mount() { find.select(); },
    update(update) {
      const value = getSearchQuery(update.state);
      const changed = value !== query;
      const rescan = update.docChanged || value.search !== query.search || value.literal !== query.literal ||
        value.regexp !== query.regexp || value.wholeWord !== query.wholeWord ||
        value.caseSensitive !== query.caseSensitive || value.test !== query.test;
      query = value;
      const layout = update.startState.readOnly !== update.state.readOnly ||
        update.startState.field(replaceOpen) !== update.state.field(replaceOpen);
      if (changed || update.docChanged || layout) sync(rescan);
      if (layout) view.requestMeasure();
      if (update.selectionSet) showCount();
    },
    destroy() { doc.defaultView?.clearTimeout(timer); },
  };
}
