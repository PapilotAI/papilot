import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Markdown, MarkdownView, hasMath, normalizeMath } from '../src/web/markdown.tsx';
import { FileReference, PaperNavigation, PaperReferencePlugin, remarkPaperReferences } from '../src/web/paper-reference.tsx';
import { math } from '../src/web/math-plugins.ts';
import { windowsReferences } from './fixtures/windows-references.ts';

const render = (text: string) => renderToStaticMarkup(createElement(PaperNavigation.Provider,
  { value: { roots: ['/Users/chen/thesis-tasks/p-123'], jump() {} } }, createElement(Markdown, { text })));

test('CJK prose can touch formatted references without becoming part of the path', () => {
  const roots = ['/paper'];
  const files = ['main.tex', 'my paper.tex', '附录章节/intro.tex'];
  const text = [
    '见`main.tex:7`。', '请查看`my paper.tex:7`的内容', '请阅读**附录章节/intro.tex:2**。',
    '请查看`/tmp/my paper.tex:7`。', 'ここ*main.tex:7*です', '확인~~main.tex:7~~완료',
  ].join('\n\n');
  const html = renderToStaticMarkup(createElement(PaperNavigation.Provider, { value: { roots, jump() {} } },
    createElement(PaperReferencePlugin.Provider, { value: () => remarkPaperReferences(files, roots, true) },
      createElement(MarkdownView, { text, math }))));
  assert.deepEqual([...html.matchAll(/title="Show in document · ([^"]+)"/g)].map(match => match[1]),
    ['main.tex:7', 'my paper.tex:7', '附录章节/intro.tex:2', 'main.tex:7', 'main.tex:7']);
  assert.match(html, /class="reference-copy-only"[^>]*><code>\/tmp\/my paper\.tex:7<\/code>/);
  assert.match(html, /<\/span>的内容/);
});

test('formatting after CJK punctuation keeps URL suffixes scoped and allows a new explicit URL', () => {
  const url = 'file:///paper/main.tex:7';
  for (const mark of '。！？；') {
    const prefix = 'file:///tmp/资料' + mark;
    for (const [text, expected] of [
      [prefix + '_备份_,main.tex:7', []],
      [prefix + '/`备 份`,main.tex:7', []],
      [prefix + '`备 份`; main.tex:7', ['main.tex:7']],
      [prefix + '`/备份`,main.tex:7', []],
      [prefix + '`/备 份`;main.tex:7', []],
      ['file:///tmp/资料[' + mark + '备份](https://example.org),main.tex:7', []],
      ['file:///tmp/资料[' + mark + '](https://example.org),main.tex:7', []],
      ['file:///tmp/资料[' + mark + '](https://example.org)**备份**,main.tex:7', []],
      ['file:///tmp/资料[' + mark + '**备份**][web],main.tex:7\n\n[web]: https://example.org', []],
      [prefix + '`/备份`, main.tex:7', ['main.tex:7']],
      ['file:///tmp/资料[' + mark + '备份](https://example.org) main.tex:7', ['main.tex:7']],
      ['file:///tmp/资料[' + mark + '见](https://example.org)**' + url + '**', [url]],
      ['**file:///tmp/资料**' + mark + '_备份_,main.tex:7', []],
      [prefix + '_备份_, main.tex:7', ['main.tex:7']],
      [prefix + '**' + url + '**', [url]],
      ['file:///tmp/other' + mark + '见**' + url + '**', [url]],
      ['`file:///tmp/other' + mark + '见`**' + url + '**', [url]],
      [prefix + '*请参见*' + url, [url]],
      [prefix + '`见`**' + url + '**', [url]],
    ] as const) {
      const roots = ['/paper'];
      const html = renderToStaticMarkup(createElement(PaperNavigation.Provider, { value: { roots, jump() {} } },
        createElement(PaperReferencePlugin.Provider, { value: () => remarkPaperReferences(['main.tex'], roots, true) },
          createElement(MarkdownView, { text }))));
      assert.deepEqual([...html.matchAll(/class="file-reference"[^>]*>([^<]+)</g)].map(match => match[1]), expected, text);
    }
  }
});

