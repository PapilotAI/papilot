import { pickedCompletion, type Completion, type CompletionContext, type CompletionResult, type CompletionSource } from '@codemirror/autocomplete';
import type { Text } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import type {
  SourceCompletionBibEntry,
  SourceCompletionContext,
  SourceCompletionLabel,
  SourceCompletionMacro,
} from '../shared.ts';

// Context-aware LaTeX and Typst completions for the CodeMirror source editor.
// Activates only inside explicit markup contexts (\cite{, \ref{, \begin{,
// \end{, \includegraphics{, \input{, \include{, \command, and Typst @key /
// #func) so ordinary prose never triggers popups.

export type CompletionMode = 'latex' | 'typst' | 'none';

const LATEX_EXTENSIONS = new Set(['.tex', '.ltx', '.sty', '.cls', '.dtx', '.ins', '.tikz', '.pgf']);
const TYPST_EXTENSIONS = new Set(['.typ']);

export function completionModeFor(file: string | undefined): CompletionMode {
  if (!file) return 'latex';
  const dot = file.lastIndexOf('.');
  if (dot < 0) return 'latex';
  const ext = file.slice(dot).toLowerCase();
  if (TYPST_EXTENSIONS.has(ext)) return 'typst';
  if (LATEX_EXTENSIONS.has(ext)) return 'latex';
  return 'none';
}

const COMMON_ENVIRONMENTS: readonly string[] = [
  'figure', 'figure*', 'table', 'table*', 'tabular', 'equation', 'equation*',
  'align', 'align*', 'gather', 'gather*', 'multline', 'split', 'cases',
  'matrix', 'pmatrix', 'bmatrix', 'vmatrix', 'itemize', 'enumerate',
  'description', 'abstract', 'theorem', 'proof', 'lemma', 'proposition',
  'corollary', 'definition', 'remark', 'example', 'algorithm', 'algorithmic',
  'minipage', 'tikzpicture', 'verbatim', 'lstlisting', 'minted', 'quote',
  'quotation', 'center', 'flushleft', 'flushright', 'frame', 'columns',
  'column', 'block', 'subfigure', 'wrapfigure', 'appendix', 'document',
  'thebibliography',
];

interface BuiltinCommand {
  label: string;
  args?: number;
  detail?: string;
  retrigger?: boolean;
}

