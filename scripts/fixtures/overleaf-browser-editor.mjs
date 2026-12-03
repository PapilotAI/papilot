// The three values exposed by Overleaf's editor. The editor and its transactions are real CodeMirror.
import { Compartment, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';

const writeAccess = new Compartment();
const view = new EditorView({
  parent: document.querySelector('main'),
  doc: 'A shared paragraph.\n',
  extensions: [writeAccess.of([])],
});
const values = new Map([
  ['editor.view', view], ['editor.open_doc_id', 'source-1'], ['editor.open_doc_name', 'paper.tex'],
]);
window.overleaf = { unstable: { store: { get: key => values.get(key) } } };
window.fixture = {
  text: () => view.state.doc.toString(),
  collaborator: text => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } }),
  readOnly: enabled => view.dispatch({ effects: writeAccess.reconfigure([
    EditorState.readOnly.of(enabled), EditorView.editable.of(!enabled),
  ]) }),
  doc: id => values.set('editor.open_doc_id', id),
};
