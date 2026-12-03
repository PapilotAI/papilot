import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ENGINE } from './paths.ts';

/** The same selected document and compiler as the current manuscript, with
 * each revision's own source files and auto-discovered latexmk configuration. */
export async function buildHistoryPair(root: string, version: string, tree: string, document?: string, signal?: AbortSignal) {
  const module = (name: string) => pathToFileURL(path.join(ENGINE, 'src/core', name)).href;
  const [{ Builder, BuildError }, { Repo, within }, config] = await Promise.all([
    import(module('build.ts')) as Promise<typeof import('../../engine/src/core/build.ts')>,
    import(module('git.ts')) as Promise<typeof import('../../engine/src/core/git.ts')>,
    import(module('config.ts')) as Promise<typeof import('../../engine/src/core/config.ts')>,
  ]);
  const project = config.loadProject(root, undefined, document), repo = new Repo(root);
  const settings = document ? config.documentSettings(root, document) : config.readSettings(root);
  const discover = !settings.latexmkrc && !config.readBuildOverrides(root, settings).ignoreLatexmkrc;
  const candidates = discover ? config.latexmkrcCandidates(project.doc_dir).filter(file => within(file, [project.source_dir])) : [];
  const entries = await repo.runAsync(['--literal-pathspecs', 'ls-tree', '-z', '--name-only', version, '--', project.main, ...candidates]);
  const files = new Set(entries.toString().split('\0'));
  if (!files.has(project.main)) throw new Error('The selected version does not contain the current root document.');
  const historical = discover ? { ...project, latexmkrc: candidates.find(file => files.has(file)) ?? null } : project;
  async function build(saved: boolean) {
    try { return await new Builder(saved ? historical : project, repo).build(saved ? version : tree, ['full'], null, { priority: 'foreground', signal }); }
    catch (error) {
      if (!(error instanceof BuildError)) throw error;
      const failure = saved ? new Error('Could not compile the saved version. {reason}') : new Error('Could not compile the current draft. {reason}');
      throw Object.assign(failure, { errorValues: { reason: [error.message, ...error.details].join('\n') } });
    }
  }
  const [old, current] = await Promise.all([build(true), build(false)]);
  return { project, old, current };
}
