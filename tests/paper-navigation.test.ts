import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Root } from 'mdast';
import { completionEdit, completionEnd, composerTrigger, paperObjects, rankMentions } from '../src/web/composer-mentions.tsx';
import { needsPaperFiles, paperReference, referenceCandidates, remarkPaperReferences } from '../src/web/paper-reference.tsx';
import { referenceFiles, sourceCompletions } from '../src/server/manuscript-completions.ts';
import { windowsReferences } from './fixtures/windows-references.ts';

test('workspace links convert one-based ranges to source coordinates, including Windows drives', () => {
  const roots = ['/Users/me/paper', '/tmp/task', 'C:\\Users\\me\\paper'];
  for (const raw of [
    'file:///Users/me/paper/intro.tex:42-50', 'file:///tmp/task/intro.tex#L42-L50',
    'file:///c:/Users/me/paper/intro.tex:42–50', 'C:\\Users\\me\\paper\\intro.tex:42-50',
    './intro.tex#L42-50', 'file://./intro.tex:42-50', '/tmp/task/intro.tex:42-50',
  ]) assert.deepEqual(paperReference(raw, roots), { file: 'intro.tex', lines: [41, 50] });
  assert.deepEqual(paperReference('file://localhost/tmp/task/my%20file.tex#L7', roots), { file: 'my file.tex', lines: [6, 7] });
  for (const raw of ['//host/share.tex', 'file://evil/intro.tex', 'file:///tmp/task2/x.tex', 'file:///C:/temp/x.tex',
    '/etc/passwd', 'a/%2e%2e/x', '..\\file', 'a%00.tex', 'a.tex:0', 'a.tex:9-3', 'javascript:alert(1)', '.git/config']) {
    assert.equal(paperReference(raw, roots), null, raw);
  }
});

test('composer triggers are caret-relative and exclude math, email, links and paths', () => {
  for (const before of ['', 'abc ', 'abc\n', ...'(…，。；：！？（）【】「」']) {
    for (const prefix of ['@', '/']) {
      const text = before + prefix + 'method tail';
      assert.deepEqual(composerTrigger(text, before.length + 4), { paper: prefix === '@', query: 'met', start: before.length, end: before.length + 4 });
    }
  }
  for (const text of ['a@b', 'a/b', 'https://example', '$sum', '$@fig', 'abc/def', '/a/b']) assert.equal(composerTrigger(text, text.length), null);
  assert.equal(composerTrigger('请修改，@fig:ab', 11)?.query, 'fig:ab');
  assert.equal(composerTrigger('@sections/intro.tex', 19)?.query, 'sections/intro.tex');
});

test('Escape and Tab dismiss only the active trigger until the draft changes', () => {
  const text = 'first @fi then @fi';
  const first = composerTrigger(text, 'first @fi'.length)!;
  const second = composerTrigger(text, text.length)!;
  const { start, insert } = completionEdit(text, second, 'fig:ablation');
  for (const value of [text, text.slice(0, start) + insert]) {
    const dismissed = { value, start };
    assert.equal(composerTrigger(value, value.trimEnd().length, dismissed), null);
    assert.deepEqual(composerTrigger(value, first.end, dismissed), first);
    assert.equal(composerTrigger(text + 'g', text.length + 1, dismissed)?.query, 'fig');
  }
  const skills = 'first /pr then /pr';
  const dismissed = { value: skills, start: skills.lastIndexOf('/') };
  assert.equal(composerTrigger(skills, skills.length, dismissed), null);
  assert.equal(composerTrigger(skills, 'first /pr'.length, dismissed)?.query, 'pr');
});

test('paper completion scan respects the manuscript root and ranks labels, citations, headings and files', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-objects-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  fs.mkdirSync(path.join(root, 'paper'));
  const write = (name: string, text: string) => fs.writeFileSync(path.join(root, 'paper', name), text);
  write('main.tex', '\\documentclass{article}\n\\begin{document}\n\\input{intro}\n\\end{document}');
  write('intro.tex', '\\section{Methods}\n\\label{sec:methods}\n\\label{fig:ablation}\\label{eq:test}\\label{tab:cost}');
  write('table.pdf', '');
  write('refs.bib', '@article{vaswani2017, title={Attention}, author={Vaswani, A.}, year={2017}}');
  write('notes.md', '# Overview\n\n## Results\n');
  write('sample.typ', '= Analysis <sec:analysis>\n// <fig:ignored>\nAn example <fig:typst>');
  if (process.platform !== 'win32') fs.symlinkSync(path.join(root, 'paper', 'notes.md'), path.join(root, 'paper', 'link.md'));
  const scan = (document: string) => sourceCompletions(root, { document: 'paper/' + document, mentions: true });
  const context = await scan('main.tex');
  assert.equal(context.headings?.[0].title, 'Methods');
  assert.equal(context.headings?.[0].file, 'paper/intro.tex');
  assert.ok(context.files?.includes('paper/table.pdf'));
  assert.ok(!context.files?.includes('paper/link.md'));
  const objects = paperObjects(context);
  for (const key of ['fig:ablation', 'eq:test', 'tab:cost', 'sec:methods', 'fig:typst']) assert.ok(objects.some(item => item.token === key));
  assert.ok(!objects.some(item => item.token === 'fig:ignored'));
  assert.equal(rankMentions(objects, 'fga')[0].token, 'fig:ablation');
  assert.equal(rankMentions(objects, 'attention')[0].token, 'cite:vaswani2017');
  assert.match(rankMentions(objects, 'vaswani')[0].detail, /Vaswani/);
  assert.equal((await scan('notes.md')).headings?.[1].line, 3);
  assert.equal((await scan('sample.typ')).headings?.[0].title, 'Analysis');
});