const COMMON_LATEX_COMMANDS: readonly BuiltinCommand[] = [
  // Structure & sections
  { label: '\\section', args: 1, detail: 'section' },
  { label: '\\subsection', args: 1, detail: 'section' },
  { label: '\\subsubsection', args: 1, detail: 'section' },
  { label: '\\paragraph', args: 1, detail: 'section' },
  { label: '\\subparagraph', args: 1, detail: 'section' },
  { label: '\\chapter', args: 1, detail: 'section' },
  { label: '\\part', args: 1, detail: 'section' },
  { label: '\\title', args: 1 },
  { label: '\\author', args: 1 },
  { label: '\\date', args: 1 },
  { label: '\\maketitle' },
  { label: '\\tableofcontents' },
  { label: '\\appendix' },
  { label: '\\documentclass', args: 1 },
  { label: '\\usepackage', args: 1 },
  { label: '\\bibliography', args: 1 },
  { label: '\\bibliographystyle', args: 1 },
  { label: '\\addbibresource', args: 1 },
  // Environments & includes
  { label: '\\begin', args: 1, detail: 'environment', retrigger: true },
  { label: '\\end', args: 1, detail: 'environment', retrigger: true },
  { label: '\\includegraphics', args: 1, detail: 'figure', retrigger: true },
  { label: '\\input', args: 1, detail: 'file', retrigger: true },
  { label: '\\include', args: 1, detail: 'file', retrigger: true },
  // Citations & cross-references
  { label: '\\cite', args: 1, detail: 'citation', retrigger: true },
  { label: '\\citep', args: 1, detail: 'citation', retrigger: true },
  { label: '\\citet', args: 1, detail: 'citation', retrigger: true },
  { label: '\\autocite', args: 1, detail: 'citation', retrigger: true },
  { label: '\\textcite', args: 1, detail: 'citation', retrigger: true },
  { label: '\\parencite', args: 1, detail: 'citation', retrigger: true },
  { label: '\\nocite', args: 1, detail: 'citation', retrigger: true },
  { label: '\\ref', args: 1, detail: 'reference', retrigger: true },
  { label: '\\eqref', args: 1, detail: 'reference', retrigger: true },
  { label: '\\cref', args: 1, detail: 'reference', retrigger: true },
  { label: '\\Cref', args: 1, detail: 'reference', retrigger: true },
  { label: '\\autoref', args: 1, detail: 'reference', retrigger: true },
  { label: '\\pageref', args: 1, detail: 'reference', retrigger: true },
  { label: '\\nameref', args: 1, detail: 'reference', retrigger: true },
  { label: '\\label', args: 1, detail: 'label' },
  // Formatting & layout
  { label: '\\textbf', args: 1, detail: 'bold' },
  { label: '\\textit', args: 1, detail: 'italic' },
  { label: '\\texttt', args: 1, detail: 'monospace' },
  { label: '\\emph', args: 1, detail: 'emphasis' },
  { label: '\\underline', args: 1 },
  { label: '\\textsc', args: 1, detail: 'small caps' },
  { label: '\\textrm', args: 1 },
  { label: '\\textsf', args: 1 },
  { label: '\\text', args: 1 },
  { label: '\\footnote', args: 1 },
  { label: '\\caption', args: 1 },
  { label: '\\centering' },
  { label: '\\item' },
  { label: '\\hline' },
  { label: '\\toprule' },
  { label: '\\midrule' },
  { label: '\\bottomrule' },
  { label: '\\multicolumn', args: 3 },
  { label: '\\multirow', args: 3 },
  { label: '\\noindent' },
  { label: '\\newpage' },
  { label: '\\clearpage' },
  { label: '\\vspace', args: 1 },
  { label: '\\hspace', args: 1 },
  { label: '\\url', args: 1 },
  { label: '\\href', args: 2 },
  { label: '\\newcommand', args: 2 },
  { label: '\\renewcommand', args: 2 },
  { label: '\\DeclareMathOperator', args: 2 },
  // Math operators & constructs
  { label: '\\frac', args: 2, detail: 'math' },
  { label: '\\sqrt', args: 1, detail: 'math' },
  { label: '\\sum', detail: 'math' },
  { label: '\\prod', detail: 'math' },
  { label: '\\int', detail: 'math' },
  { label: '\\lim', detail: 'math' },
  { label: '\\inf', detail: 'math' },
  { label: '\\sup', detail: 'math' },
  { label: '\\min', detail: 'math' },
  { label: '\\max', detail: 'math' },
  { label: '\\arg', detail: 'math' },
  { label: '\\log', detail: 'math' },
  { label: '\\exp', detail: 'math' },
  { label: '\\sin', detail: 'math' },
  { label: '\\cos', detail: 'math' },
  { label: '\\tan', detail: 'math' },
  { label: '\\mathbb', args: 1, detail: 'math' },
  { label: '\\mathcal', args: 1, detail: 'math' },
  { label: '\\mathfrak', args: 1, detail: 'math' },
  { label: '\\mathrm', args: 1, detail: 'math' },
  { label: '\\mathbf', args: 1, detail: 'math' },
  { label: '\\boldsymbol', args: 1, detail: 'math' },
  { label: '\\hat', args: 1, detail: 'math' },
  { label: '\\bar', args: 1, detail: 'math' },
  { label: '\\tilde', args: 1, detail: 'math' },
  { label: '\\vec', args: 1, detail: 'math' },
  { label: '\\dot', args: 1, detail: 'math' },
  { label: '\\overline', args: 1, detail: 'math' },
  { label: '\\left', detail: 'math' },
  { label: '\\right', detail: 'math' },
  { label: '\\cdot', detail: 'math' },
  { label: '\\cdots', detail: 'math' },
  { label: '\\ldots', detail: 'math' },
  { label: '\\vdots', detail: 'math' },
  { label: '\\ddots', detail: 'math' },
  { label: '\\times', detail: 'math' },
  { label: '\\otimes', detail: 'math' },
  { label: '\\oplus', detail: 'math' },
  { label: '\\pm', detail: 'math' },
  { label: '\\mp', detail: 'math' },
  { label: '\\leq', detail: 'math' },
  { label: '\\geq', detail: 'math' },
  { label: '\\neq', detail: 'math' },
  { label: '\\approx', detail: 'math' },
  { label: '\\equiv', detail: 'math' },
  { label: '\\sim', detail: 'math' },
  { label: '\\simeq', detail: 'math' },
  { label: '\\propto', detail: 'math' },
  { label: '\\in', detail: 'math' },
  { label: '\\notin', detail: 'math' },
  { label: '\\subset', detail: 'math' },
  { label: '\\subseteq', detail: 'math' },
  { label: '\\cup', detail: 'math' },
  { label: '\\cap', detail: 'math' },
  { label: '\\emptyset', detail: 'math' },
  { label: '\\forall', detail: 'math' },
  { label: '\\exists', detail: 'math' },
  { label: '\\nabla', detail: 'math' },
  { label: '\\partial', detail: 'math' },
  { label: '\\infty', detail: 'math' },
  { label: '\\to', detail: 'math' },
  { label: '\\rightarrow', detail: 'math' },
  { label: '\\leftarrow', detail: 'math' },
  { label: '\\Rightarrow', detail: 'math' },
  { label: '\\Leftarrow', detail: 'math' },
  { label: '\\Leftrightarrow', detail: 'math' },
  { label: '\\mapsto', detail: 'math' },
  // Greek letters
  { label: '\\alpha', detail: 'Greek' },
  { label: '\\beta', detail: 'Greek' },
  { label: '\\gamma', detail: 'Greek' },
  { label: '\\delta', detail: 'Greek' },
  { label: '\\epsilon', detail: 'Greek' },
  { label: '\\varepsilon', detail: 'Greek' },
  { label: '\\zeta', detail: 'Greek' },
  { label: '\\eta', detail: 'Greek' },
  { label: '\\theta', detail: 'Greek' },
  { label: '\\vartheta', detail: 'Greek' },
  { label: '\\iota', detail: 'Greek' },
  { label: '\\kappa', detail: 'Greek' },
  { label: '\\lambda', detail: 'Greek' },
  { label: '\\mu', detail: 'Greek' },
  { label: '\\nu', detail: 'Greek' },
  { label: '\\xi', detail: 'Greek' },
  { label: '\\pi', detail: 'Greek' },
  { label: '\\rho', detail: 'Greek' },
  { label: '\\sigma', detail: 'Greek' },
  { label: '\\tau', detail: 'Greek' },
  { label: '\\upsilon', detail: 'Greek' },
  { label: '\\phi', detail: 'Greek' },
  { label: '\\varphi', detail: 'Greek' },
  { label: '\\chi', detail: 'Greek' },
  { label: '\\psi', detail: 'Greek' },
  { label: '\\omega', detail: 'Greek' },
  { label: '\\Gamma', detail: 'Greek' },
  { label: '\\Delta', detail: 'Greek' },
  { label: '\\Theta', detail: 'Greek' },
  { label: '\\Lambda', detail: 'Greek' },
  { label: '\\Xi', detail: 'Greek' },
  { label: '\\Pi', detail: 'Greek' },
  { label: '\\Sigma', detail: 'Greek' },
  { label: '\\Phi', detail: 'Greek' },
  { label: '\\Psi', detail: 'Greek' },
  { label: '\\Omega', detail: 'Greek' },
];

