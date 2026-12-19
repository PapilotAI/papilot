// Durable copies of compiled builds that share links point at.
//
// A reviewer comments on the PDF that was uploaded, possibly weeks after the
// build cache pruned that build. Importing those comments needs what
// `Manuscripts.locate()` and re-anchoring read: the PDF, its SyncTeX and the
// compiled input tree. A pin copies the build folder into the data directory,
// rewrites the absolute paths SyncTeX recorded, and remembers where every
// original location now lives, so `Manuscripts` can keep answering for the
// build key after the cache and the process are gone.
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { ENGINE } from '../paths.ts';

const exec = promisify(execFile);

/** What `locate()` needs for one build, as the running process knows it. */
export interface PinSource {
  key: string;
  pdf: string;
  root?: string;
  cwd?: string;
  sourceDir?: string;
  document?: string;
  /** The paper's working tree, where located lines are followed to. */
  working?: string;
}

/** A pinned build: the same fields with paths inside the pin. */
export interface PinnedBuild {
  version: 1;
  projectId: string;
  key: string;
  pdf: string;
  root?: string;
  cwd?: string;
  sourceDir: string;
  document?: string;
  working?: string;
  /** Where the copied folder and its files were, for the path map. */
  original: { folder: string | null; pdf: string; root?: string; cwd?: string };
  createdAt: number;
}

const KEY = /^[0-9a-f]{8,64}$/;
const projectFolder = (projectId: string) => createHash('sha256').update(projectId).digest('hex').slice(0, 24);