test('completion consumes only the remainder of a matching token after the caret', () => {
  for (const [example, candidate, tail] of [
    ['请修改，@fig|然后提交', 'fig:ablation', '然后提交'],
    ['@|Fix the intro', 'fig:ablation', 'Fix the intro'],
    ['/pro|然后提交', 'proofread', '然后提交'],
    ['/p|revise the intro', 'proofread', 'revise the intro'],
    ['@f|improve the intro', 'fig:ablation', 'improve the intro'],
    ['@s|end this', 'sections/method.tex', 'end this'],
    ['@fi|g:ablation', 'fig:ablation', ''],
    ['@fi|g:ablation。', 'fig:ablation', '。'],
    ['/pro|ofread next', 'proofread', ' next'],
    ['@abl|ation', 'fig:ablation', 'ation'],
  ]) {
    const text = example.replace('|', ''), trigger = composerTrigger(text, example.indexOf('|'))!;
    assert.equal(text.slice(completionEnd(text, trigger, candidate)), tail, example);
  }
});

test('completion edits preserve prose and punctuation on both sides of the caret', () => {
  for (const [draft, candidate, expected] of [
    ['/p|roof this', 'proofread', 'roof this'],
    ['@s|ection 3', 'sections/method.tex', '@sections/method.tex ection 3'],
    ['@foo:|方法介绍', 'foo:方法分析', '@foo:方法分析 方法介绍'],
    ['@f|ig:ablation.', 'fig:ablation', '@fig:ablation.'],
    ['@fi|g:ablation', 'fig:ablation', '@fig:ablation'],
    ['@fi|g:ablation。', 'fig:ablation', '@fig:ablation。'],
    ['@fi|g:ablationX', 'fig:ablation', '@fig:ablation g:ablationX'],
    ['/p|revise the intro', 'proofread', 'revise the intro'],
    ['@f|improve the intro', 'fig:ablation', '@fig:ablation improve the intro'],
    ['请修改，@fig|然后提交', 'fig:ablation', '请修改，@fig:ablation 然后提交'],
  ]) {
    const text = draft.replace('|', ''), trigger = composerTrigger(text, draft.indexOf('|'))!;
    const { start, end, insert } = completionEdit(text, trigger, candidate);
    assert.equal(text.slice(0, start) + insert + text.slice(end), expected, draft);
  }
});

function linkedPaths(value: string, type: 'text' | 'inlineCode' = 'text', files: string[] = [], roots: string[] = [], coverage?: Parameters<typeof remarkPaperReferences>[2]) {
  const root: Root = { type: 'root', children: [{ type, value }] };
  remarkPaperReferences(files, roots, coverage)(root);
  return root.children.flatMap(node => node.type === 'link' ? [node.url] : []);
}

test('chat recognizes line references to scripts, data and bibliography styles offered by @', () => {
  for (const file of ['plot.R', 'data.tsv', 'build.lua', 'style.bst']) {
    const location = file + ':7';
    assert.deepEqual(linkedPaths('See ' + location), [location]);
    assert.deepEqual(linkedPaths(location, 'inlineCode'), [location]);
  }
});

test('complete code spans allow known paths with spaces and keep arbitrary snippets inert', () => {
  const files = ['my paper.tex', 'my dir/my paper.tex', 'paper.tex'];
  for (const file of files.slice(0, 2)) {
    const value = file + ':7';
    assert.ok(needsPaperFiles('`' + value + '`'));
    assert.deepEqual(linkedPaths(value, 'inlineCode', files), [encodeURI(value)]);
  }
  const outside = linkedPaths('/tmp/my paper.tex:7', 'inlineCode', files);
  assert.deepEqual(outside, [encodeURI('/tmp/my paper.tex:7')]);
  assert.equal(paperReference(outside[0], []), null);
  for (const text of ['see my paper.tex:7', 'cat paper.tex:7', 'my paper.tex:7 later', '../my paper.tex:7']) {
    assert.deepEqual(linkedPaths(text, 'inlineCode', files), []);
  }
});

test('workspace lookup recognizes CJK paths inside Markdown delimiters', () => {
  const label = '附录章节/intro.tex:2';
  for (const mark of ['', '**', '*', '_', '__', '`', '~~', '~']) {
    const text = mark + label + mark;
    assert.ok(needsPaperFiles(text), text);
  }
  assert.ok(needsPaperFiles('[' + label + ']'));
  assert.ok(needsPaperFiles('>' + label));
  assert.ok(needsPaperFiles('**附录章节/intro_file.tex#L2-L4**'));
  for (const text of ['**intro.tex:2**', '附录章节', '附录章节/intro.tex', '附录章节/no.ext:2']) {
    assert.equal(needsPaperFiles(text), false, text);
  }
});

