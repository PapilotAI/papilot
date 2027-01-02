import { setImmediate } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import type { Project } from '../shared.ts';
import type { LibraryPapers, Works } from './library-works.ts';
import { bibliographyUnchanged, checker, type CitationBuild, type PaperBibliography, type ReferenceCheckerLike } from './references.ts';

interface Indexed extends PaperBibliography { ids: string[] }

// The parser reads the paper and its includes synchronously. Keep that work
// off the server thread, including the file stamp checks for unchanged papers.
// Only the server owns the database and the current online check results.
export class LibraryIndex {
  constructor(private buildFor?: (project: Project) => Promise<CitationBuild | undefined>) {}
  private worker?: Worker;
  private cache = new Map<string, Indexed>();
  private identityRevision = 0;
  private tail = Promise.resolve();

  current(projects: Project[], works: Works, checks?: ReferenceCheckerLike, verify = false) {
    const result = this.tail.then(() => this.scan(projects, works, checks, verify));
    this.tail = result.then(() => {}, () => {});
    return result;
  }
  async stop() {
    await this.tail;
    await this.worker?.terminate();
  }

  private read(roots: Set<string>, verify: boolean, builds: Map<string, CitationBuild>) {
    const worker = this.worker ??= new Worker(new URL('./library-index-worker.mjs', import.meta.url), { execArgv: [] });
    return new Promise<Map<string, PaperBibliography | null>>((resolve, reject) => {
      const exit = () => failed(new Error('The bibliography reader stopped.'));
      const failed = (error: Error) => {
        done();
        this.worker = undefined;
        this.cache.clear();
        reject(error);
      };
      const done = () => { worker.off('error', failed); worker.off('exit', exit); worker.off('message', received); };
      const received = (value: Map<string, PaperBibliography | null>) => { done(); resolve(value); };
      worker.once('error', failed).once('exit', exit).once('message', received);
      worker.postMessage({ roots, verify, builds });
    });
  }

  private async scan(projects: Project[], works: Works, checks: ReferenceCheckerLike | undefined, verify: boolean): Promise<LibraryPapers> {
    const current: LibraryPapers = { papers: new Map(), cited: new Map(), unavailable: [] };
    const roots = new Set(projects.filter(project => !project.origin).map(project => project.path));
    if (!roots.size && !this.worker) return current;
    const builds = new Map<string, CitationBuild>();
    for (const project of projects) {
      const build = !project.origin && await this.buildFor?.(project);
      if (build) builds.set(project.path, build);
    }
    const changes = await this.read(roots, verify, builds);
    if (verify) current.unchanged = () => {
      for (const [root, bib] of changes) {
        if (bib?.digests && !bibliographyUnchanged(root, bib.digests)) return false;
      }
      return true;
    };
    for (const root of this.cache.keys()) if (!roots.has(root)) this.cache.delete(root);
    for (const [root, bib] of changes) {
      if (bib) this.cache.set(root, { ...bib, ids: [] });
      else this.cache.delete(root);
    }
    const check = checks ?? await checker();
    // A correction changes how the same bibliography on disk resolves.
    // Keep the parsed entries, but discard their previous work assignments.
    if (this.identityRevision !== works.identityRevision) {
      for (const bib of this.cache.values()) bib.ids = [];
      this.identityRevision = works.identityRevision;
    }
    let processed = 0;
    for (const { path, id, name } of projects) {
      const bib = this.cache.get(path);
      if (!bib) continue;
      current.papers.set(id, { id, name });
      if (bib.incomplete) current.unavailable.push({ id, name });
      for (let i = 0; i < bib.entries.length; i += 100) {
        if (processed >= 100) { await setImmediate(); processed = 0; }
        const batch = bib.entries.slice(i, i + 100);
        const { checks } = check.lookup(batch, false);
        processed += batch.length;
        // A verification can arrive while all the paper's files stay unchanged.
        if (bib.ids[i] && batch.every(entry => entry.check === checks[entry.id])) continue;
        const inputs = batch.map(entry => ({ ...entry, check: checks[entry.id] }));
        const ids = works.ingest(inputs, { kind: 'bibliography', projectId: id });
        batch.forEach((entry, j) => { entry.check = inputs[j].check; bib.ids[i + j] = ids[j]; });
      }
    }
    // A later paper can introduce a second owner of a title. Reconsider
    // earlier assignments from the parsed entries before reporting keys.
    if (this.identityRevision !== works.identityRevision) {
      this.identityRevision = works.identityRevision;
      for (const { path, id } of projects) {
        const bib = this.cache.get(path);
        if (bib) await works.reconsiderTitles(bib.entries, bib.ids, id);
      }
    }
    // A later entry can bridge two works that earlier papers cited separately.
    const aliases = works.aliases();
    for (const { path, id, name } of projects) {
      const bib = this.cache.get(path);
      if (!bib) continue;
      const keys = new Map<string, Set<string>>();
      const owners = new Map<string, string | null>();
      for (const [i, workId] of bib.ids.entries()) {
        const canonical = aliases.get(workId) ?? workId;
        let set = keys.get(canonical);
        if (!set) keys.set(canonical, set = new Set());
        const key = bib.entries[i].key;
        set.add(key);
        // An ambiguous key still belongs to the bibliography, but the
        // manuscript alone cannot tell us which work the author meant.
        if (bib.locations?.has(key)) owners.set(key, owners.has(key) && owners.get(key) !== canonical ? null : canonical);
      }
      for (const [workId, set] of keys) {
        let citing = current.cited.get(workId);
        if (!citing) current.cited.set(workId, citing = []);
        const names = [...set], locations = names.flatMap(key => owners.get(key) === workId ? bib.locations!.get(key)! : []);
        citing.push({ id, name, keys: names, ...(locations.length ? { locations } : {}) });
      }
    }
    return current;
  }
}