const RETRIGGER_COMMANDS = new Set(COMMON_LATEX_COMMANDS.filter(cmd => cmd.retrigger).map(cmd => cmd.label));

const COMMON_TYPST_FUNCTIONS: readonly { label: string; detail?: string }[] = [
  { label: '#cite', detail: 'citation' },
  { label: '#ref', detail: 'reference' },
  { label: '#figure', detail: 'layout' },
  { label: '#image', detail: 'media' },
  { label: '#table', detail: 'layout' },
  { label: '#grid', detail: 'layout' },
  { label: '#align', detail: 'layout' },
  { label: '#text', detail: 'style' },
  { label: '#emph', detail: 'style' },
  { label: '#strong', detail: 'style' },
  { label: '#heading', detail: 'section' },
  { label: '#outline', detail: 'section' },
  { label: '#bibliography', detail: 'citation' },
  { label: '#include', detail: 'file' },
  { label: '#import', detail: 'file' },
  { label: '#set', detail: 'rule' },
  { label: '#show', detail: 'rule' },
  { label: '#let', detail: 'binding' },
  { label: '#footnote', detail: 'note' },
  { label: '#link', detail: 'link' },
  { label: '#raw', detail: 'code' },
  { label: '#list', detail: 'list' },
  { label: '#enum', detail: 'list' },
  { label: '#quote', detail: 'block' },
  { label: '#block', detail: 'layout' },
  { label: '#box', detail: 'layout' },
  { label: '#rect', detail: 'shape' },
  { label: '#stack', detail: 'layout' },
  { label: '#columns', detail: 'layout' },
  { label: '#page', detail: 'page' },
  { label: '#pagebreak', detail: 'page' },
  { label: '#v', detail: 'spacing' },
  { label: '#h', detail: 'spacing' },
  { label: '#math', detail: 'math' },
  { label: '#numbering', detail: 'meta' },
  { label: '#counter', detail: 'meta' },
  { label: '#state', detail: 'meta' },
  { label: '#context', detail: 'meta' },
];