test('bare CJK references keep filenames and directories, including after prose', () => {
  const files = ['A.tex', '录A.tex', '附录A.tex', '引言.tex', '章节/引言.tex', 'main.tex'];
  for (const [text, file, line] of [
    ['附录A.tex:2', '附录A.tex', 2],
    ['See 附录A.tex:2', '附录A.tex', 2],
    ['（附录A.tex:2）', '附录A.tex', 2],
    ['章节/引言.tex:2', '章节/引言.tex', 2],
    ['见附录A.tex:2', '附录A.tex', 2],
    ['詳見章節/引言.tex:2', '章節/引言.tex', 2],
    ['见main.tex:42。', 'main.tex', 42],
  ] as const) {
    for (const context of [[], files]) {
      const links = linkedPaths(text, 'text', context);
      assert.deepEqual(links.map(decodeURI), [file + ':' + line], text);
      assert.deepEqual(paperReference(links[0], []), { file, lines: [line - 1, line] }, text);
    }
  }
  assert.deepEqual(linkedPaths('已更新附录A.tex:2的内容', 'text', files), [encodeURI('附录A.tex:2')]);
  assert.deepEqual(linkedPaths('请阅读章节\\引言.tex#L2', 'text', files), [encodeURI('章节\\引言.tex#L2')]);
  assert.deepEqual(linkedPaths('见附录A.tex:2', 'text', [...files, '见附录A.tex']), [encodeURI('见附录A.tex:2')]);
  assert.deepEqual(linkedPaths('见附录A.tex:2', 'inlineCode', files), [encodeURI('见附录A.tex:2')]);
});

test('only a loaded workspace can confirm an ambiguous ASCII suffix after CJK prose', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-paths-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  fs.mkdirSync(path.join(root, '章节'));
  for (const file of ['A.tex', '附录A.tex', 'B.tex', 'C.tex', '章节/引言.tex']) fs.writeFileSync(path.join(root, file), '');
  const changes = ['A.tex', 'B.tex'];
  const workspace = await sourceCompletions(root, { mentions: true });
  const files = [...changes, ...workspace.files!];
  for (const loaded of [false, true]) {
    const links = (text: string) => linkedPaths(text, 'text', loaded ? files : changes, [], loaded || undefined).map(decodeURI);
    for (const text of ['附录A.tex:2', 'See 附录A.tex:2', '（附录A.tex:2）', '见附录A.tex:2', '附录A.tex:2的内容']) {
      assert.deepEqual(links(text), ['附录A.tex:2'], text);
    }
    assert.deepEqual(links('章节/引言.tex:2'), ['章节/引言.tex:2']);
    assert.deepEqual(links('已修改B.tex:2。'), [loaded ? 'B.tex:2' : '已修改B.tex:2']);
    assert.deepEqual(links('已修改C.tex:2。'), [loaded ? 'C.tex:2' : '已修改C.tex:2']);
    assert.deepEqual(links('附录D.tex:2'), ['附录D.tex:2']);
  }
  assert.deepEqual(linkedPaths('请阅读附录A.tex:2', 'text', files).map(decodeURI), ['附录A.tex:2']);
});

test('worktree references preserve CJK collisions in complete and truncated mention listings', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-collisions-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  execFileSync('git', ['init', '-q', root]);
  fs.mkdirSync(path.join(root, '章节'));
  const short = ['A.tex', 'C.ltx', '前言.tex', 'main.tex', 'intro.tex'];
  const long = ['附录A.tex', '章节/引言.tex', '附录C.ltx', '英文前言.tex', '附录main.tex', '章节/intro.tex'];
  for (const file of [...short, ...long]) fs.writeFileSync(path.join(root, file), '');

  execFileSync('git', ['-C', root, 'add', '-f', '.']);
  const small = await sourceCompletions(root, { mentions: true });
  assert.equal(small.filesTruncated, false);
  assert.ok(small.files!.includes('C.ltx') && small.files!.includes('附录C.ltx'));
  const links = (text: string, listing: typeof small) =>
    linkedPaths(text, 'text', ['C.ltx', ...listing.files!], [], listing.filesTruncated === false).map(decodeURI);
  assert.deepEqual(links('附录C.ltx:2 · 已修改C.ltx:2', small), ['附录C.ltx:2', 'C.ltx:2']);

  // Images sort before the CJK paths but must not evict source files.
  for (let i = 0; i < 2005; i++) fs.writeFileSync(path.join(root, 'image' + i + '.png'), '');
  execFileSync('git', ['-C', root, 'add', '-f', '.']);
  const large = await sourceCompletions(root, { mentions: true });
  assert.equal(large.filesTruncated, true);
  assert.equal(large.files!.length, 2000);
  assert.deepEqual(large.files!.filter(file => !file.endsWith('.png')), small.files);
  const labels = long.map(file => file + ':2');
  const confirmed = await referenceFiles(root, long.filter(file => file.includes('/')));
  for (const listing of [small, large, { ...small, files: [...short, ...confirmed], filesTruncated: true }]) {
    assert.deepEqual(links(labels.join(' · '), listing), labels);
    assert.deepEqual(links('已修改/外部/main.tex:42。已修改/outside.tex:42。', listing), ['/外部/main.tex:42', '/outside.tex:42']);
  }
});

test('source files precede generic text and exact checks resolve omitted CJK directories', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-directory-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  fs.mkdirSync(path.join(root, '附录章节'));
  const files = ['tex', 'ltx', 'bib', 'md', 'mdx', 'rmd', 'qmd'].map(ext => '附录章节/intro.' + ext);
  for (const file of files) fs.writeFileSync(path.join(root, file), 'intro');
  for (let i = 0; i < 2001; i++) fs.writeFileSync(path.join(root, i + '.txt'), '');
  const listing = await sourceCompletions(root, { mentions: true });
  assert.equal(listing.filesTruncated, true);
  assert.equal(listing.files?.length, 2000);
  for (const file of files) assert.ok(listing.files?.includes(file));
  const found = await referenceFiles(root, ['附录章节/intro.tex', '已修改了/外部/main.tex', '请查看/outside.tex']);
  assert.deepEqual(found, ['附录章节/intro.tex']);
  assert.deepEqual(linkedPaths('附录章节/intro.tex:2', 'text', ['intro.tex'], [], false), ['/intro.tex:2']);
  for (const paths of [listing.files!, found]) {
    const links = linkedPaths('附录章节/intro.tex:2。已修改了/外部/main.tex:42。请查看/outside.tex:42', 'text', paths, [], false);
    assert.deepEqual(links.map(decodeURI), ['附录章节/intro.tex:2', '/外部/main.tex:42', '/outside.tex:42']);
    assert.deepEqual(links.map(link => paperReference(link, [])), [{ file: found[0], lines: [1, 2] }, null, null]);
  }
});

