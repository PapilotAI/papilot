import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

type Listener = (event: string, file: string | Buffer | null) => void;
type Watch = (target: string, options: { recursive: boolean }, listener: Listener) => fs.FSWatcher;
type Watcher = Pick<fs.FSWatcher, 'close' | 'on'> & { ready?: Promise<void>; rescan?: () => Promise<void> };

export interface PaperWatchOptions {
  /** Takes one snapshot of the folder and returns what a view would show of
   *  it: the working tree and Git's own state. `git` says that Git's files
   *  (HEAD, the index or a ref) were written. */
  check: (root: string, git: boolean) => Promise<string>;
  /** The untracked paths Git ignores, folders ending in a slash. */
  ignored?: (root: string) => Promise<string[]>;
  /** How long a burst of events is gathered before the snapshot. */
  debounceMs?: number;
  /** The least time between two snapshots of one paper, so a stream of
   *  writes costs no more than polling would. */
  intervalMs?: number;
  /** How long a paper stays watched after the last client asked for it. */
  leaseMs?: number;
  /** How often a paper that cannot be watched is checked instead. */
  fallbackMs?: number;
  /** Watch each folder on its own instead of the tree at once: Linux. */
  perFolder?: boolean;
  watch?: Watch;
  log?: (message: string) => void;
}

interface Paper {
  root: string;
  watchers: Watcher[];
  attributes?: Watcher[];
  commonDir?: string;
  gitDir?: string;
  lease: NodeJS.Timeout;
  // Moves with every event that may change a snapshot, drawn from one
  // sequence so that no two leases of a folder share a value. A walk in
  // progress or a polled paper cannot guarantee a snapshot is still valid.
  generation?: number;
  ready?: Promise<void>;
  timer?: NodeJS.Timeout;
  poll?: NodeJS.Timeout;
  running?: Promise<void>;
  lastCheck: number;
  tree: boolean;
  git: boolean;
  ignored: { files: Set<string>; folders: string[] } | null;
  ignoreEpoch: number;
  listing?: Promise<void>;
  // What the views were last told the folder shows, and its revision.
  reported?: string;
  revision?: number;
  unreportedRead: boolean;
}

const exec = promisify(execFile);

// Git's own files that change what a snapshot or the Git panel shows. The
// rest of .git, such as objects written by a snapshot or Papilot's build
// cache in .git/papilot, does not.
const gitConfig = (file: string) => file === 'config' || file === 'config.worktree';
const gitState = (file: string) => !file.endsWith('.lock') && /^(?:HEAD|index|packed-refs|FETCH_HEAD|MERGE_HEAD|info(?:\/(?:exclude|attributes))?|refs\/.+)$/.test(file);
const vanished = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException | null | undefined)?.code || '');

// realpath alone loses intermediate links. Watch each link's directory
// entry, including links in parent directories, and the final destination.
// For a missing path the first absent entry is what can appear next.
function rulePaths(target: string, paths: Set<string>) {
  let folder = path.parse(target).root;
  const parts = target.slice(folder.length).split(path.sep);
  let hops = 0;
  while (parts.length) {
    const entry = path.join(folder, parts.shift()!);
    const stat = fs.lstatSync(entry, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) {
      paths.add(entry);
      // Stop at the Linux lookup limit. Replacing any link in a loop
      // still triggers another scan.
      if (++hops > 40) return;
      const link = fs.readlinkSync(entry);
      const root = path.parse(link).root;
      if (root) folder = root;
      parts.unshift(...link.slice(root.length).split(path.sep));
    } else if (!parts.length || !stat?.isDirectory()) {
      paths.add(entry);
      return;
    } else folder = entry;
  }
}

// statfs(2) magic numbers of network and FUSE file systems, whose changes
// made elsewhere inotify never hears of.
const REMOTE_FILESYSTEMS = new Set([0x6969 /* NFS */, 0x517b /* SMB */, 0xff534d42 /* CIFS */, 0xfe534d42 /* SMB2 */, 0x01021997 /* 9P, WSL2's Windows drives */, 0x65735546 /* FUSE */]);

