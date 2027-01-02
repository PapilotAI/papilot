import { closeCompletion, pickedCompletion, type CompletionSource } from '@codemirror/autocomplete';
import { StateEffect, StateField, Transaction } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import type { LibraryCitable, LibraryCitables, LibraryWorkCited } from '../shared.ts';
import { libraryQueryTooLong } from '../library-text.ts';
import { t } from './i18n.ts';
import { citationToken } from './source-completions.ts';

export interface CitationLibrary {
  loadPaper: () => Promise<void>;
  find: (query: string, signal: AbortSignal) => Promise<LibraryCitables>;
  add: (work: LibraryCitable, file: string) => Promise<LibraryWorkCited>;
  notify: (text: string, error?: boolean) => void;
}

// Track the original token, never the current cursor. A different file gets
// a fresh field, and an edit inside the token revokes the pending insertion.
interface Pending { id: symbol; from: number; to: number }
const begin = StateEffect.define<Pending>(), finish = StateEffect.define<symbol>();
export const pendingCitations = StateField.define<Pending[]>({
  create: () => [],
  update(value, tr) {
    if (tr.docChanged && value.length) value = value.flatMap(({ id, from, to }) => {
      let touched = false;
      tr.changes.iterChangedRanges((a, b) => {
        if (a < to && b > from || a <= to && b >= from && tr.annotation(Transaction.remote)) touched = true;
      });
      return touched ? [] : [{ id, from: tr.changes.mapPos(from, -1), to: tr.changes.mapPos(to, -1) }];
    });
    for (const effect of tr.effects) {
      if (effect.is(begin)) value = [...value, effect.value];
      if (effect.is(finish)) value = value.filter(item => item.id !== effect.value);
    }
    return value;
  },
});

export function libraryCompletionSource(getLibrary: () => CitationLibrary | undefined, file: string | undefined, current: () => EditorView): CompletionSource {
  return async context => {
    const library = getLibrary();
    if (!library || context.state.readOnly) return null;
    const token = citationToken(context.state.doc, context.pos, file, context.explicit);
    if (!token) return null;
    const { from, prefix, end } = token;
    const typed = context.state.sliceDoc(from, context.pos), query = typed.slice(prefix.length);
    if (libraryQueryTooLong(query)) return null;
    const controller = new AbortController();
    context.addEventListener('abort', () => controller.abort(), { onDocChange: true });
    // A failed lookup must leave the paper's own completions usable.
    const result = await library.find(query, controller.signal).catch(() => null);
    if (!result?.files.length || context.aborted) return null;
    const section = { name: t('Library') };
    return {
      from, to: context.pos,
      options: result.works.filter(work => !token.used?.has(work.key)).map((work, index) => ({
        // The server already matched titles, authors and alternate keys.
        // Keep CodeMirror's filtering enabled so local matches sort first.
        label: typed || prefix + work.key, displayLabel: prefix + work.key, section, boost: -index,
        detail: [work.year, work.title].filter(Boolean).join(' '), type: 'constant',
        apply(view, completion) {
          closeCompletion(view);
          if (view.state.readOnly || view.state.doc !== context.state.doc || library !== getLibrary()) return;
          const id = Symbol();
          view.dispatch({ effects: begin.of({ id, from, to: end }) });
          library.notify(t('Adding to {file}…', { file: result.files[0] }));
          void library.add(work, result.files[0]).then(cited => {
            const editor = current();
            if (!editor.dom.isConnected || library !== getLibrary()) return;
            const { state } = editor;
            const range = state.field(pendingCitations).find(item => item.id === id);
            const now = range && citationToken(state.doc, range.to, file);
            const { key, file: name } = cited;
            if (!range || !now || now.from !== range.from || now.end !== range.to || state.readOnly || now.used?.has(key)) {
              library.notify(t('The citation changed. {key} is in {file}, but wasn’t inserted.', { key, file: name }), true);
              return;
            }
            const insert = prefix + key;
            const caret = state.selection.main;
            editor.dispatch({
              changes: { from: range.from, to: range.to, insert },
              ...(caret.empty && caret.head >= range.from && caret.head <= range.to && { selection: { anchor: range.from + insert.length } }),
              annotations: pickedCompletion.of(completion), userEvent: 'input.complete',
            });
            library.notify(cited.added ? t('Added {key} to {file}.', { key, file: name }) : t('Used {key} from {file}.', { key, file: name }));
          }, error => {
            if (library === getLibrary()) library.notify(error instanceof Error ? error.message : t('Couldn’t add the citation.'), true);
          }).finally(() => {
            const editor = current();
            if (editor.dom.isConnected && editor.state.field(pendingCitations).some(item => item.id === id)) editor.dispatch({ effects: finish.of(id) });
          });
        },
      })),
    };
  };
}