test('complete and truncated listings separate CJK prose from non-ASCII and punctuated filenames', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-suffix-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  execFileSync('git', ['init', '-q', root]);
  const names = ['_main.tex', 'école.tex', '-draft.tex', '.notes.tex', '2nd.tex', '附录A.tex', '引言.tex'];
  for (const name of [...names, 'A.tex', '言.tex']) fs.writeFileSync(path.join(root, name), '');
  const text = '请阅读_main.tex:2。请查阅école.tex:2。' + names.slice(2).map(name => '请查阅' + name + ':2。').join('');
  for (const truncated of [false, true]) {
    if (truncated) for (let i = 0; i < 2001; i++) fs.writeFileSync(path.join(root, i + '.tex'), '');
    execFileSync('git', ['-C', root, 'add', '-f', '.']);
    const listing = await sourceCompletions(root, { mentions: true });
    assert.equal(listing.filesTruncated, truncated);
    // PaperFiles indexes CJK names and designators, not every ordinary filename.
    const files = listing.files!.filter(name => /^[\p{Script=Han}]|^[A-Z]\./u.test(name));
    if (truncated) {
      const candidates = referenceCandidates([{ text }], files, [root]);
      assert.ok(!candidates.includes('.tex'));
      files.push(...await referenceFiles(root, candidates));
    }
    assert.deepEqual(linkedPaths(text, 'text', files, [root], truncated ? 'confirmed' : true).map(decodeURI),
      names.map(name => name + ':2'));
  }
});

test('truncated listings confirm CJK and mixed-script paths after prose and absolute code spans with spaces', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-omitted-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  execFileSync('git', ['init', '-q', root]);
  for (let i = 0; i < 2001; i++) fs.writeFileSync(path.join(root, i + '.tex'), '');
  const file = '附录章节/intro.tex';
  const mixed = ['附录A/intro.tex', '附录1/intro.tex', '附录A.tex', '引言.tex'];
  const long = '文'.repeat(61) + '章节/intro.tex';
  for (const name of [file, '章节/intro.tex', 'intro.tex', 'my paper.tex', ...mixed, long, '录A.tex', '言.tex', 'A.tex', 'main.tex']) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), '');
  }
  const { files, filesTruncated } = await sourceCompletions(root, { mentions: true, document: '0.tex' });
  assert.equal(filesTruncated, true);
  assert.equal(files?.length, 2000);
  assert.ok(files?.every(name => /^\d+\.tex$/.test(name)));
  const roots = [root, 'C:\\worktree'];
  const candidates = (text: string) => referenceCandidates([{ text }], files!, roots);
  for (const [text, names, expected] of [
    ['请阅读A.tex:2。', ['A.tex'], 'A.tex:2'],
    ['请查阅main.tex:7。', ['main.tex'], 'main.tex:7'],
    ['请阅读附录A.tex:2。', ['附录A.tex', '录A.tex', 'A.tex'], '附录A.tex:2'],
  ] as const) {
    const paths = candidates(text);
    assert.deepEqual(paths.slice(-names.length), names);
    const found = await referenceFiles(root, paths);
    assert.deepEqual(found, names);
    assert.deepEqual(linkedPaths(text, 'text', found, roots, 'confirmed').map(decodeURI), [expected]);
  }
  for (const prose of ['请阅读', '敬邀各位查阅', '文'.repeat(4000)]) {
    const text = prose + file + ':2。';
    const paths = candidates(text);
    assert.ok(paths.includes(file));
    assert.equal(paths.length, Math.min(85, prose.length + 4));
    assert.ok(paths.every(name => name.indexOf('/') > 0 && Buffer.byteLength(name.split('/')[0]) <= 255));
    const found = await referenceFiles(root, paths);
    assert.deepEqual(found.sort(), [file, '章节/intro.tex'].sort());
    assert.deepEqual(linkedPaths(text, 'text', found, roots, 'confirmed').map(decodeURI), [file + ':2']);
  }
  for (const target of [...mixed, long]) {
    const text = (target === long ? '请查阅' : '请阅读') + target + ':2。';
    const paths = candidates(text);
    assert.ok(paths.includes(target), target);
    const found = await referenceFiles(root, paths);
    if (target === long) {
      assert.equal(paths.length, 66);
      assert.deepEqual(found.sort(), [long, '章节/intro.tex'].sort());
    }
    assert.deepEqual(linkedPaths(text, 'text', found, roots, 'confirmed').map(decodeURI), [target + ':2']);
  }
  const full = '请阅读' + file;
  fs.mkdirSync(path.join(root, '请阅读附录章节'));
  fs.writeFileSync(path.join(root, full), '');
  const found = await referenceFiles(root, candidates(full + ':2'));
  assert.deepEqual(linkedPaths(full + ':2', 'text', found, roots, 'confirmed').map(decodeURI), [full + ':2']);
  for (const [prose, outside] of [['已修改了', '/外部/main.tex:42'], ['请查看', '/outside.tex:42']]) {
    const text = prose + outside;
    assert.deepEqual(candidates(text), [text.slice(0, -3)]);
    const links = linkedPaths(text, 'text', ['了/外部/main.tex', '看/outside.tex'], roots, false);
    assert.deepEqual(links.map(decodeURI), [outside]);
    assert.equal(paperReference(links[0], roots), null);
  }
  for (const value of [path.join(root, 'my paper.tex') + ':7', 'c:\\worktree\\my paper.tex:7']) {
    const paths = candidates('`' + value + '`');
    assert.deepEqual(paths, ['my paper.tex']);
    const links = linkedPaths(value, 'inlineCode', await referenceFiles(root, paths), roots, false);
    assert.deepEqual(paperReference(links[0], roots), { file: 'my paper.tex', lines: [6, 7] });
  }
  for (const value of ['/tmp/my paper.tex:7', 'D:\\other\\my paper.tex:7']) {
    assert.deepEqual(candidates('`' + value + '`'), []);
    const links = linkedPaths(value, 'inlineCode', [], roots, false);
    assert.deepEqual(links.map(decodeURIComponent), [value]);
    assert.equal(paperReference(links[0], roots), null);
  }
});

