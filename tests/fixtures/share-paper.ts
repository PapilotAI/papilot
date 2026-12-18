// A disposable LaTeX paper whose root document is nested (paper/main.tex
// inputs paper/sections/intro.tex), served by a real app with isolated data,
// a real SQLite file and the fake share service in development mode.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildApp, gitQueue, shareServiceOf } from '../../src/server/app.ts';
import { createRuntime } from '../../src/server/runtime.ts';
import type { ShareRect } from '../../src/share-contract.ts';
import { FakeShareServer } from './share-server.ts';

export const latexAvailable = (() => {
  try { execFileSync('latexmk', ['--version'], { stdio: 'ignore' }); execFileSync('pdflatex', ['--version'], { stdio: 'ignore' }); return true; }
  catch { return false; }
})();

export const LOCAL = { host: '127.0.0.1:7274', origin: 'http://127.0.0.1:7274', 'x-papilot-token': 'local-csrf' };

export const INTRO = [
  'Papilot shares the compiled manuscript with reviewers.',
  '',
  'Reviewers mark the zebra sentence and the author reads their notes.',
  '',
  'A final paragraph closes the introduction.',
].join('\n') + '\n';

/** `development` points the app at a running share server instead of the fake one. */
export async function sharePaper(options: { pageSize?: number; development?: string } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-share-'));
  const root = path.join(base, 'repo'), data = path.join(base, 'data');
  fs.mkdirSync(path.join(root, 'paper/sections'), { recursive: true });
  fs.mkdirSync(data);
  const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  fs.mkdirSync(path.join(root, '.git/papilot'), { recursive: true });
  fs.writeFileSync(path.join(root, '.git/papilot/settings.json'), JSON.stringify({ main: 'paper/main.tex', engine: 'pdflatex' }));
  fs.writeFileSync(path.join(root, 'paper/main.tex'), '\\documentclass{article}\n\\begin{document}\n\\section{Introduction}\n\\input{sections/intro}\n\\end{document}\n');
  fs.writeFileSync(path.join(root, 'paper/sections/intro.tex'), INTRO);
  git('add', '-A'); git('commit', '-qm', 'Paper');
  const server = options.development ? null : await new FakeShareServer().start();
  const development = options.development ?? server!.origin;

  // `restore` adds the paper again when a test removed it, as a fresh install would not.
  const open = async (restore = true) => {
    const runtime = await createRuntime(data);
    if (restore && !runtime.store.findProject('paper')) runtime.store.saveProject({ id: 'paper', name: 'Paper', path: root, createdAt: 1 });
    const listener = { kind: 'local' as const, port: 7274, publicOrigin: '', owner: '' };
    const app = await buildApp({ ...runtime, listener, csrf: 'local-csrf', serialGit: gitQueue(), dist: null, version: 'test',
      shares: { development, ...(options.pageSize ? { pageSize: options.pageSize } : {}) } });
    await app.ready();
    return { ...runtime, app, service: shareServiceOf(app)!,
      // Manuscripts.stop() would stop compiling for the whole process, which a restart outlives.
      async close() { await app.close(); runtime.workspace.close(); runtime.store.close(); } };
  };
  let current = await open();

  const paper = {
    root, data, server: server!, development, git,
    get app() { return current.app; },
    get store() { return current.store; },
    get manuscripts() { return current.manuscripts; },
    get service() { return current.service; },
    /** Compiles the working tree and returns the PDF's document and key. */
    async build() {
      const build = await current.manuscripts.runBuild('paper', root, { wait: true });
      if (!build || build.status !== 'ready' || !build.key) throw new Error(`Build failed: ${build?.error}`);
      return { document: build.document!, buildKey: build.key };
    },
    async request(method: string, url: string, payload?: unknown) {
      const response = await current.app.inject({ method: method as 'GET', url, headers: LOCAL, ...(payload === undefined ? {} : { payload: payload as object }) });
      return { status: response.statusCode, body: response.body ? response.json() : null };
    },
    /** A word's box on a page of a build, normalized as notes and comments are. */
    async wordRect(buildKey: string, word: string, page = 0): Promise<ShareRect> {
      const { width, height, words } = await current.manuscripts.words('paper', buildKey, page);
      const hit = words.find(([text]) => text.replace(/[.,]$/, '') === word);
      if (!hit) throw new Error(`No "${word}" on page ${page}`);
      const [, left, baseline, size, wide] = hit;
      return [left / width, (baseline - size) / height, (left + wide) / width, (baseline + size * 0.25) / height];
    },
    /** Stops the app and starts it again on the same data, as after a quit. */
    async restart(restore = true) { await current.close(); current = await open(restore); },
    buildCache() { return path.join(root, '.git/papilot/cache/builds'); },
    async close() { await current.close(); await server?.close(); fs.rmSync(base, { recursive: true, force: true }); },
  };
  return paper;
}
