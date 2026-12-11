import { StreamLanguage, type StreamParser } from '@codemirror/language';
import { stex } from '@codemirror/legacy-modes/mode/stex';

// Highlighting for the source editor, by the file's extension. Typst and
// Markdown get small stream modes that colour what the LaTeX mode colours:
// commands, math, headings and comments.

interface TypstState { math: boolean; comment: boolean }
const typst: StreamParser<TypstState> = {
  name: 'typst',
  startState: () => ({ math: false, comment: false }),
  token(stream, state) {
    if (state.comment) {
      if (stream.skipTo('*/')) { stream.match('*/'); state.comment = false; } else stream.skipToEnd();
      return 'comment';
    }
    if (stream.match('/*')) { state.comment = true; return 'comment'; }
    if (stream.match(/^\/\/.*/)) return 'comment';
    if (stream.peek() === '$') { stream.next(); state.math = !state.math; return 'keyword'; }
    if (state.math) { stream.next(); return 'keyword'; }
    if (stream.sol() && stream.match(/^\s*=+\s/)) return 'atom';
    if (stream.match(/^#[A-Za-z_][\w.-]*/)) return 'tagName';
    if (stream.match(/^[@<][\w:.-]+>?/)) return 'atom';
    if (stream.match(/^[[\](){}]/)) return 'bracket';
    if (stream.match(/^"(?:[^"\\]|\\.)*"/)) return 'atom';
    stream.next();
    return null;
  },
};

interface MarkdownState { fence: boolean; math: boolean; comment: boolean }
const markdown: StreamParser<MarkdownState> = {
  name: 'markdown',
  startState: () => ({ fence: false, math: false, comment: false }),
  token(stream, state) {
    if (stream.sol() && stream.match(/^\s*(```|~~~)/)) { state.fence = !state.fence; stream.skipToEnd(); return 'tagName'; }
    if (state.fence) { stream.skipToEnd(); return 'number'; }
    if (state.comment) {
      if (stream.skipTo('-->')) { stream.match('-->'); state.comment = false; } else stream.skipToEnd();
      return 'comment';
    }
    if (stream.match('<!--')) { state.comment = true; return 'comment'; }
    if (stream.match('$$')) { state.math = !state.math; return 'keyword'; }
    if (state.math) { stream.next(); return 'keyword'; }
    if (stream.sol() && stream.match(/^#{1,6}\s/)) { stream.skipToEnd(); return 'atom'; }
    if (stream.match(/^\$[^$\s][^$]*\$/)) return 'keyword';
    if (stream.match(/^`[^`]*`/)) return 'number';
    if (stream.match(/^\[@[\w:.-]+(?:[;,][^\]]*)?\]|^@[\w:.-]+/)) return 'atom';
    if (stream.match(/^[[\]()]/)) return 'bracket';
    stream.next();
    return null;
  },
};

const languages = { latex: StreamLanguage.define(stex), typst: StreamLanguage.define(typst), markdown: StreamLanguage.define(markdown) };

export function languageFor(file: string | undefined) {
  const extension = file?.slice(file.lastIndexOf('.')).toLowerCase();
  return extension === '.typ' ? languages.typst : extension === '.md' || extension === '.markdown' ? languages.markdown : languages.latex;
}
