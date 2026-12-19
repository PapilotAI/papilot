import assert from 'node:assert/strict';
import test from 'node:test';
import {
  escapeHtml,
  escapeLatexText,
  serializeTableToCsv,
  serializeTableToHtml,
  serializeTableToLatex,
  serializeTableToMarkdown,
  type TableData,
} from '../src/web/markdown-table-export.ts';
import { highlightCode, isHighlightableLanguage } from '../src/web/markdown-highlight.ts';
import {
  FILE_CARDS_FOLD_AT,
  imageCollageLayout,
  isImageAttachment,
  partitionAttachments,
  visibleFileAttachments,
} from '../src/web/attachments-layout.ts';

const sampleTable: TableData = {
  alignments: ['left', 'center', 'right'],
  headers: [[
    { text: 'Method', header: true, align: 'left', colSpan: 1, rowSpan: 1 },
    { text: 'Loss', latex: '$\\mathcal{L}_2$', header: true, align: 'center', colSpan: 1, rowSpan: 1 },
    { text: 'Score (%)', header: true, align: 'right', colSpan: 1, rowSpan: 1 },
  ]],
  body: [
    [
      { text: 'Baseline & A', header: false, align: 'left', colSpan: 1, rowSpan: 1 },
      { text: '0.42 | v1', header: false, align: 'center', colSpan: 1, rowSpan: 1 },
      { text: '84.5', header: false, align: 'right', colSpan: 1, rowSpan: 1 },
    ],
    [
      { text: 'Papilot_v2', header: false, align: 'left', colSpan: 1, rowSpan: 1 },
      { text: '0.18, "best"', header: false, align: 'center', colSpan: 1, rowSpan: 1 },
      { text: '96.2', header: false, align: 'right', colSpan: 1, rowSpan: 1 },
    ],
  ],
};

test('serializeTableToMarkdown formats alignments and escapes pipes', () => {
  const md = serializeTableToMarkdown(sampleTable);
  assert.equal(md, [
    '| Method | Loss | Score (%) |',
    '| :--- | :---: | ---: |',
    '| Baseline & A | 0.42 \\| v1 | 84.5 |',
    '| Papilot_v2 | 0.18, "best" | 96.2 |',
  ].join('\n'));
});

test('serializeTableToLatex produces booktabs tabular, escapes special chars, and preserves KaTeX math', () => {
  const tex = serializeTableToLatex(sampleTable);
  assert.equal(tex, [
    '\\begin{tabular}{lcr}',
    '\\toprule',
    'Method & $\\mathcal{L}_2$ & Score (\\%) \\\\',
    '\\midrule',
    'Baseline \\& A & 0.42 | v1 & 84.5 \\\\',
    'Papilot\\_v2 & 0.18, "best" & 96.2 \\\\',
    '\\bottomrule',
    '\\end{tabular}',
  ].join('\n'));

  assert.equal(
    escapeLatexText('\\ & % $ # _ { } ~ ^'),
    '\\textbackslash{} \\& \\% \\$ \\# \\_ \\{ \\} \\textasciitilde{} \\textasciicircum{}',
  );
});

test('serializeTableToLatex emits \\multicolumn for spanned cells', () => {
  const spanned: TableData = {
    alignments: ['left', 'center', 'center'],
    headers: [[
      { text: 'Model', header: true, align: 'left', colSpan: 1, rowSpan: 1 },
      { text: 'Metrics', header: true, align: 'center', colSpan: 2, rowSpan: 1 },
    ]],
    body: [[
      { text: 'Ours', header: false, align: 'left', colSpan: 1, rowSpan: 1 },
      { text: '91.0', header: false, align: 'center', colSpan: 1, rowSpan: 1 },
      { text: '92.4', header: false, align: 'center', colSpan: 1, rowSpan: 1 },
    ]],
  };
  const tex = serializeTableToLatex(spanned);
  assert.ok(tex.includes('\\multicolumn{2}{c}{Metrics}'));
});

test('serializeTableToCsv quotes commas, quotes, newlines, and edge spaces per RFC 4180', () => {
  const csv = serializeTableToCsv(sampleTable);
  assert.equal(csv, [
    'Method,Loss,Score (%)',
    'Baseline & A,0.42 | v1,84.5',
    'Papilot_v2,"0.18, ""best""",96.2',
  ].join('\n'));

  const edgeTable: TableData = {
    alignments: ['', ''],
    headers: [[
      { text: 'Key', header: true, align: '', colSpan: 1, rowSpan: 1 },
      { text: 'Value', header: true, align: '', colSpan: 1, rowSpan: 1 },
    ]],
    body: [[
      { text: ' padded ', header: false, align: '', colSpan: 1, rowSpan: 1 },
      { text: 'line1\nline2', header: false, align: '', colSpan: 1, rowSpan: 1 },
    ]],
  };
  assert.equal(serializeTableToCsv(edgeTable), 'Key,Value\n" padded ","line1\nline2"');
});

