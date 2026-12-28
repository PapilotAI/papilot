import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { completionEnd, composerTrigger, paperObjects, rankMentions } from '../src/web/composer-mentions.tsx';
import { paperReference } from '../src/web/paper-reference.tsx';
import { sourceCompletions } from '../src/server/manuscript-completions.ts';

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
