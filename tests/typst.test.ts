import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { typstProblems } from '../src/server/build-problems.ts';
import { openFolder, prepareRepository } from '../src/server/imports.ts';
import { documentFormat, formatInstructions } from '../src/server/paper-format.ts';
import { repositoryFiles } from '../src/server/repository-files.ts';
import { loadSkills, parseSkill } from '../src/server/skills.ts';
import { decide } from '../src/server/writer/policy.ts';

function folder(t: test.TestContext, files: Record<string, string>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-typst-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  return root;
}
const PAPER = { 'main.typ': '#import "template.typ": paper\n#show: paper\n= Introduction\nText.\n#include "sections/method.typ"\n', 'template.typ': '#let paper(body) = body\n', 'sections/method.typ': '= Method\nMore text.\n' };

test('a folder with a Typst paper opens with its root document and no TeX engine', async t => {
  const root = folder(t, PAPER), projects = new Map<string, { id: string; name: string; path: string; createdAt: number }>();
  const register = async (dir: string, name: string) => { const project = { id: '1', name, path: dir, createdAt: 0 }; projects.set(dir, project); return project; };
  const opened = await openFolder({ path: root }, dir => projects.get(dir), register);
  assert.ok('project' in opened);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, '.git/papilot/settings.json'), 'utf8')), { main: 'main.typ', source_dir: '' });
  assert.equal(documentFormat(root), 'typst');
  assert.match(formatInstructions(root), /written in Typst, not LaTeX; its root document is main\.typ/);
  // The file browser offers Typst files no other file includes as documents.
  const roots = (await repositoryFiles(root, 'main.typ')).filter(file => file.root).map(file => file.path);
  assert.deepEqual(roots, ['main.typ']);
});

test('a LaTeX paper gets no format note', async t => {
  const root = folder(t, { 'main.tex': '\\documentclass{article}\n\\begin{document}\nHi\n\\end{document}\n' });
  await prepareRepository(root);
  assert.equal(documentFormat(root), 'latex');
  assert.equal(formatInstructions(root), '');
});

test('Typst diagnostics become problems at their source lines', () => {
  const root = path.join(os.tmpdir(), 'snapshot'), cwd = path.join(root, 'paper');
  assert.deepEqual(typstProblems([
    'sections/method.typ:4:12: error: unknown variable: alpha',
    'main.typ:1:16: warning: unknown font family: nosuchfont',
    '/elsewhere/lib.typ:3:1: error: outside the paper',
    'error: failed to write PDF file',
  ], { cwd, root, sourceDir: '' }), [
    { kind: 'error', severity: 'error', message: 'unknown variable: alpha', file: 'paper/sections/method.typ', line: 4, source: path.join(cwd, 'sections/method.typ') },
    { kind: 'other', severity: 'warning', message: 'unknown font family: nosuchfont', file: 'paper/main.typ', line: 1, source: path.join(cwd, 'main.typ') },
    { kind: 'error', severity: 'error', message: 'outside the paper' },
  ]);
});

test('Papilot Writer edits Typst and Markdown as the paper itself', () => {
  assert.equal(decide('paper', 'edit', 'sections/method.typ').tier, 'safe');
  assert.equal(decide('paper', 'edit', 'paper.md').tier, 'safe');
  assert.equal(decide('paper', 'edit', 'data/results.csv').tier, 'ask');
});

test('skills limited to some formats are offered only for papers in them', t => {
  const skill = parseSkill('---\nname: Fix LaTeX warnings\nformats: latex\n---\nFix them.\n', 'latex-warnings', 'builtin');
  assert.deepEqual(skill?.formats, ['latex']);
  assert.equal(parseSkill('---\nname: Any\n---\nDo it.\n', 'any', 'builtin')?.formats, undefined);
  const builtin = loadSkills(folder(t, {})).find(item => item.id === 'latex-warnings');
  assert.deepEqual(builtin?.formats, ['latex']);
});