/** Why a folder's changes cannot be relied on to be reported, if they cannot. */
export function unwatchable(root: string, platform = process.platform, wsl = Boolean(process.env.WSL_DISTRO_NAME) || /microsoft/i.test(os.release())): string | null {
  if (platform === 'win32' && /^[\\/]{2}/.test(root)) return /^[\\/]{2}wsl(?:\$|\.localhost)[\\/]/i.test(root) ? 'the folder is inside WSL, which does not report its changes to Windows' : 'the folder is on a network share';
  if (platform !== 'linux') return null;
  if (wsl && /^\/mnt\/[a-z](?:\/|$)/i.test(root)) return 'the folder is on a Windows drive, which does not report its changes to WSL';
  try {
    if (REMOTE_FILESYSTEMS.has(Number(fs.statfsSync(root).type))) return 'the folder is on a network file system';
  } catch { /* Watching reports its own errors. */ }
  return null;
}

// One spelling per file where the disk does not tell case or composed
// letters apart. Elsewhere this only reports a few events more.
const spelled = (file: string) => file.normalize('NFC').toLowerCase();

// In .git only the folder itself, info and refs say anything a view shows.
const skipped = (relative: string) => relative.startsWith('.git/') && relative !== '.git/info' && relative !== '.git/refs' && !relative.startsWith('.git/refs/');

/**
 * Watches a tree folder by folder, each with a watcher of its own. On Linux,
 * Node's recursive watch watches every file instead: an editor that saves by
 * replacing a file leaves that watch on the old file, so later saves go
 * unreported, and the tree is read synchronously when it starts. A folder's
 * watcher reports what happens to its entries, replacements included. A
 * folder its parent reports on gets a new watcher: a checkout may remove it
 * and make another of the same name, which on Linux can even reuse its
 * inode, and the old watcher would hear nothing more. The check that the
 * same event starts sees any write made meanwhile. Files are reported by path relative to the root, with forward
 * slashes. The root's watcher starts at once, so failing to watch throws.
 */
export function watchFolders(root: string, watch: Watch, listener: (file: string | null) => void, ignoredFolder: (relative: string) => boolean = () => false): Watcher {
  // A folder looked at again while its last look runs, as when a checkout
  // removes and remakes it, is looked at once more when that look ends.
  const watched = new Map<string, Watcher>(), adding = new Map<string, Promise<void>>(), again = new Set<string>(), events = new EventEmitter();
  let closed = false;
  const close = (watcher: Watcher) => { try { watcher.close(); } catch { /* Already closed. */ } };
  const remove = (relative: string) => {
    for (const [folder, watcher] of watched) if (folder === relative || folder.startsWith(relative + '/')) { watched.delete(folder); close(watcher); }
  };
  const start = (relative: string) => {
    const folder = relative ? path.join(root, relative) : root;
    const watcher = watch(folder, { recursive: false }, (_event, name) => {
      const file = name === null ? null : (relative ? relative + '/' : '') + String(name);
      // A folder made or replaced is watched in turn; one removed stops.
      if (file !== null) void add(file, true);
      listener(file);
    });
    watcher.on('error', error => {
      if (relative && vanished(error)) remove(relative);
      else events.emit('error', error);
    });
    watched.set(relative, watcher);
    return folder;
  };
  const walk = async (relative: string, folder: string) => {
    const entries = await fs.promises.readdir(folder, { withFileTypes: true });
    for (const entry of entries) if (entry.isDirectory()) await add((relative ? relative + '/' : '') + entry.name);
  };
  const add = async (relative: string, replace = false): Promise<void> => {
    if (closed || skipped(relative)) return;
    if (ignoredFolder(relative)) {
      // If an ignored folder was replaced, its old watch is no longer valid.
      if (replace && watched.has(relative)) remove(relative);
      return;
    }
    const existing = adding.get(relative);
    if (existing) {
      if (replace) again.add(relative);
      await existing;
      while (adding.has(relative)) await adding.get(relative);
      return;
    }
    const run = (async () => {
      try {
        const folder = path.join(root, relative);
        const stat = await fs.promises.lstat(folder);
        if (closed) return;
        if (!stat.isDirectory()) { remove(relative); return; }
        if (!watched.has(relative) || replace) { remove(relative); start(relative); }
        // A rescan must reach skipped descendants of already watched folders.
        await walk(relative, folder);
      } catch (error) {
        if (vanished(error)) remove(relative);
        else if (!closed) events.emit('error', error);
      } finally {
        adding.delete(relative);
        if (!closed && again.delete(relative)) await add(relative, true);
      }
    })();
    adding.set(relative, run);
    await run;
  };
  const folder = start('');
  const rescan = async () => {
    try {
      await walk('', folder);
      while (adding.size) await Promise.all([...adding.values()]);
    } catch (error) {
      if (!closed && !vanished(error)) events.emit('error', error);
    }
  };
  return {
    ready: rescan(), rescan,
    on(event: string, handler: (...args: any[]) => void) { events.on(event, handler); return this as unknown as fs.FSWatcher; },
    close() { closed = true; for (const watcher of watched.values()) close(watcher); watched.clear(); },
  } as Watcher;
}

