// chrome.scripting serializes this function into the user-selected tab. Keep it self-contained.
export function openSource(project, edit) {
  const url = new URL(location.href);
  if (!['https://www.overleaf.com', 'https://overleaf.com'].includes(url.origin) ||
      url.pathname !== '/project/' + project && url.pathname !== '/project/' + project + '/') {
    return { error: 'project' };
  }
  const store = window.overleaf?.unstable?.store;
  const view = store?.get('editor.view');
  const id = store?.get('editor.open_doc_id');
  const name = store?.get('editor.open_doc_name');
  if (typeof id !== 'string' || !id || typeof name !== 'string' || /[/\\\x00-\x1f]/.test(name) || !/\.(tex|ltx|bib)$/i.test(name) ||
      !view?.dom?.isConnected || !view.state?.doc || typeof view.dispatch !== 'function') {
    return { error: 'selectSource' };
  }
  // Overleaf publishes the next document name while the previous editor is still mounted.
  if (!view.dom.getClientRects().length || view.dom.closest('.ide-redesign-editor-panel')?.querySelector('.loading-panel')) {
    return { error: 'loading' };
  }
  const text = view.state.doc.toString();
  if (new TextEncoder().encode(text).length > 2_000_000) return { error: 'large' };
  if (!edit) return { id, name, text };

  if (id !== edit.id || name !== edit.name || text !== edit.base) {
    return { error: 'conflict' };
  }
  if (view.state.readOnly || !view.contentDOM?.isContentEditable) return { error: 'readonly' };
  if (edit.from < 0 || edit.to < edit.from || edit.to > text.length) return { error: 'redo' };
  view.dispatch({ changes: { from: edit.from, to: edit.to, insert: edit.insert }, userEvent: 'input' });
  return { id, name, text: view.state.doc.toString() };
}

// One CodeMirror transaction, retaining the untouched prefix and suffix.
export function changedRange(before, after) {
  let from = 0, to = before.length, end = after.length;
  while (from < to && from < end && before[from] === after[from]) from++;
  while (to > from && end > from && before[to - 1] === after[end - 1]) { to--; end--; }
  // Overleaf forwards edit boundaries to its collaboration engine. Keep UTF-16 pairs intact.
  if (from && /[\uD800-\uDBFF]/.test(before[from - 1])) from--;
  if (to < before.length && /[\uDC00-\uDFFF]/.test(before[to])) { to++; end++; }
  return { from, to, insert: after.slice(from, end) };
}