function inside(folder: string, file: string) {
  const relative = path.relative(folder, file);
  return Boolean(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

// A clone costs no space on APFS and Btrfs until either copy changes.
async function copyTree(from: string, to: string) {
  if (process.platform === 'darwin') {
    try { await exec('/bin/cp', ['-c', '-R', from, to]); return; } catch { await fs.promises.rm(to, { recursive: true, force: true }); }
  } else if (process.platform === 'linux') {
    try { await exec('cp', ['-R', '--reflink=auto', from, to]); return; } catch { await fs.promises.rm(to, { recursive: true, force: true }); }
  }
  await fs.promises.cp(from, to, { recursive: true, verbatimSymlinks: true });
}

async function filesIn(folder: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await fs.promises.readdir(folder, { withFileTypes: true }).catch(() => [])) {
    const file = path.join(folder, entry.name);
    if (entry.isDirectory()) out.push(...await filesIn(file));
    else if (entry.isFile()) out.push(file);
  }
  return out;
}

export class BuildPins {
  readonly folder: string;
  private pins = new Map<string, PinnedBuild>();
  private pending = new Map<string, Promise<PinnedBuild>>();
  private held = new Map<string, number>();

  constructor(dataDir: string) {
    this.folder = path.join(dataDir, 'shares', 'pins');
    this.load();
  }

  private id(projectId: string, key: string) { return `${projectId}\0${key}`; }
  private dir(projectId: string, key: string) { return path.join(this.folder, projectFolder(projectId), key); }

  /** Reads every pin's manifest; a pin without its PDF is not offered. */
  private load() {
    const list = (folder: string) => { try { return fs.readdirSync(folder, { withFileTypes: true }); } catch { return []; } };
    for (const project of list(this.folder)) {
      if (!project.isDirectory()) continue;
      const projectDir = path.join(this.folder, project.name);
      for (const entry of list(projectDir)) {
        if (!entry.isDirectory() || !KEY.test(entry.name)) continue;
        try {
          const pin = JSON.parse(fs.readFileSync(path.join(projectDir, entry.name, 'pin.json'), 'utf8')) as PinnedBuild;
          if (pin.version === 1 && pin.key === entry.name && typeof pin.projectId === 'string' && fs.existsSync(pin.pdf)) this.pins.set(this.id(pin.projectId, pin.key), pin);
        } catch { /* An unfinished pin is replaced by the next publish. */ }
      }
    }
  }

  get(projectId: string, key: string): PinnedBuild | undefined {
    const pin = this.pins.get(this.id(projectId, key));
    return pin && fs.existsSync(pin.pdf) ? pin : undefined;
  }

  /** The pin of `key` made from the paper at `working`, for lookups by tree. */
  find(working: string, key: string): PinnedBuild | undefined {
    for (const pin of this.pins.values()) if (pin.key === key && pin.working === working && fs.existsSync(pin.pdf)) return pin;
    return undefined;
  }

  list(projectId?: string) { return [...this.pins.values()].filter(pin => projectId === undefined || pin.projectId === projectId); }

  /** Copies the build into the data directory, once per paper and key. */
  pin(projectId: string, build: PinSource): Promise<PinnedBuild> {
    if (!KEY.test(build.key)) return Promise.reject(new Error('Invalid build key.'));
    const existing = this.get(projectId, build.key);
    if (existing) return Promise.resolve(existing);
    const id = this.id(projectId, build.key);
    let pending = this.pending.get(id);
    if (!pending) {
      pending = this.copy(projectId, build).finally(() => this.pending.delete(id));
      this.pending.set(id, pending);
    }
    return pending;
  }

  private async copy(projectId: string, build: PinSource): Promise<PinnedBuild> {
    const target = this.dir(projectId, build.key), staging = `${target}.${randomUUID()}.tmp`, copied = path.join(staging, 'build');
    // A compiled build's folder holds its input tree (`root`), its output and
    // the SyncTeX. A PDF from elsewhere, such as the example paper's preview,
    // keeps its root, and only the PDF and its SyncTeX are copied.
    const folder = build.root && fs.existsSync(path.join(path.dirname(build.root), 'result.json')) && inside(path.dirname(build.root), build.pdf)
      ? path.dirname(build.root) : null;
    await fs.promises.mkdir(staging, { recursive: true });
    try {
      const map = (file: string | undefined) => {
        if (!file) return file;
        if (folder && (file === folder || inside(folder, file))) return path.join(copied, path.relative(folder, file));
        return file;
      };
      let pdf: string;
      if (folder) {
        await copyTree(folder, copied);
        // Earlier passes of the build are not part of its result.
        if (!inside(path.join(folder, 'passes'), build.pdf)) await fs.promises.rm(path.join(copied, 'passes'), { recursive: true, force: true });
        const { relocate } = await import(pathToFileURL(path.join(ENGINE, 'src/core/build.ts')).href) as typeof import('../../../engine/src/core/build.ts');
        // SyncTeX names files where they will be once the pin is in place.
        for (const file of await filesIn(copied))
          if (/\.(?:synctex(?:\.gz)?|papilot)$/i.test(file)) await relocate(file, folder, path.join(target, 'build'));
        pdf = map(build.pdf)!;
      } else {
        await fs.promises.mkdir(copied, { recursive: true });
        pdf = path.join(copied, path.basename(build.pdf));
        await fs.promises.copyFile(build.pdf, pdf);
        const stem = build.pdf.replace(/\.pdf$/i, '');
        for (const suffix of ['.synctex.gz', '.synctex']) {
          if (fs.existsSync(stem + suffix)) await fs.promises.copyFile(stem + suffix, pdf.replace(/\.pdf$/i, '') + suffix);
        }
      }
      if (!fs.existsSync(pdf)) throw new Error('The PDF to share is no longer available. Recompile and try again.');
      const pinned: PinnedBuild = {
        version: 1, projectId, key: build.key, pdf: path.join(target, path.relative(staging, pdf)),
        ...(build.root ? { root: path.join(target, path.relative(staging, map(build.root)!)) } : {}),
        ...(build.cwd ? { cwd: path.join(target, path.relative(staging, map(build.cwd)!)) } : {}),
        sourceDir: build.sourceDir || '',
        ...(build.document ? { document: build.document } : {}),
        ...(build.working ? { working: build.working } : {}),
        original: { folder, pdf: build.pdf, ...(build.root ? { root: build.root } : {}), ...(build.cwd ? { cwd: build.cwd } : {}) },
        createdAt: Date.now(),
      };
      // A root outside the copied folder stays where it is.
      if (build.root && !folder) pinned.root = build.root;
      if (build.cwd && !folder) pinned.cwd = build.cwd;
      await fs.promises.writeFile(path.join(staging, 'pin.json'), JSON.stringify(pinned));
      await fs.promises.rm(target, { recursive: true, force: true });
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      await fs.promises.rename(staging, target);
      this.pins.set(this.id(projectId, build.key), pinned);
      return pinned;
    } catch (error) {
      await fs.promises.rm(staging, { recursive: true, force: true });
      throw error;
    }
  }

  /** Keeps the pin of `key` through `release()` until the returned function is called, while a publication stages it. */
  hold(projectId: string, key: string) {
    const id = this.id(projectId, key);
    this.held.set(id, (this.held.get(id) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const count = (this.held.get(id) ?? 1) - 1;
      if (count > 0) this.held.set(id, count); else this.held.delete(id);
    };
  }

  /** Removes pins of `projectId` that `keep` does not name and nothing holds or is copying. */
  async release(projectId: string, keep: Set<string>) {
    for (const pin of this.list(projectId)) {
      const id = this.id(projectId, pin.key);
      if (keep.has(pin.key) || this.held.has(id) || this.pending.has(id)) continue;
      this.pins.delete(id);
      await fs.promises.rm(this.dir(projectId, pin.key), { recursive: true, force: true });
    }
  }
}
