import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// Mirrors live in Papilot's data folder, which is read when the modules load.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-markdown-data-'));
process.env.PAPILOT_DATA = data;
const { DocumentSync, documentAssetPath, documentOrigin, mirrorDocument } = await import('../src/server/documents.ts');
const { realPath } = await import('../src/server/real-path.ts');
const { openFolder } = await import('../src/server/imports.ts');
const { readSettings, writeSettings } = await import('../engine/src/core/config.ts');
const { Manuscripts, markdownHeadings, markdownLineRect } = await import('../src/server/manuscript.ts');
const { Changes } = await import('../src/server/changes.ts');
const { notesInstructions, readNotesInstructions, summarizeNotes } = await import('../src/notes.ts');
test.after(() => fs.rmSync(data, { recursive: true, force: true }));

function folder() {
  const root = realPath(fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-markdown-')));
  fs.writeFileSync(path.join(root, 'essay.md'), '# Essay\n\nFirst draft.\n');
  fs.writeFileSync(path.join(root, 'todo.txt'), 'not part of it\n');
  return { root, file: path.join(root, 'essay.md'), cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}
const project = (root: string) => ({ id: 'doc', name: 'essay.md', path: root, createdAt: 1 });

test('opening a Markdown file mirrors it with its own history and leaves its folder alone', async () => {
  const f = folder();
  try {
    const registered: string[] = [];
    const opened = await openFolder({ path: f.file }, () => undefined, async (root, name) => { registered.push(root); return { ...project(root), name }; });
    assert.ok('project' in opened);
    const root = opened.project.path;
    assert.deepEqual(fs.readdirSync(f.root).sort(), ['essay.md', 'todo.txt']);
    assert.equal(opened.project.name, 'essay.md');
    assert.equal(documentOrigin(root), f.file);
    assert.equal(readSettings(root).main, 'essay.md');
    assert.equal(fs.readFileSync(path.join(root, 'essay.md'), 'utf8'), '# Essay\n\nFirst draft.\n');
    assert.equal(execFileSync('git', ['-C', root, 'log', '--format=%s'], { encoding: 'utf8' }).trim(), 'Open essay.md in Papilot');
    // Opening it again finds the same mirror, and its history.
    assert.equal((await mirrorDocument(f.file)).root, root);
    assert.deepEqual(registered, [root]);
    // A mirror whose copy a task removed gets it back and keeps its history.
    fs.rmSync(path.join(root, 'essay.md'));
    assert.equal((await mirrorDocument(f.file)).root, root);
    assert.equal(fs.readFileSync(path.join(root, 'essay.md'), 'utf8'), '# Essay\n\nFirst draft.\n');
    assert.equal(execFileSync('git', ['-C', root, 'log', '--format=%s'], { encoding: 'utf8' }).trim(), 'Open essay.md in Papilot');
    // An ordinary paper has no origin.
    assert.equal(documentOrigin(f.root), null);
  } finally { f.cleanup(); }
});

test('the mirror and the author’s file follow each other, and the author’s file wins a conflict', async () => {
  const f = folder();
  try {
    const { root } = await mirrorDocument(f.file), mirror = path.join(root, 'essay.md');
    const changed: string[] = [];
    const sync = new DocumentSync(id => changed.push(id));
    const paper = project(root);
    // Papilot's edit reaches the author's file in place.
    const inode = fs.statSync(f.file).ino;
    fs.writeFileSync(mirror, '# Essay\n\nEdited in Papilot.\n');
    assert.equal(sync.sync(paper, mirror), false);
    assert.equal(fs.readFileSync(f.file, 'utf8'), '# Essay\n\nEdited in Papilot.\n');
    assert.equal(fs.statSync(f.file).ino, inode);
    // An editor that saves by replacing the file reaches the mirror.
    fs.writeFileSync(path.join(f.root, '.essay.tmp'), '# Essay\n\nEdited elsewhere.\n');
    fs.renameSync(path.join(f.root, '.essay.tmp'), f.file);
    assert.equal(sync.sync(paper, mirror), true);
    assert.equal(fs.readFileSync(mirror, 'utf8'), '# Essay\n\nEdited elsewhere.\n');
    assert.deepEqual(changed, ['doc']);
    // Both changed: the author's file is kept, and Papilot's text is stashed.
    fs.writeFileSync(mirror, 'Papilot\n'); fs.writeFileSync(f.file, 'Author\n');
    sync.sync(paper, mirror);
    assert.equal(fs.readFileSync(mirror, 'utf8'), 'Author\n');
    assert.equal(fs.readFileSync(f.file, 'utf8'), 'Author\n');
    assert.equal(execFileSync('git', ['-C', root, 'show', 'stash@{0}:essay.md'], { encoding: 'utf8' }), 'Papilot\n');
    // A file moved away is not recreated.
    fs.rmSync(f.file);
    fs.writeFileSync(mirror, 'Later\n');
    assert.equal(sync.sync(paper, mirror), false);
    assert.equal(fs.existsSync(f.file), false);
  } finally { f.cleanup(); }
});

test('watching waits while Papilot writes the paper itself', async () => {
  const f = folder();
  let sync: InstanceType<typeof DocumentSync> | undefined;
  try {
    const { root } = await mirrorDocument(f.file), mirror = path.join(root, 'essay.md');
    let busy = true;
    sync = new DocumentSync(() => {}, () => busy);
    fs.writeFileSync(f.file, 'Saved elsewhere while a task was applied.\n');
    sync.watch(project(root));
    assert.equal(fs.readFileSync(mirror, 'utf8'), '# Essay\n\nFirst draft.\n');
    busy = false;
    const deadline = Date.now() + 5000;
    while (fs.readFileSync(mirror, 'utf8') !== 'Saved elsewhere while a task was applied.\n' && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(fs.readFileSync(mirror, 'utf8'), 'Saved elsewhere while a task was applied.\n');
  } finally { sync?.stop(); f.cleanup(); }
});

test('only Markdown files open without a folder', async () => {
  const f = folder();
  try {
    await assert.rejects(openFolder({ path: path.join(f.root, 'todo.txt') }, () => undefined, async root => project(root)), /Select a folder containing the paper, or a Markdown file/);
  } finally { f.cleanup(); }
});

test('a document page marks each block with its source lines, without front matter or live HTML', async () => {
  const { createElement } = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { DocumentPage } = await import('../src/web/document-page.tsx');
  const html = renderToStaticMarkup(createElement(DocumentPage, { text: '---\ntitle: Notes\n---\n# Reading speed\n\nTypesetting changed\nreading speed.\n\n- first\n- second\n\n<script>alert(1)</script>\n\n[x](javascript:alert(1)) [site](https://example.com) [api](/api/projects)\n' }));
  assert.match(html, /<h1 data-line="4-4">Reading speed<\/h1>/);
  assert.match(html, /<p data-line="6-7">Typesetting changed\nreading speed.<\/p>/);
  assert.match(html, /<li data-line="9-9">first<\/li>/);
  assert.doesNotMatch(html, /title: Notes|<script|href="javascript|href="\/api/);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /<a href="https:\/\/example.com" target="_blank" rel="noopener noreferrer">site<\/a>/);
});

test('a document page renders local relative images through assetUrl and keeps remote images as alt text', async () => {
  const { createElement } = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { DocumentPage, isLocalAssetPath } = await import('../src/web/document-page.tsx');
  const html = renderToStaticMarkup(createElement(DocumentPage, {
    text: '![Diagram](figures/arch.png "Arch")\n\n![Remote](https://example.com/pic.png)\n',
    assetUrl: (src: string) => isLocalAssetPath(src) ? `/api/projects/p1/manuscript/asset?path=${encodeURIComponent(src)}` : null,
  }));
  assert.match(html, /<img src="\/api\/projects\/p1\/manuscript\/asset\?path=figures%2Farch\.png" alt="Diagram" title="Arch"/);
  assert.match(html, /<span class="document-image">Remote<\/span>/);
  assert.doesNotMatch(html, /example\.com\/pic\.png/);
});

test('documentAssetPath resolves local images beside the original file and rejects traversal, symlinks and non-images', () => {
  const f = folder();
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-outside-')));
  try {
    fs.mkdirSync(path.join(f.root, 'figures'), { recursive: true });
    const png = path.join(f.root, 'figures', 'chart.png');
    const svg = path.join(f.root, 'diagram.svg');
    const escaped = path.join(outside, 'secret.png');
    const secretTxt = path.join(f.root, 'secret.txt');
    fs.writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(svg, '<svg xmlns="http://www.w3.org/2000/svg"/>');
    fs.writeFileSync(escaped, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(secretTxt, 'not an image');
    fs.symlinkSync(escaped, path.join(f.root, 'escape.png'));
    fs.symlinkSync(secretTxt, path.join(f.root, 'disguised.png'));
    const paper = { path: '/nonexistent/mirror', origin: f.file };
    assert.deepEqual(documentAssetPath(paper, 'essay.md', 'figures/chart.png'), { file: png, mime: 'image/png' });
    assert.deepEqual(documentAssetPath(paper, 'essay.md', './diagram.svg?v=1#top'), { file: svg, mime: 'image/svg+xml' });
    // Reject non-image files, traversal, symlinks outside origin, symlink MIME bypass, absolute paths and URLs.
    assert.equal(documentAssetPath(paper, 'essay.md', 'todo.txt'), null);
    assert.equal(documentAssetPath(paper, 'essay.md', 'essay.md'), null);
    assert.equal(documentAssetPath(paper, 'essay.md', '../secret.png'), null);
    assert.equal(documentAssetPath(paper, 'essay.md', 'escape.png'), null);
    assert.equal(documentAssetPath(paper, 'essay.md', 'disguised.png'), null);
    assert.equal(documentAssetPath(paper, 'essay.md', png), null);
    assert.equal(documentAssetPath(paper, 'essay.md', 'https://example.com/a.png'), null);
    assert.equal(documentAssetPath(paper, 'essay.md', 'data:image/png;base64,AA=='), null);

    // Non-mirrored repo: missing document stays inside project root (never escapes to parent),
    // subdirectory document resolves beside itself, and traversal in document name is rejected.
    const repoRoot = path.join(outside, 'repo');
    const docsDir = path.join(repoRoot, 'docs');
    fs.mkdirSync(docsDir, { recursive: true });
    const repoImg = path.join(docsDir, 'sub.svg');
    fs.writeFileSync(repoImg, '<svg xmlns="http://www.w3.org/2000/svg"/>');
    const repoPaper = { path: repoRoot };
    assert.equal(documentAssetPath(repoPaper, undefined, 'secret.png'), null);
    assert.equal(documentAssetPath(repoPaper, '../outside.md', 'secret.png'), null);
    assert.deepEqual(documentAssetPath(repoPaper, 'docs/guide.md', 'sub.svg'), { file: repoImg, mime: 'image/svg+xml' });
  } finally {
    f.cleanup();
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('Markdown notes locate, assign headings, reanchor after edits and format prompts without PDF page numbers', async () => {
  const f = folder();
  const manuscripts = new Manuscripts();
  try {
    const initial = [
      '---',
      'title: Draft',
      '---',
      '# Introduction',
      '',
      'First paragraph with a specific phrase.',
      '',
      '```bash',
      '# not a heading',
      '```',
      '',
      '## Method',
      '',
      'Second paragraph explains the model.',
    ].join('\n') + '\n';
    fs.writeFileSync(f.file, initial);
    const { root, main } = await mirrorDocument(f.file);
    writeSettings(root, { main, source_dir: '' });
    const waitReady = async () => {
      const deadline = Date.now() + 15_000;
      let state = await manuscripts.state('md-doc', root);
      while (state.build.status === 'building' && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 40));
        state = await manuscripts.state('md-doc', root);
      }
      return state;
    };
    const firstState = await waitReady();
    assert.equal(firstState.build.status, 'ready');
    const key1 = firstState.build.key!;
    const located = await manuscripts.locate('md-doc', key1, 0, [0, 0, 1, 0.001], [], 'specific phrase', [6, 6]);
    assert.equal(located.quote, 'specific phrase');
    assert.deepEqual(located.source?.lines, [6, 6]);
    assert.equal(located.source?.file, 'essay.md');
    assert.match(located.source?.excerpt ?? '', /First paragraph/);

    const note = {
      id: 'n1',
      projectId: 'md-doc',
      document: 'essay.md',
      key: key1,
      page: 0,
      rect: located.rect ?? markdownLineRect([6, 6], 14),
      comment: 'Clarify this phrase.',
      quote: located.quote,
      source: located.source,
      createdAt: Date.now(),
    };

    // Headings ignore front matter and fenced code blocks.
    const headings = markdownHeadings('essay.md', initial.split('\n'));
    assert.deepEqual(headings.map(h => [h.level, h.title]), [[1, 'Introduction'], [2, 'Method']]);
    const sections = await manuscripts.noteSections('md-doc', key1, [note]);
    assert.deepEqual(sections.contexts.n1, ['Section: Introduction']);

    // Prompts omit "Page 1" and round-trip through readNotesInstructions.
    const summary = summarizeNotes([note]);
    assert.equal(summary[0].where, 'essay.md line 6');
    const prompt = notesInstructions([{ ...note, context: sections.contexts.n1 }]);
    assert.match(prompt, /Markdown source of the marked region:/);
    assert.match(prompt, /```markdown/);
    assert.match(prompt, /Marked text: "specific phrase"/);
    assert.doesNotMatch(prompt, /Page 1|LaTeX source|SyncTeX/);
    const parsed = readNotesInstructions(prompt);
    assert.equal(parsed?.length, 1);
    assert.equal(parsed?.[0].where, 'essay.md line 6');
    assert.equal(parsed?.[0].quote, 'specific phrase');
    assert.equal(parsed?.[0].comment, 'Clarify this phrase.');
    assert.deepEqual(parsed?.[0].context, ['Section: Introduction']);

    // Inserting two lines above shifts the note's source lines on rebuild.
    const updated = initial.replace('# Introduction\n', '# Introduction\n\nAdded opening note.\n');
    fs.writeFileSync(path.join(root, 'essay.md'), updated);
    await manuscripts.written('md-doc', root);
    const secondState = await waitReady();
    assert.notEqual(secondState.build.key, key1);
    const [reanchored] = await manuscripts.reanchor('md-doc', root, [note]);
    assert.equal(reanchored.key, secondState.build.key);
    assert.deepEqual(reanchored.source?.lines, [8, 8]);

    // Rewriting the noted line completely does not silently reanchor onto unrelated text.
    const rewritten = updated.replace('First paragraph with a specific phrase.', 'Completely unrelated replacement sentence.');
    fs.writeFileSync(path.join(root, 'essay.md'), rewritten);
    await manuscripts.written('md-doc', root);
    const thirdState = await waitReady();
    assert.notEqual(thirdState.build.key, secondState.build.key);
    const [unplaced] = await manuscripts.reanchor('md-doc', root, [reanchored]);
    assert.equal(unplaced.key, secondState.build.key);

    // Uncommitted changes comparison works for Markdown without invoking MuPDF.
    const changes = new Changes(path.join(data, 'changes-test'));
    const initialChanges = await changes.state('md-doc', root, 'csrf');
    let state = initialChanges;
    for (let i = 0; i < 40 && state.state === 'building'; i++) {
      await new Promise(r => setTimeout(r, 50));
      state = await changes.state('md-doc', root, 'csrf');
    }
    assert.equal(state.state, 'reviewing');
    const detail = changes.detail('md-doc', state.round!);
    assert.equal(detail.pdf, undefined);
    assert.equal(detail.markdown?.file, 'essay.md');
    assert.ok(detail.markdown?.after.includes('Completely unrelated replacement sentence.'));
    assert.throws(() => changes.pdf('md-doc', state.round!), /out of date/i);

    // Visual PDF comparison rejects Markdown documents cleanly.
    await assert.rejects(() => manuscripts.compareVersion('md-doc', root, 'HEAD', 'essay.md'), /not available for Markdown/i);

    // Literal '%' in an image filename still resolves beside the origin file.
    fs.writeFileSync(path.join(f.root, '50%.png'), Buffer.from([137, 80, 78, 71]));
    const pctAsset = documentAssetPath({ path: root, origin: f.file }, 'essay.md', '50%.png');
    assert.equal(pctAsset?.mime, 'image/png');
  } finally {
    await manuscripts.stop();
    f.cleanup();
  }
});