/**
 * Watches the folders of the papers that clients have open and says when
 * one changed. A client renews its lease on a paper with each read of the
 * workspace state; a paper no client renews for a while is no longer watched.
 * Events are gathered for a moment and checked with one snapshot, and a paper
 * is snapshotted at most once per interval however often it is written. With
 * no events, nothing runs. Where watching fails, the paper is polled slowly.
 */
export class PaperWatch extends EventEmitter {
  private papers = new Map<string, Paper>();
  // Per folder, the files reported although Git ignores them, and the
  // folders above them.
  private expected = new Map<string, { files: Set<string>; folders: Set<string>; recursive: Set<string> }>();
  private logged = new Set<string>();
  private sequence = 0;
  private readonly debounceMs: number;
  private readonly intervalMs: number;
  private readonly leaseMs: number;
  private readonly fallbackMs: number;
  private readonly perFolder: boolean;
  private readonly watch: Watch;
  private readonly log: (message: string) => void;

  constructor(private readonly options: PaperWatchOptions) {
    super();
    this.setMaxListeners(0);
    this.debounceMs = options.debounceMs ?? 200;
    this.intervalMs = options.intervalMs ?? 5000;
    this.leaseMs = options.leaseMs ?? 30_000;
    this.fallbackMs = options.fallbackMs ?? 30_000;
    this.perFolder = options.perFolder ?? process.platform === 'linux';
    this.watch = options.watch ?? ((target, watchOptions, listener) => fs.watch(target, watchOptions, listener));
    this.log = options.log ?? (message => console.warn(message));
  }

  /** A client has the paper open. Reads of the folder await setup so no
   *  edit can slip between their snapshot and the last watch being attached. */
  lease(projectId: string, root: string) {
    const known = this.papers.get(projectId);
    if (known?.root === root) { known.lease.refresh(); return known.ready; }
    if (known) this.forget(projectId);
    const paper: Paper = { root, watchers: [], lease: setTimeout(() => this.forget(projectId), this.leaseMs), lastCheck: 0, tree: false, git: false, ignored: null, ignoreEpoch: 0, unreportedRead: false };
    paper.lease.unref?.();
    this.papers.set(projectId, paper);
    const reason = unwatchable(root);
    if (reason) { this.fallBack(projectId, paper, reason); return; }
    try {
      this.open(projectId, paper);
      return this.scanning(projectId, paper, Promise.all([paper.watchers[0].ready, this.watchAttributes(projectId, paper)]));
    } catch (error) { this.fallBack(projectId, paper, describe(error)); }
  }

  private scanning(projectId: string, paper: Paper, scan: Promise<unknown>) {
    paper.generation = undefined;
    const ready = scan.then(() => {
      if (paper.ready !== ready) return;
      paper.ready = undefined;
      if (this.papers.get(projectId) !== paper || paper.poll) return;
      paper.generation = ++this.sequence;
      if (paper.tree || paper.git) this.schedule(projectId, paper);
    });
    paper.ready = ready;
    return ready;
  }

  /** A view read the folder directly (e.g. on focus), so it may have seen an
   *  intermediate disk state before a subsequent revert to `paper.reported`. */
  observed(projectId: string) {
    const paper = this.papers.get(projectId);
    if (paper && paper.reported !== undefined) paper.unreportedRead = true;
  }

  /** The files of a folder to report although Git ignores them, by path
   *  below it: those the paper is compiled with or looked for, which change
   *  its PDF when they change or appear. They stay expected while the folder
   *  is not watched, for when it is again. */
  expect(root: string, files: Iterable<string>) {
    const known = this.expected.get(root), names = new Set<string>(), folders = new Set<string>(), recursive = new Set<string>();
    for (const file of files) {
      const [name, suffix] = spelled(file).split('//');
      if (suffix) recursive.add(name === '.' ? '' : name + '/');
      names.add(name);
      for (let at = name.lastIndexOf('/'); at > 0 && !folders.has(name.slice(0, at)); at = name.lastIndexOf('/', at - 1)) folders.add(name.slice(0, at));
    }
    // A folder none of whose papers reads such files any more is not kept.
    if (names.size) this.expected.set(root, { files: names, folders, recursive });
    else this.expected.delete(root);
    if (!this.perFolder || (known && [...folders].every(folder => known.folders.has(folder)) && [...recursive].every(folder => known.recursive.has(folder)))) return;
    // An ignored folder has no watcher of its own until a file in it is expected.
    for (const [id, paper] of this.papers) {
      const rescan = paper.root === root && !paper.poll ? paper.watchers[0]?.rescan : undefined;
      if (rescan) this.scanning(id, paper, rescan());
    }
  }