test('candidate limits count UTF-8 bytes of the first component independently of request size', () => {
  for (const name of ['文'.repeat(85) + '/intro.tex', '𠀀'.repeat(63) + '文/intro.tex',
    '文'.repeat(83) + 'AB.tex', '文' + 'x'.repeat(248) + '.tex']) {
    const paths = referenceCandidates([{ text: '𠀀'.repeat(4000) + name + ':2。' }], [], []);
    assert.equal(paths[0], name);
    assert.ok(paths.every(path => Buffer.byteLength(path.split('/')[0]) <= 255));
  }
});

test('unspaced POSIX paths retain the leading slash for workspace scope checks', () => {
  const roots = ['/tmp/paper', '/稿件'];
  const files = ['main.tex', 'outside.tex', '章节/intro.tex', '章节/引言.tex', '附录章节/intro.tex'];
  for (const complete of [false, true]) {
    for (const [prose, path] of [
      ['已修改', '/外部/main.tex:42'], ['已修改', '/outside.tex:42'],
      ['已修改了', '/外部/main.tex:42'], ['请查看', '/outside.tex:42'],
    ]) {
      const links = linkedPaths(prose + path + '。', 'text', files, roots, complete);
      assert.deepEqual(links.map(decodeURI), [path]);
      assert.equal(paperReference(links[0], roots), null);
    }
    for (const file of ['章节/intro.tex', '章节/引言.tex', '附录章节/intro.tex']) {
      const links = linkedPaths(file + ':2', 'text', files, roots, complete);
      assert.deepEqual(paperReference(links[0], roots), { file, lines: [1, 2] });
    }
  }
  for (const path of ['/tmp/paper/main.tex:42', '/稿件/main.tex:42', '/other/file.tex:4', '/etc/hosts.txt:4',
    '/home/me/file.tex:4', '/Users/me/file.tex:4', '/var/log/file.txt:4', '/other/附录.tex:4']) {
    const links = linkedPaths('已修改' + path + '。', 'text', [], roots);
    assert.deepEqual(links.map(decodeURI), [path]);
    assert.deepEqual(paperReference(links[0], roots), path.endsWith('main.tex:42') ? { file: 'main.tex', lines: [41, 42] } : null);
  }
  assert.deepEqual(linkedPaths('章节/tmp/main.tex:2', 'text', ['章节/tmp/main.tex'], roots).map(decodeURI), ['章节/tmp/main.tex:2']);
});

test('file URL path punctuation stays scoped while local references can be adjacent', () => {
  const roots = ['/paper'];
  for (const mark of ",;!'()*@=+$~&") {
    const url = 'file:///tmp/other' + mark + 'main.tex:7';
    const links = linkedPaths('见' + url + '。', 'text', ['main.tex'], roots, true);
    assert.deepEqual(links, [url]);
    assert.equal(paperReference(links[0], roots), null);
    assert.deepEqual(linkedPaths(url + ', refs.bib:2'), [url, 'refs.bib:2']);
  }
  for (const separator of [', ', ';', ',', '; ']) {
    assert.deepEqual(linkedPaths('main.tex:7' + separator + 'refs.bib:2'), ['main.tex:7', 'refs.bib:2']);
  }
  assert.deepEqual(linkedPaths('file://remote/tmp/other,main.tex:7'), []);
});

test('file URLs keep their scope after prefixes outside ordinary reference boundaries', () => {
  for (const prefix of ['path=', 'See:', '见', '(']) {
    for (const mark of [',', ';']) {
      const url = 'file:///tmp/other' + mark + 'main.tex:7';
      const links = linkedPaths(prefix + url, 'text', ['main.tex'], ['/paper'], true);
      assert.deepEqual(links, [url], prefix + url);
      assert.equal(paperReference(links[0], ['/paper']), null);
    }
  }
  assert.deepEqual(linkedPaths('path=file://remote/tmp/other,main.tex:7'), []);
  assert.deepEqual(linkedPaths('profile:///paper/main.tex:7'), []);
});

test('apostrophes stay in external file URLs and quoted URLs end at the location', () => {
  const roots = ['/paper'];
  for (const name of ["authors'/draft", "René's"]) {
    for (const separator of [',', ';']) {
      const url = 'file:///tmp/' + name + separator + 'main.tex:7';
      for (const prefix of ['', 'path=']) {
        const links = linkedPaths(prefix + url, 'text', ['main.tex'], roots, true);
        assert.deepEqual(links, [url]);
        assert.equal(paperReference(links[0], roots), null);
      }
    }
  }
  assert.deepEqual(linkedPaths("'file:///paper/main.tex:7'"), ['file:///paper/main.tex:7']);
});