test('serializeTableToHtml escapes special characters and preserves structure and styles', () => {
  const xssTable: TableData = {
    alignments: ['left', 'right'],
    headers: [[
      { text: '<Script>', header: true, align: 'left', colSpan: 1, rowSpan: 1 },
      { text: 'A & "B"', header: true, align: 'right', colSpan: 1, rowSpan: 1 },
    ]],
    body: [[
      { text: 'line 1\nline 2', header: false, align: 'left', colSpan: 2, rowSpan: 1 },
    ]],
  };
  const html = serializeTableToHtml(xssTable);
  assert.ok(html.includes('&lt;Script&gt;'));
  assert.ok(html.includes('A &amp; &quot;B&quot;'));
  assert.ok(html.includes('colspan="2"'));
  assert.ok(html.includes('line 1<br>line 2'));
  assert.ok(html.includes('text-align:right'));
  assert.equal(escapeHtml('<a href="x">&'), '&lt;a href=&quot;x&quot;&gt;&amp;');
});

test('highlightCode preserves exact text verbatim and tokenizes supported languages', () => {
  const samples: Array<[string, string]> = [
    ['latex', '\\begin{equation}\n  % comment\n  \\alpha + \\beta = 1\n\\end{equation}'],
    ['bibtex', '@article{vaswani2017,\n  author = "Vaswani et al.",\n  year = 2017\n}'],
    ['python', 'def score(x: float) -> float:\n    # compute\n    return x * 2.5'],
    ['typescript', 'export const greet = (name: string): string => `Hello ${name}`;'],
    ['json', '{\n  "model": "papilot",\n  "score": 99.5,\n  "ready": true\n}'],
    ['bash', '# build script\nnpm run build && echo "done"'],
    ['sql', 'SELECT id, title FROM papers WHERE year >= 2024;'],
    ['rust', 'fn main() {\n    let x: i32 = 42;\n    println!("{}", x);\n}'],
    ['cpp', 'int main() { /* hi */ return 0; }'],
    ['css', '.card { color: #1b4ed8; padding: 8px; }'],
    ['html', '<div class="box">Hello</div>'],
    ['markdown', '# Heading\n\nUse `code` and $x^2$.'],
  ];

  for (const [language, code] of samples) {
    assert.equal(isHighlightableLanguage(language), true, `Expected ${language} to be highlightable`);
    const spans = highlightCode(code, language);
    const reconstructed = spans.map(span => span.text).join('');
    assert.equal(reconstructed, code, `Verbatim text mismatch for ${language}`);
    assert.ok(spans.some(span => Boolean(span.className)), `Expected highlighted tokens for ${language}`);
  }

  assert.equal(isHighlightableLanguage('unknown-lang-xyz'), false);
  const plain = highlightCode('plain text', 'unknown-lang-xyz');
  assert.deepEqual(plain, [{ text: 'plain text' }]);
  assert.deepEqual(highlightCode('', 'python'), []);
});

test('attachment partitioning, image collage layout, and file card folding past 4', () => {
  const files = [
    { id: '1', name: 'plot.png', mime: 'image/png' },
    { id: '2', name: 'paper.pdf', mime: 'application/pdf' },
    { id: '3', name: 'diagram.JPG', mime: 'IMAGE/JPEG' },
    { id: '4', name: 'data.csv', mime: 'text/csv' },
    { id: '5', name: 'notes.txt', mime: 'text/plain' },
    { id: '6', name: 'refs.bib', mime: 'application/x-bibtex' },
    { id: '7', name: 'appendix.tex', mime: 'text/x-tex' },
  ];

  assert.equal(isImageAttachment(files[0]), true);
  assert.equal(isImageAttachment(files[1]), false);
  assert.equal(isImageAttachment(files[2]), true);

  const { images, others } = partitionAttachments(files);
  assert.deepEqual(images.map(f => f.id), ['1', '3']);
  assert.deepEqual(others.map(f => f.id), ['2', '4', '5', '6', '7']);

  assert.equal(imageCollageLayout(1), 'single');
  assert.equal(imageCollageLayout(2), 'pair');
  assert.equal(imageCollageLayout(3), 'trio');
  assert.equal(imageCollageLayout(4), 'grid');
  assert.equal(imageCollageLayout(6), 'grid');

  assert.equal(FILE_CARDS_FOLD_AT, 4);
  const fourFiles = others.slice(0, 4);
  assert.deepEqual(visibleFileAttachments(fourFiles, false), {
    shown: fourFiles,
    hiddenCount: 0,
    foldable: false,
  });

  const fiveCollapsed = visibleFileAttachments(others, false);
  assert.equal(fiveCollapsed.foldable, true);
  assert.equal(fiveCollapsed.shown.length, 3);
  assert.equal(fiveCollapsed.hiddenCount, 2);

  const fiveExpanded = visibleFileAttachments(others, true);
  assert.equal(fiveExpanded.foldable, true);
  assert.equal(fiveExpanded.shown.length, 5);
  assert.equal(fiveExpanded.hiddenCount, 0);
});