/** Returns true when accepting `completion` places the cursor inside `{}` of a
 *  command whose argument itself has completions (\cite, \ref, \begin, etc.). */
export function shouldActivateAfterCompletion(completion: Completion): boolean {
  return RETRIGGER_COMMANDS.has(completion.label);
}

function stripTexComments(text: string): string {
  return text.replace(/(^|[^\\])((?:\\\\)*)%[^\r\n]*/g, (match, before: string, slashes: string) =>
    before + slashes + ' '.repeat(match.length - before.length - slashes.length));
}

function insideTexComment(linePrefix: string): boolean {
  for (let i = 0; i < linePrefix.length; i++) {
    if (linePrefix[i] !== '%') continue;
    let slashes = 0;
    for (let j = i - 1; j >= 0 && linePrefix[j] === '\\'; j--) slashes++;
    if (slashes % 2 === 0) return true;
  }
  return false;
}

function insideTypstLineComment(linePrefix: string): boolean {
  let inString = false;
  for (let i = 0; i < linePrefix.length; i++) {
    const ch = linePrefix[i];
    if (ch === '\\' && inString) { i++; continue; }
    if (ch === '"') { inString = !inString; continue; }
    if (!inString && ch === '/' && linePrefix[i + 1] === '/') return true;
  }
  return false;
}

export function scanBufferLabels(text: string, file = ''): SourceCompletionLabel[] {
  const clean = stripTexComments(text);
  const labels: SourceCompletionLabel[] = [];
  const seen = new Set<string>();
  const lines = clean.split(/\r?\n/);
  const pattern = /\\label\s*\{([^{}\r\n]+)\}/g;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    pattern.lastIndex = 0;
    for (let match; (match = pattern.exec(line)); ) {
      const label = match[1].trim();
      if (!label || seen.has(label)) continue;
      seen.add(label);
      labels.push({ label, file, line: index + 1 });
    }
  }
  return labels;
}