test('CJK sentence endings separate an unfinished file URL from the next reference', () => {
  const url = 'file:///paper/main.tex:7';
  for (const mark of '。！？；') {
    const external = 'file:///tmp/other' + mark + ',main.tex:7';
    assert.deepEqual(linkedPaths(external), [external]);
    const path = 'file:///tmp/资料' + mark + '备份,main.tex:7';
    const links = linkedPaths((mark === '。' ? 'path=' : '') + path, 'text', ['main.tex'], ['/paper'], true);
    assert.deepEqual(links, [path]);
    assert.equal(paperReference(links[0], ['/paper']), null);
    for (const cue of ['', '见', '请参见']) {
      assert.deepEqual(linkedPaths('file:///tmp/other' + mark + cue + url), [url]);
    }
  }
});

test('full-width filename punctuation cannot expose a local suffix in a file URL', () => {
  for (const [prefix, separator] of [['path=', ','], ['See:', ';']]) {
    const url = 'file:///D:/资料（备份）' + separator + 'main.tex:7';
    const links = linkedPaths(prefix + url + ' refs.bib:2', 'text', ['main.tex'], ['C:\\paper'], true);
    assert.deepEqual(links, [url, 'refs.bib:2']);
    assert.equal(paperReference(links[0], ['C:\\paper']), null);
  }
});

test('Windows CJK suffixes resolve the longest indexed path with its original case', () => {
  const files = ['main.tex', '附录Main.tex', '章节/Intro.tex'];
  const text = '附录main.tex:7 见附录main.tex:7。章节/intro.tex:7';
  for (const roots of [['C:\\paper'], ['\\\\server\\paper']]) {
    for (const coverage of [true, false, 'confirmed'] as const) {
      assert.deepEqual(linkedPaths(text, 'text', files, roots, coverage).map(decodeURI),
        ['附录Main.tex:7', '附录Main.tex:7', '章节/Intro.tex:7']);
    }
    assert.deepEqual(linkedPaths('附录main.tex:7', 'text', [...files, '附录main.tex'], roots, true).map(decodeURI), ['附录main.tex:7']);
  }
  assert.deepEqual(linkedPaths(text, 'text', files, ['/paper'], true).map(decodeURI),
    ['main.tex:7', 'main.tex:7', '/intro.tex:7']);
});

test('Windows references use indexed spelling only after resolving the entire scoped path', () => {
  const files = ['章节/Intro.tex', 'My Paper.tex', 'Part.tex'];
  const roots = ['C:\\paper'];
  for (const [text, name] of [['章节/intro.tex', '章节/Intro.tex'], ['part.tex', 'Part.tex']]) {
    for (const type of ['text', 'inlineCode'] as const) {
      for (const prefix of ['', 'file:///C:/paper/']) {
        const [url] = linkedPaths(prefix + text + ':7:3', type, files, roots, true);
        assert.equal(decodeURI(url), name + ':7:3');
      }
    }
    const [outside] = linkedPaths('file:///D:/paper/' + text + ':7', 'text', files, roots, true);
    assert.equal(paperReference(outside, roots), null);
  }
  assert.deepEqual(linkedPaths('my paper.tex:7', 'inlineCode', files, roots), ['My%20Paper.tex:7']);
  assert.deepEqual(linkedPaths('my paper.tex:7', 'inlineCode', files, ['/paper']), []);
  assert.deepEqual(linkedPaths('part.tex:7', 'text', files, ['/paper']), ['part.tex:7']);
});

test('truncated Windows listings check each unlisted reference form within its workspace', () => {
  const candidates = (text: string, root = 'C:\\paper') => referenceCandidates([{ text }], ['Main.tex'], [root]);
  for (const text of ['part.tex:7', '`part.tex:7`', '[part](part.tex:7)', '[part][p]\n\n[p]: part.tex:7', 'file:///C:/paper/part.tex:7',
    '[part](part.tex)', '[part][p]\n\n[p]: part.tex', '[part](<part.tex>)', '[part](part%2Etex)']) {
    assert.ok(needsPaperFiles(text, true), text);
    assert.deepEqual(candidates(text), ['part.tex'], text);
    assert.deepEqual(candidates(text, '/paper'), [], text);
  }
  assert.equal(needsPaperFiles('part.tex', true), false);
  assert.equal(needsPaperFiles('[web](https://example.org/part.tex)', true), false);
  for (const text of ['[chapter](chapters\\_main.tex)', '[chapter][c]\n\n[c]: chapters\\_main.tex']) {
    assert.deepEqual(candidates(text), ['chapters/_main.tex'], text);
  }
  assert.deepEqual(candidates('[chapter](<my dir\\_MAIN.tex>)'), ['my dir/_MAIN.tex']);
  assert.deepEqual(candidates('[chapter](D&amp;E\\_main.tex)'), ['D&E/_main.tex']);
  assert.deepEqual(candidates('[chapter][c]\n\n[c]: <D&#x26;E\\+main.tex:7>'), ['D&E/+main.tex']);
  assert.deepEqual(candidates('main.tex:7和chapters\\_main.tex#L7'), ['和chapters/_main.tex', 'chapters/_main.tex']);
  assert.deepEqual(candidates('[chapter](<C:\\paper\\my dir\\_main.tex:7>)'), ['my dir/_main.tex']);
  assert.deepEqual(candidates('[part][p]\n\n[p]: part.tex:7\n[p]: shadow.tex:7\n[unused]: unused.tex:7'), ['part.tex']);
  assert.deepEqual(candidates('main.tex:7 file:///D:/other。备份,part.tex:7 [x](../part.tex:7) [web](https://example.org/part.tex:7)'), []);
});