  /** Stops watching a paper, as when it is removed or moved. */
  forget(projectId: string) {
    const paper = this.papers.get(projectId);
    if (!paper) return;
    this.papers.delete(projectId);
    this.stop(paper);
  }

  close() { for (const id of [...this.papers.keys()]) this.forget(id); }

  /** How many folders are watched or polled now. */
  get size() { return this.papers.size; }

  has(projectId: string) { return this.papers.has(projectId); }

  /** Per watched paper, a number that changes whenever the paper did. */
  revisions(): Record<string, number> {
    const revisions: Record<string, number> = {};
    for (const [id, paper] of this.papers) if (paper.revision !== undefined) revisions[id] = paper.revision;
    return revisions;
  }

  /** Marks the changes reported in a folder that is watched reliably. A
   *  snapshot taken when it had the same value still shows the folder. */
  generation(root: string): number | undefined {
    for (const paper of this.papers.values()) if (paper.root === root) return paper.generation;
    return undefined;
  }

  // Git resolves includes, worktree overrides and ~ for us. Watch the
  // containing directory so an atomic save or a newly created file is seen.
  // Follow replacements of both the rule files and their symlink targets.
  private async watchAttributes(projectId: string, paper: Paper) {
    const active = () => this.papers.get(projectId) === paper && !paper.poll;
    if (!active()) return;
    const failed = (error: unknown) => {
      if (active()) this.fallBack(projectId, paper, describe(error));
    };
    try {
      const options = { cwd: paper.root, timeout: 30_000, windowsHide: true };
      const [attributes, config] = await Promise.all([
        exec('git', ['config', '-z', '--path', '--default', '', '--get', 'core.attributesFile'], options),
        exec('git', ['config', '-z', '--includes', '--show-origin', '--list'], options),
      ]);
      if (!active()) return;
      const common = paper.commonDir ?? path.join(paper.root, '.git');
      const local = new Set([path.join(common, 'config'), path.join(common, 'info/attributes'),
        path.join(paper.gitDir ?? common, 'config.worktree')]);
      const targets = new Set(local);
      const file = attributes.stdout.replace(/\0$/, '');
      if (file) targets.add(path.resolve(paper.root, file));
      // Git reports NUL-separated origin and key/value pairs. Origins
      // include active conditional and nested includes. An empty include
      // has no origin of its own, so keep its path too.
      const entries = config.stdout.split('\0');
      for (let i = 0; i + 1 < entries.length; i += 2) {
        if (!entries[i].startsWith('file:')) continue;
        const origin = path.resolve(paper.root, entries[i].slice(5));
        targets.add(origin);
        const include = /^include(?:if\..+)?\.path\n(.+)$/s.exec(entries[i + 1])?.[1];
        if (include) targets.add(include.startsWith('~/')
          ? path.join(os.homedir(), include.slice(2))
          : path.resolve(path.dirname(origin), include));
      }
      const paths = new Set<string>();
      for (const target of targets) rulePaths(target, paths);
      // The normal repository watches already cover the local names.
      for (const target of local) paths.delete(target);
      paths.delete(path.join(common, 'info'));
      for (const watcher of paper.attributes ?? []) this.unwatch(paper, watcher);
      paper.attributes = [];
      for (const target of paths) {
        const watcher = this.watch(path.dirname(target), { recursive: false }, (_event, name) => {
          if (name === null || String(name) === path.basename(target)) this.gitEvent(projectId, paper, null);
        });
        watcher.on('error', failed);
        paper.watchers.push(watcher);
        paper.attributes.push(watcher);
      }
    } catch (error) { failed(error); }
  }

  private unwatch(paper: Paper, watcher: Watcher) {
    const index = paper.watchers.indexOf(watcher);
    if (index >= 0) paper.watchers.splice(index, 1);
    try { watcher.close(); } catch { /* Already closed. */ }
  }