export function scanBufferMacros(text: string): SourceCompletionMacro[] {
  const clean = stripTexComments(text);
  const macros: SourceCompletionMacro[] = [];
  const seen = new Set<string>();
  const add = (name: string, args?: number) => {
    if (!name || name.includes('@') || seen.has(name)) return;
    seen.add(name);
    macros.push(args && args > 0 ? { name, args } : { name });
  };

  const newcommand = /\\(?:re|provide)?newcommand\*?\s*(?:\{\s*(\\[A-Za-z@]+)\s*\}|(\\[A-Za-z@]+))\s*(?:\[\s*(\d+)\s*\])?/g;
  for (let match; (match = newcommand.exec(clean)); ) {
    const name = match[1] || match[2];
    const args = match[3] ? Number.parseInt(match[3], 10) : 0;
    add(name, Number.isFinite(args) ? args : 0);
  }

  const mathOp = /\\DeclareMathOperator\*?\s*\{\s*(\\[A-Za-z@]+)\s*\}/g;
  for (let match; (match = mathOp.exec(clean)); ) add(match[1], 0);

  const defPattern = /\\(?:[gex])?def\s*(\\[A-Za-z@]+)\s*((?:#\d)*)/g;
  for (let match; (match = defPattern.exec(clean)); ) {
    const params = match[2] ? match[2].match(/#\d/g)?.length ?? 0 : 0;
    add(match[1], params);
  }
  return macros;
}

export function scanBufferEnvironments(text: string): string[] {
  return [...countBufferEnvironments(text).keys()];
}

function countBufferEnvironments(text: string): Map<string, number> {
  const clean = stripTexComments(text);
  const counts = new Map<string, number>();
  const pattern = /\\(?:begin|end)\s*\{([A-Za-z0-9*_-]+)\}/g;
  for (let match; (match = pattern.exec(clean)); ) {
    const name = match[1].trim();
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return counts;
}

/** Finds the innermost unclosed `\begin{env}` before the cursor for `\end{...}`. */
export function findOpenEnvironment(textBefore: string): string | null {
  const clean = stripTexComments(textBefore);
  const stack: string[] = [];
  const pattern = /\\(begin|end)\s*\{([A-Za-z0-9*_-]+)\}/g;
  for (let match; (match = pattern.exec(clean)); ) {
    const kind = match[1], env = match[2];
    if (kind === 'begin') {
      stack.push(env);
    } else {
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i] === env) { stack.splice(i, 1); break; }
      }
    }
  }
  return stack.length ? stack[stack.length - 1] : null;
}

/** Whether `textAfter` already contains an unmatched `\end{env}` for the
 *  `\begin{env}` currently being completed. */
export function isEnvironmentClosed(textAfter: string, env: string): boolean {
  const clean = stripTexComments(textAfter);
  const escaped = env.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`\\\\(begin|end)\\s*\\{${escaped}\\}`, 'g');
  let depth = 0;
  for (let match; (match = pattern.exec(clean)); ) {
    if (match[1] === 'begin') depth++;
    else if (depth === 0) return true;
    else depth--;
  }
  return false;
}

interface BufferScan {
  labels: SourceCompletionLabel[];
  macros: SourceCompletionMacro[];
  environments: Map<string, number>;
}
const bufferCache = new WeakMap<Text, { file: string; scan: BufferScan }>();