test('truncated Windows listings confirm the directory even when the flattened name is listed', () => {
  const roots = ['C:\\paper'];
  for (const { text, file } of windowsReferences) {
    assert.ok(needsPaperFiles(text, true), text);
    assert.deepEqual(referenceCandidates([{ text }], [file.replace('/', '')], roots), [file], text);
  }
  for (const prefix of ['prefix:chapters_main.tex#L7', 'file:///tmp/a,chapters_main.tex#L7', '> A &amp; B\n> file:///tmp/chapters_main.tex#L7']) {
    const text = prefix + ' chapters\\_main.tex\\#L7';
    assert.deepEqual(referenceCandidates([{ text }], ['chapters_main.tex'], roots), ['chapters/_main.tex'], text);
  }
  for (const text of ['![x][a]\n\n[a]: file:///D:/chapters\\_main.tex:7', '[![x][a]](https://example.org)\n\n[a]: chapters\\_main.tex:7',
    'file://remote/chapters\\_main.tex:7', 'file://../../chapters\\_main.tex:7',
    'file://./../chapters\\_main.tex:7', '> [x](\n>   <https://example.org/D&#38;E\\_main.tex:7>)',
    '> ![x](\n>   <file:///D:/D&#38;E\\_main.tex:7>)']) {
    assert.deepEqual(referenceCandidates([{ text }], [], roots), [], text);
  }
});

test('truncated Windows listings confirm decoded CJK filenames before shorter suffixes', () => {
  for (const entity of ['&amp;', '&#38;', '&#x26;']) {
    const text = '请阅读附录' + entity + 'A.tex:7';
    const paths = referenceCandidates([{ text }], ['main.tex', '&A.tex'], ['C:\\paper']);
    assert.ok(paths.includes('附录&A.tex'), JSON.stringify(paths));
    assert.ok(!paths.some(path => path.includes(entity)));
    const separated = '请阅读附录' + entity + '\\_A.tex:7';
    assert.ok(referenceCandidates([{ text: separated }], [], ['C:\\paper']).includes('附录&/_A.tex'));
  }
});

test('escaped and encoded location delimiters trigger POSIX confirmation', () => {
  for (const location of ['\\#L7', '\\:7', '&#35;L7', '&#58;7', '&#x23;L7', '&colon;7']) {
    const text = '请阅读附录\\_A.tex' + location;
    assert.ok(needsPaperFiles(text), text);
    assert.ok(referenceCandidates([{ text }], [], ['/paper']).includes('附录_A.tex'), text);
  }
});

test('truncated POSIX listings confirm Markdown-escaped filenames after CJK prose', () => {
  for (const mark of '_+&-=~.$^%') {
    const name = '附录' + mark + 'A.tex';
    const text = '请阅读附录\\' + mark + 'A.tex:7';
    const paths = referenceCandidates([{ text }], ['notes.md'], ['/paper']);
    assert.ok(paths.includes(name), JSON.stringify(paths));
    assert.ok(!paths.includes('附录/' + mark + 'A.tex'));
  }
  assert.ok(referenceCandidates([{ text: '请阅读附录\\_A.tex:7' }], [], ['C:\\paper']).includes('附录/_A.tex'));
});

test('truncated Windows listings parse table cells and deletions with literal single tildes', () => {
  const candidates = (text: string) => referenceCandidates([{ text }], ['Main.tex'], ['C:\\paper']);
  for (const text of ['|File|\n|---|\n|part.tex:7|', '~~part.tex:7~~']) {
    assert.deepEqual(candidates(text), ['part.tex'], text);
  }
  assert.deepEqual(candidates('~part.tex:7~'), ['~part.tex']);
});

test('Windows exact checks return the actual spelling of omitted files', { skip: process.platform !== 'win32' }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-case-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '章节'));
  for (const file of ['附录Main.tex', '章节/Intro.tex', 'Part.tex']) fs.writeFileSync(path.join(root, file), '');
  const found = await referenceFiles(root, ['附录main.tex', '章节/intro.tex', 'part.tex']);
  assert.deepEqual(found, ['附录Main.tex', '章节/Intro.tex', 'Part.tex']);
});

test('relative column locations select the containing line', () => {
  for (const kind of ['text', 'inlineCode'] as const) {
    const links = linkedPaths('main.tex:7:3', kind);
    assert.deepEqual(links, ['main.tex:7:3']);
    assert.deepEqual(paperReference(links[0], []), { file: 'main.tex', lines: [6, 7] });
  }
});

test('a completed file URL ends before prose or a consecutive reference', () => {
  const roots = ['/paper'];
  for (const [location, end] of [[':7', 7], [':7-9', 9], [':7:3', 7], ['#L7-L9', 9]] as const) {
    const url = 'file:///paper/main.tex' + location;
    for (const separator of ['和', '及', '与', '、', '。', ', ', ';', ' ']) {
      const text = '见' + url + separator + 'refs.bib:2。';
      const links = linkedPaths(text, 'text', ['main.tex', 'refs.bib'], roots, true);
      assert.deepEqual(links, [url, 'refs.bib:2'], text);
      assert.deepEqual(links.map(link => paperReference(link, roots)), [
        { file: 'main.tex', lines: [6, end] }, { file: 'refs.bib', lines: [1, 2] },
      ]);
    }
    assert.deepEqual(linkedPaths(url + ',file:///paper/refs.bib:2'), [url, 'file:///paper/refs.bib:2']);
  }
});