  private gitEvent(projectId: string, paper: Paper, file: string | null) {
    const config = file === null || gitConfig(file);
    if (config || gitState(file)) this.changed(projectId, paper, true);
    if (config || file === 'HEAD' || file === 'info' || file === 'info/attributes') {
      const scan = Promise.resolve(paper.ready).then(() => this.watchAttributes(projectId, paper));
      this.scanning(projectId, paper, scan);
    }
  }

  private open(projectId: string, paper: Paper) {
    const { root } = paper;
    const failed = (error: unknown) => {
      if (this.papers.get(projectId) !== paper) return;
      this.fallBack(projectId, paper, describe(error));
    };
    const report = (file: string | null) => this.event(projectId, paper, file);
    const watcher: Watcher = this.perFolder
      ? watchFolders(root, this.watch, report, relative => this.isIgnored(paper, relative) && !this.expects(root, relative))
      : this.watch(root, { recursive: true }, (_event, file) => report(file === null ? null : String(file).split(path.sep).join('/')));
    watcher.on('error', failed);
    paper.watchers.push(watcher);
    // A linked worktree keeps HEAD and its index outside the folder.
    const dot = path.join(root, '.git');
    let gitDir: string | null = null;
    try { if (fs.statSync(dot).isFile()) gitDir = path.resolve(root, fs.readFileSync(dot, 'utf8').replace(/^gitdir:\s*/, '').trim()); } catch { /* No repository yet. */ }
    if (gitDir) {
      // Linked worktrees share config, info/exclude and info/attributes.
      let commonDir = gitDir;
      try { commonDir = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim()); } catch { /* Standalone gitdir. */ }
      paper.commonDir = commonDir;
      paper.gitDir = gitDir;
      const infoDir = path.join(commonDir, 'info');
      let infoWatcher: Watcher | undefined;
      const closeInfo = () => {
        if (!infoWatcher) return;
        this.unwatch(paper, infoWatcher);
        infoWatcher = undefined;
      };
      const watchInfo = (initial: boolean) => {
        if (this.papers.get(projectId) !== paper || paper.poll) return;
        let exists = false;
        try { exists = fs.statSync(infoDir).isDirectory(); } catch { exists = false; }
        closeInfo();
        if (!exists) return;
        try {
          const info = this.watch(infoDir, { recursive: false }, (_event, file) => {
            this.gitEvent(projectId, paper, file === null ? null : `info/${file}`);
          });
          info.on('error', error => { if (vanished(error)) closeInfo(); else failed(error); });
          infoWatcher = info;
          paper.watchers.push(info);
        } catch (error) {
          if (vanished(error)) return;
          if (initial) throw error;
          failed(error);
        }
      };
      const onCommon = (file: string | Buffer | null) => {
        const name = file === null ? null : String(file);
        if (name === null || name === 'info') watchInfo(false);
        if (name === null || name === 'info' || gitConfig(name)) this.gitEvent(projectId, paper, name);
      };
      const own = this.watch(gitDir, { recursive: false }, (_event, file) => {
        if (commonDir === gitDir && (file === null || String(file) === 'info')) onCommon(file);
        else this.gitEvent(projectId, paper, file === null ? null : String(file));
      });
      own.on('error', failed);
      paper.watchers.push(own);
      if (commonDir !== gitDir) {
        const common = this.watch(commonDir, { recursive: false }, (_event, file) => onCommon(file));
        common.on('error', failed);
        paper.watchers.push(common);
      }
      watchInfo(true);
    }
  }

  // An expected file, or a folder above one: a folder made again may hold
  // the file before its new watcher starts.
  private expects(root: string, relative: string) {
    const expected = this.expected.get(root), name = spelled(relative);
    return Boolean(expected && (expected.files.has(name) || expected.folders.has(name) || [...expected.recursive].some(prefix => name.startsWith(prefix))));
  }

  private isIgnored(paper: Paper, relative: string) {
    return Boolean(paper.ignored && (paper.ignored.files.has(relative) || paper.ignored.folders.some(folder => relative.startsWith(folder) || relative === folder.slice(0, -1))));
  }

  private event(projectId: string, paper: Paper, file: string | null) {
    // Some platforms do not say which file changed.
    if (file === null) { this.gitEvent(projectId, paper, null); return; }
    if (file === '.git') return;
    if (file.startsWith('.git/')) {
      this.gitEvent(projectId, paper, file.slice(5));
      return;
    }
    const rules = file === '.gitignore' || file.endsWith('/.gitignore');
    // Git reads attributes even when the file itself is ignored.
    if (!rules && path.posix.basename(file) !== '.gitattributes' && this.isIgnored(paper, file) && !this.expects(paper.root, file)) return;
    this.changed(projectId, paper, false, rules);
  }

  private changed(projectId: string, paper: Paper, git: boolean, rules = false) {
    if (paper.generation !== undefined) paper.generation = ++this.sequence;
    // What Git ignores can change with Git's state, as with git add -f or
    // .git/info/exclude.
    if (git || rules) {
      paper.ignoreEpoch++;
      const ignored = paper.ignored;
      paper.ignored = null;
      const rescan = paper.watchers[0]?.rescan;
      if (ignored && rescan) this.scanning(projectId, paper, rescan());
    }
    if (git) paper.git = true; else paper.tree = true;
    this.schedule(projectId, paper);
  }

  private schedule(projectId: string, paper: Paper) {
    if (paper.timer || paper.running) return;
    const wait = Math.max(this.debounceMs, paper.lastCheck + this.intervalMs - Date.now());
    paper.timer = setTimeout(() => this.check(projectId, paper), wait);
    paper.timer.unref?.();
  }

  private check(projectId: string, paper: Paper) {
    paper.timer = undefined;
    if (paper.ready) return;
    const { git, tree } = paper;
    paper.git = paper.tree = false;
    paper.lastCheck = Date.now();
    paper.running = this.options.check(paper.root, git)
      // A folder that cannot be snapshotted, such as one Git cannot read,
      // shows the client its error.
      .catch(() => null)
      .then(shown => {
        if (this.papers.get(projectId) !== paper) return;
        // Compared with what views were last told, not with the latest
        // snapshot: Papilot's own writes take snapshots too, and the views
        // still need to hear of them.
        const forced = paper.unreportedRead;
        paper.unreportedRead = false;
        const changed = git || shown === null || shown !== paper.reported;
        if (changed || forced) {
          paper.reported = shown ?? undefined;
          paper.revision = ++this.sequence;
          this.emit('change', projectId);
        }
        if (!changed && tree) this.listIgnored(paper);
      })
      .catch(error => this.log(`Papilot could not report a change in ${paper.root}: ${describe(error)}`))
      .finally(() => {
        paper.running = undefined;
        if (this.papers.get(projectId) === paper && (paper.git || paper.tree)) this.schedule(projectId, paper);
      });
  }

  // Writes that changed nothing were mostly to files Git ignores, such as the
  // output of a build run in the folder by another editor. Learning which
  // those are now spares the next such write its snapshot.
  private listIgnored(paper: Paper) {
    if (!this.options.ignored || paper.listing || paper.ready) return;
    const epoch = paper.ignoreEpoch;
    paper.listing = this.options.ignored(paper.root).then(paths => {
      if (epoch !== paper.ignoreEpoch) return;
      paper.ignored = { files: new Set(paths.filter(file => !file.endsWith('/'))), folders: paths.filter(file => file.endsWith('/')) };
    }, () => undefined).finally(() => { paper.listing = undefined; });
  }

  private fallBack(projectId: string, paper: Paper, reason: string) {
    for (const watcher of paper.watchers.splice(0)) { try { watcher.close(); } catch { /* Already closed. */ } }
    paper.generation = undefined;
    paper.ready = undefined;
    const key = `${paper.root}\0${reason}`;
    if (!this.logged.has(key)) {
      this.logged.add(key);
      this.log(`Papilot cannot watch ${paper.root} for changes (${reason}); it checks the folder every ${Math.round(this.fallbackMs / 1000)} seconds instead.`);
    }
    if (paper.poll) return;
    paper.poll = setInterval(() => { paper.tree = true; this.schedule(projectId, paper); }, this.fallbackMs);
    paper.poll.unref?.();
  }

  private stop(paper: Paper) {
    clearTimeout(paper.lease);
    clearTimeout(paper.timer);
    clearInterval(paper.poll);
    for (const watcher of paper.watchers.splice(0)) { try { watcher.close(); } catch { /* Already closed. */ } }
  }
}

function describe(error: unknown) {
  const { code, message } = (error || {}) as { code?: string; message?: string };
  if (code === 'ENOSPC') return 'the system limit on watched folders is reached; raise fs.inotify.max_user_watches';
  if (code === 'EMFILE') return 'too many files are open';
  return code || message || String(error);
}