function scanBuffer(doc: Text, file: string): BufferScan {
  const cached = bufferCache.get(doc);
  if (cached && cached.file === file) return cached.scan;
  const text = doc.toString();
  const scan: BufferScan = {
    labels: scanBufferLabels(text, file),
    macros: scanBufferMacros(text),
    environments: countBufferEnvironments(text),
  };
  bufferCache.set(doc, { file, scan });
  return scan;
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

function bibDetail(entry: SourceCompletionBibEntry): string | undefined {
  const parts: string[] = [];
  if (entry.year) parts.push(entry.year);
  if (entry.title) parts.push(truncate(entry.title, 44));
  else if (entry.author) parts.push(truncate(entry.author, 44));
  return parts.length ? parts.join(' · ') : undefined;
}

function commaSlice(inner: string, pos: number): { from: number; used: Set<string> } {
  const lastComma = inner.lastIndexOf(',');
  const before = lastComma >= 0 ? inner.slice(0, lastComma) : '';
  const after = lastComma >= 0 ? inner.slice(lastComma + 1) : inner;
  const leading = after.length - after.trimStart().length;
  const used = new Set(before.split(',').map(part => part.trim()).filter(Boolean));
  return { from: pos - (after.length - leading), used };
}

function applyCommand(args: number) {
  return (view: EditorView, completion: Completion, from: number, to: number) => {
    const nextChar = view.state.doc.sliceString(to, to + 1);
    if (args > 0 && nextChar !== '{' && nextChar !== '[') {
      const braces = '{}'.repeat(Math.min(args, 3));
      const insert = completion.label + braces;
      view.dispatch({
        changes: { from, to, insert },
        selection: { anchor: from + completion.label.length + 1 },
        annotations: pickedCompletion.of(completion),
      });
      return;
    }
    view.dispatch({
      changes: { from, to, insert: completion.label },
      selection: { anchor: from + completion.label.length },
      annotations: pickedCompletion.of(completion),
    });
  };
}

function applyBeginEnvironment(view: EditorView, completion: Completion, from: number, to: number) {
  const env = completion.label;
  const doc = view.state.doc;
  const hasCloseBrace = doc.sliceString(to, to + 1) === '}';
  const end = hasCloseBrace ? to + 1 : to;
  const textAfter = doc.sliceString(end);
  if (isEnvironmentClosed(textAfter, env)) {
    const insert = `${env}}`;
    view.dispatch({
      changes: { from, to: end, insert },
      selection: { anchor: from + insert.length },
      annotations: pickedCompletion.of(completion),
    });
    return;
  }
  const lineText = doc.lineAt(from).text;
  const indent = /^\s*/.exec(lineText)?.[0] ?? '';
  const innerIndent = `${indent}  `;
  const insert = `${env}}\n${innerIndent}\n${indent}\\end{${env}}`;
  const cursor = from + env.length + 2 + innerIndent.length;
  view.dispatch({
    changes: { from, to: end, insert },
    selection: { anchor: cursor },
    annotations: pickedCompletion.of(completion),
  });
}

function applyEndEnvironment(view: EditorView, completion: Completion, from: number, to: number) {
  const env = completion.label;
  const hasCloseBrace = view.state.doc.sliceString(to, to + 1) === '}';
  const end = hasCloseBrace ? to + 1 : to;
  const insert = `${env}}`;
  view.dispatch({
    changes: { from, to: end, insert },
    selection: { anchor: from + insert.length },
    annotations: pickedCompletion.of(completion),
  });
}

function fileExtensionTag(file: string): string | undefined {
  const dot = file.lastIndexOf('.');
  if (dot < 0 || dot === file.length - 1) return undefined;
  return file.slice(dot + 1).toUpperCase();
}

const CITE_RE = /\\(?:(?:auto|text|paren|foot|full|no|super|smart)?cite(?:p|t|alp|alt|author|year|yearpar|num|title|url)?s?)\*?(?:\s*\[[^\]]*\]){0,2}\s*\{([^{}]*)$/;
const REF_RE = /\\(?:eq|c|C|auto|page|name|v|f|cpage|Cpage|sub)?ref\*?\s*\{([^{}]*)$/;
const GRAPHICS_RE = /\\includegraphics\*?(?:\s*\[[^\]]*\])?\s*\{([^{}]*)$/;
const INPUT_RE = /\\(input|include|subfile)\s*\{([^{}]*)$/;
const ENV_RE = /\\(begin|end)\s*\{([A-Za-z0-9*_-]*)$/;
const COMMAND_RE = /(?:^|[^\\])(?:\\\\)*(\\[A-Za-z]*)$/;
const TYPST_CITE_RE = /(?:^|[\s(\[{,;—–-])(@[A-Za-z0-9_.:-]*)$/;
const TYPST_FUNC_RE = /(?:^|[\s(\[{,;])(#[A-Za-z0-9_-]*)$/;

function latexComplete(
  context: CompletionContext,
  project: SourceCompletionContext | null,
  currentFile: string,
): CompletionResult | null {
  const line = context.state.doc.lineAt(context.pos);
  const linePrefix = line.text.slice(0, context.pos - line.from);
  if (!context.explicit && insideTexComment(linePrefix)) return null;

  // 1. \cite{...} / \citep{...} / \citet{...} / \autocite{...} / \textcite{...} / \parencite{...}
  const citeMatch = CITE_RE.exec(linePrefix);
  if (citeMatch) {
    const entries = project?.bibliography ?? [];
    if (!entries.length) return null;
    const { from, used } = commaSlice(citeMatch[1], context.pos);
    const options: Completion[] = entries
      .filter(entry => !used.has(entry.key))
      .map(entry => ({
        label: entry.key,
        type: 'constant',
        detail: bibDetail(entry),
      }));
    return options.length ? { from, options, validFor: /^[^\s,{}]*$/ } : null;
  }

  // 2. \ref{...} / \eqref{...} / \cref{...} / \Cref{...} / \autoref{...} / \pageref{...} / \nameref{...}
  const refMatch = REF_RE.exec(linePrefix);
  if (refMatch) {
    const { from, used } = commaSlice(refMatch[1], context.pos);
    const buffer = scanBuffer(context.state.doc, currentFile);
    const merged: SourceCompletionLabel[] = [];
    const seen = new Set<string>();
    for (const item of buffer.labels) {
      if (used.has(item.label) || seen.has(item.label)) continue;
      seen.add(item.label);
      merged.push(item);
    }
    for (const item of project?.labels ?? []) {
      if (currentFile && item.file === currentFile) continue;
      if (used.has(item.label) || seen.has(item.label)) continue;
      seen.add(item.label);
      merged.push(item);
    }
    const options: Completion[] = merged.map(item => ({
      label: item.label,
      type: 'variable',
      detail: item.file || undefined,
    }));
    return options.length ? { from, options, validFor: /^[^\s,{}]*$/ } : null;
  }

  // 3a. \includegraphics[...]{...}
  const graphicsMatch = GRAPHICS_RE.exec(linePrefix);
  if (graphicsMatch) {
    const figures = project?.figures ?? [];
    if (!figures.length) return null;
    const from = context.pos - graphicsMatch[1].length;
    const options: Completion[] = figures.map(file => ({
      label: file,
      type: 'text',
      detail: fileExtensionTag(file),
    }));
    return { from, options, validFor: /^[^{}\s]*$/ };
  }

  // 3b. \input{...} / \include{...}
  const inputMatch = INPUT_RE.exec(linePrefix);
  if (inputMatch) {
    const cmd = inputMatch[1];
    const texFiles = (project?.texFiles ?? []).filter(file => !currentFile || file !== currentFile);
    if (!texFiles.length) return null;
    const from = context.pos - inputMatch[2].length;
    const options: Completion[] = texFiles.map(file => ({
      label: file,
      type: 'text',
      apply: cmd === 'include' ? file.replace(/\.tex$/i, '') : file,
      detail: 'TeX',
    }));
    return { from, options, validFor: /^[^{}\s]*$/ };
  }

  // 4. \begin{...} / \end{...}
  const envMatch = ENV_RE.exec(linePrefix);
  if (envMatch) {
    const kind = envMatch[1];
    const typed = envMatch[2];
    const from = context.pos - typed.length;
    const hasCloseBrace = context.state.doc.sliceString(context.pos, context.pos + 1) === '}';
    const buffer = scanBuffer(context.state.doc, currentFile);
    const seen = new Set<string>();
    const names: string[] = [];
    for (const [name, count] of buffer.environments) {
      // Ignore the unfinished partial environment currently being typed inside \begin{...|}.
      if (hasCloseBrace && name === typed && count <= 1) continue;
      if (seen.has(name)) continue;
      seen.add(name);
      names.push(name);
    }
    for (const name of COMMON_ENVIRONMENTS) {
      if (seen.has(name)) continue;
      seen.add(name);
      names.push(name);
    }
    const openEnv = kind === 'end' ? findOpenEnvironment(context.state.doc.sliceString(0, context.pos - envMatch[0].length)) : null;
    if (openEnv && !seen.has(openEnv)) names.unshift(openEnv);
    const options: Completion[] = names.map(name => ({
      label: name,
      type: 'class',
      ...(openEnv === name ? { boost: 99, detail: 'open' } : {}),
      apply: kind === 'begin' ? applyBeginEnvironment : applyEndEnvironment,
    }));
    return { from, options, validFor: /^[A-Za-z0-9*_-]*$/ };
  }

  // 5. \command (curated LaTeX commands + project & live-buffer custom macros)
  const cmdMatch = COMMAND_RE.exec(linePrefix);
  if (cmdMatch) {
    const token = cmdMatch[1];
    // Require at least one letter after `\` for automatic typing activation so
    // `\\`, `\%`, `\_`, `\{`, etc. never flash the popup; allow bare `\` on
    // explicit Ctrl+Space / Cmd+I.
    if (token.length < 2 && !context.explicit) return null;
    const from = context.pos - token.length;
    const buffer = scanBuffer(context.state.doc, currentFile);
    const options: Completion[] = [];
    const seen = new Set<string>();

    for (const macro of [...buffer.macros, ...(project?.macros ?? [])]) {
      if (seen.has(macro.name)) continue;
      seen.add(macro.name);
      const args = macro.args ?? 0;
      options.push({
        label: macro.name,
        type: 'function',
        detail: args > 0 ? `macro (${args})` : 'macro',
        boost: 10,
        apply: applyCommand(args),
      });
    }

    for (const cmd of COMMON_LATEX_COMMANDS) {
      if (seen.has(cmd.label)) continue;
      seen.add(cmd.label);
      options.push({
        label: cmd.label,
        type: 'keyword',
        detail: cmd.detail,
        apply: applyCommand(cmd.args ?? 0),
      });
    }

    return { from, options, validFor: /^\\[A-Za-z]*$/ };
  }

  return null;
}

function typstComplete(
  context: CompletionContext,
  project: SourceCompletionContext | null,
): CompletionResult | null {
  const line = context.state.doc.lineAt(context.pos);
  const linePrefix = line.text.slice(0, context.pos - line.from);
  if (!context.explicit && insideTypstLineComment(linePrefix)) return null;

  const citeMatch = TYPST_CITE_RE.exec(linePrefix);
  if (citeMatch) {
    const entries = project?.bibliography ?? [];
    if (!entries.length) return null;
    const token = citeMatch[1];
    const from = context.pos - token.length;
    const options: Completion[] = entries.map(entry => ({
      label: `@${entry.key}`,
      type: 'constant',
      detail: bibDetail(entry),
    }));
    return { from, options, validFor: /^@[A-Za-z0-9_.:-]*$/ };
  }

  const funcMatch = TYPST_FUNC_RE.exec(linePrefix);
  if (funcMatch) {
    const token = funcMatch[1];
    if (token.length < 2 && !context.explicit) return null;
    const from = context.pos - token.length;
    const options: Completion[] = COMMON_TYPST_FUNCTIONS.map(fn => ({
      label: fn.label,
      type: 'function',
      detail: fn.detail,
    }));
    return { from, options, validFor: /^#[A-Za-z0-9_-]*$/ };
  }

  return null;
}

/** Creates a CodeMirror completion source backed by project metadata and live buffer scanning. */
export function latexCompletionSource(
  getContext: () => SourceCompletionContext | null,
  getFile: () => string | undefined,
): CompletionSource {
  return (context: CompletionContext): CompletionResult | null => {
    const file = getFile();
    const mode = completionModeFor(file);
    if (mode === 'none') return null;
    const project = getContext();
    if (mode === 'typst') return typstComplete(context, project);
    return latexComplete(context, project, file ?? '');
  };
}
