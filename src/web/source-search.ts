import { EditorState, StateEffect, StateField } from '@codemirror/state';
import { runScopeHandlers, type EditorView, type Panel } from '@codemirror/view';
import {
  SearchQuery, closeSearchPanel, findNext, findPrevious, getSearchQuery,
  openSearchPanel, replaceAll, replaceNext, search, searchKeymap, setSearchQuery,
} from '@codemirror/search';
import { isImeComposing } from './composer.ts';
import { t } from './i18n.ts';

const limit = 999;

// Keep only a bounded index. Moving the selection never scans the document.
export function sourceMatches(state: EditorState, query: SearchQuery) {
  const ranges: { from: number; to: number }[] = [];
  if (query.valid) {
    const cursor = query.getCursor(state);
    for (let match = cursor.next(); !match.done; match = cursor.next()) {
      if (ranges.length === limit) return { ranges, capped: true };
      const { from, to } = match.value;
      ranges.push({ from, to });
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

// CodeMirror starts the next regexp search at the selection's end. For an
// empty match that's the same position. Advance the cursor before wrapping.
export function stepMatch(view: EditorView, action: 'next' | 'previous' | 'replace') {
  const { state } = view, query = getSearchQuery(state);
  const { from, empty } = state.selection.main;
  const command = action === 'next' ? findNext : action === 'previous' ? findPrevious : replaceNext;
  if (!query.valid || !query.regexp || !empty) return command(view);
  const cursor = query.getCursor(state, from);
  const current = cursor.next();
  if (current.done || current.value.from !== from || current.value.to !== from) return command(view);

  let target: { from: number; to: number } | undefined;
  if (action === 'previous') {
    // Keep the full document as context for lookaheads and end anchors.
    const all = query.getCursor(state);
    for (let m = all.next(); !m.done; m = all.next()) {
      if (m.value.from === from && target) break;
      if (m.value.from !== from) target = m.value;
    }
  } else {
    const next = cursor.next();
    if (!next.done) target = next.value;
    else {
      const first = query.getCursor(state).next();
      if (!first.done && first.value.from < from) target = first.value;
    }
  }
  // Let CodeMirror expand capture references and record the replacement.
  if (action === 'replace' && !replaceNext(view)) return false;
  const inserted = view.state.doc.length - state.doc.length;
  const shift = target && target.from < from ? 0 : inserted;
  view.dispatch({
    selection: { anchor: (target?.from ?? from) + shift, head: (target?.to ?? from) + shift },
    scrollIntoView: true, userEvent: 'select.search',
  });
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
  const all = button(t('Replace all'), () => replaceAll(view));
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
        if (event.altKey && (event.ctrlKey || event.metaKey)) replaceAll(view);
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