test('punctuation in a bare external path cannot redirect to a local suffix', () => {
  const roots = ['/tmp/paper'];
  for (const mark of ['+', '=', '~', '&']) {
    const path = '/tmp/other' + mark + 'main.tex:7';
    const links = linkedPaths(path, 'text', ['main.tex'], roots, true);
    assert.deepEqual(links, [path]);
    assert.equal(paperReference(links[0], roots), null);
  }
  // Unsupported punctuation must not start a fresh match inside a token.
  assert.deepEqual(linkedPaths('/tmp/other?main.tex:7 /tmp/other|main.tex:7'), []);
  assert.deepEqual(linkedPaths('See (main.tex:7) and “intro.tex:2”.'), ['main.tex:7', 'intro.tex:2']);
});

test('explicit path prefixes immediately after CJK prose keep their scope', () => {
  for (const [text, target] of [
    ['见file:///tmp/main.tex:42。', 'file:///tmp/main.tex:42'],
    ['见/tmp/main.tex:42。', '/tmp/main.tex:42'],
    ['已修改./main.tex:42的内容', './main.tex:42'],
  ]) {
    assert.deepEqual(linkedPaths(text), [target], text);
    assert.deepEqual(paperReference(target, ['/tmp']), { file: 'main.tex', lines: [41, 42] });
  }
  assert.deepEqual(linkedPaths('main.tex:3和./refs.bib:4'), ['main.tex:3', './refs.bib:4']);
  assert.deepEqual(linkedPaths('见../main.tex:42'), ['../main.tex:42']);
  assert.equal(paperReference('../main.tex:42', ['/tmp']), null);
  assert.deepEqual(linkedPaths('见file:///tmp/a%20b.tex:2'), ['file:///tmp/a%20b.tex:2']);
  assert.deepEqual(linkedPaths('见file:///tmp/main.tex:42', 'inlineCode'), []);
  assert.deepEqual(linkedPaths('见/tmp/main.tex:42', 'inlineCode'), [encodeURI('见/tmp/main.tex:42')]);
});

test('Windows paths keep their drive or relative prefix after CJK prose', () => {
  const roots = ['C:\\tmp'];
  for (const path of ['C:\\tmp\\main.tex:42', 'C:/tmp/main.tex:42', '.\\main.tex:42']) {
    const links = linkedPaths('见' + path + '。');
    assert.deepEqual(links, [encodeURI(path)]);
    assert.deepEqual(paperReference(links[0], roots), { file: 'main.tex', lines: [41, 42] });
  }
  const parent = linkedPaths('已修改..\\refs.bib:4的内容');
  assert.deepEqual(parent, [encodeURI('..\\refs.bib:4')]);
  assert.equal(paperReference(parent[0], roots), null);
  assert.deepEqual(linkedPaths('main.tex:3和.\\refs.bib:4'), ['main.tex:3', encodeURI('.\\refs.bib:4')]);
  assert.deepEqual(linkedPaths('见.\\main.tex:42', 'inlineCode'), [encodeURI('见.\\main.tex:42')]);
});

test('bare references handle unspaced CJK text without rescanning long paragraphs', () => {
  assert.deepEqual(linkedPaths('见main.tex:42。'), ['main.tex:42']);
  assert.deepEqual(linkedPaths('已修改refs.bib:2。'), ['refs.bib:2']);
  assert.deepEqual(linkedPaths('已修改README.md:2。'), ['README.md:2']);
  assert.deepEqual(linkedPaths('已修改main.tex:42的内容'), ['main.tex:42']);
  assert.deepEqual(linkedPaths('main.tex:3和refs.bib:4'), ['main.tex:3', 'refs.bib:4']);
  const prose = '文'.repeat(4000) + '.';
  const start = performance.now();
  const links = linkedPaths(prose);
  const elapsed = performance.now() - start;
  assert.deepEqual(links, []);
  assert.ok(elapsed < 5, 'Scanning 4000 Han characters took ' + elapsed + ' ms');
  const ambiguous = '文'.repeat(4000) + '附录A.tex:2';
  const files = ['A.tex', '附录A.tex'];
  assert.deepEqual(linkedPaths(ambiguous, 'text', files, [], true), [encodeURI('附录A.tex:2')]);
  assert.deepEqual(linkedPaths(ambiguous, 'text', files), [encodeURI(ambiguous)]);
});

test('bare file URLs and Markdown hrefs decode once, while literal filenames retain percent signs', () => {
  const roots = ['/tmp'];
  for (const [text, file] of [
    ['file:///tmp/my%20file.tex:2', 'my file.tex'],
    ['file://localhost/tmp/my%20file.tex:2', 'my file.tex'],
    ['file://./my%20file.tex:2', 'my file.tex'],
    ['file:///tmp/a%2520b.tex:2', 'a%20b.tex'],
    ['50%.tex:2', '50%.tex'],
    ['a%20b.tex:2', 'a%20b.tex'],
  ]) {
    const links = linkedPaths(text);
    assert.equal(links.length, 1, text);
    assert.deepEqual(paperReference(links[0], roots), { file, lines: [1, 2] }, text);
  }
  assert.deepEqual(paperReference('a%20b.tex:2', roots), { file: 'a b.tex', lines: [1, 2] });
  assert.deepEqual(linkedPaths('file://remote/tmp/main.tex:2 https://host/main.tex:2'), []);
});