test('CJK phrases separate bare and formatted references only outside paths', () => {
  const files = ['main.tex', 'my paper.tex', '附录章节/intro.tex', 'A.tex', '附录A.tex'];
  for (const [text, expected] of [
    ['见`main.tex:7`和`my paper.tex:7`。', ['main.tex:7', 'my paper.tex:7']],
    ['请查看`main.tex:7`以及**附录章节/intro.tex:2**。', ['main.tex:7', '附录章节/intro.tex:2']],
    ['请查看`main.tex:7`及`/tmp/my paper.tex:7`。', ['main.tex:7']],
    ['**注意**请查看`main.tex:7`。', ['main.tex:7']],
    ['*注意*请查看~~main.tex:7~~和`my paper.tex:7`。', ['main.tex:7', 'my paper.tex:7']],
    ['见`main.tex:7`和附录A.tex:2。', ['main.tex:7', '附录A.tex:2']],
    ['见main.tex:7和`my paper.tex:7`。', ['main.tex:7', 'my paper.tex:7']],
    ['请看[main](main.tex:7)和`my paper.tex:7`。', ['main.tex:7', 'my paper.tex:7']],
    ['**注意**请查看main.tex:7。', ['main.tex:7']],
    ['**附录章节/intro.tex:2**和`my paper.tex:7`。', ['附录章节/intro.tex:2', 'my paper.tex:7']],
    ['**/tmp/other**目录**main.tex:7**', []],
    ['[/tmp/other](https://example.org)目录**main.tex:7**', []],
    ['[**/tmp/other**](https://example.org)目录**main.tex:7**', []],
    ['**file:///tmp/other**[,](https://example.org)**main.tex:7**', []],
    ['**file:///tmp/other**[;](https://example.org)**main.tex:7**', []],
    ['![D:/tmp/other](https://example.org/p.png)目录**main.tex:7**', []],
    ['**file:///D:/other**![,](https://example.org/p.png)**main.tex:7**', []],
    ['**file:///D:/资料**（备份），**main.tex:7**', []],
    ['**file:///D:/other**![, ](https://example.org/p.png)**main.tex:7**', ['main.tex:7']],
    ['![main.tex:7](https://example.org/p.png)', []],
    ['[file:///tmp/other](https://example.org),**main.tex:7**', []],
    ['**file:///tmp/other**[, ](https://example.org)**main.tex:7**', ['main.tex:7']],
    ['**file:///tmp/other**[。](https://example.org)**main.tex:7**', ['main.tex:7']],
    ['[**main.tex:7**](https://example.org)和**main.tex:7**', ['main.tex:7']],
    ['**/tmp/other**[目录](https://example.org)**main.tex:7**', []],
    ['**/tmp/other**[**目录**](https://example.org/main.tex:7)`main.tex:7`', []],
    ['**/tmp/other**[目录](ftp://example.org/main.tex:7)`main.tex:7`', []],
    ['**/tmp/other**[目录。](https://example.org)`main.tex:7`', ['main.tex:7']],
    ['**/tmp/other**[main](file:///paper/main.tex:7:3)和**refs.bib:2**', ['main.tex:7:3', 'refs.bib:2']],
    ['**/tmp/other**[main](main.tex:7)和`my paper.tex:7`。', ['main.tex:7', 'my paper.tex:7']],
    ['`/tmp/my dir`目录`main.tex:7`', []],
    ['`C:\\my dir`目录`main.tex:7`', []],
    ['`\\my dir`目录`main.tex:7`', []],
    ['`file:///tmp/my dir`目录`main.tex:7`', []],
    ['`/tmp/my paper.tex:7`和`main.tex:7`', ['main.tex:7']],
    ['file:///tmp/other,**main.tex:7**', []],
    ['**file:///tmp/other**,main.tex:7', []],
    ['`file:///tmp/my dir`[目录](https://example.org);**main.tex:7**', []],
    ['**file:///tmp/other**, main.tex:7', ['main.tex:7']],
    ['**/tmp/other**𠀀main.tex:7', []],
    ['**/tmp/other**目录main.tex:7和`my paper.tex:7`', ['my paper.tex:7']],
    ['**/tmp/other**目录main.tex:7和附录A.tex:2。', ['附录A.tex:2']],
    ['`/tmp/`目录`main.tex:7`', []],
    ['`C:\\dir\\`目录*main.tex:7*', []],
    ['**C:**目录`main.tex:7`', []],
    ['**/tmp/other**目录~~注意~~$x$`main.tex:7`', []],
    ['**/tmp/other**目录**main.tex:7**和`my paper.tex:7`', ['my paper.tex:7']],
    ['/tmp/other**注意**请查看`main.tex:7`。', []],
  ] as const) {
    const html = renderToStaticMarkup(createElement(PaperNavigation.Provider, { value: { roots: ['/paper'], jump() {} } },
      createElement(PaperReferencePlugin.Provider, { value: () => remarkPaperReferences(files, ['/paper'], true) },
        createElement(MarkdownView, { text, math }))));
    assert.deepEqual([...html.matchAll(/title="Show in document · ([^"]+)"/g)].map(match => match[1]), expected, text);
    if (text.includes('/tmp/my paper')) assert.match(html, /class="reference-copy-only"[^>]*><code>\/tmp\/my paper\.tex:7<\/code>/);
  }
});

test('inline Markdown boundaries cannot turn an external path suffix into a local jump', () => {
  const formatted = (text: string) => renderToStaticMarkup(createElement(PaperNavigation.Provider,
    { value: { roots: ['/paper'], jump() {} } }, createElement(MarkdownView, { text, math })));
  for (const delimiter of ['~~', '**', '*', '_', '__', '$', '`', '***']) {
    for (const prefix of ['/tmp/other', '/tmp/其他', 'C:\\other', 'C:\\其他']) {
      const path = prefix + delimiter + 'main.tex:7';
      const html = formatted(path + ' and ' + path + ' then **main.tex:7**');
      assert.equal(html.match(/class="file-reference"/g)?.length, 1, html);
      assert.match(html, /<strong><span class="reference-actions">/);
      assert.doesNotMatch(formatted(path), /class="file-reference"/);
    }
  }
  for (const separator of [' ', '。', '，', ',', ';', '\n\n']) {
    assert.match(formatted('**/tmp/other**' + separator + 'main.tex:7'), /class="file-reference"/);
  }
  const html = formatted('~~old~~ **main.tex:7** *main.tex:7* _main.tex:7_ **附录章节/intro.tex:2** $x$');
  assert.match(html, /<del>old<\/del>/);
  assert.equal(html.match(/class="file-reference"/g)?.length, 4);
  assert.match(html, /class="katex"/);
});

test('Markdown renders blocks, nested styles and code without losing content', () => {
  const result = render('## Summary\n\nUpdated **two *important*** files in `main.tex`.\n\n3. One\n   - Nested _change_\n4. Two\n\n```tex\n\\section{A}\n```\n\n> Quoted\n\n---');
  assert.match(result, /<h4>Summary<\/h4>/);
  assert.match(result, /<strong>two <em>important<\/em><\/strong>/);
  assert.match(result, /<ol start="3">[\s\S]*<ul>[\s\S]*Nested <em>change<\/em>/);
  assert.match(result, /<code class="language-tex">\\section\{A\}/);
  assert.match(result, /<blockquote>[\s\S]*Quoted/);
  assert.match(result, /<hr\/>/);
});

test('Markdown supports tables, task lists, deletion and reference links', () => {
  const result = render('| File | Status |\n| --- | --- |\n| `main.tex` | **Done** |\n\n- [x] Finished\n- [ ] Next\n\n~~Old~~ [Docs][ref]\n\n[ref]: https://example.com/docs');
  assert.match(result, /class="markdown-table"><table>/);
  assert.match(result, /<td><strong>Done<\/strong><\/td>/);
  assert.match(result, /type="checkbox" disabled="" checked=""/);
  assert.match(result, /<del>Old<\/del>/);
  assert.match(result, /href="https:\/\/example.com\/docs"/);
});

test('local file references render compactly, including spaces and line numbers', () => {
  const result = render('已润色 [acknowledgments.tex](/Users/chen/thesis-tasks/p-123/main/frontmatter/acknowledgments.tex:26)。 [Other](<main/my file.tex:3>)');
  assert.match(result, /class="file-reference" title="Show in document · main\/frontmatter\/acknowledgments.tex:26"/);
  assert.match(result, />acknowledgments.tex<\/button>/);
  assert.match(result, /title="Show in document · main\/my file.tex:3"/);
  assert.doesNotMatch(result, /href="\/Users|\[acknowledgments/);
});

test('Markdown never executes HTML or unsafe URLs and preserves literal math', () => {
  const result = render('<img src=x onerror=alert(1)>\n\n[safe](https://example.com/a_(b)) [unsafe](javascript:alert(1)) [data](data:text/html,bad) [protocol](//evil.test)\n\n$a_t$ and file_name stay literal');
  assert.doesNotMatch(result, /<img|href="(?:javascript|data|\/\/)/);
  assert.match(result, /&lt;img/);
  assert.match(result, /href="https:\/\/example.com\/a_\(b\)"/);
  assert.match(result, /\$a_t\$ and file_name stay literal/);
});

test('mathematics is typeset with KaTeX in every LaTeX delimiter, but never inside code', () => {
  const text = 'Inline $O(n \\log n)$ and \\(\\alpha_t\\).\n\n\\[\n\\sum_{i=1}^n x_i\n\\]\n\n$$E = mc^2$$\n\n`$HOME` stays code.\n\n```latex\n\\(kept\\)\n```';
  const result = renderToStaticMarkup(createElement(MarkdownView, { text, math }));
  assert.equal((result.match(/class="katex"/g) || []).length, 4);
  assert.match(result, /class="katex-display"/);
  assert.match(result, /<code>\$HOME<\/code>/);
  assert.match(result, /\\\(kept\\\)/);
  assert.equal(hasMath('Use `$x$` in code'), false);
  assert.equal(hasMath('Cost of $x$'), true);
  assert.equal(normalizeMath('a \\(x\\) b `\\(y\\)`'), 'a $x$ b `\\(y\\)`');
});

test('a formula KaTeX cannot read keeps the rest of the message', () => {
  const result = renderToStaticMarkup(createElement(MarkdownView, { text: 'Bad $\\frac{1}{$ but **bold** stays.', math }));
  assert.match(result, /<strong>bold<\/strong>/);
});

test('LaTeX delimiters keep lists, quotes and tables intact, and a line break is not math', () => {
  const html = (text: string) => renderToStaticMarkup(createElement(MarkdownView, { text, math }));
  assert.match(html('- Item: \\[x=1\\] and more\n- Next'), /<ul>\n<li>Item: <span class="katex">[\s\S]*and more<\/li>\n<li>Next<\/li>\n<\/ul>/);
  assert.match(html('> quote \\[x\\] here'), /<blockquote>\n<p>quote <span class="katex">[\s\S]*here<\/p>\n<\/blockquote>/);
  assert.match(html('| a | b |\n| --- | --- |\n| \\[x\\] | y |'), /<td><span class="katex">[\s\S]*<\/td><td>y<\/td>/);
  assert.match(html('1. First\n   \\[\n   a+b\n   \\]\n2. Second'), /^<ol>\n<li>First\n<span class="katex-display">[\s\S]*<\/li>\n<li>Second<\/li>\n<\/ol>$/);
  assert.doesNotMatch(html('Use \\\\[4pt] between rows, then \\] ends nothing.'), /katex/);
});

test('prices stay literal while formulas beside them are typeset', () => {
  const html = (text: string) => renderToStaticMarkup(createElement(MarkdownView, { text, math }));
  const prices = html('It costs $5 and the tax is $2.');
  assert.doesNotMatch(prices, /katex/);
  assert.match(prices, /It costs \$5 and the tax is \$2\./);
  const mixed = html('Between $5 and $10 per month, where $x$ is the count and $2x$ the total.');
  assert.equal((mixed.match(/class="katex"/g) || []).length, 2);
  assert.match(mixed, /Between \$5 and \$10 per month/);
});

test('paper links are scoped, including bare and inline code references, with no nested links or buttons', () => {
  const result = render('[here](file:///Users/chen/thesis-tasks/p-123/main.tex#L3-L7) main.tex:2 and `intro.tex:5-6`. [web main.tex:5](https://example.com) [outside](file:///etc/private.tex:1)\n\n```\nmain.tex:999\n```');
  assert.equal(result.match(/class="file-reference"/g)?.length, 3);
  assert.match(result, /Show in document · main.tex:3-7/);
  assert.match(result, /Show in document · intro.tex:5-6/);
  assert.doesNotMatch(result, /file:\/\/|private.tex|Show in document · main.tex:999/);
  assert.match(result, /<a href="https:\/\/example.com".*?>web main.tex:5<\/a>/);
  assert.match(render('intro.tex:42–45'), /Show in document · intro.tex:42-45/);
  assert.match(render('[here](file://./sections/main.tex:5)'), /Show in document · sections\/main.tex:5/);
});

test('bare Windows paths preserve separators consumed by Markdown escapes', () => {
  const roots = ['C:\\paper'];
  const files = ['chapters/_main.tex', 'chapters_main.tex'];
  const drive = 'C:\\paper\\chapters\\_main.tex:7';
  const text = ['\\_plain\\_', drive, '`' + drive + '`', 'file:///C:/paper/chapters/_main.tex:7',
    'chapters_main.tex:7', 'chapters\\_main.tex:7', '.\\chapters\\_main.tex:7', '[chapter](' + drive + ')',
    '[relative](chapters\\_main.tex:7)', '..\\chapters\\_main.tex:7', '\\*plain\\*'].join(' ');
  const html = renderToStaticMarkup(createElement(PaperNavigation.Provider, { value: { roots, jump() {} } },
    createElement(PaperReferencePlugin.Provider, { value: () => remarkPaperReferences(files, roots, true) },
      createElement(MarkdownView, { text, math }))));
  assert.deepEqual([...html.matchAll(/title="Show in document · ([^"]+)"/g)].map(match => match[1]),
    [...Array(3).fill('chapters/_main.tex:7'), 'chapters_main.tex:7', ...Array(4).fill('chapters/_main.tex:7')]);
  assert.match(html, /class="reference-copy-only"[^>]*>\.\.\\chapters\\_main.tex:7<\/button>/);
  assert.ok(html.includes('_plain_ ') && html.includes(' *plain*') && html.includes('>' + drive + '</button>'));
  for (const punctuation of ['-', '*', '[', ']', '~', '+', '.']) {
    const value = drive.replace('_', punctuation);
    const result = renderToStaticMarkup(createElement(PaperNavigation.Provider, { value: { roots, jump() {} } },
      createElement(MarkdownView, { text: value })));
    assert.ok(result.includes('Show in document · chapters/' + punctuation + 'main.tex:7'), value);
  }
});

test('Windows separators survive every location suffix, CJK cues and consecutive references', () => {
  const roots = ['C:\\paper'], files = ['main.tex', 'chapters/_main.tex', 'chapters_main.tex'];
  const chapter = 'chapters\\_main.tex';
  const text = [':7', ':7-10', ':7:3', '#L7', '#L7-L10', '#L7C3'].map(suffix => chapter + suffix)
    .concat('main.tex:7和' + chapter + ':7', '见' + chapter + ':7', 'Note:\\_main.tex:7').join('\n\n');
  const html = renderToStaticMarkup(createElement(PaperNavigation.Provider, { value: { roots, jump() {} } },
    createElement(PaperReferencePlugin.Provider, { value: () => remarkPaperReferences(files, roots, true) },
      createElement(MarkdownView, { text, math }))));
  const locations = ['chapters/_main.tex:7', 'chapters/_main.tex:7-10', 'chapters/_main.tex:7:3'];
  assert.deepEqual([...html.matchAll(/title="Show in document · ([^"]+)"/g)].map(match => match[1]),
    [...locations, ...locations, 'main.tex:7', 'chapters/_main.tex:7', 'chapters/_main.tex:7']);
  assert.ok(html.includes('<p>Note:_main.tex:7</p>'));
});

test('Windows definition and angle destinations recover the entire path before resolving its casing', () => {
  const roots = ['C:\\paper'], files = ['chapters/_main.tex', 'chapters_main.tex', 'Part.tex', 'my dir/_main.tex'];
  const text = ['[chapter][c]', '[c]: chapters\\_main.tex:7', '[part][p]', '[p]: part.tex:7',
    '[chapter](<C:\\paper\\my dir\\_main.tex:7>)', '[spaced][s]', '[s]: <my dir\\_MAIN.tex:7> "title"',
    '[part](part.tex:7 "chapters\\_main.tex:7")', '[chapter](chapters\\_main.tex)', '[chapter][ch]', '[ch]: chapters\\_main.tex',
    '[chapter](<my dir\\_MAIN.tex>)', '[part](part.tex)', '[part][pt]', '[pt]: part.tex'].join('\n\n');
  const html = renderToStaticMarkup(createElement(PaperNavigation.Provider, { value: { roots, jump() {} } },
    createElement(PaperReferencePlugin.Provider, { value: () => remarkPaperReferences(files, roots, true) },
      createElement(MarkdownView, { text, math }))));
  assert.deepEqual([...html.matchAll(/title="Show in document · ([^"]+)"/g)].map(match => match[1]),
    ['chapters/_main.tex:7', 'Part.tex:7', 'my dir/_main.tex:7', 'my dir/_main.tex:7', 'Part.tex:7',
      'chapters/_main.tex', 'chapters/_main.tex', 'my dir/_main.tex', 'Part.tex', 'Part.tex']);
});

test('Windows destinations retain separators alongside CommonMark character references', () => {
  const roots = ['C:\\paper'], files = ['D&E/_main.tex', 'D&E_main.tex'];
  const text = ['[plain](D&E\\_main.tex)', '[named](D&amp;E\\_main.tex)', '[decimal](<D&#38;E\\_main.tex:7>)',
    '[hex][h]', '[h]: D&#x26;E\\_main.tex "title"', '[angle][a]', '[a]: <D&amp;E\\_main.tex:7>',
    'C:\\paper\\D&amp;E\\_main.tex:7'].join('\n\n');
  const html = renderToStaticMarkup(createElement(PaperNavigation.Provider, { value: { roots, jump() {} } },
    createElement(PaperReferencePlugin.Provider, { value: () => remarkPaperReferences(files, roots, true) },
      createElement(MarkdownView, { text }))));
  assert.deepEqual([...html.matchAll(/title="Show in document · ([^"]+)"/g)].map(match => match[1]),
    ['D&amp;E/_main.tex', 'D&amp;E/_main.tex', 'D&amp;E/_main.tex:7', 'D&amp;E/_main.tex', 'D&amp;E/_main.tex:7', 'D&amp;E/_main.tex:7']);
});

test('quoted definitions, file URLs and mixed drives preserve Windows directories', () => {
  const roots = ['C:\\paper'], files = ['D&E/_main.tex', 'D&E_main.tex', 'chapters/_main.tex', 'chapters_main.tex'];
  const text = ['> [x][a]\n>\n> [a]:\n>   <D&#38;E\\_main.tex:7>', '[x](file:///C:\\paper\\D&amp;E\\_main.tex:7)',
    'C:/paper/chapters\\_main.tex:7', '[x](C:/paper/chapters\\_main.tex)', 'C:/paper/chapters\\_main.tex'].join('\n\n');
  const html = renderToStaticMarkup(createElement(PaperNavigation.Provider, { value: { roots, jump() {} } },
    createElement(PaperReferencePlugin.Provider, { value: () => remarkPaperReferences(files, roots, true) },
      createElement(MarkdownView, { text }))));
  assert.deepEqual([...html.matchAll(/title="Show in document · ([^"]+)"/g)].map(match => match[1]),
    ['D&amp;E/_main.tex:7', 'D&amp;E/_main.tex:7', 'chapters/_main.tex:7', 'chapters/_main.tex']);
  assert.ok(html.includes('<p>C:/paper/chapters\\_main.tex</p>'));
});

test('Windows location escapes, relative URLs and quoted destinations preserve directories', () => {
  const roots = ['C:\\paper'], files = ['chapters/_main.tex', 'chapters_main.tex', 'D&E/_main.tex', 'D&E_main.tex'];
  const text = windowsReferences.map(item => item.text).join('\n\n');
  const html = renderToStaticMarkup(createElement(PaperNavigation.Provider, { value: { roots, jump() {} } },
    createElement(PaperReferencePlugin.Provider, { value: () => remarkPaperReferences(files, roots, true) },
      createElement(MarkdownView, { text, math }))));
  assert.deepEqual([...html.matchAll(/title="Show in document · ([^"]+)"/g)].map(match => match[1]),
    windowsReferences.map(({ file, location = ':7' }) => file.replace('&', '&amp;') + location));
  assert.match(html, /class="reference-copy-only"[^>]*>file:\/\/\/tmp\/chapters_main\.tex#L7<\/button>/);
  assert.match(html, /class="file-reference"[^>]*>Figure<\/button>/);
  assert.match(render('chapters\\_main.tex\\#L7'), /Show in document · chapters_main.tex:7/);
  assert.match(render('> [x](\n>   <D&#38;E\\_main.tex:7>)'), /Show in document · D&amp;E_main.tex:7/);
  assert.doesNotMatch(render('[![x](main.tex:7)](https://example.org)'), /file-reference/);
  assert.doesNotMatch(render('[![x][a]](https://example.org)\n\n[a]: main.tex:7'), /file-reference/);
});

test('ordinary Markdown escapes after a word ending in a colon stay escaped', () => {
  for (const prefix of ['Note:', '1e:', '_e:']) assert.equal(render(prefix + '\\_main.tex:7'), '<p>' + prefix + '_main.tex:7</p>');
});

test('indexed Windows spelling applies to bare, code, link and file URL targets only on Windows', () => {
  const files = ['章节/Intro.tex', 'My Paper.tex', 'Part.tex'];
  for (const root of ['C:\\paper', '/paper']) {
    const windows = root !== '/paper', roots = [root];
    const text = ['part.tex:7', '`章节/intro.tex:7`', '[intro](章节/intro.tex:7)', '`my paper.tex:7`',
      'file://' + (windows ? '/C:' : '') + '/paper/章节/intro.tex:7', '[spaced](my%20paper.tex:7)'].join(' ');
    const html = renderToStaticMarkup(createElement(PaperNavigation.Provider, { value: { roots, jump() {} } },
      createElement(PaperReferencePlugin.Provider, { value: () => remarkPaperReferences(files, roots, true) },
        createElement(MarkdownView, { text, math }))));
    assert.deepEqual([...html.matchAll(/title="Show in document · ([^"]+)"/g)].map(match => match[1]), windows
      ? ['Part.tex:7', '章节/Intro.tex:7', '章节/Intro.tex:7', 'My Paper.tex:7', '章节/Intro.tex:7', 'My Paper.tex:7']
      : ['part.tex:7', '章节/intro.tex:7', '章节/intro.tex:7', '章节/intro.tex:7', 'my paper.tex:7']);
  }
});

test('column-qualified references keep the column in the action and copy labels', () => {
  for (const text of ['main.tex:7:3', '`main.tex:7:3`', '[main](main.tex:7:3)']) {
    const html = render(text);
    assert.match(html, /title="Show in document · main\.tex:7:3"/);
    assert.match(html, /title="Copy path: main\.tex:7:3"/);
  }
  assert.doesNotMatch(render('[bad](javascript:7:3)'), /reference-actions|href=/);
});

test('paired tildes in external paths stay literal beside double-tilde deletion', () => {
  const html = render('/tmp/other~main.tex:7 and /tmp/other~main.tex:7 ~~old~~');
  assert.equal(html.match(/class="reference-copy-only"[^>]*>\/tmp\/other~main\.tex:7<\/button>/g)?.length, 2);
  assert.doesNotMatch(html, /class="file-reference"/);
  assert.match(html, /<del>old<\/del>/);
});

test('root filenames with scheme punctuation keep line actions while URL schemes do not', () => {
  for (const path of ['other+main.tex:7', 'other-main.tex:7', 'other.main.tex:7']) {
    for (const text of [path, '`' + path + '`', '[here](' + path + ')']) {
      assert.ok(render(text).includes('title="Show in document · ' + path + '"'), text);
    }
  }
  for (const url of ['http:7', 'https:7', 'mailto:7', 'javascript:7', 'data:7', 'ftp:7', 'tel:7', 'blob:7',
    'about:7', 'other+main.tex://host/main.tex:7', 'x://host/main.tex:7']) {
    assert.doesNotMatch(render('[here](' + url + ')'), /reference-actions/, url);
  }
});

test('Chinese prose stops at ASCII filenames and bare percent signs stay literal', () => {
  const result = render('见main.tex:42。已修改main.tex:42的内容 50%.tex:1 a%20b.tex:2 [link](a%20b.tex:3)');
  assert.equal(result.match(/title="Show in document · main.tex:42"/g)?.length, 2);
  assert.match(result, /见<span/);
  assert.match(render('ここmain.tex:4です'), /Show in document · main.tex:4/);
  assert.match(render('수정main.tex:5확인'), /Show in document · main.tex:5/);
  const joined = render('main.tex:3和refs.bib:4');
  assert.match(joined, /Show in document · main.tex:3/);
  assert.match(joined, /Show in document · refs.bib:4/);
  assert.match(result, /<\/span>的内容/);
  for (const label of ['50%.tex:1', 'a%20b.tex:2', 'a b.tex:3']) assert.ok(result.includes('Show in document · ' + label), result);
  const summary = renderToStaticMarkup(createElement(PaperNavigation.Provider, { value: { roots: [], jump() {} } },
    createElement(FileReference, { path: 'a%20b.tex:8', summary: true, children: 'Changes' })));
  assert.match(summary, /Show in document · a%20b.tex:8/);
});

test('outside paths and previews without a navigation provider offer only copy', () => {
  for (const html of [render('[other](file:///etc/private.tex:2)'), renderToStaticMarkup(createElement(Markdown, { text: '[preview](a.tex:4)' }))]) {
    assert.match(html, /class="reference-copy-only"/);
    assert.match(html, /role="status"/);
    assert.doesNotMatch(html, /Show in document|Open source|private.tex|href=/);
  }
});
